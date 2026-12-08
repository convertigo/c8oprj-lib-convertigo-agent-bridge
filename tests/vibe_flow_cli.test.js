// Flow by the c8o command of lib_flow_mcp instead of the Flow MCP server, chosen by the Bridge with no setting
// (flowCliMode): a Vibe Studio conversation of the generalist profile, on an engine with the Flow pack, with the
// command of the loaded lib_flow_mcp and a Node to run it. Its home has c8o.json, bin/c8o, the convertigo-flow-cli
// skill and a section of AGENTS.md, and config.toml has no `convertigo-flow` server; anything else keeps the Flow MCP
// server, and the facade, No Code, a read-only Studio and the edit profiles are unchanged.
// node --test tests/vibe_flow_cli.test.js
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
flowMcpCatalogRevision = () => "rev123";
flowCapabilityAvailability = () => ({ available: true });

const LEGACY = "http://localhost:18080/convertigo/api/mcp";
const FLOW = "http://localhost:18080/convertigo/api/flow-mcp";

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

// The functions withCli replaces, as the Bridge defines them.
const saved = { File, flowCliScript, flowCliNode, readTextFile, writeTextFile, writeManagedTextFile, ensureDirectory,
  deleteDirectoryTree, flowSkillSourceFile };

// The Flow CLI of a lib_flow_mcp and a Node, as flowCliMode needs them; the disk helpers on the DiskFile above.
function withCli(available, run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "flow-cli-"));
  fs.mkdirSync(path.join(tmp, "lib_flow_mcp/cli"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "lib_flow_mcp/cli/c8o.mjs"), "// c8o\n");
  fs.mkdirSync(path.join(tmp, "skill"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "skill/SKILL.md"), "---\nname: convertigo-flow-cli\n---\n# c8o\n");
  File = DiskFile;
  flowCliScript = () => (available ? new DiskFile(path.join(tmp, "lib_flow_mcp/cli/c8o.mjs")) : null);
  flowCliNode = () => (available ? "/usr/local/bin/node" : "");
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
  flowSkillSourceFile = () => new DiskFile(path.join(tmp, "skill/SKILL.md"));
  try {
    return run(tmp);
  } finally {
    Object.assign(globalThis, saved);
  }
}

// The text writeLocalVibeConfig would write, without touching the disk.
function vibeConfig(endpoint, options) {
  const saved = { writeTextFile, ensureDirectory };
  let written = "";
  writeTextFile = (file, text) => {
    if (/\[\[mcp_servers\]\]/.test(String(text))) {
      written = String(text);
    }
  };
  ensureDirectory = () => {};
  try {
    writeLocalVibeConfig("/managed/vibe-home", endpoint, "glm-5-3", options || {});
  } finally {
    Object.assign(globalThis, saved);
  }
  return written;
}

const serverNames = (config) => [...String(config).matchAll(/^\[\[mcp_servers\]\]\s*\nname = "([^"]+)"/gm)].map((m) => m[1]);

test("a Vibe Studio conversation gets c8o when the engine, lib_flow_mcp and a Node have it", () => {
  withCli(true, () => {
    assert.equal(flowCliMode("vibe", LEGACY, {}), true);
    assert.equal(flowCliMode("vibe", FLOW, {}), true);
    // Codex and Claude: the same home files, not on yet
    assert.equal(flowCliMode("codex", LEGACY, {}), false);
    assert.equal(flowCliMode("claude", LEGACY, {}), false);
    // a `flow` conversation gets it too, instead of its facade; No Code, a read-only Studio and the edit profiles keep
    // their homes
    assert.equal(flowCliMode("vibe", LEGACY, { agentProfile: "flow" }), true);
    assert.equal(vibeFlowFacade(LEGACY, { agentProfile: "flow" }), false);
    assert.equal(flowCliMode("vibe", LEGACY, { agentProfile: "nocode" }), false);
    const readOnly = studioReadOnly, editProfile = conversationEditProfile;
    studioReadOnly = () => true;
    assert.equal(flowCliMode("vibe", LEGACY, {}), false);
    studioReadOnly = readOnly;
    conversationEditProfile = () => "yaml";
    assert.equal(flowCliMode("vibe", LEGACY, {}), false);
    conversationEditProfile = editProfile;
    // an engine without Flow
    const availability = flowCapabilityAvailability;
    flowCapabilityAvailability = () => ({ available: false });
    assert.equal(flowCliMode("vibe", LEGACY, {}), false);
    flowCapabilityAvailability = availability;
    // a server that keeps the Flow MCP server: -Dconvertigo.agent.flowCli=false
    const system = System;
    System = { getProperty: (name) => (name === "convertigo.agent.flowCli" ? "false" : null), getenv: () => "" };
    assert.equal(flowCliMode("vibe", LEGACY, {}), false);
    assert.equal(vibeFlowFacade(LEGACY, { agentProfile: "flow" }), true);
    System = system;
  });
  // without the command or without a Node: the Flow MCP server, and the facade of a `flow` conversation
  withCli(false, () => {
    assert.equal(flowCliMode("vibe", LEGACY, {}), false);
    assert.equal(vibeFlowFacade(LEGACY, { agentProfile: "flow" }), true);
  });
});

