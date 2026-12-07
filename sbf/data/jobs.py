"""
Background processing of dataset files.

``processor.enqueue(dataset, file_id, mode)`` queues a file; worker tasks in
the server's event loop run the pipeline and record progress in the file's
``status`` / ``stage`` (the UI polls them):

    full    convert → read images (vision) → items → extract fields → chunk
    fields  re-run field extraction (and the summary chunk) from stored sections
    chunks  re-chunk from stored sections (no LLM)

Files left mid-pipeline by a restart are queued again at startup.
"""

from __future__ import annotations

import asyncio
import logging

from ..settings import get_settings
from ..workspace import NotFound, workspace
from .convert import convert
from .extract import (Ledger, chunk_sections, extract_fields, extraction_hash, read_image,
                      record_items, summary_chunk)
from .store import DATASETS_DIR, DatasetStore

log = logging.getLogger(__name__)

MODES = ("full", "fields", "chunks")


class Processor:
    def __init__(self):
        self.queue: asyncio.Queue | None = None
        self.pending: set[tuple[str, int]] = set()
        self.workers: list[asyncio.Task] = []
        self.llm_slots: asyncio.Semaphore | None = None
        self._loop: asyncio.AbstractEventLoop | None = None

    def start(self) -> None:
        loop = asyncio.get_running_loop()
        if self.workers and self._loop is loop:
            return
        # A new event loop (server restart in-process, tests): start over.
        self.pending.clear()
        self._loop = loop
        settings = get_settings()
        self.queue = asyncio.Queue()
        self.llm_slots = asyncio.Semaphore(max(1, settings.processing_llm_calls))
        self.workers = [asyncio.create_task(self._worker()) for _ in range(max(1, settings.processing_workers))]
        self._resume()

    def _resume(self) -> None:
        if not DATASETS_DIR.exists():
            return
        for d in DATASETS_DIR.iterdir():
            if not (d / "dataset.db").exists() or not workspace.datasets.exists(d.name):
                continue
            for f in DatasetStore(d.name).pending_files():
                mode = f["stage"] if f["status"] == "queued" and f["stage"] in MODES else "full"
                self.enqueue(d.name, f["id"], mode)

    def enqueue(self, dataset_id: str, file_id: int, mode: str = "full") -> bool:
        if mode not in MODES:
            raise ValueError(f"unknown processing mode {mode!r}")
        key = (dataset_id, file_id)
        if key in self.pending:
            return False
        if self.queue is None or self._loop is not asyncio.get_running_loop():
            self.start()
        self.pending.add(key)
        # 'stage' holds the queued mode until a worker picks the file up.
        DatasetStore(dataset_id).set_status(file_id, "queued", stage=mode)
        self.queue.put_nowait((dataset_id, file_id, mode))
        return True

    def busy(self, dataset_id: str) -> bool:
        return any(d == dataset_id for d, _ in self.pending)

    async def _worker(self) -> None:
        while True:
            dataset_id, file_id, mode = await self.queue.get()
            try:
                await process_file(dataset_id, file_id, mode, self.llm_slots)
            except Exception:  # never kill the worker
                log.exception("processing %s/%s failed", dataset_id, file_id)
            finally:
                self.pending.discard((dataset_id, file_id))
                self.queue.task_done()

    async def drain(self) -> None:
        """Wait until the queue is empty (tests, scripts)."""
        if self.queue is not None:
            await self.queue.join()


processor = Processor()


async def _limited(slots: asyncio.Semaphore | None, coro):
    if slots is None:
        return await coro
    async with slots:
        return await coro


async def process_file(dataset_id: str, file_id: int, mode: str = "full",
                       slots: asyncio.Semaphore | None = None) -> None:
    store = DatasetStore(dataset_id)
    f = store.get_file(file_id)
    if f is None:
        return
    try:
        ds = workspace.datasets.get(dataset_id)
    except NotFound:
        return
    ledger = Ledger()
    warnings: list[str] = []
    status = "ready"
    try:
        if mode == "full":
            status = await _convert(ds, store, f, ledger, warnings, slots)
        if status == "ready" and mode in ("full", "fields"):
            await _extract(ds, store, f, ledger, warnings, slots)
        if status == "ready":
            _chunk(ds, store, f)
        store.finish_file(file_id, status, warnings=warnings, cost=ledger.cost,
                          error=None if status == "ready" else (warnings[-1] if warnings else None))
    except Exception as exc:
        log.exception("%s: file %s failed", dataset_id, f["name"])
        store.finish_file(file_id, "error", warnings=warnings, cost=ledger.cost,
                          error=f"{type(exc).__name__}: {exc}")


