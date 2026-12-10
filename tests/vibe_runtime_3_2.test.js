// The managed Vibe runtime moves to the 3.2 line (3.2.2 and later 3.2.x). What the Bridge does differently for it,
// while an installed 3.1.x keeps working until an explicit update replaces it (measured on 09/12 with vibe-acp 3.1.5
// and 3.2.2 behind a recording fake model):
// - a conversation whose process ended comes back with session/resume when vibe-acp advertises it (no history replay),
//   else session/load; a session still held by the process that just stopped is asked again a few seconds;
// - Vibe 3.2.2's own refusal of a prompt during a turn (-31010 "A prompt is already running") is the busy case;
// - vibe-acp gets VIBE_CLI_OIDC_ENABLED=0, VIBE_TOKEN_STORE=memory and CI=true, config.toml enable_telemetry = false;
// - a refused key (-32000 on 3.2, -31002 on 3.1) or a sign-in that cannot be checked (-31009) gets a clear message.
// node --test tests/vibe_runtime_3_2.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { vibeHarness } = require("./helpers/vibe_harness.js");

const h = vibeHarness();
const { sandbox, clock } = h;

// agentCapabilities as vibe-acp answers initialize (bench of 09/12).
const INIT_315 = { agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, fork: {}, close: {} } } };
const INIT_322 = {
  agentCapabilities: {
    loadSession: true, mcpCapabilities: { http: true, sse: false },
    sessionCapabilities: { list: {}, delete: {}, fork: {}, resume: {}, close: {} }, auth: { logout: {} }
  }
};

test("installs ask pip for the newest 3.2.x from 3.2.2, never 3.3", () => {
  assert.equal(sandbox.managedVibePackageRequirement(), "mistral-vibe>=3.2.2,<3.3");
  assert.equal(sandbox.vibeVersionInManagedLine("3.2.2"), true);
  assert.equal(sandbox.vibeVersionInManagedLine("3.2.9"), true);
  assert.equal(sandbox.vibeVersionInManagedLine("3.2.1"), false, "3.2.0 and 3.2.1 have no session/resume");
  assert.equal(sandbox.vibeVersionInManagedLine("3.1.5"), false);
  assert.equal(sandbox.vibeVersionInManagedLine("3.3.0"), false);
  assert.equal(sandbox.vibeVersionInManagedLine("3.2.3rc1"), false);
});

test("the restore method follows what vibe-acp advertises", () => {
  assert.deepEqual([...sandbox.vibeSessionRestoreMethods(INIT_322)], ["session/resume", "session/load"]);
  assert.deepEqual([...sandbox.vibeSessionRestoreMethods(INIT_315)], ["session/load"], "3.1.5 has a handler but does not advertise it");
  assert.deepEqual([...sandbox.vibeSessionRestoreMethods({ agentCapabilities: {} })], []);
  assert.deepEqual([...sandbox.vibeSessionRestoreMethods(null)], []);
});

// acpRequest replaced by a script of answers: each item is a result object or {error: {code, message}}.
function scripted(entry, answers) {
  const calls = [];
  sandbox.acpRequest = (target, method, params) => {
    calls.push({ method, params, replaying: target.replayingSession === true });
    const next = answers.length ? answers.shift() : {};
    if (next && next.error) {
      const error = new Error(next.error.message);
      error.acpError = next.error;
      throw error;
    }
    return next;
  };
  return calls;
}

function restoreEntry(init) {
  h.reset();
  return h.fakeEntry("vibe-test", "", { init });
}

test("Vibe 3.2.2: the session comes back by session/resume, without replay", () => {
  const entry = restoreEntry(INIT_322);
  const calls = scripted(entry, [{ modes: { currentModeId: "accept-edits" }, configOptions: [{ id: "model", currentValue: "glm-5-3" }] }]);
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/resume");
  assert.equal(restored.session.sessionId, "s-old", "the answer has no sessionId: the one asked for is kept");
  assert.equal(restored.session.configOptions[0].currentValue, "glm-5-3");
  assert.deepEqual(calls.map((c) => c.method), ["session/resume"]);
  assert.equal(JSON.stringify(calls[0].params), JSON.stringify({ sessionId: "s-old", cwd: "/work", mcpServers: [] }));
  assert.equal(calls[0].replaying, false, "nothing is replayed, nothing is dropped");
  assert.equal(entry.replayingSession, false);
});

