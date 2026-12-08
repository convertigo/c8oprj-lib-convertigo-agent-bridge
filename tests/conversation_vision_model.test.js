// The vision model of a Tigo conversation, for lib_ConvertigoMCP's verifier (subagent-run, browser-verify) and
// image-describe: they follow the conversation's model when it reads images and the gateway gives access to it, else
// keep mistral/mistral-large-4 (measured 08/12, AB-99). The Bridge puts it in the server store under
// lib_ConvertigoAgentBridge.conversationModels, keyed by the conversation id, at each prompt of a gateway Vibe
// conversation and whenever its model changes.
// node --test tests/conversation_vision_model.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { vibeHarness } = require("./helpers/vibe_harness.js");

const h = vibeHarness();
const { sandbox, clock } = h;
const KEY = "lib_ConvertigoAgentBridge.conversationModels";
const DEEPSEEK = "mistral/deepseek-v4-1-flash-1017";
const LARGE4 = "mistral/mistral-large-4";
const GLM = "mistral/zai-glm-5-3";
const OTHER_RUNTIME = "anthropic/claude-sonnet-5-5"; // a model of the other gateway agent runtime (gatewayClaudeModel)

// A Java ConcurrentHashMap as the Bridge uses it: get, put, remove, size, entrySet().iterator() with remove.
class JavaMap {
  constructor() { this.map = new Map(); }
  get(key) { return this.map.has(key) ? this.map.get(key) : null; }
  put(key, value) { this.map.set(key, value); }
  remove(key) { this.map.delete(key); }
  size() { return this.map.size; }
  entrySet() {
    const map = this.map;
    return {
      iterator() {
        const keys = [...map.keys()];
        let at = -1;
        return {
          hasNext: () => at + 1 < keys.length,
          next: () => { at++; const key = keys[at]; return { getKey: () => key, getValue: () => map.get(key) }; },
          remove: () => map.delete(keys[at])
        };
      }
    };
  }
}
sandbox.ConcurrentHashMap = JavaMap;

let cache = null;
sandbox.readConvertigoGatewayModelsCache = () => cache;

function store() {
  const shared = new Map();
  sandbox.getServerStore = () => ({ get: (key) => (shared.has(key) ? shared.get(key) : null), set: (key, value) => shared.set(key, value) });
  return shared;
}

function published(shared, id) {
  const models = shared.get(KEY);
  const text = models ? models.get(id) : null;
  return text === null ? null : JSON.parse(text);
}

test("a model that reads images and the gateway lists for the key is the vision model, by its gateway name", () => {
  cache = { models: [LARGE4, DEEPSEEK, GLM], refused: {} };
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.conversationVisionModel("deepseek-v4-1-flash-1017", cache))),
    { model: DEEPSEEK, visionModel: DEEPSEEK }, "the alias Vibe shows names the listed model");
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.conversationVisionModel(DEEPSEEK, cache))), { model: DEEPSEEK, visionModel: DEEPSEEK });
  assert.equal(sandbox.conversationVisionModel("mistral-large-4", cache).visionModel, LARGE4);
});

test("no vision model for a model without images, refused by the provider, of the other gateway agent runtime or not listed", () => {
  cache = { models: [LARGE4, DEEPSEEK, GLM, OTHER_RUNTIME], refused: {} };
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.conversationVisionModel("glm-5-3", cache))), { model: GLM, visionModel: "" },
    "GLM 5.3 reads no image: the MCP keeps Large 4");
  assert.equal(sandbox.conversationVisionModel("claude-sonnet-5-5", cache).visionModel, "");
  cache = { models: [LARGE4, DEEPSEEK], refused: { [DEEPSEEK]: 1 } };
  assert.equal(sandbox.conversationVisionModel("deepseek-v4-1-flash-1017", cache).visionModel, "", "tier_not_allowed noted: Large 4");
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.conversationVisionModel("deepseek-v4-1-flash-1017", null))),
    { model: "deepseek-v4-1-flash-1017", visionModel: "" }, "without the list the gateway name is unknown");
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.conversationVisionModel("", cache))), { model: "", visionModel: "" });
});

