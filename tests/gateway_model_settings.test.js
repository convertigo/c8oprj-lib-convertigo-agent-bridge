// Settings per model for a gateway whose models the Bridge does not know (a customer's own OpenAI-compatible endpoint,
// vLLM or TGI, set with agentbridge.gateway.url): the global symbol agentbridge.gateway.models gives a model its window,
// compaction threshold, output cap, images, reasoning and prices, and wins over the tables. The side functions
// (agentbridge.gateway.flash_model, .verifier_model, .vision_model) take a model the gateway lists, the default model,
// or are off; never a name of the Convertigo gateway sent to another gateway that does not list it.
// node --test tests/gateway_model_settings.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const javaProxy = new Proxy(function () {}, { get(_t, p) { if (p === Symbol.toPrimitive) return () => ""; return javaProxy; }, apply() { return javaProxy; }, construct() { return javaProxy; } });
global.Packages = javaProxy; global.context = javaProxy; global.C8O = { agentBridge: {} };
const warnings = [];
global.log = { warn: (m) => warnings.push(String(m)), info() {}, debug() {}, error() {}, isDebugEnabled: () => false };
const root = path.resolve(__dirname, "..");
for (const name of ["common", "vibe"]) vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"));

const CLIENT = "client-llm-27b";
const LARGE = "mistral/mistral-large-4";
const GLM = "mistral/zai-glm-5-3";
const DEEPSEEK = "mistral/deepseek-v4-1-flash-1017";
const CLIENT_SETTINGS = { [CLIENT]: { contextWindow: 131072, maxOutputTokens: 16384, images: false, reasoning: false, inputPrice: 0, cachedInputPrice: 0, outputPrice: 0 } };

// Runs with the global symbols of `symbols` (name -> value) and other globals replaced, then puts them back.
function withSymbols(symbols, run, fakes = {}) {
  const all = Object.assign({ Engine: { theApp: { databaseObjectsManager: { symbolsGetValue: (name) => (symbols[name] == null ? null : symbols[name]) } } } }, fakes);
  const saved = {};
  for (const [name, value] of Object.entries(all)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { Object.assign(global, saved); }
}
const models = (value) => ({ "agentbridge.gateway.models": typeof value === "string" ? value : JSON.stringify(value) });

test("the settings are read field by field: a wrong field is left out alone, with one warning naming it", () => {
  const lines = [];
  const parsed = parseGatewayModelSettings(JSON.stringify({
    [CLIENT]: { contextWindow: 131072, compactAt: 200000, maxOutputTokens: "16k", images: "yes", reasoning: false, colour: "red", outputPrice: -1 },
    "hosted_vllm/other": { contextWindow: 1024 },
    "bad name!": { images: true },
    "list-not-object": [1, 2]
  }), (m) => lines.push(m));
  assert.deepEqual(parsed[CLIENT], { contextWindow: 131072, reasoning: false });
  assert.deepEqual(parsed["hosted_vllm/other"], {}, "a window below 8192 is out of range");
  assert.equal(parsed["bad name!"], undefined);
  assert.equal(parsed["list-not-object"], undefined);
  for (const expected of [/compactAt ignored, it must be below contextWindow \(131072\)/, /maxOutputTokens ignored, it must be a whole number/,
    /images ignored, it must be true or false/, /unknown field colour ignored/, /outputPrice ignored/, /hosted_vllm\/other: contextWindow ignored/,
    /"bad name!" ignored: not a model id/, /list-not-object ignored: its settings must be a JSON object/]) {
    assert.ok(lines.some((l) => expected.test(l)), expected + " in " + JSON.stringify(lines));
  }
  assert.deepEqual(parseGatewayModelSettings("{not json", (m) => lines.push(m)), {});
  assert.match(lines[lines.length - 1], /ignored, not JSON/);
  assert.deepEqual(parseGatewayModelSettings("[1]", (m) => lines.push(m)), {});
  assert.match(lines[lines.length - 1], /ignored, it must be a JSON object/);
  assert.deepEqual(parseGatewayModelSettings("", () => assert.fail("no warning when not set")), {});
});

test("the symbol's warnings go to the engine log once per value", () => {
  warnings.length = 0;
  withSymbols(models("{oops"), () => { vibeContextWindowFor(CLIENT); vibeContextWindowFor(CLIENT); vibeCompactThresholdFor(CLIENT); });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /^Global symbol agentbridge\.gateway\.models: ignored, not JSON/);
  withSymbols(models("{oops2"), () => vibeContextWindowFor(CLIENT));
  assert.equal(warnings.length, 2, "a new value is read again");
});

