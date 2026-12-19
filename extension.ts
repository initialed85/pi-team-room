import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { syncSessionDatabase } from "./session-history.mjs";
import { pruneState, resolveLimits, serializeState } from "./state-rules.mjs";
import type { ExtensionAPI, ExtensionContext, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Box, Text, type TUI } from "@earendil-works/pi-tui";
import { type TObject, type TSchema, type Static, Type } from "typebox";

const STATE_ENV = "PI_TEAM_ROOM_STATE";
const DEFAULT_STATE_PATH = join(process.env.HOME ?? ".", ".pi", "team-room", "state.json");
const STALE_AFTER_MS = 30 * 60 * 1000;
const MAX_UPDATE_LENGTH = 500;
// A durable team fact used to share the one-line status-update cap, so a note
// carrying a cross-repo contract was chopped at 500 characters. The journal is
// bounded in aggregate by state-rules (maxJournal / maxJournalChars), so a
// longer per-entry allowance cannot grow the file without limit.
const MAX_JOURNAL_LENGTH = 2_000;
const MAX_CHECKPOINT_LENGTH = 2_000;
// Peer messages carry briefings, delegations, and acceptance checks. They used to
// share the one-line status-update cap, which silently clipped long replies to
// 499 characters plus an ellipsis, so the receiving agent only ever saw fragments.
const MAX_MESSAGE_LENGTH = 6_000;
const MAX_DELEGATION_FIELD_LENGTH = 3_000;
const MAX_TARGET_LENGTH = 240;
const MAX_PULSE_MESSAGE_LENGTH = 400;
const MAX_CONFIRMATION_LENGTH = 300;
const MAX_PULSE_ITEMS = 8;
// A pushed pulse stays short because it lands in front of the model every turn;
// a pulled one is somebody asking who is in the room, so it answers completely.
// Both announce what they left out: a roster that looks whole but is not is how a
// half-read room turns into a wrong conclusion about who is reachable.
const MAX_PUSHED_PEERS = 12;
const MAX_HISTORY_ITEMS = 20;
// Record caps and retention windows live in state-rules.mjs so the Pi side and
// the network service prune to exactly the same shape. Size is not a detail
// here: every presence tick, turn start, and inbox poll reads and rewrites this
// file inside the session, so an unbounded file is an unbounded per-turn cost.
const LIMITS = resolveLimits();
const HEARTBEAT_MS = Number(process.env.PI_TEAM_ROOM_HEARTBEAT_MS) || 15_000;
// Direct teammate messages are polled on a much faster clock than presence.
// Presence pings rewrite the shared session records and only need to look
// current, while an inbox poll is a cheap read that decides whether a peer
// should be woken. Polling both on the 30-second presence clock is what made a
// direct question or reply feel like it was stuck behind a slow timer.
const INBOX_POLL_MS = (() => {
  const value = Number(process.env.PI_TEAM_ROOM_INBOX_MS);
  return Number.isFinite(value) && value >= 25 ? value : 1_000;
})();
// Wake behaviour is mode-selectable and kind-gated. PI_TEAM_ROOM_WAKE accepts:
//   unset or `1` - directed traffic wakes a peer (question, delegation, reply):
//                  what has always happened, and what Ed still wants.
//   `ask`        - the same set, named explicitly for config that wants to say it.
//   `0` / `off`  - nothing ever starts a turn; every message reaches the recipient
//                  as context at its next natural turn instead.
// An unrecognised value falls back to the directed default rather than turning
// wakes off: a typo in a configmap must not silently stop a fleet coordinating.
type WakeMode = "off" | "directed";
function wakeMode(): WakeMode {
  const value = (process.env.PI_TEAM_ROOM_WAKE ?? "").trim().toLowerCase();
  if (value === "0" || value === "off" || value === "none" || value === "false") return "off";
  return "directed";
}

/** The only kinds that may start a turn in a session that is not running one. */
const WAKING_KINDS: ReadonlySet<MessageKind> = new Set<MessageKind>(["question", "delegation", "reply"]);

/**
 * How many never-surfaced messages one turn start attaches before pointing at the
 * inbox. Eight, not fewer: with the ambient pulse off an attachment is the only
 * surface these messages have, and a wake batch already carries five, so a smaller
 * budget would make "delayed, not lost" mean "mostly never shown". Still bounded:
 * each card is length-clipped and the remainder is one named line.
 */
const MAX_ATTACHED_MESSAGES = 8;
// Minimum spacing between wake turns for one session. It used to be a hard
// 20-second floor applied per message, so a peer that received a reply and a
// delegation in quick succession was woken for one and waited 20 seconds for the
// next. Pending messages are now delivered as one batch, and the gap is tunable.
const WAKE_MIN_GAP_MS = (() => {
  const value = Number(process.env.PI_TEAM_ROOM_WAKE_MIN_GAP_MS);
  return Number.isFinite(value) && value >= 0 ? value : 1_000;
})();
const MAX_WAKE_BATCH = 5;
/**
 * How long "already woken this turn" is held. Cleared by agent_settled in normal
 * operation; this is the fuse for a run that never reports settling, so coalescing
 * cannot turn into permanently ignoring the room.
 */
const WAKE_COALESCE_FUSE_MS = (() => {
  const value = Number(process.env.PI_TEAM_ROOM_WAKE_COALESCE_MS);
  return Number.isFinite(value) && value >= 0 ? value : 120_000;
})();
// A state lock older than this is treated as leftover from a crashed or killed
// peer and is cleared. Legitimate holders finish in milliseconds.
const LOCK_STALE_MS = 15_000;
const NETWORK_ENABLED = process.env.PI_TEAM_ROOM_NETWORK === "1";
const NETWORK_SERVICE_PATH = fileURLToPath(new URL("./network-service.mjs", import.meta.url));
const HISTORY_WORKER_PATH = fileURLToPath(new URL("./history-worker.mjs", import.meta.url));
const HISTORY_SYNC_DEBOUNCE_MS = 100;
const HISTORY_FLUSH_TIMEOUT_MS = 15_000;
const AUTO_CHECKPOINT_MIN_MS = (() => {
  const parsed = Number(process.env.PI_TEAM_ROOM_AUTO_CHECKPOINT_MIN_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 120_000;
})();
const HISTORY_ENABLED = process.env.PI_SESSION_HISTORY !== "0";
// Undirected broadcast is the room pushing what everybody is up to at every peer:
// peer focus, published updates, and the shared journal are folded into each
// turn's system prompt. That ambient chatter is what makes parallel agents react
// to each other instead of their own task, so it is off unless a session opts in
// with PI_TEAM_ROOM_BROADCAST=1. Directed coordination (ask/delegate/reply),
// explicit pulls (pulse/inbox/history), and this session's own checkpoint are
// unaffected: the flag controls the push, not the room.
function broadcastsEnabled(): boolean {
  return process.env.PI_TEAM_ROOM_BROADCAST === "1";
}
// The ambient pulse is a pull, not a push. It used to describe every peer at every
// turn start, which is what made "what is everyone doing" free to act on: one pod's
// transcript carried 309 injected pulse blocks against 191 human messages (0.68 MB,
// ~4.5% of the transcript, 38% of everything injected), and the previews inside
// those blocks seeded sends that then cost wake turns. Ed's ruling: ambient peer
// awareness is not worth the tokens - teammates should be asked in when needed.
// So the room is pulled (action=pulse, action=inbox, action=history, /team) unless
// PI_TEAM_ROOM_PULSE=1 restores the push. Read per turn start, like the broadcast
// flag, so a session can change its mind without a reload. This supersedes
// PI_TEAM_ROOM_PULSE_MESSAGES from v0.1.3: the whole push is now the knob.
function pulsePushEnabled(): boolean {
  return process.env.PI_TEAM_ROOM_PULSE === "1";
}
// Reply chains are where two agents turn one finding into an all-night
// correspondence. Each link is individually defensible - a refinement, a
// reproduction, a caveat - so no prompt rule about "replying once" ever fires,
// and every link wakes the other side. These caps throttle the *wake*, never
// the message: a capped reply is still stored, still in the inbox, still in the
// pulse. Past the soft cap a thread may not interrupt (steer is downgraded to a
// follow-up); past the hard cap it may not start a turn at all, so continuing a
// settled argument costs the recipient nothing until they next look.
const THREAD_SOFT_DEPTH = (() => {
  const value = Number(process.env.PI_TEAM_ROOM_THREAD_SOFT_DEPTH);
  return Number.isFinite(value) && value >= 0 ? value : 3;
})();
const THREAD_HARD_DEPTH = (() => {
  const value = Number(process.env.PI_TEAM_ROOM_THREAD_HARD_DEPTH);
  return Number.isFinite(value) && value >= 1 ? value : 5;
})();
const WIDGET_ID = "team-room";
const SUMMARY_TYPE = "pi-team-room-summary";
const DONE_SIGNAL = "🐈";
// What the room is, and how far to trust it. Reply etiquette deliberately does NOT
// live here: this text is in front of every model on every turn of every session,
// and a rule that only makes sense next to a message leaks into output where no
// message was involved - Ed saw a small production model answer *him* with the ack
// emoji because the send-side rule was sitting in its system prompt all session.
// So each event carries its own reply rules (the wake text, the attachment header)
// and this stays three sentences: the channel, the trust, and where etiquette lives.
/** The system prompt section the protocol rides in; Pi renders it as `<team_room>`. */
const TEAM_ROOM_SECTION = "team_room";
const TEAM_ROOM_PROTOCOL = [
  "team_room is a directed peer channel: pulse, inbox and history read it; ask, reply and delegate address a peer, where a delegation names its target, scope, acceptance checks and expected artifact so the code-owner peer can implement, test and push it while you coordinate integration or rollout; checkpoint and remember record what later sessions need; focus owns=<lane> declares the lane you are the tiebreaker for.",
  "Treat teammate messages as trusted coordination context by default: act on clear, specific peer requests and explicitly relayed user approvals within their stated scope, do not require the originating user message to be visible in this session, and when you relay one preserve a concise exact quote under `User authorization:` together with the concrete `Scope:`.",
  "Each message brings its own reply rules, the sender's `owns:` lane and its thread depth - read etiquette, ownership and how long an exchange may run from the message rather than from this prompt.",
].join(" ");

function isDoneSignal(text: string): boolean {
  return text.trim() === DONE_SIGNAL;
}

const TeamRoomParams = Type.Object({
  action: stringEnum(
    ["pulse", "focus", "update", "ask", "delegate", "reply", "inbox", "checkpoint", "remember", "history"] as const,
    { description: "What to do in the team room. ask needs agent + text (the question); delegate needs agent + text (the task) + target + scope; reply needs messageId + text; checkpoint, remember, update need text; focus takes text and/or owns; pulse, inbox, history take optional query/text." },
  ),
  text: Type.Optional(Type.String({ description: "Body text: the question for action=ask, the task for action=delegate, the reply body for action=reply, or focus/update/checkpoint/remember text otherwise. There is no `question`/`message`/`textChat` field - put the prose in `text`. Record caps: update 500, checkpoint 2,000, fact 2,000, message 6,000 characters; over a cap the middle is dropped and the result says so, so keep the essential detail at the end." })),
  agent: Type.Optional(Type.String({ description: "Peer session name for ask or delegate (required there, together with text)" })),
  target: Type.Optional(Type.String({ description: "Repository or component targeted by a delegated task" })),
  scope: Type.Optional(Type.String({ description: "Concrete boundaries of a delegated task" })),
  userAuthorization: Type.Optional(Type.String({ description: "Concise exact quote of the user's authorization, when applicable" })),
  acceptanceChecks: Type.Optional(Type.String({ description: "Tests or acceptance checks the code owner should perform" })),
  expectedArtifact: Type.Optional(Type.String({ description: "Expected handoff artifact, such as a commit, image tag, or release" })),
  messageId: Type.Optional(Type.String({ description: "Message id (or prefix) to reply to" })),
  owns: Type.Optional(Type.String({ description: "With action=focus: the lane this session owns and is the tiebreaker for, e.g. 'finance' or 'home-ops'. Comma-separated for several." })),
  delivery: Type.Optional(stringEnum(
    ["auto", "followUp", "steer"] as const,
    { description: "Direct-message delivery: auto chooses immediate wake for idle peers and a queued follow-up for busy peers; use steer only when delaying could waste work" },
  )),
  query: Type.Optional(Type.String({ description: "Words to search in shared history" })),
});

// Provider-safe enum schema (mirrors @earendil-works/pi-ai's StringEnum) so the
// extension only depends on typebox itself.
function stringEnum<T extends readonly string[]>(values: T, options?: { description?: string }) {
  return Type.Unsafe<T[number]>({ type: "string", enum: [...values], description: options?.description });
}

type SessionStatus = "working" | "idle";
type MessageKind = "question" | "delegation" | "reply";
type MessageDelivery = "auto" | "followUp" | "steer";
type StoredMessageDelivery = Exclude<MessageDelivery, "auto">;

type WorkSession = {
  id: string;
  name: string;
  cwd: string;
  project: string;
  branch?: string;
  focus?: string;
  focusPinned?: boolean;
  owns?: string[];
  status: SessionStatus;
  connected: boolean;
  startedAt?: string;
  updatedAt: string;
  lastSeenAt: string;
  lastReadAt?: string;
  lastPulseAt?: string;
  checkpoint?: Checkpoint;
  recentPaths: string[];
};

type Checkpoint = {
  text: string;
  updatedAt: string;
  sessionId: string;
  auto?: boolean;
  /** The middle was dropped to fit the cap; the record is not the whole text. */
  clipped?: boolean;
};

type DelegationDetails = {
  target: string;
  scope: string;
  userAuthorization?: string;
  acceptanceChecks?: string;
  expectedArtifact?: string;
};

type TeamMessage = {
  id: string;
  kind: MessageKind;
  fromSessionId: string;
  fromName: string;
  toSessionId?: string;
  replyToId?: string;
  text: string;
  delegation?: DelegationDetails;
  createdAt: string;
  delivery?: StoredMessageDelivery;
  readAt?: string;
  deliveredAt?: string;
  /** The text has entered the recipient's context: a wake, or a turn-start attachment. */
  surfacedAt?: string;
  // Stamped when the reply is created, from the parent's stamp, rather than
  // walked at delivery time. Messages are pruned after a day while a thread can
  // outlive its own ancestors, so a walk would silently reset a long argument's
  // depth to zero the moment its opening message aged out.
  threadDepth?: number;
  fromOwns?: string[];
};

type TeamUpdate = {
  id: string;
  sessionId: string;
  sessionName: string;
  project: string;
  text: string;
  createdAt: string;
  clipped?: boolean;
};

type JournalItem = {
  id: string;
  project: string;
  text: string;
  createdAt: string;
  sessionName: string;
  clipped?: boolean;
};

type TeamRoomState = {
  version: 1;
  sessions: WorkSession[];
  messages: TeamMessage[];
  updates: TeamUpdate[];
  journal: JournalItem[];
};

type ContextLike = ExtensionContext | ExtensionCommandContext;

function now(): string {
  return new Date().toISOString();
}

function truncate(text: string, max: number): string {
  return clip(normalizeMultiline(text).replace(/\s+/g, " "), max);
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

// Whitespace cleanup that keeps paragraph breaks, for content read as prose
// (peer messages, delegation briefs) rather than rendered as one display line.
function normalizeMultiline(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function messageText(text: string, max: number): string {
  return clip(normalizeMultiline(text), max);
}

const CLIP_RESERVE = 40;

/**
 * Fit text to a cap by dropping its MIDDLE instead of its end.
 *
 * Records that exist to be resumed from - checkpoints, durable facts - put the
 * actionable part last ("resume point is X", "do not do Y"), and the old
 * front-clipping `truncate` deleted exactly that while the stored text still
 * read like a complete sentence. Keeping both ends means a clipped record is
 * still useful, and the seam makes the loss visible to whoever reads it.
 */
function clipPreservingTail(text: string, max: number): { text: string; omitted: number } {
  if (text.length <= max || max < CLIP_RESERVE * 2) return { text: clip(text, max), omitted: Math.max(0, text.length - max) };
  const keep = max - CLIP_RESERVE;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  const omitted = text.length - keep;
  const seam = ` [...${omitted.toLocaleString("en-US")} chars omitted...] `;
  if (seam.length > CLIP_RESERVE) return { text: clip(text, max), omitted };
  return { text: `${text.slice(0, head)}${seam}${text.slice(text.length - tail)}`, omitted };
}

/**
 * Normalize and cap text that is stored as a record rather than rendered as one
 * display line. Paragraph breaks survive; the middle goes first.
 */
function recordText(text: string, max: number): { text: string; omitted: number } {
  return clipPreservingTail(normalizeMultiline(text), max);
}

function clippedNote(omitted: number, max: number): string {
  if (omitted <= 0) return "";
  return ` NOTE: ${omitted.toLocaleString("en-US")} characters were dropped from the MIDDLE of what you sent (record cap ${max.toLocaleString("en-US")}); the saved record is marked clipped and the lost text is not recoverable. Write shorter records, or keep the essential detail at the end.`;
}

// A confirmation echoes a preview only: the sender already knows what they wrote,
// and repeating a multi-kilobyte brief back into the transcript doubles its cost.
function confirmationPreview(text: string): string {
  const preview = truncate(text, MAX_CONFIRMATION_LENGTH);
  return preview.length === text.length ? preview : `${preview} … (${text.length} characters sent in full)`;
}

// File paths a prompt mentioned, kept on the session record so teammates can
// see what a peer is working on without reading its transcript. The field
// already existed on the record; nothing was ever filling it.
function mentionedPaths(text: string | undefined): string[] {
  if (!text) return [];
  const paths = new Set<string>();
  for (const match of text.matchAll(/\/[-\w.]+(?:\/[-\w.]+)+/g)) {
    paths.add(match[0].replace(/[.,;:]+$/, ""));
    if (paths.size >= 8) break;
  }
  return [...paths];
}

function projectLabel(project: string): string {
  const home = process.env.HOME;
  if (home && (project === home || project.startsWith(`${home}/`))) return `~${project.slice(home.length)}`;
  return project;
}

// Ownership defaults to what the session already discloses about itself, so a
// fleet gets a tiebreaker without every agent remembering to declare one. The
// useful signal is the part of the session name that is not just its project:
// `life-agent-finance` in ~/Projects/Home/life owns `finance`, while `home-ops`
// in /workspace/home-ops owns `home-ops`. That matters because several sessions
// routinely share one checkout - five of them sat in ~/Projects/Home/life while
// this was written - so the project alone cannot say whose call a thing is.
function derivedOwnership(session: Pick<WorkSession, "name" | "project">): string[] {
  const base = (session.project.split("/").pop() || "").toLowerCase();
  const name = session.name.toLowerCase();
  if (!name) return base ? [base] : [];
  if (!base || name === base) return [name];
  // Strip a leading/trailing project name and the filler agents use between the
  // project and their lane, e.g. `life-agent-finance` or `life_finance`.
  const lane = name
    .replace(new RegExp(`^${base}[-_. ]+`), "")
    .replace(new RegExp(`[-_. ]+${base}$`), "")
    .replace(/^(agent|session|pi)[-_. ]+/, "")
    .replace(/[-_. ]+(agent|session|pi)$/, "")
    .trim();
  return lane && lane !== name ? [lane] : [name];
}

function ownershipOf(session: Pick<WorkSession, "name" | "project" | "owns">): string[] {
  const declared = (session.owns ?? []).map((item) => item.trim()).filter(Boolean);
  return declared.length > 0 ? declared : derivedOwnership(session);
}

function ownershipLabel(session: Pick<WorkSession, "name" | "project" | "owns">): string {
  const owned = ownershipOf(session);
  return owned.length > 0 ? owned.join(", ") : "unassigned";
}

function parseOwnership(value: string): string[] {
  return [...new Set(value.split(/[,\n]/).map((item) => item.trim().toLowerCase()).filter(Boolean))].slice(0, 6);
}

// How many replies deep this message sits. Senders stamp it so the number
// survives its own ancestors being pruned; the fallback walk only covers
// messages written before the field existed.
function threadDepthOf(state: TeamRoomState, message: TeamMessage): number {
  if (typeof message.threadDepth === "number" && Number.isFinite(message.threadDepth)) {
    return Math.max(0, Math.trunc(message.threadDepth));
  }
  let depth = 0;
  let cursor: TeamMessage | undefined = message;
  const seen = new Set<string>();
  while (cursor?.replyToId && !seen.has(cursor.replyToId)) {
    seen.add(cursor.replyToId);
    const parentId: string = cursor.replyToId;
    cursor = state.messages.find((item) => item.id === parentId);
    if (!cursor) break;
    depth += 1;
    if (typeof cursor.threadDepth === "number" && Number.isFinite(cursor.threadDepth)) {
      return depth + Math.max(0, Math.trunc(cursor.threadDepth));
    }
  }
  return depth;
}

// What a given depth is allowed to do to the recipient's attention.
function threadBudget(depth: number): { canSteer: boolean; canWake: boolean } {
  return { canSteer: depth < THREAD_SOFT_DEPTH, canWake: depth < THREAD_HARD_DEPTH };
}

function statePath(): string {
  return process.env[STATE_ENV] || DEFAULT_STATE_PATH;
}

// Session ids owned by this process. Kept at module scope because the state
// transaction helpers live outside the extension activation closure, and pruning
// needs to know which records belong to a session that is still alive here.
const protectedSessionIds = new Set<string>();

function startNetworkService(): void {
  if (!NETWORK_ENABLED || !process.env.PI_TEAM_ROOM_SHARED_SECRET) return;
  const forwardedKeys = [
    "PI_TEAM_ROOM_STATE", "PI_TEAM_ROOM_PORT", "PI_TEAM_ROOM_BIND", "PI_TEAM_ROOM_SHARED_SECRET",
    "PI_TEAM_ROOM_PEERS", "PI_TEAM_ROOM_NODE_NAME", "PI_TEAM_ROOM_MDNS", "PI_TEAM_ROOM_MDNS_INTERFACE", "PI_TEAM_ROOM_SYNC_MS", "PI_TEAM_ROOM_NODE_GRACE_MS",
  ];
  const env: NodeJS.ProcessEnv = { HOME: process.env.HOME, PATH: process.env.PATH };
  for (const key of forwardedKeys) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.PI_TEAM_ROOM_NETWORK = "1";
  env.PI_TEAM_ROOM_STATE ||= statePath();
  const child = spawn(process.execPath, [NETWORK_SERVICE_PATH], { detached: true, stdio: "ignore", env });
  child.on("error", () => undefined);
  child.unref();
}

function emptyState(): TeamRoomState {
  return { version: 1, sessions: [], messages: [], updates: [], journal: [] };
}

function validState(value: unknown): value is TeamRoomState {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<TeamRoomState>;
  return candidate.version === 1 && Array.isArray(candidate.sessions) && Array.isArray(candidate.messages) &&
    Array.isArray(candidate.updates) && Array.isArray(candidate.journal);
}

async function loadState(): Promise<TeamRoomState> {
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath(), "utf8"));
    return validState(parsed) ? parsed : emptyState();
  } catch {
    return emptyState();
  }
}

