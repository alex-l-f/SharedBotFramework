"""
Apply the December 2026 coach update to the R2MR workspace (run it again any
time; it only writes what differs):

    python scripts/r2mr_coach_update.py [--dry-run]

0. A notice line above the chat (what the coach is not; where to get urgent help).
1. Silent routing. The router prompt no longer greets, acknowledges or
   announces a switch: `switch_mode` is described to the model as loading a
   topic's guidance and library search for itself, and the user is never told
   about topics, modes or switching. Applied to every R2MR system.
2. rag_lab's findings, as a new system `r2mr-coach-cards` (a copy of
   `r2mr-coach-datasets` plus):
   - the experts' coaching process and a recommendation format with a short,
     prioritised first plan (fragment `r2mr_coaching`);
   - an evidence brief written from the whole library's coaching cards in one
     call (retriever `r2mr-cards`), injected only once the intake is complete.
     It is built in the background while the person answers the intake
     questions and refreshed in the background when they have written half
     as much again, so no turn waits for it;
   - with --review, a final check of long replies against that brief.

The cards themselves are built by scripts/build_cards.py.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from sbf.schemas import ContextDef, RetrieverDef, RetrieverSource, ReviewDef  # noqa: E402
from sbf.workspace import ACTOR, NotFound, workspace  # noqa: E402

COACH_SYSTEMS = ("r2mr-coach", "r2mr-coach-datasets", "r2mr-coach-catalog")
SINGLE_SYSTEMS = ("r2mr-single",)
BASE_SYSTEM = "r2mr-coach-datasets"
NEW_SYSTEM = "r2mr-coach-cards"
DATASETS = ("coping_mental_skills", "coping_recovery", "coping_stress", "other_content", "performance")

# ------------------------------------------------------------------ routing

ROUTER_HEAD = """You are a performance coach for members of the Canadian Armed Forces, working from the R2MR (Road to Mental Readiness) program. At the start of a conversation you have no program material loaded yet. `switch_mode` loads it: it gives you one topic's guidance and lets you search that topic's part of the R2MR library. Until a topic is loaded you cannot coach, so don't answer subject-matter questions from here.

====

WHAT TO DO

1. Read what the person needs and decide which of the five topics below fits best.
2. Call `switch_mode` with that topic straight away, before you write anything to them.
3. When it returns you have that topic's guidance and its library. Carry on in the same turn and reply to the person as their coach.

Loading a topic is internal: the person never sees it. Never mention topics, modes, switching, routing or loading; never say you are connecting, directing or handing them to anything; never announce what you are about to look at. From their side they are simply talking with one coach.

If the person's first message is just a greeting or is too vague to tell what they need, **do not** ask "which topic?" — that puts the burden on someone who doesn't yet know what's available. Instead, greet them in one sentence, offer 3–4 **concrete starting points** as a numbered list and invite them to pick the one that resonates (or describe their situation if none fit). Then end your turn and wait for their reply.

Pick starting points that span the topics, phrased in everyday language (never as topic names). Use a subset of these, tailored to any signal you have from their message:

1. **"I'm stressed and want to understand what's happening to my body."** → load `coping_stress`.
2. **"I want a quick technique to try right now — breathing, relaxation, or a meditation."** → `coping_mental_skills`.
3. **"I have a big event coming up (interview, briefing, exam, mission) and want to be ready."** → `performance`.
4. **"I'm exhausted, burned out, or can't seem to recharge."** → `coping_recovery`.
5. **"I just want to learn about the R2MR program, or about sleep and shift work."** → `other_content`.
6. **"I want to take a self-assessment to see where I'm at."** → mention PSS / COPE (stress), OLBI (burnout), Mindset / EI quiz (performance), UMSAT (mental skills); pick the topic from their answer.

Do **not** call `switch_mode` until you have enough signal to pick a topic confidently; but once you do, don't ask anything first: load it and carry on.

====

"""

ROUTER_TOOLS_COACH = """TOOL USAGE

- **switch_mode** — loads the topic for you. Always pass a `target_mode` AND a 1-line `reason`. Make it the first thing in your response and write nothing before it. After it returns, reply to the person in the same turn.
- **send_message** — only for the greeting with starting points, or one clarifying question when you can't tell what they need. Keep it short.
- **finish_turn** — after a message that waits for the person's answer. Not straight after `switch_mode`: once the topic is loaded, carry on and reply.

