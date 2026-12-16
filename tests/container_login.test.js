// Sign-in of Claude Code and Codex from a container (CONVERTIGO_AGENT_LOGIN): the Claude code page and the pasted
// code, the device code of Codex, and the Studio behaviour kept when the variable is not set.
//
// Sources are loaded like tests/claude_authentication.test.js: vm.runInThisContext with a Java `Packages` proxy, so
// every top level function becomes a global that a test can stub.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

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
  apply() {
    return javaProxy;
  },
  construct() {
    return javaProxy;
  }
});

global.Packages = javaProxy;
global.java = javaProxy;
global.context = javaProxy;
global.request = javaProxy;
global.log = javaProxy;
global.C8O = { agentBridge: {} };

vm.runInThisContext(fs.readFileSync("js/agent_bridge_common.js", "utf8"), { filename: "agent_bridge_common.js" });
vm.runInThisContext(fs.readFileSync("js/agent_bridge_codex.js", "utf8"), { filename: "agent_bridge_codex.js" });
vm.runInThisContext(fs.readFileSync("js/agent_bridge_vibe.js", "utf8"), { filename: "agent_bridge_vibe.js" });
vm.runInThisContext(fs.readFileSync("js/agent_bridge_claude.js", "utf8"), { filename: "agent_bridge_claude.js" });

now = () => 1700000000000;

// 1. The mode comes from the engine's environment only; anything unknown keeps the Studio behaviour.
function withLoginEnv(value, body) {
  const original = System;
  System = { getenv: (name) => (name === "CONVERTIGO_AGENT_LOGIN" ? value : null), getProperty: () => "" };
  try {
    return body();
  } finally {
    System = original;
  }
}
assert.equal(withLoginEnv(null, agentLoginMode), "local");
assert.equal(withLoginEnv("", agentLoginMode), "local");
assert.equal(withLoginEnv("container", agentLoginMode), "container");
assert.equal(withLoginEnv(" Device ", agentLoginMode), "device");
assert.equal(withLoginEnv("docker", agentLoginMode), "local", "an unknown value is not a container");

// 2. Claude: from a container the page to open is the one that shows a code, and the panel asks for it.
const claudeOutput = [
  "Opening browser to sign in…",
  "If the browser didn't open, visit:",
  "https://claude.ai/oauth/authorize?manual",
  "Paste code here if prompted > "
].join("\n");
const callbackUrl = "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A40000%2Fcallback";

function claudeLogin(mode, alive) {
  const saved = { agentLoginMode, loginProcessOutput, processAlive, expireLoginProcess, claudeLoginCapturedUrl, loginProcessExitCode };
  agentLoginMode = () => mode;
  loginProcessOutput = () => claudeOutput;
  processAlive = () => alive;
  expireLoginProcess = () => false;
  claudeLoginCapturedUrl = () => callbackUrl;
  loginProcessExitCode = () => (alive ? -1 : 1);
  try {
    return publicClaudeLogin({ home: "/workspace/agents/claude/homes/u", authentication: { configured: false }, startedAt: 1 }, {});
  } finally {
    Object.assign(global, saved);
  }
}

const studio = claudeLogin("local", true);
assert.equal(studio.loginMode, "browser");
assert.equal(studio.codeRequired, false);
assert.equal(studio.verificationUrl, callbackUrl, "the Studio keeps the page that calls back this machine");
assert.equal(studio.manualUrl, "https://claude.ai/oauth/authorize?manual");

const container = claudeLogin("container", true);
assert.equal(container.status, "waiting_for_login");
assert.equal(container.loginMode, "code");
assert.equal(container.codeRequired, true);
assert.equal(container.verificationUrl, "https://claude.ai/oauth/authorize?manual", "a container opens the code page");

const ended = claudeLogin("container", false);
assert.equal(ended.codeRequired, false, "no code is asked once the sign-in process has ended");
assert.equal(ended.status, "error");

// 3. The pasted code goes to the login process as one line; anything else is refused before it, and a process that
// no longer reads answers an error instead of an exception.
const written = [];
const savedWriter = { BufferedWriter, OutputStreamWriter };
BufferedWriter = function () {
  return { write: (text) => written.push(text), flush: () => {} };
};
OutputStreamWriter = function () {};
try {
  const entry = { process: { getOutputStream: () => ({}) } };
  assert.equal(writeLoginCode(entry, "  abc#def  "), "");
  assert.deepEqual(written, ["abc#def\n"]);
  assert.notEqual(writeLoginCode(entry, ""), "");
  assert.notEqual(writeLoginCode(entry, "abc\ndef"), "");
  assert.notEqual(writeLoginCode(entry, "x".repeat(5000)), "");
  assert.equal(written.length, 1);
  BufferedWriter = function () {
    return { write: () => { throw new Error("Broken pipe"); }, flush: () => {} };
  };
  assert.match(writeLoginCode(entry, "abc#def"), /start the sign-in again/);
} finally {
  Object.assign(global, savedWriter);
}