test("an unknown model without settings keeps the behaviour of before", () => {
  withSymbols({}, () => {
    assert.equal(vibeContextWindowFor(CLIENT), 0, "no window declared");
    assert.equal(vibeCompactThresholdFor(CLIENT), 200000);
    assert.equal(vibeMaxOutputTokensFor(CLIENT), 0);
    assert.equal(gatewayModelSupportsImages(CLIENT), false);
    assert.deepEqual(vibeModelPricesFor(CLIENT), vibeModelPricesFor(GLM), "the GLM 5.3 prices");
  });
});

test("a model's settings set its window, threshold, output cap, images and prices; by its id or its alias", () => {
  withSymbols(models(CLIENT_SETTINGS), () => {
    assert.equal(vibeContextWindowFor(CLIENT), 131072);
    assert.equal(vibeContextWindowFor("hosted_vllm/" + CLIENT), 131072, "the gateway's id with a provider path finds the alias");
    assert.equal(vibeMaxOutputTokensFor(CLIENT), 16384);
    // 85 % of the window is 111,411; the output cap and 8,192 below the window is 106,496: the lower one
    assert.equal(vibeCompactThresholdFor(CLIENT), 131072 - 16384 - 8192);
    assert.equal(gatewayModelSupportsImages(CLIENT), false);
    assert.deepEqual(vibeModelPricesFor(CLIENT), { inputPrice: "0", cachedInputPrice: "0", outputPrice: "0" });
    assert.deepEqual(convertigoGatewayModelEfforts({}, CLIENT), [], "reasoning: false, no level");
  });
  withSymbols(models({ [CLIENT]: { contextWindow: 131072 } }), () => {
    assert.equal(vibeCompactThresholdFor(CLIENT), Math.floor(131072 * 0.85), "85 % of the window without an output cap");
  });
  withSymbols(models({ [CLIENT]: { contextWindow: 32768, maxOutputTokens: 30000 } }), () => {
    assert.equal(vibeCompactThresholdFor(CLIENT), 16384, "never under half the window");
  });
  withSymbols(models({ [CLIENT]: { contextWindow: 131072, compactAt: 100000 } }), () => {
    assert.equal(vibeCompactThresholdFor(CLIENT), 100000, "an explicit threshold wins");
  });
  withSymbols(models({ [CLIENT]: { compactAt: 90000, inputPrice: 0.2 } }), () => {
    assert.equal(vibeContextWindowFor(CLIENT), 0);
    assert.equal(vibeCompactThresholdFor(CLIENT), 90000, "a threshold without a window");
    assert.deepEqual(vibeModelPricesFor(CLIENT), { inputPrice: "0.2", cachedInputPrice: "0.2", outputPrice: vibeModelPricesFor(GLM).outputPrice },
      "a cached input without its own price costs the input price; the rest keeps the default");
  });
});

test("a setting wins over the tables of the Convertigo gateway's models, which stay their default", () => {
  withSymbols({}, () => {
    assert.equal(vibeContextWindowFor(LARGE), 1000000);
    assert.equal(vibeCompactThresholdFor(LARGE), 950000);
    assert.equal(vibeMaxOutputTokensFor(LARGE), 262144);
    assert.equal(gatewayModelSupportsImages(LARGE), true);
  });
  withSymbols(models({ "mistral-large-4": { contextWindow: 262144, images: false } }), () => {
    assert.equal(vibeContextWindowFor(LARGE), 262144);
    assert.equal(vibeMaxOutputTokensFor(LARGE), 0, "the table's cap is not below the new window: left out");
    assert.equal(vibeCompactThresholdFor(LARGE), Math.floor(262144 * 0.85));
    assert.equal(gatewayModelSupportsImages(LARGE), false);
    assert.equal(vibeContextWindowFor(GLM), 1000000, "the other models keep their tables");
  });
});