test("Vibe 3.1.5: session/load as before, its replay dropped", () => {
  const entry = restoreEntry(INIT_315);
  const calls = scripted(entry, [{}]);
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/load");
  assert.deepEqual(calls.map((c) => [c.method, c.replaying]), [["session/load", true]]);
  assert.equal(entry.replayingSession, false);
});

test("a session still held by the stopped process is asked again, then resumes", () => {
  const entry = restoreEntry(INIT_322);
  const held = { error: { code: -31011, message: "This session is open in another Vibe window. Close it there, then try again." } };
  const calls = scripted(entry, [held, held, { configOptions: [] }]);
  const before = clock.now;
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/resume");
  assert.equal(calls.length, 3);
  assert.equal(clock.now - before, 500, "two waits of 250 ms");
  assert.equal(h.types(entry, "warning").length, 0);
});

test("a session held longer than the retry budget falls back to session/load", () => {
  const entry = restoreEntry(INIT_322);
  const held = { error: { code: -31011, message: "This session is open in another Vibe window." } };
  const answers = [];
  for (let i = 0; i < 60; i++) { answers.push(held); }
  const calls = scripted(entry, answers);
  sandbox.acpRequest = ((inner) => (target, method, params) => {
    if (method === "session/load") { calls.push({ method, replaying: target.replayingSession === true }); return {}; }
    return inner(target, method, params);
  })(sandbox.acpRequest);
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/load");
  assert.ok(calls.filter((c) => c.method === "session/resume").length >= 30);
  assert.match(h.types(entry, "warning")[0].data.message, /could not be resumed, trying session\/load/);
});

test("an unexpected resume failure falls back to session/load, which still brings the context back", () => {
  const entry = restoreEntry(INIT_322);
  const calls = scripted(entry, [{ error: { code: -32603, message: "Internal error" } }, {}]);
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/load");
  assert.deepEqual(calls.map((c) => [c.method, c.replaying]), [["session/resume", false], ["session/load", true]]);
  const warnings = h.types(entry, "warning");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].data.phase, "session/resume");
});

test("an unknown session starts a new one without trying session/load", () => {
  const entry = restoreEntry(INIT_322);
  const calls = scripted(entry, [{ error: { code: -32602, message: "Session not found: s-old", data: { session_id: "s-old" } } }]);
  assert.equal(sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000), null);
  assert.deepEqual(calls.map((c) => c.method), ["session/resume"]);
  assert.match(h.types(entry, "warning")[0].data.message, /could not be resumed, starting a new one/);
});

test("invalid resume parameters are no unknown session: session/load still runs", () => {
  const entry = restoreEntry(INIT_322);
  const calls = scripted(entry, [{ error: { code: -32602, message: "Invalid params" } }, {}]);
  const restored = sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000);
  assert.equal(restored.method, "session/load");
  assert.deepEqual(calls.map((c) => c.method), ["session/resume", "session/load"]);
});

test("a runtime that can neither resume nor load starts a new session", () => {
  const entry = restoreEntry({ agentCapabilities: { loadSession: false } });
  const calls = scripted(entry, []);
  assert.equal(sandbox.vibeRestoreSession(entry, "s-old", "/work", [], 1000), null);
  assert.equal(calls.length, 0);
});

test("Vibe 3.2.2 refusing a prompt during a turn is the busy case, as the 3.1 text was", () => {
  assert.equal(sandbox.vibeTurnBusyError({ code: -32603, message: "Internal error", data: { details: "A turn is already running" } }), true);
  assert.equal(sandbox.vibeTurnBusyError({ code: -31010, message: "A prompt is already running in this session. Wait for it to finish, or cancel it, before sending another." }), true);
  assert.equal(sandbox.vibeTurnBusyError({ code: -31010, message: "" }), true, "the code alone");
  assert.equal(sandbox.vibeTurnBusyError("A prompt is already running in this session."), true);
  assert.equal(sandbox.vibeTurnBusyError({ code: -32603, message: "Internal error" }), false);
});

