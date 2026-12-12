# AGENTS.md

Conventions for agents working in this repository. Short on purpose: each rule here is one that cost
us something measurable, and the evidence is named so it can be re-checked rather than believed.

## Keep the system prompt for fixed facts, not procedures

The system prompt is the front of every request the agent makes. It is a **cached prefix**: change one
character and the cache key moves, so the whole conversation in front of the model is re-prefilled. It
is also in front of the model on **every turn of every session**, whether or not the situation it
describes is happening. Both properties make it the wrong place for anything but stable facts.

**The system prompt holds only stable facts — what exists and what it is for. Procedure belongs with
the event that needs it; state belongs in appended messages; how to call a tool belongs in its
description. A conditional instruction stated unconditionally is the shape of both failures we know
about.**

| where | belongs there |
|---|---|
| system prompt (`TEAM_ROOM_PROTOCOL`) | what exists and what it is for; stable for the life of the session |
| tool `description` / `promptGuidelines` | a cheat sheet for calling `team_room`: which actions exist, which fields matter |
| the wake or attachment that needs it | procedure: how to reply to *this* message, what its `owns:` lane and thread depth mean |
| appended messages | state: pulse, inbox contents, checkpoint text. Anything that moves |

### Why, measured

- **This repository, commit `421a3d5` (2026-12-11 UTC; `pi-ed/AGENTS.md` dates it 2026-12-12).** The
  acknowledgement-emoji etiquette sat in the system-prompt protocol, so every session was told how to
  close an exchange it had not had. A small model (Qwen4-35B-A3B, Q3) began replying to its human with
  the emoji on turns where no teammate had written at all. The rule already travelled with each
  teammate message, where it belongs; the system-prompt copy was pure leakage. Measured on the
  evaluated arrays: `TEAM_ROOM_PROTOCOL` 10 entries / 2,863 chars -> 3 / 976, `promptGuidelines`
  13 / 2,204 -> 5 / 2,118, and mentions of the emoji in always-on text 3 + 3 -> 0.
- **`pi-ed`, `extensions/plan.ts` (2026-12-10).** A rendered plan block inside the system prompt meant
  every goal or todo change rewrote the prefix, so the request billed **0 cached tokens and the whole
  conversation re-prefilled** — and todos move most turns. Fixed with a static pointer there and the
  state appended as messages instead.

### Rules

1. Do not put in the system prompt anything that only matters when a particular event occurs — deliver
   it with that event. The wake text and the attachment header are where reply procedure lives here,
   including both halves of the acknowledgement rule.
2. Do not put in the system prompt anything that changes during a session — append it as a message.
3. Keep what does live there to a cheat sheet: the channel, its actions, and how far to trust a
   teammate message. A new addition should be a sentence or two, not a section.
4. Prefer the tool description for "how to call this" and the event text for "how to respond to this".
   Procedural prose in `promptGuidelines` is still in front of every turn, so the same test applies.
5. When trimming guidance that tests assert on, keep the behaviour and change the wording, or change
   the test deliberately and say why in the commit. Do not delete an assertion to make a trim pass.

### The guard already exists — meet it before you break it

`test/harness.mjs` asserts this property from the enforcement side, and a future author should find
the test before breaking the rule:

- dynamic teammate content **"cannot pollute the system prompt"**, and direct messages stay out of it;
- the system prompt does not move when peer status changes, a checkpoint moves, a tree rewinds or a
  compaction happens (only the static protocol and `roomUse` are in it, which is also why
  `before_agent_start` keeps volatile room context out of the returned `systemPrompt`);
- as of `421a3d5`: no acknowledgement emoji in the system prompt or in `promptGuidelines`, both halves
  of the rule present on the wake, and four checks that a trim did not quietly drop the delegation
  payload, the exact `userAuthorization` quote, the ownership tiebreaker, or reply-for-a-defect.

If you are about to add prose to a system prompt, ask what it costs on a session that never needs it.
That question is the whole rule.