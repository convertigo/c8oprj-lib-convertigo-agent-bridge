// Shipped by the Convertigo Agent Bridge (playwrightMcpGuardedLaunch copies it into <agents>/guard/).
// A stdio MCP proxy in front of the Playwright MCP server of a managed agent runtime:
//   node playwright_guard.cjs -- <command> [args...]
// browser_wait_for takes `time` in seconds and stops at 30. Mistral Large 4 passed milliseconds ({time: 2500}) and so
// waited 30 s each time: 71 waits, 35 minutes of a 95-minute run. The proxy passes every newline-delimited JSON-RPC
// message through unchanged, except:
// - a tools/call of browser_wait_for (or of a namespaced name ending in browser_wait_for): a numeric `time` above 30
//   and from 100 up is read as milliseconds (divided by 1000), then any numeric `time` is kept within 0..30;
//   `text` and `textGone` are left alone;
// - a tools/list answer: the `time` description of browser_wait_for says seconds, at most 30, e.g. 2 (not 2000);
// - with `--files-dir <dir>` before `--`: the relative `filename` of a capture (browser_take_screenshot,
//   browser_pdf_save) is saved in that folder, the temporary folder of the conversation, and not in the working
//   directory of the agent, which Playwright MCP resolves it against (Tigo test of 30/11: radialclock-date.png at the
//   root of the Studio plugin folder). An absolute name, or one already in that folder, is left alone.
// - a tool error that reads `_page` of undefined: the server asked the browser of the Studio viewer for a new page
//   (Target.createTarget), which the embedded browser does not hand back. It does so for a new tab, and for any tool
//   when the viewer has no page: a project reload restarts the app viewer and closes its page for a few seconds
//   (e6-A-cli of 07/12: c8o sync, then the browser 5 s later; the page was back 24 s after the reload). The error then
//   says what to do; the original stays below it.
// stderr, the exit code and the signals of the real server are kept. Node built-ins only.
"use strict";

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");

const WAIT_TOOL = "browser_wait_for";
const MAX_WAIT_SECONDS = 30;
const MILLISECONDS_FROM = 100;
const TIME_NOTE = "In seconds, not milliseconds: at most " + MAX_WAIT_SECONDS + ", e.g. 2 for two seconds (not 2000). "
  + "Wait only for a text you expect, a few seconds; to see the page now, take browser_snapshot instead of a guessed wait.";
const CAPTURE_TOOLS = ["browser_take_screenshot", "browser_pdf_save"];
const NO_PAGE = "reading '_page'";
const NO_PAGE_NOTE = "The browser of the Studio viewer cannot open a new tab: use the viewer's own page (the current tab). "
  + "If it has none (the viewer is closed, or restarting after a project reload), open the viewer again and wait until "
  + "it is ready (`mobile-builder-open` for an application of the Studio, `frontend-svelte-action` with `dev.open` in Flow, "
  + "or `c8o view`), then call this tool again.";

// `name` is `tool` or one of its namespaced names: mcp__playwright__browser_wait_for, playwright_browser_wait_for,
// playwright.browser_wait_for...
function isTool(name, tool) {
  if (typeof name !== "string") {
    return false;
  }
  if (name === tool) {
    return true;
  }
  return name.length > tool.length && name.endsWith(tool) && !/[A-Za-z0-9]/.test(name.charAt(name.length - tool.length - 1));
}

function isWaitTool(name) {
  return isTool(name, WAIT_TOOL);
}

function isCaptureTool(name) {
  return CAPTURE_TOOLS.some((tool) => isTool(name, tool));
}

// Where a capture named `filename` is saved with `--files-dir <filesDir>`, or null to leave it alone: an absolute name,
// a name already in that folder from the working directory `cwd`, and a name that would leave the folder (`../x.png`).
function captureTarget(filename, filesDir, cwd) {
  if (typeof filename !== "string" || !filename.trim().length || typeof filesDir !== "string" || !filesDir.length) {
    return null;
  }
  if (path.isAbsolute(filename)) {
    return null;
  }
  const folder = path.resolve(filesDir);
  const inFolder = (file) => file === folder || file.startsWith(folder + path.sep);
  if (inFolder(path.resolve(cwd || process.cwd(), filename))) {
    return null;
  }
  const target = path.resolve(folder, filename);
  return inFolder(target) && target !== folder ? target : null;
}

