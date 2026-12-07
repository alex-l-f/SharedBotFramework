"""
The LLM steps of the pipeline, and chunking.

* ``read_image``      — a vision model transcribes and describes one image
                        (photos, scanned pages, image-only slides)
* ``extract_fields``  — the dataset's field definitions become a JSON
                        extraction prompt; replies are type-checked and
                        retried once when they don't fit
* ``chunk_sections``  — a document's sections packed into search chunks
"""

from __future__ import annotations

import base64
import json
import re
from typing import Any

from jinja2.sandbox import SandboxedEnvironment

from ..llm import complete, parse_json, resolve_spec
from ..schemas import ChunkingConfig, DatasetDef, FieldDef
from ..workspace import content_hash

VISION_PROMPT = """This image is {label} of the document "{title}". Transcribe all of its text exactly, keeping headings, lists and tables (as markdown tables). Then describe every figure, diagram, chart or photo: what it shows and what it is meant to convey. If it is purely decorative (a logo, a background), say so in one line. Write markdown only, with no preamble."""

EXTRACT_PROMPT = """You extract structured information from a document for a searchable library.
{instructions}
Document: {title} ({source_type})
<document>
{text}
</document>

Return one JSON object with exactly these keys:
{spec}

Write values in the document's language. Use null for anything the document doesn't provide. Return the JSON object only."""

_TYPE_HINT = {
    "text": "string, a short phrase or sentence",
    "long_text": "string, a paragraph or more",
    "list": "list of strings",
    "number": "number",
    "boolean": "true or false",
}

_env = SandboxedEnvironment(autoescape=False)


class Ledger:
    """LLM calls and cost of one piece of work."""

    def __init__(self):
        self.calls = 0
        self.cost = 0.0
        self.tokens = 0

    def add(self, completion) -> None:
        self.calls += 1
        self.cost += completion.cost or 0.0
        self.tokens += completion.usage.get("total_tokens") or 0

    def to_dict(self) -> dict:
        return {"llm_calls": self.calls, "cost": round(self.cost, 5), "tokens": self.tokens}


def extraction_hash(ds: DatasetDef) -> str:
    """Changes when what extraction produces would change."""
    return content_hash({"fields": [f.model_dump() for f in ds.fields],
                         "instructions": ds.extraction.instructions})


# ------------------------------------------------------------------- vision

async def read_image(ds: DatasetDef, title: str, label: str, image: bytes, mime: str,
                     ledger: Ledger) -> str:
    prompt = (ds.vision.prompt or VISION_PROMPT).replace("{label}", label or "an image") \
        .replace("{title}", title)
    data = base64.b64encode(image).decode("ascii")
    messages = [{"role": "user", "content": [
        {"type": "text", "text": prompt},
        {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}},
    ]}]
    out = await complete(resolve_spec(ds.vision.model), messages, max_tokens=4000)
    ledger.add(out)
    return out.text


# ------------------------------------------------------------------- fields

def field_spec(fields: list[FieldDef]) -> str:
    lines = []
    for f in fields:
        kind = (f"one of: {', '.join(json.dumps(o) for o in f.options)}" if f.type == "enum"
                else _TYPE_HINT[f.type])
        need = ", required" if f.required else ""
        desc = f": {f.description.strip()}" if f.description.strip() else ""
        lines.append(f'- "{f.name}" ({kind}{need}){desc}')
    return "\n".join(lines)


def _coerce(f: FieldDef, value: Any) -> tuple[Any, str | None]:
    """The value in the field's type, or (None, problem)."""
    if value is None or value == "" or value == []:
        return None, ("is required" if f.required else None)
    if f.type in ("text", "long_text"):
        if isinstance(value, (list, tuple)):
            value = "; ".join(str(v) for v in value)
        return str(value).strip(), None
    if f.type == "list":
        if isinstance(value, str):
            value = [v.strip() for v in re.split(r"[;\n]|,(?=\s)", value) if v.strip()]
        if not isinstance(value, list):
            value = [value]
        return [str(v).strip() for v in value if str(v).strip()], None
    if f.type == "number":
        if isinstance(value, bool):
            return None, "should be a number"
        if isinstance(value, (int, float)):
            return value, None
        m = re.search(r"-?\d+(?:\.\d+)?", str(value).replace(",", ""))
        if not m:
            return None, "should be a number"
        num = float(m.group())
        return int(num) if num.is_integer() else num, None
    if f.type == "boolean":
        if isinstance(value, bool):
            return value, None
        text = str(value).strip().lower()
        if text in ("true", "yes", "1", "y"):
            return True, None
        if text in ("false", "no", "0", "n"):
            return False, None
        return None, "should be true or false"
    if f.type == "enum":
        for option in f.options:
            if str(value).strip().lower() == option.lower():
                return option, None
        return None, f"must be one of {f.options}"
    return value, None


def check_fields(fields: list[FieldDef], data: Any) -> tuple[dict, list[str]]:
    if not isinstance(data, dict):
        return {}, ["the reply must be a JSON object"]
    out, problems = {}, []
    for f in fields:
        value, problem = _coerce(f, data.get(f.name))
        out[f.name] = value
        if problem:
            problems.append(f"{f.name} {problem}")
    return out, problems


