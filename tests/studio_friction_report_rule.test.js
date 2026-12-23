// Studio agents never filed a friction with report-create: all 126 agent_friction feedbacks since October came from No
// Code, whose instructions ask for it (feedback triage 22/12, lot H). Every Studio home now has one lean line: Codex,
// Vibe (after what _setupVibe wrote), the stream-json runtime, Flow (Vibe facade and stream-json). No Code homes keep
// their own rule (tigoRoleRule) and do not get this one.
// node --test tests/studio_friction_report_rule.test.js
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

const LINE = "When the Convertigo MCP lists `report-create`, file with it each friction you had to work around";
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

test("the line is lean, names the tool and keeps secrets out", () => {
  assert.ok(STUDIO_FRICTION_REPORT_RULE.length < 300, String(STUDIO_FRICTION_REPORT_RULE.length));
  assert.match(STUDIO_FRICTION_REPORT_RULE, /a missing tool or guide, a misleading answer or error, a dead end/);
  assert.match(STUDIO_FRICTION_REPORT_RULE, /never put a secret or customer data in it\.$/);
});

test("every Studio instruction file has it once, no No Code one", () => {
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


test("a Studio Vibe home gets it once with the other Bridge rules, before the role rule, after a second sync too", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "studio-friction-rule-"));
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
      for (const rule of vibeStudioBridgeRules()) {
        assert.equal(first.split(rule).length - 1, 1, rule);
      }
      assert.ok(first.indexOf(LINE) < first.indexOf("You are Tigo, Convertigo's assistant:"), first);
      assert.equal(sync(), first, "a second sync changes nothing");
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
