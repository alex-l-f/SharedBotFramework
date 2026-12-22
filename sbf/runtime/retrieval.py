"""
Context injection: retrieve before the model runs (``NodeDef.context``).

Each context source names a retriever; its material is computed when the
node's instruction is built and cached on the run per (question, scope), so
it is retrieved once per turn — and again only if a mode switch changes the
question or the scoped dataset mid-turn. The material reaches the prompt as
``{{ context.<name> }}`` and, unless placed by the template, is appended to
the instruction under its label. Its items join the run's resources.

Three options make a source last across turns (``_kept``, per chat):
``gate`` holds retrieval back until a yes/no check of the conversation says
yes (then it stays open), ``refresh_growth`` keeps the material from an
earlier turn until the user has written that much more, and ``prepare``
builds the material in the background between turns, so that a slow source
(a whole-library brief) never makes the user wait for it.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Mapping
from typing import TYPE_CHECKING

import time
from collections import OrderedDict

from ..knowledge import add_dataset_items
from ..llm import complete
from ..rag import RetrievalRequest, run_retriever
from ..rag.retriever import _helper_spec
from ..workspace import NotFound, workspace
from .context import clip
from .prompts import _env, base_variables, mode_variables, render

if TYPE_CHECKING:
    from .context import AgentRun

log = logging.getLogger(__name__)


def _true(expression: str, variables: dict) -> bool:
    try:
        return bool(_env.compile_expression(expression, undefined_to_none=True)(**variables))
    except Exception as exc:
        log.warning("context condition %r failed: %s", expression, exc)
        return False


# What gated / kept sources remember between turns: (chat, node, source) ->
# {"open", "text", "items", "user_chars", "scope"}. In memory only: after a
# restart the gate is asked again and the material rebuilt.
_kept: "OrderedDict[tuple, dict]" = OrderedDict()
_KEPT_MAX = 4000

# Background builds (``prepare``): one per (chat, node, source) at a time, and few at once
# overall so that they don't crowd out the replies people are waiting for.
_preparing: dict[tuple, asyncio.Task] = {}
_PREPARE_AT_ONCE = 2
_prepare_slots: asyncio.Semaphore | None = None
PREPARE_WAIT_SECONDS = 120

GATE_WRAPPER = "Here is a conversation so far:\n\n{conversation}\n\n{question}\n\nAnswer YES or NO only."


def _memory(run: "AgentRun", name: str) -> dict:
    key = (run.turn.chat_id, run.node.id, name)
    entry = _kept.get(key)
    if entry is None:
        entry = _kept[key] = {"open": False, "text": "", "items": [], "user_chars": 0, "scope": None,
                              "built": None, "traced": False}
        while len(_kept) > _KEPT_MAX:
            _kept.popitem(last=False)
    else:
        _kept.move_to_end(key)
    return entry


def _user_chars(conversation: list[dict]) -> int:
    return sum(len(m.get("content") or "") for m in conversation if m.get("role") == "user")


def _prepare(c, defn, run: "AgentRun", entry: dict, question: str, scope) -> None:
    """Start building the source's material from the conversation so far, unless a build is
    already running or nothing was written since the last one. The result lands in *entry*."""
    global _prepare_slots
    key = (run.turn.chat_id, run.node.id, c.name)
    task = _preparing.get(key)
    if task is not None and not task.done():
        return
    conversation = list(run.turn.conversation)
    written = _user_chars(conversation)
    if entry["text"] and entry["scope"] == scope and written <= entry["user_chars"]:
        return
    if _prepare_slots is None:
        _prepare_slots = asyncio.Semaphore(_PREPARE_AT_ONCE)
    slots = _prepare_slots

    turn = run.turn

    async def build():
        # The reply first: a build must not slow down the turn that started it.
        for _ in range(480):
            if turn.has_responded:
                break
            await asyncio.sleep(0.25)
        started = time.perf_counter()
        try:
            async with slots:
                result = await run_retriever(defn, RetrievalRequest(
                    question=question, conversation=conversation, budget=c.budget, datasets=scope))
        except Exception:
            log.exception("context %s: background build failed", c.name)
            return
        if result.text and _kept.get(key) is entry:
            meta = result.pack.meta
            entry.update(text=result.text, items=[p.item_key for p in result.pack.items()], scope=scope,
                         user_chars=written, traced=False,
                         built={"ms": int((time.perf_counter() - started) * 1000),
                                "llm_calls": meta.get("llm_calls"), "cost": meta.get("cost")})

    task = asyncio.get_running_loop().create_task(build())
    _preparing[key] = task
    task.add_done_callback(lambda t: _preparing.pop(key, None) if _preparing.get(key) is t else None)


async def _await_prepared(run: "AgentRun", name: str) -> None:
    """A build started on an earlier turn and still running: wait for it."""
    task = _preparing.get((run.turn.chat_id, run.node.id, name))
    if task is not None and not task.done():
        await asyncio.wait([task], timeout=PREPARE_WAIT_SECONDS)


async def _gate_open(c, defn, run: "AgentRun") -> bool:
    """Ask the gate question once per turn; any trouble opens the gate."""
    key = (c.name, "\x00gate")
    if key in run.context_cache:
        return run.context_cache[key] == "yes"
    transcript = RetrievalRequest(conversation=run.turn.conversation).transcript(12000)
    prompt = (c.gate.replace("{conversation}", transcript) if "{conversation}" in c.gate
              else GATE_WRAPPER.format(conversation=transcript, question=c.gate.strip()))
    started = time.perf_counter()
    answer, opened = "", True
    try:
        spec = _helper_spec(defn)
        thinking = (spec.reasoning_effort or "none").lower() != "none"
        out = await complete(spec, [{"role": "user", "content": prompt}],
                             max_tokens=1500 if thinking else 8, temperature=0.0)
        answer = out.text.strip()
        opened = not answer.upper().lstrip("*\"' ").startswith("NO")
    except Exception as exc:
        log.warning("context %s: gate check failed: %s", c.name, exc)
        answer = f"{type(exc).__name__}: {exc}"
    run.trace("context_gate", {"name": c.name, "open": opened, "answer": clip(answer, 60),
                               "ms": int((time.perf_counter() - started) * 1000)})
    run.context_cache[key] = "yes" if opened else "no"
    return opened


async def node_context(run: "AgentRun", state: Mapping) -> dict[str, str]:
    """``{name: material}`` for the run's node in the current state."""
    sources = run.node.node.context
    if not sources:
        return {}
    compiled = run.turn.system
    variables = base_variables(compiled, run.node, state, run)
    variables["mode"] = mode_variables(run.node, state, variables)
    out: dict[str, str] = {}
    for c in sources:
        out[c.name] = ""
        if c.condition and not _true(c.condition, variables):
            continue
        scope = None
        if c.scope_state_key:
            value = state.get(c.scope_state_key)
            if not value:
                continue
            scope = [str(value)]
        question = (render(c.question, variables).strip() if c.question
                    else run.request or run.turn.user_message)
        key = (c.name, question, tuple(scope or ()))
        if key in run.context_cache:
            out[c.name] = run.context_cache[key]
            continue
        kept = _memory(run, c.name) if (c.gate or c.prepare or c.refresh_growth is not None) else None
        try:
            defn = compiled.retrievers.get(c.retriever) or workspace.retrievers.get(c.retriever)
            if c.gate and not kept["open"]:
                if not await _gate_open(c, defn, run):
                    # Get it ready meanwhile, once there is something to go on.
                    if c.prepare and sum(m.get("role") == "user" for m in run.turn.conversation) >= 2:
                        _prepare(c, defn, run, kept, question, scope)
                    continue
                kept["open"] = True
            if c.prepare and not kept["text"]:  # nothing ready yet: a build under way is worth waiting for
                await _await_prepared(run, c.name)
            if kept is not None and (c.prepare or c.refresh_growth is not None) and kept["text"] \
                    and kept["scope"] == scope:
                written = _user_chars(run.turn.conversation)
                fresh = written < kept["user_chars"] * (1 + (c.refresh_growth or 0.0)) \
                    or written <= kept["user_chars"]
                if fresh or c.prepare:
                    if not fresh:  # use what there is now; the newer one is for the next turn
                        _prepare(c, defn, run, kept, question, scope)
                    data = {"name": c.name, "retriever": c.retriever, "kept": True,
                            "chars": len(kept["text"]), "user_chars": written,
                            "built_at_user_chars": kept["user_chars"]}
                    persist = None
                    if kept.get("built") and not kept.get("traced"):  # a background build, first use
                        data.update(prepared=True, built_ms=kept["built"]["ms"],
                                    llm_calls=kept["built"]["llm_calls"], cost=kept["built"]["cost"])
                        persist = {"text": kept["text"], "items": kept["items"]}
                        kept["traced"] = True
                    run.trace("context", data, persist=persist)
                    run.context_cache[key] = kept["text"]
                    add_dataset_items(run.resources, kept["items"])
                    out[c.name] = kept["text"]
                    continue
            result = await run_retriever(defn, RetrievalRequest(
                question=question, conversation=run.turn.conversation, budget=c.budget, datasets=scope))
        except (NotFound, Exception) as exc:  # retrieval trouble never breaks the turn
            log.exception("context %s: retrieval failed", c.name)
            run.trace("context_error", {"name": c.name, "retriever": c.retriever,
                                        "error": clip(f"{type(exc).__name__}: {exc}", 300)})
            run.context_cache[key] = ""
            continue
        meta = result.pack.meta
        run.trace("context", {
            "name": c.name, "retriever": c.retriever, "question": clip(question, 200), "scope": scope,
            "chars": len(result.text), "selected": meta.get("selected"), "ms": (meta.get("ms") or {}).get("total"),
            "llm_calls": meta.get("llm_calls"), "cost": meta.get("cost")},
            persist={"text": result.text, "queries": meta.get("queries"),
                     "items": [p.item_key for p in result.pack.items()]})
        run.context_cache[key] = result.text
        # Ids the model sees in the material resolve in delivery/memory tools.
        items = [p.item_key for p in result.pack.items()]
        add_dataset_items(run.resources, items)
        if kept is not None and result.text:
            kept.update(text=result.text, items=items, scope=scope, built=None,
                        user_chars=_user_chars(run.turn.conversation))
        out[c.name] = result.text
    run.context_material = {k: v for k, v in out.items() if v}
    return out
