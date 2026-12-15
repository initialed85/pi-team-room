import { createServer } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pruneState, resolveLimits, serializeState } from "./state-rules.mjs";

const PROTOCOL_VERSION = 1;
const SERVICE_TYPE = "pi-team-room";
const STATE_PATH = process.env.PI_TEAM_ROOM_STATE || join(process.env.HOME || ".", ".pi", "team-room", "state.json");
const PORT = Number(process.env.PI_TEAM_ROOM_PORT) || 43_321;
const BIND = process.env.PI_TEAM_ROOM_BIND || "0.0.0.0";
const SHARED_SECRET = process.env.PI_TEAM_ROOM_SHARED_SECRET || "";
const SYNC_MS = Number(process.env.PI_TEAM_ROOM_SYNC_MS) || 5_000;
const LEASE_GRACE_MS = Number(process.env.PI_TEAM_ROOM_NODE_GRACE_MS) || 120_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const STALE_SESSION_MS = 90_000;
const PEER_REQUEST_TIMEOUT_MS = 2_000;
// A room is usually one or two laptops and a desktop, but a laptop that is asleep
// only reveals it after the request timeout. Syncing peers one after another made
// that one peer delay every other peer's update, cycle after cycle.
const PEER_CONCURRENCY = 4;
const PEER_BACKOFF_BASE_MS = 1_000;
const PEER_BACKOFF_MAX_MS = 60_000;
// Record caps and retention windows come from the same module the Pi side uses.
// Both writers must prune identically, because this service POSTs whole state
// snapshots to peers: a record one node dropped would otherwise be re-imported
// by the next peer's snapshot and circulate indefinitely.
const LIMITS = resolveLimits();
const NETWORK_ENABLED = process.env.PI_TEAM_ROOM_NETWORK === "1";
const MDNS_ENABLED = process.env.PI_TEAM_ROOM_MDNS !== "0";

if (!NETWORK_ENABLED) process.exit(0);
if (!SHARED_SECRET) {
  console.error("pi-team-room network service: refusing to start without PI_TEAM_ROOM_SHARED_SECRET");
  process.exit(1);
}

const nodePath = join(dirname(STATE_PATH), "node.json");
const staticPeers = (process.env.PI_TEAM_ROOM_PEERS || "")
  .split(",")
  .map((value) => normalizeEndpoint(value))
  .filter(Boolean);
const node = await loadOrCreateNode();
const discoveredPeers = new Map();
let server;
let bonjour;
let browser;
let published;
let syncTimer;
let discoverySyncTimer;
let leaseTimer;
let syncing = false;
// mDNS `up` events can arrive while the initial sync is still spending its
// timeout budget on static peers. Do not lose that signal: queue one follow-up
// sync for the newly discovered endpoints instead of waiting for the next full
// interval (which is exactly the first-lookup/retry discovery gap).
let syncAgain = false;
let noSessionsSince;
let stopping = false;
// endpoint -> { failures, lastSuccessAt, lastFailureAt, lastError, nextAttemptAt }
const peerHealth = new Map();
let stateQueue = Promise.resolve();

function emptyState() {
  return { version: 1, sessions: [], messages: [], updates: [], journal: [] };
}

function validState(value) {
  if (!value || typeof value !== "object") return false;
  const candidate = value;
  return candidate.version === 1 && Array.isArray(candidate.sessions) && Array.isArray(candidate.messages) &&
    Array.isArray(candidate.updates) && Array.isArray(candidate.journal);
}

function cleanState(value) {
  if (!validState(value)) return emptyState();
  // Prune at ingest: a peer that has been asleep for a week must not be able to
  // hand this node its accumulated stale records, and every node applies the
  // same retention rules the Pi side applies on its own writes.
  return pruneState(value, { limits: LIMITS }).state;
}

async function loadState() {
  try {
    return cleanState(JSON.parse(await readFile(STATE_PATH, "utf8")));
  } catch {
    return emptyState();
  }
}

async function saveState(state) {
  const path = STATE_PATH;
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, serializeState(state), { mode: 0o600 });
  await rename(temp, path);
}

async function withState(fn) {
  // Peer syncs now run concurrently, but this node's room is a single file.
  // Same-process callers queue behind one another rather than each trying to win
  // the cross-process lock, so a parallel sync cycle spends its time merging
  // instead of retrying EEXIST.
  const run = stateQueue.then(() => withStateLock(fn));
  stateQueue = run.then(() => undefined, () => undefined);
  return run;
}

