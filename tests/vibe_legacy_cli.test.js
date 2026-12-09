// Legacy Convertigo by the c8o command of lib_ConvertigoMCP instead of the `Convertigo` MCP tools (legacyCliMode): a Vibe
// Studio conversation of the yaml edit profile, with the command of the loaded lib_ConvertigoMCP and a Node to run it.
// Its home has c8o.json (the Convertigo MCP endpoint and the conversation's headers, never a token), bin/c8o, the
// convertigo-legacy-cli skill as the MCP serves it, that skill alone in enabled_skills, the Convertigo tools hidden and
// the c8o section of the profile; -Dconvertigo.agent.legacyCli=false, another profile or a missing command keep the MCP
// tools. The Flow c8o shares the paths of c8o.json and bin/c8o, never a home.
// node --test tests/vibe_legacy_cli.test.js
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
// an engine without Flow: no Flow pack, no Flow c8o (as the legacy Bonjour workspace)
flowCapabilityAvailability = () => ({ available: false });
studioReadOnly = () => false;
studioWriteConfirmMode = () => "off";

const LEGACY = "http://localhost:18096/convertigo/api/mcp";
const SKILL = "---\nname: convertigo-legacy-cli\ndescription: Legacy projects with c8o.\n---\n\n# Convertigo legacy projects with c8o\n";
// a Studio conversation with a home of its own (its viewer port) in the yaml profile
const yaml = (extra) => Object.assign({ userId: "studio", conversationId: "agent-1", viewerDebugPort: 45991, projectId: "Bonjour",
  mcpEndpoint: LEGACY, editProfile: "yaml" }, extra || {});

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
  canExecute() { try { fs.accessSync(this.p, fs.constants.X_OK); return true; } catch (e) { return false; } }
  setExecutable() { fs.chmodSync(this.p, 0o755); return true; }
  // as java.io.File: a folder that still holds a file is not deleted (a file the test "deleted" is only renamed)
  delete() {
    if (this.isDirectory() && fs.readdirSync(this.p).some((n) => !n.endsWith(".removed-by-test"))) return false;
    fs.renameSync(this.p, this.p + ".removed-by-test");
    return true;
  }
  toString() { return this.p; }
}
DiskFile.pathSeparator = ":";
DiskFile.separator = "/";

const saved = { File, legacyCliScript, flowCliNode, readTextFile, writeTextFile, writeManagedTextFile, ensureDirectory,
  deleteDirectoryTree, callLocalSequence, projectDirectoryByName, filePath, System };

// The Legacy c8o of a lib_ConvertigoMCP and a Node; the skill served by mcp_resources_read, nested as the XML round trip
// gives it; the disk helpers on the DiskFile above.
function withCli(available, run, skill) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-cli-"));
  fs.mkdirSync(path.join(tmp, "lib_ConvertigoMCP/cli"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "lib_ConvertigoMCP/cli/c8o.mjs"), '#!/usr/bin/env node\n\nconst VERSION = "0.1.0";\n');
  fs.mkdirSync(path.join(tmp, "Bonjour"), { recursive: true });
  const calls = [];
  File = DiskFile;
  legacyCliScript = () => (available ? new DiskFile(path.join(tmp, "lib_ConvertigoMCP/cli/c8o.mjs")) : null);
  flowCliNode = () => (available ? "/usr/local/bin/node" : "");
  projectDirectoryByName = (name) => (name === "Bonjour" || name === "lib_ConvertigoMCP" ? new DiskFile(path.join(tmp, name)) : null);
  filePath = (file) => String(file && file.p ? file.p : file);
  readTextFile = (file) => (fs.existsSync(String(file)) ? fs.readFileSync(String(file), "utf8") : "");
  writeTextFile = (file, text) => { fs.mkdirSync(path.dirname(String(file)), { recursive: true }); fs.writeFileSync(String(file), String(text)); };
  writeManagedTextFile = (file, text) => {
    const before = readTextFile(file);
    if (before === String(text)) return { status: "unchanged" };
    writeTextFile(file, text);
    return { status: before.length ? "updated" : "created" };
  };
  ensureDirectory = (dir) => fs.mkdirSync(String(dir), { recursive: true });
  deleteDirectoryTree = (dir, removed) => { fs.renameSync(String(dir), String(dir) + ".removed-by-test"); removed.push(String(dir)); };
  callLocalSequence = (project, sequence, variables) => {
    calls.push([project, sequence, variables && variables.uri]);
    return { document: { result: { contents: { uri: variables.uri, mimeType: "text/markdown", text: skill === undefined ? SKILL : skill } } } };
  };
  try {
    return run(tmp, calls);
  } finally {
    Object.assign(globalThis, saved);
  }
}

