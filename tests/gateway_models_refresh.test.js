// How the gateway model list stays current. A presence read (a panel start, a conversation created) serves the cached
// list and reads /models again, the list only, when that list is older than the cache delay; a full read probes the new
// models only; a model the provider refuses leaves the offer until a full read finds it allowed.
// node --test tests/gateway_models_refresh.test.js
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

// Runs with globals of the Bridge replaced, then puts them back.
function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { Object.assign(global, saved); }
}

// A server's gateway-models.json in a temporary folder, the gateway and its probes faked.
function server(run, initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gateway-models-"));
  const file = path.join(dir, "gateway-models.json");
  if (initial) fs.writeFileSync(file, JSON.stringify(Object.assign({ url: CONVERTIGO_LLM_GATEWAY_URL }, initial)));
  const calls = { fetch: [], probe: [] };
  const state = { clock: 1000000, list: [DEEPSEEK, GLM, LARGE], probe: () => ["low", "high", "max"] };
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
      probeGatewayModelEfforts: (_options, _key, name) => { calls.probe.push(name); return state.probe(name); }
    }, () => run({ state, calls, read: () => JSON.parse(fs.readFileSync(file, "utf8")) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const presence = { runtimePresenceOnly: "true" };
const EFFORTS = { [GLM]: ["low", "medium", "high", "max"], [LARGE]: ["low", "medium", "high", "max"] };

test("a fresh list on a presence read makes no HTTP call", () => {
  server(({ state, calls }) => {
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [GLM, LARGE]);
    // read 10 ms ago: still fresh 1 ms before the delay ends
    state.clock += TTL - 11;
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [GLM, LARGE]);
    assert.deepEqual(calls, { fetch: [], probe: [] });
  }, { at: 1000000 - 10, keySha: "fingerprint", models: [GLM, LARGE], efforts: EFFORTS, effortsAt: {} });
});

test("a stale list on a presence read gives the gateway's list at once: the list only, short timeouts, no probe", () => {
  server(({ state, calls, read }) => {
    // the key gained DeepSeek and lost GLM 5.3 since the last read
    state.list = [DEEPSEEK, LARGE];
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [DEEPSEEK, LARGE]);
    assert.deepEqual(calls.fetch, [GATEWAY_MODELS_PRESENCE_TIMEOUTS]);
    assert.ok(GATEWAY_MODELS_PRESENCE_TIMEOUTS.connect + GATEWAY_MODELS_PRESENCE_TIMEOUTS.socket <= 4000, "a presence read waits 4 s at most");
    assert.deepEqual(calls.probe, [], "no effort probe on a presence read");
    const saved = read();
    assert.deepEqual(saved.models, [DEEPSEEK, LARGE]);
    assert.equal(saved.at, 1000000 - TTL - 1, "the full read's time is kept: the next full read probes the new model");
    assert.equal(saved.listAt, state.clock);
    assert.deepEqual(saved.efforts, { [LARGE]: EFFORTS[LARGE] }, "the efforts of the models still listed");
    assert.equal(saved.keySha, "fingerprint");
    // the next presence reads wait the delay again
    state.clock += TTL - 1;
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [DEEPSEEK, LARGE]);
    assert.equal(calls.fetch.length, 1);
    // a new model has no efforts until a full read probes it, then it probes the new model only
    assert.equal(convertigoGatewayModelEfforts({}, DEEPSEEK), null);
    assert.deepEqual(convertigoGatewayModelNames({}, ""), [DEEPSEEK, LARGE]);
    assert.deepEqual(calls.probe, [DEEPSEEK]);
    assert.deepEqual(convertigoGatewayModelEfforts({}, DEEPSEEK), ["low", "high", "max"]);
  }, { at: 1000000 - TTL - 1, keySha: "fingerprint", models: [GLM, LARGE], efforts: EFFORTS, effortsAt: {} });
});

test("a gateway that does not answer leaves the cached list, and is not asked again before the delay", () => {
  server(({ state, calls, read }) => {
    state.list = [];
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [GLM, LARGE]);
    assert.equal(calls.fetch.length, 1);
    assert.equal(read().listAt, state.clock);
    assert.deepEqual(read().models, [GLM, LARGE]);
    state.clock += 1000;
    convertigoGatewayModelNames(presence, "");
    assert.equal(calls.fetch.length, 1);
  }, { at: 1000000 - TTL - 1, keySha: "fingerprint", models: [GLM, LARGE], efforts: EFFORTS, effortsAt: {} });
});

test("without a cached list a presence read stays offline, and a dry run never calls", () => {
  server(({ calls }) => {
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [CONVERTIGO_LLM_GATEWAY_MODEL]);
    assert.equal(calls.fetch.length, 0);
  });
  server(({ calls }) => {
    assert.deepEqual(convertigoGatewayModelNames({ runtimePresenceOnly: "true", dryRun: "true" }, ""), [GLM, LARGE]);
    assert.equal(calls.fetch.length, 0);
  }, { at: 1, models: [GLM, LARGE], efforts: EFFORTS });
});

