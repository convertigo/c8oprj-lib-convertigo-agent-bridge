// The folder an agent works in (agentWorkingDirectory): the folder of the selected project, wherever the engine has
// it (a project imported from Git is not under the workspace), else the projects folder of the engine; a folder the
// caller gives other than the workspace root is kept. The workspace root stays the base of the temporary folders.
// node --test tests/agent_working_directory.test.js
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

// A java.io.File on the real disk.
class DiskFile {
  constructor(parent, child) {
    const base = parent instanceof DiskFile ? parent.p : String(parent);
    this.p = child === undefined ? base : path.join(base, String(child));
  }
  isAbsolute() { return path.isAbsolute(this.p); }
  isDirectory() { return fs.existsSync(this.p) && fs.statSync(this.p).isDirectory(); }
  getCanonicalPath() { return fs.existsSync(this.p) ? fs.realpathSync(this.p) : path.resolve(this.p); }
  getParentFile() { return new DiskFile(path.dirname(this.p)); }
  toString() { return this.p; }
}

test("an agent works in the folder of its selected project, else in the projects folder", () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-workdir-")));
  const workspace = path.join(tmp, "workspace");
  const studio = path.join(workspace, ".metadata/.plugins/com.twinsoft.convertigo.studio");
  const imported = path.join(studio, "git/CliDemo_main");
  const chosen = path.join(tmp, "chosen");
  for (const dir of [studio, imported, chosen]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const saved = { File, projectDirectoryByName, engineProjectsPath };
  File = DiskFile;
  projectDirectoryByName = (name) => (name === "CliDemo" ? new DiskFile(imported) : null);
  engineProjectsPath = () => workspace;
  try {
    // the selected project, imported from Git: its folder, not the Studio's own folder the Assistant gives
    assert.equal(agentWorkingDirectory({ cwd: studio, projectName: "CliDemo" }, studio), imported);
    assert.equal(agentWorkingDirectory({ projectName: "CliDemo" }, studio), imported);
    // no selected project, or one without a folder: the projects folder
    assert.equal(agentWorkingDirectory({ cwd: studio }, studio), workspace);
    assert.equal(agentWorkingDirectory({ projectName: "Unknown" }, studio), workspace);
    // a folder the caller chose is kept
    assert.equal(agentWorkingDirectory({ cwd: chosen, projectName: "CliDemo" }, studio), chosen);
    // without a projects folder: the folder given, as before
    engineProjectsPath = () => "";
    assert.equal(agentWorkingDirectory({ cwd: studio }, studio), studio);
  } finally {
    File = saved.File;
    projectDirectoryByName = saved.projectDirectoryByName;
    engineProjectsPath = saved.engineProjectsPath;
  }
});

// Where the folder is used: the process and the agent's session (Vibe, Codex); the temporary folders keep their base,
// the workspace root (entry.cwd), as the folder the Vibe guard names for the captures (vibePlaywrightFilesDir).
test("the process and the session of Vibe and Codex start in it; the temporary folders keep their base", () => {
  const common = fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8");
  const vibe = fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8");
  const codex = fs.readFileSync(path.join(root, "js/agent_bridge_codex.js"), "utf8");
  assert.match(common, /pb\.directory\(new File\(entry\.workDir \|\| entry\.cwd\)\);/);
  assert.match(common, /entry\.agentTempDir = agentTempDir\(entry\.cwd, /);
  assert.match(vibe, /entry\.workDir = noCodeSandbox !== null \? cwd : agentWorkingDirectory\(options, setup\.setup\.workspaceRoot\);/);
  // a conversation brought back: session/resume or session/load (vibeRestoreSession) in the same folder
  assert.equal(vibe.split("vibeRestoreSession(entry, previousSessionId, entry.workDir, ").length, 2);
  assert.match(vibe, /acpRequest\(entry, method, \{ sessionId: sessionId, cwd: cwd, mcpServers: mcpServers \}, timeoutMs\)/);
  assert.equal(vibe.split('"session/new", {\n          cwd: entry.workDir,').length, 2);
  assert.match(codex, /entry\.workDir = agentWorkingDirectory\(options, setup\.setup\.workspaceRoot\);/);
  assert.equal(codex.split("cwd: entry.workDir || entry.cwd,").length, 3);
  assert.match(codex, /command\.push\(entry\.workDir \|\| entry\.cwd\);/);
});
