// Leaving the per-user key mode without an engine restart (AB-870). The mode was sticky until the engine restarted: an
// admin who removed the global symbol C8Oforms.tigo.server.id left the Bridge asking for a user key the Assistant no
// longer brought, and every No Code send failed (test-nocode, 21/12 to 23/12). A deliberate removal now ends it, once
// confirmed and once the agents started with users' keys are stopped; anything unsure keeps it on.
// node --test tests/nocode_user_key_release.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const crypto = require("node:crypto");

const root = path.resolve(process.env.BRIDGE_ROOT || path.join(__dirname, ".."));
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

const SERVER_KEY = "sk-server-" + "b".repeat(32);
const SEEN = "lib_ConvertigoAgentBridge.userGatewayKeysSeen";
const REGISTRY = "lib_ConvertigoAgentBridge.agentProcessRegistry.v1";
const NOCODE = { userId: "ann@example.com", skillProfile: "nocode", vibeProfile: "convertigo", provider: "vibe" };
const LOWCODE = { userId: "admin", skillProfile: "generalist", vibeProfile: "convertigo", provider: "codex" };

// a ConcurrentHashMap as the Bridge uses it
function registryOf(entries) {
  const map = new Map(entries.map((e) => [e.handle, e]));
  return {
    map,
    get: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    put: (k, v) => map.set(String(k), v),
    remove: (k) => map.delete(String(k)),
    keySet: () => { const keys = [...map.keys()]; let i = 0; return { iterator: () => ({ hasNext: () => i < keys.length, next: () => keys[i++] }) }; }
  };
}

function agent(handle, userGatewayKeys, { stoppable = true } = {}) {
  const process = { alive: true, isAlive() { return this.alive; } };
  return { handle, provider: "vibe", userGatewayKeys, ownerKey: "ann@example.com", process, stoppable, stops: 0 };
}

// engine: what the engine answers, changed by the test; clock and sleep are fake (a sleep moves the clock)
function load({ entries = [], studio = false } = {}) {
  const store = new Map();
  const registry = registryOf(entries);
  store.set(REGISTRY, registry);
  const engine = {
    project: true, sequence: true, sequenceThrows: false, symbolThrows: false,
    server: "server-test", otherSymbols: ["C8Oforms.couchdb.url", "agentbridge.gateway.url"]
  };
  const logs = [];
  const sandbox = {
    Packages: javaProxy, request: javaProxy, C8O: { agentBridge: {} },
    context: { server: { get: (k) => (store.has(k) ? store.get(k) : null), set: (k, v) => store.set(k, v), remove: (k) => store.delete(k) } },
    log: { info: (m) => logs.push(String(m)), warn: (m) => logs.push(String(m)), error: (m) => logs.push(String(m)), debug: (m) => logs.push(String(m)) }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
  const reads = { project: 0, symbol: 0 };
  sandbox.Engine = {
    isStudioMode: () => studio,
    theApp: { databaseObjectsManager: {
      getOriginalProjectByName: (name) => {
        reads.project++;
        if (name !== "C8Oforms" || !engine.project) { return null; }
        return { getSequenceByName: (s) => {
          if (engine.sequenceThrows) { throw new Error("EngineException: no sequence named " + s); }
          return s === "APIV2_TigoUserKey" && engine.sequence ? {} : null;
        } };
      },
      symbolsGetValue: (name) => {
        reads.symbol++;
        if (engine.symbolThrows) { throw new Error("symbols not ready"); }
        if (name === "C8Oforms.tigo.server.id") { return engine.server; }
        return engine.otherSymbols.indexOf(name) >= 0 ? "x" : null;
      },
      symbolsGetNames: () => {
        const names = engine.otherSymbols.concat(engine.server === null ? [] : ["C8Oforms.tigo.server.id"]);
        return { size: () => names.length };
      }
    } }
  };
  let clock = 1_000_000;
  const sleeps = [];
  // what happens to the engine while the Bridge confirms a removal (at each of its sleeps)
  let during = null;
  sandbox.now = () => clock;
  sandbox.userGatewayKeysSleep = (ms) => { sleeps.push(ms); clock += ms; if (during) { during(clock); } };
  sandbox.gatewayKeyFingerprint = (key) => crypto.createHash("sha256").update(String(key)).digest("hex").slice(0, 16);
  sandbox.requestParameter = () => "";
  sandbox.resolveProjectIdOption = () => "";
  sandbox.projectUsesFlow = () => false;
  sandbox.agentSandbox = () => ({ describe: () => JSON.stringify({ policy: "files", effective: "files", landlockAbi: 1, helper: "/h" }) });
  sandbox.readConvertigoGatewayKeyFile = () => SERVER_KEY;
  // the stop of a swept entry, as the Bridge does it, without processes
  sandbox.stopConversationSubagents = () => {};
  sandbox.forgetSessionHandle = () => {};
  sandbox.writeStartupTimings = () => {};
  sandbox.statusOf = (entry) => ({ handle: entry.handle });
  sandbox.stopEntry = (entry) => { entry.stops++; if (entry.stoppable) { entry.process.alive = false; } entry.status = "closed"; };
  return {
    sandbox, store, registry, engine, reads, sleeps, logs,
    advance: (ms) => { clock += ms; },
    during: (fn) => { during = fn; }
  };
}

function on(bench) {
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), true, "registered: on");
  assert.equal(bench.store.get(SEEN), "true");
}