const report = () => ({ ok: true, copied: [], reused: [], generated: [] });
// the Studio chain after lib_ConvertigoMCP._setupVibe: the Flow c8o, the Legacy c8o, then the edit profile
const syncHome = (options, home) => syncVibeEditProfile(options, new DiskFile(home),
  syncVibeLegacyCli(options, new DiskFile(home), LEGACY, syncVibeFlowCli(options, new DiskFile(home), LEGACY, report())));

function setupHome(tmp) {
  const home = path.join(tmp, "home");
  fs.mkdirSync(path.join(home, "skills/convertigo-vibe-generalist"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), 'enabled_skills = ["convertigo-vibe-generalist"]\n\n[[mcp_servers]]\nname = "Convertigo"\n\n[tools.write_file]\npermission = "always"\n\n[tools.edit]\npermission = "always"\n');
  fs.writeFileSync(path.join(home, "AGENTS.md"), "# Convertigo Vibe Workspace\n\n- Use the `Convertigo` MCP server.\n\n## After a context compaction (Convertigo)\n\n- Reload.\n");
  return home;
}

test("a Vibe Studio conversation of the yaml profile gets the Legacy c8o when lib_ConvertigoMCP and a Node have it", () => {
  withCli(true, () => {
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), true);
    // the Flow endpoint of the same engine leads to the same Convertigo MCP
    assert.equal(legacyCliMode("vibe", LEGACY.replace("/api/mcp", "/api/flow-mcp"), yaml()), true);
    // Codex and Claude too (tests/codex_legacy_cli.test.js, tests/claude_legacy_cli.test.js); no other agent
    assert.equal(legacyCliMode("codex", LEGACY, yaml()), true);
    assert.equal(legacyCliMode("claude", LEGACY, yaml()), true);
    assert.equal(legacyCliMode("gemini", LEGACY, yaml()), false);
    // the default profile and html keep the MCP tools; so does a conversation without a home of its own
    assert.equal(legacyCliMode("vibe", LEGACY, yaml({ editProfile: "" })), false);
    assert.equal(legacyCliMode("vibe", LEGACY, yaml({ editProfile: "mcp" })), false);
    assert.equal(legacyCliMode("vibe", LEGACY, yaml({ viewerDebugPort: 0 })), false);
    assert.equal(legacyCliMode("vibe", "http://localhost:18096/convertigo/other", yaml()), false);
    // a read-only Studio
    studioReadOnly = () => true;
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false);
    studioReadOnly = () => false;
    // a server that keeps the MCP tools: -Dconvertigo.agent.legacyCli=false
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false);
    System = saved.System;
    // the Flow c8o is off in a profile: the two never share a home
    assert.equal(flowCliMode("vibe", LEGACY, yaml()), false);
  });
  withCli(false, () => assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false));
});

