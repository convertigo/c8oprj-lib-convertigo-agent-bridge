// The server's gateway key from the console: the ciphered global symbol agentbridge.gateway.apikey.secret.
// Order: per-user keys (fail closed) > the symbol when set > an explicit option > the key file. A new value reaches every
// Vibe home at its next start through the fingerprint marker; clearing it goes back to the file. The value never appears
// in a log, a status, an error or an answer.
// node --test tests/gateway_key_symbol.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const javaProxy = new Proxy(function () {}, {
  get(_target, property) {
    if (property === Symbol.toPrimitive) { return () => ""; }
    return javaProxy;
  },
  apply() { return javaProxy; },
  construct() { return javaProxy; }
});

const SYMBOL = "agentbridge.gateway.apikey.secret";
const FILE_KEY = "sk-file-" + "f".repeat(32);
const SYMBOL_KEY = "sk-symbol-" + "s".repeat(32);
const ROTATED_KEY = "sk-rotated-" + "r".repeat(32);
const USER_KEY = "sk-user-" + "u".repeat(32);
const OPTION_KEY = "sk-option-" + "o".repeat(32);
const UI_KEY = "sk-ui-" + "i".repeat(32);
const HANDLE = "lib_ConvertigoAssistant.gatewayKey.0123456789abcdef";
const SECRETS = [FILE_KEY, SYMBOL_KEY, ROTATED_KEY, USER_KEY, OPTION_KEY, UI_KEY];

// One engine: its symbols, its key file, the .env of the homes (an in-memory disk), its logs.
function load({ studio = true, userKeys = false, symbols = {}, fileKey = FILE_KEY, store = {} } = {}) {
  const disk = new Map();
  const logs = [];
  const symbolReads = [];
  const map = new Map(Object.entries(store));
  const server = { get: (key) => (map.has(key) ? map.get(key) : null), set: (key, value) => map.set(key, value), remove: (key) => map.delete(key) };
  const record = (level) => (message) => logs.push(level + " " + String(message));
  const sandbox = { Packages: javaProxy, context: { server }, request: javaProxy, log: { info: record("info"), warn: record("warn"), debug: record("debug"), error: record("error") },
    C8O: { agentBridge: {} }, java: javaProxy };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8"), sandbox, { filename: "agent_bridge_vibe.js" });
  class FakeFile {
    constructor(parent, child) { this.p = child === undefined ? String(parent && parent.p || parent) : String(parent && parent.p || parent) + "/" + child; }
    exists() { return disk.has(this.p); }
    isFile() { return disk.has(this.p); }
    isDirectory() { return false; }
    getParentFile() { return new FakeFile(this.p.replace(/\/[^/]*$/, "")); }
    getPath() { return this.p; }
    toString() { return this.p; }
  }
  sandbox.File = FakeFile;
  sandbox.filePath = (file) => (file && file.p) || String(file);
  sandbox.ensureDirectory = () => {};
  sandbox.readTextFile = (file) => disk.get(file.p) || "";
  sandbox.writeTextFile = (file, text) => { disk.set(file.p, String(text)); };
  sandbox.convertigoGatewayKeyFile = () => new FakeFile("/ws/agents/convertigo/llm-api-key");
  sandbox.readConvertigoGatewayKeyFile = () => sandbox.__fileKey;
  sandbox.__fileKey = fileKey;
  sandbox.gatewayKeyFingerprint = (key) => require("node:crypto").createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
  sandbox.now = () => Date.now();
  sandbox.requestParameter = () => "";
  sandbox.Engine = {
    isStudioMode: () => studio,
    theApp: { databaseObjectsManager: {
      getOriginalProjectByName: (name) => (name === "C8Oforms" ? { getSequenceByName: (sequence) => (sequence === "APIV2_TigoUserKey" && userKeys ? {} : null) } : null),
      symbolsGetValue: (name) => {
        if (name === SYMBOL) { symbolReads.push(name); }
        if (name === "C8Oforms.tigo.server.id") { return userKeys ? "server-test" : null; }
        return Object.prototype.hasOwnProperty.call(symbols, name) ? symbols[name] : null;
      }
    } }
  };
  const env = (home) => {
    const parsed = sandbox.readEnvFile(new FakeFile(home, ".env"));
    return { key: parsed.values.CONVERTIGO_LLM_API_KEY || "", marker: parsed.values.CONVERTIGO_LLM_API_KEY_FILE_SHA || "",
      source: parsed.values.CONVERTIGO_LLM_API_KEY_SOURCE || "" };
  };
  const sync = (home) => sandbox.syncConvertigoGatewayKey({ workspaceRoot: "/ws" }, new FakeFile(home), { copied: [] });
  return { sandbox, symbols, disk, logs, symbolReads, env, sync };
}

