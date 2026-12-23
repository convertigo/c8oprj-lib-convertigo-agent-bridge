// Vibe 3.2 opens an MCP session for each call. When the Convertigo MCP does not answer, the session cannot open (or list
// the tools) and the call fails "before the call" with mcp_transport_failed, a message that says calling again repeats
// no side effect. A Studio client got 35 such calls in 36 min and 121 in 100 s (feedback group 9bb385f7). These failures
// now count as a lost MCP for the turn (cause convertigo_mcp_unanswered): at the third, the Bridge stops the turn, waits
// for the MCP and resumes; an MCP that does not come back ends the turn with the sentence that says so. The process is
// not marked for a restart, and only a Convertigo call that goes through resets the count.
// node --test tests/vibe_mcp_unanswered.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const javaProxy = new Proxy(function () {}, {
  get(_target, property) {
    if (property === Symbol.toPrimitive) {
      return () => "";
    }
    if (property === "isFile" || property === "isDirectory" || property === "exists") {
      return () => false;
    }
    return javaProxy;
  },
  apply() { return javaProxy; },
  construct() { return javaProxy; }
});
const threads = [];
let clock = 1000000;
function FakeThread(runnable, name) {
  this.runnable = runnable;
  this.name = name;
  this.setDaemon = () => {};
  this.start = () => threads.push(this);
}
FakeThread.sleep = (ms) => { clock += Number(ms || 0); };
FakeThread.currentThread = () => ({ getName: () => "test" });
const packages = new Proxy({}, {
  get(_target, property) {
    if (property !== "java") {
      return javaProxy;
    }
    return new Proxy({}, {
      get(_t, pkg) {
        if (pkg !== "lang") {
          return javaProxy;
        }
        return new Proxy({}, {
          get(_l, name) {
            if (name === "Thread") { return FakeThread; }
            if (name === "Runnable") { return function (body) { return body; }; }
            return javaProxy;
          }
        });
      }
    });
  }
});
const sandbox = { Packages: packages, context: javaProxy, request: javaProxy, log: javaProxy, C8O: { agentBridge: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8"), sandbox, { filename: "agent_bridge_vibe.js" });
const vibeSource = fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8");

const registry = new Map();
const probes = [];
const restarts = [];
sandbox.now = () => clock;
sandbox.convertigoMcpSleep = (ms) => { clock += ms; };
sandbox.convertigoMcpProbeHttp = () => { clock += 5; return probes.length ? probes.shift() : { ok: true, code: "ok", status: 200 }; };
sandbox.getRegistry = () => ({ get: (h) => (registry.has(h) ? registry.get(h) : null), put: (h, e) => registry.set(h, e), remove: (h) => registry.delete(h) });
sandbox.processAlive = (p) => !!p && p.alive !== false;
sandbox.stopEntryProcess = (entry) => { if (entry.process) { entry.process.alive = false; } };
sandbox.stopEntry = (entry, remove) => {
  sandbox.stopEntryProcess(entry);
  entry.status = "closed";
  sandbox.pushEvent(entry, "system/closed", { handle: entry.handle });
  if (remove) { registry.delete(entry.handle); }
};
sandbox.stopConversationSubagents = () => {};
sandbox.writeStartupTimings = () => {};
sandbox.withProjectNotesPrompt = (text) => text;
sandbox.withAgentTempDirPrompt = (text) => text;
sandbox.withRevealModePrompt = (text) => text;
sandbox.withStudioAgentBrowserPrompt = (text) => text;
sandbox.vibeImageBlocks = () => ({ blocks: [], skipped: [] });

const REFUSED = { ok: false, code: "connection_refused", status: 0 };
const update = (body) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: body } });
const answer = (id, stopReason) => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: stopReason || "end_turn" } });
const notices = fs.readFileSync(path.join(__dirname, "fixtures", "vibe-3.1.0-mcp-connect-notice.ndjson"), "utf8").split("\n").filter(Boolean);
const play = (entry, lines) => lines.forEach((line) => sandbox.handleAcpLine(entry, line, "stdout"));