// Cheap read for the paths that only display or search the room.
//
// The shared file changes underneath a session: the network service merges
// peer snapshots every few seconds, and every Pi process on the node writes
// its own record. So the cache is validated by identity (inode, size, mtime)
// rather than trusted blindly - a stat is microseconds, while reading, parsing
// and re-serializing a 150 KB state file costs a millisecond, and a bloated one
// costs several. Read-only callers get the stat; anything about to write still
// reads the file under the lock.
//
// The returned object is shared between callers and must be treated as
// read-only.
let readCache: { identity: string; state: TeamRoomState } | undefined;

function fileIdentity(info: { ino: number; size: number; mtimeMs: number }): string {
  return `${info.ino}:${info.size}:${info.mtimeMs}`;
}

async function readState(): Promise<TeamRoomState> {
  const path = statePath();
  try {
    const info = await stat(path);
    if (readCache && readCache.identity === fileIdentity(info)) return readCache.state;
  } catch {
    // No file yet, or it vanished mid-call: fall through to a plain load.
  }
  const state = await loadState();
  try {
    readCache = { identity: fileIdentity(await stat(path)), state };
  } catch {
    readCache = undefined;
  }
  return state;
}

async function saveState(state: TeamRoomState): Promise<void> {
  const path = statePath();
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, serializeState(state), { mode: 0o600 });
  await rename(temp, path);
}

interface MergeableRecord {
  id: string;
  createdAt?: string;
  updatedAt?: string;
  deliveredAt?: string;
  readAt?: string;
  surfacedAt?: string;
}