test("a deliberate removal ends the per-user mode without a restart: the next No Code send runs on the server key", () => {
  const bench = load();
  on(bench);
  bench.engine.server = null;
  assert.equal(bench.sandbox.userGatewayKeysOn(NOCODE), false, "the removal, confirmed, ends the mode");
  assert.ok(bench.sleeps.length >= 2, "confirmed by reading again");
  assert.equal(bench.sleeps.reduce((a, b) => a + b, 0), 1500, "for 1.5 s from the first read");
  assert.equal(bench.store.get(SEEN), "false", "lib_ConvertigoMCP reads the same flag and follows");
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
  // what the No Code send of the Assistant b.70, now in shared mode, meets: no key asked, the server key, no refusal
  assert.equal(bench.sandbox.userGatewayKeyRefusal(NOCODE, "vibe"), null, "no gateway_credential_missing");
  assert.equal(bench.sandbox.convertigoGatewayApiKey(NOCODE, "/home"), SERVER_KEY, "the server key again");
  assert.equal(bench.sandbox.userGatewayKeyIsolationRefusal(LOWCODE, "codex", null), null, "no agent_isolation_unavailable");
  const sleeps = bench.sleeps.length;
  bench.sandbox.userGatewayKeysOn(NOCODE);
  assert.equal(bench.sleeps.length, sleeps, "the next calls do not wait");
});

test("an empty symbol (cleared, not deleted) is a removal too", () => {
  const bench = load();
  on(bench);
  bench.engine.server = "   ";
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
});

test("a symbol table being reloaded is not a removal: the symbol back within the confirmation keeps the mode", () => {
  const bench = load();
  on(bench);
  // clear-import or reloadSymbolsFromFile: other symbols already back, ours 400 ms later
  bench.engine.server = null;
  bench.during((clock) => { bench.engine.server = "server-test"; });
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), true);
  assert.equal(bench.store.get(SEEN), "true");
  assert.equal(bench.sleeps.length, 1, "stops confirming at the first read that is not a removal");
  // the confirmation starts again from zero on the next removal read
  bench.during(null);
  bench.engine.server = null;
  bench.advance(10_000);
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
  assert.equal(bench.sleeps.slice(1).reduce((a, b) => a + b, 0), 1500, "a full confirmation, not one counted from the first read");
});

test("an empty symbol table, a missing C8Oforms or sequence, a read that throws: the mode stays on, without waiting", () => {
  const cases = {
    "empty symbol table": (e) => { e.server = null; e.otherSymbols = []; },
    "C8Oforms missing (reloaded, redeployed)": (e) => { e.project = false; e.server = null; },
    "APIV2_TigoUserKey missing": (e) => { e.sequence = false; e.server = null; },
    "getSequenceByName throws": (e) => { e.sequenceThrows = true; e.server = null; },
    "symbol read throws": (e) => { e.symbolThrows = true; }
  };
  for (const [name, change] of Object.entries(cases)) {
    const bench = load({ entries: [agent("vibe-1", true)] });
    on(bench);
    change(bench.engine);
    bench.advance(60_000);
    assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), true, name);
    assert.equal(bench.sandbox.userGatewayKeysOn(NOCODE), true, name);
    assert.equal(bench.sandbox.userGatewayKeyRefusal(NOCODE, "vibe").code, "gateway_credential_missing", name + ": no server key");
    assert.equal(bench.sandbox.userGatewayKeyIsolationRefusal(LOWCODE, "codex", null).code, "agent_isolation_unavailable", name);
    assert.equal(bench.sleeps.length, 0, name + ": nothing to confirm");
    assert.equal(bench.registry.get("vibe-1").process.alive, true, name + ": its agents run on");
  }
});

