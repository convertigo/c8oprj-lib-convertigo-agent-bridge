// The first presence read of a server (a panel start) with no usable gateway-models.json: none yet, or one read on
// another gateway (the symbol agentbridge.gateway.url changed). It offered the default model only, with the levels of
// the Vibe catalog, and the panel showed High for Mistral Large 4 while its turn ran at another level (11/12). It now
// reads /models once with the short timeouts and offers every listed model; a model whose efforts were not probed yet
// offers no level, and its default is the level a turn applies.
// node --test tests/gateway_presence_first_read.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const javaProxy = new Proxy(function () {}, { get(_t, p) { if (p === Symbol.toPrimitive) return () => ""; return javaProxy; }, apply() { return javaProxy; }, construct() { return javaProxy; } });
global.Packages = javaProxy; global.context = javaProxy; global.log = javaProxy; global.C8O = { agentBridge: {} };
const root = path.resolve(__dirname, "..");
for (const name of ["common", "vibe"]) vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"));

const DEEPSEEK = "mistral/deepseek-v4-1-flash-1017";
const LARGE = "mistral/mistral-large-4";
const GLM = "mistral/zai-glm-5-3";
const TTL = CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS;

function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { Object.assign(global, saved); }
}

// A server's gateway-models.json in a temporary folder, the gateway faked; initial is written as it is (its own url).
function server(run, initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-first-read-"));
  const file = path.join(dir, "gateway-models.json");
  if (initial) fs.writeFileSync(file, JSON.stringify(initial));
  const calls = { fetch: [], probe: [] };
  const state = { clock: 5000000, list: [DEEPSEEK, GLM, LARGE] };
  const cacheFile = { isFile: () => fs.existsSync(file), getParentFile: () => ({}), toString: () => file };
  try {
    return withGlobals({
      now: () => state.clock,
      configuredGatewayUrl: () => "",
      convertigoGatewayModelsCacheFile: () => cacheFile,
      readTextFile: (f) => fs.readFileSync(String(f), "utf8"),
      writeTextFile: (f, text) => fs.writeFileSync(String(f), String(text)),
      ensureDirectory: () => {},
      convertigoGatewayApiKey: () => "synthetic-test-key",
      userGatewayKeysOn: () => false,
      gatewayKeyFingerprint: () => "fingerprint",
      fetchConvertigoGatewayModelIds: (_options, _key, timeouts) => { calls.fetch.push(timeouts || null); return state.list.slice(); },
      probeGatewayModelEfforts: (_options, _key, name) => { calls.probe.push(name); return ["low", "high", "max"]; }
    }, () => run({ state, calls, exists: () => fs.existsSync(file), read: () => JSON.parse(fs.readFileSync(file, "utf8")) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (typeof forgetGatewayPresenceListAttempts === "function") forgetGatewayPresenceListAttempts();
  }
}

const presence = { runtimePresenceOnly: "true" };
const sorted = (list) => Array.from(list).sort();

test("no gateway-models.json yet: the first presence read lists the gateway's models, once, with the short timeouts", () => {
  server(({ state, calls, read }) => {
    assert.deepEqual(sorted(convertigoGatewayModelNames(presence, "")), sorted([DEEPSEEK, GLM, LARGE]));
    assert.deepEqual(calls.fetch, [GATEWAY_MODELS_PRESENCE_TIMEOUTS], "one read of /models, the list only");
    assert.deepEqual(calls.probe, [], "no effort probe on a presence read");
    const saved = read();
    assert.equal(saved.url, CONVERTIGO_LLM_GATEWAY_URL);
    assert.deepEqual(sorted(saved.models), sorted([DEEPSEEK, GLM, LARGE]));
    assert.equal(saved.at, 0, "no full read yet: the next full read probes the efforts");
    assert.equal(saved.listAt, state.clock);
    // the next presence read takes that list without calling the gateway again
    state.clock += 1000;
    assert.deepEqual(sorted(convertigoGatewayModelNames(presence, "")), sorted([DEEPSEEK, GLM, LARGE]));
    assert.equal(calls.fetch.length, 1);
  });
});

test("a gateway-models.json read on another gateway: the first presence read lists the current gateway's models", () => {
  server(({ calls, read }) => {
    assert.deepEqual(sorted(convertigoGatewayModelNames(presence, "")), sorted([DEEPSEEK, GLM, LARGE]));
    assert.deepEqual(calls.fetch, [GATEWAY_MODELS_PRESENCE_TIMEOUTS]);
    assert.equal(read().url, CONVERTIGO_LLM_GATEWAY_URL, "the list now belongs to the current gateway");
  }, { url: "http://127.0.0.1:38962/v1", at: 4999000, listAt: 4999000, keySha: "other", models: [LARGE], efforts: {}, effortsAt: {} });
});

test("no usable list and a gateway that does not answer: the default model, and no new try before the delay", () => {
  server(({ state, calls, exists }) => {
    state.list = [];
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [CONVERTIGO_LLM_GATEWAY_MODEL]);
    assert.equal(calls.fetch.length, 1);
    assert.equal(exists(), false, "an empty answer writes no list");
    state.clock += 1000;
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [CONVERTIGO_LLM_GATEWAY_MODEL]);
    assert.equal(calls.fetch.length, 1, "each panel start does not wait on a gateway that does not answer");
    state.clock += TTL;
    state.list = [LARGE, GLM];
    assert.deepEqual(sorted(convertigoGatewayModelNames(presence, "")), sorted([GLM, LARGE]));
    assert.equal(calls.fetch.length, 2, "tried again after the delay");
  });
});

test("a dry run never calls, with or without a list", () => {
  server(({ calls }) => {
    assert.deepEqual(convertigoGatewayModelNames({ runtimePresenceOnly: "true", dryRun: "true" }, ""), [CONVERTIGO_LLM_GATEWAY_MODEL]);
    assert.equal(calls.fetch.length, 0);
  });
});

// The levels the Vibe catalog offered while the gateway had not been probed: Low, High, Max, sitting on High.
const CATALOG = () => ({ id: "convertigo", supports: { reasoning: true }, reasoningMode: "runtime_selectable", models: [
  { id: "mistral-large-4", label: "mistral-large-4", provider: "convertigo", defaultReasoning: "high",
    reasoningLevels: [{ id: "low", label: "Low" }, { id: "high", label: "High" }, { id: "max", label: "Max" }] }] });

// The level a turn of this model runs at when nobody chose one (vibeGatewayModelSpecs: thinking)
function appliedLevel(alias, efforts) {
  const accepted = Object.prototype.hasOwnProperty.call(efforts, alias) ? efforts[alias] : null;
  return gatewayEffortFor(vibeModelDefaultThinking(alias) || CONVERTIGO_LLM_GATEWAY_THINKING, accepted);
}

test("a model whose efforts were not probed yet offers no level, and its default is the level its turn applies", () => {
  const provider = CATALOG();
  provider.gateway = { models: ["mistral-large-4", "deepseek-v4-1-flash-1017"], efforts: {} };
  applyGatewayOfferToProvider(provider);
  for (const model of provider.models) {
    assert.deepEqual(model.reasoningLevels, [], model.id + ": no level is shown before the probe");
    assert.equal(model.defaultReasoning, appliedLevel(model.id, {}), model.id + ": the level its turn applies");
  }
  assert.equal(provider.supports.reasoning, false, "nothing to choose yet");
});

test("probed efforts: the levels shown are the accepted ones and the default shown is the level the turn applies", () => {
  const efforts = { "mistral-large-4": ["low", "medium", "high", "max"], "deepseek-v4-1-flash-1017": ["low", "high", "max"] };
  const provider = CATALOG();
  provider.gateway = { models: ["mistral-large-4", "deepseek-v4-1-flash-1017"], efforts };
  applyGatewayOfferToProvider(provider);
  const byId = Object.fromEntries(provider.models.map((model) => [model.id, model]));
  assert.deepEqual(Array.from(byId["mistral-large-4"].reasoningLevels, (level) => level.id), ["low", "medium", "high", "max"]);
  assert.deepEqual(Array.from(byId["deepseek-v4-1-flash-1017"].reasoningLevels, (level) => level.id), ["low", "high", "max"]);
  for (const model of provider.models) {
    const shown = model.defaultReasoning;
    assert.equal(shown, appliedLevel(model.id, efforts), model.id);
    assert.ok(model.reasoningLevels.some((level) => level.id === shown), model.id + ": the default is one of the levels shown");
  }
  assert.equal(byId["mistral-large-4"].defaultReasoning, "medium");
});