test("a 3.2.2 busy refusal after a Stop is sent again, as with 3.1", () => {
  h.reset();
  const entry = h.fakeEntry("vibe-test", "s1");
  entry.lastCancelAt = clock.now - 300;
  const result = sandbox.C8O.agentBridge.vibePrompt({ handle: "vibe-test", prompt: "Reprends." });
  assert.equal(result.status, "submitted");
  const first = h.sentMessages(entry, "session/prompt")[0];
  h.play(entry, [JSON.stringify({ jsonrpc: "2.0", id: first.id, error: { code: -31010,
    message: "A prompt is already running in this session. Wait for it to finish, or cancel it, before sending another." } })]);
  assert.equal(h.types(entry, "turn/error").length, 0);
  assert.equal(h.types(entry, "acp/response_error").length, 0);
  assert.equal(h.runThreads("vibe-busy-"), 1);
  const again = h.sentMessages(entry, "session/prompt");
  assert.equal(again.length, 2);
  h.play(entry, [h.answer(again[1].id)]);
  assert.equal(h.types(entry, "turn/end").length, 1);
});

test("vibe-acp's environment: OIDC off, tokens in memory, CI for the shell; a caller's value is kept", () => {
  const env = sandbox.applyVibeRuntimeEnvironment({ VIBE_HOME: "/home" });
  assert.equal(env.VIBE_CLI_OIDC_ENABLED, "0");
  assert.equal(env.VIBE_TOKEN_STORE, "memory");
  assert.equal(env.CI, "true");
  assert.equal(env.VIBE_HOME, "/home");
  const kept = sandbox.applyVibeRuntimeEnvironment({ CI: "1", VIBE_TOKEN_STORE: "file" });
  assert.equal(kept.CI, "1");
  assert.equal(kept.VIBE_TOKEN_STORE, "file");
});

function authEntry(profile) {
  h.reset();
  return h.fakeEntry("vibe-test", "s1", { vibeProfile: profile });
}

test("a key the gateway refuses: Vibe 3.2's auth_required and Vibe 3.1's text get the same clear message", () => {
  const entry = authEntry("convertigo");
  for (const error of [
    { code: -32000, message: "Invalid API key (from env var CONVERTIGO_LLM_API_KEY). Please check your API key and try again.", data: null },
    { code: -32000, message: "The convertigo credential was rejected. Update the API key and retry.", data: null },
    { code: -31002, message: "Invalid API key (from env var CONVERTIGO_LLM_API_KEY). Please check your API key and try again.", data: null }
  ]) {
    const turn = sandbox.pushEvent(entry, "turn/error", { requestId: "1", method: "session/prompt", error });
    assert.deepEqual({ ...turn.data.authRefusal }, { code: "authentication_required", retryable: false });
    assert.match(turn.data.error.message, /^authentication_required: The LLM gateway refused the key of this agent\./);
    assert.equal(turn.data.error.code, error.code, "the code stays");
    assert.doesNotMatch(JSON.stringify(turn.data), /CONVERTIGO_LLM_API_KEY/);
    const response = sandbox.pushEvent(entry, "acp/response_error", { id: 1, method: "session/prompt", response: { jsonrpc: "2.0", id: 1, error } });
    assert.match(response.data.response.error.message, /^authentication_required: /);
    assert.equal(error.message.indexOf("authentication_required"), -1, "the original error is not changed");
  }
});

