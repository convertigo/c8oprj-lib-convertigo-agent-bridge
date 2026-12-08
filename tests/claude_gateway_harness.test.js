// A model of Anthropic on the Convertigo gateway (anthropic/claude-sonnet-5-5) runs with the Claude harness: the
// Convertigo offer marks it (harness claude, its gateway name, Claude Code's efforts, no one-token probe of its chat
// completions), and Claude Code running the Convertigo agent of a No Code session (convertigoAgent from the Assistant)
// takes the engine's No Code policy: the Convertigo MCP, its skills, a to-do list and the reading of its skills, nothing
// else. The Claude Code agent chosen by a No Code server's administrators, and the Studio, keep their tools.
// node --test tests/claude_gateway_harness.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const javaProxy = new Proxy(function () {}, {
  get(_target, property) {
    if (property === Symbol.toPrimitive) { return () => ""; }
    if (property === "isFile" || property === "isDirectory" || property === "exists") { return () => false; }
    return javaProxy;
  },
  apply() { return javaProxy; },
  construct() { return javaProxy; }
});

function load({ policy = "files", abi = 0 } = {}) {
  const sandbox = { Packages: javaProxy, context: javaProxy, request: javaProxy, log: javaProxy, java: javaProxy, C8O: { agentBridge: {} } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const name of ["common", "vibe", "claude"]) {
    vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"), sandbox, { filename: name });
  }
  // the engine's No Code policy as engineNoCodeToolInfo answers it (mcp-only where nothing confines)
  sandbox.engineNoCodeToolInfo = () => ({ policy: abi === 0 && (policy === "files" || policy === "sandboxed-shell") ? "mcp-only" : policy, configured: "", landlockAbi: abi });
  return sandbox;
}

const NOCODE = { skillProfile: "nocode", userId: "ann@example.com", provider: "claude", model: "anthropic/claude-sonnet-5-5", convertigoAgent: "true" };

test("a Claude model of the gateway is recognized by its name without the upstream path", () => {
  const s = load();
  for (const name of ["anthropic/claude-sonnet-5-5", "anthropic/claude-opus-5-5", "bedrock/claude-haiku-5-5"]) { assert.equal(s.gatewayClaudeModel(name), true, name); }
  for (const name of ["mistral/mistral-large-4", "mistral/zai-glm-5-3", "claude-sonnet-5-5", "sonnet", "", "anthropic/other-model"]) {
    assert.equal(s.gatewayClaudeModel(name), false, name);
  }
});

