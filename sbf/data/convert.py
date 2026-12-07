"""
File → document conversion (no LLM).

``convert`` reads a file into a ``Document``: its sections in reading order
(PDF pages, slides, headings of a text/Word/HTML document) or, for tabular
files, its rows as records. Sections that need a vision model (photos,
scanned pages, image-only slides) carry the image bytes; the pipeline fills
in their text later.

Supported: txt, md, html, pdf, docx, pptx, png/jpg/webp/gif/bmp, csv/tsv,
json/jsonl, xlsx, vtt/srt. Audio and video are stored but not converted
(they need a transcript).
"""

from __future__ import annotations

import csv
import io
import json
import re
from dataclasses import dataclass, field
from pathlib import Path

from ..schemas import VisionConfig

KINDS = {
    "text": {".txt", ".text", ".log"},
    "markdown": {".md", ".markdown"},
    "html": {".html", ".htm"},
    "pdf": {".pdf"},
    "docx": {".docx"},
    "pptx": {".pptx"},
    "image": {".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"},
    "csv": {".csv", ".tsv"},
    "json": {".json", ".jsonl", ".ndjson"},
    "xlsx": {".xlsx", ".xlsm"},
    "subtitles": {".vtt", ".srt"},
    "audio": {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"},
    "video": {".mp4", ".webm", ".mov", ".m4v", ".mkv", ".avi", ".wmv"},
}

_IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp"}


def file_kind(name: str) -> str:
    ext = Path(name).suffix.lower()
    return next((kind for kind, exts in KINDS.items() if ext in exts), "other")


@dataclass
class Section:
    label: str
    text: str = ""
    kind: str = "text"            # text | page | slide | heading | image | table
    source: str = "text"          # text | vision
    image: bytes | None = None    # to be read by the vision model
    image_mime: str = "image/png"

    def to_dict(self) -> dict:
        return {"label": self.label, "text": self.text, "kind": self.kind, "source": self.source}


@dataclass
class Document:
    title: str
    source_type: str
    sections: list[Section] = field(default_factory=list)
    records: list[dict] | None = None
    unsupported: str = ""
    warnings: list[str] = field(default_factory=list)
    # The title in the file's metadata (PDF/Office). Often a template
    # default ("PowerPoint Presentation"), so the file name is the title.
    doc_title: str = ""

    @property
    def text(self) -> str:
        parts = []
        for s in self.sections:
            body = s.text.strip()
            if not body:
                continue
            parts.append(f"## {s.label}\n{body}" if s.label and len(self.sections) > 1 else body)
        return "\n\n".join(parts)


def convert(path: Path, name: str, vision: VisionConfig) -> Document:
    kind = file_kind(name)
    title = Path(name).stem
    handler = _HANDLERS.get(kind)
    if handler is None:
        return Document(title, kind, unsupported=f"unsupported file type ({Path(name).suffix or 'none'})")
    doc = handler(path, title, vision)
    images = [s for s in doc.sections if s.image is not None]
    if len(images) > vision.max_images:
        for s in images[vision.max_images:]:
            s.image = None
        doc.warnings.append(f"only the first {vision.max_images} images were read")
    return doc


# --------------------------------------------------------------------- text

_HEADING = re.compile(r"^(#{1,3})\s+(.+?)\s*#*\s*$")


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            return raw.decode(encoding)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def _split_headings(text: str) -> list[Section]:
    """Markdown-style headings start new sections; text before the first is
    its own section."""
    sections: list[Section] = []
    label, buf = "", []
    for line in text.splitlines():
        m = _HEADING.match(line)
        if m:
            if "".join(buf).strip():
                sections.append(Section(label, "\n".join(buf).strip(), "heading" if label else "text"))
            label, buf = m.group(2), []
        else:
            buf.append(line)
    if "".join(buf).strip():
        sections.append(Section(label, "\n".join(buf).strip(), "heading" if label else "text"))
    return sections


def _text(path: Path, title: str, vision: VisionConfig) -> Document:
    return Document(title, "text", [Section("", _read_text(path).strip())])


def _markdown(path: Path, title: str, vision: VisionConfig) -> Document:
    text = _read_text(path)
    m = re.search(r"^#\s+(.+)$", text, re.MULTILINE)
    return Document(m.group(1).strip() if m else title, "markdown", _split_headings(text))


def _html(path: Path, title: str, vision: VisionConfig) -> Document:
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(_read_text(path), "html.parser")
    for tag in soup(["script", "style", "noscript", "nav", "footer"]):
        tag.decompose()
    page_title = soup.title.get_text(strip=True) if soup.title else ""
    sections: list[Section] = []
    label, buf = "", []
    body = soup.body or soup
    for el in body.find_all(["h1", "h2", "h3", "p", "li", "pre", "td", "th", "blockquote", "dt", "dd"]):
        if el.find_parent(["p", "li", "td", "th", "blockquote"]) is not None and el.name != "li":
            continue
        text = el.get_text(" ", strip=True)
        if not text:
            continue
        if el.name in ("h1", "h2", "h3"):
            if buf:
                sections.append(Section(label, "\n".join(buf), "heading" if label else "text"))
            label, buf = text, []
        else:
            buf.append(f"- {text}" if el.name == "li" else text)
    if buf:
        sections.append(Section(label, "\n".join(buf), "heading" if label else "text"))
    if not sections:
        sections = [Section("", body.get_text("\n", strip=True))]
    return Document(page_title or title, "html", sections)


def _subtitles(path: Path, title: str, vision: VisionConfig) -> Document:
    lines = []
    for line in _read_text(path).splitlines():
        line = line.strip()
        if (not line or line == "WEBVTT" or line.isdigit() or "-->" in line
                or line.startswith(("NOTE", "STYLE", "Kind:", "Language:"))):
            continue
        line = re.sub(r"<[^>]+>", "", line)
        if not lines or lines[-1] != line:
            lines.append(line)
    return Document(title, "transcript", [Section("", " ".join(lines))])


# ---------------------------------------------------------------------- PDF

def _png(pil_image) -> bytes:
    buf = io.BytesIO()
    pil_image.save(buf, format="PNG")
    return buf.getvalue()


def _pdf(path: Path, title: str, vision: VisionConfig) -> Document:
    import pypdfium2 as pdfium

    doc = Document(title, "pdf")
    pdf = pdfium.PdfDocument(str(path))
    try:
        doc.doc_title = ((pdf.get_metadata_dict() or {}).get("Title") or "").strip()
        scanned = 0
        for i in range(len(pdf)):
            page = pdf[i]
            textpage = page.get_textpage()
            text = textpage.get_text_bounded().replace("\r\n", "\n").replace("\r", "\n").strip()
            textpage.close()
            section = Section(f"Page {i + 1}", text, "page")
            if len(text) < vision.min_page_chars:
                if vision.enabled:
                    section.image = _png(page.render(scale=2).to_pil())
                    section.source = "vision"
                else:
                    scanned += 1
            page.close()
            doc.sections.append(section)
        if scanned:
            doc.warnings.append(f"{scanned} page(s) have little or no text layer (scans?); "
                                "turn on vision to read them")
    finally:
        pdf.close()
    return doc


# --------------------------------------------------------------------- DOCX

def _docx(path: Path, title: str, vision: VisionConfig) -> Document:
    import docx
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    d = docx.Document(str(path))
    doc = Document(title, "docx", doc_title=(d.core_properties.title or "").strip())
    label, buf = "", []

    def flush():
        if "".join(buf).strip():
            doc.sections.append(Section(label, "\n".join(buf).strip(), "heading" if label else "text"))

    for block in d.element.body.iterchildren():
        tag = block.tag.rsplit("}", 1)[-1]
        if tag == "p":
            p = Paragraph(block, d)
            text = p.text.strip()
            style = (p.style.name if p.style is not None else "") or ""
            if not text:
                continue
            if style.startswith(("Heading", "Title")):
                flush()
                label, buf = text, []
            elif style.startswith("List"):
                buf.append(f"- {text}")
            else:
                buf.append(text)
        elif tag == "tbl":
            rows = []
            for row in Table(block, d).rows:
                cells = []
                for cell in row.cells:
                    t = " ".join(cell.text.split())
                    if not cells or cells[-1] != t:  # merged cells repeat
                        cells.append(t)
                rows.append(" | ".join(cells))
            if rows:
                buf.append("\n".join(rows))
    flush()
    if vision.enabled:
        images = [rel.target_part for rel in d.part.rels.values()
                  if "image" in rel.reltype and not rel.is_external]
        if images and sum(len(s.text) for s in doc.sections) < vision.min_page_chars * 3:
            for n, part in enumerate(images, 1):
                doc.sections.append(Section(f"Image {n}", "", "image", "vision", part.blob,
                                            part.content_type or "image/png"))
    return doc


# --------------------------------------------------------------------- PPTX

def _shape_text(shape) -> list[str]:
    out = []
    if getattr(shape, "has_text_frame", False) and shape.has_text_frame:
        for para in shape.text_frame.paragraphs:
            t = "".join(r.text for r in para.runs).strip()
            if t:
                out.append(("  " * para.level + "- " + t) if para.level else t)
    if getattr(shape, "has_table", False) and shape.has_table:
        for row in shape.table.rows:
            out.append(" | ".join(" ".join(c.text.split()) for c in row.cells))
    if shape.shape_type == 6:  # group
        for s in shape.shapes:
            out.extend(_shape_text(s))
    return out


def _pictures(shapes) -> list:
    out = []
    for s in shapes:
        if s.shape_type == 13:  # picture
            out.append(s)
        elif s.shape_type == 6:
            out.extend(_pictures(s.shapes))
    return out


def _pptx(path: Path, title: str, vision: VisionConfig) -> Document:
    from pptx import Presentation

    prs = Presentation(str(path))
    doc = Document(title, "pptx", doc_title=(prs.core_properties.title or "").strip())
    image_only = 0
    for n, slide in enumerate(prs.slides, 1):
        slide_title = ""
        if slide.shapes.title is not None and slide.shapes.title.has_text_frame:
            slide_title = slide.shapes.title.text_frame.text.strip()
        lines = []
        for shape in slide.shapes:
            if slide.shapes.title is not None and shape.shape_id == slide.shapes.title.shape_id:
                continue
            lines.extend(_shape_text(shape))
        if slide.has_notes_slide:
            notes = slide.notes_slide.notes_text_frame.text.strip() if slide.notes_slide.notes_text_frame else ""
            if notes:
                lines.append(f"Notes: {notes}")
        label = f"Slide {n}" + (f": {slide_title}" if slide_title else "")
        section = Section(label, "\n".join(lines), "slide")
        if len(section.text) < vision.min_page_chars:
            pics = _pictures(slide.shapes)
            if pics:
                if vision.enabled:
                    pic = max(pics, key=lambda p: (p.width or 0) * (p.height or 0))
                    section.image = pic.image.blob
                    section.image_mime = pic.image.content_type or "image/png"
                    section.source = "vision"
                else:
                    image_only += 1
        doc.sections.append(section)
    if image_only:
        doc.warnings.append(f"{image_only} slide(s) are mostly pictures; turn on vision to read them")
    return doc


# -------------------------------------------------------------------- image

def _image(path: Path, title: str, vision: VisionConfig) -> Document:
    if not vision.enabled:
        return Document(title, "image", unsupported="images need vision (turn it on for this dataset)")
    return Document(title, "image", [Section("Image", "", "image", "vision", path.read_bytes(),
                                             _IMAGE_MIME.get(path.suffix.lower(), "image/png"))])


# ------------------------------------------------------------------ records

def _csv(path: Path, title: str, vision: VisionConfig) -> Document:
    text = _read_text(path)
    dialect = "excel-tab" if path.suffix.lower() == ".tsv" else None
    if dialect is None:
        try:
            dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t|")
        except csv.Error:
            dialect = "excel"
    rows = [dict(r) for r in csv.DictReader(io.StringIO(text), dialect=dialect)]
    rows = [{(k or "").strip(): (v or "").strip() if isinstance(v, str) else v
             for k, v in r.items() if k} for r in rows]
    return Document(title, "csv", records=[r for r in rows if any(r.values())])


def _json(path: Path, title: str, vision: VisionConfig) -> Document:
    text = _read_text(path)
    if path.suffix.lower() in (".jsonl", ".ndjson"):
        data = [json.loads(line) for line in text.splitlines() if line.strip()]
    else:
        data = json.loads(text)
    if isinstance(data, dict):
        # {"items": [...]} → the first list of objects; otherwise one record.
        lists = [v for v in data.values() if isinstance(v, list) and v and isinstance(v[0], dict)]
        data = lists[0] if lists else [data]
    records = [r if isinstance(r, dict) else {"value": r} for r in data]
    return Document(title, "json", records=records)


def _xlsx(path: Path, title: str, vision: VisionConfig) -> Document:
    import openpyxl

    wb = openpyxl.load_workbook(str(path), read_only=True, data_only=True)
    records = []
    try:
        for ws in wb.worksheets:
            rows = ws.iter_rows(values_only=True)
            header = next(rows, None)
            if not header:
                continue
            keys = [str(h).strip() if h is not None else f"column_{i + 1}" for i, h in enumerate(header)]
            for row in rows:
                if row is None or all(v is None or str(v).strip() == "" for v in row):
                    continue
                rec = {k: (v.isoformat() if hasattr(v, "isoformat") else v) for k, v in zip(keys, row)}
                if len(wb.worksheets) > 1:
                    rec["sheet"] = ws.title
                records.append(rec)
    finally:
        wb.close()
    return Document(title, "xlsx", records=records)


def _media(kind: str):
    def handler(path: Path, title: str, vision: VisionConfig) -> Document:
        return Document(title, kind, unsupported=f"{kind} is stored but not transcribed; upload a "
                                                 "transcript (.txt, .vtt, .srt) to make it searchable")
    return handler


_HANDLERS = {
    "text": _text, "markdown": _markdown, "html": _html, "pdf": _pdf, "docx": _docx,
    "pptx": _pptx, "image": _image, "csv": _csv, "json": _json, "xlsx": _xlsx,
    "subtitles": _subtitles, "audio": _media("audio"), "video": _media("video"),
}