// The registry's pending requests are a Java map: get, put, remove, size(), values().toArray().
class JavaMap {
  constructor() { this.map = new Map(); }
  get(key) { return this.map.has(key) ? this.map.get(key) : null; }
  put(key, value) { this.map.set(key, value); }
  set(key, value) { this.map.set(key, value); }
  remove(key) { this.map.delete(key); }
  size() { return this.map.size; }
  values() { const list = [...this.map.values()]; return { toArray: () => list }; }
}
function fakeEntry(handle, sessionId) {
  const written = [];
  const events = [];
  const entry = {
    handle: handle || "vibe-test", provider: "vibe", protocol: "acp", status: "running", sessionId: sessionId || "s1",
    nextIndex: 0, firstIndex: 0, lastAccess: 0, lastError: "", process: { alive: true }, pending: new JavaMap(), nextRequestId: 100,
    writer: { write(text) { written.push(String(text)); }, newLine() {}, flush() {} },
    events: { add(event) { events.push(event); }, size() { return events.length; }, remove() { events.shift(); }, get(i) { return events[i]; } },
    mcpProbeTarget: { url: "http://127.0.0.1:18080/convertigo/api/mcp", headers: [] },
    credentials: { policy: "explicit", sources: [], injectedKeys: [] }, home: {}, command: [], envKeys: [], createdAt: 0, ttlMillis: 0,
    startOptions: { handle: handle || "vibe-test", conversationId: "c1", mcpEndpoint: "http://127.0.0.1:18080/convertigo/api/mcp" },
    _events: events, _written: written
  };
  registry.set(entry.handle, entry);
  return entry;
}
// What vibeStartSteps does for a restart in place: the old process stopped, a new entry that takes its turn and stream.
sandbox.vibeRestartStarter = (options) => {
  const old = registry.get(options.handle);
  restarts.push({ handle: options.handle, sessionId: options.sessionId, restartInPlace: options.restartInPlace });
  assert.equal(old.restartingInPlace, true);
  old.status = "restarting";
  sandbox.stopEntryProcess(old);
  const fresh = fakeEntry(options.handle, options.sessionId);
  fresh._written = [];
  fresh.writer = { write(text) { fresh._written.push(String(text)); }, newLine() {}, flush() {} };
  sandbox.adoptVibeTurn(fresh, old);
  registry.set(options.handle, fresh);
  sandbox.pushEvent(fresh, "system/start", { handle: options.handle });
  return { ok: true, status: "started" };
};
function turn(id, text) {
  threads.length = 0;
  probes.length = 0;
  restarts.length = 0;
  const entry = fakeEntry();
  entry.pending.set(String(id), { id, method: "session/prompt" });
  sandbox.pushEvent(entry, "turn/start", { requestId: id });
  entry.turnPromptBlocks = [{ type: "text", text: text || "Ajoute un champ email au formulaire Contact." }];
  return entry;
}
// After a restart in place the new entry writes to the event list it adopted (the first entry's _events).
const types = (entry, type) => entry._events.filter((event) => event.type === type);
const reasons = (entry) => types(entry, "warning").map((event) => event.data.reason);
const prompts = (entry) => entry._written.map((w) => JSON.parse(w)).filter((m) => m.method === "session/prompt");
const runThreads = (name) => { const pending = threads.filter((t) => t.name.indexOf(name) >= 0); pending.forEach((t) => { threads.splice(threads.indexOf(t), 1); t.runnable.run(); }); return pending.length; };



const BEFORE_CALL = "The provided tool call failed. Opening the MCP session failed before the call, so the tool did not run. Calling it again repeats no side effect.";
let seq = 0;
function call(title, code, message) {
  const id = "effect-" + (++seq);
  const start = update({ toolCallId: id, title, kind: "other", status: "in_progress", rawInput: {}, sessionUpdate: "tool_call" });
  const end = code
    ? update({ toolCallId: id, kind: "other", status: "failed", content: [{ type: "content", content: { type: "text", text: message || BEFORE_CALL } }],
      rawOutput: { type: "failure", content: [], error: { code, message: message || BEFORE_CALL, retryable: false } }, sessionUpdate: "tool_call_update" })
    : update({ toolCallId: id, kind: "other", status: "completed", content: [{ type: "content", content: { type: "text", text: "{\"status\":\"ok\"}" } }], sessionUpdate: "tool_call_update" });
  return [start, end];
}
const unanswered = (n) => Array.from({ length: n }, () => call("mcp_Convertigo.databaseobject_tree_get", "mcp_transport_failed")).flat();

test("the reason: a Convertigo call that failed before the call on transport, timeout or disconnect; not after it, not another tool", () => {
  const reason = (title, code, message) => sandbox.vibeMcpLostReason(title, { code, message }, null);
  assert.equal(reason("mcp_Convertigo.palette_describe", "mcp_transport_failed", BEFORE_CALL), "convertigo_mcp_unanswered");
  assert.equal(reason("Convertigo_project-list", "mcp_timeout", "The provided tool call failed. Listing the server's tools failed before the call, so the tool did not run."), "convertigo_mcp_unanswered");
  assert.equal(reason("mcp_convertigo_flow.code_get", "mcp_transport_disconnected", BEFORE_CALL), "convertigo_mcp_unanswered");
  assert.equal(reason("mcp_Convertigo.palette_describe", "mcp_transport_failed", "The provided tool call failed"), "", "during the call: the tool may have run");
  assert.equal(reason("mcp_playwright.browser_click", "mcp_transport_failed", BEFORE_CALL), "", "another MCP server");
  assert.equal(reason("mcp_Convertigo.palette_describe", "mcp_http_error", BEFORE_CALL), "");
  assert.equal(reason("mcp_Convertigo.palette_describe", "mcp_unknown_route", "The provided tool call failed"), "convertigo_mcp_suspended", "as before");
});

