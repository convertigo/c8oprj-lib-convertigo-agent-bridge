// The specs a Vibe home gets for Mistral 5 Flash and Mistral 5 Nano (mistral/mistral-5-0-flash, mistral/mistral-5-0-nano,
// Mistral Public Preview): a 1M window with the compaction margin of the other 1M models, the prices the gateway bills,
// images on, under every spelling Mistral publishes (mistral-5-flash, mistral-5-nano) and with a dated suffix.
// node --test tests/gateway_model_specs_mistral5.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const javaProxy = new Proxy(function () {}, { get(_t, p) { if (p === Symbol.toPrimitive) return () => ""; return javaProxy; }, apply() { return javaProxy; }, construct() { return javaProxy; } });
global.Packages = javaProxy; global.context = javaProxy; global.log = javaProxy; global.C8O = { agentBridge: {} };
const root = path.resolve(__dirname, "..");
for (const name of ["common", "vibe"]) vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"));

const FLASH = "mistral/mistral-5-0-flash";
const NANO = "mistral/mistral-5-0-nano";
const GLM = "mistral/zai-glm-5-3";
const LARGE = "mistral/mistral-large-4";

function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { Object.assign(global, saved); }
}

const PRICES = {
  [FLASH]: { inputPrice: "0.21", cachedInputPrice: "0.025", outputPrice: "0.6" },
  [NANO]: { inputPrice: "0.105", cachedInputPrice: "0.0125", outputPrice: "0.3" }
};
const SPELLINGS = {
  [FLASH]: ["mistral-5-0-flash", "mistral-5-flash", "mistral/mistral-5-flash", "mistral-5-0-flash-2512", "Mistral-5-Flash"],
  [NANO]: ["mistral-5-0-nano", "mistral-5-nano", "mistral/mistral-5-nano", "mistral/mistral-5-0-nano-2512"]
};

for (const model of [FLASH, NANO]) {
  test(model + ": window, compaction threshold, prices and images, by every spelling", () => {
    for (const name of [model].concat(SPELLINGS[model])) {
      assert.equal(vibeContextWindowFor(name), 1000000, name);
      assert.equal(vibeCompactThresholdFor(name), 950000, name);
      assert.deepEqual(vibeModelPricesFor(name), PRICES[model], name);
      assert.equal(gatewayModelSupportsImages(name), true, name);
      assert.equal(vibeModelSpec(name).supportsImages, true, name);
    }
  });
}

test("names that only look alike keep the defaults", () => {
  for (const name of ["mistral/mistral-5-0-flash-lite", "mistral-5-1-flash", "openai/mistral-5-flash", "mistral-5-0-mini"]) {
    assert.equal(vibeContextWindowFor(name), 0, name);
    assert.equal(vibeCompactThresholdFor(name), 200000, name);
    assert.deepEqual(vibeModelPricesFor(name), vibeModelPricesFor(GLM), name);
  }
  assert.equal(gatewayModelSupportsImages(GLM), false);
  assert.equal(gatewayModelSupportsImages(LARGE), true);
});

test("a model setting of agentbridge.gateway.models still wins, by the name the gateway lists", () => {
  withGlobals({ gatewayModelSetting: (model) => (model === "mistral/mistral-5-flash" ? { contextWindow: 300000, images: false } : null) }, () => {
    assert.equal(vibeContextWindowFor("mistral/mistral-5-flash"), 300000);
    assert.equal(gatewayModelSupportsImages("mistral/mistral-5-flash"), false);
    assert.equal(vibeContextWindowFor(FLASH), 1000000, "the other spelling keeps the table");
  });
});

test("the config.toml block of Mistral 5 Nano", () => {
  let config = "";
  withGlobals({ writeTextFile: (_file, text) => { config = String(text); }, ensureDirectory: () => {} }, () => {
    writeLocalVibeConfig("/managed/home", "http://localhost:18082/convertigo/api/mcp", "mistral-5-0-nano", {
      vibeProfile: "convertigo", gatewayModelIds: [NANO, FLASH, LARGE], gatewayModelEfforts: { [NANO]: ["low", "medium", "high"], [FLASH]: ["low", "medium", "high"] }
    });
  });
  const block = config.split("[[models]]").find((b) => b.includes('"' + NANO + '"'));
  assert.ok(block, config);
  assert.match(block, /alias = "mistral-5-0-nano"/);
  assert.match(block, /\ninput_price = 0\.105\n/);
  assert.match(block, /\ncached_input_price = 0\.0125\n/);
  assert.match(block, /\noutput_price = 0\.3\n/);
  assert.match(block, /\nsupports_images = true\n/);
  assert.match(block, /\nauto_compact_threshold = 950000\n/);
  assert.match(block, /\nmax_context_length = 1000000\n/);
  assert.match(config, /^active_model = "mistral-5-0-nano"$/m);
});

test("reasoning: no default level; the probed low, high and max take medium to high; a gateway that takes none sends none", () => {
  for (const name of [FLASH, NANO, "mistral-5-flash", "mistral-5-0-nano"]) assert.equal(vibeModelDefaultThinking(name), "", name);
  assert.equal(gatewayEffortFor("medium", ["low", "high", "max"]), "high");
  assert.equal(gatewayEffortFor("low", ["low", "high", "max"]), "low");
  assert.equal(gatewayEffortFor("high", []), "", "LiteLLM without reasoning_effort declared: no effort sent");
  assert.equal(vibeMaxOutputTokensFor(FLASH), 0, "max_tokens 999,999 taken: no cap");
  assert.equal(vibeMaxOutputTokensFor(NANO), 0);
});
