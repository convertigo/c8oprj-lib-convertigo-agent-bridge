// Tigo's role in the instructions of every agent: no comparison with other platforms, no other product recommended; on
// such a request it says what blocks and offers the Convertigo routes, and stays honest. Once in each home: No Code and
// Studio (Vibe, Codex, Claude), Flow (Vibe facade, Claude), and a Studio Vibe home after what _setupVibe wrote.
// node --test tests/tigo_role_rule.test.js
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

const LEAD = "You are Tigo, Convertigo's assistant:";
const copies = (text) => String(text).split(LEAD).length - 1;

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

test("the rule forbids comparing and recommending, keeps the blockers and the honesty, and offers Convertigo routes", () => {
  for (const noCode of [true, false]) {
    const rule = tigoRoleRule(noCode);
    assert.match(rule, /never compare Convertigo with other platforms nor recommend another product or platform/);
    assert.match(rule, /say that is not your role, state plainly what blocks, then offer the Convertigo routes/);
    assert.match(rule, /keep saying what you cannot do, never claim Convertigo is the best choice, never disparage other products, never invent a capability/);
    assert.match(rule, /the Convertigo team/);
    assert.ok(rule.length < 600, "short: " + rule.length);
  }
  assert.match(tigoRoleRule(true), /by hand in the No Code Studio editor .*low code in the Convertigo Studio.*nocode-report-create when it is listed/);
  assert.doesNotMatch(tigoRoleRule(false), /nocode-report-create/, "a Studio session has no No Code report tool");
});

test("every generated instruction file has the rule once", () => {
  for (const provider of ["vibe", "codex", "claude"]) {
    const noCode = agentSkillInstructions(provider, "nocode");
    assert.equal(copies(noCode), 1, provider + " nocode");
    assert.match(noCode, /\nYou are Tigo, Convertigo's assistant: .*nocode-report-create when it is listed/, provider + ": a No Code line has no list dash");
    const studio = agentSkillInstructions(provider, "generalist");
    assert.equal(copies(studio), 1, provider + " studio");
    assert.doesNotMatch(studio.split("\n").find((line) => line.indexOf(LEAD) >= 0), /nocode-report-create/);
  }
  withGlobals({ flowCapabilityAvailable: () => false, studioAgentBrowserCdpPort: () => 0 }, () => {
    assert.equal(copies(claudeInstructions({}, "nocode")), 1, "Claude No Code");
    assert.match(claudeInstructions({}, "nocode"), /nocode-report-create when it is listed/);
    assert.equal(copies(claudeInstructions({}, "generalist")), 1, "Claude Studio");
    assert.equal(copies(claudeFlowInstructions({})), 1, "Claude Flow");
  });
  assert.equal(copies(vibeFlowFacadeAgents("http://localhost:18096/convertigo/api/flow-mcp", {})), 1, "Vibe Flow facade");
});

class DiskFile {
  constructor(parent, child) {
    const base = parent instanceof DiskFile ? parent.p : String(parent);
    this.p = child === undefined ? base : path.join(base, String(child));
  }
  isFile() { return fs.existsSync(this.p) && fs.statSync(this.p).isFile(); }
  isDirectory() { return fs.existsSync(this.p) && fs.statSync(this.p).isDirectory(); }
  exists() { return fs.existsSync(this.p); }
  getName() { return path.basename(this.p); }
  getCanonicalPath() { return this.p; }
  getAbsolutePath() { return this.p; }
  getPath() { return this.p; }
  getParentFile() { return new DiskFile(path.dirname(this.p)); }
  toString() { return this.p; }
}

const SETUP_AGENTS = ["# Convertigo Vibe Workspace", "", "- For Convertigo tasks, use the `convertigo-vibe-generalist` skill.",
  "- Do not edit generated Convertigo artifacts; mutate source objects through MCP tools.", ""].join("\n");

test("a Studio Vibe home gets the rule once, after what _setupVibe wrote and before the compaction rules, after a second sync too", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tigo-role-rule-"));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  try {
    withGlobals({
      File: DiskFile,
      filePath: (file) => String(file && file.p ? file.p : file),
      readTextFile: (file) => (fs.existsSync(String(file)) ? fs.readFileSync(String(file), "utf8") : ""),
      writeTextFile: (file, text) => fs.writeFileSync(String(file), String(text)),
      projectDirectoryByName: (name) => (name === "lib_ConvertigoMCP" ? new DiskFile(tmp) : null),
      installVibePlanSyncHook: () => "unchanged",
      callLocalSequence: () => {
        fs.writeFileSync(path.join(home, "AGENTS.md"), SETUP_AGENTS);
        return { document: { setupVibeResult: { skillStatus: "unchanged", agentsStatus: "updated", configStatus: "unchanged",
          resolvedVibeHome: home, skillPath: "" } } };
      }
    }, () => {
      const sync = () => {
        const report = setupVibeFromMcpProject({}, new DiskFile(home), "http://localhost:18096/convertigo/api/mcp");
        assert.equal(report.ok, true, report.error);
        return fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
      };
      const first = sync();
      assert.equal(copies(first), 1, first);
      assert.ok(first.indexOf(LEAD) > first.indexOf("mutate source objects through MCP tools"), first);
      assert.ok(first.indexOf(LEAD) < first.indexOf(VIBE_COMPACTION_RULES_HEADING), first);
      assert.equal(sync(), first, "a second sync changes nothing");
      assert.equal(ensureVibeStudioRoleRule(new DiskFile(home)), "unchanged");
      assert.equal(ensureVibeStudioRoleRule(new DiskFile("/nowhere")), "missing");
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