const NOCODE = { userId: "ann@example.com", skillProfile: "nocode", vibeProfile: "convertigo", provider: "vibe" };
const bundle = () => JSON.stringify({ key: USER_KEY, owner: "ann@example.com", expiresAt: Date.now() + 600000 });

test("order: per-user keys, then the symbol when set, then an explicit option, then the key file", () => {
  // per-user keys: the user's key from its handle, or none; the symbol, the file and a raw option are never used
  const perUser = load({ studio: false, userKeys: true, symbols: { [SYMBOL]: SYMBOL_KEY }, store: { [HANDLE]: bundle() } });
  assert.equal(perUser.sandbox.convertigoGatewayApiKey(Object.assign({ gatewayKeyHandle: HANDLE }, NOCODE), "/home"), USER_KEY);
  assert.equal(perUser.sandbox.convertigoGatewayApiKey(NOCODE, "/home"), "", "no handle: fail closed");
  assert.equal(perUser.sandbox.convertigoGatewayApiKey(Object.assign({ gatewayApiKey: OPTION_KEY }, NOCODE), "/home"), "");
  assert.equal(perUser.symbolReads.length, 0, "per-user keys never read the symbol");

  // the symbol wins over an explicit option and over the key file, on a server as in the Studio
  for (const studio of [true, false]) {
    const withSymbol = load({ studio, symbols: { [SYMBOL]: "  " + SYMBOL_KEY + "\n" } });
    assert.equal(withSymbol.sandbox.convertigoGatewayApiKey({}, ""), SYMBOL_KEY);
    assert.equal(withSymbol.sandbox.convertigoGatewayApiKey({ gatewayApiKey: OPTION_KEY }, ""), SYMBOL_KEY);
    // a No Code session on a server without per-user keys (test-nocode today) takes it too
    assert.equal(withSymbol.sandbox.convertigoGatewayApiKey(NOCODE, ""), SYMBOL_KEY);
  }

  // empty or absent symbol: the order of before (explicit option, then the key file)
  for (const value of [undefined, null, "", "   "]) {
    const without = load({ symbols: value === undefined ? {} : { [SYMBOL]: value } });
    assert.equal(without.sandbox.convertigoGatewayApiKey({ gatewayApiKey: OPTION_KEY }, ""), OPTION_KEY);
    assert.equal(without.sandbox.convertigoGatewayApiKey({}, ""), FILE_KEY);
  }

  // a value that cannot be a key: no key at all, never the file's
  for (const bad of ["two words key-value", "sk-a\nCONVERTIGO_MCP_TOKEN=x", "short", "x".repeat(513)]) {
    assert.equal(load({ symbols: { [SYMBOL]: bad } }).sandbox.convertigoGatewayApiKey({}, ""), "", JSON.stringify(bad).slice(0, 30));
  }
});

