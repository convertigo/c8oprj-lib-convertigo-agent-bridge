// The Legacy c8o for a Claude Code Studio conversation of the yaml edit profile (claudeLegacyCliMode): its
// CLAUDE_CONFIG_DIR gets c8o.json, bin/c8o, the convertigo-legacy-cli skill, the c8o section of CLAUDE.md and the
// X-Convertigo-Edit-Profile header of its convertigo server; its process C8O_CONFIG, bin first on the PATH, and no
// variable named like a token, a key or a secret but the c8o token. The default profile, a gateway model, a credential
// in the Studio's environment and -Dconvertigo.agent.legacyCli=false change nothing.
// node --test tests/claude_legacy_cli.test.js
const { test } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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
for (const file of ["agent_bridge_common.js", "agent_bridge_codex.js", "agent_bridge_vibe.js", "agent_bridge_claude.js"]) {
  vm.runInThisContext(fs.readFileSync(path.join(root, "js", file), "utf8"), { filename: file });
}
engineConvertigoBaseUrl = () => "http://localhost:18096/convertigo";
// an engine without Flow: no Flow pack (as the legacy Bonjour workspace)
flowCapabilityAvailability = () => ({ available: false });
studioReadOnly = () => false;
studioWriteConfirmMode = () => "off";

const LEGACY = "http://localhost:18096/convertigo/api/mcp";
const SKILL = "---\nname: convertigo-legacy-cli\ndescription: Legacy projects with c8o.\n---\n\n# Convertigo legacy projects with c8o\n";
// a Studio conversation with a home of its own (its viewer port), in the yaml profile
const yaml = (extra) => Object.assign({ userId: "studio", conversationId: "agent-1", viewerDebugPort: 45991, projectId: "Bonjour",
  mcpEndpoint: LEGACY, editProfile: "yaml" }, extra || {});

// The Studio's environment: names only (getenv() lists them), and a value for the ones in values
function studioEnvironment(names, values, properties) {
  const map = { keySet: () => ({ iterator: () => { let i = 0; return { hasNext: () => i < names.length, next: () => names[i++] }; } }) };
  return {
    getProperty: (name) => (properties && Object.prototype.hasOwnProperty.call(properties, name) ? properties[name] : null),
    getenv: (name) => (name === undefined ? map : (values && values[name]) || ""),
    currentTimeMillis: () => Date.now(),
    nanoTime: () => Number(process.hrtime.bigint())
  };
}
const STUDIO_NAMES = ["PATH", "HOME", "CONVERTIGO_MCP_TOKEN", "STUDIO_GITHUB_TOKEN", "ci_token", "FAKE_API_KEY", "TOKEN_SECRET"];

// java.io.File over a real temporary folder.
class DiskFile {
  constructor(parent, child) {
    const base = parent instanceof DiskFile ? parent.p : String(parent);
    this.p = child === undefined ? base : path.join(base, String(child));
  }
  exists() { return fs.existsSync(this.p); }
  isFile() { return fs.existsSync(this.p) && fs.statSync(this.p).isFile(); }
  isDirectory() { return fs.existsSync(this.p) && fs.statSync(this.p).isDirectory(); }
  getName() { return path.basename(this.p); }
  getParentFile() { return new DiskFile(path.dirname(this.p)); }
  getCanonicalPath() { return this.p; }
  getAbsolutePath() { return this.p; }
  getPath() { return this.p; }
  isAbsolute() { return path.isAbsolute(this.p); }
  canExecute() { try { fs.accessSync(this.p, fs.constants.X_OK); return true; } catch (e) { return false; } }
  setExecutable() { fs.chmodSync(this.p, 0o755); return true; }
  listFiles() { return this.isDirectory() ? fs.readdirSync(this.p).map((name) => new DiskFile(this, name)) : null; }
  mkdirs() { fs.mkdirSync(this.p, { recursive: true }); return true; }
  toString() { return this.p; }
}
DiskFile.pathSeparator = ":";
DiskFile.separator = "/";