test("the Convertigo offer marks its Claude models: the Claude harness, the gateway name, Claude Code's efforts", () => {
  const s = load();
  const provider = s.applyGatewayOfferToProvider({ id: "convertigo", models: [], supports: {},
    gateway: { models: ["mistral-large-4", "claude-sonnet-5-5"], efforts: { "mistral-large-4": ["low", "medium", "high"], "claude-sonnet-5-5": ["low", "medium", "high", "xhigh", "max"] },
      claudeModels: { "claude-sonnet-5-5": "anthropic/claude-sonnet-5-5" } } });
  const claude = provider.models.find(m => m.id === "claude-sonnet-5-5");
  const mistral = provider.models.find(m => m.id === "mistral-large-4");
  assert.equal(claude.harness, "claude");
  assert.equal(claude.gatewayModel, "anthropic/claude-sonnet-5-5");
  assert.deepEqual(Array.from(claude.reasoningLevels, l => l.id), ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(claude.defaultReasoning, "medium");
  assert.equal(mistral.harness, undefined, "a Mistral model stays Vibe's");
  assert.equal(mistral.gatewayModel, undefined);
  // a provider of before (no claudeModels): nothing marked
  const older = s.applyGatewayOfferToProvider({ id: "convertigo", models: [], supports: {}, gateway: { models: ["claude-sonnet-5-5"], efforts: {} } });
  assert.equal(older.models[0].harness, undefined);
  const source = fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8");
  assert.match(source, /if \(gatewayClaudeModel\(gatewaySpecs\[aliasIndex\]\.name\)\) \{ gatewayClaudeModels\[gatewaySpecs\[aliasIndex\]\.alias\] = gatewaySpecs\[aliasIndex\]\.name; \}/);
  assert.match(source, /claudeModels: gatewayClaudeModels, apiKeyEnv: CONVERTIGO_LLM_API_KEY_ENV/);
});

test("the gateway catalog read never probes a Claude model's efforts through chat completions", () => {
  const s = load();
  const probed = [];
  let written = null;
  s.readConvertigoGatewayModelsCache = () => null;
  s.convertigoGatewayApiKey = () => "synthetic-test-key";
  s.fetchConvertigoGatewayModelIds = () => ["mistral/mistral-large-4", "anthropic/claude-sonnet-5-5"];
  s.probeGatewayModelEfforts = (_options, _key, name) => { probed.push(name); return ["low", "medium", "high"]; };
  s.convertigoGatewayModelsCacheFile = () => ({ getParentFile: () => ({}) });
  s.ensureDirectory = () => {};
  s.writeTextFile = (_file, text) => { written = JSON.parse(text); };
  s.convertigoGatewayModelNames({ refreshModelCatalog: "true" }, "");
  assert.deepEqual(probed, ["mistral/mistral-large-4"]);
  assert.deepEqual(Array.from(written.efforts["anthropic/claude-sonnet-5-5"]), ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(Array.from(written.efforts["mistral/mistral-large-4"]), ["low", "medium", "high"]);
});

test("Claude Code running the Convertigo agent of a No Code session is confined to the engine's policy", () => {
  for (const [policy, abi] of [["files", 0], ["mcp-only", 0], ["sandboxed-shell", 2], ["files", 2]]) {
    assert.equal(load({ policy, abi }).claudeConvertigoToolPolicy(NOCODE), "mcp-only", policy + " " + abi);
  }
  assert.equal(load({ policy: "full" }).claudeConvertigoToolPolicy(NOCODE), "", "full: as a Studio session");
  const s = load();
  assert.equal(s.claudeConvertigoToolPolicy(Object.assign({}, NOCODE, { convertigoAgent: "" })), "", "the administrators' Claude Code agent keeps its tools");
  assert.equal(s.claudeConvertigoToolPolicy(Object.assign({}, NOCODE, { skillProfile: "generalist", userId: "studio" })), "", "the Studio keeps its tools");
  assert.equal(s.claudeConvertigoToolPolicy(Object.assign({}, NOCODE, { model: "sonnet" })), "", "Claude's own sign-in");

  const confined = s.claudeCommand({ claudePath: "/managed/claude", mcpConfigFile: "/home/convertigo-mcp.json", workspaceRoot: "/ws", cwd: "/ws",
    convertigoToolPolicy: "mcp-only", mcpServerName: "convertigo", claudeConfigDir: "/ws/agents/claude/homes/users/ann/.claude-gateway",
    model: "anthropic/claude-sonnet-5-5" }, {});
  assert.equal(confined.indexOf("--dangerously-skip-permissions"), -1);
  assert.equal(confined.indexOf("bypassPermissions"), -1);
  assert.equal(confined[confined.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(confined[confined.indexOf("--tools") + 1], "Read,Skill,TodoWrite");
  const settings = JSON.parse(confined[confined.indexOf("--settings") + 1]);
  assert.deepEqual(settings, { permissions: { allow: ["mcp__convertigo", "Skill", "TodoWrite",
    "Read(//ws/agents/claude/homes/users/ann/.claude-gateway/skills/**)"], defaultMode: "dontAsk" } });
  assert.equal(confined.indexOf("--model"), -1, "a gateway model goes through ANTHROPIC_MODEL only");

  const free = s.claudeCommand({ claudePath: "/managed/claude", mcpConfigFile: "/home/convertigo-mcp.json", workspaceRoot: "/ws", cwd: "/ws", model: "sonnet" }, {});
  assert.equal(free[free.indexOf("--permission-mode") + 1], "bypassPermissions", "unchanged without the policy");
  assert.ok(free.indexOf("--dangerously-skip-permissions") > 0);
  assert.equal(free.indexOf("--tools"), -1);
  assert.equal(free.indexOf("--settings"), -1);
});

test("the start records the policy and the restart keeps it; the start sequence takes convertigoAgent", () => {
  const claude = fs.readFileSync(path.join(root, "js/agent_bridge_claude.js"), "utf8");
  assert.match(claude, /entry\.convertigoToolPolicy = claudeConvertigoToolPolicy\(options\);/);
  assert.match(claude, /entry\.claudeConfigDir = trim\(env\.CLAUDE_CONFIG_DIR\) \|\| trim\(setup\.setup\.claudeHome\);/);
  assert.match(claude, /restartOptions\.convertigoAgent = trim\(entry\.convertigoToolPolicy\)\.length \? "true" : "";/);
  const s = load();
  const restart = s.claudeRestartOptions({ convertigoToolPolicy: "mcp-only", home: {}, model: "anthropic/claude-sonnet-5-5" }, { convertigoAgent: "" }, "h", "p");
  assert.equal(restart.convertigoAgent, "true");
  assert.equal(s.claudeRestartOptions({ convertigoToolPolicy: "", home: {} }, { convertigoAgent: "true" }, "h", "p").convertigoAgent, "");
  const start = fs.readFileSync(path.join(root, "_c8oProject/sequences/agent_claude_start.yaml"), "utf8");
  assert.match(start, /convertigoAgent: typeof convertigoAgent === "undefined" \? "" : convertigoAgent,/);
  assert.match(start, /↓convertigoAgent \[variables\.RequestableVariable-/);
});