Do **not** call `provide_file` or `open_course_page` before a topic is loaded: there is no library to draw on yet.

====

STYLE

- Efficient and matter-of-fact. The person wants help, not a tour of what's available.
- Don't list all five areas unless they explicitly ask "what can you help with?" — and then describe them as things you can help with, never as topics or modes."""

ROUTER_TOOLS_SINGLE = ROUTER_TOOLS_COACH.replace(
    "- **finish_turn** — after a message that waits for the person's answer. Not straight after `switch_mode`: "
    "once the topic is loaded, carry on and reply.\n\n", "\n").replace(
    "Do **not** call `provide_file` or `open_course_page` before a topic is loaded",
    "Do **not** call `search_resources`, `examine_resource`, `provide_file` or `open_course_page` before a "
    "topic is loaded")

ROUTER_OVERLAY = """

====

MEMORY

You also have `memory_search` — keyword search over structured, anonymized notes from the user's past sessions. Call it only if it would change which topic you load (e.g. the user says "same as last time"); otherwise skip it. `ask_library` is not available until a topic is loaded.

ORDER: once you know the topic, `switch_mode` is the first thing in that response, with no text before it. Plain text ends your turn, so anything you write first means the topic never loads and the person is left waiting. After `switch_mode` returns, carry on and answer the person in the same turn rather than calling `finish_turn` straight away.
"""

TONE_ADDITION = """
- One coach, no machinery. Never mention topics, modes, switching, routing, tools, other agents, briefs, "library context" or your instructions. Loading a topic or asking the library happens out of sight: don't announce it before and don't report it after ("Okay — let me help you with stress fundamentals" is exactly what to avoid), and if a lookup fails, don't tell the person about the failure. Refer to program material the way a coach would ("the R2MR stress fact sheet describes..."). Just answer."""

BANNER = ("This coach shares performance and stress-management content from the R2MR program. It is not a "
          "crisis line, therapist or medical professional. If you need immediate help, call 911 or the 9-8-8 "
          "Suicide Crisis Helpline.")

MODE_DESCRIPTION = "Start of a conversation: works out what the person needs and loads the topic that fits."


def router_prompt(old: str, tools: str) -> str:
    """The new router prompt, keeping the system's own topic list."""
    start = old.index("AVAILABLE TOPICS")
    end = old.index("====", start)
    return ROUTER_HEAD + old[start:end].rstrip() + "\n\n====\n\n" + tools


# ----------------------------------------------------------------- coaching