test("the settings say where the key comes from, and say it missing when the symbol holds no key", () => {
  const withSymbol = load({ symbols: { [SYMBOL]: SYMBOL_KEY }, fileKey: "" });
  const configured = withSymbol.sandbox.inspectVibeAuthentication("/nohome", "convertigo", {});
  assert.deepEqual([configured.configured, configured.method], [true, "server_symbol"]);
  const invalid = load({ symbols: { [SYMBOL]: "not a key" } }).sandbox.inspectVibeAuthentication("/nohome", "convertigo", {});
  assert.deepEqual([invalid.configured, invalid.action], [false, "convertigo_key"], "the file does not stand in for a bad symbol");
  const fileOnly = load({}).sandbox.inspectVibeAuthentication("/nohome", "convertigo", {});
  assert.deepEqual([fileOnly.configured, fileOnly.method], [true, "key_file"]);
  // rejected by the gateway: the message names the symbol when it is the source, never the key
  const rejected = withSymbol.sandbox.rejectedGatewayKeyAuthentication({});
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.keySource, "server_symbol");
  assert.match(rejected.message, /global symbol agentbridge\.gateway\.apikey\.secret/);
  assert.match(load({}).sandbox.rejectedGatewayKeyAuthentication({}).message, /llm-api-key with a valid key, or set it in the global symbol agentbridge\.gateway\.apikey\.secret/);
  // a key typed for one home would not last: refused while the symbol is set
  const stored = withSymbol.sandbox.C8O.agentBridge.vibeGatewayKeyStore({ gatewayApiKey: UI_KEY, userId: "studio" });
  assert.deepEqual([stored.ok, stored.code], [false, "server_key_managed"]);
  assert.match(stored.error, /agentbridge\.gateway\.apikey\.secret/);
  for (const answer of [configured, invalid, rejected, stored, withSymbol.sandbox.vibeAuthenticationRequiredMessage("convertigo")]) {
    for (const secret of SECRETS) { assert.doesNotMatch(JSON.stringify(answer), new RegExp(secret)); }
  }
});

test("rotation: every Vibe home takes a new symbol value at its next start, and the file again once it is cleared", () => {
  const bench = load({});
  const homes = ["/ws/agents/vibe/homes-convertigo/users/ann", "/ws/agents/vibe/homes-convertigo/users/bob"];
  // before: the homes run on the key file
  for (const home of homes) {
    assert.equal(bench.sync(home).reason, "env_empty");
    assert.deepEqual(bench.env(home), { key: FILE_KEY, marker: bench.sandbox.gatewayKeyFingerprint(FILE_KEY), source: "file" });
    assert.equal(bench.sync(home).write, false, "steady state");
  }
  // the administrator sets the symbol: every home replaces the file's key at its next start, once
  bench.symbols[SYMBOL] = SYMBOL_KEY;
  for (const home of homes) {
    const decision = bench.sync(home);
    assert.deepEqual([decision.reason, decision.write], ["symbol_changed", true]);
    assert.deepEqual(bench.env(home), { key: SYMBOL_KEY, marker: bench.sandbox.gatewayKeyFingerprint(SYMBOL_KEY), source: "symbol" });
    assert.deepEqual([bench.sync(home).reason, bench.sync(home).write], ["symbol_already_applied", false]);
  }
  // a key stored in a home by hand does not outlive the symbol
  bench.sandbox.writeEnvFileValue(new bench.sandbox.File(homes[0], ".env"), "CONVERTIGO_LLM_API_KEY", UI_KEY);
  assert.equal(bench.sync(homes[0]).reason, "symbol_changed");
  assert.equal(bench.env(homes[0]).key, SYMBOL_KEY);
  // rotation
  bench.symbols[SYMBOL] = ROTATED_KEY;
  for (const home of homes) {
    assert.equal(bench.sync(home).reason, "symbol_changed");
    assert.equal(bench.env(home).key, ROTATED_KEY);
  }
  // cleared: back to the key file
  bench.symbols[SYMBOL] = "";
  for (const home of homes) {
    assert.equal(bench.sync(home).reason, "file_changed");
    assert.deepEqual(bench.env(home), { key: FILE_KEY, marker: bench.sandbox.gatewayKeyFingerprint(FILE_KEY), source: "file" });
  }
  // the same key in the symbol and in the file: only the source marker changes
  bench.symbols[SYMBOL] = FILE_KEY;
  const same = bench.sync(homes[0]);
  assert.deepEqual([same.reason, same.write], ["symbol_already_applied", true]);
  assert.equal(bench.env(homes[0]).source, "symbol");
  bench.symbols[SYMBOL] = "";
  assert.deepEqual([bench.sync(homes[0]).reason, bench.env(homes[0]).source], ["file_already_applied", "file"]);
});