test("the Vibe config of a home on the customer's gateway carries the settings", () => {
  let config = "";
  withSymbols(Object.assign(models(CLIENT_SETTINGS), { "agentbridge.gateway.url": "http://127.0.0.1:18999/v1" }), () => {
    writeLocalVibeConfig("/managed/home", "http://localhost:18082/convertigo/api/mcp", CLIENT, {
      vibeProfile: "convertigo", gatewayModelIds: [CLIENT]
    });
  }, { writeTextFile: (_file, text) => { config = String(text); }, ensureDirectory: () => {} });
  const block = config.split("[[models]]").find((b) => b.includes('name = "' + CLIENT + '"'));
  assert.ok(block, config);
  assert.match(config, /^api_base = "http:\/\/127\.0\.0\.1:18999\/v1"$/m);
  assert.match(config, /^active_model = "client-llm-27b"$/m);
  assert.match(config, /^auto_compact_threshold = 106496$/m, "the session's own threshold");
  assert.match(block, /\nmax_context_length = 131072\n/);
  assert.match(block, /\nauto_compact_threshold = 106496\n/);
  assert.match(block, /\nmax_output_tokens = 16384\n/);
  assert.match(block, /\nsupports_images = false\n/);
  assert.match(block, /\ninput_price = 0\n/);
  assert.match(block, /\noutput_price = 0\n/);
  assert.match(block, /\ncached_input_price = 0\n/);
  assert.doesNotMatch(block, /thinking =/, "reasoning: false sends no reasoning effort");
  assert.doesNotMatch(config, /llm\.convertigo\.com/);
});

test("the models fingerprint is unchanged without settings, and follows the output cap and images with them", () => {
  const fingerprint = (symbols) => withSymbols(symbols, () => vibeGatewayModelsFingerprint(vibeGatewayModelSpecs({ vibeProfile: "convertigo", gatewayModelIds: [LARGE, GLM, CLIENT], gatewayModelEfforts: {} }, "")));
  const before = fingerprint({});
  assert.doesNotMatch(before, /images|text/, "the fingerprint of the Convertigo gateway's homes stays as it was");
  const a = fingerprint(models({ [CLIENT]: { contextWindow: 131072, maxOutputTokens: 16384 } }));
  const b = fingerprint(models({ [CLIENT]: { contextWindow: 131072, maxOutputTokens: 8192 } }));
  const c = fingerprint(models({ [CLIENT]: { contextWindow: 131072, maxOutputTokens: 8192, images: true } }));
  assert.notEqual(a, before);
  assert.notEqual(a, b, "a new output cap rewrites the homes");
  assert.notEqual(b, c, "images too");
  assert.equal(a.split(",").filter((part) => part.startsWith(LARGE)).join(), before.split(",").filter((part) => part.startsWith(LARGE)).join());
});

test("another gateway: a model whose levels are not probed yet gets no reasoning effort; the Convertigo gateway keeps its guess", () => {
  const spec = (symbols) => withSymbols(symbols, () => vibeGatewayModelSpecs({ vibeProfile: "convertigo", gatewayModelIds: [CLIENT], gatewayModelEfforts: {} }, "")[0]);
  assert.equal(spec({ "agentbridge.gateway.url": "http://127.0.0.1:18999/v1" }).thinking, "");
  assert.equal(spec({}).thinking, "high", "unprobed on the Convertigo gateway: medium moved to high, as before");
  const probed = withSymbols({ "agentbridge.gateway.url": "http://127.0.0.1:18999/v1" }, () =>
    vibeGatewayModelSpecs({ vibeProfile: "convertigo", gatewayModelIds: [CLIENT], gatewayModelEfforts: { [CLIENT]: ["low", "high"] } }, "")[0]);
  assert.equal(probed.thinking, "high", "levels the probe found are used on any gateway");
});