test("a Mistral key refused, a sign-in that cannot be checked, and other errors", () => {
  const mistral = authEntry("mistral");
  const refused = sandbox.pushEvent(mistral, "turn/error", { error: { code: -32000, message: "Invalid API key (from env var MISTRAL_API_KEY). Please check your API key and try again." } });
  assert.match(refused.data.error.message, /^authentication_required: Mistral refused the API key of this agent\./);
  const unavailable = sandbox.pushEvent(mistral, "turn/error", { error: { code: -31009, message: "Your sign-in could not be checked right now." } });
  assert.deepEqual({ ...unavailable.data.authRefusal }, { code: "authentication_unavailable", retryable: true });
  assert.match(unavailable.data.error.message, /^authentication_unavailable: /);
  const gateway = authEntry("convertigo");
  const other = sandbox.pushEvent(gateway, "turn/error", { error: { code: -32000, message: "Something else" } });
  assert.equal(other.data.authRefusal, undefined);
  assert.equal(other.data.error.message, "Something else");
  const notTurn = sandbox.pushEvent(gateway, "warning", { error: { code: -32000, message: "Invalid API key" } });
  assert.equal(notTurn.data.authRefusal, undefined);
  h.reset();
  const codex = h.fakeEntry("codex-test", "s1", { provider: "codex" });
  const codexEvent = sandbox.pushEvent(codex, "turn/error", { error: { code: -32000, message: "Invalid API key" } });
  assert.equal(codexEvent.data.authRefusal, undefined);
});

// The first message of a home without the Convertigo tools cached waits for Vibe to list them (Vibe 3.2.2 waits 2.5 s).
function descriptorEntry() {
  h.reset();
  return h.fakeEntry("vibe-test", "s1");
}
function withDescriptors(states, body) {
  const saved = { cached: sandbox.vibeMcpDescriptorCached, sleep: sandbox.vibeMcpDescriptorSleep };
  const calls = [];
  sandbox.vibeMcpDescriptorCached = (home, name) => { calls.push([home, name]); return states.length ? states.shift() : false; };
  sandbox.vibeMcpDescriptorSleep = (ms) => { clock.now += ms; };
  try { return body(calls); } finally {
    sandbox.vibeMcpDescriptorCached = saved.cached;
    sandbox.vibeMcpDescriptorSleep = saved.sleep;
  }
}

test("a home with the Convertigo tools cached starts at once", () => {
  const entry = descriptorEntry();
  withDescriptors([true], (calls) => {
    const result = sandbox.waitForVibeMcpDescriptor(entry, "/home", "Convertigo");
    assert.equal(result.state, "cached");
    assert.deepEqual(calls, [["/home", "Convertigo"]]);
  });
});

test("a cold home waits until Vibe has listed the tools", () => {
  const entry = descriptorEntry();
  withDescriptors([false, false, false, true], () => {
    const result = sandbox.waitForVibeMcpDescriptor(entry, "/home", "Convertigo");
    assert.equal(result.state, "listed");
    assert.equal(result.ms, 300);
    assert.equal(h.types(entry, "warning").length, 0);
  });
});

test("tools never listed: the start goes on after 20 s with a warning", () => {
  const entry = descriptorEntry();
  withDescriptors([], () => {
    const result = sandbox.waitForVibeMcpDescriptor(entry, "/home", "Convertigo");
    assert.equal(result.state, "timeout");
    assert.equal(result.ms, 20000);
    const warning = h.types(entry, "warning")[0];
    assert.equal(warning.data.reason, "mcp_tools_not_listed");
    assert.equal(warning.data.server, "Convertigo");
  });
});

test("no wait without a server, for an MCP the probe found missing, or once the process ended", () => {
  const entry = descriptorEntry();
  withDescriptors([], (calls) => {
    assert.equal(sandbox.waitForVibeMcpDescriptor(entry, "/home", "").state, "skipped");
    entry.convertigoMcpMissing = true;
    assert.equal(sandbox.waitForVibeMcpDescriptor(entry, "/home", "Convertigo").state, "skipped");
    assert.equal(calls.length, 0);
    entry.convertigoMcpMissing = false;
    entry.process.alive = false;
    assert.equal(sandbox.waitForVibeMcpDescriptor(entry, "/home", "Convertigo").state, "exited");
  });
});

test("vibeStart waits for the tools before the session is ready, never for a settings probe", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "..", "js", "agent_bridge_vibe.js"), "utf8");
  assert.match(source, /if \(!boolValue\(options\.settingsProbe, false\)\) \{\s*entry\.phase = "mcp\/tools";\s*waitForVibeMcpDescriptor\(entry, vibeHome, vibeConvertigoMcpServerName\(mcpEndpoint, options\)\);/);
  assert.ok(source.indexOf('startupMark("mcp/tools")') < source.indexOf('entry.phase = "ready";\n      entry.status = "running";'));
});
