"""
RAG data: datasets (resource repositories) and their extraction pipeline.

A dataset is defined in the workspace (``DatasetDef``: what to extract, how
to read images, how to chunk) and stored under ``<data>/datasets/<id>/``
(files, items, sections, chunks — see ``store``). Uploaded files go through
``jobs.processor``: conversion (``convert``), vision, field extraction and
chunking (``extract``).
"""

from .convert import file_kind
from .extract import extraction_hash
from .jobs import processor
from .store import DatasetStore

__all__ = ["DatasetStore", "extraction_hash", "file_kind", "processor"]
