// Vibe's bash tool refuses an interpreter run alone (denylist_standalone of vibe/core/tools/builtins/bash.py), so
// `echo ... | python3` is refused while `python3 -c '...'` and `python3 file.py` run. The agents that have that shell are
// told how to call Python, once: a No Code session under sandboxed-shell or full, a Studio home and a Flow facade home.
// A No Code session under mcp-only or files, Codex, and a read-only Studio (no shell) do not get the rule.
// node --test tests/vibe_shell_python_rule.test.js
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

const SENTENCE = "In the shell, give `python3` its code as an argument (`python3 -c '...'`) or a file (`python3 file.py`): Vibe refuses a bare `python3`, so never pipe code into it.";
const LEGACY = "http://localhost:18096/convertigo/api/mcp";
const FLOW = "http://localhost:18096/convertigo/api/flow-mcp";
const noCode = { userId: "person@example.invalid", conversationId: "agent-1", agentProfile: "nocode" };
const copies = (text) => String(text).split(SENTENCE).length - 1;

// Runs with globals of the Bridge replaced, then puts them back.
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

// The engine's No Code policy, confined (Landlock 1) unless landlockAbi says otherwise.
function withEngine(policy, run, extra = {}) {
  return withGlobals({
    confinedPythonPath: () => "",
    serverUsesUserGatewayKeys: () => extra.userKeys === true,
    agentSandbox: () => ({ describe: () => JSON.stringify({ policy, effective: policy, landlockAbi: extra.landlockAbi === undefined ? 1 : extra.landlockAbi, helper: "/usr/local/bin/c8o-agent-sandbox" }) })
  }, run);
}

const readOnly = (run) => withGlobals({ studioWriteConfirmMode: () => "readonly" }, run);

test("the rule gives python3 its code as an argument or a file, in one short line", () => {
  assert.equal(VIBE_SHELL_PYTHON_RULE, "- " + SENTENCE);
  assert.ok(VIBE_SHELL_PYTHON_RULE.length < 200, "sent with every request: keep it short");
  assert.doesNotMatch(VIBE_SHELL_PYTHON_RULE, /\n/);
});

test("a No Code Vibe session has the rule under sandboxed-shell and full, not under mcp-only or files", () => {
  for (const policy of ["sandboxed-shell", "full"]) {
    const instructions = withEngine(policy, () => agentSkillInstructions("vibe", "nocode", noCode));
    assert.equal(instructions.split("\n").filter((line) => line === SENTENCE).length, 1, policy + ":\n" + instructions);
  }
  for (const policy of ["mcp-only", "files"]) {
    const instructions = withEngine(policy, () => agentSkillInstructions("vibe", "nocode", noCode));
    assert.equal(copies(instructions), 0, policy);
    assert.doesNotMatch(instructions, /bare `python3`/, policy);
  }
  // sandboxed-shell becomes files with per-user keys, mcp-only where the kernel cannot confine: no shell either way
  assert.equal(copies(withEngine("sandboxed-shell", () => agentSkillInstructions("vibe", "nocode", noCode), { userKeys: true })), 0, "per-user keys");
  assert.equal(copies(withEngine("sandboxed-shell", () => agentSkillInstructions("vibe", "nocode", noCode), { landlockAbi: 0 })), 0, "no Landlock");
  // Codex and Claude Code have their own shells, without this guard
  assert.equal(withEngine("sandboxed-shell", () => noCodeShellPythonRule("codex", noCode)), "", "Codex");
  assert.equal(withEngine("sandboxed-shell", () => noCodeShellPythonRule("claude", noCode)), "", "Claude Code");
  // a home written outside a session names no policy
  assert.equal(copies(withEngine("sandboxed-shell", () => agentSkillInstructions("vibe", "nocode"))), 0, "no options");
  assert.doesNotMatch(withEngine("mcp-only", () => agentSkillInstructions("vibe", "nocode", noCode)), /\n\n/, "no empty line left by an absent rule");
});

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