test("a model the provider refuses at the effort probe leaves the offer until a full read finds it allowed", () => {
  server(({ state, calls, read }) => {
    state.probe = (name) => (name === DEEPSEEK ? GATEWAY_MODEL_REFUSED : ["low", "high", "max"]);
    assert.deepEqual(convertigoGatewayModelNames({}, ""), [GLM, LARGE]);
    assert.ok(read().refused[DEEPSEEK] > 0);
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [GLM, LARGE], "presence reads keep it out");
    // a start that asks for it gets the default model
    assert.equal(convertigoGatewayDefaultAlias({ model: "deepseek-v4-1-flash-1017" }, convertigoGatewayModelNames(presence, "")), "mistral-large-4");
    // still refused at the next full read: probed again, one model only
    state.clock += TTL + 1;
    calls.probe.length = 0;
    assert.deepEqual(convertigoGatewayModelNames({}, ""), [GLM, LARGE]);
    assert.deepEqual(calls.probe, [DEEPSEEK]);
    // the gateway's tier now gives it: back in the offer, with its efforts
    state.probe = () => ["low", "high", "max"];
    state.clock += TTL + 1;
    assert.deepEqual(convertigoGatewayModelNames({}, ""), [DEEPSEEK, GLM, LARGE]);
    assert.deepEqual(read().refused, {});
    assert.deepEqual(read().efforts[DEEPSEEK], ["low", "high", "max"]);
  }, { at: 1, keySha: "fingerprint", models: [GLM, LARGE], efforts: EFFORTS, effortsAt: {} });
});

test("a refused model is never the only reason for an empty offer", () => {
  assert.deepEqual(offeredGatewayModels({ models: [DEEPSEEK], refused: { [DEEPSEEK]: 5 } }), [DEEPSEEK]);
  assert.deepEqual(offeredGatewayModels({ models: [DEEPSEEK, LARGE] }), [DEEPSEEK, LARGE]);
});

// What Vibe 3.1.5 reported on test-nocode (2026-12-08) for a turn on a model outside the Mistral tier.
const REFUSED_TURN = "The model provider refused this request: litellm.APIError: APIError: MistralException - " +
  "{\"object\":\"error\",\"message\":\"This model is not available in your subscription tier\",\"type\":\"tier_not_allowed\",\"param\":null,\"code\":\"1910\",\"raw_status_code\":403}\n\n" +
  "LiteLLM: model group 'mistral/deepseek-v4-1-flash-1017' failed with the error above. No fallback was attempted.";

test("a turn the provider refuses for its model names the model plainly and takes it out of the offer", () => {
  server(({ read }) => {
    const entry = { provider: "vibe", vibeProfile: "convertigo", model: "deepseek-v4-1-flash-1017", workspaceRoot: "/ws" };
    const turn = noteGatewayModelRefusal(entry, "turn/error", { requestId: 7, method: "session/prompt", error: { code: -32603, message: REFUSED_TURN } });
    assert.equal(turn.error.message, "model_not_allowed: The gateway does not give access to the model deepseek-v4-1-flash-1017 (tier_not_allowed). Choose another model.");
    assert.equal(turn.error.code, -32603);
    assert.equal(turn.requestId, 7);
    assert.deepEqual(turn.modelRefused, { code: "model_not_allowed", model: "deepseek-v4-1-flash-1017", retryable: false });
    assert.ok(read().refused[DEEPSEEK] > 0);
    assert.deepEqual(convertigoGatewayModelNames(presence, ""), [GLM, LARGE]);
    const response = noteGatewayModelRefusal(entry, "acp/response_error", { id: 7, method: "session/prompt", response: { id: 7, error: { code: -32603, message: REFUSED_TURN } } });
    assert.match(response.response.error.message, /^model_not_allowed: .*deepseek-v4-1-flash-1017/);
    assert.equal(response.response.id, 7);
    assert.doesNotMatch(JSON.stringify(response), /MistralException/);
    // other errors, other sessions and other events are left alone
    const other = { error: { code: -32603, message: "Internal error" } };
    assert.equal(noteGatewayModelRefusal(entry, "turn/error", other), other);
    assert.equal(noteGatewayModelRefusal(Object.assign({}, entry, { vibeProfile: "mistral" }), "turn/error", { error: { message: REFUSED_TURN } }).error.message, REFUSED_TURN, "a personal Mistral key is not the gateway's");
    assert.equal(noteGatewayModelRefusal(entry, "progress/message", { text: REFUSED_TURN }).text, REFUSED_TURN);
  }, { at: 1, keySha: "fingerprint", models: [DEEPSEEK, GLM, LARGE], efforts: EFFORTS, effortsAt: {} });
});

test("the effort probe tells a refused model from a timeout or a budget", () => {
  const answers = [];
  withGlobals({ postGatewayChatCompletion: () => answers.shift() }, () => {
    answers.push({ status: 403, text: JSON.stringify({ error: { message: "litellm.APIError: MistralException - {\"type\":\"tier_not_allowed\",\"code\":\"1910\"}", code: "403" } }) });
    assert.equal(probeGatewayModelEffort({}, "synthetic-test-key", DEEPSEEK, "low"), "refused");
    answers.push({ status: 400, text: "reasoning_effort 'medium' is not supported for this model" });
    assert.equal(probeGatewayModelEffort({}, "synthetic-test-key", DEEPSEEK, "medium"), "no");
    answers.push(null);
    assert.equal(probeGatewayModelEffort({}, "synthetic-test-key", DEEPSEEK, "low"), "unknown");
    // the Convertigo gateway for a model the key's team does not hold (bench key on DeepSeek, 2026-12-09)
    answers.push({ status: 403, text: JSON.stringify({ error: { message: "The requested model 'mistral/deepseek-v4-1-flash-1017' is not available for this API key, or the model name is invalid. Check the models available to you and try again.", type: "team_model_access_denied", param: "model", code: "403" } }) });
    assert.equal(probeGatewayModelEffort({}, "synthetic-test-key", DEEPSEEK, "low"), "refused");
    answers.push({ status: 403, text: "{\"type\":\"tier_not_allowed\"}" });
    assert.equal(probeGatewayModelEfforts({}, "synthetic-test-key", DEEPSEEK), GATEWAY_MODEL_REFUSED, "one request, then it stops");
    assert.equal(answers.length, 0);
  });
});
