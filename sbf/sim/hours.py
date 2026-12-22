"""
Simulation hours: when simulations may use the models.

A shared server answers people's chats with the same models the simulations
load, so the settings can keep simulations to a daily window (say 21:00 to
06:00). Outside it a run waits: nothing new starts, conversations already
going finish. A run started with ``start_now`` (by whoever the settings let
override) ignores the window.
"""

from __future__ import annotations

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from ..settings import SimulationHours, get_settings


def _spec(spec: SimulationHours | None) -> SimulationHours:
    return spec if spec is not None else get_settings().simulation_hours


def _minutes(value: str) -> int:
    hours, minutes = value.split(":")
    return int(hours) * 60 + int(minutes)


def now(spec: SimulationHours | None = None) -> datetime:
    """The time on the clock the hours are written for (aware)."""
    spec = _spec(spec)
    return datetime.now(ZoneInfo(spec.timezone)) if spec.timezone else datetime.now().astimezone()


def limited(spec: SimulationHours | None = None) -> bool:
    """Is there a window at all? (off, or start = end: any time)"""
    spec = _spec(spec)
    return spec.enabled and spec.start != spec.end


def is_open(spec: SimulationHours | None = None, at: datetime | None = None) -> bool:
    spec = _spec(spec)
    if not limited(spec):
        return True
    at = at or now(spec)
    start, end, minute = _minutes(spec.start), _minutes(spec.end), at.hour * 60 + at.minute
    return start <= minute < end if start < end else (minute >= start or minute < end)


def _next(at: datetime, value: str) -> datetime:
    """The next time the clock shows ``value`` after ``at``."""
    hours, minutes = divmod(_minutes(value), 60)
    candidate = at.replace(hour=hours, minute=minutes, second=0, microsecond=0)
    return candidate if candidate > at else candidate + timedelta(days=1)


def opens_at(spec: SimulationHours | None = None, at: datetime | None = None) -> datetime | None:
    """When the window next opens; None while it is open."""
    spec = _spec(spec)
    at = at or now(spec)
    return None if is_open(spec, at) else _next(at, spec.start)


def closes_at(spec: SimulationHours | None = None, at: datetime | None = None) -> datetime | None:
    """When the open window closes; None while it is closed or there is none."""
    spec = _spec(spec)
    at = at or now(spec)
    return _next(at, spec.end) if limited(spec) and is_open(spec, at) else None


def may_override(user: dict, spec: SimulationHours | None = None) -> bool:
    from .. import auth
    return auth.has_role(user, _spec(spec).override)


def state(user: dict | None = None) -> dict:
    """For the web UI: the window, whether it is open, and when that changes."""
    spec = _spec(None)
    at = now(spec)
    opens, closes = opens_at(spec, at), closes_at(spec, at)
    return {"enabled": limited(spec), "start": spec.start, "end": spec.end,
            "timezone": spec.timezone or (at.tzname() or ""), "override": spec.override,
            "open": is_open(spec, at), "now": at.isoformat(timespec="seconds"),
            "opens_at": opens.isoformat(timespec="seconds") if opens else None,
            "closes_at": closes.isoformat(timespec="seconds") if closes else None,
            "can_override": may_override(user, spec) if user else False}