async function withStateLock(fn) {
  const path = STATE_PATH;
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await writeFile(lock, `${process.pid}\n`, { flag: "wx", mode: 0o600 });
      try {
        return await fn(await loadState());
      } finally {
        await unlink(lock).catch(() => undefined);
      }
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 + attempt * 5));
    }
  }
  // Match the extension's best-effort behavior if a crashed process left a lock.
  return fn(await loadState());
}

function timestamp(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function later(a, b) {
  return timestamp(a) >= timestamp(b) ? a : b;
}

function mergeRecords(left, right) {
  const leftTime = timestamp(left.updatedAt || left.createdAt);
  const rightTime = timestamp(right.updatedAt || right.createdAt);
  const merged = { ...(rightTime > leftTime ? left : right), ...(rightTime > leftTime ? right : left) };
  if (left.readAt || right.readAt) merged.readAt = later(left.readAt, right.readAt);
  if (left.deliveredAt || right.deliveredAt) merged.deliveredAt = later(left.deliveredAt, right.deliveredAt);
  if (left.surfacedAt || right.surfacedAt) merged.surfacedAt = later(left.surfacedAt, right.surfacedAt);
  return merged;
}

function mergeById(left, right, limit) {
  const records = new Map();
  for (const item of left) records.set(item.id, item);
  for (const item of right) records.set(item.id, records.has(item.id) ? mergeRecords(records.get(item.id), item) : item);
  return [...records.values()]
    .sort((a, b) => timestamp(a.createdAt || a.updatedAt) - timestamp(b.createdAt || b.updatedAt))
    .slice(-limit);
}

function mergeSessions(left, right) {
  const records = new Map();
  for (const item of left) records.set(item.id, item);
  for (const item of right) {
    records.set(item.id, records.has(item.id) ? mergeRecords(records.get(item.id), item) : item);
  }
  return [...records.values()]
    .sort((a, b) => timestamp(a.updatedAt) - timestamp(b.updatedAt))
    .slice(-LIMITS.maxSessions);
}

function mergeStates(left, right) {
  return pruneState({
    version: 1,
    sessions: mergeSessions(left.sessions, right.sessions),
    messages: mergeById(left.messages, right.messages, LIMITS.maxMessages),
    updates: mergeById(left.updates, right.updates, LIMITS.maxUpdates),
    journal: mergeById(left.journal, right.journal, LIMITS.maxJournalItems),
  }, { limits: LIMITS }).state;
}

function sameState(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function loadOrCreateNode() {
  try {
    const value = JSON.parse(await readFile(nodePath, "utf8"));
    if (value && typeof value.id === "string") return value;
  } catch {
    // First start or an old/incomplete node file.
  }
  const value = { id: randomUUID(), name: process.env.PI_TEAM_ROOM_NODE_NAME || hostname(), createdAt: new Date().toISOString() };
  await mkdir(dirname(nodePath), { recursive: true });
  await writeFile(nodePath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  return value;
}

function normalizeEndpoint(value) {
  if (!value) return undefined;
  try {
    const raw = value.trim();
    if (!raw) return undefined;
    const url = new URL(raw.includes("://") ? raw : `http://${raw}`);
    if (!url.port) url.port = String(PORT);
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/, "");
  } catch {
    return undefined;
  }
}

function advertiseAddress() {
  const configured = process.env.PI_TEAM_ROOM_ADVERTISE_HOST?.trim();
  if (configured) return configured;
  const candidates = [];
  for (const [name, values] of Object.entries(networkInterfaces())) {
    for (const value of values || []) {
      if (!value.internal && value.family === "IPv4") candidates.push({ name, address: value.address });
    }
  }
  const preferred = candidates.find((item) => /^(en|eth|wl|wlan|wifi)/i.test(item.name));
  return (preferred || candidates[0])?.address;
}

function endpointFromService(service) {
  const addresses = Array.isArray(service.addresses) ? service.addresses : [];
  const hinted = typeof service.txt?.addr === "string" ? service.txt.addr : undefined;
  const address = hinted || addresses.find((value) => /^\d{1,3}(\.\d{1,3}){3}$/.test(value)) || service.host;
  return normalizeEndpoint(`${address}:${service.port}`);
}

function authMatches(request) {
  const value = request.headers.authorization || "";
  const prefix = "Bearer ";
  if (!value.startsWith(prefix)) return false;
  const provided = Buffer.from(value.slice(prefix.length));
  const expected = Buffer.from(SHARED_SECRET);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

async function requestBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

server = createServer(async (request, response) => {
  try {
    if (request.url === "/healthz" && request.method === "GET") {
      sendJson(response, 200, { ok: true, protocol: PROTOCOL_VERSION });
      return;
    }
    if (!authMatches(request)) {
      sendJson(response, 401, { error: "unauthorized" });
      return;
    }
    if (request.url === "/v1/info" && request.method === "GET") {
      sendJson(response, 200, { protocol: PROTOCOL_VERSION, nodeId: node.id, name: node.name });
      return;
    }
    if (request.url === "/v1/peers" && request.method === "GET") {
      // Behind the shared secret on purpose: peer endpoints are LAN details, and
      // /healthz answers without one.
      sendJson(response, 200, peerSummary());
      return;
    }
    if (request.url === "/v1/state" && request.method === "GET") {
      sendJson(response, 200, await loadState());
      return;
    }
    if (request.url === "/v1/state" && request.method === "POST") {
      const payload = await requestBody(request);
      if (!validState(payload)) {
        sendJson(response, 400, { error: "invalid state" });
        return;
      }
      const incoming = cleanState(payload);
      const merged = await withState(async (local) => {
        const result = mergeStates(local, incoming);
        if (!sameState(local, result)) await saveState(result);
        return result;
      });
      sendJson(response, 200, { ok: true, state: merged });
      return;
    }
    sendJson(response, 404, { error: "not found" });
  } catch (error) {
    sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) });
  }
});