test("without a key file, clearing the symbol or giving it a bad value takes the key away from the homes", () => {
  const bench = load({ fileKey: "", symbols: { [SYMBOL]: SYMBOL_KEY } });
  const home = "/ws/agents/vibe/homes-convertigo/users/ann";
  bench.disk.set(home + "/.env", "MISTRAL_API_KEY=keep-me\n");
  assert.equal(bench.sync(home).reason, "env_empty");
  assert.equal(bench.env(home).key, SYMBOL_KEY);
  bench.symbols[SYMBOL] = "";
  assert.deepEqual([bench.sync(home).reason], ["symbol_cleared"]);
  assert.deepEqual(bench.env(home), { key: "", marker: "", source: "" });
  assert.match(bench.disk.get(home + "/.env"), /MISTRAL_API_KEY=keep-me/, "the other values of the home stay");
  assert.equal(bench.sync(home).reason, "no_key_file", "nothing left to remove");
  // a key a user stored before any symbol (Studio, no file) stays: the symbol never gave it
  bench.sandbox.writeEnvFileValue(new bench.sandbox.File(home, ".env"), "CONVERTIGO_LLM_API_KEY", UI_KEY);
  assert.deepEqual([bench.sync(home).reason, bench.env(home).key], ["no_key_file", UI_KEY]);
  // a bad value: no key at all
  bench.symbols[SYMBOL] = "bad value";
  assert.equal(bench.sync(home).reason, "symbol_invalid");
  assert.equal(bench.env(home).key, "");
});

test("the gateway model list is read again at once with a rotated key, and its cache keeps a fingerprint, never the key", () => {
  const bench = load({ symbols: { [SYMBOL]: SYMBOL_KEY } });
  const { sandbox } = bench;
  const cacheFile = new sandbox.File("/ws/agents/convertigo/gateway-models.json");
  const fetches = [];
  sandbox.convertigoGatewayModelsCacheFile = () => cacheFile;
  sandbox.fetchConvertigoGatewayModelIds = (_options, key) => { fetches.push(key); return key === "rejected" ? [] : ["mistral/mistral-large-4"]; };
  sandbox.probeGatewayModelEfforts = () => ["medium"];
  const url = sandbox.convertigoGatewayUrl({});
  assert.deepEqual(Array.from(sandbox.convertigoGatewayModelNames({}, "")), ["mistral/mistral-large-4"]);
  assert.deepEqual(fetches, [SYMBOL_KEY], "read with the symbol's key");
  const written = JSON.parse(bench.disk.get(cacheFile.p));
  assert.equal(written.url, url);
  assert.equal(written.keySha, sandbox.gatewayKeyFingerprint(SYMBOL_KEY));
  for (const secret of SECRETS) { assert.doesNotMatch(bench.disk.get(cacheFile.p), new RegExp(secret)); }
  // fresh cache, same key: no new read
  sandbox.convertigoGatewayModelNames({}, "");
  assert.equal(fetches.length, 1);
  // rotated: read again at once with the new key
  bench.symbols[SYMBOL] = ROTATED_KEY;
  sandbox.convertigoGatewayModelNames({}, "");
  assert.deepEqual(fetches.slice(1), [ROTATED_KEY]);
  assert.equal(JSON.parse(bench.disk.get(cacheFile.p)).keySha, sandbox.gatewayKeyFingerprint(ROTATED_KEY));
  // a cache written before this mark (no keySha) keeps its five minutes
  bench.disk.set(cacheFile.p, JSON.stringify({ url, at: Date.now(), models: ["mistral/mistral-large-4"] }));
  bench.symbols[SYMBOL] = SYMBOL_KEY;
  sandbox.convertigoGatewayModelNames({}, "");
  assert.equal(fetches.length, 2);
  // per-user keys share the list: no fingerprint of a user's key is written
  const perUser = load({ studio: false, userKeys: true, store: { [HANDLE]: bundle() } });
  perUser.sandbox.convertigoGatewayModelsCacheFile = () => new perUser.sandbox.File("/ws/agents/convertigo/gateway-models.json");
  perUser.sandbox.fetchConvertigoGatewayModelIds = () => ["mistral/mistral-large-4"];
  perUser.sandbox.probeGatewayModelEfforts = () => ["medium"];
  perUser.sandbox.convertigoGatewayModelNames(Object.assign({ gatewayKeyHandle: HANDLE }, NOCODE), "");
  assert.equal(JSON.parse(perUser.disk.get("/ws/agents/convertigo/gateway-models.json")).keySha, "");
});

