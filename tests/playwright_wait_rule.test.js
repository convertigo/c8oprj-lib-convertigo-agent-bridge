// Playwright waits were guessed: about 90 browser_wait_for timeouts in 3 days, 4 to 30 s each (feedback groups
// ef18a2d5, 1d359a3f, 2b607f70 and siblings). Every home with the playwright server says to prefer a snapshot and to wait
// a few seconds for a text it expects; the Vibe Studio home gets it with the other Bridge rules (kept current at each
// setup). The Vibe tool names line stays byte for byte the one lib_ConvertigoMCP writes.
// node --test tests/playwright_wait_rule.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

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
global.Packages = javaProxy;
global.context = javaProxy;
global.request = javaProxy;
global.log = javaProxy;
global.C8O = { agentBridge: {} };

const root = path.resolve(__dirname, "..");
for (const name of ["common", "codex", "claude"]) {
  vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"), { filename: "agent_bridge_" + name + ".js" });
}

const LINE = "To wait in the browser, prefer `browser_snapshot` (it shows the page now) to a guessed `browser_wait_for`";
const copies = (text) => String(text).split(LINE).length - 1;

function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) {
    saved[name] = global[name];
    global[name] = value;
  }
  try {
    return run();
  } finally {
    Object.assign(global, saved);
  }
}

test("every Studio and Flow home has the wait rule once, No Code none", () => {
  assert.ok(PLAYWRIGHT_WAIT_RULE.length < 300);
  for (const provider of ["vibe", "codex", "claude"]) {
    assert.equal(copies(agentSkillInstructions(provider, "generalist")), 1, provider + " studio");
    assert.equal(copies(agentSkillInstructions(provider, "nocode")), 0, provider + " nocode");
  }
  withGlobals({ flowCapabilityAvailable: () => false, studioAgentBrowserCdpPort: () => 0 }, () => {
    assert.equal(copies(claudeInstructions({}, "generalist")), 1, "stream-json Studio");
    assert.equal(copies(claudeInstructions({}, "nocode")), 0, "stream-json No Code");
    assert.equal(copies(claudeFlowInstructions({})), 1, "stream-json Flow");
  });
  assert.equal(copies(vibeFlowFacadeAgents("http://localhost:18096/convertigo/api/flow-mcp", {})), 1, "Vibe Flow facade");
  assert.ok(vibeStudioBridgeRules().indexOf(PLAYWRIGHT_WAIT_RULE) >= 0, "Vibe Studio home");
});