test("with c8o, config.toml has no convertigo-flow server; without it, the Flow pack is unchanged", () => {
  withCli(true, () => {
    assert.equal(vibeExpectedFlowMcpUrl(LEGACY, {}), "");
    assert.deepEqual(serverNames(vibeConfig(LEGACY, {})), ["Convertigo"]);
  });
  withCli(false, () => {
    assert.match(vibeExpectedFlowMcpUrl(LEGACY, {}), /\/api\/flow-mcp\?toolsRevision=rev123$/);
    assert.deepEqual(serverNames(vibeConfig(LEGACY, {})), ["Convertigo", "convertigo-flow"]);
  });
});

test("c8o always gets the quiet request header", () => {
  const header = "X-Convertigo-No-Log";
  assert.equal(JSON.parse(flowCliConfig(LEGACY, {})).headers[header], "true");
  assert.equal(JSON.parse(flowCliConfig(LEGACY, { mcpNoLog: false })).headers[header], "true");
});

test("c8o.json: the Flow endpoint, the headers of the conversation and its project; never a token", () => {
  const config = JSON.parse(flowCliConfig(LEGACY, { viewerDebugPort: 9333, conversationId: "conv-1", projectName: "CliDemo" }));
  assert.equal(config.url, FLOW);
  assert.equal(config.headers["X-Convertigo-Viewer-Debug-Port"], "9333");
  assert.equal(config.project, "CliDemo");
  assert.equal(Object.keys(config).some((key) => /token/i.test(key)), false);
  assert.deepEqual(JSON.parse(flowCliConfig(LEGACY, {})).headers, { "X-Convertigo-No-Log": "true" });
});

test("c8o.json carries the reveal mode of the conversation, which its Vibe start passes to the setup", () => {
  assert.equal(JSON.parse(flowCliConfig(LEGACY, { agentRevealMode: true })).headers["X-Convertigo-Reveal-Mode"], "true");
  assert.equal(JSON.parse(flowCliConfig(LEGACY, { agentRevealMode: false })).headers["X-Convertigo-Reveal-Mode"], undefined);
  const vibe = fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8");
  const setup = vibe.slice(vibe.indexOf("C8O.agentBridge.vibeSetup({"), vibe.indexOf("startupPresenceOnly: true"));
  assert.match(setup, /agentRevealMode: revealModeEnabled\(options, null\)/);
});

