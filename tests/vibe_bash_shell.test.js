// The shell of the Vibe `bash` tool in a Studio home: /bin/bash in the [tools.bash] table of config.toml, outside
// Windows, so that a script written for bash does not run under zsh (« == not found »). A shell already set is kept,
// and a home without that table is left as it is.
// node --test tests/vibe_bash_shell.test.js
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
tigoVibeServers = () => [];
vibePlaywrightServer = () => null;

const LEGACY = "http://localhost:18080/convertigo/api/mcp";
const SHELL = 'shell = "/bin/bash"';

// A java.io.File on the real disk; `executable` lists the paths canExecute answers true for.
const executable = new Set();
class DiskFile {
  constructor(parent, child) {
    const base = parent instanceof DiskFile ? parent.p : String(parent);
    this.p = child === undefined ? base : path.join(base, String(child));
  }
  isFile() { return fs.existsSync(this.p) && fs.statSync(this.p).isFile(); }
  isDirectory() { return fs.existsSync(this.p) && fs.statSync(this.p).isDirectory(); }
  exists() { return fs.existsSync(this.p); }
  getName() { return path.basename(this.p); }
  getPath() { return this.p; }
  canExecute() { return executable.has(this.p); }
  toString() { return this.p; }
}

// A Studio home (Legacy setup, c8o, Flow pack and edit profile replaced) whose config.toml is `config`, on an OS.
function studioHome(config, osName, run) {
  const saved = { File, System, readTextFile, writeTextFile, setupVibeFromMcpProject, syncVibeFlowCli, syncVibeFlowPack,
    syncVibeEditProfile, setupVibeFlowFacadeHome, vibeFlowFacade };
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-bash-shell-"));
  fs.writeFileSync(path.join(home, "config.toml"), config);
  const report = () => ({ ok: true, copied: [], generated: [], reused: [], warnings: [] });
  File = DiskFile;
  System = { getProperty: (name) => (name === "os.name" ? osName : null), getenv: () => "" };
  readTextFile = (file) => fs.readFileSync(String(file), "utf8");
  writeTextFile = (file, text) => fs.writeFileSync(String(file), String(text));
  setupVibeFromMcpProject = () => report();
  setupVibeFlowFacadeHome = () => report();
  syncVibeFlowCli = (_options, _home, _endpoint, current) => current;
  syncVibeFlowPack = (_options, _home, _endpoint, current) => current;
  syncVibeEditProfile = (_options, _home, current) => current;
  executable.add("/bin/bash");
  try {
    return run(home, () => fs.readFileSync(path.join(home, "config.toml"), "utf8"));
  } finally {
    executable.clear();
    Object.assign(globalThis, saved);
  }
}

test("the [tools.bash] table gets shell = /bin/bash; a shell already set and other tables are left alone", () => {
  const bash = '[tools.bash]\npermission = "always"\n';
  assert.equal(mergeVibeBashShell(bash, "/bin/bash"), '[tools.bash]\n' + SHELL + '\npermission = "always"\n');
  assert.equal(mergeVibeBashShell('[tools."bash"]\npermission = "always"\n', "/bin/bash"),
    '[tools."bash"]\n' + SHELL + '\npermission = "always"\n');
  // idempotent, and a shell chosen by hand stays
  const merged = mergeVibeBashShell(bash, "/bin/bash");
  assert.equal(mergeVibeBashShell(merged, "/bin/bash"), merged);
  const zsh = '[tools.bash]\nshell = "/bin/zsh"\npermission = "always"\n';
  assert.equal(mergeVibeBashShell(zsh, "/bin/bash"), zsh);
  // a `shell` of another table is not the one of [tools.bash]
  const other = 'a = 1\n\n[tools.bash]\npermission = "always"\n\n[tools.grep]\nshell = "x"\n';
  assert.equal(mergeVibeBashShell(other, "/bin/bash"),
    'a = 1\n\n[tools.bash]\n' + SHELL + '\npermission = "always"\n\n[tools.grep]\nshell = "x"\n');
  // without the table nothing is added (the setup writes it with its permission); [tools.bash_x] is another tool, and
  // another spelling of the table is not declared a second time
  for (const text of ['a = 1\n', '[tools.bash_x]\nb = 2\n', '', '[tools]\nbash = { permission = "always" }\n']) {
    assert.equal(mergeVibeBashShell(text, "/bin/bash"), text);
  }
  // no shell to set (Windows): the text as it is, line ends normalized as the other merges
  assert.equal(mergeVibeBashShell(bash, ""), bash);
  assert.equal(mergeVibeBashShell('[tools.bash]\r\npermission = "always"\r\n', ""), bash);
});

test("a Studio Vibe home gets /bin/bash outside Windows, once; Windows keeps the choice of Vibe", () => {
  const config = 'active_model = "m"\n\n[tools.bash]\npermission = "always"\n';
  studioHome(config, "Mac OS X", (home, read) => {
    const report = installAgentSkills({ userId: "studio", mcpEndpoint: LEGACY }, "vibe", home);
    assert.equal(report.ok, true);
    assert.equal(read(), 'active_model = "m"\n\n[tools.bash]\n' + SHELL + '\npermission = "always"\n');
    assert.deepEqual(report.generated, ["config.toml (bash shell)"]);
    const again = installAgentSkills({ userId: "studio", mcpEndpoint: LEGACY }, "vibe", home);
    assert.deepEqual(again.generated, [], "nothing to write a second time");
  });
  // the Flow facade home too
  studioHome(config, "Linux", (home, read) => {
    vibeFlowFacade = () => true;
    installAgentSkills({ agentProfile: "flow", userId: "studio", mcpEndpoint: LEGACY }, "vibe", home);
    assert.match(read(), /\[tools\.bash\]\nshell = "\/bin\/bash"\n/);
  });
  studioHome(config, "Windows 11", (home, read) => {
    const report = installAgentSkills({ userId: "studio", mcpEndpoint: LEGACY }, "vibe", home);
    assert.equal(read(), config);
    assert.deepEqual(report.generated, []);
  });
  // no executable /bin/bash: nothing written
  studioHome(config, "Linux", (home, read) => {
    executable.clear();
    installAgentSkills({ userId: "studio", mcpEndpoint: LEGACY }, "vibe", home);
    assert.equal(read(), config);
  });
  // a dry run writes nothing
  studioHome(config, "Mac OS X", (home, read) => {
    installAgentSkills({ userId: "studio", mcpEndpoint: LEGACY, dryRun: true }, "vibe", home);
    assert.equal(read(), config);
  });
});
