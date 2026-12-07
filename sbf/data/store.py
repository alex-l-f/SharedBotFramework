"""
A dataset's content on disk: ``<data>/datasets/<id>/``.

    files/        uploaded files (``<file id>-<name>``)
    dataset.db    SQLite:
      files       one row per file: where it is, processing status
      items       what retrieval sees: one per document (or per table row),
                  with its full text and extracted fields
      sections    a document's parts as extracted (pages, slides, headings),
                  kept so field extraction and chunking can re-run without
                  re-reading the file
      chunks      the item text split for search
      meta        ``version``: bumped on every content change, so indexes
                  built on an older version are rebuilt

A file can also be *linked* (``linked = 1``, absolute ``path``) instead of
stored: importers use that for large existing collections.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import threading
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from ..settings import DATA_DIR
from ..workspace import now_iso

DATASETS_DIR = DATA_DIR / "datasets"

_SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    linked INTEGER NOT NULL DEFAULT 0,
    kind TEXT,
    mime TEXT,
    size INTEGER,
    sha256 TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT,
    error TEXT,
    warnings TEXT,
    cost REAL NOT NULL DEFAULT 0,
    uploaded_at TEXT NOT NULL,
    processed_at TEXT
);
CREATE TABLE IF NOT EXISTS items (
    id INTEGER PRIMARY KEY,
    file_id INTEGER,
    title TEXT NOT NULL DEFAULT '',
    source_type TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL DEFAULT '',
    fields TEXT NOT NULL DEFAULT '{}',
    meta TEXT NOT NULL DEFAULT '{}',
    extraction_hash TEXT,
    extraction_error TEXT,
    updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_items_file ON items(file_id);
CREATE TABLE IF NOT EXISTS sections (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL,
    idx INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'text',
    source TEXT NOT NULL DEFAULT 'text',
    text TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sections_item ON sections(item_id, idx);
CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY,
    item_id INTEGER NOT NULL,
    idx INTEGER NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_item ON chunks(item_id, idx);
"""

# Terminal states; anything else is still in the pipeline.
DONE_STATES = ("ready", "error", "unsupported")

_init_lock = threading.Lock()
_initialized: set[Path] = set()


def _loads(value: str | None, default):
    if not value:
        return default
    try:
        return json.loads(value)
    except ValueError:
        return default


def _dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False, default=str)


def _item(row: sqlite3.Row) -> dict:
    d = dict(row)
    d["fields"] = _loads(d.get("fields"), {})
    d["meta"] = _loads(d.get("meta"), {})
    return d