test("a model set with reasoning: false is never probed", () => {
  const probed = [];
  const cache = {};
  withSymbols(models(CLIENT_SETTINGS), () => {
    const names = convertigoGatewayModelNames({ refreshModelCatalog: "true", workspaceRoot: "/w" }, "");
    assert.deepEqual(names, [CLIENT]);
  }, {
    convertigoGatewayApiKey: () => "synthetic-test-key",
    fetchConvertigoGatewayModelIds: () => [CLIENT],
    probeGatewayModelEfforts: (_o, _k, name) => { probed.push(name); return ["high"]; },
    readConvertigoGatewayModelsCache: () => null,
    writeConvertigoGatewayModelsCache: (_o, record) => Object.assign(cache, record)
  });
  assert.deepEqual(probed, []);
  assert.deepEqual(cache.efforts, { [CLIENT]: [] });
});

test("another gateway: a model that takes no level is not probed again at each read, the Convertigo gateway's are", () => {
  const run = (url) => {
    let cache = null;
    let clock = 1000;
    const probed = [];
    withSymbols(url ? { "agentbridge.gateway.url": url } : {}, () => {
      for (let i = 0; i < 3; i++) {
        convertigoGatewayModelNames({ refreshModelCatalog: "true", workspaceRoot: "/w" }, "");
        clock += 60000;
      }
    }, {
      now: () => clock,
      convertigoGatewayApiKey: () => "synthetic-test-key",
      fetchConvertigoGatewayModelIds: () => [CLIENT],
      probeGatewayModelEfforts: (_o, _k, name) => { probed.push(name); return []; },
      readConvertigoGatewayModelsCache: () => cache,
      writeConvertigoGatewayModelsCache: (_o, record) => { cache = JSON.parse(JSON.stringify(record)); }
    });
    return probed.length;
  };
  assert.equal(run("http://127.0.0.1:18999/v1"), 1, "probed once, then held for a day");
  assert.equal(run(""), 3, "the Convertigo gateway keeps retrying an empty list, as before");
});

test("a server that refuses reasoning_effort with a 400 that does not name it: the level is refused, the plain request asked once", () => {
  const sent = [];
  withSymbols({}, () => {
    const levels = probeGatewayModelEfforts({}, "synthetic-test-key", CLIENT);
    assert.deepEqual(levels, [], "no level: the model runs at its own default");
  }, {
    postGatewayChatCompletion: (_o, _k, payload) => {
      sent.push(payload);
      return payload.reasoning_effort ? { status: 400, text: '{"object":"error","message":"Extra inputs are not permitted","type":"BadRequestError"}' } : { status: 200, text: "{}" };
    }
  });
  assert.equal(sent.filter((p) => p.reasoning_effort).length, 4, "low, medium, high and max");
  assert.equal(sent.filter((p) => !p.reasoning_effort).length, 1, "the plain request once per model");
  // a 400 that the plain request meets too is not about reasoning: unknown, probed again later
  withSymbols({}, () => {
    assert.equal(probeGatewayModelEfforts({}, "synthetic-test-key", CLIENT), null);
  }, { postGatewayChatCompletion: () => ({ status: 400, text: '{"error":"bad request"}' }) });
});

