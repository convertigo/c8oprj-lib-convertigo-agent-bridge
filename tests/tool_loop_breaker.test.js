// An agent that repeats a failing call was stopped by nothing: 150 browser_evaluate calls in 5 minutes on the same
// error (feedback group d4c5d9cd). Every provider reports its tool calls as tool/update events; at the fourth identical
// failure of a tool in a turn (numbers masked), the Bridge stops the agent's step and, in the same turn of the user,
// sends it a note: the tool, the error, change the call or tell the user. Once noted, the next identical failure stops
// the turn for good. A lost Convertigo MCP (mcpLost) and a retryable failure are handled elsewhere and do not count.
// A success of the tool resets its counts and lifts its note: a long turn whose edits mostly succeed is no loop. When the
// error says nothing of the call, or the tool runs code or a command, the call's arguments are part of the key.
// node --test tests/tool_loop_breaker.test.js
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
const sandbox = { Packages: javaProxy, context: javaProxy, request: javaProxy, log: javaProxy, C8O: { agentBridge: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
for (const file of ["agent_bridge_common.js", "agent_bridge_codex.js", "agent_bridge_vibe.js", "agent_bridge_claude.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, "js", file), "utf8"), sandbox, { filename: file });
}
sandbox.now = () => Date.now();
sandbox.processAlive = (p) => !!p && p.alive !== false;

class JavaMap {
  constructor() { this.map = new Map(); }
  get(key) { return this.map.has(key) ? this.map.get(key) : null; }
  put(key, value) { this.map.set(key, value); }
  remove(key) { this.map.delete(key); }
  size() { return this.map.size; }
  values() { const list = [...this.map.values()]; return { toArray: () => list }; }
}
function fakeEntry(fields) {
  const events = [];
  const written = [];
  return Object.assign({
    handle: "loop-test", status: "running", phase: "turn", sessionId: "s1", nextIndex: 0, firstIndex: 0, lastAccess: 0, lastError: "",
    process: { alive: true }, pending: new JavaMap(), nextRequestId: 100,
    writer: { write(text) { written.push(String(text)); }, newLine() {}, flush() {} },
    events: { add(event) { events.push(event); }, size() { return events.length; }, remove() { events.shift(); }, get(i) { return events[i]; } },
    _events: events, _written: written
  }, fields);
}
const types = (entry, type) => entry._events.filter((event) => event.type === type);
const reasons = (entry) => types(entry, "warning").map((event) => event.data.reason);
const sent = (entry) => entry._written.map((line) => JSON.parse(line));

// Vibe (ACP) -------------------------------------------------------------------------------------------------------------

const update = (body) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: body } });
let seq = 0;
function vibeCall(title, ok, message, rawInput) {
  const id = "call-" + (++seq);
  const start = update({ toolCallId: id, title, kind: "other", status: "in_progress", rawInput: rawInput || {}, sessionUpdate: "tool_call" });
  const end = ok
    ? update({ toolCallId: id, kind: "other", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }], sessionUpdate: "tool_call_update" })
    : update({ toolCallId: id, kind: "other", status: "failed", content: [{ type: "content", content: { type: "text", text: message } }],
      rawOutput: { type: "failure", content: [], error: { code: "tool_error", message, retryable: false } }, sessionUpdate: "tool_call_update" });
  return [start, end];
}
const timeout = (ms) => "TimeoutError: page.evaluate: Timeout " + ms + "ms exceeded waiting for selector \"#save\"";
function vibeTurn() {
  const entry = fakeEntry({ provider: "vibe", protocol: "acp" });
  entry.pending.put("7", { id: 7, method: "session/prompt" });
  sandbox.pushEvent(entry, "turn/start", { requestId: 7 });
  return entry;
}
const play = (entry, lines) => lines.forEach((line) => sandbox.handleAcpLine(entry, line, "stdout"));
const answer = (id, stopReason) => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason } });

test("Vibe: four identical failures stop the step, the note goes on in the same turn; the next identical one ends it", () => {
  const entry = vibeTurn();
  play(entry, [3000, 3100, 3200].flatMap((ms) => vibeCall("mcp_playwright.browser_evaluate", false, timeout(ms))));
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), [], "three are not a loop");
  play(entry, vibeCall("mcp_playwright.browser_evaluate", false, timeout(3300)));
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  const noted = types(entry, "warning")[0].data;
  assert.deepEqual([noted.tool, noted.count, noted.phase], ["mcp_playwright.browser_evaluate", 4, "turn/loop"]);
  assert.match(noted.error, /^tool_error: TimeoutError: page\.evaluate: Timeout 3300ms/);
  assert.ok(sent(entry).some((m) => m.method === "session/cancel"), "the agent's step is cancelled");
  assert.equal(types(entry, "turn/interrupt_requested")[0].data.reason, "tool_loop");
  play(entry, [answer(7, "cancelled")]);
  assert.equal(types(entry, "turn/end").length, 0, "the user's turn goes on");
  const note = sent(entry).filter((m) => m.method === "session/prompt").pop();
  assert.match(note.params.prompt[0].text, /^Note from the Agent Bridge: `mcp_playwright\.browser_evaluate` failed 4 times in this turn with the same error/);
  assert.match(note.params.prompt[0].text, /tell the user what blocks and stop\.$/);
  assert.equal(types(entry, "turn/nudge")[0].data.reason, "tool_loop");
  assert.equal(entry.turnInterrupted, false);
  // the agent changes its approach for a while, then repeats the call
  play(entry, vibeCall("mcp_playwright.browser_snapshot", true));
  play(entry, vibeCall("mcp_playwright.browser_evaluate", false, timeout(5000)));
  assert.deepEqual(reasons(entry), ["tool_loop_noted", "tool_loop_stopped"]);
  play(entry, [answer(Number(note.id), "cancelled")]);
  assert.equal(types(entry, "turn/end").length, 1, "this time the turn ends");
  assert.equal(sent(entry).filter((m) => m.method === "session/prompt").length, 1, "one note only");
});

test("Vibe: different errors, a lost Convertigo MCP and a retryable failure are no loop", () => {
  const entry = vibeTurn();
  ["Element not found", "Navigation failed", "Timeout exceeded", "Target closed"].forEach((message) =>
    play(entry, vibeCall("mcp_playwright.browser_click", false, message)));
  const retryable = (id) => [
    update({ toolCallId: id, title: "mcp_Convertigo.project_list", kind: "other", status: "in_progress", rawInput: {}, sessionUpdate: "tool_call" }),
    update({ toolCallId: id, kind: "other", status: "failed", rawOutput: { type: "failure", content: [], error: { code: "mcp_server_restarting", message: "Restarting", retryable: true } }, sessionUpdate: "tool_call_update" })
  ];
  for (let i = 0; i < 5; i++) { play(entry, retryable("retry-" + i)); }
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), []);
  assert.equal(sandbox.toolLoopFailureOf({ status: "failed", toolName: "x", mcpLost: true, detail: "lost" }), null);
});

test("a Stop of the user between the note and its sending ends the turn: no note", () => {
  const entry = vibeTurn();
  play(entry, [1, 2, 3, 4].flatMap(() => vibeCall("bash", false, "grep: no such file")));
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  sandbox.pushEvent(entry, "turn/interrupt_requested", { protocol: "acp", reason: "user" });
  play(entry, [answer(7, "cancelled")]);
  assert.equal(sent(entry).filter((m) => m.method === "session/prompt").length, 0);
  assert.equal(types(entry, "turn/end").length, 1);
});

// The other gateway agent runtime (claude-stream-json) -------------------------------------------------------------

test("claude-stream-json: the interrupted turn's result sends the note as the next user message, not a turn end", () => {
  const entry = fakeEntry({ provider: "claude", protocol: "claude-stream-json", claudeToolCalls: {} });
  sandbox.pushEvent(entry, "turn/start", { requestId: 1, provider: "claude" });
  for (let i = 0; i < 4; i++) {
    entry.claudeToolCalls["t" + i] = { title: "browser_evaluate", name: "mcp__playwright__browser_evaluate" };
    sandbox.claudeHandleUserMessage(entry, { message: { content: [{ type: "tool_result", tool_use_id: "t" + i, is_error: true, content: "Error: Timeout " + (1000 + i) + "ms exceeded" }] } });
  }
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  assert.equal(sent(entry).filter((m) => m.type === "control_request" && m.request.subtype === "interrupt").length, 1);
  sandbox.claudeHandleResult(entry, { type: "result", subtype: "error_during_execution", is_error: true, result: "" });
  assert.equal(types(entry, "turn/error").length, 0);
  assert.equal(types(entry, "turn/end").length, 0);
  const note = sent(entry).filter((m) => m.type === "user").pop();
  assert.match(note.message.content[0].text, /^Note from the Agent Bridge: `mcp__playwright__browser_evaluate` failed 4 times/);
});

// Codex app-server ------------------------------------------------------------------------------------------------------