test("a running agent restarts on its conversation once the server key changed, as for a user's new key", () => {
  const bench = load({ symbols: { [SYMBOL]: SYMBOL_KEY }, fileKey: "" });
  const { sandbox } = bench;
  const VIBE = { vibeProfile: "convertigo", provider: "vibe" };
  const CLAUDE = { provider: "claude", model: "mistral/mistral-large-4" };
  const started = { serverGatewayKeyFingerprint: sandbox.serverGatewayKeyFingerprint("vibe", VIBE, ""), vibeHome: "" };
  assert.equal(started.serverGatewayKeyFingerprint, sandbox.gatewayKeyFingerprint(SYMBOL_KEY));
  assert.equal(sandbox.serverGatewayKeyChanged(started, "vibe", VIBE), false, "same key: the process goes on");
  const claudeStarted = { serverGatewayKeyFingerprint: sandbox.serverGatewayKeyFingerprint("claude", CLAUDE, "") };
  bench.symbols[SYMBOL] = ROTATED_KEY;
  assert.equal(sandbox.serverGatewayKeyChanged(started, "vibe", VIBE), true, "rotated");
  assert.equal(sandbox.serverGatewayKeyChanged(claudeStarted, "claude", CLAUDE), true, "Claude Code on a gateway model");
  bench.symbols[SYMBOL] = "";
  assert.equal(sandbox.serverGatewayKeyFingerprint("vibe", VIBE, ""), "none");
  assert.equal(sandbox.serverGatewayKeyChanged(started, "vibe", VIBE), true, "cleared without a key file: the old key stops too");
  // not concerned: a process started before this mark, Vibe on Mistral, Claude Code on its own sign-in, per-user keys
  assert.equal(sandbox.serverGatewayKeyChanged({}, "vibe", VIBE), false);
  assert.equal(sandbox.serverGatewayKeyFingerprint("vibe", { vibeProfile: "mistral", provider: "vibe" }, ""), "");
  assert.equal(sandbox.serverGatewayKeyFingerprint("claude", { provider: "claude", model: "claude-sonnet-5-5" }, ""), "");
  const perUser = load({ studio: false, userKeys: true, symbols: { [SYMBOL]: SYMBOL_KEY }, store: { [HANDLE]: bundle() } });
  assert.equal(perUser.sandbox.serverGatewayKeyFingerprint("vibe", Object.assign({ gatewayKeyHandle: HANDLE }, NOCODE), ""), "");
  assert.equal(perUser.symbolReads.length, 0);
  // where the runtimes record and compare it
  const vibe = fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8");
  const claude = fs.readFileSync(path.join(root, "js/agent_bridge_claude.js"), "utf8");
  assert.match(vibe, /entry\.serverGatewayKeyFingerprint = serverGatewayKeyFingerprint\("vibe", options, vibeHome\);/);
  assert.match(vibe, /var serverKeyChanged = !gatewayKeyChanged && serverGatewayKeyChanged\(existing, "vibe", options\);/);
  assert.match(claude, /entry\.serverGatewayKeyFingerprint = serverGatewayKeyFingerprint\("claude", options, ""\);/);
  assert.match(claude, /gatewayKeyChanged = gatewayKeyChanged \|\| serverGatewayKeyChanged\(existing, "claude", options\);/);
});