async def extract_fields(ds: DatasetDef, title: str, source_type: str, text: str,
                         ledger: Ledger) -> tuple[dict, list[str]]:
    """(fields, problems that remained after one retry)."""
    limit = ds.extraction.max_chars
    body = text if len(text) <= limit else text[:limit] + "\n[... document truncated ...]"
    instructions = f"\n{ds.extraction.instructions.strip()}\n" if ds.extraction.instructions.strip() else ""
    prompt = EXTRACT_PROMPT.format(instructions=instructions, title=title, source_type=source_type or "document",
                                   text=body, spec=field_spec(ds.fields))
    messages = [{"role": "user", "content": prompt}]
    spec = resolve_spec(ds.extraction.model)
    result, problems = {}, ["no reply"]
    for _attempt in range(2):
        out = await complete(spec, messages, max_tokens=8000, temperature=0.0)
        ledger.add(out)
        try:
            data = parse_json(out.text)
        except ValueError as exc:
            data, problems = None, [str(exc)]
        if data is not None:
            result, problems = check_fields(ds.fields, data)
            if not problems:
                return result, []
        messages += [{"role": "assistant", "content": out.text},
                     {"role": "user", "content": "Fix these problems and return the whole JSON object "
                                                 "again: " + "; ".join(problems)}]
    return result, problems


def render_fields(fields: dict, defs: list[FieldDef] | None = None) -> str:
    """'name: value' lines (lists joined), in definition order."""
    names = [f.name for f in defs] if defs else list(fields)
    lines = []
    for name in names:
        value = fields.get(name)
        if value is None or value == "" or value == []:
            continue
        if isinstance(value, list):
            value = "; ".join(str(v) for v in value)
        elif isinstance(value, dict):
            value = json.dumps(value, ensure_ascii=False)
        lines.append(f"{name}: {value}")
    return "\n".join(lines)


# ------------------------------------------------------------------ records

def record_items(ds: DatasetDef, records: list[dict], file_title: str) -> list[dict]:
    """Table rows → items: the row is the item's fields (raw JSON)."""
    cfg = ds.records
    template = _env.from_string(cfg.text_template) if cfg.text_template else None
    items = []
    for n, row in enumerate(records, 1):
        title_key = cfg.title_field or next(
            (k for k in row if k.lower() in ("title", "name", "label", "question")), "")
        title = str(row.get(title_key) or "").strip() or f"{file_title} — row {n}"
        if template is not None:
            text = template.render(row=row).strip()
        else:
            text = "\n".join(f"{k}: {json.dumps(v, ensure_ascii=False) if isinstance(v, (dict, list)) else v}"
                             for k, v in row.items() if v not in (None, ""))
        items.append({"title": title, "source_type": "record", "text": text, "fields": dict(row),
                      "meta": {"record": True, "row": n},
                      "sections": [{"label": f"Row {n}", "text": text, "kind": "record"}]})
    return items


# ----------------------------------------------------------------- chunking

def _split_long(text: str, size: int) -> list[str]:
    """Split on paragraphs, then sentences, then words, into pieces ≤ size."""
    if len(text) <= size:
        return [text]
    pieces: list[str] = []
    for unit_re in (r"\n\s*\n", r"(?<=[.!?])\s+", r"\s+"):
        units = [u for u in re.split(unit_re, text) if u.strip()]
        if all(len(u) <= size for u in units):
            break
    cur = ""
    for u in units:
        while len(u) > size:  # a single unbreakable run
            if cur:
                pieces.append(cur)
                cur = ""
            pieces.append(u[:size])
            u = u[size:]
        if cur and len(cur) + 1 + len(u) > size:
            pieces.append(cur)
            cur = u
        else:
            cur = f"{cur} {u}" if cur else u
    if cur:
        pieces.append(cur)
    return pieces


def _tail(text: str, n: int) -> str:
    if n <= 0 or len(text) <= n:
        return "" if n <= 0 else text
    cut = text[-n:]
    space = cut.find(" ")
    return cut[space + 1:] if 0 <= space < n // 2 else cut


def chunk_sections(sections: list[dict], cfg: ChunkingConfig) -> list[dict]:
    """Sections → chunks of about ``chunk_chars``: small consecutive sections
    are packed together, long ones split on paragraph/sentence boundaries;
    each chunk after the first repeats the end of the previous one."""
    size = cfg.chunk_chars
    pieces: list[tuple[str, str]] = []  # (label, text)
    for s in sections:
        text = (s.get("text") or "").strip()
        if not text:
            continue
        for part in _split_long(text, max(200, size - cfg.overlap)):
            pieces.append((s.get("label") or "", part))
    chunks: list[dict] = []
    labels: list[str] = []
    cur = ""
    for label, text in pieces:
        if cur and len(cur) + 2 + len(text) > size:
            chunks.append({"label": _label(labels), "text": cur})
            prev = _tail(cur, cfg.overlap)
            cur, labels = (f"{prev} {text}" if prev else text), [label]
        else:
            cur = f"{cur}\n\n{text}" if cur else text
            if label and label not in labels:
                labels.append(label)
            elif not labels:
                labels.append(label)
    if cur:
        chunks.append({"label": _label(labels), "text": cur})
    return chunks


def _label(labels: list[str]) -> str:
    labels = [l for l in labels if l]
    if not labels:
        return ""
    return labels[0] if len(labels) == 1 else f"{labels[0]} – {labels[-1]}"


def summary_chunk(title: str, fields: dict, defs: list[FieldDef]) -> dict | None:
    block = render_fields(fields, defs)
    if not block:
        return None
    return {"label": "summary", "text": f"Title: {title}\n{block}"}