// The AGENTS.md lib_ConvertigoMCP._setupVibe writes, again at each setup (writeManagedFile, as the Bridge added to it).
const SETUP_AGENTS = ["# Convertigo Vibe Workspace", "", "- For Convertigo tasks, use the `convertigo-vibe-generalist` skill.",
  "- Do not edit generated Convertigo artifacts; mutate source objects through MCP tools.", ""].join("\n");

// setupVibeFromMcpProject on a home of a temporary folder; sync() answers the AGENTS.md it leaves.
function syncStudioHome(run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shell-python-rule-"));
  const home = path.join(tmp, "home");
  fs.mkdirSync(home);
  try {
    return withGlobals({
      File: DiskFile,
      filePath: (file) => String(file && file.p ? file.p : file),
      readTextFile: (file) => (fs.existsSync(String(file)) ? fs.readFileSync(String(file), "utf8") : ""),
      writeTextFile: (file, text) => fs.writeFileSync(String(file), String(text)),
      projectDirectoryByName: (name) => (name === "lib_ConvertigoMCP" ? new DiskFile(tmp) : null),
      installVibePlanSyncHook: () => "unchanged",
      callLocalSequence: (project, sequence) => {
        assert.equal(project + "." + sequence, "lib_ConvertigoMCP._setupVibe");
        fs.writeFileSync(path.join(home, "AGENTS.md"), SETUP_AGENTS);
        return { document: { setupVibeResult: { skillStatus: "unchanged", agentsStatus: "updated", configStatus: "unchanged",
          resolvedVibeHome: home, skillPath: "" } } };
      }
    }, () => run(() => {
      const report = setupVibeFromMcpProject({}, new DiskFile(home), LEGACY);
      assert.equal(report.ok, true, report.error);
      return fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    }));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("a Studio home has the rule once, after what _setupVibe wrote and before the compaction rules, after a second sync too", () => {
  syncStudioHome((sync) => {
    const first = sync();
    assert.equal(copies(first), 1, first);
    const lines = first.split("\n");
    assert.ok(lines.includes(VIBE_SHELL_PYTHON_RULE), first);
    assert.ok(first.indexOf(SENTENCE) > first.indexOf("mutate source objects through MCP tools"), first);
    assert.ok(first.indexOf(SENTENCE) < first.indexOf(VIBE_COMPACTION_RULES_HEADING), first);
    assert.equal(sync(), first, "a second sync changes nothing");
    // the sections the Bridge adds after it keep the rule where it is
    const profile = mergeVibeEditProfileAgents(first, vibeEditProfileSection("yaml", [{ name: "Bonjour", dir: "/ws/Bonjour" }], false, "/ws"));
    assert.equal(copies(profile), 1);
    assert.equal(syncVibeStudioShellRule(new DiskFile("/nowhere"), {}), "missing");
  });
});

test("a read-only Studio, which has no shell, goes without the rule, and gets it back when it writes again", () => {
  syncStudioHome((sync) => {
    const writing = sync();
    assert.equal(copies(writing), 1);
    const locked = readOnly(() => sync());
    assert.equal(copies(locked), 0, locked);
    assert.doesNotMatch(locked, /\n\n\n/);
    assert.equal(sync(), writing);
  });
});

test("a Flow facade home has the rule once, but while the Studio is read only", () => {
  const facade = vibeFlowFacadeAgents(FLOW, {});
  assert.equal(copies(facade), 1, facade);
  assert.ok(facade.indexOf(SENTENCE) < facade.indexOf("## After a context compaction (Convertigo Flow)"));
  const locked = readOnly(() => vibeFlowFacadeAgents(FLOW, {}));
  assert.equal(copies(locked), 0);
  assert.equal(locked, facade.replace(VIBE_SHELL_PYTHON_RULE + "\n", ""), "nothing else changes");
  assert.equal(copies(vibeFlowFacadeAgents(FLOW)), 1, "without options, as before");
});