async def _convert(ds, store: DatasetStore, f: dict, ledger: Ledger, warnings: list[str],
                   slots) -> str:
    store.set_status(f["id"], "processing", "converting")
    path = store.file_path(f)
    if not path.is_file():
        raise FileNotFoundError(f"file missing on disk: {path}")
    doc = await asyncio.to_thread(convert, path, f["name"], ds.vision)
    warnings.extend(doc.warnings)
    if doc.unsupported:
        if any(i["text"] for i in store.list_items(file_id=f["id"])):
            # Text from elsewhere (an imported transcript): never wipe it.
            warnings.append(f"{doc.unsupported}; kept the item's existing text")
            return "ready"
        # Kept as an item without text, so it can still be listed and delivered.
        store.replace_file_items(f["id"], [{"title": doc.title, "source_type": doc.source_type,
                                            "meta": {"file": f["name"]}}])
        warnings.append(doc.unsupported)
        return "unsupported"

    images = [s for s in doc.sections if s.image is not None]
    if images:
        store.set_status(f["id"], "processing", f"reading {len(images)} image(s)")

        async def read(section):
            try:
                text = await _limited(slots, read_image(ds, doc.title, section.label, section.image,
                                                        section.image_mime, ledger))
                section.text = f"{section.text}\n\n{text}".strip() if section.text else text
            except Exception as exc:
                warnings.append(f"{section.label}: vision failed ({type(exc).__name__}: {exc})"[:300])
            section.image = None

        await asyncio.gather(*(read(s) for s in images))

    if doc.records is not None:
        items = record_items(ds, doc.records, doc.title)
        if not items:
            warnings.append("no rows found")
    else:
        text = doc.text
        if not text.strip():
            warnings.append("no text could be extracted")
        meta = {"file": f["name"], **({"doc_title": doc.doc_title} if doc.doc_title else {})}
        items = [{"title": doc.title, "source_type": doc.source_type, "text": text, "meta": meta,
                  "sections": [s.to_dict() for s in doc.sections if s.text.strip()]}]
    store.replace_file_items(f["id"], items)
    return "ready"


async def _extract(ds, store: DatasetStore, f: dict, ledger: Ledger, warnings: list[str],
                   slots) -> None:
    current = extraction_hash(ds)
    items = store.list_items(file_id=f["id"])
    todo = []
    for item in items:
        is_record = bool(item["meta"].get("record"))
        if not ds.fields or not ds.extraction.enabled or not item["text"].strip() \
                or (is_record and not ds.records.extract):
            store.update_item(item["id"], extraction_hash="n/a" if is_record else None,
                              extraction_error=None)
            continue
        todo.append(item)
    if not todo:
        return
    store.set_status(f["id"], "processing", f"extracting fields ({len(todo)} item(s))")

    async def one(item):
        try:
            fields, problems = await _limited(slots, extract_fields(
                ds, item["title"], item["source_type"], item["text"], ledger))
        except Exception as exc:
            store.update_item(item["id"], extraction_error=f"{type(exc).__name__}: {exc}"[:500])
            warnings.append(f"{item['title']}: extraction failed")
            return
        merged = {**item["fields"], **fields} if item["meta"].get("record") else fields
        store.update_item(item["id"], fields=merged, extraction_hash=current,
                          extraction_error="; ".join(problems) or None)
        if problems:
            warnings.append(f"{item['title']}: {'; '.join(problems)}"[:300])

    await asyncio.gather(*(one(i) for i in todo))


def _chunk(ds, store: DatasetStore, f: dict) -> None:
    store.set_status(f["id"], "processing", "chunking")
    for item in store.list_items(file_id=f["id"]):
        sections = store.sections(item["id"]) or ([{"label": "", "text": item["text"]}] if item["text"] else [])
        chunks = chunk_sections(sections, ds.chunking)
        if ds.chunking.summary_chunk and not item["meta"].get("record"):
            head = summary_chunk(item["title"], item["fields"], ds.fields)
            if head:
                chunks.insert(0, head)
        store.replace_chunks(item["id"], chunks)
