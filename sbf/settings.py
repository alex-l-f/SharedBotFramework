"""
Process-wide settings.

Paths come from the environment (``SBF_WORKSPACE``, ``SBF_DATA``); everything
else lives in ``<workspace>/settings.yaml`` so it can be edited from the UI
and versioned with the definitions: model presets, the knowledge backend,
static content mounts.
"""

import os
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

import yaml
from dotenv import load_dotenv
from pydantic import BaseModel, Field, field_validator

from .schemas import ModelSpec

ROOT = Path(__file__).resolve().parent.parent

# API keys (OPENROUTER_API_KEY, GOOGLE_API_KEY, ...) are read by LiteLLM and
# google-genai from the environment.
load_dotenv(ROOT / ".env")

WORKSPACE = Path(os.getenv("SBF_WORKSPACE", ROOT / "workspace")).resolve()
DATA_DIR = Path(os.getenv("SBF_DATA", ROOT / "data")).resolve()


class KnowledgeSettings(BaseModel):
    """The library tools' default backend.

    ``embedding_service``: BotBase's embedding service. ``url`` is its base
    URL; ``processed_root`` holds one folder per library with its
    ``database.db``; ``file_root`` is where resource files (``source_path``)
    resolve. Relative folders are inside the data folder.

    ``datasets``: this framework's own datasets (library id = dataset id).
    A tool binding can pick either backend for itself.
    """
    backend: Literal["embedding_service", "datasets"] = "embedding_service"
    url: str = "http://localhost:8201"
    processed_root: str = ""
    file_root: str = ""
    libraries: dict[str, dict[str, Any]] = Field(default_factory=dict)


class EmbedderSpec(BaseModel):
    """A text embedding model for the retrievers.

    * ``sentence_transformers`` — a local model (GPU when available)
    * ``litellm``               — an embeddings API LiteLLM routes
                                  (e.g. ``openai/text-embedding-3-small``)
    * ``hash``                  — hashed bag of words; no model, lexical only
                                  (tests, offline)
    """
    provider: Literal["sentence_transformers", "litellm", "hash"] = "sentence_transformers"
    model: str = "google/embeddinggemma-300m"
    api_base: str | None = None
    batch_size: int = 32


class StaticMount(BaseModel):
    """A directory served under a URL prefix (e.g. a SCORM course)."""
    prefix: str
    directory: str


class SimulationHours(BaseModel):
    """When simulations may run (see ``sbf.sim.hours``).

    Off: any time. On: only between ``start`` and ``end`` on the clock of
    ``timezone`` (an IANA name such as ``America/Edmonton``; empty: the
    server's own); ``start`` after ``end`` is a window over midnight. A run
    submitted outside it waits. ``override``: the least role that may start
    a run at once anyway.
    """
    enabled: bool = False
    start: str = "21:00"
    end: str = "06:00"
    timezone: str = ""
    override: Literal["editor", "admin"] = "admin"

    @field_validator("start", "end", mode="before")
    @classmethod
    def _clock(cls, value) -> str:
        import re
        if isinstance(value, int) and not isinstance(value, bool) and 0 <= value < 1440:
            # YAML reads an unquoted 21:00 as the number 1260 (minutes).
            value = f"{value // 60:02d}:{value % 60:02d}"
        value = str(value or "").strip()
        m = re.fullmatch(r"(\d{1,2}):(\d{2})", value)
        if not m or int(m[1]) > 23 or int(m[2]) > 59:
            raise ValueError("Times are written HH:MM on a 24-hour clock, e.g. 21:00")
        return f"{int(m[1]):02d}:{m[2]}"

    @field_validator("timezone")
    @classmethod
    def _zone(cls, value: str) -> str:
        value = (value or "").strip()
        if value:
            from zoneinfo import ZoneInfo
            try:
                ZoneInfo(value)
            except Exception:
                raise ValueError(f"Unknown time zone {value!r} (use a name like America/Edmonton, "
                                 "or leave empty for the server's own)") from None
        return value


class Settings(BaseModel):
    default_model: str = "default"
    models: dict[str, ModelSpec] = Field(default_factory=lambda: {
        "default": ModelSpec(provider="openrouter", model="openai/gpt-oss-20b",
                             reasoning_effort="medium"),
    })
    llm_retries: int = 4
    knowledge: KnowledgeSettings = Field(default_factory=KnowledgeSettings)
    embedders: dict[str, EmbedderSpec] = Field(default_factory=lambda: {"default": EmbedderSpec()})
    default_embedder: str = "default"
    # Files processed at once, and LLM calls (vision, extraction) in flight.
    processing_workers: int = 3
    processing_llm_calls: int = 8
    static_mounts: list[StaticMount] = Field(default_factory=list)
    # Where the open_course_page tool looks for SCORM packages (a relative
    # path is inside the data folder, e.g. "scorm" for <data>/scorm).
    scorm_root: str = ""
    # When simulation runs may use the models (off: any time).
    simulation_hours: SimulationHours = Field(default_factory=SimulationHours)


SETTINGS_FILE = WORKSPACE / "settings.yaml"


def scorm_path(root: str | None = None) -> Path | None:
    """The SCORM packages folder (``scorm_root``; relative = inside the data folder)."""
    return data_path(get_settings().scorm_root if root is None else root)


def data_path(value: str | None) -> Path | None:
    """A folder setting: absolute as given, relative = inside the data folder, empty = none."""
    if not value:
        return None
    path = Path(value)
    return path if path.is_absolute() else DATA_DIR / path


@lru_cache(maxsize=1)
def _load(mtime: float) -> Settings:
    if not SETTINGS_FILE.exists():
        return Settings()
    data = yaml.safe_load(SETTINGS_FILE.read_text(encoding="utf-8")) or {}
    return Settings.model_validate(data)


def get_settings() -> Settings:
    """Current settings; re-read whenever settings.yaml changes on disk."""
    mtime = SETTINGS_FILE.stat().st_mtime if SETTINGS_FILE.exists() else 0.0
    return _load(mtime)


def settings_version() -> str | None:
    from .workspace import file_version
    return file_version(SETTINGS_FILE)


def save_settings(settings: Settings, expected_version: str | None = None) -> None:
    """Write settings.yaml; with ``expected_version``, only if it is still at
    that version (else ``workspace.Conflict``)."""
    from .workspace import dump_yaml, versioned_write
    versioned_write("settings", "settings", SETTINGS_FILE, dump_yaml(settings.model_dump(exclude_none=True)),
                    expected_version, lambda: get_settings().model_dump())