test("Codex: the interrupted turn's turn/completed starts a turn with the note on the same thread", () => {
  const entry = fakeEntry({ provider: "codex", protocol: "codex-app-server", codexThreadId: "th1", sessionId: "th1", activeTurnId: "turn1",
    codexAppServerCompletedItems: {}, codexLastTurnParams: { threadId: "th1", input: [{ type: "text", text: "Fix the save button" }], model: "m1", effort: "low" } });
  sandbox.pushEvent(entry, "turn/start", { requestId: 3, provider: "codex", threadId: "th1" });
  for (let i = 0; i < 4; i++) {
    sandbox.handleCodexAppServerLine(entry, JSON.stringify({ method: "item/completed", params: { threadId: "th1", turnId: "turn1",
      item: { id: "cmd" + i, type: "commandExecution", command: "npm test", status: "failed", exitCode: 1, aggregatedOutput: "1 failing: expected " + i + " to equal 3" } } }), "stdout");
  }
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  assert.ok(sent(entry).some((m) => m.method === "turn/interrupt" && m.params.turnId === "turn1"));
  sandbox.handleCodexAppServerLine(entry, JSON.stringify({ method: "turn/completed", params: { threadId: "th1", turn: { id: "turn1", status: "interrupted", items: [] } } }), "stdout");
  assert.equal(types(entry, "turn/end").length, 0);
  const start = sent(entry).filter((m) => m.method === "turn/start").pop();
  assert.equal(start.params.threadId, "th1");
  assert.deepEqual([start.params.model, start.params.effort], ["m1", "low"], "the settings of the user's turn");
  assert.match(start.params.input[0].text, /^Note from the Agent Bridge: `shell` failed 4 times/);
});

test("the failure of each provider is read the same way", () => {
  const vibe = sandbox.toolLoopFailureOf({ status: "failed", title: "mcp_playwright.browser_click", failure: { code: "tool_error", message: "Timeout 30000ms" } });
  const claude = sandbox.toolLoopFailureOf({ status: "failed", toolName: "mcp__playwright__browser_click", detail: "tool_error: Timeout 5ms" });
  assert.equal(vibe.tool, "mcp_playwright.browser_click");
  assert.equal(vibe.key.split("\n")[0], "browser_click");
  assert.equal(claude.key.split("\n")[0], "browser_click");
  assert.equal(vibe.key, claude.key, "numbers masked: the same failure");
  const codex = sandbox.toolLoopFailureOf({ status: "completed", item: { type: "mcpToolCall", tool: "project-lint", status: "failed", error: { message: "boom" } } });
  assert.deepEqual([codex.tool, codex.error], ["project-lint", "boom"]);
  assert.equal(sandbox.toolLoopFailureOf({ status: "completed", toolName: "x" }), null);
});

// A success resets, arguments tell different calls apart ------------------------------------------------------------

test("a long turn whose edits mostly succeed is no loop (a recorded turn, made synthetic: 25 of 31 edits succeeded between the failures)", () => {
  const entry = vibeTurn();
  const lines = fs.readFileSync(path.join(root, "tests/fixtures/vibe-3.2-edits-interleaved-failures.ndjson"), "utf8").split("\n").filter(Boolean);
  play(entry, lines);
  const updates = types(entry, "tool/update");
  assert.equal(updates.filter((event) => event.data.status === "failed").length, 6);
  assert.equal(updates.length, 31 + 11 + 6, "edits, reads, Convertigo calls");
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), []);
  assert.equal(sent(entry).filter((m) => m.method === "session/cancel").length, 0);
});

test("the same failing call in a row is still stopped, with successes of other tools in between", () => {
  const entry = vibeTurn();
  const evaluate = () => vibeCall("mcp_playwright.browser_evaluate", false, "SyntaxError: '#card:has(>.x' is not a valid selector",
    { function: "() => document.querySelector('#card:has(>.x').textContent" });
  for (let i = 0; i < 4; i++) {
    play(entry, [...evaluate(), ...vibeCall("mcp_playwright.browser_snapshot", true)]);
  }
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  play(entry, [answer(7, "cancelled")]);
  play(entry, evaluate());
  assert.deepEqual(reasons(entry), ["tool_loop_noted", "tool_loop_stopped"]);
});

test("a success of the tool lifts its note; after two notes the next loop stops the turn", () => {
  const entry = vibeTurn();
  const fail = () => vibeCall("mcp_Convertigo.project_js_set", false, "TypeError: cannot read property 'x' of undefined");
  const ok = () => vibeCall("mcp_Convertigo.project_js_set", true);
  play(entry, [1, 2, 3].flatMap(fail));
  play(entry, ok());
  play(entry, [1, 2, 3].flatMap(fail));
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), [], "the success reset the count");
  play(entry, fail());
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
  play(entry, [answer(7, "cancelled")]);
  play(entry, [...ok(), ...[1, 2, 3, 4].flatMap(fail)]);
  assert.deepEqual(reasons(entry), ["tool_loop_noted", "tool_loop_noted"], "the success lifted the first note");
  const second = sent(entry).filter((m) => m.method === "session/prompt").pop();
  play(entry, [answer(Number(second.id), "cancelled")]);
  play(entry, [...ok(), ...[1, 2, 3, 4].flatMap(fail)]);
  assert.deepEqual(reasons(entry), ["tool_loop_noted", "tool_loop_noted", "tool_loop_stopped"]);
});

