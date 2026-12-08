// The specs a Vibe home gets for DeepSeek V4.1 Flash (mistral/deepseek-v4-1-flash-1017, Mistral Public Preview): a 1M
// window and Mistral's prices (published, and matching every call the gateway billed), no output cap, no default
// thinking level, images on as Mistral's documentation gives them (the user's decision, not yet tried through the
// gateway).
// node --test tests/gateway_model_specs.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const javaProxy = new Proxy(function () {}, { get(_t, p) { if (p === Symbol.toPrimitive) return () => ""; return javaProxy; }, apply() { return javaProxy; }, construct() { return javaProxy; } });
global.Packages = javaProxy; global.context = javaProxy; global.log = javaProxy; global.C8O = { agentBridge: {} };
const root = path.resolve(__dirname, "..");
for (const name of ["common", "vibe"]) vm.runInThisContext(fs.readFileSync(path.join(root, "js/agent_bridge_" + name + ".js"), "utf8"));

const DEEPSEEK = "mistral/deepseek-v4-1-flash-1017";
const LARGE = "mistral/mistral-large-4";
const GLM = "mistral/zai-glm-5-3";

// Runs with globals of the Bridge replaced, then puts them back.
function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { Object.assign(global, saved); }
}

test("a home gets DeepSeek V4.1 Flash with its window, its compaction threshold and its prices", () => {
  assert.equal(vibeContextWindowFor(DEEPSEEK), 1000000);
  assert.equal(vibeContextWindowFor("deepseek-v4-1-flash-1017"), 1000000, "by its alias too");
  assert.equal(vibeCompactThresholdFor(DEEPSEEK), 950000);
  assert.deepEqual(vibeModelPricesFor(DEEPSEEK), { inputPrice: "0.3", cachedInputPrice: "0.007", outputPrice: "1.2" });
  assert.deepEqual(vibeModelPricesFor("deepseek-v4-1-flash-1017"), vibeModelPricesFor(DEEPSEEK));
  // Vibe 3.1 sends no max_tokens on an agent call; the cap the model accepts is not measured: no entry
  assert.equal(vibeMaxOutputTokensFor(DEEPSEEK), 0);
  // no run measured one level against another
  assert.equal(vibeModelDefaultThinking(DEEPSEEK), "");
  // on from Mistral's documentation; the other models keep theirs
  assert.equal(gatewayModelSupportsImages(DEEPSEEK), true);
  assert.equal(gatewayModelSupportsImages("deepseek-v4-1-flash-1017"), true);
  assert.equal(vibeModelSpec("deepseek-v4-1-flash-1017").supportsImages, true);
  assert.equal(gatewayModelSupportsImages(LARGE), true);
  assert.equal(gatewayModelSupportsImages(GLM), false);
  assert.equal(gatewayModelSupportsImages("mistral/deepseek-v4-2-pro"), false, "another DeepSeek model needs its own decision");
  // the 43 calls the gateway billed on 2026-12-08, three of them: (prompt, cached, completion) -> spend
  const price = vibeModelPricesFor(DEEPSEEK);
  const cost = (prompt, cached, completion) => ((prompt - cached) * Number(price.inputPrice) + cached * Number(price.cachedInputPrice) + completion * Number(price.outputPrice)) / 1e6;
  assert.ok(Math.abs(cost(13954, 640, 168) - 0.00420028) < 1e-12);
  assert.ok(Math.abs(cost(1162, 512, 3) - 0.000202184) < 1e-12);
  assert.ok(Math.abs(cost(44856, 44544, 527) - 0.0010378079999999999) < 1e-12);
});

test("its config.toml block, the profile's medium moved to high (the gateway takes low, high and max)", () => {
  let config = "";
  withGlobals({ writeTextFile: (_file, text) => { config = String(text); }, ensureDirectory: () => {} }, () => {
    writeLocalVibeConfig("/managed/home", "http://localhost:18082/convertigo/api/mcp", "deepseek-v4-1-flash-1017", {
      vibeProfile: "convertigo", gatewayModelIds: [DEEPSEEK, GLM, LARGE], gatewayModelEfforts: { [DEEPSEEK]: ["low", "high", "max"] }
    });
  });
  const block = config.split("[[models]]").find((b) => b.includes(DEEPSEEK));
  assert.ok(block, config);
  assert.match(block, /alias = "deepseek-v4-1-flash-1017"/);
  assert.match(block, /\ninput_price = 0\.3\n/);
  assert.match(block, /\noutput_price = 1\.2\n/);
  assert.match(block, /\ncached_input_price = 0\.007\n/);
  assert.match(block, /\nthinking = "high"\n/);
  assert.match(block, /\nsupports_images = true\n/);
  assert.match(block, /\nauto_compact_threshold = 950000\n/);
  assert.match(block, /\nmax_context_length = 1000000\n/);
  assert.doesNotMatch(block, /max_output_tokens/);
  assert.match(config, /^active_model = "deepseek-v4-1-flash-1017"$/m);
  assert.match(config, /^auto_compact_threshold = 950000$/m, "the session's own threshold too");
});

