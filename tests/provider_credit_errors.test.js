// The runtime passes the model provider's text through: "Client error '402 Payment Required' for url ... Out of credits",
// "You're out of Vibe allowance." (Vibe -31001, reason usage_limit), "API error occurred: Status N. Body: {...}". Users read
// it raw (feedback groups 7263f120, 091122d2, 7e04eaa0). An error event that carries one now says what happened and what
// to do: provider_credit_exhausted, provider_rate_limited, provider_error; no body, no url. A key refused (401, 403, 407),
// a gateway budget, a model refused, a refused sign-in and a local server's HTTP error keep their own handling.
// node --test tests/provider_credit_errors.test.js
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
  apply() { return javaProxy; },
  construct() { return javaProxy; }
});
const sandbox = { Packages: javaProxy, context: javaProxy, request: javaProxy, log: javaProxy, C8O: { agentBridge: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
sandbox.now = () => Date.now();

function fakeEntry(provider, vibeProfile) {
  const events = [];
  return {
    handle: "credit-test", provider: provider || "vibe", protocol: "acp", vibeProfile: vibeProfile || "mistral", status: "running", sessionId: "s1",
    nextIndex: 0, firstIndex: 0, lastAccess: 0, lastError: "", process: {},
    writer: { write() {}, newLine() {}, flush() {} },
    events: { add(event) { events.push(event); }, size() { return events.length; }, remove() { events.shift(); } },
    _events: events
  };
}
const pushed = (data, type, entry) => {
  const target = entry || fakeEntry();
  sandbox.pushEvent(target, type || "turn/error", data);
  return target._events[target._events.length - 1].data;
};
const turnError = (message, extra) => ({ requestId: 7, method: "session/prompt", error: Object.assign({ code: -32603, message }, extra || {}) });

test("out of credits, out of allowance and a 402: the credit is used up, and what to do", () => {
  const credits = pushed(turnError("Client error '402 Payment Required' for url 'https://api.provider.example/v1/chat/completions'\nFor more information check: https://developer.example/402\nOut of credits. Top up your balance."));
  assert.deepEqual([credits.code, credits.status, credits.retryable, credits.requestId, credits.method], ["provider_credit_exhausted", 402, false, 7, "session/prompt"]);
  assert.match(credits.message, /^provider_credit_exhausted: The model provider's credit or allowance for this account is used up\. Top up the provider account/);
  assert.equal(credits.error.code, "provider_credit_exhausted");
  assert.doesNotMatch(JSON.stringify(credits), /api\.provider\.example|developer\.example/, "no url of the provider");
  const allowance = pushed(turnError("You're out of Vibe allowance. It resets on January 1, 2027.", { code: -31001, data: { reason: "usage_limit", resetAt: "2027-01-01T00:00:00+00:00" } }));
  assert.equal(allowance.code, "provider_credit_exhausted");
  assert.match(allowance.message, /used up \(it resets on January 1, 2027\)\./);
  const sdk = pushed(turnError("API error occurred: Status 402. Body: {\"object\":\"error\",\"message\":\"Insufficient credits\",\"code\":\"3505\"}"));
  assert.equal(sdk.code, "provider_credit_exhausted");
  assert.doesNotMatch(sdk.message, /Body|3505/);
});

test("a 429, a 5xx and another 4xx of the provider: what happened, whether to retry", () => {
  const rate = pushed(turnError("API error occurred: Status 429. Body: {\"message\":\"Requests rate limit exceeded\"}"));
  assert.deepEqual([rate.code, rate.status, rate.retryable], ["provider_rate_limited", 429, true]);
  const server = pushed(turnError("API error occurred: Status 503. Body: {\"message\":\"Service unavailable\"}"), "acp/response_error");
  assert.deepEqual([server.code, server.status, server.retryable], ["provider_error", 503, true]);
  assert.match(server.message, /answered with an error \(status 503\)\. Try again in a few minutes/);
  const refused = pushed(turnError("Client error '400 Bad Request' for url 'https://api.provider.example/v1/chat/completions'"));
  assert.deepEqual([refused.code, refused.status, refused.retryable], ["provider_error", 400, false]);
});

test("a key refused, a gateway budget, a local server's error and other errors are left alone", () => {
  for (const status of [401, 403, 407]) {
    const key = pushed(turnError("API error occurred: Status " + status + ". Body: {\"message\":\"Unauthorized\"}"), "turn/error", fakeEntry("codex"));
    assert.equal(key.providerError, undefined, String(status));
  }
  const budget = pushed(turnError("API error occurred: Status 429. Body: {\"error\":{\"type\":\"budget_exceeded\",\"message\":\"Budget has been exceeded! Key=x Current cost: 3, Max budget: 2\"}}"));
  assert.equal(budget.code, "budget_exceeded");
  const local = pushed(turnError("Client error '404 Not Found' for url 'http://127.0.0.1:18080/convertigo/api/mcp?jsonOnly=false'"));
  assert.equal(local.providerError, undefined);
  const other = pushed(turnError("Context too long for mistral (model: m). Run /compact."));
  assert.equal(other.providerError, undefined);
  assert.equal(other.error.message, "Context too long for mistral (model: m). Run /compact.");
  const line = pushed({ line: "API error occurred: Status 402." }, "stderr");
  assert.equal(line.line, "API error occurred: Status 402.", "stderr lines stay raw");
  const progress = pushed({ text: "Out of credits." }, "progress/message");
  assert.equal(progress.text, "Out of credits.", "only error events");
});