test("a prompt of a gateway Vibe conversation publishes its vision model under its conversation id", () => {
  h.reset();
  const shared = store();
  cache = { models: [LARGE4, DEEPSEEK, GLM], refused: {} };
  const entry = h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo", mcpConversationId: "agent-1", model: "deepseek-v4-1-flash-1017", workspaceRoot: "/w" });
  const result = sandbox.C8O.agentBridge.vibePrompt({ handle: "vibe-test", prompt: "Vérifie la page." });
  assert.equal(result.status, "submitted");
  assert.deepEqual(published(shared, "agent-1"), { v: 1, at: clock.now, model: DEEPSEEK, visionModel: DEEPSEEK });
  h.play(entry, [h.answer(h.sentMessages(entry, "session/prompt")[0].id)]);
  // the user picks GLM 5.3 for the next message: the MCP goes back to Large 4
  entry.model = "glm-5-3";
  clock.now += 1000;
  assert.equal(sandbox.C8O.agentBridge.vibePrompt({ handle: "vibe-test", prompt: "Continue." }).status, "submitted");
  assert.deepEqual(published(shared, "agent-1"), { v: 1, at: clock.now, model: GLM, visionModel: "" });
});

test("a model chosen during a conversation is published when Vibe takes it, before the next prompt", () => {
  h.reset();
  const shared = store();
  cache = { models: [LARGE4, DEEPSEEK], refused: {} };
  const entry = h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo", mcpConversationId: "agent-2", model: "mistral-large-4" });
  const configOptions = [{ id: "model", type: "select", currentValue: "deepseek-v4-1-flash-1017",
    options: [{ value: "mistral-large-4", name: "mistral-large-4" }, { value: "deepseek-v4-1-flash-1017", name: "deepseek-v4-1-flash-1017" }] }];
  sandbox.updateVibeProviderSettings(entry, configOptions);
  assert.equal(entry.model, "deepseek-v4-1-flash-1017");
  assert.equal(published(shared, "agent-2").visionModel, DEEPSEEK);
});

test("nothing is published outside a gateway Vibe conversation, nor without a conversation id", () => {
  h.reset();
  const shared = store();
  cache = { models: [LARGE4, DEEPSEEK], refused: {} };
  assert.equal(sandbox.publishConversationVisionModel({ provider: "vibe", vibeProfile: "mistral", mcpConversationId: "agent-3", model: "deepseek-v4-1-flash-1017" }), false,
    "a Vibe of the user's own Mistral key: not a gateway model");
  assert.equal(sandbox.publishConversationVisionModel({ provider: "codex", vibeProfile: "convertigo", mcpConversationId: "agent-3", model: "gpt-5.5" }), false);
  assert.equal(sandbox.publishConversationVisionModel({ provider: "vibe", vibeProfile: "convertigo", mcpConversationId: "", model: "deepseek-v4-1-flash-1017" }), false);
  assert.equal(sandbox.publishConversationVisionModel({ provider: "vibe", vibeProfile: "convertigo", mcpConversationId: "bad id\"", model: "deepseek-v4-1-flash-1017" }), false);
  assert.equal(shared.has(KEY), false);
});

test("entries older than a day go, and the map stays bounded", () => {
  h.reset();
  const shared = store();
  cache = { models: [LARGE4, DEEPSEEK], refused: {} };
  const entry = (id) => ({ provider: "vibe", vibeProfile: "convertigo", mcpConversationId: id, model: "deepseek-v4-1-flash-1017" });
  assert.equal(sandbox.publishConversationVisionModel(entry("old")), true);
  clock.now += 24 * 3600 * 1000;
  assert.equal(sandbox.publishConversationVisionModel(entry("new")), true);
  assert.equal(published(shared, "old"), null, "a day old: removed");
  assert.equal(published(shared, "new").visionModel, DEEPSEEK);
  for (let i = 0; i < 520; i++) {
    clock.now += 1;
    sandbox.publishConversationVisionModel(entry("c" + i));
  }
  assert.ok(shared.get(KEY).size() <= 500, "bounded at 500 conversations");
  assert.notEqual(published(shared, "c519"), null, "the latest stays");
  assert.equal(published(shared, "new"), null, "the oldest went first");
});

test("a store that fails never stops the prompt", () => {
  h.reset();
  sandbox.getServerStore = () => { throw new Error("no store"); };
  cache = { models: [LARGE4, DEEPSEEK], refused: {} };
  h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo", mcpConversationId: "agent-4", model: "deepseek-v4-1-flash-1017" });
  assert.equal(sandbox.C8O.agentBridge.vibePrompt({ handle: "vibe-test", prompt: "Go." }).status, "submitted");
});