test("the home gets c8o, its skill and its section, and loses them when the conversation has the Flow MCP server", () => {
  withCli(true, (tmp) => {
    const home = path.join(tmp, "home");
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, "config.toml"), 'enabled_skills = ["convertigo-vibe-generalist"]\n\n[[mcp_servers]]\nname = "Convertigo"\n');
    fs.writeFileSync(path.join(home, "AGENTS.md"), "# Convertigo Vibe Workspace\n\n## After a context compaction (Convertigo)\n\n- Reload.\n");
    let report = syncVibeFlowCli({}, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    assert.equal(report.ok, true, report.error);
    assert.equal(report.flowCli, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, "c8o.json"), "utf8")).url, FLOW);
    const launcher = fs.readFileSync(path.join(home, "bin/c8o"), "utf8");
    assert.match(launcher, /^#!\/bin\/sh\n/);
    assert.match(launcher, /exec "\/usr\/local\/bin\/node" ".*lib_flow_mcp\/cli\/c8o\.mjs" "\$@"/);
    assert.ok(fs.statSync(path.join(home, "bin/c8o")).mode & 0o100);
    assert.ok(fs.existsSync(path.join(home, "skills/convertigo-flow-cli/SKILL.md")));
    assert.match(fs.readFileSync(path.join(home, "config.toml"), "utf8"), /^enabled_skills = \["convertigo-vibe-generalist", "convertigo-flow-cli"\]/);
    const agents = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    assert.ok(agents.indexOf("## Convertigo Flow by the c8o command") > 0);
    assert.ok(agents.indexOf("## Convertigo Flow by the c8o command") < agents.indexOf("## After a context compaction (Convertigo)"));
    // a second sync changes nothing
    report = syncVibeFlowCli({}, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    assert.deepEqual(report.copied, []);
    assert.deepEqual(report.generated, []);
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), agents);
    // the environment of the process: C8O_CONFIG and bin first on the PATH
    const env = applyFlowCliEnvironment({ PATH: "/usr/bin" }, home, "vibe", LEGACY, {});
    assert.equal(env.C8O_CONFIG, path.join(home, "c8o.json"));
    assert.equal(env.PATH, path.join(home, "bin") + ":/usr/bin");
    assert.deepEqual(applyFlowCliEnvironment({ PATH: "/usr/bin" }, home, "codex", LEGACY, {}), { PATH: "/usr/bin" });
    // the same conversation on a server that keeps the Flow MCP server: no c8o left
    // a file of the agent's own in bin: the folder stays with it
    fs.writeFileSync(path.join(home, "bin", "mine"), "x");
    const system = System;
    System = { getProperty: (name) => (name === "convertigo.agent.flowCli" ? "false" : null), getenv: () => "" };
    report = syncVibeFlowCli({}, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    System = system;
    assert.equal(report.ok, true, report.error);
    assert.equal(report.flowCli, false);
    for (const gone of ["c8o.json", "bin/c8o", "bin/c8o.cmd", "skills/convertigo-flow-cli"]) {
      assert.equal(fs.existsSync(path.join(home, gone)), false, gone);
    }
    assert.equal(fs.readFileSync(path.join(home, "bin", "mine"), "utf8"), "x");
    assert.match(fs.readFileSync(path.join(home, "config.toml"), "utf8"), /^enabled_skills = \["convertigo-vibe-generalist"\]/);
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8").indexOf("c8o command"), -1);
  });
});