test("by default nothing changes: without the yaml profile, a c8o or a Node, the home keeps what _setupVibe wrote", () => {
  withCli(true, (tmp) => {
    // each condition alone keeps the MCP tools: no Node, then no c8o.mjs
    flowCliNode = () => "";
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false, "no Node");
    flowCliNode = () => "/usr/local/bin/node";
    const script = legacyCliScript;
    legacyCliScript = () => null;
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false, "no c8o.mjs");
    legacyCliScript = script;
    // a conversation of the default profile, with a c8o and a Node at hand: its home is left as it was
    const home = setupHome(tmp);
    const files = () => ({
      config: fs.readFileSync(path.join(home, "config.toml"), "utf8"),
      agents: fs.readFileSync(path.join(home, "AGENTS.md"), "utf8")
    });
    const before = files();
    for (const options of [yaml({ editProfile: "" }), yaml({ editProfile: "mcp" })]) {
      const out = syncHome(options, home);
      assert.equal(out.ok, true, out.error);
      assert.equal(out.legacyCli, false);
      for (const absent of ["c8o.json", "bin/c8o", "bin/c8o.cmd", "skills/convertigo-legacy-cli"]) {
        assert.equal(fs.existsSync(path.join(home, absent)), false, absent);
      }
      assert.deepEqual(files(), before);
    }
  });
});

test("a c8o without a version, or older than 0.1.0, keeps the MCP tools", () => {
  withCli(true, (tmp) => {
    legacyCliScript = saved.legacyCliScript;
    const script = path.join(tmp, "lib_ConvertigoMCP/cli/c8o.mjs");
    for (const [version, expected] of [["0.0.9", false], ["0.1.0", true], ["0.2.3", true]]) {
      fs.writeFileSync(script, '#!/usr/bin/env node\nimport { x } from "node:fs";\n\nconst VERSION = "' + version + '";\n');
      assert.equal(legacyCliMode("vibe", LEGACY, yaml()), expected, version);
    }
    fs.writeFileSync(script, "// no version\n");
    assert.equal(legacyCliMode("vibe", LEGACY, yaml()), false, "no version");
  });
});

test("c8o.json: the Convertigo MCP endpoint without a query, the headers of the conversation, the yaml profile, its project; never a token", () => {
  const config = JSON.parse(legacyCliConfig(LEGACY.replace("/api/mcp", "/api/flow-mcp") + "?toolsRevision=r1", yaml()));
  assert.equal(config.url, LEGACY);
  assert.deepEqual(config.headers, {
    "X-Convertigo-No-Log": "true",
    "X-Convertigo-Viewer-Debug-Port": "45991",
    "X-Convertigo-Conversation-Id": "agent-1",
    "X-Convertigo-Edit-Profile": "yaml"
  });
  assert.equal(config.project, "Bonjour");
  assert.equal(Object.keys(config).some((key) => /token/i.test(key)), false);
});

test("the skill is the one the MCP serves, found whatever the nesting of its answer", () => {
  assert.equal(findLegacyCliSkillText({ a: [{ b: "x" }, { text: SKILL }] }, 0), SKILL);
  assert.equal(findLegacyCliSkillText({ text: "---\nname: convertigo-vibe-generalist\n---\n" }, 0), null);
  assert.equal(findLegacyCliSkillText(null, 0), null);
});