test("the vision model of the side functions: the Convertigo gateway as before, another gateway never gets its names", () => {
  withSymbols({}, () => {
    // the Convertigo gateway, list not read yet: the built-in model as before
    assert.deepEqual(gatewaySideModel("vision", {}, [LARGE], { listed: null }), { model: LARGE, source: "builtin" });
    assert.deepEqual(gatewaySideModel("vision", {}, [LARGE], { listed: [GLM, LARGE] }), { model: LARGE, source: "builtin" });
    // another gateway listing the customer's model only
    const off = gatewaySideModel("vision", {}, [LARGE], { listed: [CLIENT], ours: false, defaultModel: CLIENT });
    assert.equal(off.off, true);
    assert.equal(off.code, "side_model_unavailable");
    assert.equal(off.message, "Image description has no model on this gateway: it lists none of the models it uses (mistral-large-4), and the default model client-llm-27b does not read images. Set the global symbol agentbridge.gateway.vision_model to a model the gateway lists, one that reads images, or to off.");
    // nothing listed yet on another gateway: none of the Convertigo gateway's names
    assert.equal(gatewaySideModel("vision", {}, [LARGE], { listed: null, ours: false, defaultModel: "" }).off, true);
    // the operator's symbol, trusted even before the list is read
    assert.deepEqual(gatewaySideModel("vision", {}, [LARGE], { listed: null, ours: false, symbol: "client-vl-8b" }), { model: "client-vl-8b", source: "symbol" });
    assert.deepEqual(gatewaySideModel("vision", {}, [LARGE], { listed: [CLIENT, "hosted/client-vl-8b"], ours: false, symbol: "client-vl-8b" }), { model: "hosted/client-vl-8b", source: "symbol" });
    // off
    assert.deepEqual(gatewaySideModel("verifier", {}, [LARGE], { symbol: "OFF", listed: [LARGE] }),
      { off: true, code: "side_model_off", message: "The verifier is turned off on this server (global symbol agentbridge.gateway.verifier_model = off)." });
    // Flash takes the default model even when it does not read images
    assert.deepEqual(gatewaySideModel("flash", {}, [DEEPSEEK, LARGE], { listed: [CLIENT], ours: false, defaultModel: CLIENT }), { model: CLIENT, source: "default" });
  });
  // the default model when its settings say it reads images; a symbol the gateway does not list is logged and skipped
  warnings.length = 0;
  withSymbols(models({ [CLIENT]: { images: true } }), () => {
    assert.deepEqual(gatewaySideModel("vision", {}, [LARGE], { listed: [CLIENT], ours: false, defaultModel: CLIENT, symbol: "retired-vl" }), { model: CLIENT, source: "default" });
  });
  assert.ok(warnings.some((w) => /agentbridge\.gateway\.vision_model: the gateway does not list the model retired-vl/.test(w)), JSON.stringify(warnings));
  // read from the symbols and the gateway's address
  withSymbols({ "agentbridge.gateway.url": "https://llm.customer.example/v1", "agentbridge.gateway.default_model": CLIENT, "agentbridge.gateway.vision_model": "off" }, () => {
    assert.equal(convertigoGatewayIsDefault({}), false);
    assert.equal(gatewaySideModel("vision", {}, [LARGE], { listed: [CLIENT] }).code, "side_model_off");
  });
});

test("images for a blind No Code model: described with the vision model resolved, or not at all with the reason", () => {
  const calls = [];
  const api = { DEFAULT_MODEL: LARGE, javaHost: () => ({ decodeBase64() {}, encodeBase64() {}, now: () => 0, post: () => ({}) }),
    run(params) { calls.push(params); return { description: "a form", model: params.model, usage: null }; } };
  const entry = { noCode: true, workspaceRoot: "/w", vibeHome: "/w/h", sessionId: "s1", model: CLIENT };
  const blind = [{ path: "/w/a.png", reason: "model_without_vision", model: CLIENT }];
  const fakes = { File: function (p) { this.getName = () => path.basename(String(p)); }, now: () => 0 };
  const used = withSymbols({}, () => describeImagesForBlindModel(entry, blind, { api, key: "sk-x", record() {}, vision: { model: "hosted/client-vl-8b", source: "symbol" } }), fakes);
  assert.equal(calls[0].model, "hosted/client-vl-8b");
  assert.equal(used.described.length, 1);
  calls.length = 0;
  const off = withSymbols({}, () => describeImagesForBlindModel(entry, blind, { api, key: "sk-x", record() {},
    vision: { off: true, code: "side_model_unavailable", message: "Image description has no model on this gateway." } }), fakes);
  assert.equal(calls.length, 0, "no call to the gateway");
  assert.deepEqual(off.failed.map((f) => f.reason), ["side_model_unavailable"]);
  assert.match(off.text, /could not be described for the active model, which does not read images\. Image description has no model on this gateway\. Tell the user/);
  assert.equal(off.off.code, "side_model_unavailable");
});

