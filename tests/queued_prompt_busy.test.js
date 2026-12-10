// Messages typed during a turn (Assistant queue, 10/12) are sent by the panel as one prompt as soon as the turn ends or
// its stop is done: the moment Vibe may still be closing that turn. Vibe 3.1 refuses such a prompt with -32603 "A turn
// is already running", Vibe 3.2.2 with its own -31010 "A prompt is already running in this session...". Both go through
// the busy resend of Bridge 0.5.0-beta.31: the prompt goes again until Vibe takes it, and never fails the new turn.
// node --test tests/queued_prompt_busy.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { vibeHarness } = require("./helpers/vibe_harness.js");

const h = vibeHarness();
const { sandbox, clock } = h;
const PROMPT_BUSY_32 = (id) => JSON.stringify({ jsonrpc: "2.0", id, error: {
  code: -31010,
  message: "A prompt is already running in this session. Wait for it to finish, or cancel it, before sending another."
} });

function idle(extra) {
  h.reset();
  return h.fakeEntry("vibe-queue", "s1", extra);
}
const prompt = (text) => sandbox.C8O.agentBridge.vibePrompt({ handle: "vibe-queue", prompt: text });

for (const [label, refusal] of [["3.2.2 (-31010)", PROMPT_BUSY_32], ["3.1 (-32603)", (id) => h.refusal(id, "A turn is already running")]]) {
  test("Vibe " + label + ": the queued prompt sent right after a stop goes again and its turn runs", () => {
    const entry = idle();
    entry.lastCancelAt = clock.now - 400;
    assert.equal(prompt("Ajoute un filtre par date.\n\nEt trie par nom.").status, "submitted");
    const first = h.sentMessages(entry, "session/prompt")[0];
    h.play(entry, [refusal(first.id)]);
    assert.equal(h.types(entry, "turn/error").length, 0, "the new turn does not fail");
    assert.equal(h.runThreads("vibe-busy-"), 1);
    const again = h.sentMessages(entry, "session/prompt");
    assert.equal(again.length, 2);
    assert.deepEqual(again[1].params, first.params, "the same prompt, sent once more");
    h.play(entry, [h.answer(again[1].id)]);
    assert.equal(h.types(entry, "turn/end").length, 1);
    assert.equal(entry.turnActive, false);
  });

  test("Vibe " + label + ": the queued prompt sent as the previous turn ends goes again too", () => {
    const entry = idle();
    entry.lastTurnEndAt = clock.now - 150;
    prompt("Message en attente.");
    const first = h.sentMessages(entry, "session/prompt")[0];
    h.play(entry, [refusal(first.id)]);
    assert.equal(h.runThreads("vibe-busy-"), 1);
    assert.equal(h.sentMessages(entry, "session/prompt").length, 2);
    assert.equal(h.types(entry, "turn/retry")[0].data.reason, "turn_busy");
  });

  test("Vibe " + label + ": without a turn just ended, the refusal ends the turn as busy, never as a failure of the agent", () => {
    const entry = idle();
    prompt("Bonjour.");
    h.play(entry, [refusal(h.sentMessages(entry, "session/prompt")[0].id)]);
    assert.equal(h.runThreads("vibe-busy-"), 0);
    const ended = h.types(entry, "turn/error");
    assert.equal(ended.length, 1);
    assert.equal(ended[0].data.busy, true);
    assert.equal(ended[0].data.error.code, "turn_busy");
    assert.equal(h.types(entry, "acp/response_error").length, 0);
  });
}

test("a -31010 refusal of a setting during a turn is sent again like the 3.1 text", () => {
  const entry = idle();
  const calls = [];
  const original = sandbox.acpRequest;
  sandbox.acpRequest = (e, method, params) => {
    calls.push(params.configId);
    if (calls.length < 2) {
      const error = new Error("ACP -31010");
      error.acpError = { code: -31010, message: "A prompt is already running in this session." };
      throw error;
    }
    return {};
  };
  try {
    sandbox.vibeSetConfigOption(entry, "model", "glm-5-3", 1000);
    assert.equal(calls.length, 2);
  } finally {
    sandbox.acpRequest = original;
  }
});