server.on("error", (error) => {
  if (error?.code === "EADDRINUSE") process.exit(0);
  console.error("pi-team-room network service:", error);
  process.exit(1);
});

function peerEndpoints() {
  return [...new Set([...staticPeers, ...discoveredPeers.values()])];
}

async function fetchJson(endpoint, options = {}) {
  const response = await fetch(endpoint, {
    ...options,
    signal: AbortSignal.timeout(PEER_REQUEST_TIMEOUT_MS),
    headers: { authorization: `Bearer ${SHARED_SECRET}`, ...(options.headers || {}) },
  });
  if (!response.ok) throw new Error(`peer returned HTTP ${response.status}`);
  return response.json();
}

async function syncPeer(endpoint) {
  const remote = cleanState(await fetchJson(`${endpoint}/v1/state`));
  const merged = await withState(async (local) => {
    const result = mergeStates(local, remote);
    if (!sameState(local, result)) await saveState(result);
    return result;
  });
  await fetchJson(`${endpoint}/v1/state`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(merged) });
}

function requestDiscoverySync() {
  if (stopping) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  if (discoverySyncTimer) return;
  discoverySyncTimer = setTimeout(() => {
    discoverySyncTimer = undefined;
    void syncAll();
  }, 25);
  discoverySyncTimer.unref?.();
}

async function syncAll() {
  if (stopping) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  try {
    const endpoints = peerEndpoints();
    const now = Date.now();
    const due = endpoints.filter((endpoint) => {
      const health = peerHealth.get(endpoint);
      return !health?.nextAttemptAt || health.nextAttemptAt <= now;
    });
    for (let index = 0; index < due.length; index += PEER_CONCURRENCY) {
      const batch = due.slice(index, index + PEER_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((endpoint) => syncPeer(endpoint)));
      if (stopping) return;
      for (let position = 0; position < batch.length; position++) recordPeerOutcome(batch[position], results[position]);
    }
    // A peer that stopped being advertised should not keep a health entry forever.
    for (const endpoint of [...peerHealth.keys()]) if (!endpoints.includes(endpoint)) peerHealth.delete(endpoint);
  } finally {
    syncing = false;
    if (syncAgain && !stopping) {
      syncAgain = false;
      requestDiscoverySync();
    }
  }
}

function recordPeerOutcome(endpoint, result) {
  const previous = peerHealth.get(endpoint) || { failures: 0 };
  if (result.status === "fulfilled") {
    peerHealth.set(endpoint, { failures: 0, lastSuccessAt: new Date().toISOString(), nextAttemptAt: 0 });
    return;
  }
  // Back off a peer that is not answering: it is usually a sleeping laptop, not a
  // bug, and hammering it every cycle costs a timeout window each time.
  const failures = previous.failures + 1;
  const delay = Math.min(PEER_BACKOFF_MAX_MS, PEER_BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6));
  peerHealth.set(endpoint, {
    failures,
    lastFailureAt: new Date().toISOString(),
    lastError: result.reason instanceof Error ? result.reason.message : String(result.reason),
    nextAttemptAt: Date.now() + delay,
  });
}