test("the catalog describes the new symbols as the code reads them", () => {
  const sandbox = {};
  vm.runInNewContext(fs.readFileSync(path.join(root, "js/symbols_catalog.js"), "utf8"), sandbox);
  const catalog = sandbox.C8O.agentBridgeSymbolsCatalog;
  const list = JSON.parse(JSON.stringify(catalog.symbols()));
  const entry = (name) => list.find((s) => s.name === name);
  assert.equal(entry(GATEWAY_MODEL_SETTINGS_SYMBOL).type, "text");
  assert.equal(entry(GATEWAY_MODEL_SETTINGS_SYMBOL).effect, "run");
  for (const role of ["flash", "verifier", "vision"]) {
    const s = entry(GATEWAY_SIDE_MODEL_SYMBOLS[role]);
    assert.ok(s, role);
    assert.equal(s.def, null);
    assert.deepEqual(s.readers, ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant", "lib_ConvertigoMCP"]);
    assert.match(s.description.en, /or off to turn/);
  }
});

test("image-describe loaded by the Bridge: its include() calls are shadowed, and the host says the gateway and the reasoning", () => {
  const source = fs.readFileSync(path.join(root, "js/agent_bridge_vibe.js"), "utf8");
  assert.match(source, /new Function\("C8O", "include", readTextFile\(file\) \+ "\\nreturn C8O\.imageDescribe;"\)\(\{\}, undefined\)/);
  // a file that includes its siblings loads even where the global include() cannot find them
  const text = 'if (typeof include === "function") { include("js/conversation_model.js"); }\nC8O.imageDescribe = { run() {}, javaHost() {} };';
  const saved = global.include;
  global.include = () => { throw new Error("js/conversation_model.js not found"); };
  try {
    assert.equal(typeof new Function("C8O", "include", text + "\nreturn C8O.imageDescribe;")({}, undefined).run, "function");
  } finally { global.include = saved; }
  let host = null;
  const api = { DEFAULT_MODEL: LARGE, javaHost: () => ({ decodeBase64() {}, encodeBase64() {}, now: () => 0, post: () => ({}) }),
    run(params, h) { host = h; return { description: "a form", model: params.model, usage: null }; } };
  const entry = { noCode: true, workspaceRoot: "/w", vibeHome: "/w/h", sessionId: "s1", model: CLIENT };
  const blind = [{ path: "/w/a.png", reason: "model_without_vision", model: CLIENT }];
  const fakes = { File: function (p) { this.getName = () => path.basename(String(p)); }, now: () => 0 };
  const symbols = Object.assign(models({ "client-vl-8b": { images: true, reasoning: false }, "client-vl-think": { images: true, reasoning: true } }),
    { "agentbridge.gateway.url": "http://127.0.0.1:18999/v1" });
  withSymbols(symbols, () => {
    describeImagesForBlindModel(entry, blind, { api, key: "sk-x", record() {}, vision: { model: "client-vl-8b", source: "symbol" } });
    assert.equal(host.gatewayUrl(), "http://127.0.0.1:18999/v1");
    assert.equal(host.reasoningAllowed("client-vl-8b"), false, "reasoning: false");
    assert.equal(host.reasoningAllowed("client-vl-think"), true, "reasoning: true");
    assert.equal(host.reasoningAllowed("other-vl"), false, "a model of another gateway that no setting describes");
  }, fakes);
  withSymbols({}, () => {
    describeImagesForBlindModel(entry, blind, { api, key: "sk-x", record() {}, vision: { model: LARGE, source: "builtin" } });
    assert.equal(host.reasoningAllowed(LARGE), true, "the Convertigo gateway as before");
  }, fakes);
});
