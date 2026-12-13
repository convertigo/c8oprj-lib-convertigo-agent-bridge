// Who refused a request to the Convertigo gateway: the key, or the network in front of the gateway. The gateway is
// LiteLLM: it refuses a key with HTTP 401 and {"error": {...}} (llm.convertigo.com, 13/12, an invalid key:
// 401 {"error":{"message":"Authentication Error, Invalid API key provided.","type":"token_not_found_in_db",...}}).
// A proxy that decrypts HTTPS or a firewall answers 403 with its own page, a proxy that asks for authentication 407,
// a proxy that refuses the tunnel makes the HTTP client throw: the panel says "blocked" then, never "key refused".
// node --test tests/gateway_blocked_by_network.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { vibeHarness } = require("./helpers/vibe_harness.js");

const root = path.resolve(__dirname, "..");
const KEY = "sk-synthetic-invalid-" + "0".repeat(16);
const LITELLM_401 = '{"error":{"message":"Authentication Error, Invalid API key provided.","type":"token_not_found_in_db","param":"key","code":"401"}}';
const LITELLM_403 = '{"error":{"message":"The requested model \'x\' is not available for this API key","type":"team_model_access_denied","param":"model","code":"403"}}';
const BLOCK_PAGE = "<!DOCTYPE html><html><body><h1>Access denied</h1><p>BLOCKPAGE-MARKER policy 42</p></body></html>";