test("an error that says nothing of the call: different calls are no loop, the same call is", () => {
  const entry = vibeTurn();
  ["grep -n save js/app.js", "grep -n load js/app.js", "grep -rn Order src", "ls missing", "cat nope", "test -f a"].forEach((command) =>
    play(entry, vibeCall("bash", false, "Command failed with exit code 1", { command })));
  ["a", "b", "c", "d", "e"].forEach((name) =>
    play(entry, vibeCall("mcp_Convertigo.requestable_execute", false, "The provided tool call failed", { sequence: name })));
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), []);
  for (let i = 0; i < 4; i++) {
    play(entry, vibeCall("bash", false, "Command failed with exit code 1", { command: "npm run build" }));
  }
  assert.deepEqual(reasons(entry), ["tool_loop_noted"]);
});

test("the other runtimes give the arguments too: the call's input, the command, the MCP arguments", () => {
  const claude = sandbox.toolLoopFailureOf({ status: "failed", toolName: "Bash", input: { command: "npm test" }, detail: "Exit code 1" });
  const claudeOther = sandbox.toolLoopFailureOf({ status: "failed", toolName: "Bash", input: { command: "npm run lint" }, detail: "Exit code 1" });
  assert.notEqual(claude.key, claudeOther.key);
  const codex = (args) => sandbox.toolLoopFailureOf({ status: "failed", item: { type: "mcpToolCall", tool: "requestable-execute", status: "failed", arguments: args, error: { message: "The provided tool call failed" } } });
  assert.notEqual(codex({ sequence: "a" }).key, codex({ sequence: "b" }).key);
  assert.equal(codex({ sequence: "a" }).key, codex({ sequence: "a" }).key);
  // other arguments with a similar specific error: another call, the same run of similar failures
  const specific = (selector) => sandbox.toolLoopFailureOf({ status: "failed", toolName: "browser_click", input: { selector }, detail: "Timeout 5000ms exceeded" });
  assert.notEqual(specific("#a").key, specific("#b").key);
  assert.equal(specific("#a").looseKey, specific("#b").looseKey);
  // an error that says nothing of the call has no run of similar failures
  assert.equal(claude.looseKey, "");
});

// A shell command that fails is reported as completed by Vibe 3.2.8 ---------------------------------------------------

test("Vibe 3.2.8 reports a shell command that exits 1 as completed, with no exit code: the Bridge counts no failure (limit)", () => {
  // Recorded on vibe-acp 3.2.8 behind a fake model: `cat /nexiste/pas` ten times. The model got `returncode: 1`; the ACP
  // update says `completed` and its rawOutput is {stdout, stderr, output, truncated}.
  const lines = fs.readFileSync(path.join(root, "tests/fixtures/vibe-3.2.8-shell-exit-1.ndjson"), "utf8").split("\n").filter(Boolean);
  const finals = lines.map((line) => JSON.parse(line).params.update).filter((u) => u.sessionUpdate === "tool_call_update" && u.status !== "in_progress");
  assert.equal(finals.length, 10);
  finals.forEach((u) => {
    assert.equal(u.status, "completed");
    assert.deepEqual(Object.keys(u.rawOutput).sort(), ["output", "stderr", "stdout", "truncated"]);
  });
  const entry = vibeTurn();
  play(entry, lines);
  assert.deepEqual(reasons(entry).filter((r) => /^tool_loop/.test(r)), []);
  assert.equal(sent(entry).filter((m) => m.method === "session/cancel").length, 0);
});

test("a command that succeeds resets the failures of the same command only", () => {
  const entry = vibeTurn();
  const build = () => vibeCall("bash: npm run build", false, "Command failed with exit code 1", { command: "npm run build" });
  const other = () => vibeCall("bash: echo ready", true, "", { command: "echo ready" });
  play(entry, [...build(), ...build(), ...build(), ...other()]);
  play(entry, build());
  assert.deepEqual(reasons(entry), ["tool_loop_noted"], "another command's success left the count of the build");
  const again = vibeTurn();
  play(again, [...build(), ...build(), ...build()]);
  play(again, vibeCall("bash: npm run build", true, "", { command: "npm run build" }));
  play(again, build());
  assert.deepEqual(reasons(again).filter((r) => /^tool_loop/.test(r)), [], "the same command's success reset it");
});