test("the key never reaches a log, a report or an answer", () => {
  const bench = load({ symbols: { [SYMBOL]: SYMBOL_KEY } });
  const home = "/ws/agents/vibe/homes-convertigo/users/ann";
  const report = { copied: [] };
  bench.sandbox.syncConvertigoGatewayKey({ workspaceRoot: "/ws" }, new bench.sandbox.File(home), report);
  bench.symbols[SYMBOL] = ROTATED_KEY;
  bench.sync(home);
  bench.symbols[SYMBOL] = "";
  bench.sandbox.__fileKey = "";
  bench.sync(home);
  bench.symbols[SYMBOL] = "bad value";
  bench.sync(home);
  assert.ok(bench.logs.some((line) => /replaced from the global symbol agentbridge\.gateway\.apikey\.secret/.test(line)));
  assert.ok(bench.logs.some((line) => /removed from .*: the global symbol agentbridge\.gateway\.apikey\.secret was cleared/.test(line)));
  assert.ok(bench.logs.some((line) => /^warn The global symbol agentbridge\.gateway\.apikey\.secret holds no valid gateway key/.test(line)));
  const outputs = [bench.logs.join("\n"), JSON.stringify(report), bench.sandbox.convertigoGatewayKeySourceName({})];
  for (const output of outputs) {
    for (const secret of SECRETS.concat(["bad value"])) { assert.doesNotMatch(output, new RegExp(secret)); }
  }
  // the source of the bootstrap report is a reason, never the decision itself
  const source = fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8");
  assert.match(source, /report\.gatewayKey = syncConvertigoGatewayKey\(options, homeDir, report\)\.reason;/);
  assert.doesNotMatch(source, /log\.\w+\([^)]*(symbol\.key|symbolKey\.key|decision\.key\b(?!\.length))/, "no log line takes the key");
});

const plain = (value) => JSON.parse(JSON.stringify(value));
test("a caller with no user (a workflow step) gets the server's gateway and key, never a user's key, and the key only when asked", () => {
  const withSymbol = load({ symbols: { [SYMBOL]: SYMBOL_KEY } });
  assert.deepEqual(plain(withSymbol.sandbox.C8O.agentBridge.gatewayCredential({})), { ok: true, url: "https://llm.convertigo.com/v1", source: "symbol", present: true });
  assert.equal(withSymbol.sandbox.C8O.agentBridge.gatewayCredential({ withKey: true }).key, SYMBOL_KEY);
  const fileOnly = load({ symbols: { "agentbridge.gateway.url": "http://127.0.0.1:38185/v1" } });
  assert.deepEqual(plain(fileOnly.sandbox.C8O.agentBridge.gatewayCredential({ withKey: true })), { ok: true, url: "http://127.0.0.1:38185/v1", source: "file", present: true, key: FILE_KEY });
  assert.deepEqual(plain(load({ fileKey: "" }).sandbox.C8O.agentBridge.gatewayCredential({ withKey: true })), { ok: true, url: "https://llm.convertigo.com/v1", source: "none", present: false, key: "" });
  // per-user keys on the server: still the server's key, a step has no user
  const perUser = load({ studio: false, userKeys: true, symbols: { [SYMBOL]: SYMBOL_KEY }, store: { [HANDLE]: bundle() } });
  assert.equal(perUser.sandbox.C8O.agentBridge.gatewayCredential({ withKey: true }).key, SYMBOL_KEY);
  // the models the gateway offers the key
  withSymbol.sandbox.fetchConvertigoGatewayModelIds = (_options, key) => (key === SYMBOL_KEY ? ["mistral/mistral-large-4"] : []);
  const listed = withSymbol.sandbox.C8O.agentBridge.gatewayCredential({ models: true });
  assert.deepEqual(plain(listed.models), ["mistral/mistral-large-4"]);
  assert.deepEqual(plain(listed.modelSpecs), [{ id: "mistral/mistral-large-4", inputPrice: 0.68, outputPrice: 2.09, contextWindow: 1000000 }], "the prices and window Tigo uses");
  for (const logs of [withSymbol.logs, fileOnly.logs, perUser.logs]) {
    for (const secret of SECRETS) { assert.doesNotMatch(logs.join("\n"), new RegExp(secret)); }
  }
});