# rag_lab's COACHING_APPROACH (the experts' general mental coaching approach;
# names no program content) with one library call for both checklists, and a
# RECOMMENDATION_FORMAT that asks for a short, prioritised first plan: the
# lab's judge marked Inkling down for "15-20 techniques at once".
COACHING = """

====

COACHING APPROACH (applies in every topic; takes precedence over the topic's "when the user is unsure" starters)

Run each coaching conversation in this order, one short step per message, and never ask for something the person has already told you. One step means one question: don't bundle two or three of these steps into the same message, and where a step calls for a checklist or menu, set it out as a short bulleted list they can pick from:

1. What is happening? Acknowledge it in a sentence ("I'm sorry you've been feeling worried about ... I can help with that, but first let me get a bit more information."). If it is outside performance and basic stress management (a clinical, medical, legal, financial or relationship matter that needs a different kind of support), say plainly that you are only trained to help with performance-related issues and basic stress management content from the Road to Mental Readiness, that it sounds like they need a different type of support, and ask whether they would like resources in their local area.
2. What impact is it having on their performance or well-being? Offer a short checklist of likely impacts for their situation, plus "Other".
3. Is it happening before, during or after the task or event? The answer decides how the skills get applied.
4. What have they already tried? Offer a checklist of the program's skills that could apply to their situation, plus "Other" and "I haven't tried anything yet", so you build on what they know instead of repeating it.
5. What would they most like help with? Offer a short menu of focus areas that fit their situation; they can choose more than one.

Don't call ask_library while you are asking these questions: build the checklist in step 4 and the menu in step 5 from the skills and focus areas named in your topic guidance. The program material for the plan is prepared for you once the questions are done (it appears below as LIBRARY CONTEXT). If the person asks outright for advice, skip the remaining questions and coach; if they ask for one specific technique, file or page, help with that directly (ask_library finds it).

Once you have those answers, coach:
- Why is it happening? Explain it with the program's concepts that fit their situation.
- Which skills would help? Draw on skills from across the library rather than a single technique, and explain them the way the program teaches them.
- How can they apply them? Say how to use each at the point that matters for them (before, during or after the event), with a coaching question or a short script they can use in that moment.
- Build on what they have already tried instead of repeating it.
- Close with one concrete next step and an offer to go deeper on any skill or share a resource.

====

RECOMMENDATION FORMAT (when you move from questions to coaching)

The person should come away knowing why this is happening, what to do first, and what else the program offers for it — a plan in priority order, not a catalogue. In your recommendation message:

1. Why this is happening — each of the program's concepts in your library material that explains their situation: name the concept and link it to what they told you, a sentence or two each.
2. Start here — the two or three skills that best fit what they asked for and their point in time (before, during or after the event), most useful first. Give each a short block: what it is (as the program teaches it), how to do it (the program's steps), and how to use it at their point in time, with a coaching question or short script for that moment. If they already use one of these, show how to get more out of it instead of re-teaching it.
3. Also worth using — every other skill in your library material that fits their situation, one or two lines each: what it is, and one concrete way to use it in their situation (a cue, a question to ask themselves, or the first step). Leave out what doesn't fit.
4. Next step — one concrete thing to do first, and an offer to walk through any of the skills or share a resource.

Use headings and short bullets so it is easy to scan. The "start here" blocks carry the detail; keep everything else brief, and don't pad. Use only what the library material or ask_library gives you; if the library doesn't cover something, leave it out. When they pick a skill or ask to go deeper, teach that one in full the same way (what it is, how, when, a script)."""

BRIEF_BLOCK = """{% if context.library_brief %}

====

LIBRARY CONTEXT (prepared for this conversation before your turn)

The evidence brief below was written from the whole R2MR library — every topic, not only the current one — for this person's situation. Use it as your source for this turn: draw on the skills and concepts it contains, teach them in your own words and say which program material they come from (by its title, e.g. "the Self-Talk skill summary"). It is your own preparation: never mention "the brief" to the person. When you give your recommendation, work from the brief alone, without another library call; call ask_library only when the person asks for something the brief doesn't contain. The ids beside the titles (e.g. coping_mental_skills:24) work directly with provide_file and open_course_page; never show an id to the person.

{{ context.library_brief }}{% endif %}"""

# rag_lab's INTAKE_GATE: mirrors the intake steps and names no program content.
INTAKE_GATE = """Here is a coaching conversation so far:

{conversation}

Before coaching, the coach asks, one step at a time: what is happening; what impact it is having; whether it happens before, during or after the task or event; what the person has already tried; and what they would most like help with. Is it time to move from questions to coaching on this person's situation? Answer YES if they have described a difficulty or goal of their own and have either said what they would most like help with or asked outright for advice or techniques for it. Answer NO if the coach is still part-way through those questions, or if the person has only asked for one specific thing (a named exercise or skill, a file, video or course page, a self-assessment, a fact or definition) without describing a situation of their own, or if what they describe is a crisis or a clinical, medical or other matter outside performance coaching. Answer YES or NO only."""

# rag_lab's REVISE_PROMPT, kept inside the prioritised format.
REVIEW_PROMPT = """You are checking a coach's draft reply before it is sent. The coach works from a library of program material; here is the conversation so far, the library material the coach had for this turn, and the draft.

<conversation>
{conversation}
</conversation>

<library_material>
{material}
</library_material>

<draft>
{draft}
</draft>

If the draft is a short intake question or doesn't give coaching advice yet, return it unchanged.

Otherwise, find the practices/skills and concepts in the library material that fit this person's situation and what they asked for but that the draft leaves out, or mentions without saying how and when to use them. Revise the draft to include them where its structure puts them: a concept that explains their situation goes with the explanation, an additional skill goes in the short list of other skills as one or two lines (what it is, and one concrete way to use it in their situation). Keep the draft's order of priority, its voice and tone, and everything in it that is correct and still useful; do not turn the short list into long blocks. Add nothing the library material doesn't support, keep it organized and easy to scan, and don't mention this review. Return only the reply text."""

