"""
Build coaching cards for dataset items (rag_lab's "cards"): one short,
person-independent card per document — every practice and concept it holds,
how and when to use it, which situations it helps with. A retriever whose
mapping reads ``{{ item.meta.card }}`` with method 'all' and presentation
'brief' then writes an evidence brief from the whole deck in one call.

    python scripts/build_cards.py DATASET [DATASET ...] [--force] [--preset helper]
                                  [--effort low] [--workers 8] [--import cards.json]

Cards are stored in each item's meta ('card', plus 'card_source': a hash of
the text and prompt they were built from), so only new or changed documents
are carded again. ``--import`` takes rag_lab's cache/pre/cards.json instead of
calling a model (keys '<dataset>:<item id>#<part>').
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sbf.data.store import DatasetStore  # noqa: E402
from sbf.llm import complete, resolve_spec  # noqa: E402
from sbf.schemas import ModelSpec  # noqa: E402
from sbf.workspace import content_hash, workspace  # noqa: E402

LIBRARY = "a coach's training library (skill guides, fact sheets, slide decks, course pages, video transcripts)"

CARD_PROMPT = """Here is a document from {library}:

{doc}

Write a coaching card for this document: every practice, skill or technique it teaches and every concept or model it explains. For each, give what it is; how to do it (the concrete steps or cues); when to use it (before, during or after a demanding event, or day to day); and which situations or experiences it helps with. Also list any resources it points to. Use the document's own terms and write only what it says; a short document gets a short card. Notes only, at most {words} words. Definitions, models, acronyms and background explanations count: card them too. Answer exactly NONE only if the document has nothing but blank form fields, a list of titles, or quiz items with no explanation."""

PART_CHARS = 20000


def parts_of(text: str) -> list[str]:
    """The text split on paragraph boundaries into parts of at most PART_CHARS."""
    chunks, cur = [], ""
    for para in text.split("\n\n"):
        while len(para) > PART_CHARS:  # one enormous paragraph
            if cur:
                chunks.append(cur)
                cur = ""
            chunks.append(para[:PART_CHARS])
            para = para[PART_CHARS:]
        if cur and len(cur) + len(para) > PART_CHARS:
            chunks.append(cur)
            cur = ""
        cur = f"{cur}\n\n{para}" if cur else para
    if cur.strip():
        chunks.append(cur)
    return chunks


async def card_for(spec: ModelSpec, library: str, title: str, kind: str, text: str, stats: dict) -> str:
    cards = []
    chunks = parts_of(text)
    for i, chunk in enumerate(chunks):
        words = int(min(350, max(80, len(chunk) / 25)))
        head = title if len(chunks) == 1 else f"{title} (part {i + 1}/{len(chunks)})"
        doc = f"## {head}{f' ({kind})' if kind else ''}\n{chunk}"
        messages = [{"role": "user", "content": CARD_PROMPT.format(library=library, doc=doc, words=words)}]
        thinking = (spec.reasoning_effort or "none").lower() != "none"
        limit = words * 3 + (2000 if thinking else 0)
        out = await complete(spec, messages, max_tokens=limit, temperature=0.0)
        if out.finish_reason == "length" or not out.text.strip():  # a greedy call can loop
            stats["retries"] += 1
            out = await complete(spec, messages, max_tokens=limit, temperature=0.7)
        stats["calls"] += 1
        stats["tokens"] += (out.usage or {}).get("completion_tokens") or 0
        card = out.text.strip()
        if (not card or card.upper() == "NONE") and len(chunk) > 1500:  # a long document with nothing in it?
            stats["retries"] += 1
            out = await complete(spec, messages, max_tokens=limit, temperature=0.7)
            card = out.text.strip()
        if card and card.upper() != "NONE":
            cards.append(card)
    return "\n\n".join(cards)


async def build(args) -> None:
    spec = resolve_spec(ModelSpec(preset=args.preset, reasoning_effort=args.effort))
    prompt_key = content_hash({"prompt": CARD_PROMPT, "library": args.library, "part": PART_CHARS})
    sem = asyncio.Semaphore(args.workers)
    stats = {"calls": 0, "retries": 0, "tokens": 0, "built": 0, "kept": 0, "empty": 0, "failed": 0, "chars": 0}
    started = time.perf_counter()

    async def one(store: DatasetStore, item: dict) -> None:
        text = (item.get("text") or "").strip()
        meta = dict(item.get("meta") or {})
        source = content_hash({"text": text, "prompt": prompt_key})
        # An empty card for a real document is tried again (the model said NONE or looped).
        if not args.force and meta.get("card_source") == source and (meta.get("card") or len(text) < 500):
            stats["kept"] += 1
            stats["chars"] += len(meta.get("card") or "")
            return
        if not text:
            stats["empty"] += 1
            return
        async with sem:
            try:
                card = await card_for(spec, args.library, item.get("title") or "", item.get("source_type") or "",
                                      text, stats)
            except Exception as exc:
                stats["failed"] += 1
                print(f"  ! {store.id}:{item['id']} {type(exc).__name__}: {str(exc)[:160]}", flush=True)
                return
        meta.update(card=card, card_source=source)
        store.update_item(item["id"], meta=meta)
        stats["built"] += 1
        stats["empty"] += not card
        stats["chars"] += len(card)
        if stats["built"] % 20 == 0:
            print(f"  {stats['built']} cards, {time.perf_counter() - started:.0f}s", flush=True)

    jobs = []
    for dataset in args.datasets:
        workspace.datasets.get(dataset)  # raises NotFound for a wrong id
        store = DatasetStore(dataset)
        jobs += [one(store, item) for item in store.list_items()]
    print(f"{len(jobs)} items, model {spec.model} (effort {spec.reasoning_effort}), {args.workers} at once", flush=True)
    await asyncio.gather(*jobs)
    print(json.dumps({**stats, "seconds": round(time.perf_counter() - started)}))


def import_cards(args) -> None:
    data = json.loads(Path(args.import_file).read_text(encoding="utf-8"))
    by_item: dict[tuple[str, int], list[tuple[int, str]]] = {}
    for c in data["cards"]:
        key, _, part = c["key"].partition("#")
        dataset, _, item_id = key.rpartition(":")
        by_item.setdefault((dataset, int(item_id)), []).append((int(part or 0), c["text"]))
    done = chars = 0
    for (dataset, item_id), cards in by_item.items():
        if dataset not in args.datasets:
            continue
        store = DatasetStore(dataset)
        item = store.get_item(item_id)
        if not item:
            print(f"  ! no item {dataset}:{item_id}")
            continue
        card = "\n\n".join(text for _, text in sorted(cards))
        store.update_item(item_id, meta={**(item.get("meta") or {}), "card": card,
                                         "card_source": f"import:{data.get('model', '')}"})
        done += 1
        chars += len(card)
    print(json.dumps({"imported": done, "chars": chars, "built_by": data.get("model")}))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("datasets", nargs="+")
    ap.add_argument("--force", action="store_true", help="card every item again")
    ap.add_argument("--preset", default="helper")
    ap.add_argument("--effort", default="low", help="reasoning effort for the card calls")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--library", default=LIBRARY, help="how the prompt describes the library")
    ap.add_argument("--import", dest="import_file", help="rag_lab cards.json to import instead of building")
    args = ap.parse_args()
    if args.import_file:
        import_cards(args)
    else:
        asyncio.run(build(args))


if __name__ == "__main__":
    main()