test("a removal that comes with C8Oforms missing on the way is not confirmed", () => {
  const bench = load();
  on(bench);
  bench.engine.server = null;
  bench.during(() => { bench.engine.project = false; });
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), true);
  assert.equal(bench.store.get(SEEN), "true");
});

test("the agents started with a user's key are stopped before the mode ends; the others run on", () => {
  const holder = agent("vibe-ann", true);
  const shared = agent("codex-admin", false);
  const bench = load({ entries: [holder, shared] });
  on(bench);
  bench.engine.server = null;
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
  assert.equal(holder.process.alive, false, "the process holding Ann's key is stopped");
  assert.equal(bench.registry.get("vibe-ann"), null, "and leaves the registry, as an idle sweep does");
  assert.equal(shared.process.alive, true, "an agent without a user's key is left alone");
  assert.ok(bench.logs.some((l) => /per-user mode ended/.test(l)));
  assert.ok(!bench.logs.join("\n").includes("sk-"), "no key in the log");
});

test("an agent with a user's key that cannot be stopped keeps the mode on, until it is gone", () => {
  const stuck = agent("vibe-ann", true, { stoppable: false });
  const bench = load({ entries: [stuck] });
  on(bench);
  bench.engine.server = null;
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), true, "still on: an unconfined agent could read its key");
  assert.equal(bench.store.get(SEEN), "true");
  assert.equal(bench.registry.get("vibe-ann"), stuck, "kept known, to be stopped again");
  assert.equal(bench.sandbox.userGatewayKeyIsolationRefusal(LOWCODE, "codex", null).code, "agent_isolation_unavailable");
  stuck.stoppable = true;
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false, "stopped at the next call: the mode ends");
  assert.ok(stuck.stops >= 2, "tried again at each call");
});

test("registering again turns the mode back on at once", () => {
  const bench = load();
  on(bench);
  bench.engine.server = null;
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
  bench.engine.server = "server-test-2";
  const sleeps = bench.sleeps.length;
  assert.equal(bench.sandbox.userGatewayKeysOn(NOCODE), true);
  assert.equal(bench.sleeps.length, sleeps, "no wait");
  assert.equal(bench.store.get(SEEN), "true");
  assert.equal(bench.sandbox.userGatewayKeyRefusal(NOCODE, "vibe").code, "gateway_credential_missing", "the user's key again");
});

test("a server that never had per-user keys and the Studio read as before, without waiting", () => {
  const never = load();
  never.engine.server = null;
  assert.equal(never.sandbox.serverUsesUserGatewayKeys(), false);
  assert.equal(never.sandbox.userGatewayKeysOn(NOCODE), false);
  assert.equal(never.sleeps.length, 0);
  assert.equal(never.store.has(SEEN), false, "nothing marked");
  const studio = load({ studio: true });
  assert.equal(studio.sandbox.serverUsesUserGatewayKeys(), false);
  assert.equal(studio.sandbox.userGatewayKeysOn(NOCODE), false);
  assert.equal(studio.reads.project + studio.reads.symbol, 0, "the Studio reads nothing");
  assert.equal(studio.store.has(SEEN), false);
});

test("two calls on the same removal: the second waits only what is left of the confirmation", () => {
  const bench = load();
  on(bench);
  bench.engine.server = null;
  // a first call reads the removal (another thread, still confirming): the time of that read is kept
  bench.sandbox.userGatewayKeysOffSince(false);
  bench.advance(1000);
  assert.equal(bench.sandbox.serverUsesUserGatewayKeys(), false);
  assert.equal(bench.sleeps.reduce((a, b) => a + b, 0), 500);
});