// Other arguments with a similar error: noted at the fourth, stopped at the eighth -------------------------------------

const warnings = (entry) => types(entry, "warning").filter((event) => /^tool_loop/.test(event.data.reason)).map((event) => event.data);

test("an error's numbers: a number written against a name is part of it; times, durations and line numbers are not", () => {
  const sig = (error) => sandbox.toolLoopSignature(error, true);
  assert.notEqual(sig("No object named 'client1' in project Shop"), sig("No object named 'client2' in project Shop"));
  assert.equal(sig("No object named 'step_2'"), "no object named 'step_2'");
  assert.equal(sig("Timeout 5000ms exceeded at app.js:42:7"), sig("Timeout 30000ms exceeded at app.js:118:3"));
  assert.equal(sig("failed at 2026-12-23T10:41:07.512Z after 3.5 s"), sig("failed at 2026-12-24T08:02:59Z after 12 s"));
  assert.equal(sandbox.toolLoopSignature("No object named 'client1'", false), sandbox.toolLoopSignature("No object named 'client2'", false));
});

test("searching client1 to client5, all missing, with successes of another tool in between: a note at the fourth, no stop", () => {
  const entry = vibeTurn();
  for (let i = 1; i <= 5; i++) {
    play(entry, vibeCall("mcp_Convertigo.databaseobject_search", false, "No object named 'client" + i + "' in project Shop", { name: "client" + i }));
    play(entry, vibeCall("mcp_Convertigo.project_brief", true));
    if (i === 4) {
      play(entry, [answer(7, "cancelled")]);
    }
  }
  assert.deepEqual(warnings(entry).map((w) => [w.reason, w.count, w.variedArguments]), [["tool_loop_noted", 4, true]]);
  const nudge = types(entry, "turn/nudge").find((event) => event.data.reason === "tool_loop");
  assert.equal(nudge.data.variedArguments, true);
  const note = sent(entry).filter((m) => m.method === "session/prompt").pop();
  assert.match(JSON.stringify(note.params.prompt), /similar error, with other arguments each time/);
});

test("five different edits failing on one file are noted at the fourth and stopped at the eighth only", () => {
  const entry = vibeTurn();
  const edit = (i) => vibeCall("Editing /workspace/Shop/js/app.js", false, "old_string not found in /workspace/Shop/js/app.js; read the file again",
    { filePath: "/workspace/Shop/js/app.js", oldString: "var step" + i + " = load();" });
  for (let i = 1; i <= 5; i++) {
    play(entry, edit(i));
    if (i === 4) {
      play(entry, [answer(7, "cancelled")]);
    }
  }
  assert.deepEqual(warnings(entry).map((w) => w.reason), ["tool_loop_noted"]);
  play(entry, [6, 7].flatMap(edit));
  assert.deepEqual(warnings(entry).map((w) => w.reason), ["tool_loop_noted"]);
  play(entry, edit(8));
  assert.deepEqual(warnings(entry).map((w) => [w.reason, w.count, w.variedArguments]), [["tool_loop_noted", 4, true], ["tool_loop_stopped", 8, true]]);
});

test("the same arguments and the same error: still noted at the fourth and stopped at the fifth, with no new field", () => {
  const entry = vibeTurn();
  const evaluate = () => vibeCall("mcp_playwright.browser_evaluate", false, "SyntaxError: '#card:has(>.x' is not a valid selector",
    { function: "() => document.querySelector('#card:has(>.x')" });
  play(entry, [1, 2, 3, 4].flatMap(evaluate));
  play(entry, [answer(7, "cancelled")]);
  play(entry, evaluate());
  assert.deepEqual(warnings(entry).map((w) => [w.reason, w.count, "variedArguments" in w]), [["tool_loop_noted", 4, false], ["tool_loop_stopped", 5, false]]);
});

test("a loop that changes a detail each time, its error naming it, ends at the eighth", () => {
  const entry = vibeTurn();
  const click = (i) => vibeCall("mcp_playwright.browser_click", false, "Timeout 5000ms exceeded waiting for locator('#save" + i + "')", { selector: "#save" + i });
  play(entry, [1, 2, 3, 4].flatMap(click));
  play(entry, [answer(7, "cancelled")]);
  play(entry, [5, 6, 7, 8].flatMap(click));
  assert.deepEqual(warnings(entry).map((w) => [w.reason, w.count]), [["tool_loop_noted", 4], ["tool_loop_stopped", 8]]);
});
