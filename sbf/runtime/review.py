"""
Reply review (``NodeDef.review``): a check of a long reply before it reaches
the user. A second model call gets the conversation, the material the node's
instruction carried this turn (``NodeDef.context``) and the draft, and returns
the reply to send — the draft with what the material offers for this person
and the draft left out (rag_lab's final check pass).

The user sees the reviewed reply; the model's own history keeps its draft.
Anything that goes wrong sends the draft as written.
"""

from __future__ import annotations

import logging
import time
from typing import TYPE_CHECKING

from ..llm import complete, resolve_spec
from ..rag import RetrievalRequest
from .context import clip

if TYPE_CHECKING:
    from .context import AgentRun

log = logging.getLogger(__name__)

DEFAULT_PROMPT = """You are checking an assistant's draft reply before it is sent. The assistant works from a library of material; here is the conversation so far, the library material the assistant had for this turn, and the draft.

<conversation>
{conversation}
</conversation>

<library_material>
{material}
</library_material>

<draft>
{draft}
</draft>

If the draft is a short question to the person or doesn't give advice yet, return it unchanged.

Otherwise, find what the library material offers for this person's situation and for what they asked that the draft leaves out, or mentions without the material's how-to and when-to-use. Revise the draft to include it, in the same structure, voice and tone, keeping everything in the draft that is correct and still useful. Add nothing the library material doesn't support, keep it organized and easy to scan, and don't mention this review. Return only the reply text."""


async def review_reply(run: "AgentRun", text: str) -> str:
    """The reply to deliver for the draft *text*."""
    review = run.node.node.review
    if review is None or not run.user_facing or len(text.strip()) < review.min_chars:
        return text
    material = {k: v for k, v in run.context_material.items()
                if v and (not review.context or k == review.context)}
    if not material:
        return text
    started = time.perf_counter()
    try:
        spec = (resolve_spec(review.model) if review.model
                else run.node.model_spec.model_copy(update={"reasoning_effort": "low"}))
        conversation = RetrievalRequest(conversation=run.turn.conversation).transcript(8000)
        prompt = (review.prompt.strip() or DEFAULT_PROMPT)
        for key, value in (("{conversation}", conversation),
                           ("{material}", "\n\n".join(material.values())), ("{draft}", text.strip())):
            prompt = prompt.replace(key, value)
        out = await complete(spec, [{"role": "user", "content": prompt}],
                             max_tokens=review.max_output_tokens, temperature=0.3)
    except Exception as exc:
        log.warning("review of %s's reply failed: %s", run.node.id, exc)
        run.trace("review", {"applied": False, "error": clip(f"{type(exc).__name__}: {exc}", 200)})
        return text
    revised = out.text.strip()
    # A cut-off or much shorter answer is not a revision of the draft.
    applied = bool(revised) and out.finish_reason != "length" and len(revised) >= 0.6 * len(text.strip())
    run.trace("review", {"applied": applied, "chars_before": len(text.strip()), "chars_after": len(revised),
                         "changed": applied and revised != text.strip(),
                         "ms": int((time.perf_counter() - started) * 1000)},
              persist={"draft": text, "revised": revised})
    return revised if applied else text