const SAVED_NAMES = ["File", "System", "legacyCliScript", "flowCliNode", "readTextFile", "writeTextFile", "writeManagedTextFile",
  "ensureDirectory", "deleteDirectoryTree", "callLocalSequence", "projectDirectoryByName", "filePath", "sha256File", "hashShort",
  "syncClaudeCredentials", "claudeCredentialSourceDirs", "claudePlaywrightServer", "setupClaudeFromMcpProject",
  "conversationViewerDebugPort", "environmentHasValue"];

// The Legacy c8o of a lib_ConvertigoMCP and a Node; the skill served by mcp_resources_read; the disk helpers on DiskFile.
function withCli(available, run) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-legacy-cli-"));
  fs.mkdirSync(path.join(tmp, "lib_ConvertigoMCP/cli"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "lib_ConvertigoMCP/cli/c8o.mjs"), '#!/usr/bin/env node\n\nconst VERSION = "0.1.0";\n');
  fs.mkdirSync(path.join(tmp, "Bonjour"), { recursive: true });
  const saved = {};
  for (const name of SAVED_NAMES) {
    saved[name] = globalThis[name];
  }
  File = DiskFile;
  System = studioEnvironment(["PATH"], { PATH: "/usr/bin:/bin" });
  legacyCliScript = () => (available ? new DiskFile(path.join(tmp, "lib_ConvertigoMCP/cli/c8o.mjs")) : null);
  flowCliNode = () => (available ? "/usr/local/bin/node" : "");
  projectDirectoryByName = (name) => (name === "Bonjour" || name === "lib_ConvertigoMCP" ? new DiskFile(path.join(tmp, name)) : null);
  filePath = (file) => String(file && file.p ? file.p : file);
  readTextFile = (file) => (fs.existsSync(String(file)) && fs.statSync(String(file)).isFile() ? fs.readFileSync(String(file), "utf8") : "");
  writeTextFile = (file, text) => { fs.mkdirSync(path.dirname(String(file)), { recursive: true }); fs.writeFileSync(String(file), String(text)); };
  writeManagedTextFile = (file, text) => {
    const before = readTextFile(file);
    if (before === String(text)) return { status: "unchanged" };
    writeTextFile(file, text);
    return { status: before.length ? "updated" : "created" };
  };
  ensureDirectory = (dir) => fs.mkdirSync(String(dir), { recursive: true });
  deleteDirectoryTree = (dir, removed) => { fs.renameSync(String(dir), String(dir) + ".removed-by-test"); removed.push(String(dir)); return true; };
  callLocalSequence = (_project, _sequence, variables) => ({ document: { result: { contents: { uri: variables.uri, text: SKILL } } } });
  sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(String(file))).digest("hex");
  hashShort = (text) => crypto.createHash("sha256").update(String(text)).digest("hex").substring(0, 12);
  syncClaudeCredentials = () => {};
  claudeCredentialSourceDirs = () => [];
  claudePlaywrightServer = () => null;
  // lib_ConvertigoMCP._setupClaude of a Studio home: the Legacy skill, as the sequence writes it
  setupClaudeFromMcpProject = (_options, claudeHome) => {
    writeTextFile(new DiskFile(claudeHome, "skills/convertigo-generalist/SKILL.md"), "---\nname: convertigo-generalist\n---\n");
    return { attempted: true, ok: true, skillStatus: "created", skillPath: "", warnings: [], source: "lib_ConvertigoMCP._setupClaude", message: "synchronized" };
  };
  try {
    return run(tmp);
  } finally {
    Object.assign(globalThis, saved);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// What claudeSetup writes in a conversation home: bootstrap (convertigo-mcp.json, CLAUDE.md), then the skills.
function prepareHome(home, options) {
  const bootstrap = bootstrapClaudeHome(options, home, resolveMcpEndpoint(options));
  assert.equal(bootstrap.ok, true, bootstrap.error);
  const skills = installAgentSkills(options, "claude", home);
  assert.equal(skills.ok, true, skills.error);
  const read = (name) => (fs.existsSync(path.join(home, name)) ? fs.readFileSync(path.join(home, name), "utf8") : "");
  return {
    skills,
    config: JSON.parse(read("convertigo-mcp.json")),
    instructions: read("CLAUDE.md"),
    c8o: read("c8o.json"),
    launcher: read("bin/c8o"),
    skill: read("skills/convertigo-legacy-cli/SKILL.md")
  };
}

test("a yaml Studio conversation gets c8o, its skill, its section of CLAUDE.md and the MCP header", () => {
  withCli(true, (tmp) => {
    const home = path.join(tmp, "claude-home");
    const result = prepareHome(home, yaml());
    assert.equal(result.skills.legacyCli, true);
    const c8o = JSON.parse(result.c8o);
    assert.equal(c8o.url, LEGACY);
    assert.equal(c8o.headers["X-Convertigo-Edit-Profile"], "yaml");
    assert.equal(c8o.headers["X-Convertigo-Viewer-Debug-Port"], "45991");
    assert.equal(c8o.headers["X-Convertigo-Conversation-Id"].length > 0, true);
    assert.equal(c8o.project, "Bonjour");
    assert.match(result.launcher, /exec "\/usr\/local\/bin\/node" ".*lib_ConvertigoMCP\/cli\/c8o\.mjs" "\$@"/);
    assert.equal(fs.statSync(path.join(home, "bin/c8o")).mode & 0o111, 0o111);
    assert.equal(result.skill, SKILL);
    // the section of the yaml profile, for Claude Code: its tool names, no confinement it does not have
    assert.match(result.instructions, /## Conversation edit profile \(A\/B\)/);
    assert.match(result.instructions, /`c8o sync`/);
    assert.match(result.instructions, /Do not use the `convertigo` MCP tools \(`mcp__convertigo__\*`\)/);
    assert.match(result.instructions, /- Write \(`Write`, `Edit`\) only `c8oProject\.yaml`/);
    assert.doesNotMatch(result.instructions, /write_file|any other path is refused|are not offered here/);
    assert.ok(result.instructions.indexOf("## Conversation edit profile") > result.instructions.indexOf("Provider: Claude"), "after the base rules it overrides");
    // the server refuses the tools that change a project
    assert.equal(result.config.mcpServers.convertigo.headers["X-Convertigo-Edit-Profile"], "yaml");
    // a second setup writes nothing new
    const again = prepareHome(home, yaml());
    assert.equal(again.instructions, result.instructions);
  });
});

test("the default profile, the switch off, a gateway model, a credential in the environment or Tigo resources give no c8o", () => {
  const cases = [
    ["default profile", () => yaml({ editProfile: "" })],
    ["mcp profile", () => yaml({ editProfile: "mcp" })],
    ["switch off", () => { System = studioEnvironment(["PATH"], { PATH: "/usr/bin" }, { "convertigo.agent.legacyCli": "false" }); return yaml(); }],
    ["gateway model", () => yaml({ model: "mistral/mistral-large-4" })],
    ["Studio credential", () => { environmentHasValue = (name) => name === "CLAUDE_CODE_OAUTH_TOKEN"; return yaml(); }],
    ["Bedrock", () => { environmentHasValue = (name) => name === "CLAUDE_CODE_USE_BEDROCK"; return yaml(); }],
    ["credential of the process environment", () => { environmentHasValue = () => false; return yaml({ env: JSON.stringify({ ANTHROPIC_API_KEY: "test-value" }) }); }],
    ["no c8o.mjs", null],
    // last: its stub is taken back after the loop
    ["Tigo MCP connections", () => { environmentHasValue = () => false; tigoMcpConnections = () => [{ name: "crm" }]; return yaml({ tigoResourcesHandle: "lib_ConvertigoAssistant.resources.0a1b2c3d-0000-4000-8000-000000000000" }); }]
  ];
  try {
  for (const [label, options] of cases) {
    withCli(label !== "no c8o.mjs", (tmp) => {
      const home = path.join(tmp, "claude-home");
      const result = prepareHome(home, options ? options() : yaml());
      assert.equal(claudeLegacyCliMode(options ? options() : yaml()), false, label);
      assert.equal(result.c8o, "", label);
      assert.equal(result.skill, "", label);
      assert.doesNotMatch(result.instructions, /edit profile|c8o sync/i, label);
      assert.equal(result.config.mcpServers.convertigo.headers["X-Convertigo-Edit-Profile"], undefined, label);
    });
  }
  } finally {
    delete globalThis.tigoMcpConnections;
  }
});

test("a handle of Tigo resources without MCP connection keeps yaml (the Assistant always passes it)", () => {
  withCli(true, () => {
    environmentHasValue = () => false;
    try {
      const handle = "lib_ConvertigoAssistant.resources.0a1b2c3d-0000-4000-8000-000000000000";
      tigoMcpConnections = () => [];
      assert.equal(claudeLegacyCliMode(yaml({ tigoResourcesHandle: handle })), true, "no connection");
      tigoMcpConnections = () => { throw new Error("Invalid Tigo resource handle"); };
      assert.equal(claudeLegacyCliMode(yaml({ tigoResourcesHandle: handle })), false, "unreadable resources");
    } finally {
      delete globalThis.tigoMcpConnections;
    }
  });
});

test("the viewer port leased on the options, not on the profile base, keeps yaml; a path alone is not a scope", () => {
  withCli(true, () => {
    assert.equal(claudeLegacyCliMode({ profileBaseOptions: yaml({ viewerDebugPort: 0 }), viewerDebugPort: 45991 }), true, "port on the options");
    assert.equal(claudeLegacyCliMode(yaml({ viewerDebugPort: 0, claudeHome: "/ws/conversations/conversation-x/claude-home" })), false, "a path is not a scope");
    assert.equal(claudeLegacyCliMode(yaml({ viewerDebugPort: 0 })), false, "no port, no scope");
  });
});

test("leaving the yaml profile takes the skill, the section and the header away", () => {
  withCli(true, (tmp) => {
    const home = path.join(tmp, "claude-home");
    prepareHome(home, yaml());
    const result = prepareHome(home, yaml({ editProfile: "" }));
    assert.equal(result.skill, "");
    assert.doesNotMatch(result.instructions, /edit profile/i);
    assert.equal(result.config.mcpServers.convertigo.headers["X-Convertigo-Edit-Profile"], undefined);
  });
});

test("the hidden names: every name with TOKEN, KEY or SECRET of the Studio and of env, never the c8o token", () => {
  const saved = System;
  try {
    System = studioEnvironment(STUDIO_NAMES);
    assert.deepEqual(legacyCliHiddenEnvironmentNames({ CONVERTIGO_MCP_TOKEN: "t", AGENT_RUN_TOKEN: "r", C8O_TOKEN_FILE: "", MCP_TIMEOUT: "60000", MAX_THINKING_TOKENS: "8000" }),
      ["AGENT_RUN_TOKEN", "C8O_TOKEN_FILE", "FAKE_API_KEY", "STUDIO_GITHUB_TOKEN", "TOKEN_SECRET", "ci_token"]);
    // another casing of the c8o token is not the c8o token
    assert.deepEqual(legacyCliHiddenEnvironmentNames({ convertigo_mcp_token: "x" }).indexOf("convertigo_mcp_token") >= 0, true);
  } finally {
    System = saved;
  }
});

// claudeStart up to the process: the setup, the registry and the process are fakes; startProcess gives the environment
// as the ProcessBuilder makes it (the Studio's, without unsetEnv, then env over it).
function startEnvironment(tmp, options) {
  const home = path.join(tmp, "claude-home");
  prepareHome(home, options);
  const names = ["startProcess", "sweepProviderPidFiles", "prepareAgentTempDir", "claudeRequestCommands", "writeEntryPidFile",
    "rememberSessionHandle", "managedMcpBearerToken", "claudeCommand", "nodeRuntimeSearchPath", "managedSkillBundleState",
    "agentSessionSandbox", "applyUserGatewayKey", "serverGatewayKeyFingerprint", "getRegistry", "pushEvent", "statusOf",
    "ensureManagedViewerDebugPort", "userGatewayKeyIsolationRefusal", "userGatewayKeyRefusal", "rememberEntryGatewayKey"];
  const saved = {};
  for (const name of names) {
    saved[name] = globalThis[name];
  }
  const savedSetup = C8O.agentBridge.claudeSetup;
  const savedSweep = C8O.agentBridge.sweepExpired;
  let started = null;
  try {
    C8O.agentBridge.sweepExpired = () => ({});
    C8O.agentBridge.claudeSetup = () => ({ ok: true, setup: { claudeHome: home, workspaceRoot: tmp,
      home: { path: home, conversationId: "agent-1" }, mcp: { path: path.join(home, "convertigo-mcp.json"), hasPlaywright: false },
      claude: { path: "claude", found: true } }, skills: {} });
    startProcess = (entry, env) => {
      const processEnv = {};
      const iterator = System.getenv().keySet().iterator();
      while (iterator.hasNext() === true) {
        const name = iterator.next();
        processEnv[name] = System.getenv(name) || "studio-value";
      }
      (entry.unsetEnv || []).forEach((name) => { delete processEnv[name]; });
      Object.assign(processEnv, env);
      started = { entry, env: processEnv };
    };
    sweepProviderPidFiles = () => ({ stopped: [] });
    prepareAgentTempDir = () => {};
    claudeRequestCommands = () => {};
    writeEntryPidFile = () => {};
    rememberSessionHandle = () => {};
    managedMcpBearerToken = () => "conversation-token";
    claudeCommand = () => ["claude"];
    nodeRuntimeSearchPath = () => "";
    managedSkillBundleState = () => ({});
    agentSessionSandbox = () => null;
    applyUserGatewayKey = () => ({ fingerprint: "", handle: "", on: false, unset: [] });
    serverGatewayKeyFingerprint = () => "";
    const registry = new Map();
    getRegistry = () => ({ get: (key) => registry.get(key), put: (key, value) => registry.set(key, value), remove: (key) => registry.delete(key) });
    pushEvent = () => {};
    statusOf = () => ({});
    ensureManagedViewerDebugPort = () => {};
    userGatewayKeyIsolationRefusal = () => null;
    userGatewayKeyRefusal = () => null;
    rememberEntryGatewayKey = () => {};
    const result = C8O.agentBridge.claudeStart(Object.assign({ handle: "claude-legacy-1", model: "claude-sonnet-5-5" }, options));
    assert.equal(result.ok, true, result.error);
    return { home, entry: started.entry, env: started.env };
  } finally {
    for (const name of names) {
      globalThis[name] = saved[name];
    }
    C8O.agentBridge.claudeSetup = savedSetup;
    C8O.agentBridge.sweepExpired = savedSweep;
  }
}

const TOKENISH = /TOKEN|KEY|SECRET/i;

test("the process of a yaml conversation has c8o and no variable named like a token but the c8o one", () => {
  withCli(true, (tmp) => {
    const options = yaml({ env: JSON.stringify({ AGENT_RUN_TOKEN: "r", EXTRA_API_KEY: "k" }) });
    const run = () => startEnvironment(tmp, options);
    System = studioEnvironment(STUDIO_NAMES, { PATH: "/usr/bin:/bin", HOME: "/Users/studio" });
    const { home, entry, env } = run();
    assert.equal(entry.legacyCli, true);
    assert.equal(entry.editProfile, "yaml");
    assert.equal(env.C8O_CONFIG, path.join(home, "c8o.json"));
    assert.equal(env.PATH.split(":")[0], path.join(home, "bin"));
    assert.equal(env.CONVERTIGO_MCP_TOKEN, "conversation-token");
    assert.deepEqual(Object.keys(env).filter((name) => TOKENISH.test(name)), ["CONVERTIGO_MCP_TOKEN"]);
    assert.equal(env.HOME, "/Users/studio");
    for (const name of ["STUDIO_GITHUB_TOKEN", "ci_token", "FAKE_API_KEY", "TOKEN_SECRET"]) {
      assert.ok(entry.unsetEnv.indexOf(name) >= 0, name);
    }
    assert.equal(entry.unsetEnv.indexOf("CONVERTIGO_MCP_TOKEN"), -1);
  });
});

test("the default profile and the switch off keep the process environment as it was", () => {
  for (const off of ["default", "switch"]) {
    withCli(true, (tmp) => {
      System = studioEnvironment(STUDIO_NAMES, { PATH: "/usr/bin:/bin" }, off === "switch" ? { "convertigo.agent.legacyCli": "false" } : {});
      const { entry, env } = startEnvironment(tmp, yaml(off === "default" ? { editProfile: "" } : {}));
      assert.equal(entry.legacyCli, false, off);
      assert.equal(env.C8O_CONFIG, undefined, off);
      assert.deepEqual(entry.unsetEnv, [], off);
      assert.equal(env.STUDIO_GITHUB_TOKEN, "studio-value", off);
    });
  }
});

test("a running process restarts when the conversation takes or leaves the c8o command, and a restart keeps the profile", () => {
  const source = fs.readFileSync(path.join(root, "js/agent_bridge_claude.js"), "utf8");
  assert.match(source, /var legacyCliChanged = claudeLegacyCliMode\(options\) !== \(existing\.legacyCli === true\);/);
  assert.match(source, /restartOptions\.editProfile = trim\(options\.editProfile\) \|\| entry\.editProfile \|\| "";/);
  for (const sequence of ["agent_claude_setup", "agent_claude_start"]) {
    const yamlText = fs.readFileSync(path.join(root, "_c8oProject/sequences", sequence + ".yaml"), "utf8");
    assert.match(yamlText, /editProfile: typeof editProfile === "undefined" \? "" : editProfile,/, sequence);
    assert.match(yamlText, /↓editProfile \[variables\.RequestableVariable-\d+\]: /, sequence);
  }
});

test("the setup before each message of a yaml conversation gives c8o.json the viewer port its start leased", () => {
  withCli(true, (tmp) => {
    conversationViewerDebugPort = () => 45991;
    const options = yaml({ viewerDebugPort: "", claudeHomeScope: "conversation" });
    const saved = { detectClaudeRuntime, installAgentSkills, bootstrapClaudeHome, claudeDoctorAuthentication, stableId };
    let seen = null;
    try {
      stableId = (prefix, value) => prefix + "-" + value;
      detectClaudeRuntime = () => ({ claude: { found: false }, home: { path: "", error: "" }, mcp: {} });
      bootstrapClaudeHome = () => ({ ok: true });
      installAgentSkills = (opts) => { seen = opts.viewerDebugPort; return { ok: true }; };
      claudeDoctorAuthentication = () => ({ configured: false });
      C8O.agentBridge.claudeSetup(options);
      assert.equal(seen, 45991);
      // the Assistant names the conversation's home by its path: exactly the conversation scope's home, it is leased too;
      // any other explicit home (the user's) is left as it was
      const root = claudeInstallDir(yaml(), resolveWorkspaceRoot(yaml()));
      const conversationHome = resolveClaudeHome(yaml({ viewerDebugPort: "", claudeHomeScope: "conversation" }), root).path;
      seen = null;
      C8O.agentBridge.claudeSetup(yaml({ viewerDebugPort: "", claudeHome: conversationHome }));
      assert.equal(seen, 45991, "explicit conversation home");
      const userHome = resolveClaudeHome(yaml({ viewerDebugPort: "", claudeHomeScope: "user" }), root).path;
      seen = null;
      C8O.agentBridge.claudeSetup(yaml({ viewerDebugPort: "", claudeHome: userHome }));
      assert.equal(seen, "", "explicit user home");
      // the default profile keeps the setup as it was
      seen = null;
      C8O.agentBridge.claudeSetup(yaml({ viewerDebugPort: "", claudeHomeScope: "conversation", editProfile: "" }));
      assert.equal(seen, "");
    } finally {
      Object.assign(globalThis, saved);
    }
  });
});
