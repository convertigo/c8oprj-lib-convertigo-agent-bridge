// A new No Code user on a server with per-user Tigo keys (tigo-nocode-contract.md section 8) opens the panel before
// any key of theirs exists: the settings read carries no key handle, and the user has no Vibe home yet (no config.toml,
// so vibeSettings answers catalogLoaded false). The settings probe is a Vibe start, refused without the user's key: the
// gateway offer is the catalog instead, so the convertigo provider is ready and the user reaches the first real start,
// which brings the key and writes the home. A read with the key, a server without per-user keys and the other providers
// probe as before.
// node --test tests/nocode_new_user_settings.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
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

const USER_KEY = "sk-user-" + "a".repeat(32);
const HANDLE = "lib_ConvertigoAssistant.gatewayKey.0123456789abcdef";
const NOCODE = { userId: "ann@example.com", skillProfile: "nocode", vibeProfile: "convertigo", provider: "convertigo" };

function load({ studio = false, userKeySequence = true, registered = true, store = {} } = {}) {
  const map = new Map(Object.entries(store));
  const server = { get: (key) => (map.has(key) ? map.get(key) : null), set: (key, value) => map.set(key, value), remove: (key) => map.delete(key) };
  const sandbox = { Packages: javaProxy, context: { server }, request: javaProxy, log: javaProxy, C8O: { agentBridge: {} } };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8"), sandbox, { filename: "agent_bridge_vibe.js" });
  sandbox.Engine = {
    isStudioMode: () => studio,
    theApp: { databaseObjectsManager: {
      getOriginalProjectByName: (name) => (name === "C8Oforms"
        ? { getSequenceByName: (sequence) => (sequence === "APIV2_TigoUserKey" && userKeySequence ? {} : null) } : null),
      symbolsGetValue: (name) => (name === "C8Oforms.tigo.server.id" && registered ? "server-test" : null)
    } }
  };
  sandbox.now = () => Date.now();
  sandbox.requestParameter = () => "";
  const starts = [];
  sandbox.C8O.agentBridge.vibeStart = (options) => {
    starts.push(options);
    return { ok: true, providerSettings: { id: "vibe", models: [{ id: "probed", reasoningLevels: [] }] } };
  };
  sandbox.C8O.agentBridge.vibeClose = () => {};
  return { sandbox, starts };
}

// The provider vibeSettings answers for a user without a Vibe home: ready runtime, the gateway offer, no catalog.
function newUserProvider() {
  return {
    id: "convertigo", label: "Convertigo", harness: "vibe", profile: "convertigo",
    gateway: { url: "https://gateway.example/v1", model: "codex", models: ["codex", "deepseek-v4-1-flash-1017"], efforts: {}, claudeModels: {} },
    status: "ready", ready: true, catalogLoaded: false, defaultModel: "codex",
    models: [{ id: "codex", label: "codex", reasoningLevels: [] }, { id: "deepseek-v4-1-flash-1017", label: "deepseek-v4-1-flash-1017", reasoningLevels: [] }],
    authentication: { configured: true, method: "user_key", status: "managed" },
    source: { type: "fallback", ok: false, error: "" }
  };
}

// The panel's test (Assistant Page.isAgentProviderReady)
const panelReady = (provider) => provider.catalogLoaded !== false && (provider.ready === true || provider.status === "ready");

test("new user, per-user keys, no home, no handle: the convertigo provider is ready, without a Vibe start", () => {
  const { sandbox, starts } = load();
  const provider = sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({}, NOCODE), newUserProvider());
  assert.equal(starts.length, 0, "no probe: it would be refused without the user's key");
  assert.equal(provider.catalogLoaded, true);
  assert.equal(panelReady(provider), true);
  assert.deepEqual(Array.from(provider.models, (model) => model.id), ["codex", "deepseek-v4-1-flash-1017"]);
  assert.ok(provider.models.some((model) => model.id === provider.defaultModel), "the default model is offered");
  assert.equal(provider.source.discoveryError, undefined);
  assert.equal(provider.source.modelCatalogRefreshRequired, true, "not kept as a probed catalog: a read with the key probes");
  assert.equal(provider.source.settingsCachedAt, 0);
  // what the settings route checks next keeps it ready
  const checked = sandbox.requireProviderAuthentication(sandbox.requireCachedProviderConfiguration(provider));
  assert.equal(panelReady(checked), true);
  assert.equal(sandbox.providerSettingsCacheFresh(checked, 60000), false);
});

test("a read with the user's key probes as before", () => {
  const bundle = JSON.stringify({ key: USER_KEY, owner: NOCODE.userId, expiresAt: Date.now() + 600000 });
  const { sandbox, starts } = load({ store: { [HANDLE]: bundle } });
  const provider = sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({ gatewayKeyHandle: HANDLE }, NOCODE), newUserProvider());
  assert.equal(starts.length, 1);
  assert.equal(starts[0].gatewayKeyHandle, HANDLE);
  assert.equal(starts[0].settingsProbe, true);
  assert.equal(provider.id, "convertigo");
});

test("an expired or foreign handle is no key: the offer, no probe", () => {
  const foreign = JSON.stringify({ key: USER_KEY, owner: "bob@example.com", expiresAt: Date.now() + 600000 });
  for (const store of [{}, { [HANDLE]: foreign }]) {
    const { sandbox, starts } = load({ store });
    const provider = sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({ gatewayKeyHandle: HANDLE }, NOCODE), newUserProvider());
    assert.equal(starts.length, 0);
    assert.equal(panelReady(provider), true);
  }
});

test("without per-user keys (window closed, Studio, a C8Oforms without user keys) the server-key path probes as before", () => {
  for (const setup of [{ registered: false }, { studio: true }, { userKeySequence: false }]) {
    const { sandbox, starts } = load(setup);
    sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({}, NOCODE), newUserProvider());
    assert.equal(starts.length, 1, JSON.stringify(setup));
  }
});

test("a Studio session, the Vibe provider and a provider without an offer probe as before", () => {
  const studioSession = load();
  studioSession.sandbox.C8O.agentBridge.discoverVibeSettings({ userId: "studio", skillProfile: "generalist", vibeProfile: "convertigo" }, newUserProvider());
  assert.equal(studioSession.starts.length, 1, "a generalist session");
  const vibe = load();
  vibe.sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({}, NOCODE, { vibeProfile: "mistral" }),
    Object.assign(newUserProvider(), { id: "vibe", profile: "mistral", gateway: null }));
  assert.equal(vibe.starts.length, 1, "the Vibe provider on Mistral");
  const noOffer = load();
  noOffer.sandbox.C8O.agentBridge.discoverVibeSettings(Object.assign({}, NOCODE), Object.assign(newUserProvider(), { gateway: { models: [] } }));
  assert.equal(noOffer.starts.length, 1, "no offer to show");
});
