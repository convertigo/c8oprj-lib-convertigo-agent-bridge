// The other gateway agent runtime (protocol claude-stream-json):
// - a turn the user stopped ends on a result that is no success (error_during_execution); it was shown as "turn failed"
//   (feedback group 4d91e895). It is now a stopped turn (turn/end, stopReason cancelled, interrupted), and a real
//   failure keeps its subtype readable apart from the text (error.code, subtype);
// - its resident process reads the Convertigo MCP tool list once, when it starts: like Vibe, it restarts on the same
//   session when the Assistant's catalog key changes (report-create listed once the user agreed to send feedback) or
//   when lib_ConvertigoMCP was installed again since it started.
// node --test tests/stream_json_turn_end_catalog.test.js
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
const claudeSource = fs.readFileSync(path.join(root, "js/agent_bridge_claude.js"), "utf8");
const commonSource = fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8");

function fakeEntry() {
  const events = [];
  const written = [];
  return {
    handle: "stream-test", provider: "claude", protocol: "claude-stream-json", status: "running", phase: "turn", sessionId: "s1",
    nextIndex: 0, firstIndex: 0, lastAccess: 0, lastError: "", process: {}, claudeToolCalls: {},
    writer: { write(text) { written.push(String(text)); }, newLine() {}, flush() {} },
    events: { add(event) { events.push(event); }, size() { return events.length; }, remove() { events.shift(); } },
    _events: events, _written: written
  };
}
const types = (entry, type) => entry._events.filter((event) => event.type === type);

test("a turn the user stopped ends as stopped, not failed", () => {
  const entry = fakeEntry();
  sandbox.pushEvent(entry, "turn/start", { requestId: 1, provider: "claude" });
  sandbox.TURN_INTERRUPT_ADAPTERS["claude-stream-json"](entry);
  sandbox.pushEvent(entry, "turn/interrupt_requested", { protocol: "claude-stream-json", reason: "user" });
  sandbox.claudeHandleResult(entry, { type: "result", subtype: "error_during_execution", is_error: true, result: "", duration_ms: 1200, num_turns: 3 });
  assert.equal(types(entry, "turn/error").length, 0);
  const end = types(entry, "turn/end");
  assert.equal(end.length, 1);
  assert.deepEqual([end[0].data.interrupted, end[0].data.subtype, end[0].data.result.stopReason], [true, "error_during_execution", "cancelled"]);
  assert.equal(entry.status, "completed");
});

test("a real failure is still an error, its subtype readable apart from the text", () => {
  const entry = fakeEntry();
  sandbox.pushEvent(entry, "turn/start", { requestId: 1, provider: "claude" });
  sandbox.claudeHandleResult(entry, { type: "result", subtype: "error_max_turns", is_error: true, result: "" });
  const error = types(entry, "turn/error");
  assert.equal(error.length, 1);
  assert.deepEqual([error[0].data.error.code, error[0].data.error.subtype, error[0].data.subtype], ["error_max_turns", "error_max_turns", "error_max_turns"]);
  assert.match(error[0].data.message, /error_max_turns$/);
  assert.equal(types(entry, "turn/end").length, 0);
});

test("a refused sign-in after a stop is still reported as such", () => {
  const entry = fakeEntry();
  sandbox.pushEvent(entry, "turn/start", { requestId: 1, provider: "claude" });
  sandbox.pushEvent(entry, "turn/interrupt_requested", { protocol: "claude-stream-json", reason: "user" });
  sandbox.claudeHandleResult(entry, { type: "result", subtype: "success", is_error: true, result: "Invalid API key · Please run /login" });
  assert.equal(types(entry, "turn/error").length, 1);
});

test("the catalog key: a change restarts, a process started without one counts as feedback:off, none asked is no change", () => {
  const changed = (started, asked) => sandbox.claudeMcpCatalogChanged({ mcpCatalogKey: started }, { mcpCatalogKey: asked });
  assert.equal(changed("feedback:off|mcp:0.3.0", "feedback:on|mcp:0.3.0"), true);
  assert.equal(changed("", "feedback:on"), true);
  assert.equal(changed("", "feedback:off"), false);
  assert.equal(changed("feedback:on|mcp:0.3.0", "feedback:on|mcp:0.3.0"), false);
  assert.equal(changed("feedback:on", ""), false);
});

test("the MCP generation: a change restarts, unknown on either side does not", () => {
  const saved = sandbox.mcpGenerationProbe;
  try {
    sandbox.mcpGenerationProbe = () => "0.3.0-beta.98@2";
    assert.equal(sandbox.claudeMcpGenerationStale({ mcpGeneration: "0.3.0-beta.97@1" }), true);
    assert.equal(sandbox.claudeMcpGenerationStale({ mcpGeneration: "0.3.0-beta.98@2" }), false);
    assert.equal(sandbox.claudeMcpGenerationStale({ mcpGeneration: "" }), false, "an entry of before");
    sandbox.mcpGenerationProbe = () => "";
    assert.equal(sandbox.claudeMcpGenerationStale({ mcpGeneration: "0.3.0-beta.97@1" }), false, "the MCP being replaced");
  } finally {
    sandbox.mcpGenerationProbe = saved;
  }
});

test("start and prompt restart on them, on the same session; the key travels as a request parameter and through restarts", () => {
  const start = claudeSource.slice(claudeSource.indexOf("C8O.agentBridge.claudeStart = function"), claudeSource.indexOf("stopEntry(existing, true);"));
  assert.match(start, /var catalogChanged = claudeMcpCatalogChanged\(existing, options\);/);
  assert.match(start, /var mcpGenerationChanged = claudeMcpGenerationStale\(existing\);/);
  assert.match(start, /if \(catalogChanged \|\| mcpGenerationChanged\n/);
  assert.match(start, /"mcp_generation_changed" : catalogChanged \? "mcp_catalog_changed"/);
  assert.match(start, /options\.sessionId = existing\.sessionId;/);
  assert.match(claudeSource, /entry\.mcpCatalogKey = trim\(options\.mcpCatalogKey\);\n\s+entry\.mcpGeneration = currentMcpGeneration\(\);/);
  assert.match(claudeSource, /restartReason = "mcp_generation_changed";\n\s+\} else if \(claudeMcpCatalogChanged\(entry, options\)\) \{\n\s+restartReason = "mcp_catalog_changed";/);
  assert.match(claudeSource, /restartOptions\.mcpCatalogKey = trim\(options\.mcpCatalogKey\) \|\| entry\.mcpCatalogKey \|\| "";/);
  const fallbacks = commonSource.slice(commonSource.indexOf("function optionsWithRequestFallbacks"), commonSource.indexOf("function boolValue"));
  assert.match(fallbacks, /"mcpCatalogKey",/);
});