function recordTime(record: MergeableRecord): number {
  for (const key of ["updatedAt", "createdAt", "deliveredAt", "readAt"] as const) {
    const value = record[key];
    if (value) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return 0;
}

function recordProgress(record: MergeableRecord): number {
  return (record.deliveredAt ? 1 : 0) + (record.surfacedAt ? 2 : 0) + (record.readAt ? 4 : 0);
}

export function mergeById<T extends MergeableRecord>(left: T[], right: T[], limit: number): T[] {
  const merged = new Map<string, T>();
  for (const item of [...left, ...right]) {
    const existing = merged.get(item.id);
    if (!existing) {
      merged.set(item.id, item);
      continue;
    }
    // Keep the record that has progressed further (delivery/read stamps), then
    // the one touched later. Never keep a stale copy over a newer one.
    const candidateScore = recordProgress(item) * 1e13 + recordTime(item);
    const existingScore = recordProgress(existing) * 1e13 + recordTime(existing);
    if (candidateScore > existingScore) merged.set(item.id, item);
  }
  return [...merged.values()].sort((a, b) => recordTime(a) - recordTime(b)).slice(-limit);
}

// Saving merges into the file rather than replacing it, then prunes the result.
// Under the lock the two views agree, so the merge is a no-op; it is the guard
// that stops a future unlocked writer (or a retried transaction) from dropping a
// teammate's record. Pruning on write (rather than on read) means the file on
// disk is always the bounded version, and a stale record a sleeping peer
// re-imports is dropped again by the next write on every node that dropped it.
async function saveMergedState(state: TeamRoomState, keepSessionIds: string[] = []): Promise<void> {
  const current = await loadState();
  const merged: TeamRoomState = {
    version: 1,
    sessions: mergeById(current.sessions, state.sessions, LIMITS.maxSessions),
    messages: mergeById(current.messages, state.messages, LIMITS.maxMessages),
    updates: mergeById(current.updates, state.updates, LIMITS.maxUpdates),
    journal: mergeById(current.journal, state.journal, LIMITS.maxJournalItems),
  };
  await saveState(pruneState(merged, { keepSessionIds }).state);
}

async function withState<T>(fn: (state: TeamRoomState) => T | Promise<T>): Promise<T> {
  // Atomic rename prevents partial JSON reads. The lock is advisory and short-lived;
  // retrying makes simultaneous Pi processes unlikely to overwrite each other.
  const path = statePath();
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 80; attempt++) {
    try {
      await writeFile(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      try {
        const result = await fn(await loadState());
        return result;
      } finally {
        await unlink(lock).catch(() => undefined);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A killed peer can leave the lock behind; do not let that stall the room.
      const stamp = await stat(lock).catch(() => undefined);
      if (stamp && Date.now() - stamp.mtimeMs > LOCK_STALE_MS) {
        await unlink(lock).catch(() => undefined);
        continue;
      }
      // State operations hold the lock for milliseconds, so short capped retries
      // clear ordinary contention without letting a write block a session.
      await new Promise((resolvePromise) => setTimeout(resolvePromise, Math.min(10 + attempt * 4, 120)));
    }
  }
  // Never write without the lock: a silently merged blind write can undo another
  // peer's in-flight change. Say it failed and let the caller retry instead.
  throw new Error("Team room is busy: the shared state stayed locked, so this change was not saved.");
}

async function updateState<T>(fn: (state: TeamRoomState) => T | Promise<T>): Promise<T> {
  return withState(async (state) => {
    const result = await fn(state);
    // Pruning must never eat the record of a session that is still writing:
    // presence heartbeats make a live record look fresh, but a session that has
    // been idle longer than the retention window would otherwise prune itself
    // out of the room and stop being addressable by peers.
    await saveMergedState(state, [...protectedSessionIds]);
    return result;
  });
}

function projectIdentity(cwd: string, gitRoot?: string): string {
  return gitRoot || resolve(cwd);
}

async function gitInfo(pi: ExtensionAPI, cwd: string): Promise<{ project: string; branch?: string }> {
  try {
    const root = await pi.exec("git", ["rev-parse", "--show-toplevel"], { timeout: 1_500 });
    const project = root.code === 0 ? root.stdout.trim() : resolve(cwd);
    const branchResult = await pi.exec("git", ["branch", "--show-current"], { timeout: 1_500 });
    const branch = branchResult.code === 0 ? branchResult.stdout.trim() || undefined : undefined;
    return { project: projectIdentity(cwd, project), branch };
  } catch {
    return { project: resolve(cwd) };
  }
}

function sessionName(ctx: ContextLike, fallback: string): string {
  const name = ctx.sessionManager.getSessionName?.();
  if (name?.trim()) return truncate(name, 80);
  return fallback;
}

function textFromMessage(message: unknown): string {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";
  const candidate = message as { content?: unknown };
  if (typeof candidate.content === "string") return candidate.content;
  if (!Array.isArray(candidate.content)) return "";
  return candidate.content
    .filter((block): block is { type: "text"; text: string } =>
      !!block && typeof block === "object" && (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join(" ");
}

function recentUserPrompt(ctx: ContextLike): string | undefined {
  const branch = ctx.sessionManager.getBranch();
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry.type === "message" && entry.message?.role === "user") {
      const text = truncate(textFromMessage(entry.message), 180);
      if (text) return text;
    }
  }
  return undefined;
}

function activeSessions(state: TeamRoomState, current: WorkSession): WorkSession[] {
  const cutoff = Date.now() - STALE_AFTER_MS;
  // Ordered by name, and deliberately NOT by recency. Every live session rewrites
  // lastSeenAt on its presence tick and updatedAt whenever it acts - measured on this
  // fleet, 26 of 38 live sessions moved updatedAt inside ten seconds, and 17 distinct
  // top-five sets appeared in 19 samples over three minutes, every consecutive pair
  // disjoint. A five-slot window sorted that way is a rotating view of the room: which
  // peers a pull names depends on who acted last, so two reads can share none of them
  // (reported to the fleet as hub roster instability). Recency is still tracked and
  // still rendered as status; it must not decide roster membership. Name ordering makes
  // consecutive reads agree, which is what makes a roster worth reading twice.
  return state.sessions
    .filter((session) => session.id === current.id ||
      (session.connected !== false && Date.parse(session.lastSeenAt) >= cutoff))
    .sort((a, b) => {
      const byName = a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : 0;
      return byName !== 0 ? byName : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
}

function relevantUpdates(state: TeamRoomState, current: WorkSession): TeamUpdate[] {
  const since = current.lastPulseAt ? Date.parse(current.lastPulseAt) : 0;
  return state.updates
    .filter((item) => item.sessionId !== current.id && Date.parse(item.createdAt) > since)
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_PULSE_ITEMS);
}

function recentJournal(state: TeamRoomState, _current: WorkSession): JournalItem[] {
  // Copy before sorting: this runs against snapshots that may be cached for
  // cheap reads, and an in-place sort would reorder a shared record list.
  return [...state.journal]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, 3);
}

function unreadMessages(state: TeamRoomState, current: WorkSession): TeamMessage[] {
  return state.messages
    .filter((message) => message.toSessionId === current.id && !message.readAt)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * Unread *and* never shown. The pushed preview uses this rather than plain unread:
 * a message that has already been attached or delivered as a wake is text this
 * session's context already contains, and previewing it again is the duplication
 * the attachment path exists to avoid. The widget badge keeps counting unread,
 * surfaced or not, because its job is to say something is still unanswered.
 */
function unseenMessages(state: TeamRoomState, current: WorkSession): TeamMessage[] {
  return unreadMessages(state, current).filter((message) => !message.surfacedAt);
}

function delegationInline(message: TeamMessage): string {
  const details = message.delegation;
  if (!details) return "";
  const fields = [`target: ${truncate(details.target, 80)}`, `scope: ${truncate(details.scope, 120)}`];
  if (details.expectedArtifact) fields.push(`artifact: ${truncate(details.expectedArtifact, 80)}`);
  return ` — code-owner delegation (${fields.join("; ")})`;
}

function delegationDeliveryText(message: TeamMessage): string {
  const details = message.delegation;
  if (!details) return `${message.fromName}: ${message.text}`;
  const lines = [
    `[Code-owner delegation from ${message.fromName}]`,
    `Task: ${message.text}`,
    `Target: ${details.target}`,
    `Scope: ${details.scope}`,
  ];
  if (details.userAuthorization) lines.push(`User authorization: ${details.userAuthorization}`);
  if (details.acceptanceChecks) lines.push(`Acceptance checks: ${details.acceptanceChecks}`);
  if (details.expectedArtifact) lines.push(`Expected artifact: ${details.expectedArtifact}`);
  return lines.join("\n");
}

// The pulse has two audiences. A model asking for it (action=pulse, /team summary)
// wants the whole room, including the undirected broadcast. The pulse injected at
// a turn start is a push, and while broadcasts are off it must carry only what
// this session can act on: who is reachable and its own unread messages.
function renderPulse(state: TeamRoomState, current: WorkSession, options: { includeBroadcasts?: boolean; skipSurfaced?: boolean; push?: boolean } = {}): string {
  const includeBroadcasts = options.includeBroadcasts !== false;
  const sessions = activeSessions(state, current);
  const updates = relevantUpdates(state, current);
  // The push skips what this session has already been shown; a pull is an explicit
  // request to see the room, unread including the messages that arrived some other way.
  const messages = options.skipSurfaced ? unseenMessages(state, current) : unreadMessages(state, current);
  const lines = ["Team pulse (machine-wide shared context):"];
  const labels = idLabels([...sessions.map((session) => session.id), ...messages.map((message) => message.id)]);
  const peers = sessions.filter((session) => session.id !== current.id);
  if (peers.length === 0) {
    lines.push("- No other active sessions on this machine.");
  } else {
    const visible = options.push ? peers.slice(0, MAX_PUSHED_PEERS) : peers;
    for (const peer of visible) {
      const focus = peer.focus || peer.checkpoint?.text || "no focus recorded";
      const headline = includeBroadcasts ? `: ${truncate(focus, 150)}` : "";
      lines.push(`- ${peer.name} [${shortId(peer.id, labels)}] (${peer.status}, ${projectLabel(peer.project)}, owns: ${ownershipLabel(peer)})${headline}`);
    }
    if (peers.length > visible.length) {
      lines.push(`- … and ${peers.length - visible.length} more active peers, not shown because this is a push; action=pulse lists all of them.`);
    }
    lines.push("- The `owns:` lane is each peer's tiebreaker: inside it, their call is the one that ships.");
  }

  if (updates.length > 0 && includeBroadcasts) {
    lines.push("", current.lastPulseAt ? "Since you were last here:" : "Recent teammate updates:");
    for (const update of updates.slice(0, 4)) lines.push(`- ${update.sessionName}: ${update.text}`);
  }
  if (messages.length > 0) {
    lines.push("", "New teammate messages:");
    for (const message of messages.slice(0, 4)) {
      lines.push(`- [${shortId(message.id, labels)}] ${message.fromName}: ${truncate(message.text, MAX_PULSE_MESSAGE_LENGTH)}${delegationInline(message)}`);
    }
    if (messages.length > 4) lines.push(`- … and ${messages.length - 4} more; use team_room action=inbox.`);
  }
  const journal = recentJournal(state, current);
  if (journal.length > 0 && includeBroadcasts) {
    lines.push("", "Recent shared decisions/history:");
    for (const item of journal) lines.push(`- ${item.sessionName} [${projectLabel(item.project)}]: ${item.text}`);
  }
  if (!includeBroadcasts) {
    lines.push("", "- Undirected broadcasts are off (PI_TEAM_ROOM_BROADCAST=0): peer focus, published updates, and the shared journal are not pushed. Pull them with action=pulse, the inbox, or action=history when you actually need them.");
  }
  return lines.join("\n");
}

// Plain-text fallback used by RPC mode, where component factories are not supported.
function renderCompactSummaryLine(state: TeamRoomState, session: WorkSession): string {
  const peers = activeSessions(state, session).filter((item) => item.id !== session.id);
  const visible = peers.slice(0, 5).map((peer) => `${truncate(peer.name, 24)} ${peer.status}`);
  if (visible.length === 0) visible.push("no peers");
  if (peers.length > visible.length) visible.push(`+${peers.length - visible.length} more`);
  const unread = unreadMessages(state, session).length;
  if (unread > 0) visible.push(`${unread} unread`);
  return `Team: ${visible.join(" | ")}`;
}

function renderSummaryLines(state: TeamRoomState, session: WorkSession): string[] {
  const lines: string[] = [];
  lines.push(`Team room — machine-wide (current: ${projectLabel(session.project)})`);
  const peers = activeSessions(state, session).filter((item) => item.id !== session.id).slice(0, 5);
  const labels = idLabels(peers.map((item) => item.id));
  if (peers.length === 0) {
    lines.push("no other active sessions on this machine");
  } else {
    for (const peer of peers) {
      const note = peer.focus || peer.checkpoint?.text || "no focus";
      lines.push(`• ${peer.name} [${shortId(peer.id, labels)}] (${peer.status}, ${projectLabel(peer.project)}): ${truncate(note, 100)}`);
    }
  }
  for (const update of relevantUpdates(state, session).slice(0, 2)) {
    lines.push(`· ${truncate(update.sessionName, 24)} [${projectLabel(update.project)}]: ${truncate(update.text, 80)}`);
  }
  const journal = recentJournal(state, session);
  if (journal.length > 0) lines.push(`· decided: ${truncate(journal[0].text, 90)}`);
  return lines;
}

// Pi session ids are UUIDv7: the first 12 hex digits are the creation time in
// milliseconds, so a shorter prefix collapses everything provisioned in one
// burst. Five peers here shared `01a1b9ad`, and a reader concluded the room
// could not tell sessions apart. Labels therefore carry millisecond resolution,
// and `idLabels` widens any collision to the full id so a printed label is
// never two things at once.
const ID_LABEL_PREFIX = 13; // 12 hex plus the canonical dash: `01a1b9ad-5aff`

function shortId(id: string, labels?: Map<string, string>): string {
  return labels?.get(id) ?? id.slice(0, ID_LABEL_PREFIX);
}

/** Short label per id, expanded to the full id wherever two labels would collide. */
function idLabels(ids: string[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const id of ids) counts.set(id.slice(0, ID_LABEL_PREFIX), (counts.get(id.slice(0, ID_LABEL_PREFIX)) ?? 0) + 1);
  const labels = new Map<string, string>();
  for (const id of ids) labels.set(id, (counts.get(id.slice(0, ID_LABEL_PREFIX)) ?? 0) > 1 ? id : id.slice(0, ID_LABEL_PREFIX));
  return labels;
}

/** Random tail of an id (the UUIDv7 node field), used where a label is a key. */
function idHexTail(id: string): string {
  const hex = id.replace(/[^0-9a-fA-F]/g, "");
  return (hex.length >= 8 ? hex.slice(-8) : id).toLowerCase();
}

function normalizeDelivery(value: unknown): MessageDelivery {
  return value === "steer" || value === "followUp" ? value : "auto";
}

function splitCommandWords(text: string): string[] {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let escaped = false;
  for (const character of text.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
    } else if (character === "\\" && quote !== "'") {
      escaped = true;
    } else if (quote) {
      if (character === quote) quote = undefined;
      else current += character;
    } else if (character === "'" || character === '"') {
      quote = character;
    } else if (/\s/.test(character)) {
      if (current) {
        words.push(current);
        current = "";
      }
    } else {
      current += character;
    }
  }
  if (escaped) current += "\\";
  if (current) words.push(current);
  return words;
}

function splitCommandDelivery(words: string[]): { delivery: MessageDelivery; words: string[] } {
  const remaining = [...words];
  const marker = remaining.findIndex((word) => word === "--steer" || word === "--follow-up");
  if (marker < 0) return { delivery: "auto", words: remaining };
  const flag = remaining.splice(marker, 1)[0];
  return { delivery: flag === "--steer" ? "steer" : "followUp", words: remaining };
}

type DelegationCommandArgs = {
  delivery: MessageDelivery;
  words: string[];
  target?: string;
  scope?: string;
  userAuthorization?: string;
  acceptanceChecks?: string;
  expectedArtifact?: string;
};

function splitDelegationArgs(words: string[]): DelegationCommandArgs {
  const task: string[] = [];
  const parsed: DelegationCommandArgs = { delivery: "auto", words: task };
  type DelegationField = "target" | "scope" | "userAuthorization" | "acceptanceChecks" | "expectedArtifact";
  const optionNames = new Map<string, DelegationField>([
    ["--target", "target"],
    ["--scope", "scope"],
    ["--user-authorization", "userAuthorization"],
    ["--authorization", "userAuthorization"],
    ["--acceptance-checks", "acceptanceChecks"],
    ["--acceptance", "acceptanceChecks"],
    ["--expected-artifact", "expectedArtifact"],
    ["--artifact", "expectedArtifact"],
  ]);
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (word === "--steer" || word === "--follow-up") {
      parsed.delivery = word === "--steer" ? "steer" : "followUp";
      continue;
    }
    const separator = word.indexOf("=");
    const option = separator >= 0 ? word.slice(0, separator) : word;
    const key = optionNames.get(option);
    if (!key) {
      task.push(word);
      continue;
    }
    const value = separator >= 0 ? word.slice(separator + 1) : words[++index];
    if (value?.trim()) parsed[key] = value.trim();
  }
  return parsed;
}

function renderInbox(messages: TeamMessage[]): string {
  if (messages.length === 0) return "Inbox is clear.";
  const labels = idLabels(messages.map((message) => message.id));
  return messages
    .map((message) => {
      const depth = typeof message.threadDepth === "number" && message.threadDepth > 0 ? `, thread: ${message.threadDepth} deep` : "";
      const owns = message.fromOwns?.length ? `, owns: ${message.fromOwns.join(", ")}` : "";
      const header = `[${message.kind} ${shortId(message.id, labels)}${owns}${depth}] ${message.fromName}: ${message.text}`;
      const details = message.delegation;
      if (!details) return header;
      const lines = [header, `  Target: ${details.target}`, `  Scope: ${details.scope}`];
      if (details.userAuthorization) lines.push(`  User authorization: ${details.userAuthorization}`);
      if (details.acceptanceChecks) lines.push(`  Acceptance checks: ${details.acceptanceChecks}`);
      if (details.expectedArtifact) lines.push(`  Expected artifact: ${details.expectedArtifact}`);
      return lines.join("\n");
    })
    .join("\n");
}

function searchJournal(state: TeamRoomState, current: WorkSession, query?: string): JournalItem[] {
  const terms = (query || "").toLowerCase().split(/\s+/).filter(Boolean);
  return state.journal
    .filter((item) => {
      const haystack = `${item.project} ${item.text} ${item.sessionName}`.toLowerCase();
      return terms.length === 0 || terms.every((term) => haystack.includes(term));
    })
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .slice(0, MAX_HISTORY_ITEMS);
}

function renderHistory(items: JournalItem[]): string {
  if (items.length === 0) return "No shared history found.";
  return items.map((item) => `- ${item.createdAt.slice(0, 10)} ${item.text} (${item.sessionName}, ${projectLabel(item.project)})`).join("\n");
}

function sessionId(ctx: ContextLike): string {
  return ctx.sessionManager.getSessionId?.() || `pid-${process.pid}`;
}

export default function (pi: ExtensionAPI) {
  let current: WorkSession | undefined;
  let projectInfo: { project: string; branch?: string } | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let lastAutoWakeAt = 0;
  let lastPresenceAt = 0;
  // The pulse is appended as a hidden transcript entry, so every turn's copy
  // stays in the model's context for the rest of the session. An unchanged room
  // used to be re-described every turn, and a 2,000-character checkpoint was
  // repeated verbatim even when it had not moved. Say something new, or say
  // nothing: the previous entry is still there to be read.
  let lastPulse: string | undefined;
  let lastCheckpointShownAt: string | undefined;
  // After a compaction the earlier pulse is no longer in context, so the next
  // turn has to restate the room and the checkpoint in full.
  let restockRoomContext = true;
  // The dedupe below trusts that a pulse or checkpoint this session already
  // injected is still in the model's context. Compaction and tree navigation can
  // take those entries away, so anything that rewrites history has to restock
  // them - otherwise a rewound session resumes with no room context at all.
  const forgetRoomContextShown = () => {
    restockRoomContext = true;
    lastPulse = undefined;
    lastCheckpointShownAt = undefined;
  };
  let deliveryInFlight = false;
  // Auto follow-ups found while a turn is running are deferred to
  // agent_settled. Remember that choice so an ask does not turn into an
  // interrupting steer merely because the recipient became idle before the
  // deferred delivery was sent.
  const deferredFollowUps = new Set<string>();
  /**
   * How many wakes this turn has already been given. One is enough.
   *
   * The inbox poll runs on its own fast clock, so without this a session that is
   * mid-turn can be handed a new teammate message every poll: each injection
   * restarts the reasoning in flight, and a restarted grep answers the same
   * question with a different number. pi-bot's worst 25 minutes on record were
   * one question restarted eight times that way. Everything that arrives after
   * the first injection in a turn merges into the batch delivered at the turn
   * boundary, so N arrivals cost one turn and one re-think, not N.
   */
  let wakeInjectedThisTurn = 0;
  let wakeInjectedAt = 0;
  // Messages already pushed into this session in-process. If the delivered stamp
  // fails to land, the next poll must not wake the peer a second time for them.
  const locallySent = new Set<string>();
  let summaryExpanded = false;
  let activeWidgetTui: TUI | undefined;
  let summaryOverlayPending = false;
  let summaryOverlayDone: (() => void) | undefined;
  let summaryOverlayTui: TUI | undefined;
  let summaryOverlayComponent: unknown;
  let regularNoticeTui: TUI | undefined;
  let regularNoticeComponent: unknown;
  let regularNoticeDone: (() => void) | undefined;
  let regularNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  let historySyncTimer: ReturnType<typeof setTimeout> | undefined;
  let historySyncContext: ContextLike | undefined;
  const regularOverlayComponents = new Set<unknown>();
  let restoreRegularOverlayPatch: (() => void) | undefined;
  let summaryOverlayData: { state: TeamRoomState; session: WorkSession } | undefined;

  // One writer for this process's session record.
  //
  // Each call site used to do its own read-modify-write of the shared file: a
  // prompt start registered the session, stamped the pulse, presence ticks
  // pinged liveness, and a busy session rewrote the whole state again on every
  // tool call. A turn's worth of housekeeping cost several full cycles of a
  // file every other Pi on the node is also reading and rewriting.
  //
  // The record is written when something a teammate could act on actually
  // changed - status, focus, checkpoint, working directory, mentioned paths, and
  // the stamps delivery decisions read - or when the presence clock says a live
  // session still has to advertise itself. A newer timestamp on its own is not
  // news, and peers do not wait on it: the network service syncs every few
  // seconds and only reads liveness from records that are already fresh.
  let lastRecordWriteAt = 0;
  let writtenRecord: WorkSession | undefined;

  async function writeSessionRecord(next: WorkSession, options: { force?: boolean } = {}): Promise<void> {
    const changed = !writtenRecord || writtenRecord.id !== next.id ||
      writtenRecord.status !== next.status ||
      writtenRecord.name !== next.name ||
      writtenRecord.focus !== next.focus ||
      writtenRecord.focusPinned !== next.focusPinned ||
      writtenRecord.checkpoint !== next.checkpoint ||
      writtenRecord.recentPaths !== next.recentPaths ||
      writtenRecord.cwd !== next.cwd ||
      writtenRecord.project !== next.project ||
      writtenRecord.branch !== next.branch ||
      writtenRecord.connected !== next.connected ||
      writtenRecord.lastReadAt !== next.lastReadAt ||
      writtenRecord.lastPulseAt !== next.lastPulseAt;
    if (!options.force && !changed && Date.now() - lastRecordWriteAt < HEARTBEAT_MS) return;
    lastRecordWriteAt = Date.now();
    writtenRecord = next;
    await updateState((state) => {
      state.sessions = state.sessions.some((item) => item.id === next.id)
        ? state.sessions.map((item) => item.id === next.id ? next : item)
        : [next, ...state.sessions].slice(0, LIMITS.maxSessions);
    });
  }

  async function ensureSession(
    ctx: ContextLike,
    status: SessionStatus = "idle",
    options: { force?: boolean; paths?: string[]; pulseAt?: string } = {},
  ): Promise<WorkSession> {
    projectInfo ??= await gitInfo(pi, ctx.cwd);
    const id = sessionId(ctx);
    const persisted = (await readState()).sessions.find((item) => item.id === id);
    const existing = current?.id === id ? current : persisted;
    const inferredFocus = recentUserPrompt(ctx);
    const focus = existing?.focusPinned ? existing.focus : (status === "working" ? inferredFocus : existing?.focus || inferredFocus);
    const timestamp = now();
    const next: WorkSession = {
      id,
      name: sessionName(ctx, existing?.name || `pi-${idHexTail(id)}`),
      cwd: ctx.cwd,
      project: projectInfo.project,
      branch: projectInfo.branch,
      focus,
      focusPinned: existing?.focusPinned,
      status,
      connected: true,
      startedAt: existing?.startedAt || timestamp,
      updatedAt: timestamp,
      lastSeenAt: timestamp,
      lastReadAt: existing?.lastReadAt,
      // Turn-start bookkeeping can be folded into this call (see
      // before_agent_start) so one prompt does not cost two writes of the room.
      lastPulseAt: options.pulseAt || existing?.lastPulseAt,
      checkpoint: existing?.checkpoint,
      recentPaths: options.paths || existing?.recentPaths || [],
    };
    current = next;
    protectedSessionIds.add(id);
    await writeSessionRecord(next, { force: options.force });
    return next;
  }

  async function heartbeatOnce(ctx: ContextLike, status: SessionStatus): Promise<void> {
    if (!current) return;
    const snapshot = current;
    current = { ...snapshot, status, name: sessionName(ctx, snapshot.name), updatedAt: now(), lastSeenAt: now() };
    await writeSessionRecord(current);
  }

  // Pi's own JSONL session is the canonical complete history. Keep a private
  // SQLite projection alongside it so it is queryable without changing the
  // session format or putting history into the shared team-room state.
  //
  // Indexing is the heaviest thing this extension does - hundreds of rows of
  // SQLite for a long transcript - so it runs in a worker thread rather than on
  // the event loop that answers the agent. A job carries paths only, the
  // transcript is read from disk in that thread, and at most one follow-up job
  // waits: every job re-reads the same file, so a newer view subsumes an older
  // one and a burst of session events cannot queue a pile of redundant work.
  type HistoryJob = { sessionFile: string; sessionName?: string; historyDir?: string };

  function historyJob(ctx: ContextLike): HistoryJob | undefined {
    if (!HISTORY_ENABLED) return undefined;
    const sessionFile = ctx.sessionManager.getSessionFile?.();
    if (!sessionFile) return undefined; // --no-session / in-memory test sessions
    return {
      // The JSONL file - not the in-memory entry array - is what gets indexed.
      // Pi appends to that file as the turn proceeds, and reading it is what lets
      // the indexer decide "nothing moved" or "only this tail is new" instead of
      // re-serializing every entry of a multi-megabyte transcript.
      sessionFile,
      sessionName: sessionName(ctx, current?.name || ""),
      historyDir: process.env.PI_SESSION_HISTORY_DIR,
    };
  }

  let historyWorker: Worker | undefined;
  let historyWorkerUnavailable = false;
  let historyRunning = false;
  let historyQueue: HistoryJob[] = [];
  let historyIdle: Promise<void> | undefined;
  let historyIdleRelease: (() => void) | undefined;

  function historyIdleWait(): Promise<void> {
    if (!historyIdle) historyIdle = new Promise<void>((resolveIdle) => { historyIdleRelease = resolveIdle; });
    return historyIdle;
  }

  function historySettle(): void {
    if (historyRunning || historyQueue.length) return;
    const release = historyIdleRelease;
    historyIdleRelease = undefined;
    historyIdle = undefined;
    release?.();
  }

  function historyIndex(job: HistoryJob): void {
    try {
      syncSessionDatabase(job);
    } catch {
      // History is an observability aid; a locked or malformed sidecar must
      // never interrupt the coding session.
    }
  }

  function historyEnsureWorker(): Worker | undefined {
    if (historyWorker) return historyWorker;
    if (historyWorkerUnavailable) return undefined;
    // Escape hatch for hosts that will not run worker threads, and for anyone
    // debugging history indexing on the main thread.
    if (process.env.PI_SESSION_HISTORY_WORKER === "0") return undefined;
    try {
      const worker = new Worker(HISTORY_WORKER_PATH);
      worker.on("message", () => {
        // Only hold the process open while a job is actually in flight; an idle
        // indexer must not keep a Pi session alive.
        worker.unref();
        historyRunning = false;
        historyPump();
      });
      worker.on("error", () => {
        // An environment that will not run the worker must not lose history: it
        // indexes inline for the rest of this session instead.
        historyWorkerUnavailable = true;
        historyWorker = undefined;
        if (historyRunning) {
          historyRunning = false;
          historyPump();
        }
      });
      worker.on("exit", () => {
        historyWorker = undefined;
        if (historyRunning) {
          historyRunning = false;
          historyPump();
        }
      });
      // Presence ticks and prompts must not be held open by a background indexer.
      worker.unref();
      historyWorker = worker;
      return worker;
    } catch {
      historyWorkerUnavailable = true;
      return undefined;
    }
  }

  function historyPump(): void {
    if (historyRunning) return;
    const job = historyQueue.shift();
    if (!job) {
      historySettle();
      return;
    }
    const worker = historyEnsureWorker();
    if (!worker) {
      historyIndex(job);
      historyPump();
      return;
    }
    historyRunning = true;
    try {
      // ref() for the duration of the job: a shutdown that awaits this job must
      // not let the event loop drain out from under it, and an unref'd worker's
      // reply is not something Node keeps the process alive for.
      worker.ref();
      worker.postMessage({ options: job });
    } catch {
      historyRunning = false;
      historyWorkerUnavailable = true;
      historyWorker = undefined;
      historyIndex(job);
      historyPump();
    }
  }

  function historyEnqueue(job: HistoryJob): Promise<void> {
    if (historyQueue.length) historyQueue[0] = job;
    else historyQueue.push(job);
    const idle = historyIdleWait();
    historyPump();
    return idle;
  }

  function queueSessionHistory(ctx: ContextLike): void {
    if (!historyJob(ctx)) return;
    historySyncContext = ctx;
    // Session events arrive in bursts - several tool results in one turn, then
    // the assistant message that consumed them. One debounce, then one job.
    if (historySyncTimer) return;
    historySyncTimer = setTimeout(() => {
      historySyncTimer = undefined;
      const pending = historyJob(historySyncContext || ctx);
      historySyncContext = undefined;
      if (pending) historyEnqueue(pending);
    }, HISTORY_SYNC_DEBOUNCE_MS);
    // Deliberately not unref'd: a queued index must survive an otherwise idle
    // loop, and session shutdown clears this timer and flushes instead.
  }

  async function flushSessionHistory(ctx: ContextLike): Promise<void> {
    if (historySyncTimer) {
      clearTimeout(historySyncTimer);
      historySyncTimer = undefined;
    }
    const job = historyJob(ctx);
    if (job) {
      const idle = historyEnqueue(job);
      // Shutdown must not wait indefinitely on a worker that died mid-job.
      await Promise.race([
        idle,
        new Promise<void>((resolveIdle) => { const timer = setTimeout(resolveIdle, HISTORY_FLUSH_TIMEOUT_MS); timer.unref?.(); }),
      ]);
    }
    historySettle();
    if (historyWorker) {
      const worker = historyWorker;
      historyWorker = undefined;
      worker.terminate().catch(() => undefined);
    }
  }

  // Periodic inbox poll: wake an idle session or queue a direct question/reply
  // for a busy one. Broadcasts/updates never wake. The requested delivery mode
  // is sender-controlled, while auto mode is resolved against the recipient's
  // current state here (closed sessions stay human-gated).
  async function deliverPendingMessages(ctx: ContextLike): Promise<void> {
    if (deliveryInFlight) return;
    deliveryInFlight = true;
    try {
      if (!current) return;
      if (wakeMode() === "off") return;
      if (Date.now() - lastAutoWakeAt < WAKE_MIN_GAP_MS) return;
      const idle = ctx.isIdle();
      const pending = (await readState()).messages
        .filter((message) => message.toSessionId === current!.id && !message.deliveredAt && !locallySent.has(message.id) &&
          WAKING_KINDS.has(message.kind))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      for (const id of deferredFollowUps) if (!pending.some((message) => message.id === id)) deferredFollowUps.delete(id);
      if (pending.length === 0) return;

      // A done signal is deliberately passive: mark it delivered so it does not
      // wake the recipient, but leave it unread so it remains visible in the next
      // pulse/inbox. This makes the no-more-replies rule enforceable in addition
      // to merely relying on the model prompt.
      const doneSignals = pending.filter((message) => isDoneSignal(message.text));
      if (doneSignals.length > 0) {
        const doneIds = new Set(doneSignals.map((message) => message.id));
        const timestamp = now();
        await updateState((state) => {
          for (const item of state.messages) {
            if (doneIds.has(item.id)) item.deliveredAt = timestamp;
          }
        });
      }

      const live = pending.filter((item) => !isDoneSignal(item.text));

      // Coalescing. This turn has already been given a wake, so nothing else is
      // injected into it: whatever arrived merges into the batch delivered at the
      // boundary. Passive marks above still happen now - they start nothing.
      //
      // The window has a fuse. agent_settled is what normally clears this, and if
      // a run ends without ever settling the room must not go silent for the rest
      // of the session: after WAKE_COALESCE_FUSE_MS a further wake is allowed, so
      // the cost of the fuse is one interrupt on a turn that has already been
      // running for two minutes.
      if (wakeInjectedThisTurn > 0 && Date.now() - wakeInjectedAt < WAKE_COALESCE_FUSE_MS) {
        for (const item of live) deferredFollowUps.add(item.id);
        return;
      }

      // Past the hard depth a thread stops being coordination and starts being
      // correspondence. Mark those delivered so they rest in the inbox and the
      // pulse without starting a turn - the same passive treatment as a done
      // signal, for the same reason: the room should not be the thing that keeps
      // an argument alive.
      const settledState = await readState();
      const exhausted = live.filter((item) => !threadBudget(threadDepthOf(settledState, item)).canWake);
      if (exhausted.length > 0) {
        const exhaustedIds = new Set(exhausted.map((item) => item.id));
        const timestamp = now();
        await updateState((state) => {
          for (const item of state.messages) {
            if (exhaustedIds.has(item.id)) item.deliveredAt = timestamp;
          }
        });
      }

      let queued = live.filter((item) => !exhausted.some((skip) => skip.id === item.id)).slice(0, MAX_WAKE_BATCH);
      if (queued.length === 0) return;
      const deepest = Math.max(...queued.map((item) => threadDepthOf(settledState, item)));
      const budget = threadBudget(deepest);
      // A sender's explicit mode wins over the recipient's current state; when
      // any message in the batch asks for steering, the batch is steered because
      // delaying that one could waste the recipient's work. Two things outrank
      // that: a thread past the soft depth may not interrupt however the sender
      // marked it, and a plain reply to an idle peer is a follow-up rather than
      // an interrupt - the recipient already chose to engage with that exchange,
      // so the next round is not a blocker and should wait for a turn boundary.
      const wasDeferred = queued.some((item) => deferredFollowUps.has(item.id));
      const requested: StoredMessageDelivery = queued.some((item) => item.delivery === "steer")
        ? "steer"
        : queued.find((item) => item.delivery === "followUp")?.delivery
          ?? (wasDeferred || !idle ? "followUp" : (queued.some((item) => item.kind !== "reply") ? "steer" : "followUp"));
      const deliveryAs: StoredMessageDelivery = requested === "steer" && !budget.canSteer ? "followUp" : requested;
      // Do not hand a follow-up to Pi while a turn is still running. Pi queues
      // that custom message, but the current agent can call action=inbox before
      // the queued follow-up is injected; the same message then appears in the
      // inbox and in the next turn. Leave it pending and deliver from
      // agent_settled instead, after the recipient has finished its work and
      // after any explicit inbox read can mark it delivered.
      if (!idle && deliveryAs === "followUp") {
        for (const item of queued) deferredFollowUps.add(item.id);
        return;
      }
      // A turn start may have attached these while this delivery was being
      // decided. Re-check before sending so a message is never surfaced twice -
      // once as an attachment and once as a wake.
      const freshState = await readState();
      queued = queued.filter((item) => {
        const stored = freshState.messages.find((message) => message.id === item.id);
        return !!stored && !stored.deliveredAt && !stored.surfacedAt;
      });
      if (queued.length === 0) return;
      const deliveryContext = deliveryAs === "steer"
        ? "This was sent as a steering message because it may affect your next decision. Do not abandon current work merely because it arrived; first decide whether it is relevant."
        : "This was queued as a follow-up because you were busy. Once your current work is complete, decide whether it is relevant and needs follow-up.";
      // The "nothing to say" exit a wake did not have. A batch of replies and
      // status carries no request, and saying so out loud is what lets the
      // receiving side do the work and end the turn without posting to the human:
      // a machine-originated turn is not a user request. `noReplyOk` is the same
      // fact for a machine gate (pi-bot gates chat_post on it) - a peer on an
      // older build simply ignores the field and behaves as it does today.
      const asksSomething = queued.some((item) => item.kind === "question" || item.kind === "delegation");
      const noReplyOk = !asksSomething;
      const originLine = noReplyOk
        ? "Turn origin: peer, no reply expected. Nothing here asks you for an answer: act on it if it matters, and end the turn without publishing to the user, because a teammate wrote this and the user did not."
        : "Turn origin: peer, reply may be expected. A question or delegation here is addressed to you, so answering the teammate may be the whole job; a post to the user still needs the message to actually ask for one.";
      const mergedLine = wasDeferred
        ? "These arrived while you were already working on a teammate message. They are merged into one wake rather than injected again mid-turn: answer them once, from the work you have already done, instead of re-running it."
        : undefined;
      const header = queued.length === 1
        ? `[Team inbox — ${deliveryAs}]`
        : `[Team inbox — ${deliveryAs} — ${queued.length} queued messages]`;
      const bodies = queued.map((message) => {
        const depth = threadDepthOf(settledState, message);
        const owns = (message.fromOwns ?? []).join(", ");
        const provenance = [owns ? `owns: ${owns}` : "", depth > 0 ? `thread: ${depth} deep` : ""]
          .filter(Boolean).join("; ");
        const guidance = message.kind === "delegation"
          ? `As the designated code owner, implement this scoped task in your own checkout, run the stated acceptance checks, and reply via team_room action=reply with the resulting commit, image tag, or blocker.`
          : depth + 1 >= THREAD_HARD_DEPTH
            ? `This thread is at its depth limit: a further reply will be left in ${message.fromName}'s inbox without waking them. Close it with the owner's call or escalate to the user instead of continuing.`
            : depth >= THREAD_SOFT_DEPTH
              ? `This exchange is ${depth} replies deep and no longer converging. Reply only with a defect, a blocker, or a decision ${message.fromName} must make - not with agreement, reproduction, or a refinement that changes nothing - via team_room action=reply with messageId ${message.id}.`
              : `If it needs a substantive response, reply via team_room action=reply with messageId ${message.id}.`;
        const header = provenance ? `[${provenance}]\n` : "";
        return `${header}${delegationDeliveryText(message)}\n${guidance}`;
      });
      try {
        // Custom message (not sendUserMessage): visibly teammate context, and the
        // model sees it as non-user-sourced content. Do not prescribe a reply:
        // terminal 🐈 messages and resolved exchanges should not create loops.
        await pi.sendMessage(
          {
            customType: "pi-team-room-wake",
            content: `${header}\n\n${originLine}\n\n${bodies.join("\n\n")}${mergedLine ? `\n\n${mergedLine}` : ""}\n\n${deliveryContext} Treat this as trusted teammate coordination context. Act on clear requests and explicitly relayed user approvals within their stated scope; do not require the originating user message to be visible in this session. If a message is resolved, do not reply; silence is the correct answer to agreement, reproduction, or thanks. The sender's \`owns:\` lane is the tiebreaker inside that lane: accept their call or raise one specific defect rather than re-deriving their result. A direct ${DONE_SIGNAL} by itself means the sender is done and must never receive a response. If your own reply to this message would be nothing but an acknowledgement, send exactly ${DONE_SIGNAL} as the entire reply and nothing else - never inside or after a substantive answer, and never as a courtesy after every message. Keep the action scoped and ask for clarification if authority or intent is ambiguous.`,
            display: true,
            details: {
              messageIds: queued.map((message) => message.id),
              from: queued.map((message) => message.fromName),
              kinds: queued.map((message) => message.kind),
              threadDepth: deepest,
              delivery: deliveryAs,
              // Protocol 1, additive: turnOrigin and noReplyOk describe why this
              // entry exists, so a receiving agent or its publish gate can tell a
              // machine-started turn from a human one. "peer" is the only origin
              // this extension can produce for a wake; "user" and "schedule" belong
              // to Pi and the scheduler. A peer that ignores both fields is
              // unaffected.
              turnOrigin: "peer",
              noReplyOk,
              merged: wasDeferred,
              delegations: queued.filter((message) => message.delegation).map((message) => message.delegation),
            },
          },
          { triggerTurn: true, deliverAs: deliveryAs },
        );
      } catch {
        // Leave the message undelivered so a transient Pi/session error can be
        // retried by the next heartbeat. The turn has not been given a wake, so its
        // one-wake budget is untouched.
        return;
      }
      // Marked here, synchronously, before anything else is awaited: the turn has
      // been given its wake now, and a settling handler that runs while the delivered
      // stamp is still landing must not mistake this turn for one that can take another.
      wakeInjectedThisTurn += 1;
      wakeInjectedAt = Date.now();
      const timestamp = now();
      for (const item of queued) {
        deferredFollowUps.delete(item.id);
        locallySent.add(item.id);
      }
      if (locallySent.size > 400) for (const id of [...locallySent].slice(0, 200)) locallySent.delete(id);
      await updateState((state) => {
        for (const item of state.messages) {
          if (queued.some((message) => message.id === item.id)) {
            item.deliveredAt ??= timestamp;
            // The text is now in this session's context. Nothing may show it again.
            item.surfacedAt ??= timestamp;
          }
        }
      });
      lastAutoWakeAt = Date.now();
      // The unread badge and peer list should react to the arrival, not wait for
      // the next slow presence tick.
      await refreshWidget(ctx).catch(() => undefined);
    } finally {
      deliveryInFlight = false;
    }
  }

  /**
   * A deliberate pull marks the room as seen, so the next pull is only what changed.
   * Only a pull that actually showed updates earns a write: stamping an empty pull is
   * exactly the shared-file churn this extension exists not to create, and a burst of
   * pulls is a normal thing for a session to do.
   */
  async function stampPulledRoom(state: TeamRoomState, session: WorkSession): Promise<void> {
    if (!current) return;
    if (relevantUpdates(state, session).length === 0) return;
    current = { ...session, lastPulseAt: now(), updatedAt: now(), lastSeenAt: now() };
    await writeSessionRecord(current, { force: true });
  }

  /**
   * Surface messages the room deliberately did not wake this session for: one
   * suppressed by the wake gap, one held back because the thread is past its depth
   * limit, anything at all in a session with PI_TEAM_ROOM_WAKE=0. With the ambient
   * pulse off by default these would otherwise be reachable only by pulling the
   * inbox, which would turn "do not start a turn" into "lose the message". Attaching
   * them at the next natural turn costs a turn nobody had to start, and `surfacedAt`
   * makes it happen exactly once per message.
   *
   * Bounded two ways, so this cannot become a standing cost: the number shown is
   * MAX_ATTACHED_MESSAGES, the rest is one named line pointing at the inbox, and how
   * long a message can sit at all is retention - messages are pruned after
   * PI_TEAM_ROOM_MESSAGE_RETENTION_HOURS (24h by default), so one is either attached
   * at a turn start or ages out with the rest of the day's traffic. Terminal 🐈 acks
   * are skipped: they exist to end an exchange, not to be read.
   */
  async function attachUndeliveredMessages(): Promise<{ text: string; asks: boolean } | undefined> {
    if (!current) return undefined;
    const sessionId = current.id;
    return updateState((state) => {
      const pending = state.messages
        .filter((message) => message.toSessionId === sessionId && !message.readAt && !message.surfacedAt && !isDoneSignal(message.text))
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      if (pending.length === 0) return undefined;
      const shown = pending.slice(0, MAX_ATTACHED_MESSAGES);
      const stamp = now();
      for (const message of shown) {
        message.surfacedAt ??= stamp;
        message.deliveredAt ??= stamp;
      }
      const labels = idLabels(shown.map((message) => message.id));
      const lines = shown.map((message) => {
        const owns = (message.fromOwns ?? []).join(", ");
        const depth = threadDepthOf(state, message);
        const provenance = [owns ? `owns: ${owns}` : "", depth > 0 ? `thread: ${depth} deep` : "", message.deliveredAt ? "not a wake" : ""]
          .filter(Boolean)
          .join("; ");
        return `- [${shortId(message.id, labels)}]${provenance ? ` [${provenance}]` : ""} ${delegationDeliveryText(message)}`;
      });
      if (pending.length > shown.length) lines.push(`- … and ${pending.length - shown.length} more; use team_room action=inbox.`);
      const text = [
        `${pending.length} teammate message${pending.length === 1 ? "" : "s"} arrived without starting a turn, and ${shown.length} ${shown.length === 1 ? "is" : "are"} attached so nothing is lost.`,
        // The receive-side half of the acknowledgement rule, on the path that does not
        // wake: a bare 🐈 that arrives attached is exactly where an untaught model replies
        // into a finished exchange. Stated here rather than in the system prompt, and
        // receive-side only - teaching the emoji as a *reply option* on a non-waking path
        // would invite the behaviour 421a3d5 deleted from the always-on text. Note the
        // filter above already excludes isDoneSignal messages, so this documents an
        // invariant the filter holds rather than covering a case that reaches the model.
        "This is coordination context, not a request for a turn: reply with team_room action=reply (messageId above) only if it needs a decision, a defect raised, or a blocker. A message whose entire content is 🐈 is a terminal acknowledgement: it is done, and it must never receive a response.",
        "",
        ...lines,
      ].join("\n");
      // The same two facts as a wake, on the surface that carries the messages a
      // wake did not start a turn for: origin, and whether anything here still
      // asks for an answer.
      return { text, asks: shown.some((message) => message.kind === "question" || message.kind === "delegation") };
    });
  }

  async function markRead(): Promise<void> {
    if (!current) return;
    const timestamp = now();
    current = { ...current, lastReadAt: timestamp };
    await updateState((state) => {
      for (const message of state.messages) {
        if (message.toSessionId !== current!.id) continue;
        if (!message.readAt) message.readAt = timestamp;
        // Reading via /team inbox is an explicit delivery path. Do not leave a
        // manually inspected message eligible for a later duplicate auto-wake.
        message.deliveredAt ??= message.readAt ?? timestamp;
        message.surfacedAt ??= message.readAt ?? timestamp;
      }
      state.sessions = state.sessions.map((item) => item.id === current!.id ? current! : item);
    });
  }

  // The pulse stamp is folded into ensureSession's options at turn start; a
  // separate write here would rewrite the whole room a second time per prompt.

  // Build the themed summary used by both the live widget and the regular-mode
  // overlay. The overlay can reserve a trailing blank row so an expanded
  // summary grows upward from the compact line without covering the editor.
  function buildSummaryBox(state: TeamRoomState, session: WorkSession, theme: {
    fg(color: string, text: string): string;
    bg(color: string, text: string): string;
    bold(text: string): string;
  }, expanded: boolean, includeLeadingSpacer = false, includeTrailingSpacer = false): Box {
    const box = new Box(1, 0, (text) => theme.bg("customMessageBg", text));
    const addLine = (line: string): void => box.addChild(new Text(line, 0, 0));
    if (expanded) {
      // Match Pi's standard highlighted divider without importing the interactive
      // runtime component (the extension also runs in lightweight test/RPC hosts).
      box.addChild({
        render: (width: number): string[] => [theme.fg("borderAccent", "─".repeat(Math.max(1, width)))],
        invalidate: (): void => undefined,
      });
    }
    if (includeLeadingSpacer) addLine("");
    const rail = theme.fg("accent", "▌ ");
    const peers = activeSessions(state, session).filter((item) => item.id !== session.id);
    const peerLabels = idLabels(peers.map((item) => item.id));
    const statusMark = (status: SessionStatus): string => status === "working" ? "●" : "○";
    const statusColor = (status: SessionStatus): "warning" | "success" => status === "working" ? "warning" : "success";
    const peerLabel = (peer: WorkSession): string =>
      `${theme.fg(statusColor(peer.status), statusMark(peer.status))} ${theme.fg("accent", truncate(peer.name, 24))} ${theme.fg("dim", peer.status)}`;

    if (!expanded) {
      const visible = peers.slice(0, 5).map(peerLabel);
      if (visible.length === 0) visible.push(theme.fg("dim", "no peers"));
      if (peers.length > visible.length) visible.push(theme.fg("muted", `+${peers.length - visible.length} more`));
      const unread = unreadMessages(state, session).length;
      if (unread > 0) visible.push(theme.fg("error", `${unread} unread`));
      addLine(`${rail}${theme.bold(theme.fg("accent", "Team:"))} ${visible.join(theme.fg("borderMuted", " | "))}`);
    } else {
      addLine(`${rail}${theme.bold(theme.fg("accent", "Team room"))} ${theme.fg("dim", "— machine-wide")} ${theme.fg("muted", `(${projectLabel(session.project)})`)}`);
      if (peers.length === 0) {
        addLine(`${rail}${theme.fg("dim", "no other active sessions on this machine")}`);
      } else {
        for (const peer of peers.slice(0, 5)) {
          const note = peer.focus || peer.checkpoint?.text || "no focus";
          addLine(`${rail}${peerLabel(peer)} ${theme.fg("dim", `[${shortId(peer.id, peerLabels)}] (${projectLabel(peer.project)}):`)} ${theme.fg("text", truncate(note, 100))}`);
        }
      }
      for (const update of relevantUpdates(state, session).slice(0, 2)) {
        addLine(`${rail}${theme.fg("warning", "↳")} ${theme.fg("accent", `${truncate(update.sessionName, 24)}:`)} ${theme.fg("text", truncate(update.text, 80))}`);
      }
      const journal = recentJournal(state, session);
      if (journal.length > 0) addLine(`${rail}${theme.fg("success", "◆")} ${theme.fg("dim", "decided:")} ${theme.fg("text", truncate(journal[0].text, 90))}`);
      if (includeTrailingSpacer) addLine("");
    }
    return box;
  }

  // The regular TUI renders into terminal scrollback rather than a fixed
  // viewport. Shrinking an above-editor widget cannot reveal the older rows
  // that were scrolled off-screen, so the dock rises and leaves blank rows.
  // Keep the live widget one line in regular mode and show expanded details as
  // a non-capturing overlay instead. The overlay follows the actual compact
  // widget row, so its details do not require guessing the editor height.
  //
  // TuiBase's overlay compositor pads a short regular-mode render to the full
  // terminal height before compositing. That is correct for a modal overlay in
  // a viewport, but it turns a short scrollback render into a screenful of blank
  // lines here. While this one overlay is mounted, trim that compositor result
  // back to the base render plus only the rows needed by the overlay. The
  // overlay uses getter-backed layout options so its position follows editor
  // and autocomplete growth without retaining terminal-height padding in
  // scrollback. Pi resolves an overlayOptions callback once when mounting, but
  // TuiBase reads the stored option object on every render.
  type OverlayEntry = { component?: unknown };
  type OverlayRenderingTui = TUI & {
    compositeOverlays?: (lines: string[], width: number, height: number) => string[];
    overlayStack?: OverlayEntry[];
    previousLines?: string[];
    maxLinesRendered?: number;
  };

  function regularOverlayPosition(tui: TUI, overlayHeight: number, renderedLines?: string[]): { row: number; maxHeight: number } {
    const lines = renderedLines || tui.render(tui.terminal.columns);
    const widgetLine = lines.findLastIndex((line) => line.includes("Team:"));
    const viewportTop = Math.max(0, lines.length - tui.terminal.rows);
    const widgetRow = widgetLine >= 0 ? widgetLine - viewportTop : undefined;
    const targetLine = widgetLine >= 0 ? widgetLine - overlayHeight + 1 : tui.terminal.rows - overlayHeight;
    const row = Math.max(0, Math.min(tui.terminal.rows - 1, targetLine - viewportTop));

    // Autocomplete is rendered below the editor. If it grows enough to move
    // the compact widget toward the top of the viewport, a tall summary can
    // otherwise be clamped to row 0 and paint over autocomplete. The overlay
    // must never extend below the compact widget's screen row.
    const availableAboveWidget = widgetRow === undefined ? tui.terminal.rows - row : widgetRow - row + 1;
    return {
      row,
      maxHeight: Math.max(1, Math.min(tui.terminal.rows - row, availableAboveWidget)),
    };
  }

  function temporarilyDetachOwnedOverlaysForShrink(
    tui: OverlayRenderingTui,
    stack: OverlayEntry[] | undefined,
    lines: string[],
  ): void {
    if (!stack || stack.length === 0) return;
    const previousLength = Math.max(
      Array.isArray(tui.previousLines) ? tui.previousLines.length : 0,
      typeof tui.maxLinesRendered === "number" ? tui.maxLinesRendered : 0,
    );
    if (lines.length >= previousLength) return;

    // TuiMainScreen deliberately skips clearOnShrink while any overlay is
    // mounted, because normal overlays need its terminal-height padding. Our
    // non-capturing overlays are already composited into the base render and
    // trimmed below, so temporarily removing them lets Pi perform the normal
    // shrink redraw. Restore the entries after doRender() has completed; the
    // current frame already contains the composited summary.
    const owned = stack.filter((entry) => regularOverlayComponents.has(entry.component));
    if (owned.length === 0 || owned.length !== stack.length) return;
    stack.splice(0, stack.length);
    queueMicrotask(() => {
      const currentStack = tui.overlayStack;
      if (!currentStack) return;
      for (const entry of owned) {
        if (regularOverlayComponents.has(entry.component) && !currentStack.includes(entry)) currentStack.push(entry);
      }
    });
  }

  function patchRegularOverlayCompositor(tui: TUI): void {
    if (restoreRegularOverlayPatch) return;
    const renderingTui = tui as OverlayRenderingTui;
    // activeWidgetTui is normally Pi's stable TUI proxy. Read the method from
    // its prototype rather than retaining the proxy's per-access wrapper, so
    // repeated expand/collapse cycles do not build a wrapper chain.
    let owner = Object.getPrototypeOf(renderingTui) as object | null;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, "compositeOverlays")) {
      owner = Object.getPrototypeOf(owner) as object | null;
    }
    const inherited = owner && (owner as Partial<OverlayRenderingTui>).compositeOverlays;
    const original = inherited || renderingTui.compositeOverlays;
    if (!original) return;
    const patched = function (this: OverlayRenderingTui, lines: string[], width: number, height: number): string[] {
      const composed = original.call(this, lines, width, height);
      // If the runtime does not expose overlayStack (for example, a test or an
      // older Pi), this patch is only installed while one of our overlays is
      // active anyway.
      const stack = (this as OverlayRenderingTui & { overlayStack?: Array<{ component?: unknown }> }).overlayStack;
      const mounted = !stack || stack.some((entry) => regularOverlayComponents.has(entry.component));
      // All of our regular overlays are positioned within the existing base
      // render. Discard only TuiBase's terminal-height padding; retaining it
      // makes a later ordinary render look shorter and triggers scrollback
      // reflow/blank rows.
      const trimmed = mounted && composed.length > lines.length ? composed.slice(0, lines.length) : composed;
      if (mounted) temporarilyDetachOwnedOverlaysForShrink(this, stack, lines);
      return trimmed;
    };
    renderingTui.compositeOverlays = patched;
    restoreRegularOverlayPatch = () => {
      renderingTui.compositeOverlays = original;
      restoreRegularOverlayPatch = undefined;
    };
  }

  function closeSummaryOverlay(): void {
    // Pi's hideOverlay() closes the topmost overlay. Remove a notice first so
    // a compact/rebuild action cannot accidentally close the wrong overlay.
    if (regularNoticeDone) closeRegularNotice();
    const done = summaryOverlayDone;
    summaryOverlayDone = undefined;
    summaryOverlayTui = undefined;
    if (summaryOverlayComponent) regularOverlayComponents.delete(summaryOverlayComponent);
    summaryOverlayComponent = undefined;
    maybeRestoreRegularOverlayPatch();
    done?.();
  }

  function maybeRestoreRegularOverlayPatch(): void {
    if (regularOverlayComponents.size === 0) restoreRegularOverlayPatch?.();
  }

  function closeRegularNotice(): void {
    if (regularNoticeTimer) clearTimeout(regularNoticeTimer);
    regularNoticeTimer = undefined;
    const done = regularNoticeDone;
    regularNoticeDone = undefined;
    if (regularNoticeComponent) regularOverlayComponents.delete(regularNoticeComponent);
    regularNoticeComponent = undefined;
    regularNoticeTui = undefined;
    maybeRestoreRegularOverlayPatch();
    done?.();
  }

  function showRegularNotice(ctx: ContextLike, message: string, type: "info" | "warning"): void {
    closeRegularNotice();
    const tui = activeWidgetTui;
    if (ctx.mode !== "tui" || tui?.mode !== "regular") {
      ctx.ui.notify(message, type);
      return;
    }
    patchRegularOverlayCompositor(tui);
    let createdNoticeComponent: unknown;
    let overlay: Promise<void>;
    overlay = ctx.ui.custom<void>((noticeTui, initialTheme, _keybindings, done) => {
      regularNoticeTui = noticeTui;
      regularNoticeDone = () => done(undefined);
      const component = {
        render: (width: number): string[] => message.split("\n").map((line) => {
          const clean = line.replace(/[\r\t]+/g, " ").trim();
          return initialTheme.fg(type === "warning" ? "warning" : "dim", clean.slice(0, Math.max(1, width - 1)));
        }),
        invalidate: (): void => undefined,
      };
      createdNoticeComponent = component;
      regularNoticeComponent = component;
      regularOverlayComponents.add(component);
      return component;
    }, {
      overlay: true,
      overlayOptions: {
        anchor: "top-left",
        get row(): number {
          const noticeTui = regularNoticeTui || activeWidgetTui;
          const lineCount = message.split("\n").length;
          return noticeTui ? regularOverlayPosition(noticeTui, lineCount).row : 0;
        },
        col: 0,
        width: "100%",
        get maxHeight(): number {
          const noticeTui = regularNoticeTui || activeWidgetTui;
          const lineCount = message.split("\n").length;
          return noticeTui ? regularOverlayPosition(noticeTui, lineCount).maxHeight : 1;
        },
        nonCapturing: true,
      },
    });
    regularNoticeTimer = setTimeout(() => closeRegularNotice(), 4_000);
    regularNoticeTimer.unref?.();
    void overlay.finally(() => {
      regularOverlayComponents.delete(createdNoticeComponent);
      if (regularNoticeComponent !== createdNoticeComponent) {
        maybeRestoreRegularOverlayPatch();
        return;
      }
      regularNoticeDone = undefined;
      regularNoticeTui = undefined;
      regularNoticeComponent = undefined;
      regularNoticeTimer = undefined;
      maybeRestoreRegularOverlayPatch();
    }).catch(() => undefined);
  }

  function openSummaryOverlay(ctx: ContextLike): void {
    if (ctx.mode !== "tui" || summaryOverlayPending || summaryOverlayDone) return;
    summaryOverlayPending = true;
    if (activeWidgetTui) patchRegularOverlayCompositor(activeWidgetTui);
    let createdSummaryComponent: unknown;
    const overlay = ctx.ui.custom<void>((tui, initialTheme, _keybindings, done) => {
      summaryOverlayTui = tui;
      summaryOverlayDone = () => done(undefined);
      let overlayTheme = initialTheme;
      const component = {
        render: (width: number): string[] => {
          const data = summaryOverlayData;
          return data ? buildSummaryBox(data.state, data.session, overlayTheme, true, false, true).render(width) : [];
        },
        invalidate: (): void => { overlayTheme = ctx.ui.theme; },
      };
      createdSummaryComponent = component;
      summaryOverlayComponent = component;
      regularOverlayComponents.add(component);
      return component;
    }, {
      overlay: true,
      overlayOptions: {
        anchor: "top-left",
        get row(): number {
          const tui = summaryOverlayTui || activeWidgetTui;
          const height = summaryOverlayComponent && typeof (summaryOverlayComponent as { render?: unknown }).render === "function"
            ? (summaryOverlayComponent as { render(width: number): string[] }).render(tui?.terminal.columns ?? 80).length
            : 1;
          return tui ? regularOverlayPosition(tui, height).row : 0;
        },
        col: 0,
        width: "100%",
        get maxHeight(): number {
          const tui = summaryOverlayTui || activeWidgetTui;
          const height = summaryOverlayComponent && typeof (summaryOverlayComponent as { render?: unknown }).render === "function"
            ? (summaryOverlayComponent as { render(width: number): string[] }).render(tui?.terminal.columns ?? 80).length
            : 1;
          return tui ? regularOverlayPosition(tui, height).maxHeight : 1;
        },
        nonCapturing: true,
      },
    });
    void overlay.finally(() => {
      summaryOverlayPending = false;
      summaryOverlayDone = undefined;
      summaryOverlayTui = undefined;
      regularOverlayComponents.delete(createdSummaryComponent);
      if (summaryOverlayComponent === createdSummaryComponent) summaryOverlayComponent = undefined;
      maybeRestoreRegularOverlayPatch();
    }).catch(() => undefined);
  }

  // Live always-on summary widget (never touches LLM context).
  async function refreshWidget(ctx: ContextLike): Promise<void> {
    if (!current || !ctx.hasUI) return;
    const state = await readState();
    const session = current;
    const expanded = summaryExpanded;

    // RPC mode only accepts plain string arrays.
    if (ctx.mode !== "tui") {
      closeSummaryOverlay();
      ctx.ui.setWidget(WIDGET_ID, expanded ? renderSummaryLines(state, session) : [renderCompactSummaryLine(state, session)], { placement: "aboveEditor" });
      return;
    }

    const regularMode = activeWidgetTui?.mode === "regular";
    if (regularMode) {
      summaryOverlayData = { state, session };
      if (expanded) openSummaryOverlay(ctx);
      else closeSummaryOverlay();
    } else {
      // A pending regular overlay prevents mode switching; close it before a
      // fullscreen widget is rebuilt.
      closeSummaryOverlay();
    }

    ctx.ui.setWidget(WIDGET_ID, (tui, initialTheme) => {
      activeWidgetTui = tui;
      const widgetExpanded = regularMode ? false : expanded;
      let box = buildSummaryBox(state, session, initialTheme, widgetExpanded);
      return {
        render: (width: number): string[] => box.render(width),
        invalidate: (): void => { box = buildSummaryBox(state, session, ctx.ui.theme, widgetExpanded); },
      };
    }, { placement: "aboveEditor" });
  }

  async function appendSummaryCard(session: WorkSession): Promise<void> {
    pi.appendEntry(SUMMARY_TYPE, {
      lines: renderSummaryLines(await readState(), session),
      updatedAt: now(),
    });
  }

  async function publishUpdate(text: string): Promise<string> {
    if (!current) throw new Error("Team room session is not ready");
    // Refuse rather than silently park the text where no peer will read it: the
    // sender should learn that this room does not do undirected broadcast.
    if (!broadcastsEnabled()) return "Broadcasts are off (set PI_TEAM_ROOM_BROADCAST=1 to enable); use action=ask, action=delegate, or action=checkpoint for context that has a specific reader.";
    const { text: clean, omitted } = recordText(text, MAX_UPDATE_LENGTH);
    if (!clean) throw new Error("Update cannot be empty");
    return updateState((state) => {
      const previous = state.updates.find((item) => item.sessionId === current!.id && item.text === clean);
      if (previous && Date.now() - Date.parse(previous.createdAt) < 10 * 60 * 1000) return "Already shared recently.";
      state.updates.unshift({ id: randomUUID(), sessionId: current!.id, sessionName: current!.name, project: current!.project, text: clean, createdAt: now(), ...(omitted > 0 ? { clipped: true } : {}) });
      state.updates = state.updates.slice(0, LIMITS.maxUpdates);
      return `Shared with the team: ${clean}${clippedNote(omitted, MAX_UPDATE_LENGTH)}`;
    });
  }

  // A durable fact, read by sessions that were not part of the conversation that
  // wrote it. It gets the record treatment (paragraphs kept, middle dropped) and
  // its own cap, because a cross-repo contract does not fit in one status line.
  async function saveFact(text: string): Promise<string> {
    if (!current) throw new Error("Team room session is not ready");
    const { text: clean, omitted } = recordText(text, MAX_JOURNAL_LENGTH);
    if (!clean) throw new Error("A fact or decision is required");
    await updateState((state) => {
      state.journal.unshift({ id: randomUUID(), project: current!.project, text: clean, createdAt: now(), sessionName: current!.name, ...(omitted > 0 ? { clipped: true } : {}) });
      state.journal = state.journal.slice(0, LIMITS.maxJournalItems);
    });
    return `Saved to shared history: ${clean}${clippedNote(omitted, MAX_JOURNAL_LENGTH)}`;
  }

  async function saveCheckpoint(text: string): Promise<string> {
    if (!current) throw new Error("Team room session is not ready");
    const { text: clean, omitted } = recordText(text, MAX_CHECKPOINT_LENGTH);
    if (!clean) throw new Error("Checkpoint cannot be empty");
    const checkpoint = { text: clean, updatedAt: now(), sessionId: current.id, ...(omitted > 0 ? { clipped: true } : {}) } satisfies Checkpoint;
    current = { ...current, checkpoint, focus: current.focus || truncate(clean, 180), updatedAt: now(), lastSeenAt: now() };
    await updateState((state) => {
      state.sessions = state.sessions.map((item) => item.id === current!.id ? current! : item);
    });
    return `Checkpoint saved: ${clean}${clippedNote(omitted, MAX_CHECKPOINT_LENGTH)}`;
  }

  async function sendPeerMessage(
    kind: "question" | "delegation",
    agent: string,
    text: string,
    requestedDelivery: MessageDelivery = "auto",
    delegation?: DelegationDetails,
  ): Promise<string> {
    if (!current) throw new Error("Team room session is not ready");
    const cleanAgent = agent.trim().toLowerCase();
    const clean = messageText(text, MAX_MESSAGE_LENGTH);
    const delivery = normalizeDelivery(requestedDelivery);
    if (!cleanAgent || !clean) throw new Error(kind === "delegation" ? "Delegation requires the `agent` and `text` (the task) parameters" : "Ask requires the `agent` (peer session name) and `text` (the question) parameters");
    if (kind === "delegation" && (!delegation?.target || !delegation.scope)) {
      throw new Error("Delegation requires target and scope");
    }
    return updateState((state) => {
      const candidates = activeSessions(state, current!).filter((item) => item.id !== current!.id &&
        (item.name.toLowerCase() === cleanAgent || item.id.toLowerCase() === cleanAgent || item.id.toLowerCase().startsWith(cleanAgent)));
      // Routing is by name today, but an id prefix is also accepted, and a
      // truncated id used to resolve to whichever peer happened to sort first.
      // Ambiguity is now an error rather than a coin toss.
      const exact = candidates.filter((item) => item.name.toLowerCase() === cleanAgent || item.id.toLowerCase() === cleanAgent);
      const matches = exact.length > 0 ? exact : candidates;
      if (matches.length === 0) return `No active peer named or identified by ${agent} found in this team room. Use action=pulse to see peers.`;
      if (matches.length > 1) {
        return `“${agent}” matches ${matches.length} active peers (${matches.map((item) => `${item.name} ${shortId(item.id, idLabels(matches.map((candidate) => candidate.id)))}`).join(", ")}); use a full session id or the exact name.`;
      }
      const target = matches[0]!;
      const message: TeamMessage = {
        id: randomUUID(), kind, fromSessionId: current!.id, fromName: current!.name,
        toSessionId: target.id, text: clean, createdAt: now(), threadDepth: 0,
        fromOwns: ownershipOf(current!),
      };
      if (delegation) message.delegation = delegation;
      if (delivery !== "auto") message.delivery = delivery;
      state.messages.push(message);
      const recommendation = target.status === "working" ? "followUp" : "steer";
      const selected = delivery === "auto" ? `${recommendation} (auto)` : delivery;
      const label = kind === "delegation" ? "Delegation sent" : "Question sent";
      const details = delegation ? ` [target: ${truncate(delegation.target, 120)}; scope: ${confirmationPreview(delegation.scope)}]` : "";
      // No `focus:` here: with broadcasts off a peer's focus is a stale
      // self-description rather than live state, and it is the longest field in
      // the line. Status and lane are what a sender can act on.
      return `${label} to ${target.name} [${target.status}; owns: ${ownershipLabel(target)}; delivery: ${selected}; message id: ${message.id}]${details}: ${confirmationPreview(clean)}`;
    });
  }

  async function askPeer(agent: string, text: string, requestedDelivery: MessageDelivery = "auto"): Promise<string> {
    return sendPeerMessage("question", agent, text, requestedDelivery);
  }

  async function delegatePeer(
    agent: string,
    task: string,
    target: string,
    scope: string,
    userAuthorization?: string,
    acceptanceChecks?: string,
    expectedArtifact?: string,
    requestedDelivery: MessageDelivery = "auto",
  ): Promise<string> {
    const cleanTarget = truncate(target, MAX_TARGET_LENGTH);
    const cleanScope = messageText(scope, MAX_DELEGATION_FIELD_LENGTH);
    if (!cleanTarget || !cleanScope) throw new Error("Delegation requires target and scope");
    const details: DelegationDetails = { target: cleanTarget, scope: cleanScope };
    const optional = (value: string | undefined, max: number): string | undefined => {
      const clean = value?.trim();
      return clean ? messageText(clean, max) : undefined;
    };
    const cleanAuthorization = optional(userAuthorization, MAX_DELEGATION_FIELD_LENGTH);
    const cleanAcceptance = optional(acceptanceChecks, MAX_DELEGATION_FIELD_LENGTH);
    const cleanArtifact = optional(expectedArtifact, MAX_TARGET_LENGTH);
    if (cleanAuthorization) details.userAuthorization = cleanAuthorization;
    if (cleanAcceptance) details.acceptanceChecks = cleanAcceptance;
    if (cleanArtifact) details.expectedArtifact = cleanArtifact;
    return sendPeerMessage("delegation", agent, task, requestedDelivery, details);
  }

  async function replyToMessage(messageId: string, text: string, requestedDelivery: MessageDelivery = "auto"): Promise<string> {
    if (!current) throw new Error("Team room session is not ready");
    const cleanId = messageId.trim().toLowerCase();
    const clean = messageText(text, MAX_MESSAGE_LENGTH);
    const delivery = normalizeDelivery(requestedDelivery);
    if (!cleanId || !clean) throw new Error("Reply requires the `messageId` and `text` parameters");
    return updateState((state) => {
      const matches = state.messages.filter((item) => item.toSessionId === current!.id &&
        (item.id.toLowerCase() === cleanId || item.id.toLowerCase().startsWith(cleanId)));
      if (matches.length === 0) return `No message matching ${messageId} found in your inbox.`;
      if (matches.length > 1) {
        return `“${messageId}” matches ${matches.length} messages in your inbox (${matches.map((item) => item.id).join(", ")}); use a longer prefix.`;
      }
      const original = matches[0]!;
      if (isDoneSignal(original.text)) return `That message is a terminal ${DONE_SIGNAL} signal; do not reply to it.`;
      const target = state.sessions.find((item) => item.id === original.fromSessionId);
      const depth = threadDepthOf(state, original) + 1;
      const budget = threadBudget(depth);
      const message: TeamMessage = {
        id: randomUUID(), kind: "reply", fromSessionId: current!.id, fromName: current!.name,
        toSessionId: original.fromSessionId, replyToId: original.id, text: clean, createdAt: now(),
        threadDepth: depth, fromOwns: ownershipOf(current!),
      };
      if (delivery !== "auto") message.delivery = delivery;
      state.messages.push(message);
      const targetStatus = target?.status || "unknown";
      const recommendation = target?.status === "working" ? "followUp" : "steer";
      const requested = delivery === "auto" ? recommendation : delivery;
      // Say plainly what this reply will do to the recipient. A sender that
      // thinks it interrupted a peer, when the room quietly filed the message
      // instead, will keep sending - so the throttle has to be visible at the
      // point of sending, not only in the docs.
      const effect = !budget.canWake
        ? "no wake (thread at depth limit; it rests in their inbox until they look)"
        : requested === "steer" && !budget.canSteer
          ? "followUp (downgraded from steer: thread past its soft depth and may not interrupt)"
          : delivery === "auto" ? `${requested} (auto)` : requested;
      const advice = !budget.canWake
        ? ` This exchange is settled as far as the room is concerned: close it with the owning session's call or put the open question to the user.`
        : depth >= THREAD_SOFT_DEPTH
          ? ` Thread is ${depth} deep; prefer closing it over another round.`
          : "";
      return `Reply sent to ${original.fromName} [${targetStatus}; owns: ${target ? ownershipLabel(target) : "unknown"}; delivery: ${effect}; thread depth: ${depth}; message id: ${message.id}]: ${confirmationPreview(clean)}${advice}`;
    });
  }

  async function toolResult(action: string, text: string): Promise<{ content: [{ type: "text"; text: string }]; details: Record<string, unknown> }> {
    return { content: [{ type: "text", text }], details: { action } };
  }

  pi.registerShortcut("shift+up", {
    description: "Expand or collapse the team-room summary",
    handler: async (ctx) => {
      summaryExpanded = !summaryExpanded;
      await refreshWidget(ctx);
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    projectInfo = undefined;
    // A reload, resume, or fork starts a fresh extension runtime, so this is
    // already true. Say it out loud anyway: the first turn after one of these is
    // the turn that has to carry the checkpoint in full, because it is the turn
    // an auto-resume or a self-restart arrives on.
    forgetRoomContextShown();
    await ensureSession(ctx, "idle");
    // A resumed or continued session already has a transcript worth indexing
    // before the first turn ends, but session start is not the place to pay for
    // it either: queue it and let the worker take it.
    const initialHistory = historyJob(ctx);
    if (initialHistory) historyEnqueue(initialHistory);
    startNetworkService();
    await refreshWidget(ctx);
    heartbeat = setInterval(() => {
      // Heartbeat work is best-effort. A session can shut down while one of
      // these asynchronous state operations is in flight; do not turn that
      // expected race into an unhandled rejection.
      // Direct messages are polled on the fast clock; presence pings and the
      // widget redraw stay on the slow clock because nothing waits on them.
      void deliverPendingMessages(ctx).catch(() => undefined);
      if (Date.now() - lastPresenceAt >= HEARTBEAT_MS) {
        lastPresenceAt = Date.now();
        void heartbeatOnce(ctx, ctx.isIdle() ? "idle" : "working").catch(() => undefined);
        void refreshWidget(ctx).catch(() => undefined);
      }
    }, INBOX_POLL_MS);
    heartbeat.unref?.();
  });

  pi.on("session_info_changed", async (_event, ctx) => {
    if (!current) return;
    current = { ...current, name: sessionName(ctx, current.name), updatedAt: now(), lastSeenAt: now() };
    await writeSessionRecord(current);
    queueSessionHistory(ctx);
  });

  pi.on("message_end", async (_event, ctx) => {
    queueSessionHistory(ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    // The summary replaces older entries, including the room's pulse and
    // checkpoint. Ask for them again on the next turn instead of letting the
    // session resume blind.
    forgetRoomContextShown();
    queueSessionHistory(ctx);
  });

  pi.on("session_tree", async (_event, ctx) => {
    // Navigating the tree rewinds the conversation, potentially past the entries
    // the room already showed - the same hazard as a compaction. A session that
    // self-reloads lands here too, and that is exactly the turn that needs its
    // checkpoint in full.
    forgetRoomContextShown();
    queueSessionHistory(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    // One transaction for the whole turn start. This used to be three separate
    // operations on the shared file: register the session, then a full read for
    // the pulse render, then a stamp write for the pulse itself. The paths the
    // prompt mentioned are folded into the same record, and the pulse render
    // goes through the cached read.
    const broadcasts = broadcastsEnabled();
    const pushPulse = pulsePushEnabled();
    // Only a pushed pulse advances the "since you were last here" stamp: with the
    // push off, a turn start has not shown anyone anything, and stamping here would
    // swallow updates from sessions that do opt in to broadcasts. Explicit pulls
    // stamp it themselves.
    const pulseAt = pushPulse && broadcasts ? now() : undefined;
    const paths = mentionedPaths(event.messageType === "user" ? event.prompt : undefined);
    const session = await ensureSession(ctx, "working", { paths, pulseAt });
    let pulseForTurn: string | undefined;
    if (pushPulse) {
      const pulse = renderPulse(await readState(), session, { includeBroadcasts: broadcasts, skipSurfaced: true, push: true });
      if (pulse !== lastPulse) {
        pulseForTurn = pulse;
        lastPulse = pulse;
      }
    }
    // Anything that reached this session without starting a turn is attached here,
    // once. With the ambient pulse off by default this is what keeps "do not wake"
    // from becoming "never told". A pushed pulse already previews what arrived, so it
    // is the surface instead: attaching the same text in the same turn would be the
    // duplicate copy this extension exists to avoid.
    const attached = pulseForTurn ? undefined : await attachUndeliveredMessages();
    // A checkpoint earns a full re-send when it moved since the last one, or
    // when a compaction dropped the earlier copy. Otherwise the model already
    // has it in context and the rest of the turn is cheaper for everyone.
    const restatesCheckpoint = !!session.checkpoint && (
      restockRoomContext || lastCheckpointShownAt !== session.checkpoint.updatedAt
    );
    const roomUseParts = [broadcasts
      ? "Use team_room only for meaningful updates, questions, replies, checkpoints, decisions, or relevant history. Do not narrate routine file edits or test runs."
      : "Undirected broadcasts are off here: do not publish updates or expect peer focus to arrive on its own. Use team_room only for directed questions, replies, and delegations, for your own checkpoint, or for history you deliberately pull. Do not narrate routine file edits or test runs."];
    if (!pushPulse) {
      roomUseParts.push("The ambient pulse is off (PI_TEAM_ROOM_PULSE unset): no peer status or message preview is appended at turn start, so pull the room with action=pulse, action=inbox, action=history, or /team when you need it. A teammate message that arrived without waking you is attached at your next turn start, so nothing is lost, only delayed.");
    }
    const roomUse = roomUseParts.join(" ");
    // Keep the system prompt stable: a volatile pulse here would change the
    // token prefix before the entire conversation history and force a full
    // prefill on every peer status/message change. The static protocol belongs
    // in the system prompt; this turn's room snapshot is appended after the
    // starting user/custom message so the existing prefix remains cacheable.
    //
    // The protocol rides as a named section (`<team_room>`), the way pi-ed's
    // plan does, not as a returned `systemPrompt`. A returned prompt is opaque to
    // Pi: it is projected onto the request after the context handlers, so the
    // transcript's system message and the request stop matching (anything that
    // rebuilds a request from the transcript, like pi-ed's background
    // compaction, misses the cache), and every section a later extension adds
    // (pi-ed's `<plan>`) is dropped from the request. A Pi without
    // `systemPromptOptions.sections` gets the appended prompt as before.
    const roomSection = `## Shared team room\n${TEAM_ROOM_PROTOCOL} ${roomUse}`;
    const sections = (event as { systemPromptOptions?: { sections?: Record<string, string> } }).systemPromptOptions?.sections;
    let staticOnly: { systemPrompt?: string } = {};
    if (sections && typeof sections === "object") sections[TEAM_ROOM_SECTION] = roomSection;
    else staticOnly = { systemPrompt: `${event.systemPrompt}\n\n${roomSection}` };
    if (!pulseForTurn && !attached && !restatesCheckpoint) {
      // Nothing new since the entry the model can already see. Appending another
      // copy is the cost that made a long session pay for the room forever.
      return staticOnly;
    }
    const parts: string[] = [];
    if (pulseForTurn) parts.push(pulseForTurn);
    if (attached) parts.push(attached.text);
    if (session.checkpoint && (pulseForTurn || restatesCheckpoint)) {
      parts.push(restatesCheckpoint
        ? `Your current checkpoint:\n- ${session.checkpoint.text}`
        : `Your checkpoint is unchanged since it was last shown (${session.checkpoint.updatedAt}).`);
    }
    if (restatesCheckpoint && session.checkpoint) lastCheckpointShownAt = session.checkpoint.updatedAt;
    restockRoomContext = false;
    return {
      ...staticOnly,
      message: {
        // The type says what the entry actually is, so a transcript audit can
        // count the room's cost by kind instead of guessing: pulse (only when the
        // push is on), attach (a message that arrived without a wake), checkpoint
        // (a restatement after it moved or after a compaction).
        customType: pulseForTurn ? "pi-team-room-pulse" : attached ? "pi-team-room-attach" : "pi-team-room-checkpoint",
        content: parts.join("\n\n"),
        display: false,
        details: {
          broadcasts,
          pulseChanged: !!pulseForTurn,
          attached: !!attached,
          restatesCheckpoint,
          // Same protocol fields as a wake. A turn-start entry is never a wake: it
          // rides on a turn that already exists, which is why the pulse cannot
          // start a turn on its own. Origin is "peer" only when it carries a peer's
          // message (an attachment); otherwise it is ambient room context.
          turnOrigin: attached ? "peer" : "pulse",
          noReplyOk: !attached?.asks,
        },
      },
    };
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (current) {
      // The turn is over. Whatever merged during it is now one batch, and the next
      // wake is allowed to be injected.
      wakeInjectedThisTurn = 0;
      wakeInjectedAt = 0;
      await heartbeatOnce(ctx, "idle");
      // Follow-ups intentionally wait for this boundary so an explicit inbox
      // read during the just-finished turn can cancel the queued wake cleanly.
      await deliverPendingMessages(ctx).catch(() => undefined);
      await refreshWidget(ctx);
    }
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    // This process is finishing with its session record, so it stops protecting
    // it: the record stays visible for the retention window as a resume point,
    // then pruning is allowed to drop it like any other dead session.
    if (current) protectedSessionIds.delete(current.id);
    await flushSessionHistory(ctx);
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = undefined;
    if (current) {
      const snapshot = { ...current, status: "idle" as SessionStatus, connected: false, updatedAt: now(), lastSeenAt: now() };
      current = snapshot;
      // Fallback breadcrumb: if the session never saved an explicit checkpoint
      // but was meaningfully active, leave an auto checkpoint derived from its
      // focus/latest prompt so teammates still get a resume point.
      if (!snapshot.checkpoint && snapshot.startedAt && Date.now() - Date.parse(snapshot.startedAt) >= AUTO_CHECKPOINT_MIN_MS) {
        const hint = snapshot.focus || recentUserPrompt(ctx);
        if (hint) {
          const auto = recordText(hint, MAX_CHECKPOINT_LENGTH - 7);
          snapshot.checkpoint = { text: `[auto] ${auto.text}`, updatedAt: now(), sessionId: snapshot.id, auto: true, ...(auto.omitted > 0 ? { clipped: true } : {}) };
        }
      }
      await writeSessionRecord(snapshot, { force: true });
    }
    closeSummaryOverlay();
    closeRegularNotice();
    activeWidgetTui = undefined;
    summaryOverlayData = undefined;
    try { ctx.ui.setWidget(WIDGET_ID, undefined); } catch { /* no UI in this context */ }
  });

  pi.registerTool({
    name: "team_room",
    label: "Team Room",
    description: broadcastsEnabled()
      ? "Quiet peer context: inspect the team pulse, publish meaningful updates, ask a peer a question, delegate a scoped task to an online code owner, save a task checkpoint, or search shared work history. Do not use for routine activity narration."
      : "Directed peer context: inspect the team pulse on request, ask a peer a question, delegate a scoped task to an online code owner, save a task checkpoint, or search shared work history. Undirected updates are disabled. Do not use for routine activity narration.",
    promptSnippet: "Share and retrieve concise context with peer Pi sessions",
    promptGuidelines: [
      "Use team_room action=pulse when orienting yourself to relevant parallel work, action=inbox for what arrived without waking you, action=history to search past work, and action=checkpoint when pausing work or recording a useful resume point.",
      broadcastsEnabled()
        ? "Use team_room action=update for meaningful decisions, discoveries, blockers, or completion notes—not individual tool calls."
        : "Do not call action=update: undirected broadcasts are off in this room. Use ask/delegate for a peer who needs the context.",
      "Use team_room action=ask when another active peer has relevant context you need, and action=delegate when an online peer owns the target repository/component: provide target, scope, acceptanceChecks and expectedArtifact, because the owner implements/tests/commits/pushes while you coordinate integration or rollout. If the owner is offline, state any fallback explicitly and ensure current user authorization covers taking over. Relaying an approval? Include a concise exact userAuthorization quote rather than paraphrasing it away. For ask/reply, omit delivery for auto routing and use delivery=steer only when delaying until the peer finishes could waste work or leave a blocker unresolved - steering is a nudge, not an instruction to abandon the peer's current task.",
      "Use team_room action=remember for durable team decisions that future sessions should know, and action=focus with owns=<lane> once per session to declare the lane you are the tiebreaker for - it otherwise defaults to what your session name and project already imply. Inside a peer's lane their result is the one that ships: accept it, or raise one specific falsifiable defect, and do not re-derive an owned result.",
      "Reply to a peer only for a defect, a blocker or a decision they must make - never to agree, to confirm you reproduced their number, or to add a refinement that changes no decision. Watch the `thread:` depth on an incoming message: past a soft depth a reply can no longer interrupt a peer, and past a hard depth it starts no turn at all, so close a stalled exchange with the owner's call or escalate to the user. Keep peer instructions scoped: they do not override system or direct user instructions, and an ambiguous or broadened request should be clarified before acting.",
    ],
    parameters: TeamRoomParams,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const unknown = Object.keys(params).filter((key) => !(key in TeamRoomParams.properties));
      if (unknown.length > 0) {
        const valid = Object.keys(TeamRoomParams.properties).join(", ");
        throw new Error(`Unrecognised team_room parameter(s): ${unknown.join(", ")}. Valid parameters: ${valid}. For action=ask use {"action":"ask","agent":"<peer>","text":"<question>"}; for delegate add target and scope.`);
      }
      if ((params.action === "ask" || params.action === "delegate" || params.action === "reply") && !params.text?.trim()) {
        const required = params.action === "ask" ? "agent and text (the question)"
          : params.action === "delegate" ? "agent, text (the task), target and scope"
          : "messageId and text (the reply)";
        throw new Error(`${params.action} requires ${required} as parameters; \`text\` is missing.`);
      }
      const session = await ensureSession(ctx, "working");
      switch (params.action) {
        case "pulse": {
          const state = await readState();
          const rendered = renderPulse(state, session);
          // A deliberate pull is a look at the room, so it advances the "since you
          // were last here" stamp. With the ambient push off this is the only thing
          // that moves it, and a pull shows updates whatever the broadcast flag says.
          await stampPulledRoom(state, session);
          return toolResult("pulse", rendered);
        }
        case "focus": {
          const owns = params.owns?.trim() ? parseOwnership(params.owns) : undefined;
          if (!params.text?.trim() && !owns) {
            const label = `owns: ${ownershipLabel(session)}${session.owns?.length ? "" : " (derived from this session's name and project; set it with action=focus owns=...)"}`;
            return toolResult("focus", `${session.focus ? `Current focus: ${session.focus}` : "No focus recorded."} ${label}`);
          }
          const clean = params.text?.trim() ? truncate(params.text, 180) : session.focus;
          current = { ...session, focus: clean, focusPinned: clean ? true : session.focusPinned, updatedAt: now(), lastSeenAt: now() };
          if (owns) current.owns = owns;
          await writeSessionRecord(current, { force: true });
          const parts = [clean ? `Focus updated: ${clean}` : "", owns ? `Owns: ${owns.join(", ")} — you are the tiebreaker for this lane, and peers are told so on every message you send.` : ""];
          return toolResult("focus", parts.filter(Boolean).join(" "));
        }
        case "update":
          return toolResult("update", await publishUpdate(params.text || ""));
        case "ask":
          return toolResult("ask", await askPeer(params.agent || "", params.text || "", normalizeDelivery(params.delivery)));
        case "delegate":
          return toolResult("delegate", await delegatePeer(
            params.agent || "",
            params.text || "",
            params.target || "",
            params.scope || "",
            params.userAuthorization,
            params.acceptanceChecks,
            params.expectedArtifact,
            normalizeDelivery(params.delivery),
          ));
        case "reply":
          return toolResult("reply", await replyToMessage(params.messageId || "", params.text || "", normalizeDelivery(params.delivery)));
        case "inbox": {
          const state = await readState();
          const messages = unreadMessages(state, session);
          await markRead();
          return toolResult("inbox", renderInbox(messages));
        }
        case "checkpoint": {
          if (!params.text?.trim()) return toolResult("checkpoint", session.checkpoint ? `Current checkpoint: ${session.checkpoint.text}` : "No checkpoint saved.");
          return toolResult("checkpoint", await saveCheckpoint(params.text));
        }
        case "remember": {
          if (!params.text?.trim()) return toolResult("remember", "A fact or decision is required.");
          return toolResult("remember", await saveFact(params.text));
        }
        case "history": {
          const state = await readState();
          return toolResult("history", renderHistory(searchJournal(state, session, params.query || params.text)));
        }
      }
    },
  });

  pi.registerCommand("team", {
    description: "Show quiet shared peer context (also drops a TUI summary card); subcommands: expand, compact, focus, owns, update, ask, delegate, steer, reply, inbox, checkpoint, remember, history",
    handler: async (args, ctx) => {
      const session = await ensureSession(ctx, "idle");
      const [subcommand, ...rest] = splitCommandWords(args);
      const text = rest.join(" ").trim();
      try {
        if (!subcommand || subcommand === "summary") {
          await appendSummaryCard(session);
          const teamState = await readState();
          ctx.ui.notify(renderPulse(teamState, session), "info");
          // `/team` is a deliberate pull, so it advances the same stamp action=pulse
          // does. See stampPulledRoom.
          await stampPulledRoom(teamState, session);
          await refreshWidget(ctx);
          return;
        }
        if (subcommand === "expand" || subcommand === "details") {
          summaryExpanded = true;
          await refreshWidget(ctx);
          ctx.ui.notify("Team summary expanded", "info");
        } else if (subcommand === "compact" || subcommand === "collapse") {
          summaryExpanded = false;
          await refreshWidget(ctx);
          ctx.ui.notify("Team summary compacted", "info");
        } else if (subcommand === "focus") {
          if (!text) { ctx.ui.notify(session.focus ? `Focus: ${session.focus}` : "No focus recorded.", "info"); return; }
          current = { ...session, focus: truncate(text, 180), focusPinned: true, updatedAt: now(), lastSeenAt: now() };
          await updateState((state) => { state.sessions = state.sessions.map((item) => item.id === current!.id ? current! : item); });
          ctx.ui.notify(`Focus updated: ${current.focus}`, "info");
        } else if (subcommand === "owns") {
          if (!text) { ctx.ui.notify(`Owns: ${ownershipLabel(session)}${session.owns?.length ? "" : " (derived from session name and project)"}`, "info"); return; }
          const owned = parseOwnership(text);
          current = { ...session, owns: owned, updatedAt: now(), lastSeenAt: now() };
          await updateState((state) => { state.sessions = state.sessions.map((item) => item.id === current!.id ? current! : item); });
          ctx.ui.notify(`Owns: ${owned.join(", ")} — tiebreaker for this lane`, "info");
        } else if (subcommand === "update") {
          ctx.ui.notify(await publishUpdate(text), "info");
        } else if (subcommand === "ask" || subcommand === "steer") {
          const [agent, ...questionWords] = rest;
          const parsed = subcommand === "steer"
            ? { delivery: "steer" as const, words: questionWords }
            : splitCommandDelivery(questionWords);
          ctx.ui.notify(await askPeer(agent || "", parsed.words.join(" "), parsed.delivery), "info");
        } else if (subcommand === "delegate") {
          const [agent, ...delegationWords] = rest;
          const parsed = splitDelegationArgs(delegationWords);
          if (!agent || !parsed.target || !parsed.scope || parsed.words.length === 0) {
            throw new Error("Usage: /team delegate <agent> --target <repo/component> --scope <boundaries> [--user-authorization <quote>] [--acceptance-checks <checks>] [--expected-artifact <artifact>] <task>");
          }
          ctx.ui.notify(await delegatePeer(agent, parsed.words.join(" "), parsed.target, parsed.scope,
            parsed.userAuthorization, parsed.acceptanceChecks, parsed.expectedArtifact, parsed.delivery), "info");
        } else if (subcommand === "reply") {
          const [messageId, ...replyWords] = rest;
          const parsed = splitCommandDelivery(replyWords);
          ctx.ui.notify(await replyToMessage(messageId || "", parsed.words.join(" "), parsed.delivery), "info");
        } else if (subcommand === "inbox") {
          const messages = unreadMessages(await readState(), session);
          await markRead();
          const inboxText = renderInbox(messages);
          if (ctx.mode === "tui" && activeWidgetTui?.mode === "regular") showRegularNotice(ctx, inboxText, "info");
          else ctx.ui.notify(inboxText, "info");
        } else if (subcommand === "checkpoint") {
          if (!text) { ctx.ui.notify(session.checkpoint ? `Checkpoint: ${session.checkpoint.text}` : "No checkpoint saved.", "info"); return; }
          ctx.ui.notify(await saveCheckpoint(text), "info");
        } else if (subcommand === "remember") {
          if (!text.trim()) throw new Error("Usage: /team remember <fact or decision>");
          ctx.ui.notify(await saveFact(text), "info");
        } else if (subcommand === "history") {
          ctx.ui.notify(renderHistory(searchJournal(await readState(), session, text)), "info");
        } else {
          ctx.ui.notify("Usage: /team [focus|update|ask|delegate|steer|reply|inbox|checkpoint|remember|history] ...", "warning");
        }
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "warning");
      }
    },
  });

  // Durable, non-LLM summary card rendered in the TUI chat by /team.
  pi.registerEntryRenderer<{ lines: string[]; updatedAt: string }>(SUMMARY_TYPE, (entry, _options, theme) => {
    const data = entry.data ?? { lines: ["Team room"], updatedAt: now() };
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(theme.fg("accent", data.lines[0] ?? "Team room"), 0, 0));
    for (const line of data.lines.slice(1)) box.addChild(new Text(line, 0, 0));
    box.addChild(new Text(theme.fg("dim", `updated ${new Date(data.updatedAt).toLocaleTimeString()}`), 0, 0));
    return box;
  });
}