test("the third unanswered call stops the turn, the MCP comes back, Vibe resumes in the same turn with a note that fits", () => {
  const entry = turn(7, "Liste les palettes du projet.");
  play(entry, unanswered(1));
  assert.deepEqual(reasons(entry), ["convertigo_mcp_unanswered"]);
  assert.match(types(entry, "warning")[0].data.message, /did not answer before a Convertigo call \(mcp_transport_failed\)/);
  assert.equal(entry.restartReason, undefined, "the process is not marked for a restart");
  // a file read in between does not reset the count
  play(entry, call("read_file", null));
  play(entry, unanswered(2));
  assert.deepEqual(reasons(entry), ["convertigo_mcp_unanswered", "mcp_lost_turn_stopped"]);
  const stopped = types(entry, "warning")[1].data;
  assert.deepEqual([stopped.cause, stopped.count, stopped.resume], ["convertigo_mcp_unanswered", 3, true]);
  assert.match(entry._written.join(""), /"method":"session\/cancel"/);
  assert.equal(entry.mcpRecovery.cause, "convertigo_mcp_unanswered");
  play(entry, [answer(7, "cancelled")]);
  assert.equal(types(entry, "turn/end").length, 0, "the user's turn goes on");
  probes.push(REFUSED, REFUSED);
  runThreads("mcp-recovery-");
  const fresh = registry.get("vibe-test");
  const sent = prompts(fresh);
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.prompt[0].text, /^Note from the Agent Bridge: the Convertigo MCP did not answer during your last steps/);
  assert.match(sent[0].params.prompt[0].text, /did not run\. .*Call again the Convertigo tool that failed/);
  assert.equal(fresh.restartReason, undefined);
  // the tool/update events of those failures are no loop of the agent
  assert.equal(types(entry, "warning").filter((event) => /^tool_loop/.test(event.data.reason)).length, 0);
});

test("a Convertigo call that goes through resets the count; any other call does not", () => {
  const entry = turn(8);
  play(entry, [...unanswered(2), ...call("mcp_Convertigo.project_list", null), ...unanswered(2)]);
  assert.deepEqual(reasons(entry), ["convertigo_mcp_unanswered", "convertigo_mcp_unanswered"], "two runs of two, no stop");
  assert.equal(entry.mcpLostFailures, 2);
  assert.equal(entry._written.join("").indexOf("session/cancel"), -1);
});

test("already resumed once for this message: the third failure ends the turn with the sentence of an MCP that does not answer", () => {
  const entry = turn(9);
  entry.turnMcpResumes = 1;
  play(entry, unanswered(3));
  const stopped = types(entry, "warning").find((event) => event.data.reason === "mcp_lost_turn_stopped").data;
  assert.equal(stopped.resume, false);
  assert.match(stopped.message, /stopped the turn: the Convertigo MCP does not answer\.$/);
  play(entry, [answer(9, "cancelled")]);
  runThreads("mcp-recovery-");
  assert.equal(restarts.length, 0);
  const error = types(entry, "turn/error")[0].data.error;
  assert.equal(error.code, "convertigo_mcp_unreachable");
  assert.match(error.message, /Le MCP Convertigo ne r\u00e9pond pas/);
  assert.match(error.message, /The Convertigo MCP does not answer/);
  assert.equal(types(entry, "turn/end").length, 0, "one end of the turn: the error");
});

test("an MCP that does not come back within the wait ends the turn and says the last change may be incomplete", () => {
  const entry = turn(10);
  play(entry, [...unanswered(3), answer(10, "cancelled")]);
  for (let i = 0; i < 100; i++) { probes.push(REFUSED); }
  runThreads("mcp-recovery-");
  assert.equal(restarts.length, 0);
  assert.equal(types(entry, "warning").find((event) => event.data.reason === "convertigo_mcp_unreachable").data.cause, "convertigo_mcp_unanswered");
  assert.match(types(entry, "turn/error")[0].data.error.message, /The last change may be incomplete/);
});

test("the agent is told: Studio, No Code and Flow Vibe homes say what to do, and where to call a long tool", () => {
  assert.match(sandbox.VIBE_MCP_UNANSWERED_RULE, /call no Convertigo tool again and do not work around it/);
  assert.match(sandbox.vibeProgramBudgetRule("studio"), /`run_typescript` once the program has run 60 s.*`Convertigo_project-reload`, `Convertigo_project-lint`/);
  assert.match(sandbox.vibeProgramBudgetRule("nocode"), /`nocode-app-create`/);
  assert.deepEqual(Array.from(sandbox.vibeStudioBridgeRules()).slice(0, 2), [sandbox.vibeProgramBudgetRule("studio"), sandbox.VIBE_MCP_UNANSWERED_RULE]);
  const facade = sandbox.vibeFlowFacadeAgents("http://127.0.0.1:18080/convertigo/api/flow-mcp", {});
  assert.ok(facade.indexOf(sandbox.VIBE_MCP_UNANSWERED_RULE) > 0);
  assert.ok(facade.indexOf(sandbox.vibeProgramBudgetRule("flow")) > 0);
});