// The facade offered a `flow` conversation only the Convertigo tools its Flow MCP relays: with c8o, the `Convertigo`
// server stays declared (the home, its reuse, the probe of each turn) but none of its tools is offered; c8o reaches the
// relayed ones.
test("a `flow` conversation with c8o: the Convertigo server declared with its tools hidden, c8o, the Flow section and no Legacy skill", () => {
  withCli(true, (tmp) => {
    // config.toml: `Convertigo` stays, no `convertigo-flow`
    assert.deepEqual(serverNames(vibeConfig(LEGACY, { agentProfile: "flow" })), ["Convertigo"]);
    const home = path.join(tmp, "home");
    const config = () => fs.readFileSync(path.join(home, "config.toml"), "utf8");
    const playwright = '[[mcp_servers]]\nname = "playwright"\ndisabled_tools = [\n    "browser_run_code_unsafe",\n]\n';
    fs.mkdirSync(path.join(home, "skills/convertigo-vibe-generalist"), { recursive: true });
    fs.writeFileSync(path.join(home, "config.toml"), 'enabled_skills = ["convertigo-vibe-generalist"]\n\n[[mcp_servers]]\nname = "Convertigo"\n\n' + playwright);
    fs.writeFileSync(path.join(home, "AGENTS.md"), "# Convertigo Vibe Workspace\n\n## After a context compaction (Convertigo)\n\n- Reload.\n");
    let report = syncVibeFlowCli({ agentProfile: "flow" }, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    assert.equal(report.ok, true, report.error);
    assert.equal(report.flowCli, true);
    assert.equal(config(), 'enabled_skills = ["convertigo-flow-cli"]\ndisabled_tools = ["Convertigo_*"]\n\n[[mcp_servers]]\nname = "Convertigo"\n\n' + playwright);
    const agents = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    assert.match(agents, /This conversation builds with Convertigo Flow through the `c8o` command/);
    assert.match(agents, /are `c8o <tool>` commands: `c8o tools` lists them/);
    assert.match(agents, /Legacy Convertigo or NGX authoring is not available in this conversation/);
    assert.equal(agents.indexOf("Route once before authoring"), -1);
    // as Vibe writes the file back: the list on several lines, read and kept as it is
    fs.writeFileSync(path.join(home, "config.toml"), config().replace('disabled_tools = ["Convertigo_*"]', 'disabled_tools = [\n    "Convertigo_*",\n]'));
    const rewritten = config();
    syncVibeFlowCli({ agentProfile: "flow" }, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    assert.equal(config(), rewritten);
    // the same home in a generalist conversation: the Convertigo tools, the Legacy skill and the routing section come back
    report = syncVibeFlowCli({}, new DiskFile(home), LEGACY, { ok: true, copied: [], reused: [], generated: [] });
    assert.equal(config(), 'enabled_skills = ["convertigo-vibe-generalist", "convertigo-flow-cli"]\n\n[[mcp_servers]]\nname = "Convertigo"\n\n' + playwright);
    assert.match(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), /Route once before authoring/);
    // another top-level entry of the list is kept
    assert.equal(mergeVibeFlowCliHiddenTools('disabled_tools = ["write_file", "Convertigo_*"]\n[x]\n', false), 'disabled_tools = ["write_file"]\n[x]\n');
    assert.equal(mergeVibeFlowCliHiddenTools('a = 1\n', true), 'a = 1\ndisabled_tools = ["Convertigo_*"]\n');
  });
  // without c8o, a `flow` conversation keeps its facade: `convertigo-flow` only
  withCli(false, () => assert.deepEqual(serverNames(vibeConfig(LEGACY, { agentProfile: "flow" })), ["convertigo-flow"]));
});

test("a c8o older than 0.7.0 reads a token file only: its project keeps the Flow MCP server", () => {
  withCli(true, (tmp) => {
    const realScript = saved.flowCliScript, projectDir = projectDirectoryByName;
    projectDirectoryByName = (name) => (name === "lib_flow_mcp" ? new DiskFile(path.join(tmp, "lib_flow_mcp")) : null);
    flowCliScript = realScript;
    try {
      const script = path.join(tmp, "lib_flow_mcp/cli/c8o.mjs");
      for (const [version, expected] of [["0.6.0", false], ["0.7.0", true], ["0.10.1", true]]) {
        fs.writeFileSync(script, '#!/usr/bin/env node\nimport { x } from "node:fs";\n\nconst VERSION = "' + version + '";\n');
        assert.equal(flowCliMode("vibe", LEGACY, {}), expected, version);
      }
      fs.writeFileSync(script, "// no version\n");
      assert.equal(flowCliMode("vibe", LEGACY, {}), false, "no version");
    } finally {
      projectDirectoryByName = projectDir;
    }
  });
});

test("the Flow pack routing and the c8o section do not remove each other", () => {
  const routed = mergeVibeStudioRouting("# Home\n\n## After a context compaction (Convertigo)\n", true);
  const both = mergeVibeFlowCliSection(routed, true);
  assert.ok(both.indexOf("## Convertigo Studio routing: Legacy and Flow") > 0);
  assert.ok(both.indexOf("## Convertigo Flow by the c8o command") > 0);
  const withoutRouting = mergeVibeStudioRouting(both, false);
  assert.ok(withoutRouting.indexOf("## Convertigo Flow by the c8o command") > 0);
  assert.equal(withoutRouting.indexOf("## Convertigo Studio routing"), -1);
  assert.equal(mergeVibeFlowCliSection(withoutRouting, true), withoutRouting);
});
