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

// 3. The pasted code goes to the login process as one line; anything else is refused before it.
const written = [];
const savedWriter = { BufferedWriter, OutputStreamWriter };
BufferedWriter = function () {
  return { write: (text) => written.push(text), flush: () => {} };
};
OutputStreamWriter = function () {};
try {
  const entry = { process: { getOutputStream: () => ({}) } };
  assert.equal(writeLoginCode(entry, "  abc#def  "), true);
  assert.deepEqual(written, ["abc#def\n"]);
  assert.equal(writeLoginCode(entry, ""), false);
  assert.equal(writeLoginCode(entry, "abc\ndef"), false);
  assert.equal(writeLoginCode(entry, "x".repeat(5000)), false);
  assert.equal(written.length, 1);
} finally {
  Object.assign(global, savedWriter);
}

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
