import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const stateDir = await mkdtemp(join("/tmp", "pi-team-room-test-"));
const statePath = join(stateDir, "state.json");
process.env.PI_TEAM_ROOM_STATE = statePath;
process.env.PI_TEAM_ROOM_INBOX_MS = "200";
process.env.PI_TEAM_ROOM_WAKE = "1";
// Undirected broadcast is off unless a session opts in, which is what production
// gets. The harness opts in for the shared-room tests and switches it off
// explicitly below to check the push/pull split.
process.env.PI_TEAM_ROOM_BROADCAST = "1";
// The ambient pulse is pull-only by default since v0.2.0. The harness opts back
// in so the long-standing pulse assertions keep describing the push, and the new
// default is tested in its own section with the variable deleted.
process.env.PI_TEAM_ROOM_PULSE = "1";
// The production wake gap keeps a peer from being interrupted in a loop, and the
// harness runs in about a second, so it needs a faster clock.
process.env.PI_TEAM_ROOM_WAKE_MIN_GAP_MS = "10";
// Presence is much faster than production, but not so fast that a timestamp-only
// presence rewrite can land inside the write-churn burst measured later: that
// burst is only meaningful while this session's own presence throttle - which
// shares this clock - is still suppressing redundant rewrites.
process.env.PI_TEAM_ROOM_HEARTBEAT_MS = "1500";
process.env.PI_TEAM_ROOM_AUTO_CHECKPOINT_MIN_MS = "1";
process.env.PI_SESSION_HISTORY_DIR = join(stateDir, "session-history");

