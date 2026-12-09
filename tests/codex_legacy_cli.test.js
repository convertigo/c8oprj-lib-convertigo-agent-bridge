// The Legacy c8o for a Codex Studio conversation of the yaml edit profile (legacyCliMode "codex", syncCodexLegacyCli): its
// CODEX_HOME gets c8o.json, bin/c8o, the convertigo-legacy-cli skill, the c8o section of AGENTS.md and a shell that keeps
// the token for c8o; its process C8O_CONFIG and bin first on the PATH. The default profile and
// -Dconvertigo.agent.legacyCli=false change nothing.
// node --test tests/codex_legacy_cli.test.js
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


// a Codex home as setupCodexStudio leaves it: config.toml and the skills, no AGENTS.md (or one of the user's)
const OWN_AGENTS = "# Convertigo Codex Studio\n\n- Route each task through the convertigo-studio skill.\n";
function codexHome(tmp, agents) {
  const home = path.join(tmp, "codex-home");
  fs.mkdirSync(path.join(home, "skills/convertigo-studio"), { recursive: true });
  fs.writeFileSync(path.join(home, "config.toml"), '# Generated by lib_ConvertigoAgentBridge.\npreferred_auth_method = "chat"\n\n[mcp_servers.convertigo]\nurl = "' + LEGACY + '"\n');
  if (agents) fs.writeFileSync(path.join(home, "AGENTS.md"), agents);
  return home;
}

test("a Codex Studio conversation of the yaml profile gets the Legacy c8o, under the same conditions as Vibe", () => {
  withCli(true, () => {
    assert.equal(legacyCliMode("codex", LEGACY, yaml()), true);
    // a Codex conversation home (codexHomeScope) is a home of its own, as a leased viewer port
    assert.equal(legacyCliMode("codex", LEGACY, yaml({ viewerDebugPort: 0, codexHomeScope: "conversation" })), true);
    assert.equal(legacyCliMode("codex", LEGACY, yaml({ viewerDebugPort: 0, codexHomeScope: "user" })), false);
    assert.equal(legacyCliMode("codex", LEGACY, yaml({ editProfile: "" })), false);
    assert.equal(legacyCliMode("codex", LEGACY, yaml({ editProfile: "mcp" })), false);
    assert.equal(legacyCliMode("codex", LEGACY, yaml({ userId: "u1" })), false);
    // Claude too, with its own conditions (tests/claude_legacy_cli.test.js); no other agent
    assert.equal(legacyCliMode("claude", LEGACY, yaml()), true);
    assert.equal(legacyCliMode("gemini", LEGACY, yaml()), false);
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    assert.equal(legacyCliMode("codex", LEGACY, yaml()), false);
    System = saved.System;
  });
});