// 3b. agent_claude_setup with loginCode: only a code#state value reaches the process, then the status answers.
function claudeCode(code, alive) {
  const saved = { claudeLoginOptions, claudeLoginRuntime, providerLoginRegistry, claudeLoginKey, processAlive, writeLoginCode, requestParameter };
  const status = C8O.agentBridge.claudeLoginStatus;
  const calls = [];
  claudeLoginOptions = (options) => options || {};
  claudeLoginRuntime = () => ({ ok: true, setup: { claudeHome: "/h" } });
  providerLoginRegistry = () => ({ get: () => ({ process: { waitFor: () => true } }) });
  claudeLoginKey = () => "k";
  processAlive = () => alive;
  writeLoginCode = (_entry, value) => { calls.push(value); return ""; };
  requestParameter = () => "";
  C8O.agentBridge.claudeLoginStatus = () => ({ status: "authenticated" });
  try {
    return { result: C8O.agentBridge.claudeLoginCode({ loginCode: code }), calls };
  } finally {
    Object.assign(global, saved);
    C8O.agentBridge.claudeLoginStatus = status;
  }
}
const partial = claudeCode("abc", true);
assert.equal(partial.result.ok, false);
assert.match(partial.result.error, /whole code/);
assert.equal(partial.calls.length, 0, "a code without its state never reaches the CLI");
const pasted = claudeCode(" abc#def ", true);
assert.deepEqual(pasted.calls, ["abc#def"]);
assert.equal(pasted.result.status, "authenticated");
const late = claudeCode("abc#def", false);
assert.equal(late.result.status, "login_required");
assert.equal(late.calls.length, 0);

// 3c. The relay script parses and exits when it can listen nowhere.
let relaySource = "";
const savedRelay = { writeTextFile, ensureDirectory, filePath };
writeTextFile = (_file, text) => { relaySource = text; };
ensureDirectory = () => {};
filePath = () => "/install/c8o-login-relay.js";
try {
  ensureLoginRelayScript("/install");
} finally {
  Object.assign(global, savedRelay);
}
new vm.Script(relaySource, { filename: "c8o-login-relay.js" });
assert.match(relaySource, /process\.exit\(1\)/);

// 4. Codex: the device code is read from the CLI's output, colours removed; the browser mode has none.
const deviceOutput = [
  "",
  "Welcome to Codex [v\u001b[90m0.178.0\u001b[0m]",
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "1. Open this link in your browser and sign in to your account",
  "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
  "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
  "   \u001b[94mABCD-12345\u001b[0m",
  ""
].join("\n");
assert.equal(codexDeviceCode(stripTerminalCodes(deviceOutput)), "ABCD-12345");
assert.equal(codexDeviceCode("Enter this one-time code\n   wxyz-9876-ab\n"), "wxyz-9876-ab", "another code format still shows");
assert.equal(codexDeviceCode("Starting local login server on http://localhost:1455."), "");

function codexLogin(entry, alive) {
  const saved = { codexLoginOutput, processAlive, inspectCodexAuthentication };
  codexLoginOutput = () => deviceOutput;
  processAlive = () => alive;
  inspectCodexAuthentication = () => ({ configured: false });
  try {
    return publicCodexLogin(entry);
  } finally {
    Object.assign(global, saved);
  }
}

const device = codexLogin({ loginMode: "device", process: {}, home: "/h", startedAt: 1 }, true);
assert.equal(device.loginMode, "device");
assert.equal(device.userCode, "ABCD-12345");
assert.equal(device.verificationUrl, "https://auth.openai.com/codex/device", "the URL keeps no terminal code");

let relayStopped = false;
const relayed = { loginMode: "browser", process: { exitValue: () => 1 }, home: "/h", startedAt: 1, relay: { destroy: () => { relayStopped = true; } } };
const browser = codexLogin(relayed, false);
assert.equal(browser.loginMode, "browser");
assert.equal(browser.userCode, "");
assert.equal(relayStopped, true, "the callback relay stops with the sign-in");
assert.equal(relayed.relay, null);

// 5. codexLoginStart: the Studio command is unchanged; device and container modes differ only where they must.
function codexStart(mode) {
  const names = ["agentLoginMode", "codexLoginOptions", "detectCodexRuntimePresence", "bootstrapCodexHome", "codexLoginKey",
    "codexLoginRegistry", "verifiedCodexAuthentication", "runCommandCaptured", "ProcessBuilder", "toJavaList", "envObjectToMap",
    "codexRuntimeEnv", "applyEngineProxyEnvironment", "startLoginRelay", "stopLoginRelays", "publicCodexLogin"];
  const saved = {};
  names.forEach((name) => { saved[name] = global[name]; });
  const seen = { relays: 0, stops: 0 };
  agentLoginMode = () => mode;
  codexLoginOptions = (options) => options || {};
  detectCodexRuntimePresence = () => ({ codex: { found: true, path: "/bin/codex" }, codexHome: "/h", workspaceRoot: "/w", installDir: "/i" });
  bootstrapCodexHome = () => ({});
  codexLoginKey = () => "k";
  codexLoginRegistry = () => ({ get: () => null, put: () => {} });
  verifiedCodexAuthentication = () => ({ configured: false });
  runCommandCaptured = () => ({});
  toJavaList = (list) => list;
  ProcessBuilder = function (list) {
    seen.command = list;
    return { environment: () => ({}), directory() {}, redirectOutput() {}, redirectError() {}, start: () => ({}) };
  };
  envObjectToMap = () => {};
  codexRuntimeEnv = () => ({});
  applyEngineProxyEnvironment = () => {};
  startLoginRelay = () => { seen.relays++; return { destroy() {} }; };
  stopLoginRelays = () => { seen.stops++; };
  publicCodexLogin = (entry) => entry;
  try {
    seen.entry = C8O.agentBridge.codexLoginStart({});
    return seen;
  } finally {
    Object.assign(global, saved);
  }
}
const local = codexStart("local");
assert.deepEqual(local.command, ["/bin/codex", "login"]);
assert.equal(local.relays + local.stops, 0, "no relay in the Studio");
assert.equal(local.entry.relay, null);
const deviceStart = codexStart("device");
assert.deepEqual(deviceStart.command, ["/bin/codex", "login", "--device-auth"]);
assert.equal(deviceStart.relays, 0);
const containerStart = codexStart("container");
assert.deepEqual(containerStart.command, ["/bin/codex", "login"]);
assert.equal(containerStart.stops, 1, "the relays of earlier logins stop first");
assert.equal(containerStart.relays, 1);