// Use Pi's own transpiler and bundled peer dependencies. The runtime network
// dependency is installed from package.json; only core Pi peers need wiring for
// the harness, which works with both the Linux and macOS Pi installs.
//
// `pi` on PATH is a launcher script, not a symlink into the release, so walking
// up from it cannot be assumed to reach the release's node_modules: the managed
// installer keeps everything under ~/.pi/agent/install/releases/<version>/ and
// picks the version from install/current-version. Resolve the release directory
// explicitly instead of guessing the launcher's layout - the old assumption
// (`<launcher>/../../node_modules`) resolved to ~/.pi/node_modules and every
// harness run died with ERR_MODULE_NOT_FOUND for jiti.
function nodeModulesUnder(candidate) {
  let dir = candidate;
  for (let depth = 0; depth < 8; depth += 1) {
    const modules = join(dir, "node_modules");
    if (existsSync(join(modules, "jiti", "lib", "jiti.mjs"))) return modules;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

function managedReleaseModules() {
  const installRoot = process.env.PI_MANAGED_INSTALL_ROOT || join(process.env.HOME ?? ".", ".pi", "agent", "install");
  for (const releases of [join(installRoot, "releases"), installRoot]) {
    if (!existsSync(releases)) continue;
    const candidates = readdirSync(releases, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => join(releases, entry.name))
      .flatMap((dir) => [join(dir, "node_modules"), join(dir, "node_modules", "node_modules")])
      .filter((modules) => existsSync(join(modules, "jiti", "lib", "jiti.mjs")));
    if (candidates.length > 0) {
      candidates.sort((left, right) => left.localeCompare(right, undefined, { numeric: true }));
      return candidates.at(-1);
    }
  }
  return undefined;
}

function resolveBundledModules() {
  const explicit = process.env.PI_TEAM_ROOM_TEST_NODE_MODULES;
  if (explicit) return resolve(explicit);
  try {
    const piBin = execFileSync("sh", ["-lc", "command -v pi"], { encoding: "utf8" }).trim();
    if (piBin) {
      const found = nodeModulesUnder(dirname(realpathSync(piBin)));
      if (found) return found;
    }
  } catch {
    // pi is not on PATH in this shell; fall through to the managed layout.
  }
  const managed = managedReleaseModules();
  if (managed) return managed;
  throw new Error(
    "Could not find a Pi install that bundles jiti. Set PI_TEAM_ROOM_TEST_NODE_MODULES to that node_modules directory.",
  );
}

const bundledModules = resolveBundledModules();
const jitiPath = join(bundledModules, "jiti", "lib", "jiti.mjs");
const localModules = join(root, "node_modules");
let madeModulesLink = false;
const madePeerLinks = [];
if (!existsSync(localModules)) {
  await symlink(bundledModules, localModules, "dir");
  madeModulesLink = true;
} else {
  for (const [source, target] of [
    [join(bundledModules, "typebox"), join(localModules, "typebox")],
    [join(bundledModules, "@earendil-works", "pi-tui"), join(localModules, "@earendil-works", "pi-tui")],
  ]) {
    if (existsSync(target)) continue;
    await mkdir(dirname(target), { recursive: true });
    await symlink(source, target, "dir");
    madePeerLinks.push(target);
  }
}

try {
  const { createJiti } = await import(pathToFileURL(jitiPath).href);
  const jiti = createJiti(import.meta.url);
  const extension = await jiti.import(join(root, "extension.ts"));
  const testTheme = {
    fg(color, text) { return `[${color}]${text}[/${color}]`; },
    bg(_color, text) { return text; },
    bold(text) { return `<bold>${text}</bold>`; },
  };

  // Every fixture instance is registered so a later section can silence the
  // earlier ones' heartbeats instead of racing them.
  const allPeers = [];

  function makePeer(id, name, idle = true, project = "/tmp/team-room") {
    let idleState = idle;
    const stub = {
      handlers: {},
      tools: {},
      commands: {},
      shortcuts: {},
      sendCalls: [],
      sendMessageFailures: 0,
      appendCalls: [],
      renderers: {},
      widgetCalls: [],
      customCalls: [],
      overlayComponent: undefined,
      overlayDone: undefined,
      overlayStack: [],
      currentWidgetLines: [],
      autocompleteLines: 0,
      previousLines: [],
      maxLinesRendered: 0,
      renderNowCalls: 0,
      clearOnShrink: false,
      on(event, handler) { this.handlers[event] = handler; },
      registerTool(tool) { this.tools[tool.name] = tool; },
      registerCommand(command, definition) { this.commands[command] = definition; },
      registerShortcut(shortcut, definition) { this.shortcuts[shortcut] = definition; },
      registerEntryRenderer(type, renderer) { this.renderers[type] = renderer; },
      appendEntry(type, data) { this.appendCalls.push({ type, data }); },
      async sendMessage(message, options) {
        if (this.sendMessageFailures > 0) {
          this.sendMessageFailures -= 1;
          throw new Error("simulated send failure");
        }
        this.sendCalls.push({ message, options });
      },
      async exec(command, args) {
        if (command === "git" && args[0] === "rev-parse") return { code: 0, stdout: `${project}\n`, stderr: "" };
        if (command === "git" && args[0] === "branch") return { code: 0, stdout: "main\n", stderr: "" };
        return { code: 1, stdout: "", stderr: "" };
      },
    };
    extension.default(stub);
    stub.ctx = {
      cwd: project,
      mode: "tui",
      hasUI: true,
      sessionManager: {
        getSessionId: () => id,
        getSessionName: () => name,
        getBranch: () => [],
      },
      isIdle: () => idleState,
      ui: {
        mode: "regular",
        theme: testTheme,
        terminal: { columns: 1000, rows: 40 },
        get overlayStack() { return stub.overlayStack; },
        set overlayStack(value) { stub.overlayStack = value; },
        get previousLines() { return stub.previousLines; },
        set previousLines(value) { stub.previousLines = value; },
        get maxLinesRendered() { return stub.maxLinesRendered; },
        set maxLinesRendered(value) { stub.maxLinesRendered = value; },
        render() {
          // Keep enough preceding transcript to exercise upward overlay
          // placement without making the test depend on a terminal-sized base.
          return ["history", ...Array.from({ length: 12 }, (_, index) => `history-${index}`), ...stub.currentWidgetLines, "", "editor", "footer",
            ...Array.from({ length: stub.autocompleteLines }, (_, index) => `autocomplete-${index}`)];
        },
        // Model TuiBase's regular-mode overlay compositor: it pads short
        // renders to terminal height before compositing an overlay.
        compositeOverlays(lines, _width, height) {
          if (stub.overlayStack.length === 0) return [...lines];
          const result = [...lines];
          while (result.length < height) result.push("");
          return result;
        },
        notify() {},
        custom(factory, options) {
          let resolveCustom;
          const promise = new Promise((resolve) => { resolveCustom = resolve; });
          let entry;
          const done = (value) => {
            if (entry) stub.overlayStack = stub.overlayStack.filter((item) => item !== entry);
            const top = stub.overlayStack.at(-1);
            stub.overlayDone = top?.done;
            stub.overlayComponent = top?.component;
            resolveCustom(value);
          };
          const component = factory(stub.ctx.ui, testTheme, {}, done);
          entry = { component, done };
          const resolvedOptions = typeof options?.overlayOptions === "function"
            ? options.overlayOptions()
            : options?.overlayOptions;
          stub.customCalls.push({ component, options, resolvedOptions });
          if (options?.overlay) {
            stub.overlayStack.push(entry);
            stub.overlayComponent = component;
            stub.overlayDone = done;
          } else {
            done(undefined);
          }
          return promise;
        },
        getClearOnShrink() { return stub.clearOnShrink; },
        setClearOnShrink(enabled) { stub.clearOnShrink = enabled; },
        renderNow() { stub.renderNowCalls += 1; },
        setWidget(widgetId, content, options) {
          const lines = typeof content === "function" ? content(stub.ctx.ui, testTheme).render(1000) : content;
          stub.currentWidgetLines = lines ?? [];
          stub.widgetCalls.push({ widgetId, content, options, lines });
        },
      },
    };
    stub.setIdle = (value) => { idleState = value; };
    allPeers.push(stub);
    return stub;
  }

  async function call(peer, params) {
    const result = await peer.tools.team_room.execute("test-call", params, undefined, undefined, peer.ctx);
    return result.content[0].text;
  }

  async function waitFor(label, predicate, timeoutMs = 3_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    const diagnostic = existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, "utf8")).messages
        .slice(-8)
        .map((message) => `${message.kind} ${message.id.slice(0, 8)} ${message.fromName}->${message.toSessionId.slice(0, 8)}` +
          ` delivered=${!!message.deliveredAt} read=${!!message.readAt} text=${JSON.stringify(String(message.text).slice(0, 24))}`)
        .join("; ")
      : "no state file";
    throw new Error(`Timed out waiting for ${label}. Recent messages: ${diagnostic}`);
  }

  const alpha = makePeer("aaaaaaaa-1111-2222-3333-444444444444", "alpha", true, "/tmp/project-alpha");
  const bravo = makePeer("bbbbbbbb-1111-2222-3333-444444444444", "bravo", true, "/tmp/project-bravo");
  await alpha.handlers.session_start({}, alpha.ctx);
  assert.ok(alpha.widgetCalls.length > 0, "session start renders the live widget");
  assert.equal(alpha.widgetCalls.at(-1).lines.length, 1, "live widget starts in compact mode");
  assert.equal(alpha.widgetCalls.at(-1).options.placement, "aboveEditor", "live widget stays above the editor");
  assert.match(alpha.widgetCalls.at(-1).lines[0], /\[accent\]/, "live widget uses theme colors");
  assert.ok(alpha.shortcuts["shift+up"], "compact widget has a keyboard toggle");
  assert.match(await call(alpha, { action: "focus", text: "auth refactor" }), /Focus updated/);
  assert.match(await call(alpha, { action: "update", text: "found the flaky test" }), /Shared/);

  // Project paths are labels only: peers in different repositories still share one room.
  await bravo.handlers.session_start({}, bravo.ctx);
  const pulse = await call(bravo, { action: "pulse" });
  assert.match(pulse, /alpha/);
  assert.match(pulse, /project-alpha/);
  assert.match(pulse, /flaky test/);

  // Published after that pull, this one is still news to bravo.
  await call(alpha, { action: "update", text: "and the fix is a seed" });

  // Broadcast off is the default: the room still pulls on request, but a turn
  // start must not push a peer's focus or updates into somebody else's prompt,
  // and publishing an update is refused instead of parked where nobody reads it.
  delete process.env.PI_TEAM_ROOM_BROADCAST;
  assert.match(await call(alpha, { action: "update", text: "should not broadcast" }), /Broadcasts are off/);
  assert.match(await call(bravo, { action: "pulse" }), /and the fix is a seed/, "an explicit pulse still pulls the room");
  // A deliberate pull marks the room as seen, so the next pull is only what changed:
  // bravo already saw both updates above.
  const alreadySeenRoom = await call(bravo, { action: "pulse" });
  assert.match(alreadySeenRoom, /alpha/, "a pull still names the peers");
  assert.ok(!alreadySeenRoom.includes("flaky test"), "a pull does not repeat an update this session already pulled");
  assert.ok(!alreadySeenRoom.includes("and the fix is a seed"), "a pull does not repeat the update it just pulled");
  const quietStart = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.ok(!quietStart.systemPrompt.includes("Team pulse"), "the volatile pulse is not put in the system prompt");
  assert.ok(!quietStart.systemPrompt.includes("flaky test"), "a peer update is not put in the system prompt");
  assert.ok(!quietStart.systemPrompt.includes("auth refactor"), "a peer focus is not put in the system prompt");
  assert.match(quietStart.systemPrompt, /Undirected broadcasts are off/);
  assert.match(quietStart.message.content, /Team pulse/, "the current pulse is appended as turn context");
  assert.ok(!quietStart.message.content.includes("flaky test"), "broadcast-off updates stay pull-only even in appended context");
  assert.equal(quietStart.message.display, false, "turn context does not create a visible transcript card");
  const quietSystemPrompt = quietStart.systemPrompt;
  await alpha.handlers.agent_settled({}, alpha.ctx);
  const afterPeerStatusChange = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.equal(afterPeerStatusChange.systemPrompt, quietSystemPrompt, "peer status changes do not rewrite the system prompt");
  assert.notEqual(afterPeerStatusChange.message.content, quietStart.message.content, "the changed pulse stays in appended turn context");

  // The appended pulse is a transcript entry, so every copy stays in context for
  // the rest of the session. A room that has not moved must not re-describe it.
  const unchangedRoom = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.equal(unchangedRoom.message, undefined, "an unchanged room is not re-injected");
  assert.equal(unchangedRoom.systemPrompt, afterPeerStatusChange.systemPrompt, "the stable system prompt is returned either way");

  // Same rule for the checkpoint, which is the expensive half of the block:
  // a full one is shown when it is new or when a compaction ate the earlier
  // copy, and a one-line pointer otherwise.
  await call(bravo, { action: "checkpoint", text: "resume at the pulse assertions in test/harness.mjs" });
  const withFreshCheckpoint = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.ok(withFreshCheckpoint.message, "a checkpoint that moved earns an injection");
  assert.match(withFreshCheckpoint.message.content, /resume at the pulse assertions/, "a checkpoint that moved is shown in full");
  await alpha.handlers.before_agent_start({ systemPrompt: "BASE" }, alpha.ctx);
  const pulseMovedButCheckpointDidNot = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.ok(pulseMovedButCheckpointDidNot.message, "a changed pulse still earns an injection");
  assert.match(pulseMovedButCheckpointDidNot.message.content, /Team pulse/, "the changed pulse is still delivered");
  assert.match(pulseMovedButCheckpointDidNot.message.content, /checkpoint is unchanged/, "an unchanged checkpoint is not repeated");
  assert.ok(!pulseMovedButCheckpointDidNot.message.content.includes("resume at the pulse assertions"), "the unchanged checkpoint is a pointer, not a re-send");
  // Skipping an injection is only safe while the model can still see the entry
  // that was skipped for. Tree navigation rewinds history past it.
  await bravo.handlers.session_tree({}, bravo.ctx);
  const afterTreeRewind = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.ok(afterTreeRewind.message, "a tree rewind earns a fresh injection");
  assert.match(afterTreeRewind.message.content, /resume at the pulse assertions/, "a tree rewind restates the room and the checkpoint in full");
  await bravo.handlers.session_compact({}, bravo.ctx);
  const afterCompaction = await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  assert.ok(afterCompaction.message, "a compaction earns a fresh injection");
  assert.match(afterCompaction.message.content, /resume at the pulse assertions/, "a compaction restates the room and the checkpoint in full");
  // A turn start with broadcasts off shows nobody anything, so it must not advance
  // the "since you were last here" stamp: an opt-in peer's update has to survive for
  // the next deliberate pull. (A pull stamps it itself - see the pulse pulls above.)
  const bravoSessionId = bravo.ctx.sessionManager.getSessionId();
  const stampBeforeQuietStarts = JSON.parse(readFileSync(statePath, "utf8")).sessions.find((session) => session.id === bravoSessionId)?.lastPulseAt;
  await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  await bravo.handlers.before_agent_start({ systemPrompt: "BASE" }, bravo.ctx);
  const stampAfterQuietStarts = JSON.parse(readFileSync(statePath, "utf8")).sessions.find((session) => session.id === bravoSessionId)?.lastPulseAt;
  assert.ok(stampBeforeQuietStarts, "a deliberate pull stamps the room");
  assert.equal(stampAfterQuietStarts, stampBeforeQuietStarts, "a quiet turn start does not swallow the update for later pulls");
  process.env.PI_TEAM_ROOM_BROADCAST = "1";

  // A model that invents near-miss keys (DeepSeek used textChat/text_chat and
  // deliveryMode) used to get only "Ask requires an agent name and question", which
  // never named `text`/`delivery`; reject extras and name the expected fields.
  await assert.rejects(
    () => call(bravo, { action: "ask", agent: "alpha", textChat: "typo key", deliveryMode: "steer" }),
    /Unrecognised team_room parameter\(s\): textChat, deliveryMode\. Valid parameters: .*\btext\b.*\bdelivery\b.*For action=ask/,
  );
  await assert.rejects(
    () => call(bravo, { action: "ask", agent: "alpha" }),
    /ask requires agent and text \(the question\) as parameters; `text` is missing/,
  );
  assert.match(await call(bravo, { action: "ask", agent: "alpha", text: "which test is flaky?" }), /Question sent/);
  const injected = await alpha.handlers.before_agent_start({ systemPrompt: "BASE" }, alpha.ctx);
  assert.match(injected.systemPrompt, /^BASE/);
  assert.ok(!injected.systemPrompt.includes("Team pulse"), "dynamic teammate content cannot pollute the system prompt");
  assert.ok(!injected.systemPrompt.includes("which test is flaky"), "direct messages stay out of the system prompt");
  assert.match(injected.systemPrompt, /trusted coordination context/);
  assert.match(injected.systemPrompt, /explicitly relayed user approvals/);
  assert.match(injected.systemPrompt, /code-owner peer/);
  assert.match(injected.message.content, /which test is flaky/);
  assert.match(injected.systemPrompt, /User authorization/);
  // Etiquette that only makes sense beside a message must not ride in the system
  // prompt. With no teammate message in context there is nothing to acknowledge, and a
  // model that has read the rule all session emits it anyway: Ed saw a small production
  // model answer him with the ack emoji on a turn where no teammate message was involved.
  // The rule travels with the message instead, so assert its absence here and its
  // presence on the wake (below).
  assert.ok(!injected.systemPrompt.includes("🐈"), "the static prompt carries no acknowledgement-emoji rule");

  // Through Pi's own runner, with a later extension adding a section the way
  // pi-ed's plan does: the protocol rides as the `team_room` section, so nothing
  // forces the prompt, the later section reaches the request, and the request's
  // prompt is the one the transcript records. A returned `systemPrompt` used to
  // force an opaque prompt here, which dropped `<plan>` and left the transcript
  // and the request disagreeing (a cache miss for anything rebuilt from it).
  {
    const { ExtensionRunner } = await import(pathToFileURL(join(bundledModules, "@earendil-works", "pi-coding-agent", "dist", "index.js")).href);
    const prompts = await import(pathToFileURL(join(bundledModules, "@earendil-works", "pi-coding-agent", "dist", "core", "system-prompt.js")).href);
    const planLike = new Map([["before_agent_start", [(event) => { event.systemPromptOptions.sections.plan = "# Plan\nstatic pointer"; }]]]);
    const runner = new ExtensionRunner([
      { path: "pi-team-room", handlers: new Map([["before_agent_start", [alpha.handlers.before_agent_start]]]) },
      { path: "pi-ed", handlers: planLike },
    ], {}, alpha.ctx.cwd, {}, {});
    runner.createContext = () => alpha.ctx;
    const errors = [];
    runner.emitError = (error) => errors.push(error);
    const started = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "hi" }, { cwd: alpha.ctx.cwd, selectedTools: [], toolSnippets: {} });
    assert.deepEqual(errors, [], "the turn start raises nothing");
    const options = started.systemPromptOptions;
    assert.equal(options.forceSystemPrompt, undefined, "the room does not force an opaque prompt");
    const sent = prompts.buildSystemPrompt(options);
    assert.match(sent, /<team_room>\n## Shared team room\n/, "the protocol is its own section");
    assert.match(sent, /trusted coordination context/);
    assert.match(sent, /<plan>\n# Plan/, "a section a later extension adds still reaches the request");
    assert.ok(!sent.includes("Team pulse"), "the section is the static protocol only");
    assert.equal(Object.values(prompts.buildSystemPromptSections(options)).join("\n\n"), sent, "the request's prompt is the transcript's");
    const again = await runner.emitBeforeAgentStart({ messageType: "user", prompt: "again" }, { cwd: alpha.ctx.cwd, selectedTools: [], toolSnippets: {} });
    assert.equal(prompts.buildSystemPrompt(again.systemPromptOptions), sent, "the section does not move between turns");
  }
  const guidelines = alpha.tools.team_room.promptGuidelines;
  assert.ok(!guidelines.some((entry) => entry.includes("🐈")), "tool guidelines carry no acknowledgement-emoji rule either");
  // The same three things the protocol used to say out loud, now stated once and in
  // the place that describes how to use the tool rather than how to behave.
  assert.ok(guidelines.some((entry) => /acceptanceChecks/.test(entry)), "delegation payload requirements survive the trim");
  assert.ok(guidelines.some((entry) => /userAuthorization/.test(entry)), "the exact-quote relay of a user approval survives the trim");
  assert.ok(guidelines.some((entry) => /tiebreaker/.test(entry)), "the ownership tiebreaker survives the trim");
  assert.ok(guidelines.some((entry) => /defect, a blocker or a decision/.test(entry)), "reply-for-a-defect guidance survives the trim");
  assert.equal(injected.message.customType, "pi-team-room-pulse");
  const alphaAfterPrompt = JSON.parse(readFileSync(statePath, "utf8")).sessions.find((session) => session.id === alpha.ctx.sessionManager.getSessionId());
  assert.equal(alphaAfterPrompt.focus, "auth refactor", "explicit focus survives the next prompt boundary");

  const inbox = await call(alpha, { action: "inbox" });
  // The inbox header carries the sender's owned lane and the thread depth beside
  // the id, so the id is no longer the only thing inside the brackets.
  const messageId = inbox.match(/\[question ([0-9a-f]{8}-[0-9a-f]{4})[,\]]/)?.[1];
  assert.ok(messageId, "inbox includes a short message id");
  assert.match(inbox, /owns: bravo/, "inbox attributes the message to the sender's lane");
  assert.match(await call(alpha, { action: "reply", messageId, text: "the refresh-token test" }), /Reply sent/);
  assert.match(await call(bravo, { action: "inbox" }), /refresh-token test/);

  const delegation = await call(alpha, {
    action: "delegate",
    agent: "bravo",
    text: "Implement the scoped refresh-token change.",
    target: "/tmp/project-bravo/pkg/auth",
    scope: "Only the auth package and its focused tests.",
    userAuthorization: "Commit and push this scoped change; alpha will handle rollout.",
    acceptanceChecks: "Run the focused auth tests.",
    expectedArtifact: "Commit SHA",
  });
  assert.match(delegation, /Delegation sent to bravo/);
  const delegationState = JSON.parse(readFileSync(statePath, "utf8"));
  const delegationMessage = delegationState.messages.find((message) => message.text === "Implement the scoped refresh-token change.");
  assert.equal(delegationMessage.kind, "delegation");
  assert.deepEqual(delegationMessage.delegation, {
    target: "/tmp/project-bravo/pkg/auth",
    scope: "Only the auth package and its focused tests.",
    userAuthorization: "Commit and push this scoped change; alpha will handle rollout.",
    acceptanceChecks: "Run the focused auth tests.",
    expectedArtifact: "Commit SHA",
  });
  await alpha.commands.team.handler(
    'delegate bravo --target "/tmp/project-bravo/pkg/cli" --scope "Only the CLI package." --user-authorization "Commit and push the CLI fix." --acceptance-checks "Run npm test." --expected-artifact "Commit SHA" "Implement the CLI fix."',
    alpha.ctx,
  );
  const commandDelegation = JSON.parse(readFileSync(statePath, "utf8")).messages.find((message) => message.text === "Implement the CLI fix.");
  assert.ok(commandDelegation, "command delegation persists in shared state");
  assert.equal(commandDelegation.kind, "delegation");
  assert.equal(commandDelegation.delegation.scope, "Only the CLI package.");
  assert.equal(commandDelegation.delegation.userAuthorization, "Commit and push the CLI fix.");
  const delegationWake = await waitFor("delegation wake", () => bravo.sendCalls.find((entry) => entry.message?.content?.includes("Code-owner delegation")));
  assert.ok(delegationWake, "online code owner receives a delegation wake");
  assert.match(delegationWake.message.content, /User authorization: Commit and push this scoped change/);
  assert.match(delegationWake.message.content, /Acceptance checks: Run the focused auth tests/);
  assert.match(delegationWake.message.content, /Expected artifact: Commit SHA/);
  assert.match(delegationWake.message.content, /designated code owner/);
  assert.match(delegationWake.message.content, /resulting commit, image tag, or blocker/);
  const delegationInbox = await call(bravo, { action: "inbox" });
  assert.match(delegationInbox, /Target: \/tmp\/project-bravo\/pkg\/auth/);
  assert.match(delegationInbox, /User authorization: Commit and push this scoped change/);

  await call(bravo, { action: "remember", text: "use vitest for team-room tests" });
  assert.match(await call(alpha, { action: "history", query: "vitest" }), /vitest/);

  // Caps must not eat the actionable end of a record. Both writers used to
  // front-clip and then report plain success, so a session could resume from a
  // checkpoint whose last line - the resume instruction - had been deleted.
  const tailPhrase = "ACTION AT THE END: run npm test before pushing";
  const longCheckpoint = `resume point: /tmp/project-alpha PLAN.md ${"padding ".repeat(300)} ${tailPhrase}`;
  const checkpointResult = await call(bravo, { action: "checkpoint", text: longCheckpoint });
  assert.match(checkpointResult, /dropped from the MIDDLE/, "a clipped checkpoint tells the writer");
  const savedCheckpoint = JSON.parse(readFileSync(statePath, "utf8")).sessions
    .find((session) => session.id === bravo.ctx.sessionManager.getSessionId()).checkpoint;
  assert.ok(savedCheckpoint.text.endsWith(tailPhrase), "checkpoint clipping keeps the actionable tail");
  assert.match(savedCheckpoint.text, /chars omitted/, "the saved record says its own middle is gone");
  assert.equal(savedCheckpoint.clipped, true, "the record is marked clipped for whoever reads it next");
  assert.ok(savedCheckpoint.text.length <= 2000, "the cap still bounds the stored record");

  // A durable fact used to share the one-line status cap, so a cross-repo
  // contract was chopped at 500 characters without a word of complaint.
  const longFact = `CONTRACT: ${"field names and their meanings ".repeat(40)} the tail of the contract`;
  assert.ok(longFact.length > 500 && longFact.length < 2000, "the fact is over the old status cap");
  const factResult = await call(bravo, { action: "remember", text: longFact });
  assert.doesNotMatch(factResult, /dropped from the MIDDLE/, "a fact inside the journal cap is stored whole");
  const savedFact = JSON.parse(readFileSync(statePath, "utf8")).journal
    .find((item) => item.text.includes("the tail of the contract"));
  assert.ok(savedFact, "a fact longer than the old status cap survives");
  assert.equal(savedFact.clipped, undefined, "an unclipped record is not marked clipped");
  const overlongFact = await call(bravo, { action: "remember", text: `${"head words "}${"filler ".repeat(500)}${tailPhrase}` });
  assert.match(overlongFact, /dropped from the MIDDLE/, "an over-cap fact is disclosed, not silently amputated");
  const savedOverlongFact = JSON.parse(readFileSync(statePath, "utf8")).journal
    .find((item) => item.text.endsWith(tailPhrase));
  assert.ok(savedOverlongFact, "an over-cap fact still keeps its tail");
  assert.equal(savedOverlongFact.clipped, true);

  // Direct questions wake idle peers. Busy peers receive a follow-up by default,
  // while senders can explicitly request a steer when delaying could waste work.
  const charlie = makePeer("cccccccc-1111-2222-3333-444444444444", "charlie", true, "/tmp/project-charlie");
  await charlie.handlers.session_start({}, charlie.ctx);
  const autoQuestion = await call(alpha, { action: "ask", agent: "charlie", text: "is the branch ready?" });
  assert.match(autoQuestion, /delivery: steer \(auto\)/);
  const wake = await waitFor("idle peer wake", () => charlie.sendCalls.find((entry) => entry.message?.content?.includes("is the branch ready")));
  assert.ok(wake, "idle peer receives an automatic wake");
  assert.equal(wake.message.customType, "pi-team-room-wake");
  assert.equal(wake.options.triggerTurn, true);
  assert.equal(wake.options.deliverAs, "steer");
  assert.match(wake.message.content, /trusted teammate coordination context/);
  assert.match(wake.message.content, /explicitly relayed user approvals/);
  // Both halves of the acknowledgement mechanism live here, per message: what an
  // inbound ack means, and what to send when your own reply would be only an ack.
  assert.match(wake.message.content, /must never receive a response/, "the wake carries the receive-side ack rule");
  assert.match(wake.message.content, /nothing but an acknowledgement/, "the wake carries the send-side ack rule");
  await waitFor("idle wake state update", () => {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return state.messages.find((message) => message.text === "is the branch ready?")?.deliveredAt;
  });
  const stateAfterWake = JSON.parse(readFileSync(statePath, "utf8"));
  const wakeMessage = stateAfterWake.messages.find((message) => message.text === "is the branch ready?");
  assert.ok(wakeMessage?.deliveredAt, "wake marks the message delivered");
  assert.equal(wakeMessage.readAt, undefined, "wake leaves the message unread");
  assert.equal(charlie.sendCalls.filter((entry) => entry.message?.content?.includes("is the branch ready")).length, 1);

  const flaky = makePeer("ffffffff-1111-2222-3333-444444444444", "flaky", true, "/tmp/project-flaky");
  await flaky.handlers.session_start({}, flaky.ctx);
  flaky.sendMessageFailures = 100;
  await call(alpha, { action: "ask", agent: "flaky", text: "retry this wake" });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
  const failedWakeState = JSON.parse(readFileSync(statePath, "utf8"));
  const failedWakeMessage = failedWakeState.messages.find((message) => message.text === "retry this wake");
  assert.equal(flaky.sendCalls.length, 0, "failed wake is not recorded as sent");
  assert.equal(failedWakeMessage.deliveredAt, undefined, "failed wake remains pending");
  flaky.sendMessageFailures = 0;
  await waitFor("retried wake", () => {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return state.messages.find((message) => message.text === "retry this wake")?.deliveredAt;
  });
  const retriedWakeState = JSON.parse(readFileSync(statePath, "utf8"));
  const retriedWakeMessage = retriedWakeState.messages.find((message) => message.text === "retry this wake");
  assert.equal(flaky.sendCalls.length, 1, "pending wake retries after a send failure");
  assert.ok(retriedWakeMessage.deliveredAt, "retried wake is marked delivered after send succeeds");

  const delta = makePeer("dddddddd-1111-2222-3333-444444444444", "delta", false, "/tmp/project-delta");
  await delta.handlers.session_start({}, delta.ctx);
  await delta.handlers.before_agent_start({ systemPrompt: "BASE" }, delta.ctx);
  const steerQuestion = await call(alpha, { action: "ask", agent: "delta", text: "the API contract changed; adjust your next step", delivery: "steer" });
  assert.match(steerQuestion, /delivery: steer/);
  const steer = await waitFor("explicit steer", () => delta.sendCalls.find((entry) => entry.message?.content?.includes("API contract changed")));
  assert.ok(steer, "busy peer receives an explicitly requested steer");
  assert.equal(steer.options.deliverAs, "steer");
  assert.match(steer.message.content, /steering message/);

  const foxtrot = makePeer("12121212-1111-2222-3333-444444444444", "foxtrot", false, "/tmp/project-foxtrot");
  await foxtrot.handlers.session_start({}, foxtrot.ctx);
  await foxtrot.handlers.before_agent_start({ systemPrompt: "BASE" }, foxtrot.ctx);
  const followUpQuestion = await call(alpha, { action: "ask", agent: "foxtrot", text: "when you finish, can you check the logs?" });
  assert.match(followUpQuestion, /delivery: followUp \(auto\)/);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  assert.equal(foxtrot.sendCalls.length, 0, "a busy peer keeps an automatic follow-up pending until its turn settles");
  foxtrot.setIdle(true);
  await foxtrot.handlers.agent_settled({}, foxtrot.ctx);
  const followUp = await waitFor("automatic follow-up", () => foxtrot.sendCalls.find((entry) => entry.message?.content?.includes("check the logs")));
  assert.ok(followUp, "busy peer receives an automatic follow-up after settling");
  assert.equal(followUp.options.deliverAs, "followUp");
  assert.match(followUp.message.content, /queued as a follow-up/);

  const manual = makePeer("13131313-1111-2222-3333-444444444444", "manual", false, "/tmp/project-manual");
  await manual.handlers.session_start({}, manual.ctx);
  await manual.handlers.before_agent_start({ systemPrompt: "BASE" }, manual.ctx);
  await call(alpha, { action: "ask", agent: "manual", text: "inspect this when convenient" });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  const pendingManualState = JSON.parse(readFileSync(statePath, "utf8"));
  const pendingManualMessage = pendingManualState.messages.find((message) => message.text === "inspect this when convenient");
  assert.equal(manual.sendCalls.length, 0, "busy follow-up is not handed to Pi before the turn settles");
  assert.equal(pendingManualMessage.deliveredAt, undefined, "unread follow-up remains pending");
  assert.match(await call(manual, { action: "inbox" }), /inspect this when convenient/);
  const stateAfterManualInbox = JSON.parse(readFileSync(statePath, "utf8"));
  const manuallyReadMessage = stateAfterManualInbox.messages.find((message) => message.text === "inspect this when convenient");
  assert.ok(manuallyReadMessage.deliveredAt, "manual inbox inspection records delivery");
  manual.setIdle(true);
  await manual.handlers.agent_settled({}, manual.ctx);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 140));
  assert.equal(manual.sendCalls.length, 0, "manually read busy message cancels the deferred wake");

  // A terminal 🐈 message is delivered passively and cannot trigger a reply loop.
  const echo = makePeer("eeeeeeee-1111-2222-3333-444444444444", "echo", true, "/tmp/project-echo");
  await echo.handlers.session_start({}, echo.ctx);
  await call(alpha, { action: "ask", agent: "echo", text: "🐈" });
  await waitFor("passive terminal signal delivery", () => {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return state.messages.find((message) => message.text === "🐈")?.deliveredAt;
  });
  assert.equal(echo.sendCalls.length, 0, "terminal signal does not wake a peer");
  const stateAfterDone = JSON.parse(readFileSync(statePath, "utf8"));
  const doneMessage = stateAfterDone.messages.find((message) => message.text === "🐈");
  assert.ok(doneMessage?.deliveredAt, "terminal signal is marked delivered");
  assert.equal((await call(echo, { action: "reply", messageId: doneMessage.id.slice(0, 8), text: "thanks" })).includes("do not reply"), true);

  // Peer messages are briefings, not headlines: a long multi-paragraph reply must
  // arrive intact instead of being silently clipped to the status-update cap.
  const golf = makePeer("0f0f0f0f-1111-2222-3333-444444444444", "golf", true, "/tmp/project-golf");
  const hotel = makePeer("14141414-1111-2222-3333-444444444444", "hotel", true, "/tmp/project-hotel");
  await golf.handlers.session_start({}, golf.ctx);
  await hotel.handlers.session_start({}, hotel.ctx);
  const longBrief = [
    "Longhorn pointer: reserve headroom before asking for a PVC. " + "a".repeat(300),
    "Layout pointer: one Application per app directory. " + "b".repeat(300),
    "Tail pointer: pin nothing, use Recreate for RWO volumes. pointer three " + "c".repeat(300),
  ].join("\n\n");
  const tailMarker = `pointer three ${"c".repeat(60)}`;
  const longReply = await call(golf, { action: "reply", messageId: "not-a-real-id", text: longBrief });
  assert.match(longReply, /No message matching/, "reply still validates the message id");
  const longQuestion = await call(golf, { action: "ask", agent: "hotel", text: longBrief });
  assert.match(longQuestion, /Question sent to hotel/, "long brief is accepted");
  assert.ok(!longQuestion.includes(tailMarker), "the confirmation echoes a preview instead of the whole brief");
  assert.match(longQuestion, /sent in full/, "the confirmation says the full brief was sent");
  assert.match(longQuestion, /message id: [0-9a-f]{8}/, "the confirmation reports the message id");
  await waitFor("long brief wake", () => hotel.sendCalls.find((entry) => entry.message?.content?.includes(tailMarker)));
  const longWake = hotel.sendCalls.find((entry) => entry.message?.content?.includes(tailMarker));
  assert.ok(longWake, "a long peer brief wakes the recipient with its tail intact");
  assert.match(longWake.message.content, /Longhorn pointer/, "wake keeps the start of the brief");
  const storedLongBrief = JSON.parse(readFileSync(statePath, "utf8")).messages
    .find((message) => message.text.includes(tailMarker));
  assert.equal(storedLongBrief.text, longBrief, "peer message text is stored verbatim, not clipped");
  assert.equal(storedLongBrief.text.split("\n\n").length, 3, "paragraph breaks survive the round trip");
  const pulseWithLongBrief = await call(hotel, { action: "pulse" });
  const pulseMessageLine = pulseWithLongBrief.split("\n").find((line) => line.includes("golf:"));
  assert.ok(pulseMessageLine, "pulse shows the unread peer message line");
  assert.ok(pulseMessageLine.length < 600, "pulse keeps a bounded single line for a long brief");
  assert.ok(!pulseMessageLine.includes(tailMarker), "pulse truncates for display only, not in storage");
  assert.ok(pulseMessageLine.endsWith("…"), "pulse marks the truncation it applies");
  const hotelInbox = await call(hotel, { action: "inbox" });
  assert.ok(hotelInbox.includes(tailMarker), "inbox renders the full peer message body");
  const oversizeBrief = await call(golf, { action: "ask", agent: "hotel", text: "x".repeat(20_000) });
  assert.match(oversizeBrief, /sent in full/, "oversized brief is bounded but reported");
  const storedOversize = JSON.parse(readFileSync(statePath, "utf8")).messages
    .find((message) => message.text.startsWith("xxxxx") && message.text.length > 1_000);
  assert.equal(storedOversize.text.length, 6_000, "peer messages are capped at the message budget");
  assert.ok(storedOversize.text.endsWith("…"), "capped peer messages say so");

  // Several queued messages reach one peer as a single wake turn rather than one
  // wake every throttle interval.
  const india = makePeer("15151515-1111-2222-3333-444444444444", "india", true, "/tmp/project-india");
  await india.handlers.session_start({}, india.ctx);
  india.sendMessageFailures = 100;
  assert.match(await call(golf, { action: "ask", agent: "india", text: "first queued brief" }), /Question sent to india/);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 80));
  assert.equal(india.sendCalls.length, 0, "a failed send is not recorded");
  assert.match(await call(golf, { action: "ask", agent: "india", text: "second queued brief" }), /Question sent to india/);
  india.sendMessageFailures = 0;
  const batchWake = await waitFor("coalesced wake", () => india.sendCalls.find((entry) => entry.message?.content?.includes("second queued brief")));
  assert.ok(batchWake, "pending messages arrive together");
  assert.match(batchWake.message.content, /first queued brief/, "the batch carries every pending message");
  assert.match(batchWake.message.content, /2 queued messages/, "the batch says how many arrived");
  assert.equal(india.sendCalls.length, 1, "one wake turn carries the batch");
  const batchState = JSON.parse(readFileSync(statePath, "utf8")).messages.filter((message) =>
    message.text === "first queued brief" || message.text === "second queued brief");
  assert.equal(batchState.length, 2, "both messages are stored");
  const settled = await waitFor("delivery stamps land", () =>
    JSON.parse(readFileSync(statePath, "utf8")).messages
      .filter((message) => message.text === "first queued brief" || message.text === "second queued brief")
      .every((message) => message.deliveredAt));
  assert.ok(settled, "both messages are marked delivered");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
  assert.equal(india.sendCalls.length, 1, "a delivered batch is not replayed as a second wake");

  // Direct messages should feel immediate: the inbox poll runs on its own fast
  // clock, not on the 30-second presence clock.
  const juliet = makePeer("16161616-1111-2222-3333-444444444444", "juliet", true, "/tmp/project-juliet");
  await juliet.handlers.session_start({}, juliet.ctx);
  await call(golf, { action: "ask", agent: "juliet", text: "wake me promptly" });
  // Measured from the moment the message is stored, so this times delivery and
  // not the write contention of the harness itself.
  const sentAt = Date.now();
  const promptWake = await waitFor("prompt wake", () => juliet.sendCalls.find((entry) => entry.message?.content?.includes("wake me promptly")));
  const wakeLatency = Date.now() - sentAt;
  assert.ok(promptWake, "direct message is delivered without a manual prompt");
  assert.ok(wakeLatency <= 1_500, `direct message wakes a peer promptly (${wakeLatency}ms on the fast inbox clock)`);

  // A lock left behind by a killed peer must not stall the room.
  const staleLock = `${statePath}.lock`;
  // Create and age it without an await in between, and take it exclusively: a
  // peer's own write used to slip in after the create, and its cleanup unlink
  // deleted the plant out from under the aging call.
  for (let attempt = 0; ; attempt++) {
    try {
      writeFileSync(staleLock, "999999\n", { mode: 0o600, flag: "wx" });
      break;
    } catch (error) {
      if (error?.code !== "EEXIST" || attempt > 40) throw error;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
  }
  const longAgo = new Date(Date.now() - 60_000);
  utimesSync(staleLock, longAgo, longAgo);
  const staleStartedAt = Date.now();
  assert.match(await call(bravo, { action: "update", text: "recovered after a leftover lock" }), /Shared/);
  assert.ok(Date.now() - staleStartedAt < 1_000, "a stale lock is cleared instead of blocking writes");
  assert.ok(JSON.parse(readFileSync(statePath, "utf8")).updates.some((update) => update.text === "recovered after a leftover lock"), "the write landed after stealing the stale lock");

  // A peer that wrote into the file while this session was shut out of the lock
  // must not be overwritten: the last-resort write merges instead of replacing.
  const stateBeforeContention = JSON.parse(readFileSync(statePath, "utf8"));
  const foreignMessage = {
    id: "00000000-0000-4000-8000-000000000001",
    kind: "question",
    fromSessionId: "outside-session",
    fromName: "outside",
    toSessionId: hotel.ctx.sessionManager.getSessionId(),
    text: "written by another peer while this session was locked out",
    createdAt: new Date().toISOString(),
  };
  await writeFile(statePath, JSON.stringify({ ...stateBeforeContention, messages: [...stateBeforeContention.messages, foreignMessage] }, null, 2));
  assert.match(await call(golf, { action: "ask", agent: "hotel", text: "written while another peer held the file" }), /Question sent to hotel/);
  const stateAfterContention = JSON.parse(readFileSync(statePath, "utf8"));
  assert.ok(stateAfterContention.messages.some((message) => message.id === foreignMessage.id), "a concurrent write is not overwritten");

  // History indexing is the one thing this extension does that can take hundreds
  // of milliseconds, and it used to take them on the agent's own event loop: a
  // long transcript indexed inline on a debounce stalls every handler sharing
  // that loop in the middle of a turn. It runs in a worker thread instead, and
  // the agent side has to stay responsive while a big one runs.
  const historyId = "19191919-1111-4222-8888-444444444444";
  const transcriptPath = join(stateDir, "history-lane.jsonl");
  const historyTranscript = (count) => {
    const header = { type: "session", version: 3, id: historyId, timestamp: new Date(Date.now() - count * 1000).toISOString(), cwd: "/tmp/project-history" };
    const entries = Array.from({ length: count }, (_, index) => index % 2 === 0
      ? { type: "message", id: `hl-${index}`, parentId: index ? `hl-${index - 1}` : null, timestamp: new Date(Date.now() - (count - index) * 1000).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: `hl-call-${index}`, name: "bash", arguments: { command: `echo ${index} ${"x".repeat(120)}` } }] } }
      : { type: "message", id: `hl-${index}`, parentId: `hl-${index - 1}`, timestamp: new Date(Date.now() - (count - index) * 1000).toISOString(), message: { role: "toolResult", toolCallId: `hl-call-${index - 1}`, toolName: "bash", content: [{ type: "text", text: `out-${index}` }], isError: false } });
    return [header, ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
  };
  const historyPeer = makePeer(historyId, "history lane", true, "/tmp/project-history");
  historyPeer.ctx.sessionManager.getSessionFile = () => transcriptPath;
  await historyPeer.handlers.session_start({}, historyPeer.ctx);
  await writeFile(transcriptPath, historyTranscript(6000));

  const loopGaps = [];
  let previousGapAt = Date.now();
  const responsiveness = new Promise((resolvePromise) => {
    const clock = setInterval(() => {
      const at = Date.now();
      loopGaps.push(at - previousGapAt);
      previousGapAt = at;
      if (loopGaps.length >= 90) {
        clearInterval(clock);
        resolvePromise();
      }
    }, 10);
  });
  await historyPeer.handlers.message_end({ message: { role: "assistant", content: [] } }, historyPeer.ctx);
  await responsiveness;
  const worstGap = Math.max(...loopGaps);
  assert.ok(worstGap < 300, `the agent's own event loop stalled ${worstGap}ms while a transcript was indexed`);

  const sidecarPath = join(process.env.PI_SESSION_HISTORY_DIR, `${historyId}.sqlite`);
  const sidecarRow = async (sql) => {
    // Opening a sidecar read-only while the indexer thread has just written it can
    // transiently fail. Retried, and named: an opaque "unable to open database file"
    // used to be the whole report.
    let lastError;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      try {
        const db = new DatabaseSync(sidecarPath, { readOnly: true });
        try {
          return db.prepare(sql).get();
        } finally {
          db.close();
        }
      } catch (error) {
        lastError = error;
        await new Promise((resolveSleep) => setTimeout(resolveSleep, 25));
      }
    }
    throw new Error(`sidecar query failed on ${sidecarPath} (file present: ${existsSync(sidecarPath)}): ${lastError?.message}`);
  };
  await historyPeer.handlers.session_shutdown({}, historyPeer.ctx);
  assert.ok(existsSync(sidecarPath), "the queued history job lands before the session ends");
  assert.equal((await sidecarRow("SELECT COUNT(*) AS count FROM entries")).count, 6000, "the whole transcript is indexed");
  assert.equal((await sidecarRow("SELECT COUNT(*) AS count FROM tool_calls WHERE result_entry_id IS NOT NULL")).count, 3000, "tool calls are paired with results across batches");

  // And shutdown genuinely waits for the job it queued: with the sidecar gone,
  // the only way the rows are there when shutdown returns is that the index ran
  // before shutdown finished.
  await rm(sidecarPath, { force: true });
  await historyPeer.handlers.session_shutdown({}, historyPeer.ctx);
  assert.equal((await sidecarRow("SELECT COUNT(*) AS count FROM entries")).count, 6000, "shutdown waits for the history job it queued");

  // An environment that will not run the worker thread still gets history: the
  // same queue falls back to indexing inline.
  process.env.PI_SESSION_HISTORY_WORKER = "0";
  await appendFile(transcriptPath, `${JSON.stringify({ type: "message", id: "hl-tail", parentId: "hl-3999", timestamp: new Date().toISOString(), message: { role: "user", content: "tail without a worker" } })}\n`);
  await historyPeer.handlers.message_end({ message: { role: "user", content: [] } }, historyPeer.ctx);
  await historyPeer.handlers.session_shutdown({}, historyPeer.ctx);
  assert.equal((await sidecarRow("SELECT COUNT(*) AS count FROM entries")).count, 6001, "history is still indexed when the worker is unavailable");
  assert.equal((await sidecarRow("SELECT text FROM entries WHERE entry_id = 'hl-tail'")).text, "tail without a worker");
  delete process.env.PI_SESSION_HISTORY_WORKER;

  // The merge helper used by that path keeps the record that progressed further,
  // so a stale copy cannot undo a delivered or read marker.
  const merged = extension.mergeById(
    [
      { id: "old", text: "stale copy", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "gone", createdAt: "2026-01-01T00:00:00.000Z" },
    ],
    [
      { id: "old", text: "delivered copy", createdAt: "2026-01-01T00:00:00.000Z", deliveredAt: "2026-01-02T00:00:00.000Z" },
      { id: "new", createdAt: "2026-01-03T00:00:00.000Z" },
    ],
    3,
  );
  assert.deepEqual(merged.map((item) => item.id), ["old", "gone", "new"], "ids from both sides are kept");
  assert.equal(merged.find((item) => item.id === "old").text, "delivered copy", "a delivered record wins over a stale one");
  assert.deepEqual(extension.mergeById([{ id: "a", createdAt: "2026-01-01T00:00:00.000Z" }], [{ id: "b", createdAt: "2026-01-02T00:00:00.000Z" }], 1).map((item) => item.id), ["b"], "the oldest records are trimmed to the limit");

  // Summary cards, widgets, and shutdown breadcrumbs are durable/local UI behavior.
  await call(bravo, { action: "update", text: "bravo delivered the cross-project test" });
  await call(bravo, { action: "ask", agent: "alpha", text: "leave this unread for the compact indicator" });
  await alpha.shortcuts["shift+up"].handler(alpha.ctx);
  assert.equal(alpha.widgetCalls.at(-1).lines.length, 1, "regular mode keeps the live widget compact while expanded details are open");
  assert.ok(alpha.overlayComponent, "regular mode uses a transient summary overlay for expansion");
  assert.equal(alpha.customCalls.at(-1).resolvedOptions.col, 0, "overlay is anchored to the left edge");
  const expandedSummaryLines = alpha.overlayComponent.render(1000);
  assert.ok(expandedSummaryLines.length > 1, "expanded overlay includes summary details");
  assert.ok(expandedSummaryLines.some((line) => line.includes("─") && line.includes("[borderAccent]")), "expanded overlay has a theme-aware separator");
  assert.ok(!expandedSummaryLines.some((line) => /unread/.test(line)), "expanded overlay omits the unread count");
  const baseRender = alpha.ctx.ui.render();
  assert.match(baseRender.findLast((line) => line.includes("Team:")) || "", /unread/, "compact widget retains the unread indicator");
  const compactLine = baseRender.findLastIndex((line) => line.includes("Team:"));
  const overlayHeight = alpha.overlayComponent.render(1000).length;
  const expectedOverlayRow = Math.max(0, compactLine - overlayHeight + 1 - Math.max(0, baseRender.length - alpha.ctx.ui.terminal.rows));
  assert.equal(alpha.customCalls.at(-1).resolvedOptions.row, expectedOverlayRow, "overlay grows upward from the compact widget row");
  const compositedRender = alpha.ctx.ui.compositeOverlays(baseRender, 1000, alpha.ctx.ui.terminal.rows);
  assert.ok(compositedRender.length >= baseRender.length, "expanded details remain renderable");
  assert.ok(compositedRender.length < alpha.ctx.ui.terminal.rows, "regular expansion does not pad short history to terminal height");
  assert.ok(alpha.overlayComponent.render(1000).some((line) => line.includes("cross-project test")));
  assert.equal(alpha.renderNowCalls, 0, "expanding does not force a regular-mode redraw");

  // Autocomplete grows the editor below the widget. The expanded summary must
  // follow that viewport shift without covering the autocomplete rows, and
  // shrinking back must still allow Pi's regular-mode cleanup while our
  // non-capturing overlay is mounted.
  const originalTerminalRows = alpha.ctx.ui.terminal.rows;
  alpha.ctx.ui.terminal.rows = 15;
  alpha.autocompleteLines = 0;
  const noAutocompleteBase = alpha.ctx.ui.render();
  const noAutocompleteSummaryRow = alpha.customCalls.at(-1).resolvedOptions.row;
  const noAutocompleteWidgetLine = noAutocompleteBase.findLastIndex((line) => line.includes("Team:"));
  const noAutocompleteViewportTop = Math.max(0, noAutocompleteBase.length - alpha.ctx.ui.terminal.rows);
  const noAutocompleteWidgetRow = noAutocompleteWidgetLine - noAutocompleteViewportTop;
  const noAutocompleteHeight = alpha.overlayComponent.render(1000).length;
  assert.ok(noAutocompleteSummaryRow + Math.min(noAutocompleteHeight, alpha.customCalls.at(-1).resolvedOptions.maxHeight) <= noAutocompleteWidgetRow + 1,
    "summary stays above the compact widget");
  alpha.ctx.ui.previousLines = alpha.ctx.ui.compositeOverlays(noAutocompleteBase, 1000, alpha.ctx.ui.terminal.rows);
  alpha.ctx.ui.maxLinesRendered = alpha.ctx.ui.previousLines.length;

  alpha.autocompleteLines = 6;
  const autocompleteBase = alpha.ctx.ui.render();
  const autocompleteSummaryRow = alpha.customCalls.at(-1).resolvedOptions.row;
  const autocompleteMaxHeight = alpha.customCalls.at(-1).resolvedOptions.maxHeight;
  const autocompleteWidgetLine = autocompleteBase.findLastIndex((line) => line.includes("Team:"));
  const autocompleteViewportTop = Math.max(0, autocompleteBase.length - alpha.ctx.ui.terminal.rows);
  const autocompleteWidgetRow = autocompleteWidgetLine - autocompleteViewportTop;
  assert.equal(autocompleteSummaryRow, Math.max(0, noAutocompleteSummaryRow - 6), "summary follows autocomplete viewport movement");
  assert.ok(autocompleteSummaryRow + Math.min(alpha.overlayComponent.render(1000).length, autocompleteMaxHeight) <= autocompleteWidgetRow + 1,
    "summary does not cover autocomplete rows");
  alpha.ctx.ui.previousLines = alpha.ctx.ui.compositeOverlays(autocompleteBase, 1000, alpha.ctx.ui.terminal.rows);
  alpha.ctx.ui.maxLinesRendered = alpha.ctx.ui.previousLines.length;

  alpha.autocompleteLines = 0;
  const shrunkBase = alpha.ctx.ui.render();
  const shrunkOverlay = alpha.ctx.ui.compositeOverlays(shrunkBase, 1000, alpha.ctx.ui.terminal.rows);
  assert.equal(shrunkOverlay.length, shrunkBase.length, "autocomplete shrink does not retain terminal padding");
  assert.equal(alpha.ctx.ui.overlayStack.length, 0, "owned overlay is detached during shrink cleanup");
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  assert.equal(alpha.ctx.ui.overlayStack.length, 1, "owned overlay is restored after shrink cleanup");
  alpha.ctx.ui.terminal.rows = originalTerminalRows;
  alpha.autocompleteLines = 0;

  const summaryOverlayComponent = alpha.overlayComponent;
  await alpha.commands.team.handler("inbox", alpha.ctx);
  assert.ok(alpha.overlayComponent.render(1000).some((line) => line.includes("leave this unread")), "inbox feedback overlays an expanded summary");
  alpha.overlayDone?.();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  assert.equal(alpha.overlayComponent, summaryOverlayComponent, "closing inbox feedback leaves the summary overlay mounted");
  await alpha.shortcuts["shift+up"].handler(alpha.ctx);
  assert.equal(alpha.widgetCalls.at(-1).lines.length, 1, "keyboard toggle compacts the live widget");
  assert.equal(alpha.overlayDone, undefined, "collapsing closes the summary overlay");
  assert.equal(alpha.renderNowCalls, 0, "collapsing does not clear or replay the regular-mode transcript");
  const collapsedRender = alpha.ctx.ui.compositeOverlays(alpha.ctx.ui.render(), 1000, alpha.ctx.ui.terminal.rows);
  assert.equal(collapsedRender.length, alpha.ctx.ui.render().length, "the normal compositor is restored after collapse");
  await alpha.commands.team.handler("expand", alpha.ctx);
  await alpha.commands.team.handler("compact", alpha.ctx);
  assert.equal(alpha.renderNowCalls, 0, "the compact command also avoids regular-mode reflow");
  await alpha.commands.team.handler("inbox", alpha.ctx);
  assert.ok(alpha.overlayComponent, "regular inbox output uses a transient overlay");
  assert.ok(alpha.overlayComponent.render(1000).some((line) => line.includes("Inbox is clear")));
  const inboxBaseRender = alpha.ctx.ui.render();
  const inboxCompositedRender = alpha.ctx.ui.compositeOverlays(inboxBaseRender, 1000, alpha.ctx.ui.terminal.rows);
  assert.equal(inboxCompositedRender.length, inboxBaseRender.length, "inbox output does not inflate regular scrollback");
  alpha.overlayDone?.();
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 0));
  await alpha.commands.team.handler("", alpha.ctx);
  assert.equal(alpha.appendCalls.at(-1)?.type, "pi-team-room-summary");
  assert.ok(alpha.appendCalls.at(-1)?.data.lines.some((line) => line.includes("cross-project test")), "summary card includes peer update");
  assert.ok(alpha.renderers["pi-team-room-summary"], "summary entry renderer is registered");

  await new Promise((resolvePromise) => setTimeout(resolvePromise, 5));
  await alpha.handlers.session_shutdown({}, alpha.ctx);
  assert.equal(alpha.widgetCalls.at(-1)?.lines, undefined, "shutdown clears the widget");
  const finalState = JSON.parse(readFileSync(statePath, "utf8"));
  const alphaState = finalState.sessions.find((session) => session.id === alpha.ctx.sessionManager.getSessionId());
  assert.match(alphaState.checkpoint.text, /^\[auto\]/, "shutdown leaves an automatic checkpoint");
  assert.equal(finalState.version, 1);
  assert.ok(finalState.messages.every((message) => message.id && message.kind && message.createdAt));

  await bravo.handlers.session_shutdown({}, bravo.ctx);
  await charlie.handlers.session_shutdown({}, charlie.ctx);
  await delta.handlers.session_shutdown({}, delta.ctx);
  await flaky.handlers.session_shutdown({}, flaky.ctx);
  await foxtrot.handlers.session_shutdown({}, foxtrot.ctx);
  await manual.handlers.session_shutdown({}, manual.ctx);
  await echo.handlers.session_shutdown({}, echo.ctx);
  await golf.handlers.session_shutdown({}, golf.ctx);
  await hotel.handlers.session_shutdown({}, hotel.ctx);
  await india.handlers.session_shutdown({}, india.ctx);
  await juliet.handlers.session_shutdown({}, juliet.ctx);

  // Cost discipline, not only correctness. Every read path used to rewrite the
  // shared file - a pulse burst, a turn start, a presence tick - and each
  // rewrite is a read, parse, prune and rename of a file that every Pi process
  // on the node is also touching, paid inside the session.
  //
  // Two things make this measurement mean something: every other peer has already
  // shut down, so no one else's presence or inbox clock can land inside the
  // burst; and the burst starts immediately after a genuine write, so this
  // session's own presence clock is inside the window where a timestamp-only
  // rewrite is suppressed. Idle sessions are *expected* to rewrite their record
  // on the presence clock - that is what keeps them advertised - so a measurement
  // overlapping a tick would be measuring liveness, not churn.
  for (const peer of [...allPeers]) await peer.handlers.session_shutdown({}, peer.ctx);
  const churn = makePeer("17171717-1111-2222-3333-444444444444", "churn", true, "/tmp/project-churn");
  await churn.handlers.session_start({}, churn.ctx);
  await call(churn, { action: "pulse" });
  const settledInode = statSync(statePath).ino;
  const settledText = readFileSync(statePath, "utf8");
  const burstStartedAt = Date.now();
  for (let index = 0; index < 12; index++) await call(churn, { action: "pulse" });
  const burstMs = Date.now() - burstStartedAt;
  // The liveness clock is allowed to land inside the window: an idle session
  // rewriting its own lastSeenAt is the heartbeat that keeps it advertised, and how
  // long 12 pulses take depends on the machine. What must not happen is a pulse
  // writing anything else, so a rewrite is only excused when it carries nothing but
  // timestamps. Asserting the inode alone made this measurement load-sensitive: on a
  // busy node it failed with the burst merely running long, which reads as a real
  // regression when it is not one.
  if (statSync(statePath).ino !== settledInode) {
    const withoutLiveness = (text) => {
      const parsed = JSON.parse(text);
      for (const session of parsed.sessions || []) {
        // Everything this session's own clocks write: the presence tick's timestamps
        // and the idle watcher's status. A pulse writes none of these, and must not
        // write focus, updates, journal or messages either.
        delete session.lastSeenAt;
        delete session.updatedAt;
        delete session.status;
      }
      return JSON.stringify(parsed);
    };
    assert.equal(
      withoutLiveness(readFileSync(statePath, "utf8")),
      withoutLiveness(settledText),
      `a pulse burst writes nothing but this session's liveness clock (burst took ${burstMs}ms)`,
    );
  }
  await call(churn, { action: "focus", text: "measuring write churn" });
  assert.notEqual(statSync(statePath).ino, settledInode, "something a teammate could act on is written at once");
  const churnRecord = JSON.parse(readFileSync(statePath, "utf8")).sessions.find((session) => session.id === churn.ctx.sessionManager.getSessionId());
  assert.equal(churnRecord.focus, "measuring write churn", "the coalesced writer still lands a focus change");

  // The gate suppresses redundant rewrites, not liveness: a live idle session
  // still has to advertise itself, or peers keep showing a session that is there
  // but silent. The harness presence clock is 1500ms, so one tick must land.
  const advertisedBefore = JSON.parse(readFileSync(statePath, "utf8")).sessions
    .find((session) => session.id === churn.ctx.sessionManager.getSessionId()).lastSeenAt;
  let advertisedAfter = advertisedBefore;
  for (let attempt = 0; attempt < 40 && advertisedAfter === advertisedBefore; attempt++) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    advertisedAfter = JSON.parse(readFileSync(statePath, "utf8")).sessions
      .find((session) => session.id === churn.ctx.sessionManager.getSessionId()).lastSeenAt;
  }
  assert.notEqual(advertisedAfter, advertisedBefore, "an idle session still advertises itself on the presence clock");

  // A turn start used to be three operations on the file: register the session,
  // read the whole room to render the pulse, then write again to stamp the
  // pulse. One write has to carry all of it now.
  const promptStart = await churn.handlers.before_agent_start(
    { systemPrompt: "BASE", messageType: "user", prompt: "fix /tmp/project-churn/src/auth.ts" },
    churn.ctx,
  );
  assert.match(promptStart.systemPrompt, /^BASE/, "the static room protocol stays on the system prompt");
  assert.ok(!promptStart.systemPrompt.includes("Team pulse"), "the volatile pulse is not rebuilt in the system prompt");
  assert.match(promptStart.message.content, /Team pulse/, "the volatile pulse is appended as turn context");
  const promptedRecord = JSON.parse(readFileSync(statePath, "utf8")).sessions.find((session) => session.id === churn.ctx.sessionManager.getSessionId());
  assert.equal(promptedRecord.status, "working", "the turn start still registers the session as working");
  assert.ok(promptedRecord.lastPulseAt, "the pulse stamp lands in the same write as the record");
  assert.deepEqual(promptedRecord.recentPaths, ["/tmp/project-churn/src/auth.ts"], "the record carries the paths the prompt mentioned");

  // Cheap reads are only allowed while they stay correct: a peer's write must
  // still reach this session's next render, or the room quietly stops sharing.
  // Written straight into the file, which is exactly what a peer's write looks
  // like from here.
  const roomWrittenByPeer = JSON.parse(readFileSync(statePath, "utf8"));
  roomWrittenByPeer.updates = [...roomWrittenByPeer.updates, {
    id: "00000000-0000-4000-8000-000000000009",
    sessionId: "another-node-session",
    sessionName: "another node",
    project: "/tmp/project-elsewhere",
    text: "an update written after the read cache was warm",
    createdAt: new Date().toISOString(),
  }];
  await writeFile(statePath, JSON.stringify(roomWrittenByPeer, null, 2));
  assert.match(await call(churn, { action: "pulse" }), /read cache was warm/, "a cached read is invalidated when a peer writes the room");
  await churn.handlers.session_shutdown({}, churn.ctx);

  // Roster stability, written into the file so the timestamps are exactly what the
  // assertion needs. Every live session rewrites lastSeenAt on its presence tick and
  // the roster used to be the five most recently updated sessions, so with the fleet's
  // ~38 heartbeating sessions a second or two apart two pulls could name five peers
  // each and share none of them: that report of "completely disjoint rosters" was a
  // sliding window over a rotating sort, not a split-brain hub. The names below are in
  // reverse alphabetical recency on purpose - the peer that sorts first has said least
  // recently, which is the pair an updatedAt ordering gets wrong first.
  const rosterPeer = makePeer("ffffffff-1111-2222-3333-444444444444", "roster-reader", true, "/tmp/project-roster");
  await rosterPeer.handlers.session_start({}, rosterPeer.ctx);
  const rosterNames = ["roster-zulu", "roster-yankee", "roster-mike", "roster-bravo", "roster-alpha"];
  const syntheticSessions = (names, recencyOffset, idBase = 0) => names.map((name, index) => ({
    id: `00000000-0000-4000-8000-0000000001${String(idBase + index).padStart(2, "0")}`,
    name,
    project: "/tmp/project-roster",
    status: "idle",
    connected: true,
    focus: `focus of ${name}`,
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    updatedAt: new Date(Date.now() - recencyOffset - index * 1_000).toISOString(),
    lastSeenAt: new Date(Date.now() - recencyOffset - index * 1_000).toISOString(),
  }));
  const writeRoster = async (sessions) => {
    const current = JSON.parse(readFileSync(statePath, "utf8"));
    const syntheticIds = new Set(sessions.map((session) => session.id));
    current.sessions = [...current.sessions.filter((session) => !syntheticIds.has(session.id)), ...sessions];
    await writeFile(statePath, JSON.stringify(current, null, 2));
  };
  const rosterLines = (text) => text.split("\n")
    .map((line) => /^- (roster-\S+) \[/.exec(line)?.[1])
    .filter(Boolean);

  await writeRoster(syntheticSessions(rosterNames, 1_000));
  const firstRoster = await call(rosterPeer, { action: "pulse" });
  assert.deepEqual(
    rosterLines(firstRoster),
    [...rosterNames].sort(),
    "a pulled roster is alphabetical, so the least recently active peer is not the one that drops off",
  );

  // The same room, with recency reversed: whoever acted last, the next read has to
  // name the same peers in the same order.
  await writeRoster(syntheticSessions([...rosterNames].reverse(), 1_000));
  const secondRoster = await call(rosterPeer, { action: "pulse" });
  assert.deepEqual(rosterLines(secondRoster), rosterLines(firstRoster), "two consecutive reads agree while the room churns");

  // A push stays short but says what it left out; a pull answers completely.
  const crowded = syntheticSessions(
    Array.from({ length: 15 }, (_unused, index) => `roster-crowd-${String(index).padStart(2, "0")}`),
    1_000,
    50,
  );
  await writeRoster([...syntheticSessions(rosterNames, 1_000), ...crowded]);
  const pushed = await rosterPeer.handlers.before_agent_start({ systemPrompt: "BASE" }, rosterPeer.ctx);
  assert.equal(rosterLines(pushed.message.content).length, 12, "the pushed pulse names at most MAX_PUSHED_PEERS peers");
  // Counted from the room rather than hardcoded: other sessions are live in this
  // harness too, and the announcement has to name the real remainder.
  const roomForCount = JSON.parse(readFileSync(statePath, "utf8"));
  const activePeers = roomForCount.sessions.filter((session) => session.connected !== false &&
    Date.parse(session.lastSeenAt) >= Date.now() - 30 * 60 * 1000).length - 1;
  assert.ok(activePeers > 12, `the test needs more active peers than the push cap (${activePeers})`);
  assert.match(
    pushed.message.content,
    new RegExp(`… and ${activePeers - 12} more active peers, not shown because this is a push`),
    "a push announces the peers it omitted",
  );
  const pulledCrowd = await call(rosterPeer, { action: "pulse" });
  assert.equal(rosterLines(pulledCrowd).length, 20, "a pull lists every active peer rather than a rotating five");
  assert.ok(!pulledCrowd.includes("more active peers, not shown"), "a complete pull does not claim to be short");

  const afterRoster = JSON.parse(readFileSync(statePath, "utf8"));
  const syntheticIds = new Set([...syntheticSessions(rosterNames, 1_000), ...crowded].map((session) => session.id));  await writeFile(statePath, JSON.stringify({ ...afterRoster, sessions: afterRoster.sessions.filter((session) => !syntheticIds.has(session.id)) }, null, 2));
  await rosterPeer.handlers.session_shutdown({}, rosterPeer.ctx);

  // --- Ownership and the reply-chain brake -------------------------------
  //
  // Two agents can turn one finding into an all-night correspondence, because
  // every individual link is defensible and every link wakes the other side.
  // These checks cover the two things that stop it: a declared owner whose call
  // is the tiebreaker, and a depth cap that throttles the wake without ever
  // dropping the message.
  const lane = makePeer("dddddddd-1111-2222-3333-444444444444", "life-agent-finance", true, "/tmp/life");
  const peerLane = makePeer("eeeeeeee-1111-2222-3333-444444444444", "the-boss", true, "/tmp/life");
  await lane.handlers.session_start({}, lane.ctx);
  await peerLane.handlers.session_start({}, peerLane.ctx);
  await call(lane, { action: "focus", text: "the finance lane" });
  await call(peerLane, { action: "focus", text: "coordinating" });

  // Ownership is derived from the part of the name that is not the project, so
  // two sessions sharing one checkout still have distinguishable lanes.
  assert.match(
    await call(lane, { action: "focus" }),
    /owns: finance/,
    "a lane is derived from the session name rather than the shared project",
  );
  assert.match(await call(peerLane, { action: "pulse" }), /owns: finance/, "the pulse shows whose call a lane is");

  // A declared lane wins over the derived one.
  assert.match(
    await call(lane, { action: "focus", owns: "finance, insurance" }),
    /tiebreaker/,
    "declaring ownership reports that the lane is now this session's call",
  );
  const declaredLane = JSON.parse(readFileSync(statePath, "utf8")).sessions
    .find((session) => session.id === lane.ctx.sessionManager.getSessionId());
  assert.deepEqual(declaredLane.owns, ["finance", "insurance"], "declared ownership is stored on the session record");

  // Walk a thread past both caps. Each round answers the previous reply, so the
  // depth stamp has to accumulate across alternating senders.
  assert.match(
    await call(peerLane, { action: "ask", agent: "life-agent-finance", text: "what does the ledger say?" }),
    /owns: finance/,
    "the send confirmation names the recipient's lane",
  );
  let pendingId = await waitFor("the opening question to reach the lane", () => {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    return state.messages.find((message) => message.toSessionId === lane.ctx.sessionManager.getSessionId()
      && message.kind === "question")?.id;
  });
  const rounds = [];
  const wakesPerRound = [];
  for (let round = 0; round < 6; round += 1) {
    const responder = round % 2 === 0 ? lane : peerLane;
    const recipient = round % 2 === 0 ? peerLane : lane;
    // A thread is a sequence of turns, and coalescing gives a session one wake per
    // turn: whoever is about to send or receive settles first, so the next message
    // lands as that round's wake instead of being held until some later turn.
    for (const peer of new Set([responder, recipient])) await peer.handlers.agent_settled({}, peer.ctx);
    rounds.push(await call(responder, { action: "reply", messageId: pendingId, text: `round ${round}`, delivery: "steer" }));
    const recipientId = recipient.ctx.sessionManager.getSessionId();
    pendingId = await waitFor(`reply ${round} to land`, () => {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      return state.messages.find((message) => message.toSessionId === recipientId && message.text === `round ${round}`)?.id;
    });
    // Give the inbox poll the same chance to wake the recipient on every round,
    // so a missing wake later is the cap and not a race.
    await waitFor(`round ${round} to be marked delivered`, () => {
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      return state.messages.find((message) => message.text === `round ${round}`)?.deliveredAt;
    });
    wakesPerRound.push(recipient.sendCalls.filter((entry) => entry.message?.content?.includes(`round ${round}`)).length);
  }

  const stamped = JSON.parse(readFileSync(statePath, "utf8")).messages
    .filter((message) => /^round \d$/.test(String(message.text)))
    .sort((a, b) => a.text.localeCompare(b.text))
    .map((message) => message.threadDepth);
  assert.deepEqual(stamped, [1, 2, 3, 4, 5, 6], "each reply is stamped one deeper than the message it answers");

  // Depth 3 is the soft cap: an explicit steer is downgraded, because a thread
  // this deep has stopped converging and may no longer interrupt a peer.
  assert.match(rounds[2], /downgraded from steer/, "past the soft depth an explicit steer is downgraded to a follow-up");
  // Depth 5 is the hard cap: the message is still stored and still visible, but
  // it no longer buys a turn of the recipient's attention.
  assert.match(rounds[4], /no wake/, "past the hard depth a reply stops waking the recipient");
  assert.match(rounds[4], /inbox/, "the sender is told the message is filed rather than delivered");
  assert.ok(
    JSON.parse(readFileSync(statePath, "utf8")).messages.some((message) => message.text === "round 5"),
    "a capped reply is still stored in the room rather than dropped",
  );
  assert.match(await call(lane, { action: "inbox" }), /round [45]/, "a capped reply is still readable in the inbox");
  // The point of the whole exercise: the deep rounds are delivered without ever
  // costing the recipient a turn.
  assert.deepEqual(
    wakesPerRound,
    [1, 1, 1, 1, 0, 0],
    "rounds below the hard depth wake the recipient once each, and rounds at or past it never wake it",
  );

  await lane.handlers.session_shutdown({}, lane.ctx);
  await peerLane.handlers.session_shutdown({}, peerLane.ctx);

  // --- Id labels carry millisecond resolution, and an ambiguous handle is refused ---
  // Pi session ids are UUIDv7: the first 8 hex are only the top 32 bits of the
  // creation time in ms, so a provisioning burst collapses onto one printed
  // label. Five real peers here shared `01a1b9ad`, and a reader concluded from
  // it that the room could not tell sessions apart and routed work to the wrong
  // one. Names and full ids were always distinct; only the label lay.
  const burstIds = {
    msA: "01a1b9ad-5aff-713b-9a74-a2052fb1582e",
    msB: "01a1b9ad-68fd-74cd-9400-98ed421a6bda",
    sameMsAsA: "01a1b9ad-5aff-7abc-9fc3-5d6b5c037fc8",
  };
  const watcher = makePeer("cccccccc-1111-2222-3333-444444444444", "watcher", true, "/tmp/project-watcher");
  const labelPeers = [
    makePeer(burstIds.msA, "burst-a", true, "/tmp/project-burst-a"),
    makePeer(burstIds.msB, "burst-b", true, "/tmp/project-burst-b"),
    makePeer(burstIds.sameMsAsA, "burst-c", true, "/tmp/project-burst-c"),
    watcher,
  ];
  // Silence the earlier fixtures: a heartbeat would re-assert their presence and
  // could push a burst peer out of the five lines the pulse shows.
  for (const peer of allPeers.filter((item) => !labelPeers.includes(item))) {
    await peer.handlers.session_shutdown({}, peer.ctx);
  }
  for (const peer of labelPeers) await peer.handlers.session_start({}, peer.ctx);
  // The pulse lists at most five peers, so narrow the room to just these four
  // rather than depending on which of the earlier fixtures are still active.
  {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const keep = new Set(labelPeers.map((peer) => peer.ctx.sessionManager.getSessionId()));
    state.sessions = state.sessions.filter((session) => keep.has(session.id));
    state.messages = [];
    await writeFile(statePath, JSON.stringify(state));
  }

  const burstPulse = await call(watcher, { action: "pulse" });
  const labelLines = burstPulse.split("\n").filter((line) => /burst-[abc] \[/.test(line));
  assert.equal(labelLines.length, 3, "every colliding burst peer is listed in the pulse");
  const labels = labelLines.map((line) => line.match(/\[([^\]]+)\]/)[1]);
  assert.equal(new Set(labels).size, labels.length, "no two peers in one pulse share a printed label");
  assert.match(burstPulse, /burst-b \[01a1b9ad-68fd\]/, "a unique peer keeps the 12-hex millisecond label");
  assert.ok(burstPulse.includes(`burst-a [${burstIds.msA}]`), "both members of a same-millisecond pair widen to their full ids");
  assert.ok(burstPulse.includes(`burst-c [${burstIds.sameMsAsA}]`), "a same-millisecond peer is widened to its full id");

  // Labels are also handles: `agent` accepts an id prefix, so a truncated one
  // must fail loudly instead of resolving to whichever peer sorted first.
  assert.match(
    await call(watcher, { action: "ask", agent: "01a1b9ad", text: "which of you is it?" }),
    /matches 3 active peers/,
    "an id prefix that fits several peers is refused rather than delivered to the first match",
  );
  assert.match(await call(watcher, { action: "ask", agent: "burst-b", text: "you specifically" }), /Question sent to burst-b/);
  assert.match(
    await call(watcher, { action: "ask", agent: burstIds.msA, text: "full id" }),
    /Question sent to burst-a/,
    "a full session id still routes",
  );

  // The same trap for message handles: two inbox messages from one burst share
  // their first 8 hex, and a reply used to attach to whichever came first.
  {
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.messages = [
      {
        id: "01a1b9ad-5aff-4000-8000-0000000000a1", kind: "question", fromSessionId: burstIds.msA,
        fromName: "burst-a", toSessionId: watcher.ctx.sessionManager.getSessionId(), text: "first of the pair",
        createdAt: new Date().toISOString(), threadDepth: 0, fromOwns: ["burst-a"],
      },
      {
        id: "01a1b9ad-5aff-4000-8000-0000000000b2", kind: "question", fromSessionId: burstIds.sameMsAsA,
        fromName: "burst-c", toSessionId: watcher.ctx.sessionManager.getSessionId(), text: "second of the pair",
        createdAt: new Date().toISOString(), threadDepth: 0, fromOwns: ["burst-c"],
      },
    ];
    await writeFile(statePath, JSON.stringify(state));
  }
  const burstInbox = await call(watcher, { action: "inbox" });
  const inboxLabels = burstInbox.split("\n").flatMap((line) => [...line.matchAll(/\[question ([^,\]]+)[,\]]/g)].map((match) => match[1]));
  assert.equal(inboxLabels.length, 2, "both colliding messages are listed");
  assert.equal(new Set(inboxLabels).size, 2, "inbox labels distinguish two messages created in the same millisecond");
  assert.match(
    await call(watcher, { action: "reply", messageId: "01a1b9ad", text: "to which one?" }),
    /matches 2 messages in your inbox/,
    "a message-id prefix that fits two inbox messages is refused, not answered at random",
  );
  assert.match(
    await call(watcher, { action: "reply", messageId: "01a1b9ad-5aff-4000-8000-0000000000b2", text: "you then" }),
    /Reply sent to burst-c/,
    "the full id still replies to the intended message",
  );

  for (const peer of labelPeers) await peer.handlers.session_shutdown({}, peer.ctx);

  // A fallback name is a routing key, not just a label, so it must not collapse
  // either: peers with no session name used to be called `pi-01a1b9ad` together.
  const unnamedIds = ["01a1beef-0001-7000-8000-00000000aa11", "01a1beef-0002-7000-8000-00000000bb22"];
  const unnamedPeers = unnamedIds.map((id, index) => makePeer(id, null, true, `/tmp/project-unnamed-${index}`));
  for (const peer of unnamedPeers) await peer.handlers.session_start({}, peer.ctx);
  const fallbackNames = JSON.parse(readFileSync(statePath, "utf8")).sessions
    .filter((session) => unnamedIds.includes(session.id))
    .map((session) => session.name)
    .sort();
  assert.equal(new Set(fallbackNames).size, 2, "two peers sharing an 8-hex prefix get different fallback names");
  assert.deepEqual(fallbackNames, ["pi-0000aa11", "pi-0000bb22"], "the fallback name comes from the random tail, not the timestamp prefix");
  for (const peer of unnamedPeers) await peer.handlers.session_shutdown({}, peer.ctx);

  // --- The ambient room is a pull, and only directed traffic starts a turn ------
  // Ed reversed the intent: "once upon a time i wanted pi-team-room to like be able
  // to 'accidentally' loop in other teammates by essentially broadcasting what they
  // were up to; i no longer thing that's useful and i prefer that teammates just get
  // asked to get involved, when needed, but that's it." pi-bot's measurement of one
  // pod: 309 injected pulse blocks against 191 human messages, 164 wakes, 68% of them
  // on an already idle session. So the pulse is pulled on request, wakes are gated on
  // message kind, and the messages that do not wake are attached rather than dropped.
  const asker = makePeer("eeeeee01-1111-2222-3333-444444444444", "asker", true, "/tmp/project-asker");
  const sleeper = makePeer("eeeeee02-1111-2222-3333-444444444444", "sleeper", true, "/tmp/project-sleeper");
  await asker.handlers.session_start({}, asker.ctx);
  await sleeper.handlers.session_start({}, sleeper.ctx);
  const sleeperId = sleeper.ctx.sessionManager.getSessionId();
  const wakeCalls = () => sleeper.sendCalls.filter((entry) => entry.message?.customType === "pi-team-room-wake");
  const storedForSleeper = () => JSON.parse(readFileSync(statePath, "utf8")).messages
    .filter((message) => message.toSessionId === sleeperId);

  process.env.PI_TEAM_ROOM_PULSE = "0";
  process.env.PI_TEAM_ROOM_WAKE = "ask";
  try {
    // Acceptance check 1: with PI_TEAM_ROOM_PULSE=0 a turn start produces no pulse
    // entry at all - asserted on what the session is handed for its transcript, not
    // on a return value that describes one.
    const quietTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(quietTurn.message, undefined, "a turn start injects no room entry when the push is off");
    assert.notEqual(quietTurn.message?.customType, "pi-team-room-pulse", "no pi-team-room-pulse entry is created");
    assert.match(quietTurn.systemPrompt, /The ambient pulse is off/, "the prompt says the room is a pull");

    // A directed ask still wakes an idle peer, exactly as before.
    const ask = await call(asker, { action: "ask", agent: "sleeper", text: "does the room still push itself?" });
    assert.match(ask, /Question sent to sleeper/);
    await waitFor("the ask to wake the idle sleeper", () => wakeCalls().some((entry) => entry.message.content.includes("does the room still push")));
    // That wake is a turn. Model it ending, or coalescing rightly refuses to stack a
    // second wake on top of the one already in flight.
    await sleeper.handlers.agent_settled({}, sleeper.ctx);

    // A typo in the knob must not turn wakes off: `aask` reads as the directed default.
    process.env.PI_TEAM_ROOM_WAKE = "aask";
    const typoAsk = await call(asker, { action: "ask", agent: "sleeper", text: "typo mode still coordinates" });
    const typoId = typoAsk.match(/message id: ([0-9a-f-]+)/)[1];
    await waitFor("the typoed mode to still wake the idle sleeper", () => wakeCalls().some((entry) => entry.message.content.includes("typo mode still coordinates")));

    // A reply into a live exchange wakes too.
    await call(sleeper, { action: "reply", messageId: typoId, text: "yes, and it is quieter now" });
    await waitFor("the reply to wake the asker", () => asker.sendCalls.some((entry) => entry.message?.content?.includes("quieter now")));
    await asker.handlers.agent_settled({}, asker.ctx);

    // Acceptance check 2, other direction: nothing that is not a directed message may
    // start a turn. An update, a checkpoint and a remembered decision are all stored,
    // all pullable, and none of them wake an idle session.
    const wakesBefore = wakeCalls().length;
    process.env.PI_TEAM_ROOM_BROADCAST = "1";
    assert.match(await call(asker, { action: "update", text: "pulse is pull-only in dev now" }), /Shared/);
    assert.match(await call(asker, { action: "checkpoint", text: "waiting on the pulse tests" }), /Checkpoint/);
    assert.match(await call(asker, { action: "remember", text: "the room is pulled, not pushed" }), /Saved to shared history/);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    assert.equal(wakeCalls().length, wakesBefore, "an update, a checkpoint and a decision never start a turn");
    const ambientTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(ambientTurn.message, undefined, "and none of them are pushed as context either");
    assert.match(await call(sleeper, { action: "pulse" }), /pulse is pull-only in dev now/, "while still being fully pullable");
    assert.match(await call(sleeper, { action: "history", query: "pulled, not pushed" }), /pulled, not pushed/, "including the shared journal");
    delete process.env.PI_TEAM_ROOM_BROADCAST;

    // Acceptance check 3: a message the room will not wake for is delayed, not lost.
    // Wake off, so the ask is stored and left alone; wake back on for the recipient's
    // next natural turn.
    process.env.PI_TEAM_ROOM_WAKE = "0";
    const parkedAsk = await call(asker, { action: "ask", agent: "sleeper", text: "parked while the wake is off" });
    const parkedId = parkedAsk.match(/message id: ([0-9a-f-]+)/)[1];
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    assert.equal(wakeCalls().length, wakesBefore, "a parked message does not wake the idle session");
    assert.ok(storedForSleeper().some((message) => message.id === parkedId && !message.surfacedAt), "but it is stored and unsurfaced");

    process.env.PI_TEAM_ROOM_WAKE = "ask";
    const attachedTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(attachedTurn.message?.customType, "pi-team-room-attach", "it arrives as an attachment at the next natural turn");
    assert.match(attachedTurn.message.content, /parked while the wake is off/, "in full, so nothing is lost");
    // The attachment carries the receive-side half of the acknowledgement rule and
    // deliberately not the send-side half: on a path that does not wake, silence is
    // already the desired outcome, and teaching the emoji as a reply option there would
    // invite the behaviour the always-on trim removed. Both halves are asserted, because
    // a half-measure that drifts back is how the leak returns.
    assert.match(
      attachedTurn.message.content,
      /entire content is 🐈 is a terminal acknowledgement: it is done, and it must never receive a response/,
      "an attached message teaches what an inbound ack means",
    );
    assert.ok(
      !attachedTurn.message.content.includes("nothing but an acknowledgement"),
      "and does not teach the emoji as a reply option on a non-waking path",
    );
    const parkedAfterAttach = storedForSleeper().find((message) => message.id === parkedId);
    assert.ok(parkedAfterAttach.surfacedAt && parkedAfterAttach.deliveredAt, "and it is stamped as surfaced so it cannot arrive twice");
    const afterAttachTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(afterAttachTurn.message, undefined, "the same message is not attached a second time");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    assert.equal(wakeCalls().length, wakesBefore, "attaching a message does not also wake for it");

    // The cap on how long one can sit is retention, stated and enforced: a message
    // older than the window is pruned with the rest of the day's traffic rather than
    // accumulating in a file every pod reads.
    const rawState = JSON.parse(readFileSync(statePath, "utf8"));
    rawState.messages.find((message) => message.id === parkedId).createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    await writeFile(statePath, JSON.stringify(rawState));
    await call(asker, { action: "focus", text: "forcing a prune to age the parked message out" });
    await waitFor("retention to expire the parked message", () => !storedForSleeper().some((message) => message.id === parkedId));

    // The guarantee is bounded, not open-ended: a burst parked in one window is one
    // entry, capped at the card budget, with the remainder named rather than repeated.
    // One of them is marked delivered-without-surfacing first, which is exactly what the
    // thread-depth branch of the delivery path writes, so "past the depth limit" is
    // covered by the same assertion instead of a separate deep-thread rehearsal.
    process.env.PI_TEAM_ROOM_WAKE = "0";
    const burstIds = [];
    for (let index = 0; index < 20; index += 1) {
      const burst = await call(asker, { action: "ask", agent: "sleeper", text: `parked burst ${index}` });
      burstIds.push(burst.match(/message id: ([0-9a-f-]+)/)[1]);
    }
    const cappedState = JSON.parse(readFileSync(statePath, "utf8"));
    cappedState.messages.find((message) => message.id === burstIds[0]).deliveredAt = new Date().toISOString();
    await writeFile(statePath, JSON.stringify(cappedState));
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 400));
    assert.equal(wakeCalls().length, wakesBefore, "a parked burst starts no turn");
    const pendingBefore = storedForSleeper().filter((message) => !message.readAt && !message.surfacedAt).length;
    assert.ok(pendingBefore >= 20, "the whole parked burst is pending, none of it marked seen");
    const burstTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(burstTurn.message?.customType, "pi-team-room-attach", "the burst arrives once, attached");
    assert.equal(burstTurn.message.details.turnOrigin, "peer", "an attachment carries a peer's message");
    assert.equal(burstTurn.message.details.noReplyOk, false, "a parked ask still expects an answer");
    assert.match(burstTurn.message.content, new RegExp(`^${pendingBefore} teammate messages arrived without starting a turn, and 8 are attached so nothing is lost\.`), "one entry for the whole backlog");
    assert.equal((burstTurn.message.content.match(/^\- \[/gm) || []).length, 8, "cards are capped at the attachment budget");
    assert.match(burstTurn.message.content, new RegExp(`… and ${pendingBefore - 8} more; use team_room action=inbox\.`), "the remainder is named, not repeated");
    assert.ok(burstTurn.message.content.includes("parked burst 0"), "a message the depth limit had already marked delivered is still shown");

    // PI_TEAM_ROOM_PULSE=1 restores the whole push, previews included, and a pushed
    // preview is the surface: the same text is not attached a second time.
    process.env.PI_TEAM_ROOM_PULSE = "1";
    process.env.PI_TEAM_ROOM_WAKE = "0";
    // Clear the burst backlog first. A preview is what is unread and has never been
    // shown, so without this pull the oldest remaining burst cards are what the
    // preview has to show, and the assertion below would be about the wrong message.
    await call(sleeper, { action: "inbox" });
    const previewAsk = await call(asker, { action: "ask", agent: "sleeper", text: "shown once, as a preview" });
    const previewId = previewAsk.match(/message id: ([0-9a-f-]+)/)[1];
    const pushedTurn = await sleeper.handlers.before_agent_start({ systemPrompt: "BASE" }, sleeper.ctx);
    assert.equal(pushedTurn.message?.customType, "pi-team-room-pulse", "the push is back");
    assert.match(pushedTurn.message.content, /New teammate messages:/, "with the previews");
    assert.equal(pushedTurn.message.content.match(/shown once, as a preview/g)?.length, 1, "and exactly one copy of each preview");
    assert.ok(!pushedTurn.message.content.includes("parked burst"), "a message this session has read is not previewed again");
    assert.match(await call(sleeper, { action: "pulse" }), /New teammate messages:/, "a pull renders the same room in full");
    await call(sleeper, { action: "inbox" });
    assert.ok(storedForSleeper().find((message) => message.id === previewId)?.readAt, "the inbox pull marked it read");
  } finally {
    process.env.PI_TEAM_ROOM_PULSE = "1";
    process.env.PI_TEAM_ROOM_WAKE = "1";
  }

  // One wake per turn, and a wake that can end in nothing. This is the fix for "a
  // wake has no nothing-to-say exit, and one wake becomes eight": pi-bot's worst 25
  // minutes on record were one question restarted eight times, each restart
  // re-running the greps from scratch and answering with a different number.
  const kilo = makePeer("eeeeee03-1111-2222-3333-444444444444", "kilo", false, "/tmp/project-kilo");
  const mike = makePeer("eeeeee04-1111-2222-3333-444444444444", "mike", true, "/tmp/project-mike");
  await kilo.handlers.session_start({}, kilo.ctx);
  await mike.handlers.session_start({}, mike.ctx);

  await call(mike, { action: "ask", agent: "kilo", text: "first steer mid-turn", delivery: "steer" });
  const firstInjection = await waitFor("first steer lands", () => kilo.sendCalls[0]);
  assert.ok(firstInjection, "an explicit steer can still interrupt a working session once");
  assert.equal(firstInjection.message.customType, "pi-team-room-wake");
  assert.equal(firstInjection.message.details.turnOrigin, "peer", "the wake says what started the turn");
  assert.equal(firstInjection.message.details.noReplyOk, false, "a question is not marked no-reply");
  assert.match(firstInjection.message.content, /Turn origin: peer, reply may be expected/, "and says it in text a model can read");

  await call(mike, { action: "ask", agent: "kilo", text: "second message mid-turn" });
  // Including one the sender insists should interrupt. The sender's wish cannot buy a
  // second injection into a turn that already has a wake - that is the restart the
  // churn was made of - so this merges too.
  await call(mike, { action: "ask", agent: "kilo", text: "third message asking to steer", delivery: "steer" });
  // Several inbox polls run while the turn is still going. Before coalescing, each
  // one injected and restarted the work in flight.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
  assert.equal(kilo.sendCalls.length, 1, "a message arriving in a turn that already has a wake merges instead of restarting the work");
  const held = JSON.parse(readFileSync(statePath, "utf8")).messages.filter((message) =>
    message.text === "second message mid-turn" || message.text === "third message asking to steer");
  assert.equal(held.length, 2, "both arrivals are stored");
  assert.ok(held.every((message) => !message.deliveredAt), "merging holds the messages, it does not drop them");

  kilo.setIdle(true);
  await kilo.handlers.agent_settled({}, kilo.ctx);
  const mergedWake = await waitFor("merged wake", () => kilo.sendCalls.find((entry) =>
    entry.message?.content?.includes("second message mid-turn") && entry.message.content.includes("third message asking to steer")));
  assert.ok(mergedWake, "both merged messages are delivered together when the turn ends");
  assert.match(mergedWake.message.content, /2 queued messages/, "the batch says how many arrived, once");
  assert.match(mergedWake.message.content, /merged into one wake rather than injected again mid-turn/, "and it says it merged");
  assert.match(mergedWake.message.content, /answer them once, from the work you have already done/, "and says not to re-run the work");
  assert.equal(mergedWake.options.deliverAs, "steer", "the merge keeps the sender's requested mode - what changed is that it lands at the turn boundary, once, instead of restarting the turn");
  assert.equal(kilo.sendCalls.length, 2, "two arrivals in one turn cost one extra turn, not two");
  // The merged wake is itself a turn, so its own settling is what lets the next
  // peer message in.
  await kilo.handlers.agent_settled({}, kilo.ctx);

  // A wake with nothing in it that asks anything now says so, which is the exit a
  // machine-started turn needed: do the work, publish nothing.
  const askedTranscript = await call(kilo, { action: "ask", agent: "mike", text: "does the flag reach the transcript?" });
  const askedTranscriptId = askedTranscript.match(/message id: ([0-9a-f-]+)/)[1];
  await call(mike, { action: "reply", messageId: askedTranscriptId, text: "it is in details and in the first line" });
  const replyWake = await waitFor("reply-only wake", () => kilo.sendCalls.find((entry) => entry.message?.content?.includes("it is in details and in the first line")));
  assert.ok(replyWake, "a reply still reaches its peer");
  assert.equal(replyWake.message.details.noReplyOk, true, "a reply-only wake says no answer is expected");
  assert.match(replyWake.message.content, /Turn origin: peer, no reply expected/, "in the text, not only in details");
  assert.match(replyWake.message.content, /end the turn without publishing to the user/, "and names the thing it replaces");
  await kilo.handlers.agent_settled({}, kilo.ctx);

  // The pulse rides on a turn that already exists; it cannot start one.
  await call(kilo, { action: "update", text: "ambient status that must not start a turn" });
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  const sendsBeforePulse = mike.sendCalls.length;
  const pulseTurn = await mike.handlers.before_agent_start({ systemPrompt: "BASE" }, mike.ctx);
  assert.equal(pulseTurn.message?.customType, "pi-team-room-pulse", "a peer's status arrives as the pushed pulse");
  assert.equal(pulseTurn.message.details.turnOrigin, "pulse", "marked as ambient context");
  assert.equal(pulseTurn.message.details.noReplyOk, true, "and never as something that must be answered");
  assert.equal(mike.sendCalls.length, sendsBeforePulse, "a pulse injects nothing and starts no turn on its own");

  for (const peer of [kilo, mike]) await peer.handlers.session_shutdown({}, peer.ctx);

  for (const peer of [asker, sleeper]) await peer.handlers.session_shutdown({}, peer.ctx);

  // Let any heartbeat callbacks already in flight finish before removing the
  // temporary state directory.
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
  console.log("pi-team-room integration harness: PASS");
} finally {
  for (const link of madePeerLinks.reverse()) await rm(link, { recursive: true, force: true });
  if (madeModulesLink) await rm(localModules, { recursive: true, force: true });
  // A heartbeat write can land between the recursive walk and the rmdir, so
  // retry instead of failing an otherwise passing run.
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await rm(stateDir, { recursive: true, force: true });
      break;
    } catch (error) {
      if (error?.code !== "ENOTEMPTY" || attempt === 5) throw error;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    }
  }
}