test("its CODEX_HOME gets c8o.json, bin/c8o, the skill, the c8o section and the shell that keeps the token; the default profile takes them away", () => {
  withCli(true, (tmp) => {
    const home = codexHome(tmp);
    const out = syncCodexLegacyCli(yaml(), home, LEGACY, report());
    assert.equal(out.ok, true, out.error);
    assert.equal(out.legacyCli, true);
    const config = JSON.parse(fs.readFileSync(path.join(home, "c8o.json"), "utf8"));
    assert.equal(config.url, LEGACY);
    assert.equal(config.headers["X-Convertigo-Edit-Profile"], "yaml");
    assert.equal(config.headers["X-Convertigo-Viewer-Debug-Port"], "45991");
    assert.equal(config.headers["X-Convertigo-Conversation-Id"], "agent-1");
    assert.equal(JSON.stringify(config).indexOf("oken"), -1);
    assert.match(fs.readFileSync(path.join(home, "bin/c8o"), "utf8"), /lib_ConvertigoMCP\/cli\/c8o\.mjs/);
    assert.equal(fs.readFileSync(path.join(home, "skills/convertigo-legacy-cli/SKILL.md"), "utf8"), SKILL);
    const agents = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    assert.match(agents, /^## Conversation edit profile \(A\/B\)/, "an AGENTS.md of the section alone");
    assert.match(agents, /the `c8o` command/);
    assert.match(agents, /Do not use the `Convertigo` MCP tools in this conversation/);
    assert.doesNotMatch(agents, /write_file/);
    const toml = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    assert.match(toml, /\[shell_environment_policy\]\ninherit = "all"\nignore_default_excludes = true\nexclude = \["\*KEY\*", "\*SECRET\*"\]/);
    // a second setup writes nothing more
    const again = syncCodexLegacyCli(yaml(), home, LEGACY, report());
    assert.deepEqual(again.generated, []);
    assert.equal(fs.readFileSync(path.join(home, "config.toml"), "utf8"), toml);
    // back to the default profile: the skill, the section and the shell go
    const back = syncCodexLegacyCli(yaml({ editProfile: "" }), home, LEGACY, report());
    assert.equal(back.ok, true, back.error);
    assert.equal(back.legacyCli, false);
    assert.equal(fs.existsSync(path.join(home, "skills/convertigo-legacy-cli")), false);
    assert.equal(fs.existsSync(path.join(home, "AGENTS.md")), false, "the AGENTS.md of the profile goes with it");
    assert.doesNotMatch(fs.readFileSync(path.join(home, "config.toml"), "utf8"), /shell_environment_policy/);
  });
});

test("an AGENTS.md already in the Codex home keeps its own text, with the section added then taken away", () => {
  withCli(true, (tmp) => {
    const home = codexHome(tmp, OWN_AGENTS);
    syncCodexLegacyCli(yaml(), home, LEGACY, report());
    const agents = fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    assert.ok(agents.startsWith(OWN_AGENTS.trimEnd() + "\n\n## Conversation edit profile (A/B)"));
    syncCodexLegacyCli(yaml({ editProfile: "" }), home, LEGACY, report());
    assert.equal(fs.readFileSync(path.join(home, "AGENTS.md"), "utf8"), OWN_AGENTS);
  });
});

test("by default nothing changes: a Codex home of the default profile, of html, or with the switch off, is left as it was", () => {
  withCli(true, (tmp) => {
    const home = codexHome(tmp, OWN_AGENTS);
    const files = () => fs.readFileSync(path.join(home, "config.toml"), "utf8") + fs.readFileSync(path.join(home, "AGENTS.md"), "utf8");
    const before = files();
    for (const options of [yaml({ editProfile: "" }), yaml({ editProfile: "mcp" }), yaml({ editProfile: "html" })]) {
      const out = syncCodexLegacyCli(options, home, LEGACY, report());
      assert.equal(out.ok, true, out.error);
      assert.equal(out.legacyCli, false);
    }
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    assert.equal(syncCodexLegacyCli(yaml(), home, LEGACY, report()).legacyCli, false);
    System = saved.System;
    for (const absent of ["c8o.json", "bin/c8o", "bin/c8o.cmd", "skills/convertigo-legacy-cli"]) {
      assert.equal(fs.existsSync(path.join(home, absent)), false, absent);
    }
    assert.equal(files(), before);
  });
});

test("a home whose config.toml has its own shell_environment_policy keeps it", () => {
  const own = 'a = 1\n\n[shell_environment_policy]\ninherit = "core"\n';
  assert.equal(mergeCodexLegacyCliShell(own, true), own);
  const added = mergeCodexLegacyCliShell("a = 1\n", true);
  assert.equal(mergeCodexLegacyCliShell(added, false), "a = 1\n");
});

test("the Codex process of a yaml conversation gets C8O_CONFIG and its home's bin first on the PATH; the default profile does not", () => {
  withCli(true, (tmp) => {
    const home = codexHome(tmp);
    syncCodexLegacyCli(yaml(), home, LEGACY, report());
    const env = applyFlowCliEnvironment({ PATH: "/usr/bin", C8O_URL: "http://elsewhere" }, home, "codex", LEGACY, yaml());
    assert.equal(env.C8O_CONFIG, path.join(home, "c8o.json"));
    assert.equal(env.PATH, path.join(home, "bin") + ":/usr/bin");
    assert.equal(env.C8O_URL, "");
    const plain = applyFlowCliEnvironment({ PATH: "/usr/bin" }, home, "codex", LEGACY, yaml({ editProfile: "" }));
    assert.deepEqual(plain, { PATH: "/usr/bin" });
    assert.deepEqual(applyFlowCliEnvironment({ PATH: "/usr/bin" }, home, "gemini", LEGACY, yaml()), { PATH: "/usr/bin" });
  });
});

test("the MCP header of a Codex conversation follows its c8o: yaml only with it, never for a copy of another profile", () => {
  withCli(true, () => {
    assert.equal(codexLegacyEditProfile(yaml()), "yaml");
    for (const options of [yaml({ editProfile: "" }), yaml({ editProfile: "html" }), yaml({ userId: "u1" })]) {
      assert.equal(codexLegacyEditProfile(options), "", JSON.stringify(options.editProfile));
    }
    System = { getProperty: (name) => (name === "convertigo.agent.legacyCli" ? "false" : null), getenv: () => "" };
    assert.equal(codexLegacyEditProfile(yaml()), "", "switch off: no header");
    System = saved.System;
    // a conversation of another profile (a Flow project) whose generalist copy reaches the legacy server: no header
    // (an engine with Flow: without it, a flow profile is the generalist one)
    const noFlow = flowCapabilityAvailability;
    flowCapabilityAvailability = () => ({ available: true });
    try {
      const flow = yaml({ agentProfile: "flow", skillProfile: "flow", profile: "flow" });
      assert.equal(codexLegacyEditProfile(flow), "");
      const copy = copyOptionsWithProfile(flow, "generalist");
      assert.equal(normalizeSkillProfile(copy), "generalist");
      assert.equal(codexLegacyEditProfile(copy), "", "the copy reads the conversation's own profile");
      assert.equal(JSON.stringify(copy).indexOf("profileBaseOptions"), -1, "never serialized");
      // the copy of withManagedMcpSession (for-in) keeps it
      const session = withManagedMcpSession(copy, "", LEGACY);
      assert.equal(normalizeSkillProfile(session), "generalist");
      assert.equal(codexLegacyEditProfile(session), "", "the MCP session copy reads the conversation's own profile");
    } finally {
      flowCapabilityAvailability = noFlow;
    }
    // the generalist copy of a generalist conversation keeps its header, through the MCP session copy too
    assert.equal(codexLegacyEditProfile(copyOptionsWithProfile(yaml(), "generalist")), "yaml");
  });
});

test("the shell block goes even when another patch took its first marker, and a policy of the user's is kept", () => {
  const added = mergeCodexLegacyCliShell('a = 1\n\n[mcp_servers.playwright]\ncommand = "npx"\n', true);
  // the Playwright patch removes its table up to the next header, the marker before ours with it, and appends it again
  const moved = added.replace('[mcp_servers.playwright]\ncommand = "npx"\n\n# BEGIN lib_ConvertigoAgentBridge legacy c8o shell\n', "")
    + '\n[mcp_servers.playwright]\ncommand = "npx"\n';
  assert.doesNotMatch(moved, /# BEGIN/);
  const again = mergeCodexLegacyCliShell(moved, true);
  assert.equal(again, moved, "the table left where it is: config.toml unchanged at each setup");
  assert.equal((again.match(/\[shell_environment_policy\]/g) || []).length, 1, "one table");
  const removed = mergeCodexLegacyCliShell(again, false);
  assert.doesNotMatch(removed, /shell_environment_policy|ignore_default_excludes|lib_ConvertigoAgentBridge legacy c8o shell/);
  assert.match(removed, /\[mcp_servers\.playwright\]\ncommand = "npx"\n$/);
  for (const own of ['shell_environment_policy.inherit = "core"\n', 'shell_environment_policy = { inherit = "core" }\n']) {
    assert.equal(mergeCodexLegacyCliShell(own, true), own, own);
  }
});

// A Studio environment (System.getenv()) with these names, as the keys of a java.util.Map
function studioEnvironment(names) {
  const map = { keySet: () => ({ iterator: () => { let i = 0; return { hasNext: () => i < names.length, next: () => names[i++] }; } }) };
  return { getProperty: () => null, getenv: (name) => (name === undefined ? map : "") };
}
const STUDIO_NAMES = ["PATH", "HOME", "CONVERTIGO_MCP_TOKEN", "STUDIO_GITHUB_TOKEN", "ci_token", "FAKE_API_KEY", "TOKEN_SECRET"];

test("the shell of a yaml conversation keeps the token of c8o by its exact name and no other variable named like a token", () => {
  withCli(true, (tmp) => {
    System = studioEnvironment(STUDIO_NAMES);
    const home = codexHome(tmp);
    syncCodexLegacyCli(yaml(), home, LEGACY, report());
    const read = () => fs.readFileSync(path.join(home, "config.toml"), "utf8");
    assert.match(read(), /\nexclude = \["\*KEY\*", "\*SECRET\*", "STUDIO_GITHUB_TOKEN", "ci_token"\]\n/);
    assert.doesNotMatch(read(), /CONVERTIGO_MCP_TOKEN|\*TOKEN\*/);
    // at the start, the environment of the Codex process: its own variables over the Studio's
    const env = { CONVERTIGO_MCP_TOKEN: "t", AGENT_RUN_TOKEN: "r", PATH: "/usr/bin" };
    assert.equal(syncCodexLegacyCliShell(home, true, env), true);
    assert.match(read(), /\nexclude = \["\*KEY\*", "\*SECRET\*", "AGENT_RUN_TOKEN", "STUDIO_GITHUB_TOKEN", "ci_token"\]\n/);
    assert.equal((read().match(/\[shell_environment_policy\]/g) || []).length, 1, "one table");
    assert.equal(syncCodexLegacyCliShell(home, true, env), false, "the next start with the same environment writes nothing");
    // a setup alone (the Studio's environment) keeps the names of the start: config.toml unchanged
    assert.deepEqual(syncCodexLegacyCli(yaml(), home, LEGACY, report()).generated, []);
    assert.match(read(), /"AGENT_RUN_TOKEN", "STUDIO_GITHUB_TOKEN", "ci_token"\]\n/);
    // another casing of the c8o token is never excluded (Codex patterns ignore the case)
    assert.equal(syncCodexLegacyCliShell(home, true, { convertigo_mcp_token: "x" }), false);
    assert.doesNotMatch(read(), /convertigo_mcp_token/i);
    // the default profile takes the block away, whatever names it excluded
    syncCodexLegacyCli(yaml({ editProfile: "" }), home, LEGACY, report());
    assert.doesNotMatch(read(), /shell_environment_policy|lib_ConvertigoAgentBridge legacy c8o shell/);
  });
});

// Codex itself (when this machine has it): its shell gets the token of c8o, and no other token, key or secret
const codexBinary = (() => {
  for (const dir of String(process.env.PATH || "").split(path.delimiter)) {
    const candidate = path.join(dir, "codex");
    if (dir.length && fs.existsSync(candidate)) return candidate;
  }
  return "";
})();
test("Codex gives the shell of a yaml conversation the token of c8o and no other variable named like a token, key or secret",
  { skip: codexBinary.length ? false : "no codex on this machine" }, () => {
    const { spawnSync } = require("node:child_process");
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-cli-codex-"));
    const home = path.join(tmp, "codex-home");
    fs.mkdirSync(home);
    System = studioEnvironment(STUDIO_NAMES);
    try {
      fs.writeFileSync(path.join(home, "config.toml"),
        mergeCodexLegacyCliShell('preferred_auth_method = "chat"\n', true, codexLegacyCliShellExcludes({ PLAIN: "1" })));
    } finally {
      System = saved.System;
    }
    const env = { PATH: path.dirname(process.execPath) + ":/usr/bin:/bin", HOME: tmp, CODEX_HOME: home, PLAIN: "1",
      CONVERTIGO_MCP_TOKEN: "c8o-token-of-the-test", STUDIO_GITHUB_TOKEN: "x", ci_token: "y", FAKE_API_KEY: "k", TOKEN_SECRET: "s" };
    const run = spawnSync(codexBinary, ["sandbox", "--", process.execPath, "-e",
      "process.stdout.write(JSON.stringify({ names: Object.keys(process.env), token: process.env.CONVERTIGO_MCP_TOKEN }))"],
      { env, encoding: "utf8", timeout: 60000 });
    assert.equal(run.status, 0, run.stderr);
    const seen = JSON.parse(run.stdout);
    assert.equal(seen.token, "c8o-token-of-the-test", "c8o reads its token");
    assert.ok(seen.names.includes("PLAIN"));
    assert.deepEqual(seen.names.filter((name) => /TOKEN|KEY|SECRET/i.test(name)), ["CONVERTIGO_MCP_TOKEN"]);
  });