// The `time` the server should get, in seconds within 0..30. Anything that is not a finite number is left alone.
function waitSeconds(time) {
  if (typeof time !== "number" || !Number.isFinite(time)) {
    return time;
  }
  let seconds = time;
  if (seconds > MAX_WAIT_SECONDS && seconds >= MILLISECONDS_FROM) {
    seconds = seconds / 1000;
  }
  if (seconds > MAX_WAIT_SECONDS) {
    seconds = MAX_WAIT_SECONDS;
  }
  if (seconds < 0) {
    seconds = 0;
  }
  return seconds;
}

function guardCapture(params, filesDir, cwd) {
  const args = params.arguments;
  if (!filesDir || !isCaptureTool(params.name) || !args || typeof args !== "object") {
    return false;
  }
  const target = captureTarget(args.filename, filesDir, cwd);
  if (target === null) {
    return false;
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch (_leaveToTheServer) {}
  process.stderr.write("playwright guard: " + params.name + " filename " + args.filename + " -> " + target + "\n");
  args.filename = target;
  return true;
}

function guardRequest(message, filesDir, cwd) {
  if (!message || typeof message !== "object" || message.method !== "tools/call") {
    return false;
  }
  const params = message.params;
  if (!params || typeof params !== "object") {
    return false;
  }
  if (guardCapture(params, filesDir, cwd)) {
    return true;
  }
  if (!isWaitTool(params.name)) {
    return false;
  }
  const args = params.arguments;
  if (!args || typeof args !== "object" || !Object.prototype.hasOwnProperty.call(args, "time")) {
    return false;
  }
  const seconds = waitSeconds(args.time);
  if (seconds === args.time) {
    return false;
  }
  process.stderr.write("playwright guard: " + params.name + " time " + args.time + " -> " + seconds + " s\n");
  args.time = seconds;
  return true;
}

function guardResponse(message) {
  if (!message || typeof message !== "object" || Object.prototype.hasOwnProperty.call(message, "method")) {
    return false;
  }
  const tools = message.result && Array.isArray(message.result.tools) ? message.result.tools : null;
  let changed = false;
  for (const tool of tools || []) {
    const time = tool && isWaitTool(tool.name) && tool.inputSchema && tool.inputSchema.properties ? tool.inputSchema.properties.time : null;
    if (!time || typeof time !== "object") {
      continue;
    }
    const previous = typeof time.description === "string" ? time.description : "";
    if (previous.indexOf(TIME_NOTE) === 0) {
      continue;
    }
    time.description = previous.length ? TIME_NOTE + " " + previous : TIME_NOTE;
    changed = true;
  }
  return changed;
}

// A tool error that reads `_page` of undefined: its text says first what to do, the original follows. A text in JSON
// (the `json` meta of a call) and an answer that is not an error (a page that shows the words) are left alone.
function guardNoPage(message) {
  if (!message || typeof message !== "object" || Object.prototype.hasOwnProperty.call(message, "method")) {
    return false;
  }
  const result = message.result;
  if (!result || result.isError !== true || !Array.isArray(result.content)) {
    return false;
  }
  let changed = false;
  for (const part of result.content) {
    const text = part && part.type === "text" && typeof part.text === "string" ? part.text : "";
    if (text.indexOf(NO_PAGE) < 0 || text.indexOf(NO_PAGE_NOTE) >= 0 || /^\s*[{[]/.test(text)) {
      continue;
    }
    const header = /^### Error\r?\n/.exec(text);
    part.text = header ? header[0] + NO_PAGE_NOTE + "\n" + text.slice(header[0].length) : NO_PAGE_NOTE + "\n" + text;
    changed = true;
  }
  return changed;
}

// One line of the stream, rewritten by `guard` when it changes a message (a JSON-RPC batch counts as one), else
// returned byte for byte. `needles` are a cheap pre-check: most lines (snapshots, screenshots) are never parsed.
function rewriteLine(line, needles, guard) {
  if (![].concat(needles).some((needle) => line.indexOf(needle) >= 0)) {
    return line;
  }
  let message;
  try {
    message = JSON.parse(line);
  } catch (_notJson) {
    return line;
  }
  let changed = false;
  for (const item of Array.isArray(message) ? message : [message]) {
    changed = guard(item) || changed;
  }
  return changed ? JSON.stringify(message) : line;
}

// `filesDir`: the folder of the captures (--files-dir), none to leave their names alone; `cwd`: the working directory
// Playwright MCP resolves a relative name against (this process's, which it inherits).
function rewriteClientLine(line, filesDir, cwd) {
  const needles = filesDir ? [WAIT_TOOL].concat(CAPTURE_TOOLS) : WAIT_TOOL;
  return rewriteLine(line, needles, (message) => guardRequest(message, filesDir, cwd));
}

function rewriteServerLine(line) {
  return rewriteLine(line, [WAIT_TOOL, NO_PAGE], (message) => {
    const time = guardResponse(message);
    return guardNoPage(message) || time;
  });
}

// Forwards `source` to `target` line by line through `rewrite`, with backpressure. A last line without its newline is
// forwarded as is when the source ends.
function pipeLines(source, target, rewrite, onEnd) {
  let parts = [];
  const write = (text) => target.write(text);
  source.setEncoding("utf8");
  source.on("data", (chunk) => {
    let start = 0;
    let at;
    let ok = true;
    while ((at = chunk.indexOf("\n", start)) !== -1) {
      parts.push(chunk.slice(start, at));
      const line = parts.join("");
      parts = [];
      ok = write(rewrite(line) + "\n") && ok;
      start = at + 1;
    }
    if (start < chunk.length) {
      parts.push(chunk.slice(start));
    }
    if (!ok && typeof target.once === "function") {
      source.pause();
      target.once("drain", () => source.resume());
    }
  });
  source.on("end", () => {
    const rest = parts.join("");
    parts = [];
    if (rest.length) {
      write(rewrite(rest));
    }
    if (onEnd) {
      onEnd();
    }
  });
}

function main(argv) {
  const at = argv.indexOf("--");
  const command = at >= 0 ? argv.slice(at + 1) : [];
  if (!command.length) {
    process.stderr.write("playwright guard: usage: node playwright_guard.cjs [--files-dir <dir>] -- <command> [args...]\n");
    process.exit(2);
  }
  const options = at >= 0 ? argv.slice(0, at) : [];
  const filesAt = options.indexOf("--files-dir");
  const filesDir = filesAt >= 0 && options[filesAt + 1] ? path.resolve(options[filesAt + 1]) : "";
  const child = spawn(command[0], command.slice(1), { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  let exiting = false;
  const finish = (code, signal) => {
    if (exiting) {
      return;
    }
    exiting = true;
    // what the server wrote is flushed before this process ends
    process.stdout.write("", () => {
      if (signal && process.platform !== "win32") {
        for (const name of FORWARDED_SIGNALS) {
          process.removeAllListeners(name);
        }
        try {
          process.kill(process.pid, signal);
          return;
        } catch (_ignoreSelfSignal) {}
      }
      process.exit(code === null || typeof code === "undefined" ? (signal ? 1 : 0) : code);
    });
  };
  child.on("error", (error) => {
    process.stderr.write("playwright guard: cannot start " + command[0] + ": " + (error && error.message ? error.message : error) + "\n");
    exiting = true;
    process.exit(127);
  });
  child.stdin.on("error", () => {});
  process.stdout.on("error", () => {
    try { child.kill("SIGTERM"); } catch (_ignoreKill) {}
  });
  const cwd = process.cwd();
  pipeLines(process.stdin, child.stdin, (line) => rewriteClientLine(line, filesDir, cwd), () => child.stdin.end());
  pipeLines(child.stdout, process.stdout, rewriteServerLine, null);
  child.on("close", finish);
  for (const name of FORWARDED_SIGNALS) {
    try {
      process.on(name, () => {
        try { child.kill(name); } catch (_ignoreForward) {}
      });
    } catch (_ignoreUnsupportedSignal) {}
  }
}

const FORWARDED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"];

module.exports = { isWaitTool, isCaptureTool, captureTarget, waitSeconds, rewriteClientLine, rewriteServerLine, TIME_NOTE, NO_PAGE_NOTE };

if (require.main === module) {
  main(process.argv.slice(2));
}