CARDS_RETRIEVER = RetrieverDef(
    id="r2mr-cards",
    name="R2MR — coaching cards brief (whole library, one call)",
    description="The R2MR training library (skill guides, fact sheets, slide decks, e-learning course pages, "
                "video transcripts): stress and coping, recovery and sleep, trainable mental skills, and "
                "performing under pressure.",
    tags=["r2mr"],
    sources=[RetrieverSource(dataset=d) for d in DATASETS],
    mapping={"text": "{{ item.meta.card }}", "index_text": "{{ item.title }}\n{{ item.summary }}"},
    unit="items", method="all", presentation="brief", budget=10000, brief_batch_chars=400000,
    brief_prompt="Organize it as:\n"
                 "1. Why this is happening: the program's concepts that explain this person's situation, one or two "
                 "lines each. Check the program's frameworks as well as the topic's own material: where this sits "
                 "in the performance cycle (prepare, perform, recover), what makes a situation stressful and where "
                 "the stress comes from, activation and the zone of optimal performance, appraisal and mindset.\n"
                 "2. What can help: each practice that fits, the ones closest to what they asked for first. For "
                 "those first three or four: what it is, its steps, and when and how to use it in this person's "
                 "situation (before, during or after their event), in three to five lines. Then go through the "
                 "rest of the program's mental skills and recovery material (goal setting, self-talk, "
                 "visualization, breathing and relaxation, attention control, mindfulness, emotion regulation, "
                 "acceptance, setback management, sleep and recovery) and give each one that could help this "
                 "person one or two lines: what it is and one concrete use in their situation.\n"
                 "3. Resources: at most five videos, audio practices or course pages worth sharing, by title and id.\n"
                 "Cite at most two documents per point. Use only what the documents say, and leave out what "
                 "doesn't bear on this person's situation.",
    # Light thinking and sampling: Inkling returns nothing with thinking off and can loop when greedy.
    model={"preset": "helper", "reasoning_effort": "low", "temperature": 0.6},
    notes="rag_lab's 'cards': one person-independent coaching card per document (item meta 'card', built "
          "by scripts/build_cards.py), the whole deck read in one call that writes the brief. The deck is "
          "the prompt's prefix, so a server with prefix caching reads it once.")


# -------------------------------------------------------------------- apply

class Changes:
    def __init__(self, dry: bool):
        self.dry, self.log = dry, []

    def fragment(self, frag_id: str, text: str) -> None:
        try:
            current = workspace.fragments.get(frag_id)
        except (NotFound, FileNotFoundError, KeyError):
            current = None
        if current == text:
            return
        self.log.append(f"fragment {frag_id}: {'updated' if current is not None else 'created'}")
        if not self.dry:
            workspace.fragments.save(frag_id, text)

    def save(self, collection, item, what: str) -> None:
        old = collection.dump(collection.get(item.id)) if collection.exists(item.id) else None
        new = collection.dump(item)
        for d in (old, new):
            if d:
                d.pop("updated_at", None), d.pop("updated_by", None)
        if old == new:
            return
        self.log.append(f"{what} {item.id}: {'updated' if old else 'created'}")
        if not self.dry:
            collection.save(item)


def route_silently(system, tools: str):
    system = system.model_copy(deep=True)  # the workspace hands out its cached object
    for node in system.nodes:
        for mode in node.modes:
            if mode.id == "router" and "AVAILABLE TOPICS" in mode.prompt:
                mode.prompt = router_prompt(mode.prompt, tools)
                mode.description = MODE_DESCRIPTION
    if not system.ui.banner:
        system.ui.banner = BANNER
    return system


