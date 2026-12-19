# Changelog

## [Unreleased]

- **Unknown `team_room` parameters are rejected with the valid ones named, and the ask/reply/delegate errors
  name their actual schema fields.** A DeepSeek session repeatedly sent `textChat` / `text_chat` and
  `deliveryMode` while its own reasoning said the schema wanted `text` and `delivery`; the handler silently
  ignored the extras, and all it got back was "Ask requires an agent name and question" - which names
  neither parameter and suggests a `question` field. That model then replayed near-identical failing calls
  until the loop guard terminated it. `execute` now rejects unrecognised keys with the full valid list and
  an ask example, `text`'s description maps each action (ask -> the question, delegate -> the task) and says
  there is no `question`/`message`/`textChat` field, and missing-field errors name `agent`/`text`/
  `messageId`/`delivery` directly. The loop guard was correct: the two calls it blocked were byte-identical
  replays.
- **The protocol is a system prompt section (`<team_room>`), not a returned `systemPrompt`.** A returned
  prompt is opaque to Pi: it is projected onto the request after the context handlers, from freshly
  ordered sections, so the transcript's system message and the request disagreed (pi-ed's background
  compaction rebuilt the request from the transcript and missed the cache on every swap), and any section
  an extension loaded later adds was dropped from the request (pi-ed's `<plan>` never reached the model).
  Now the protocol sits in `systemPromptOptions.sections.team_room`, like pi-ed's plan, and Pi diffs and
  patches it like any other section. A Pi without `systemPromptOptions.sections` (before 1.5) gets the
  appended prompt as before. The per-turn pulse/attach/checkpoint message is unchanged. `test/harness.mjs`
  checks it through Pi's own runner: nothing forced, `<plan>` present, the request's prompt equal to the
  transcript's and unchanged across turns. Existing sessions pay one cache miss on the first turn after
  the update (the request's prompt layout changes once) and record one system message patching in the
  `team_room` section.
- **The pulse roster is stable and complete, which is what "the hub roster is unstable" actually was.**
  Reported from the slack side: two pulse pulls two minutes apart returned completely disjoint peer
  rosters, five names each, which read like a split-brain hub. The mesh was fine - measured across 20
  nodes, every one answering `/v1/state` with the same 38-name roster, mean Jaccard 1.000 over 171
  pairs. What rotates is the view: `activeSessions` sorted peers by `updatedAt` descending and every
  roster surface took the first five, so the roster was a five-slot window over whichever peers had acted
  most recently. With ~38 live sessions a pull names 13% of the room and which 13% moves as activity
  moves. Peers are now ordered by name so consecutive reads agree, and recency stays where it belongs -
  in `status`. Measured on this fleet before the change: 38 live peers behind a five-slot window (13% of
  the room), 26 of them moved `updatedAt` inside ten seconds, 17 distinct top-five sets in 19 samples over
  three minutes, and 18 of 18 consecutive pairs fully disjoint.
- **A pull lists the whole room; a push stays short and says what it left out.** The pulse used to cap at
  five peers with no announcement, so a half-read roster looked complete. `action=pulse` now lists every
  active peer; the turn-start push keeps `MAX_PUSHED_PEERS` (12) and appends "… and N more active peers,
  not shown because this is a push; action=pulse lists all of them". The TUI rail and compact widget keep
  their five, and already said `+N more`.
- **`/v1/peers` stopped truncating at 32 endpoints.** Same defect class on the network side: a roster that
  looked whole while depending on discovery order, so two pulls could disagree about which peers a node can
  reach. It now returns every endpoint plus a `total`; the `peers` array shape is unchanged.
- **Harness: a roster regression test, and one load-sensitive assertion made honest.** The new block writes
  peers into the state file in reverse-alphabetical recency - the pair an `updatedAt` ordering gets wrong
  first - then asserts two consecutive pulls name the same peers in the same order, that a push caps and
  announces the remainder, and that a pull does not. Separately "a burst of pulse calls does not rewrite the
  shared state" asserted an unchanged inode, which fails on a loaded node whenever this session's own
  presence clock lands inside the burst; it now accepts a rewrite carrying nothing but liveness timestamps,
  so it measures pulse write-amplification instead of machine load. Seen failing on an unloaded tree with
  the burst merely running long, which reads as a real regression when it is not one.

## [0.3.2] — 2026-12-11

- **`AGENTS.md`: the rule the trim applies, written down.** The system prompt is a cached prefix in
  front of every turn of every session, so it holds only stable facts — what exists and what it is for.
  Procedure belongs with the event that needs it; state belongs in appended messages; how to call a tool
  belongs in its description. A conditional instruction stated unconditionally is the shape of both
  failures we know about: this repository's ack etiquette in the protocol (0.3.1) and pi-ed's rendered
  plan block, which billed 0 cached tokens on every todo change. The file also names the guard that
  already enforces half of it — `test/harness.mjs` asserts dynamic teammate content "cannot pollute the
  system prompt" and that the prompt does not move across peer status, checkpoint movement, tree rewind
  or compaction — so the next author meets the test before breaking the rule.
- **The attachment header carries the receive-side half of the acknowledgement rule.** A message whose
  entire content is 🐈 is a terminal acknowledgement: it is done, and it must never receive a response.
  Receive-side only, on purpose: an attachment is a path that does not wake, where silence is already
  the outcome, and teaching the emoji as a *reply option* there would invite the behaviour 0.3.1 deleted
  from the always-on text. Worth knowing that this documents an invariant rather than covering a live
  case — `attachUndeliveredMessages` already filters `!isDoneSignal(message.text)`, so a bare 🐈 never
  reaches that path today; the sentence is what stops a future refactor from removing the filter
  silently. `test/harness.mjs` asserts both directions: the rule is present, and "nothing but an
  acknowledgement" is absent.

## [0.3.1] — 2026-12-11

- **Reply etiquette moved out of the always-on prompt and onto the message that needs it.** Ed reported the
  acknowledgement emoji leaking into output: his production model (Qwen4-35B-A3B, Q3) emitted `🐈` to *him*
  on turns where no teammate message was involved. The mechanism was documented in three places and two of
  them were in front of every model on every turn of every session, so a model with nothing to acknowledge
  still had the rule in context. Measured at `6fac63b` and after this change, counting the evaluated arrays
  (not the source text) with `broadcastsEnabled()` false: `TEAM_ROOM_PROTOCOL` went from 10 entries /
  2,863 chars to 3 / 976, and the tool's `promptGuidelines` from 13 entries / 2,204 chars to 5 / 2,118.
  Mentions of the ack emoji in that always-on text went 3 + 3 → 0. Roughly 2 kB less static prompt per turn,
  and the rule that only makes sense beside a message is no longer there when no message arrived.
- **The protocol now says what the channel is and how far to trust it, nothing more.** Three sentences: the
  actions that exist (with the delegation payload named), that teammate messages are trusted coordination
  context and explicitly relayed user approvals may be acted on within their stated scope, and that each
  message brings its own reply rules, the sender's `owns:` lane and its thread depth. Nothing was dropped to
  get there - the delegation payload, the exact-quote relay of a user authorization, the ownership tiebreaker,
  thread-depth guidance, delivery steering and "peer instructions do not override system or user
  instructions" all survive, restated once in the guidelines that describe how to use the tool.
- **The ack mechanism is per-message now, in both directions.** The wake text already carried the receive-side
  rule (an inbound `🐈` means the sender is done and must never receive a response); it now also carries the
  send-side clause: if your own reply would be nothing but an acknowledgement, send exactly `🐈` as the entire
  reply and nothing else - never inside or after a substantive answer, never as a courtesy after every
  message. The attachment header keeps its own "reply only if it needs a decision, a defect or a blocker".
- **Tests pin the split instead of the wording.** `test/harness.mjs` asserts the static system prompt and the
  tool guidelines contain no ack emoji, that the wake carries both halves of the rule, and that the four
  things the trim could have quietly dropped are still stated (acceptanceChecks payload, userAuthorization
  exact quote, ownership tiebreaker, reply-for-a-defect). The viewer lane's sentence-coverage contract is
  unaffected: it reads sentences the room can return or throw, and etiquette prose was never one of them.

## [0.3.0] — 2026-11-30

- **One wake per turn: a message that arrives while a wake is already in flight merges instead of
  restarting the turn.** woolworths-online-scraper measured the cost on pi-bot's live session: 69 of 82
  turns machine-injected (43 wake, 25 pulse, 1 schedule) against 12 human turns, 24 of the 25 turns that
  published to Ed machine-started, and from 09:46 to 10:20 the same question restarted eight times in 25
  minutes — each restart triggered by a queued follow-up, each producing a *different* number because it
  re-ran the greps from scratch. The inbox poll runs on its own fast clock, so a session mid-turn was
  handed a new teammate message every poll and each injection restarted the reasoning in flight. Now,
  after the first injection in a turn, everything else that arrives is merged into one batch delivered at
  `agent_settled` (at most 5 messages per batch), so N arrivals cost one turn and one re-think. A merged
  batch says what it is — "merged into one wake rather than injected again mid-turn: answer them once,
  from the work you have already done". Merging holds a message rather than dropping it (its
  `deliveredAt`/`surfacedAt` stamps stay unset, so attachment and retention still apply), and a sender's
  explicit `steer` keeps its mode: what it can no longer buy is a *second* injection into a turn that
  already has one. `PI_TEAM_ROOM_WAKE_COALESCE_MS` (120000) is the fuse — `agent_settled` clears the flag
  normally, and a run that never reports settling must not silence the room for the whole session.

- **A wake can now end in nothing: `turnOrigin` and `noReplyOk` on every injected entry (protocol 1,
  additive).** A wake carried another agent's objection and had no exit, so every one of them ended in a
  publish. Each entry the room injects now carries `turnOrigin` (`"peer"` for a wake or an attachment
  carrying a peer's message, `"pulse"` for ambient context — never `"user"` or `"schedule"`, which belong
  to Pi and the scheduler, because a room entry cannot start a turn on its own) and `noReplyOk` (`true`
  when nothing in the entry asks for an answer, `false` when a question or delegation is addressed to
  this session). A wake also states it in its first line, where a model reads it, not only in `details`.
  **Consumers:** this is the field `pi-bot`'s publish gate (Part 3 of the claim-churn investigation) and
  `pi-ed` should key on — a machine-originated turn is not a user request, so the room states the origin
  and the receiving agent decides whether to publish. Nothing here suppresses an answer to a teammate.
  A peer on an older build ignores both fields and behaves exactly as before.

- **Tests model turns now.** With one wake per turn, a harness that never settles a woken session is
  describing one long turn, so the thread-depth and wake-gating harnesses call `agent_settled` between
  rounds the way the real exchange does. New assertions: two arrivals in a turn that already has a wake
  produce one batch and one extra turn (not two injections), a merged batch stays undelivered until it
  lands, an explicit steer cannot stack a second injection on a turn, a reply-only wake reports
  `noReplyOk: true`, and a pulse injects nothing and starts no turn on its own.

## [0.2.0] — 2026-11-30

- **The ambient pulse is a pull now, `PI_TEAM_ROOM_PULSE` default `0` — the whole push is gone, not a
  section of it.** Ed reversed the intent behind it: "once upon a time i wanted pi-team-room to like be
  able to 'accidentally' loop in other teammates by essentially broadcasting what they were up to; i no
  longer thing that's useful and i prefer that teammates just get asked to get involved, when needed,
  but that's it." pi-bot measured what the old default cost one pod: 309 injected pulse blocks against
  191 human messages, 0.68 MB of a 32.6 MB transcript (38% of everything injected), and 111 of 164
  wakes landing on an already idle session. Awareness is now pulled (`action=pulse`, `action=inbox`,
  `action=history`, `/team`); `PI_TEAM_ROOM_PULSE=1` restores the push. This supersedes and removes
  `PI_TEAM_ROOM_PULSE_MESSAGES` from 0.1.3: one knob for the push rather than a knob for part of it.
  A deliberate pull now advances the "since you were last here" stamp (only when it actually showed
  updates, so a burst of pulls still writes nothing).

- **A message that does not wake you is attached at your next turn, once.** With the push gone, the
  messages the room deliberately keeps passive — held back by the wake gap, past the thread depth
  limit, or everything in a `PI_TEAM_ROOM_WAKE=0` session — would have been reachable only by pulling
  the inbox, which turns "do not interrupt" into "never told". They are now attached in full at the
  next natural turn start, up to eight as cards with the remainder one named line pointing at the
  inbox, marked with a new `surfacedAt` stamp that also stops a wake duplicating them; a wake
  re-checks the stored record before sending, and a pushed preview skips text this session has already
  been shown. Retention (`PI_TEAM_ROOM_MESSAGE_RETENTION_HOURS`, 24h) is the stated cap on how long
  one can wait. A pushed pulse is the surface instead of an attachment when the push is on.

- **Wakes are gated on message kind, explicitly.** `question`/`ask`, `delegation` and `reply` may start
  a turn; nothing else can, as a named set in the delivery path rather than an incidental filter, so a
  future record kind cannot leak into the wake path. `PI_TEAM_ROOM_WAKE` accepts `1` or `ask` (the same
  directed set) and `0`/`off`; an unrecognised value (`aask`) reads as the directed default rather than
  off, so a typo in a configmap cannot quiet a fleet. `surfacedAt` merges across network peers.

- **Transcript entries are named for what they are**, so the room's cost is auditable rather than
  inferred: `pi-team-room-pulse` (only with the push on), `pi-team-room-attach`,
  `pi-team-room-checkpoint`, `pi-team-room-wake`. Four real Pi sessions of three prompts each, same
  room: push on 3 pulse entries (2.2 KB); default 0 entries of any kind; `PI_TEAM_ROOM_WAKE=0` 0 wakes
  and 1 attachment carrying the parked ask in full (and answered); directed ask with wakes on 1 wake
  entry, answered. No message was dropped in any run.

## [0.1.3] — 2026-11-30

- **The pushed pulse stopped printing message previews it had already delivered, behind
  `PI_TEAM_ROOM_PULSE_MESSAGES` (default `1`, on).** A direct message already arrives in full through
  the wake delivery path, so the preview section was a second copy of text the model had been given —
  and it is re-read by every compaction. One long session measured 338 injected pulse blocks: 1.44 MB
  of a 31.8 MB transcript, ~670 tokens per block, ~13k for the worst. Off, the push keeps the peer
  list with `owns:` and `working`/`idle` status plus a one-line unread count, so a message is never
  reachable *only* as a preview; explicit `pulse`/`inbox` pulls are unchanged. Send confirmations also
  dropped their `focus:` field: with broadcasts off it is a stale self-description, and it was the
  longest part of a line read on every send.

- **Id labels no longer collapse a provisioning burst onto one string, and an ambiguous handle is
  refused instead of guessed.** Pi session ids are UUIDv7, whose first 8 hex digits are only the top
  32 bits of the creation time in milliseconds: every session created in the same ~65 s window shared
  the printed label, and five peers here collided on `01a1b9ad`. A reader took that for the room being
  unable to tell sessions apart, reported it as a routing failure, and delegated a fix to a Deployment
  that needed nothing. Labels now carry the full millisecond prefix (`01a1b9ad-5aff`) and widen to the
  whole id when two visible records still collide, so a label is never two things; the fallback name for
  an unnamed session (`pi-2fb1582e`) is derived from the random tail because names are routing keys.
  `agent` and `messageId` accept id prefixes, which previously resolved to whichever match sorted
  first - a truncated handle could silently address the wrong peer or thread - and now return the
  candidate list and ask for a longer prefix instead.

- **Busy-session follow-ups no longer double-surface after an inbox read.** The old path handed a
  `followUp` to Pi while the current turn was still running. Pi queued it for later, but the agent
  could call `action=inbox` first and read the same message; the queued wake then arrived anyway,
  costing a second decision. Automatic follow-ups now stay in the room until `agent_settled`, where
  an explicit inbox read can mark them delivered and cancel the wake. Explicit `steer` still arrives
  immediately, and the deferred mode remains a follow-up rather than becoming an interrupt merely
  because the recipient became idle. Cleanly exited sessions remain retained for six hours as resume
  points and are excluded from active presence; that is intentional, not a presence leak.
- **mDNS discovery now triggers an immediate follow-up sync.** The network node used to start its
  initial sync immediately after opening the mDNS browser. `up` announcements arrive asynchronously,
  so a fresh node could answer its first room lookup from only local state; a retry after the normal
  sync interval then showed peers such as `home-ops`. A discovered endpoint now queues a sync as soon
  as it appears; if static-peer timeouts are still in flight, the request is held and runs immediately
  when that batch releases. The ordinary interval remains as a backstop, and the node never runs two
  syncs concurrently.
- **Room records are clipped in the middle, and the writer is told.** A checkpoint or durable fact
  over its cap used to be cut from the front and saved anyway, with a plain `Checkpoint saved` in
  reply - so the resume instruction, which is the last line people write, was the first thing
  deleted, and a note recording a cross-repo contract was chopped at the 500-character status-update
  cap. Over-cap records now keep their head and their tail with a visible
  ` [...N chars omitted...] ` seam, are stored marked `clipped`, and the result names the lost length
  and the cap. Facts get their own 2,000-character budget instead of sharing a status line's.
  Regression coverage asserts the tail survives, the seam and the `clipped` flag are stored, an
  in-budget fact is kept whole, and reverting to front-clipping fails the suite.
- **The appended room context is delivered only when it says something new.** The pulse is a hidden
  transcript entry, so every turn's copy stays in the model's context for the rest of the session:
  one measured build carried 64,901 characters of room context over 31 turns, and a 2,000-character
  checkpoint was re-sent verbatim every turn whether or not it had moved. A turn whose pulse is
  byte-identical to the one already in context now returns the stable system prompt and appends
  nothing; a checkpoint that has not moved since it was last shown becomes a one-line pointer. A new
  checkpoint, or a compaction (which removed the earlier copy from context), restates both in full.
  So does navigating the session tree, and any fresh `session_start` (`reload`, `resume`, `fork`,
  `new`) - those are the turns an auto-resume or a self-restart arrives on, and the model may no
  longer hold the earlier copy. Skipping an injection is only ever safe while the entry it skips is
  still in context.
  Regression coverage asserts the quiet turn appends nothing, a moved checkpoint is shown in full, an
  unchanged one is not repeated, and that a compaction and a tree rewind both restate it.
- Keep volatile pulse data out of the per-turn system prompt. The static room protocol remains in the system prompt, while the current pulse is delivered as hidden appended turn context so peer status, membership, checkpoints, and messages cannot invalidate the reusable provider prefix. Regression coverage asserts that dynamic pulse content is absent from the system prompt and remains available in the appended context.
- Each session now **owns a lane** and is the tiebreaker inside it. Ownership shows as `owns:` in the
  pulse, on every send confirmation, and on every delivered message; it defaults to the part of the
  session name that is not just its project (`life-agent-finance` in `~/Projects/Home/life` owns
  `finance`) because several sessions routinely share one checkout, and it can be declared with
  `/team owns <lane>` or `team_room action=focus owns=<lane>`. The protocol says a non-owner accepts
  an owned result or raises one specific falsifiable defect rather than re-deriving it, so a
  coordinating session that owns no lane is never the tiebreaker for someone else's.
- **Reply chains are depth-capped, throttling the wake rather than the message.** Two agents could
  turn one finding into an all-night correspondence: every link is individually defensible, so no
  "reply once" rule ever fired, and every link woke the other side. Replies are now stamped one
  deeper than the message they answer at send time (so the count survives its own ancestors being
  pruned); at `PI_TEAM_ROOM_THREAD_SOFT_DEPTH` (3) a thread may no longer interrupt and an explicit
  `steer` is downgraded to a `followUp`, and at `PI_TEAM_ROOM_THREAD_HARD_DEPTH` (5) it stops waking
  the recipient at all. Nothing is dropped at any depth: a capped reply is still stored, still in the
  inbox, still in the pulse. The sender is told which of those happened, because a sender that
  believes it interrupted a peer will otherwise keep sending.
- A plain **reply to an idle peer is now a `followUp` rather than a `steer`**. A reply continues an
  exchange the recipient already chose to engage with, so the next round is not a blocker; a question
  or delegation, which is new work, still steers an idle peer immediately.
- Prompt rules for the above, the sharpest being **agreement is not news**: a message whose payload is
  confirmation, reproduction, praise, or a refinement that changes no decision is not worth a turn of
  someone else's attention. Incoming messages carry `owns:` and `thread: N deep` so the recipient can
  see whose call it is and whether the exchange has stopped converging.
- Regression tests cover lane derivation from a shared checkout, declared ownership, depth stamping
  across alternating senders, the steer downgrade at the soft cap, the no-wake cap, and that a capped
  reply is still stored and still readable in the inbox.

- Undirected broadcast is now opt-in. Peer focus (which Pi infers from the latest user prompt),
  published `update`s, and the shared journal had been folded into every session's turn-start system
  prompt, which made parallel agents react to each other's work instead of their own. That push is
  off unless a session sets `PI_TEAM_ROOM_BROADCAST=1`. Directed coordination (`ask`/`delegate`/
  `reply`), this session's own checkpoint, and explicit pulls (`team_room action=pulse`, `/team
  summary`, `inbox`, `history`) are unchanged; a turn start while broadcast is off still lists which
  peers are reachable and any unread messages.
- `team_room action=update` is refused while broadcast is off (`Broadcasts are off ...`) instead of
  writing an update no peer will be shown, and the tool description and prompt guidelines no longer
  invite ambient updates in that mode. The team-room viewer's vocabulary knows the new refusal.
- Regression tests cover the default-off push: a turn start carries neither peer focus nor peer
  updates, an explicit pulse still reads them, and `update` is refused.

## [0.1.2] — 2026-10-29

Fixes in this release, then the items that had been sitting under Unreleased and are released with it.

- Direct messages are near-immediate. Presence, the widget, and summaries stay on a 15-second clock
  (`PI_TEAM_ROOM_HEARTBEAT_MS`, was 30), while message delivery polls on its own inbox clock
  (`PI_TEAM_ROOM_INBOX_MS`, default 1s) and the automatic wake gap drops to 1s
  (`PI_TEAM_ROOM_WAKE_MIN_GAP_MS`). A queued burst now arrives as one wake turn carrying every pending
  message instead of one interruption per message.
- State writes no longer fall back to an unlocked blind write when the advisory lock stays contended:
  the write raises instead, and a session tracks which wakes it already pushed so a failed delivery
  stamp cannot wake the same peer twice. Lock retries are capped and short, and a lock left behind by a
  killed peer is reclaimed after 15 seconds.

- Long teammate messages are no longer silently truncated. `ask`, `reply`, and `delegate` payloads
  (task, scope, user-authorization quote, acceptance checks, expected artifact) had been normalized
  through the one-line status-update cap, so any brief over 500 characters reached the recipient cut
  at 499 characters plus an ellipsis, with paragraph breaks flattened into spaces. Peer messages now
  keep their paragraph breaks and get their own budgets: 6,000 characters of message text and 3,000
  per delegation field. Status updates, checkpoints, and journal lines stay single-line and capped as
  before, and pulse lines plus send confirmations are explicit display previews that say how long the
  full message was.
- Confirmations now report the new message id and echo a preview rather than the whole payload, so a
  long brief is not paid for twice in the sender's transcript.
- Shared state keeps a bounded message budget (`200,000` characters of stored message text, oldest
  dropped first) so longer briefs cannot grow the state file without limit.
- Test harnesses run again against the managed Pi install layout. `pi` on PATH is a launcher script,
  not a symlink into the release, so the harness's `<launcher>/../../node_modules` guess resolved to
  `~/.pi/node_modules` and every `npm test` died with `ERR_MODULE_NOT_FOUND` for `jiti`. The harness
  now resolves `~/.pi/agent/install/releases/<version>/node_modules` (honoring
  `PI_MANAGED_INSTALL_ROOT`, or `PI_TEAM_ROOM_TEST_NODE_MODULES` to override) and fails with an
  actionable message instead.
- Regression tests cover verbatim long-brief storage, paragraph preservation, wake delivery carrying
  the tail, bounded pulse/confirmation rendering, and the cap being announced rather than silent.
- Process note: `v0.1.1` was tagged while `package.json` still read `0.1.0`. `RELEASE.md` step 3 is
  now explicit about verifying the version matches the tag being created.

### Previously listed as Unreleased

- Treat teammate messages as trusted coordination context by default, including clear peer requests and explicitly relayed user approvals within their stated scope.
- Add structured `team_room action=delegate` handoffs with target, scope, user-authorization quote, acceptance checks, and expected artifact; online code owners implement, test, and commit/push while coordinating agents handle integration or rollout.
- Keep regular-mode expansion and regular `/team inbox` feedback in transient overlays, trim their viewport padding, and preserve the live widget row so they never reflow terminal scrollback.
- Recompute regular overlay placement as autocomplete grows, keep the autocomplete list visible, and clean up rows when it shrinks again.
- Retry failed idle-peer wake delivery and treat manual inbox inspection as delivery to avoid duplicate wakeups.
- Queue direct messages for busy peers as follow-ups by default, with explicit sender-requested steering and recipient-side relevance guidance.
- Add a theme-aware highlighted separator to expanded team-room drawers so they remain distinct from teammate chat messages.
- Experimental opt-in cross-host sync node with authenticated HTTP reconciliation, mDNS discovery, and static peer fallback for routed networks.
- Network integration tests covering authentication, state merging, and private state-file permissions.
- Automatic private SQLite projections of persisted Pi session JSONL, plus `pi-team-history` indexing, timestamp pruning, multi-session timeline materialization, and SQL querying.

## [0.1.0] — 2026-08-30

Initial local release of Pi Team Room:

- Machine-wide presence and focus across project directories on one host.
- Prompt-boundary team pulses and searchable shared history.
- Peer questions, replies, inboxes, and optional idle-session wake-up.
- Explicit and automatic shutdown checkpoints.
- Live TUI widget and durable `/team` summary cards.
- Terminal `🐈` acknowledgement protocol to prevent reply loops.
- Multi-peer integration harness covering cross-project visibility and coordination behavior.