function peerSummary() {
  const endpoints = new Set([...peerEndpoints(), ...peerHealth.keys()]);
  // No cap. This used to return the first 32 endpoints, which on a fleet with more
  // static peers than that meant a roster that looked complete and was not - and
  // which 32 depended on discovery order, so two pulls could disagree. An operator
  // asking which peers a node can reach wants all of them, plus the count.
  const all = [...endpoints];
  return { total: all.length, peers: all.map((endpoint) => {
    const health = peerHealth.get(endpoint);
    return {
      endpoint,
      failures: health?.failures || 0,
      ...(health?.lastSuccessAt ? { lastSuccessAt: health.lastSuccessAt } : {}),
      ...(health?.lastFailureAt ? { lastFailureAt: health.lastFailureAt, lastError: health.lastError } : {}),
      ...(health?.nextAttemptAt ? { nextRetryAt: new Date(health.nextAttemptAt).toISOString() } : {}),
    };
  }) };
}

async function checkLease() {
  if (stopping) return;
  const state = await loadState();
  const cutoff = Date.now() - STALE_SESSION_MS;
  const active = state.sessions.some((session) => session.connected !== false && timestamp(session.lastSeenAt) >= cutoff);
  if (active) {
    noSessionsSince = undefined;
    return;
  }
  noSessionsSince ||= Date.now();
  if (Date.now() - noSessionsSince >= LEASE_GRACE_MS) stop();
}

async function startMdns() {
  if (!MDNS_ENABLED) return;
  try {
    const module = await import("bonjour-service");
    const Bonjour = module.Bonjour || module.default;
    const mdnsInterface = process.env.PI_TEAM_ROOM_MDNS_INTERFACE?.trim();
    bonjour = new Bonjour(mdnsInterface ? { interface: mdnsInterface } : {}, (error) => console.error("pi-team-room mDNS:", error));
    const address = advertiseAddress();
    published = bonjour.publish({
      name: `Pi Team Room — ${node.name}`,
      type: SERVICE_TYPE,
      port: PORT,
      txt: { v: String(PROTOCOL_VERSION), node: node.id, ...(address ? { addr: address } : {}) },
      disableIPv6: true,
    });
    browser = bonjour.find({ type: SERVICE_TYPE }, (service) => {
      if (service.txt?.node === node.id) return;
      const endpoint = endpointFromService(service);
      if (!endpoint) return;
      const key = service.fqdn || service.name || endpoint;
      const previous = discoveredPeers.get(key);
      discoveredPeers.set(key, endpoint);
      // The first lookup must not wait for the ordinary sync interval after
      // discovery. If initial sync is in flight, requestDiscoverySync records a
      // follow-up and runs it as soon as that work releases the guard.
      if (previous !== endpoint) requestDiscoverySync();
    });
    browser.on("down", (service) => {
      discoveredPeers.delete(service.fqdn || service.name);
    });
    browser.on("srv-update", requestDiscoverySync);
    browser.on("txt-update", requestDiscoverySync);
  } catch (error) {
    console.error("pi-team-room: mDNS unavailable; static peers still work:", error instanceof Error ? error.message : String(error));
  }
}

function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(syncTimer);
  clearTimeout(discoverySyncTimer);
  clearInterval(leaseTimer);
  try { browser?.stop(); } catch { /* best effort */ }
  try { published?.stop(); } catch { /* best effort */ }
  try { bonjour?.destroy(); } catch { /* best effort */ }
  // Closing the listener is not enough while a peer still holds a keep-alive
  // socket: a service that was asked to stop has to stop, or it holds whatever
  // process was waiting on it open for minutes.
  try { server?.closeAllConnections?.(); } catch { /* best effort */ }
  server?.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500);
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);

server.listen(PORT, BIND, async () => {
  await startMdns();
  await syncAll();
  syncTimer = setInterval(() => void syncAll(), SYNC_MS);
  leaseTimer = setInterval(() => void checkLease(), 15_000);
  syncTimer.unref?.();
  leaseTimer.unref?.();
});