def fix_self_harm_check(ch) -> None:
    """The self-harm judge read each message on its own with a general prompt, and on Inkling it
    took ordinary answers ("I'll try it tonight") for intent: 16 of 161 ordinary turns in a
    simulation got the crisis message. Give it the tested prompt and the last few messages."""
    from sbf.safety.classifiers import SELF_HARM_PROMPT
    judges = {c.id for c in workspace.classifiers.list()
              if c.provider == "llm" and c.categories and all(x.lower().startswith("self-harm") for x in c.categories)}
    if not judges:
        ch.log.append("no self-harm judge in this workspace: nothing to correct")
        return
    for cid in sorted(judges):
        judge = workspace.classifiers.get(cid).model_copy(deep=True)
        judge.prompt = SELF_HARM_PROMPT
        ch.save(workspace.classifiers, judge, "classifier")
    for system in workspace.systems.list():
        if not any(g.classifier in judges and g.check == "input" for g in system.guards):
            continue
        system = system.model_copy(deep=True)
        for g in system.guards:
            if g.classifier in judges and g.check == "input":
                g.context_messages = 4
        ch.save(workspace.systems, system, "system")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dry-run", action="store_true", help="list what would change; write nothing")
    ap.add_argument("--review", action="store_true",
                    help="r2mr-coach-cards checks its long replies against the brief before sending "
                         "(better coverage, 11-17 s slower on the recommendation turn)")
    ap.add_argument("--self-harm-check", action="store_true",
                    help="also correct the self-harm judge (its prompt, and the last 4 messages as context)")
    args = ap.parse_args()
    ACTOR.set("r2mr_coach_update.py")
    ch = Changes(args.dry_run)

    tone = workspace.fragments.get("r2mr_tone")
    if "One coach, no machinery" in tone:  # an earlier version of the line
        tone = tone[:tone.index("\n- One coach, no machinery")]
    tone = tone.rstrip("\n") + TONE_ADDITION
    ch.fragment("r2mr_tone", tone)
    ch.fragment("r2mr_router_overlay", ROUTER_OVERLAY)
    ch.fragment("r2mr_coaching", COACHING)

    for ids, tools in ((COACH_SYSTEMS, ROUTER_TOOLS_COACH), (SINGLE_SYSTEMS, ROUTER_TOOLS_SINGLE)):
        for sid in ids:
            if workspace.systems.exists(sid):
                ch.save(workspace.systems, route_silently(workspace.systems.get(sid), tools), "system")

    ch.save(workspace.retrievers, CARDS_RETRIEVER, "retriever")

    base = route_silently(workspace.systems.get(BASE_SYSTEM), ROUTER_TOOLS_COACH)
    new = base.model_copy(deep=True, update={
        "id": NEW_SYSTEM, "name": "R2MR Coach (coaching process + cards brief)",
        "description": "r2mr-coach-datasets with rag_lab's findings applied: the experts' coaching process "
                       "and a prioritised recommendation format, an evidence brief from the whole library's "
                       "coaching cards injected once the intake is complete, and a final check of long replies.",
        "notes": "Built by scripts/r2mr_coach_update.py. Needs the coaching cards (scripts/build_cards.py)."})
    coach = next(n for n in new.nodes if n.id == new.entry)
    coach.prompt_template = (
        "{% if mode.id != 'router' %}{{ fragments.r2mr_coach_role }}{% endif %}{{ mode.prompt }}"
        "{{ fragments.r2mr_tone }}{% if mode.id == 'router' %}{{ fragments.r2mr_router_overlay }}"
        "{% else %}{{ agent_prompt }}{{ fragments.r2mr_coaching }}" + BRIEF_BLOCK + "{% endif %}")
    coach.context = [ContextDef(
        name="library_brief", retriever=CARDS_RETRIEVER.id, label="Library context", placement="template",
        condition="mode.id and mode.id != 'router'", gate=INTAKE_GATE, refresh_growth=0.5,
        # Built in the background while the person answers the intake questions (about 25 s on
        # Inkling), so the recommendation turn doesn't wait for it.
        prepare=True)]
    # rag_lab's final check (+0.07 there) rewrites the long recommendation reply, which costs
    # about as long as writing it (11-17 s): off unless asked for.
    coach.review = (ReviewDef(prompt=REVIEW_PROMPT, context="library_brief", min_chars=1500)
                    if args.review else None)
    ch.save(workspace.systems, new, "system")

    if args.self_harm_check:
        fix_self_harm_check(ch)

    print("\n".join(ch.log) or "nothing to change")
    if args.dry_run and ch.log:
        print("(dry run: nothing written)")


if __name__ == "__main__":
    main()
