// One Playwright rule per Vibe home: a Studio home has it as the last line of the AGENTS.md of
// lib_ConvertigoMCP._setupVibe, or the Bridge adds that line when an older lib_ConvertigoMCP did not write it; the
// sections the Bridge adds on top of it (the yaml edit profile, with or without c8o, the c8o of a Low Code session or of
// a Flow conversation) never repeat it, and a home whose AGENTS.md the Bridge writes alone (the Flow facade) has it once.
// node --test tests/vibe_playwright_rule_once.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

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
  apply() {
    return javaProxy;
  },
  construct() {
    return javaProxy;
  }
});
global.Packages = javaProxy;
global.context = javaProxy;
global.request = javaProxy;
global.log = javaProxy;
global.C8O = { agentBridge: {} };

const root = path.resolve(__dirname, "..");
vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), { filename: "agent_bridge_common.js" });

const LEGACY = "http://localhost:18096/convertigo/api/mcp";
const FLOW = "http://localhost:18096/convertigo/api/flow-mcp";
const CALL = "`tools.mcp_playwright.browser_navigate(";
const copies = (text) => String(text).split(CALL).length - 1;
const ruleLine = (text) => String(text).split("\n").find((line) => line.includes(CALL));
// the line lib_ConvertigoMCP._setupVibe writes (js/setup_vibe.js PLAYWRIGHT_TOOLS_RULE), whose test there checks the same
// SHA-256: a change on either side breaks one of the two tests until both are changed together
const LINE_SHA256 = "2e475faaf704035eae3b438f18e1cd950df1dd6dae692a0d1c3df85e8b6bd004";

// A java.io.File on the real disk of a temporary folder.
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

const saved = { File, readTextFile, writeTextFile, projectDirectoryByName, callLocalSequence, installVibePlanSyncHook, filePath };

// The AGENTS.md _setupVibe writes: a recent lib_ConvertigoMCP ends it with the rule, an older one does not.
function setupAgents(recent) {
  return ["# Convertigo Vibe Workspace", "", "- For Convertigo tasks, use the `convertigo-vibe-generalist` skill.",
    "- Do not edit generated Convertigo artifacts; mutate source objects through MCP tools."]
    .concat(recent ? [vibeStudioPlaywrightRule()] : []).concat([""]).join("\n");
}

// setupVibeFromMcpProject on a home of a temporary folder, its _setupVibe answered as the engine does.
function syncStudioHome(recent, run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "playwright-rule-"));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  File = DiskFile;
  filePath = (file) => String(file && file.p ? file.p : file);
  readTextFile = (file) => (fs.existsSync(String(file)) ? fs.readFileSync(String(file), "utf8") : "");
  writeTextFile = (file, text) => fs.writeFileSync(String(file), String(text));
  projectDirectoryByName = (name) => (name === "lib_ConvertigoMCP" ? new DiskFile(tmp) : null);
  installVibePlanSyncHook = () => "unchanged";
  callLocalSequence = (project, sequence) => {
    assert.equal(project + "." + sequence, "lib_ConvertigoMCP._setupVibe");
    // it writes the whole AGENTS.md again, as writeManagedFile does when the Bridge has added its sections
    fs.writeFileSync(path.join(home, "AGENTS.md"), setupAgents(recent));
    return { document: { setupVibeResult: { skillStatus: "unchanged", agentsStatus: "updated", configStatus: "unchanged",
      resolvedVibeHome: home, skillPath: "" } } };
  };
  try {
    const sync = () => {
      const report = setupVibeFromMcpProject({}, new DiskFile(home), LEGACY);
      assert.equal(report.ok, true, report.error);
      return fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    };
    sync.home = home;
    return run(sync);
  } finally {
    Object.assign(globalThis, saved);
  }
}

const PROJECTS = [{ name: "Bonjour", dir: "/ws/Bonjour" }];
// the sections the Bridge adds after _setupVibe, as syncVibeFlowCli and syncVibeEditProfile merge them
const HOMES = {
  "mcp profile": (text) => text,
  "yaml profile": (text) => mergeVibeEditProfileAgents(text, vibeEditProfileSection("yaml", PROJECTS, false, "/ws")),
  "yaml profile with c8o": (text) => mergeVibeEditProfileAgents(text, vibeEditProfileSection("yaml", PROJECTS, true, "/ws")),
  "Low Code session with the Flow c8o": (text) => mergeVibeFlowCliSection(text, true, false),
  "mcp profile with the Flow pack routing": (text) => mergeVibeStudioRouting(text, true),
  "Flow conversation with the Flow c8o": (text) => mergeVibeFlowCliSection(text, true, true)
};

for (const recent of [true, false]) {
  const mcp = recent ? "a lib_ConvertigoMCP that writes the rule" : "an older lib_ConvertigoMCP";
  test("with " + mcp + ", every Studio home has the Playwright rule once, after a second sync too", () => {
    syncStudioHome(recent, (sync) => {
      for (const [name, sections] of Object.entries(HOMES)) {
        const first = sections(sync());
        assert.equal(copies(first), 1, name + ":\n" + first);
        // the home as the first sync left it, its sections included: the next _setupVibe writes it again
        fs.writeFileSync(path.join(sync.home, "AGENTS.md"), first);
        const second = sections(sync());
        assert.equal(second, first, name + ": a second sync changes nothing");
        // a lead-in for every profile: no browser-verify nor sub-agent where c8o hides them
        assert.equal(ruleLine(second), vibeStudioPlaywrightRule(), name);
        assert.doesNotMatch(ruleLine(second), /browser-verify|sub-agent/, name);
        // the line belongs to what _setupVibe wrote, before the sections and the compaction rules of the Bridge
        assert.ok(second.indexOf(CALL) < second.indexOf(VIBE_COMPACTION_RULES_HEADING), name);
      }
    });
  });
}

test("the line of a Studio home is the one lib_ConvertigoMCP writes, byte for byte", () => {
  assert.equal(crypto.createHash("sha256").update(vibeStudioPlaywrightRule()).digest("hex"), LINE_SHA256);
});

test("a home whose AGENTS.md the Bridge writes alone has the rule once", () => {
  assert.equal(copies(vibeFlowFacadeAgents(FLOW)), 1, "Flow facade");
});

test("the profile sections keep what is their own: c8o view in the foreground stays the c8o profile's", () => {
  assert.match(vibeEditProfileSection("yaml", PROJECTS, true, "/ws"), /`c8o view` itself waits until the viewer is ready, up to about 95 s: run it in the foreground/);
  assert.doesNotMatch(vibeEditProfileSection("yaml", PROJECTS, false, "/ws"), /`c8o view`/);
});