class DatasetStore:
    def __init__(self, dataset_id: str):
        self.id = dataset_id
        self.dir = DATASETS_DIR / dataset_id
        self.files_dir = self.dir / "files"
        self.db_path = self.dir / "dataset.db"

    @property
    def exists(self) -> bool:
        return self.db_path.exists()

    @contextmanager
    def connect(self):
        if self.db_path not in _initialized:
            with _init_lock:
                if self.db_path not in _initialized:
                    self.files_dir.mkdir(parents=True, exist_ok=True)
                    conn = sqlite3.connect(self.db_path)
                    conn.execute("PRAGMA journal_mode=WAL")
                    conn.executescript(_SCHEMA)
                    conn.close()
                    _initialized.add(self.db_path)
        conn = sqlite3.connect(self.db_path, timeout=30)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def destroy(self) -> None:
        _initialized.discard(self.db_path)
        if self.dir.exists():
            shutil.rmtree(self.dir)

    # ------------------------------------------------------------- version

    def version(self) -> int:
        if not self.exists:
            return 0
        with self.connect() as conn:
            row = conn.execute("SELECT value FROM meta WHERE key = 'version'").fetchone()
        return int(row["value"]) if row else 0

    @staticmethod
    def _bump(conn) -> None:
        conn.execute("INSERT INTO meta (key, value) VALUES ('version', '1') "
                     "ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1")

    # --------------------------------------------------------------- files

    def add_file(self, name: str, path: str, *, linked: bool = False, kind: str = "",
                 mime: str | None = None, size: int | None = None, sha256: str | None = None,
                 status: str = "queued") -> dict:
        with self.connect() as conn:
            cur = conn.execute(
                "INSERT INTO files (name, path, linked, kind, mime, size, sha256, status, uploaded_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (name, path, int(linked), kind, mime, size, sha256, status, now_iso()))
            return dict(conn.execute("SELECT * FROM files WHERE id = ?", (cur.lastrowid,)).fetchone())

    def set_file_path(self, file_id: int, path: str) -> None:
        with self.connect() as conn:
            conn.execute("UPDATE files SET path = ? WHERE id = ?", (path, file_id))

    def get_file(self, file_id: int) -> dict | None:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM files WHERE id = ?", (file_id,)).fetchone()
        return self._file(row) if row else None

    def find_file(self, sha256: str) -> dict | None:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM files WHERE sha256 = ?", (sha256,)).fetchone()
        return self._file(row) if row else None

    def list_files(self) -> list[dict]:
        with self.connect() as conn:
            rows = conn.execute(
                "SELECT f.*, (SELECT COUNT(*) FROM items i WHERE i.file_id = f.id) AS items "
                "FROM files f ORDER BY f.id").fetchall()
        return [self._file(r) for r in rows]

    @staticmethod
    def _file(row) -> dict:
        d = dict(row)
        d["warnings"] = _loads(d.get("warnings"), [])
        d["linked"] = bool(d.get("linked"))
        return d

    def file_path(self, f: dict) -> Path:
        return Path(f["path"]) if f["linked"] else self.files_dir / f["path"]

    def set_status(self, file_id: int, status: str, stage: str | None = None,
                   error: str | None = None) -> None:
        with self.connect() as conn:
            done = now_iso() if status in DONE_STATES else None
            conn.execute("UPDATE files SET status = ?, stage = ?, error = ?, "
                         "processed_at = COALESCE(?, processed_at) WHERE id = ?",
                         (status, stage, error, done, file_id))

    def finish_file(self, file_id: int, status: str, *, warnings: list[str], cost: float,
                    error: str | None = None) -> None:
        with self.connect() as conn:
            conn.execute("UPDATE files SET status = ?, stage = NULL, error = ?, warnings = ?, "
                         "cost = cost + ?, processed_at = ? WHERE id = ?",
                         (status, error, _dumps(warnings), cost, now_iso(), file_id))

    def pending_files(self) -> list[dict]:
        with self.connect() as conn:
            rows = conn.execute("SELECT * FROM files WHERE status NOT IN (?, ?, ?)",
                                DONE_STATES).fetchall()
        return [self._file(r) for r in rows]

    def delete_file(self, file_id: int) -> None:
        f = self.get_file(file_id)
        if f is None:
            return
        with self.connect() as conn:
            items = [r["id"] for r in conn.execute("SELECT id FROM items WHERE file_id = ?", (file_id,))]
            self._delete_items(conn, items)
            conn.execute("DELETE FROM files WHERE id = ?", (file_id,))
            self._bump(conn)
        if not f["linked"]:
            path = self.file_path(f)
            if path.is_file() and self.files_dir in path.resolve().parents:
                path.unlink()

    # --------------------------------------------------------------- items

    @staticmethod
    def _delete_items(conn, item_ids: list[int]) -> None:
        for item_id in item_ids:
            conn.execute("DELETE FROM sections WHERE item_id = ?", (item_id,))
            conn.execute("DELETE FROM chunks WHERE item_id = ?", (item_id,))
            conn.execute("DELETE FROM items WHERE id = ?", (item_id,))

    def replace_file_items(self, file_id: int, items: list[dict]) -> list[int]:
        """Replace a file's items (and their sections) after (re)conversion.
        Existing item ids are reused in order, so references to them (memory
        notes, citations) survive reprocessing."""
        with self.connect() as conn:
            old = [r["id"] for r in conn.execute(
                "SELECT id FROM items WHERE file_id = ? ORDER BY id", (file_id,))]
            ids = []
            for n, item in enumerate(items):
                values = (file_id, item.get("title") or "", item.get("source_type") or "",
                          item.get("text") or "", _dumps(item.get("fields") or {}),
                          _dumps(item.get("meta") or {}), now_iso())
                if n < len(old):
                    item_id = old[n]
                    conn.execute("DELETE FROM sections WHERE item_id = ?", (item_id,))
                    conn.execute("DELETE FROM chunks WHERE item_id = ?", (item_id,))
                    conn.execute(
                        "UPDATE items SET file_id = ?, title = ?, source_type = ?, text = ?, fields = ?, "
                        "meta = ?, updated_at = ?, extraction_hash = NULL, extraction_error = NULL "
                        "WHERE id = ?", (*values, item_id))
                else:
                    item_id = conn.execute(
                        "INSERT INTO items (file_id, title, source_type, text, fields, meta, updated_at) "
                        "VALUES (?, ?, ?, ?, ?, ?, ?)", values).lastrowid
                ids.append(item_id)
                conn.executemany(
                    "INSERT INTO sections (item_id, idx, label, kind, source, text) VALUES (?, ?, ?, ?, ?, ?)",
                    [(item_id, i, s.get("label") or "", s.get("kind") or "text",
                      s.get("source") or "text", s.get("text") or "")
                     for i, s in enumerate(item.get("sections") or [])])
            self._delete_items(conn, old[len(items):])
            self._bump(conn)
        return ids

    def insert_item(self, item: dict, *, item_id: int | None = None) -> int:
        """Add one item directly (importers)."""
        with self.connect() as conn:
            item_id = conn.execute(
                "INSERT INTO items (id, file_id, title, source_type, text, fields, meta, extraction_hash, "
                "updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (item_id, item.get("file_id"), item.get("title") or "", item.get("source_type") or "",
                 item.get("text") or "", _dumps(item.get("fields") or {}), _dumps(item.get("meta") or {}),
                 item.get("extraction_hash"), now_iso())).lastrowid
            conn.executemany(
                "INSERT INTO sections (item_id, idx, label, kind, source, text) VALUES (?, ?, ?, ?, ?, ?)",
                [(item_id, i, s.get("label") or "", s.get("kind") or "text", s.get("source") or "text",
                  s.get("text") or "") for i, s in enumerate(item.get("sections") or [])])
            if item.get("chunks") is not None:
                conn.executemany(
                    "INSERT INTO chunks (item_id, idx, label, text) VALUES (?, ?, ?, ?)",
                    [(item_id, i, c.get("label") or "", c["text"]) for i, c in enumerate(item["chunks"])])
            self._bump(conn)
        return item_id

    def get_item(self, item_id: int) -> dict | None:
        with self.connect() as conn:
            row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
        return _item(row) if row else None

    def list_items(self, *, q: str | None = None, file_id: int | None = None,
                   limit: int | None = None, offset: int = 0, with_text: bool = True) -> list[dict]:
        cols = "*" if with_text else ("id, file_id, title, source_type, fields, meta, extraction_hash, "
                                      "extraction_error, updated_at, LENGTH(text) AS chars")
        sql, params = f"SELECT {cols} FROM items WHERE 1=1", []
        if q:
            sql += " AND (title LIKE ? OR fields LIKE ?)"
            params += [f"%{q}%", f"%{q}%"]
        if file_id is not None:
            sql += " AND file_id = ?"
            params.append(file_id)
        sql += " ORDER BY id"
        if limit is not None:
            sql += " LIMIT ? OFFSET ?"
            params += [limit, offset]
        with self.connect() as conn:
            return [_item(r) for r in conn.execute(sql, params).fetchall()]

    def count_items(self, q: str | None = None, file_id: int | None = None) -> int:
        sql, params = "SELECT COUNT(*) FROM items WHERE 1=1", []
        if q:
            sql += " AND (title LIKE ? OR fields LIKE ?)"
            params += [f"%{q}%", f"%{q}%"]
        if file_id is not None:
            sql += " AND file_id = ?"
            params.append(file_id)
        with self.connect() as conn:
            return conn.execute(sql, params).fetchone()[0]

    def update_item(self, item_id: int, **values: Any) -> None:
        sets, params = [], []
        for key, value in values.items():
            if key not in ("title", "fields", "meta", "extraction_hash", "extraction_error", "text"):
                raise ValueError(f"can't update item {key!r}")
            sets.append(f"{key} = ?")
            params.append(_dumps(value) if key in ("fields", "meta") else value)
        if not sets:
            return
        with self.connect() as conn:
            conn.execute(f"UPDATE items SET {', '.join(sets)}, updated_at = ? WHERE id = ?",
                         (*params, now_iso(), item_id))
            self._bump(conn)

    def sections(self, item_id: int) -> list[dict]:
        with self.connect() as conn:
            return [dict(r) for r in conn.execute(
                "SELECT idx, label, kind, source, text FROM sections WHERE item_id = ? ORDER BY idx",
                (item_id,)).fetchall()]

    def chunks(self, item_id: int | None = None) -> list[dict]:
        sql = "SELECT item_id, idx, label, text FROM chunks"
        params: tuple = ()
        if item_id is not None:
            sql += " WHERE item_id = ?"
            params = (item_id,)
        with self.connect() as conn:
            return [dict(r) for r in conn.execute(sql + " ORDER BY item_id, idx", params).fetchall()]

    def replace_chunks(self, item_id: int, chunks: list[dict]) -> None:
        with self.connect() as conn:
            conn.execute("DELETE FROM chunks WHERE item_id = ?", (item_id,))
            conn.executemany("INSERT INTO chunks (item_id, idx, label, text) VALUES (?, ?, ?, ?)",
                             [(item_id, i, c.get("label") or "", c["text"]) for i, c in enumerate(chunks)])
            self._bump(conn)

    # --------------------------------------------------------------- stats

    def stats(self, extraction_hash: str | None = None) -> dict:
        if not self.exists:
            return {"files": 0, "items": 0, "chunks": 0, "status": {}, "stale": 0, "cost": 0.0,
                    "version": 0, "extraction_errors": 0}
        with self.connect() as conn:
            status = {r["status"]: r["n"] for r in conn.execute(
                "SELECT status, COUNT(*) AS n FROM files GROUP BY status")}
            files = sum(status.values())
            items = conn.execute("SELECT COUNT(*) FROM items").fetchone()[0]
            chunks = conn.execute("SELECT COUNT(*) FROM chunks").fetchone()[0]
            cost = conn.execute("SELECT COALESCE(SUM(cost), 0) FROM files").fetchone()[0]
            errors = conn.execute(
                "SELECT COUNT(*) FROM items WHERE extraction_error IS NOT NULL").fetchone()[0]
            stale = 0
            if extraction_hash is not None:
                # 'n/a': items extraction doesn't apply to (table rows by default).
                stale = conn.execute(
                    "SELECT COUNT(*) FROM items WHERE COALESCE(extraction_hash, '') NOT IN (?, 'n/a') "
                    "AND text != ''", (extraction_hash,)).fetchone()[0]
        return {"files": files, "items": items, "chunks": chunks, "status": status, "stale": stale,
                "cost": round(cost, 4), "version": self.version(), "extraction_errors": errors}