test("the home gets c8o, its skill alone, the Convertigo tools hidden and the c8o section, and loses them with the switch", () => {
  withCli(true, (tmp, calls) => {
    const home = setupHome(tmp);
    const config = () => fs.readFileSync(path.join(home, "config.toml"), "utf8");
    const agents = () => fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    let out = syncHome(yaml(), home);
    assert.equal(out.ok, true, out.error);
    assert.equal(out.legacyCli, true);
    assert.equal(out.editProfile, "yaml");
    assert.deepEqual(calls[0], ["lib_ConvertigoMCP", "mcp_resources_read", "convertigo://skills/convertigo-legacy-cli"]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "c8o.json"), "utf8")).url, LEGACY);
    const launcher = fs.readFileSync(path.join(home, "bin/c8o"), "utf8");
    assert.match(launcher, /^#!\/bin\/sh\n# c8o of lib_ConvertigoMCP/);
    assert.match(launcher, /exec "\/usr\/local\/bin\/node" ".*lib_ConvertigoMCP\/cli\/c8o\.mjs" "\$@"/);
    assert.ok(fs.statSync(path.join(home, "bin/c8o")).mode & 0o100);
    assert.match(fs.readFileSync(path.join(home, "bin/c8o.cmd"), "utf8"), /lib_ConvertigoMCP\\?\/?cli/);
    assert.equal(fs.readFileSync(path.join(home, "skills/convertigo-legacy-cli/SKILL.md"), "utf8"), SKILL);
    assert.match(config(), /^enabled_skills = \["convertigo-legacy-cli"\]\ndisabled_tools = \["Convertigo_\*"\]\n/);
    // the profile's permission tables stay (the file tools write the project's files only)
    assert.match(config(), /\[tools\.write_file\]\npermission = "never"/);
    const section = agents().slice(agents().indexOf("## Conversation edit profile (A/B)"));
    assert.match(section, /with the `c8o` command/);
    assert.match(section, /`convertigo-legacy-cli` skill/);
    assert.match(section, /never print, copy or pass its token/);
    assert.match(section, /No sub-agent/);
    assert.doesNotMatch(section, /project-reload\(|requestable-execute|mobile-builder-open/);
    assert.ok(agents().indexOf("## Conversation edit profile (A/B)") < agents().indexOf("## After a context compaction (Convertigo)"));
    // the environment of the process: C8O_CONFIG and bin first on the PATH
    const env = applyFlowCliEnvironment({ PATH: "/usr/bin" }, home, "vibe", LEGACY, yaml());
    assert.equal(env.C8O_CONFIG, path.join(home, "c8o.json"));
    assert.equal(env.PATH, path.join(home, "bin") + ":/usr/bin");
    // an inherited C8O_URL (or another c8o variable read before c8o.json) would send the token elsewhere: emptied
    const inherited = applyFlowCliEnvironment({ PATH: "/usr/bin", C8O_URL: "http://elsewhere.invalid/convertigo/api/mcp", C8O_PROJECT: "Other" }, home, "vibe", LEGACY, yaml());
    for (const name of ["C8O_URL", "C8O_APP_URL", "C8O_BROWSER_URL", "C8O_HEADERS", "C8O_PROJECT", "C8O_TOKEN_FILE"]) assert.equal(inherited[name], "", name);
    // a second sync changes nothing
    const before = { config: config(), agents: agents() };
    out = syncHome(yaml(), home);
    assert.deepEqual(out.copied, []);
    assert.deepEqual(out.generated, []);
    assert.deepEqual({ config: config(), agents: agents() }, before);
    // the same conversation on a server that keeps the MCP tools: no c8o left, the generalist skill and the tools back
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    out = syncHome(yaml(), home);
    System = saved.System;
    assert.equal(out.ok, true, out.error);
    assert.equal(out.legacyCli, false);
    for (const gone of ["c8o.json", "bin/c8o", "bin/c8o.cmd", "bin", "skills/convertigo-legacy-cli"]) {
      assert.equal(fs.existsSync(path.join(home, gone)), false, gone);
    }
    assert.match(config(), /^enabled_skills = \["convertigo-vibe-generalist"\]\n\n\[\[mcp_servers\]\]/);
    assert.match(agents(), /through the MCP edit tools/);
    assert.doesNotMatch(agents(), /`c8o[ `]|convertigo-legacy-cli/);
  });
});

test("a missing skill fails the setup of the home instead of a c8o without its instructions", () => {
  withCli(true, (tmp) => {
    const home = setupHome(tmp);
    const out = syncVibeLegacyCli(yaml(), new DiskFile(home), LEGACY, report());
    assert.equal(out.ok, false);
    assert.match(out.error, /Missing skill: convertigo:\/\/skills\/convertigo-legacy-cli/);
  }, "---\nname: other\n---\n");
});

test("the tool policy of a yaml conversation says whether it has the Legacy c8o: getting or leaving it writes the home again", () => {
  withCli(true, () => {
    assert.match(vibeToolPolicy(yaml()), /^studio-edit-yaml-.*:c8o-v1$/);
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    assert.doesNotMatch(vibeToolPolicy(yaml()), /c8o/);
    System = saved.System;
    assert.equal(vibeToolPolicy(yaml({ editProfile: "" })), "");
  });
});