function scope({ perUser = false } = {}) {
  const javaStub = new Proxy(function () {}, {
    get(_target, key) { return key === Symbol.toPrimitive ? () => "" : javaStub; },
    apply() { return javaStub; }, construct() { return javaStub; }
  });
  const logs = [];
  const record = (level) => (message) => logs.push(level + " " + String(message));
  const s = vm.createContext({ Packages: javaStub, context: javaStub, log: { info: record("info"), warn: record("warn"), debug() {}, error: record("error") }, C8O: { agentBridge: {} } });
  vm.runInContext(fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8"), s);
  const config = new Proxy({}, { get: (_t, k) => k === "build" ? () => config : () => config });
  s.Packages = { org: { apache: { http: { client: {
    methods: { HttpGet: function (url) { this.url = url; this.setHeader = () => {}; this.setConfig = () => {}; } },
    config: { RequestConfig: { custom: () => config } }
  } } } } };
  s.java = { lang: { String: function (text) { return new String(text); } } };
  s.configureHttpRequestProxy = () => {};
  s.convertigoGatewayUrl = () => "https://llm.convertigo.com/v1";
  s.convertigoGatewayKeySourceName = () => "the key file";
  s.userGatewayKeysOn = () => perUser;
  s.logs = logs;
  return s;
}

// the engine's HTTP client answers status, content type and body
function answer(s, status, contentType, body) {
  s.Engine = { theApp: { httpClient4: { execute: () => ({
    getStatusLine: () => ({ getStatusCode: () => status }), close() {},
    getEntity: () => ({ getContentType: () => (contentType === null ? null : { getValue: () => contentType }),
      getContent: () => ({ readAllBytes: () => body, close() {} }) })
  }) } } };
}

test("the rule: 401 and a LiteLLM 403 are the key, any other 403 and a 407 are the network", () => {
  const s = scope();
  const cases = [
    [401, LITELLM_401, "rejected"], [401, "", "rejected"],
    [403, LITELLM_403, "rejected"],
    [403, BLOCK_PAGE, "blocked"], [403, "", "blocked"], [403, '{"detail":"Forbidden"}', "blocked"], [403, '{"error":"forbidden"}', "blocked"],
    [403, '{"error":[]}', "blocked"], [403, "Forbidden", "blocked"],
    [407, "", "blocked"], [407, BLOCK_PAGE, "blocked"],
    [200, '{"data":[]}', ""], [429, LITELLM_401, ""], [500, BLOCK_PAGE, ""]
  ];
  for (const [status, body, verdict] of cases) {
    assert.equal(s.gatewayAccessVerdict(status, body), verdict, status + " " + body.slice(0, 30));
  }
});

test("each answer of /models gives the expected state: 401, 403 LiteLLM, 403 HTML, 403 empty, 407", () => {
  const cases = [
    { status: 401, type: "application/json", body: LITELLM_401, rejected: true, blocked: 0, log: /rejected the agent key \(HTTP 401, application\/json, json body\)\. Check the key file/ },
    { status: 403, type: "application/json", body: LITELLM_403, rejected: true, blocked: 0, log: /rejected the agent key \(HTTP 403, application\/json, json body\)/ },
    { status: 403, type: "text/html; charset=utf-8", body: BLOCK_PAGE, rejected: false, blocked: 403, log: /llm\.convertigo\.com was not reached: HTTP 403 came from the network \(text\/html, html body\), not from the gateway/ },
    { status: 403, type: null, body: "", rejected: false, blocked: 403, log: /HTTP 403 came from the network \(none, empty body\)/ },
    { status: 407, type: "text/html", body: BLOCK_PAGE, rejected: false, blocked: 407, log: /HTTP 407 came from the network \(text\/html, html body\)/ }
  ];
  for (const c of cases) {
    const s = scope();
    answer(s, c.status, c.type, c.body);
    assert.deepEqual(Array.from(s.fetchConvertigoGatewayModelIds({}, KEY)), []);
    assert.equal(s.convertigoGatewayKeyRejected, c.rejected, String(c.status));
    assert.equal(s.convertigoGatewayBlocked === null ? 0 : s.convertigoGatewayBlocked.status, c.blocked, String(c.status));
    const log = s.logs.join("\n");
    assert.match(log, c.log);
    assert.doesNotMatch(log, /BLOCKPAGE-MARKER|Invalid API key provided|sk-synthetic|\/v1|models/, "neither the body, the key nor the url");
    if (c.blocked) {
      const info = s.blockedGatewayAuthentication({});
      assert.equal(info.status, "blocked");
      assert.equal(info.configured, false);
      assert.equal(info.action, "convertigo_network");
      assert.equal(info.httpStatus, c.blocked);
      assert.equal(info.gatewayHost, "llm.convertigo.com");
      assert.match(info.message, c.blocked === 407
        ? /^The Convertigo gateway could not be reached through the network \(HTTP 407: the proxy asks for authentication\)\. Check the proxy settings of the Convertigo engine and that the proxy allows llm\.convertigo\.com\.$/
        : /^The Convertigo gateway could not be reached through the network \(HTTP 403 from a proxy or firewall\)\. Check that the proxy allows llm\.convertigo\.com\.$/);
      assert.doesNotMatch(JSON.stringify(info), /BLOCKPAGE|sk-|https?:|\/v1|key file/);
    }
  }
});

test("a later answer replaces the state: a 200 clears it, a 401 after a block reads as the key", () => {
  const s = scope();
  answer(s, 403, "text/html", BLOCK_PAGE);
  s.fetchConvertigoGatewayModelIds({}, KEY);
  assert.equal(s.convertigoGatewayBlocked.status, 403);
  answer(s, 401, "application/json", LITELLM_401);
  s.fetchConvertigoGatewayModelIds({}, KEY);
  assert.equal(s.convertigoGatewayBlocked, null);
  assert.equal(s.convertigoGatewayKeyRejected, true);
  answer(s, 200, "application/json", '{"data":[{"id":"mistral/mistral-large-4"}]}');
  assert.deepEqual(Array.from(s.fetchConvertigoGatewayModelIds({}, KEY)), ["mistral/mistral-large-4"]);
  assert.equal(s.convertigoGatewayBlocked, null);
  assert.equal(s.convertigoGatewayKeyRejected, false);
});

test("a proxy that refuses the tunnel (CONNECT) is the network too; another failure changes nothing", () => {
  for (const thrown of [
    { javaException: { getClass: () => ({ getName: () => "org.apache.http.impl.execchain.TunnelRefusedException" }),
      getResponse: () => ({ getStatusLine: () => ({ getStatusCode: () => 403 }) }), getMessage: () => "CONNECT refused by proxy: HTTP/1.1 403 Forbidden", getCause: () => null } },
    new Error("org.apache.http.impl.execchain.TunnelRefusedException: CONNECT refused by proxy: HTTP/1.1 403 Forbidden")
  ]) {
    const s = scope();
    s.Engine = { theApp: { httpClient4: { execute: () => { throw thrown; } } } };
    assert.equal(s.fetchConvertigoGatewayModelIds({}, KEY).length, 0);
    assert.equal(s.convertigoGatewayBlocked.status, 403);
    assert.equal(s.convertigoGatewayKeyRejected, false);
    assert.match(s.logs.join("\n"), /HTTP 403 came from the network \(the proxy refused the tunnel\)/);
  }
  const s = scope();
  answer(s, 401, "application/json", LITELLM_401);
  s.fetchConvertigoGatewayModelIds({}, KEY);
  s.Engine = { theApp: { httpClient4: { execute: () => { throw new Error("connect timed out"); } } } };
  s.fetchConvertigoGatewayModelIds({}, KEY);
  assert.equal(s.convertigoGatewayKeyRejected, true, "a timeout keeps the last verdict, as before");
  assert.equal(s.convertigoGatewayBlocked, null);
});

test("per-user keys keep their state: neither refused nor blocked in the settings, the log says which", () => {
  for (const [status, type, body, log] of [[401, "application/json", LITELLM_401, /rejected the user's key \(HTTP 401/], [403, "text/html", BLOCK_PAGE, /HTTP 403 came from the network/]]) {
    const s = scope({ perUser: true });
    answer(s, status, type, body);
    s.fetchConvertigoGatewayModelIds({}, KEY);
    assert.equal(s.convertigoGatewayKeyRejected, false);
    assert.equal(s.convertigoGatewayBlocked, null);
    assert.match(s.logs.join("\n"), log);
    assert.doesNotMatch(s.logs.join("\n"), /key file/);
  }
});

test("the Convertigo provider shows the refused key first, then the blocked network, else its key check", () => {
  const source = fs.readFileSync(path.join(root, "js/agent_bridge_common.js"), "utf8");
  assert.match(source, /authentication: gatewayProfile && convertigoGatewayKeyRejected\s+\? rejectedGatewayKeyAuthentication\(options\)\s+: \(gatewayProfile && convertigoGatewayBlocked !== null \? blockedGatewayAuthentication\(options\)\s+: inspectVibeAuthentication\(/);
  const s = scope();
  s.convertigoGatewayUrl = () => "https://llm-staging.example.com/v1";
  assert.equal(s.convertigoGatewayHost({}), "llm-staging.example.com");
  s.convertigoGatewayUrl = () => "http://127.0.0.1:4917/v1";
  assert.equal(s.convertigoGatewayHost({}), "127.0.0.1");
});

// A Vibe turn: Vibe takes any 401 or 403 for a refused credential. The Bridge asks /models once with the turn's key.
test("a gateway Vibe turn refused as a key: the network says blocked, the gateway keeps the key message", () => {
  const h = vibeHarness();
  const { sandbox, clock } = h;
  const error = { code: -32000, message: "Invalid API key (from env var CONVERTIGO_LLM_API_KEY). Please check your API key and try again.", data: null };
  const reads = [];
  let next = null;
  sandbox.convertigoGatewayApiKey = () => KEY;
  sandbox.convertigoGatewayUrl = () => "https://llm.convertigo.com/v1";
  sandbox.readConvertigoGatewayModels = (_options, key, timeouts) => { reads.push({ key, timeouts }); return next; };

  h.reset();
  let entry = h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo" });
  next = { status: 403, contentType: "text/html", body: BLOCK_PAGE };
  let turn = sandbox.pushEvent(entry, "turn/error", { requestId: "1", method: "session/prompt", error });
  assert.deepEqual({ ...turn.data.authRefusal }, { code: "gateway_blocked", retryable: true, httpStatus: 403 });
  assert.equal(turn.data.error.message, "gateway_blocked: The Convertigo gateway could not be reached through the network (HTTP 403 from a proxy or firewall). Check that the proxy allows llm.convertigo.com. Then start a new conversation.");
  assert.equal(reads.length, 1);
  assert.equal(reads[0].key, KEY);
  assert.deepEqual({ ...reads[0].timeouts }, { connect: 1500, socket: 2500 }, "the short presence timeouts");
  // the later prompts of the process: no new request within a minute
  turn = sandbox.pushEvent(entry, "turn/error", { requestId: "2", method: "session/prompt", error: { code: -32000, message: "The convertigo credential was rejected. Update the API key and retry." } });
  assert.equal(turn.data.authRefusal.code, "gateway_blocked");
  assert.equal(reads.length, 1);
  clock.now += 61000;
  next = { status: 401, contentType: "application/json", body: LITELLM_401 };
  turn = sandbox.pushEvent(entry, "turn/error", { requestId: "3", method: "session/prompt", error });
  assert.deepEqual({ ...turn.data.authRefusal }, { code: "authentication_required", retryable: false });
  assert.match(turn.data.error.message, /^authentication_required: The LLM gateway refused the key of this agent\./);
  assert.equal(reads.length, 2);

  for (next of [{ tunnelStatus: 407 }, { status: 407, contentType: "", body: "" }]) {
    h.reset();
    entry = h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo" });
    turn = sandbox.pushEvent(entry, "turn/error", { error });
    assert.equal(turn.data.authRefusal.code, "gateway_blocked");
    assert.match(turn.data.error.message, /\(HTTP 407: the proxy asks for authentication\)/);
  }
  // no answer, a LiteLLM 403, or no key: the key message as before
  for (const [read, key] of [[{ error: new Error("timeout") }, KEY], [{ status: 403, contentType: "application/json", body: LITELLM_403 }, KEY], [{ status: 403, body: BLOCK_PAGE }, ""]]) {
    h.reset();
    next = read;
    sandbox.convertigoGatewayApiKey = () => key;
    entry = h.fakeEntry("vibe-test", "s1", { vibeProfile: "convertigo" });
    turn = sandbox.pushEvent(entry, "turn/error", { error });
    assert.equal(turn.data.authRefusal.code, "authentication_required");
  }
  // a Mistral home never asks the gateway
  h.reset();
  const before = reads.length;
  turn = sandbox.pushEvent(h.fakeEntry("vibe-test", "s1", { vibeProfile: "mistral" }), "turn/error", { error });
  assert.match(turn.data.error.message, /^authentication_required: Mistral refused/);
  assert.equal(reads.length, before);
});
