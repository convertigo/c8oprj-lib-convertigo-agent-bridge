// A turn that acted and ends with its plan still open, asking the user nothing, gets one nudge per user message: a
// client's agent stopped after 2 of its tasks and the user had to write "continue" (feedback group da24f6dc). The proof
// prompt also reaches a turn that changed objects and claims nothing, when it asks the user nothing: "nudged: no" kept
// coming with Bridge b.54 (feedback group 4147ed1b).
// node --test tests/vibe_open_plan_nudge.test.js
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
  apply() {
    return javaProxy;
  },
  construct() {
    return javaProxy;
  }
});
const threads = [];
function FakeThread(runnable, name) {
  this.runnable = runnable;
  this.name = name;
  this.setDaemon = () => {};
  this.start = () => threads.push(this);
}
FakeThread.sleep = () => {};
const packages = new Proxy({}, {
  get(_target, property) {
    if (property !== "java") {
      return javaProxy;
    }
    return new Proxy({}, {
      get(_t, pkg) {
        if (pkg !== "lang") {
          return javaProxy;
        }
        return new Proxy({}, {
          get(_l, name) {
            if (name === "Thread") {
              return FakeThread;
            }
            if (name === "Runnable") {
              return function (body) { return body; };
            }
            return javaProxy;
          }
        });
      }
    });
  }
});
const sandbox = { Packages: packages, context: javaProxy, request: javaProxy, log: javaProxy, C8O: { agentBridge: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(process.env.BRIDGE_COMMON_PATH || path.join(root, "js/agent_bridge_common.js"), "utf8"), sandbox, { filename: "agent_bridge_common.js" });
const stopped = [];
sandbox.processAlive = () => true;
sandbox.stopEntry = (entry) => { stopped.push(entry.handle); sandbox.pushEvent(entry, "system/closed", { handle: entry.handle }); };

function fakeEntry() {
  const events = [];
  const written = [];
  return {
    handle: "vibe-test", provider: "vibe", protocol: "acp", status: "running", sessionId: "s1",
    nextIndex: 0, firstIndex: 0, lastAccess: 0, lastError: "", process: {}, pending: new Map(),
    writer: { write(text) { written.push(String(text)); }, newLine() {}, flush() {} },
    events: { add(event) { events.push(event); }, size() { return events.length; }, remove() { events.shift(); } },
    _events: events, _written: written
  };
}



const update = (body) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: body } });
const say = (text, messageId) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, messageId: messageId || "m" + text.length });
const call = (id, title, rawInput) => update({ sessionUpdate: "tool_call", toolCallId: id, title, status: "in_progress", rawInput: rawInput || {} });
const done = (id, status) => update({ sessionUpdate: "tool_call_update", toolCallId: id, status: status || "completed", rawOutput: { type: "success" } });
const answer = (id, stopReason) => JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: stopReason || "end_turn" } });
const play = (entry, lines) => lines.forEach((line) => sandbox.handleAcpLine(entry, line, "stdout"));
const prompts = (entry) => entry._written.map((w) => JSON.parse(w)).filter((m) => m.method === "session/prompt");
const types = (entry, type) => entry._events.filter((event) => event.type === type);

// The server store: a Java map per key, the proof states a Java map from the conversation id to a JSON string.
let clock = 5000000;
sandbox.now = () => clock;
const store = new Map();
sandbox.context = { server: { get: (key) => (store.has(key) ? store.get(key) : null), set: (key, value) => store.set(key, value) } };
function proofState(conversationId, unproven, extra) {
  const states = { get: (id) => (id === conversationId ? JSON.stringify(Object.assign({ v: 1, at: clock, writes: unproven.length, unproven, lastProof: null }, extra || {})) : null) };
  store.set("lib_ConvertigoMCP.proofState", states);
}
function turn(id) {
  const entry = fakeEntry();
  entry.nextRequestId = 100;
  entry.mcpConversationId = "agent-conv-1";
  entry.pending.put = (key, value) => entry.pending.set(key, value);
  entry.pending.set(String(id), { id, method: "session/prompt" });
  sandbox.pushEvent(entry, "turn/start", { requestId: id });
  return entry;
}
const item = (qname, kind, changedAt) => ({ qname, project: "Shop", kind, changedAt });

const plan = (statuses) => update({ sessionUpdate: "plan", entries: statuses.map((status, i) => ({ content: "Step " + (i + 1), status, priority: "medium" })) });
const acted = [call("e1", "mcp_Convertigo.databaseobject_tree_apply"), done("e1")];

test("a turn that acted with its plan open and asks nothing is asked to go on, once per user message", () => {
  store.clear();
  const entry = turn(20);
  play(entry, [plan(["completed", "completed", "in_progress", "pending", "pending"]), ...acted, say("J'ai cr\u00e9\u00e9 les tables et la s\u00e9quence."), answer(20)]);
  assert.equal(types(entry, "turn/end").length, 0, "the turn goes on");
  const sent = prompts(entry);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].params.prompt[0].text, "Note from the Agent Bridge: your turn ended with your plan unfinished (2 of 5 steps done; next: Step 3) "
    + "and no question to the user. Go on with the next step now. If you stop on purpose (you need the user's answer, or something blocks you), "
    + "update the plan and say so to the user in one or two sentences.");
  const nudge = types(entry, "turn/nudge")[0].data;
  assert.deepEqual([nudge.reason, nudge.count, nudge.max, nudge.plan.done, nudge.plan.total], ["open_plan", 1, 2, 2, 5]);
  assert.match(types(entry, "progress/message")[0].data.text, /plan at 2\/5 and no question/);
  // the agent goes on, does one step, and stops again with the plan open: the turn ends this time
  play(entry, [plan(["completed", "completed", "completed", "pending", "pending"]), ...acted, say("La page est faite."), answer(sent[0].id)]);
  assert.equal(prompts(entry).length, 1);
  assert.equal(types(entry, "turn/end").length, 1);
});

test("a question, a card that asks, a turn that only read, a finished plan, a Stop: no nudge", () => {
  store.clear();
  const cases = [
    [plan(["completed", "pending"]), ...acted, say("Je continue avec la page suivante ?")],
    [plan(["completed", "pending"]), ...acted, say("Dites-moi quelle table utiliser.")],
    [plan(["completed", "pending"]), call("c1", "mcp_Convertigo.nocode-decision-ask"), done("c1"), say("J'attends votre choix.")],
    [plan(["completed", "pending"]), call("r1", "mcp_Convertigo.databaseobject_tree_get"), done("r1"), say("Voici le projet.")],
    [plan(["completed", "completed"]), ...acted, say("Tout est fait.")]
  ];
  cases.forEach((lines, i) => {
    const entry = turn(30 + i);
    play(entry, [...lines, answer(30 + i)]);
    assert.equal(prompts(entry).length, 0, "case " + i);
    assert.equal(types(entry, "turn/end").length, 1, "case " + i);
  });
  const stopped = turn(40);
  play(stopped, [plan(["completed", "pending"]), ...acted]);
  sandbox.pushEvent(stopped, "turn/interrupt_requested", { protocol: "acp" });
  play(stopped, [say("J'ai fait la premi\u00e8re \u00e9tape."), answer(40, "cancelled")]);
  assert.equal(prompts(stopped).length, 0, "never after a Stop");
});

test("a turn that changed objects and claims nothing gets the proof prompt unless it asks the user or says what is unverified", () => {
  const entry = turn(50);
  proofState("agent-conv-1", [item("Shop.sq:SaveOrder", "backend", clock + 1)]);
  clock += 10;
  play(entry, [...acted, say("Voici l'\u00e9tat de la s\u00e9quence SaveOrder."), answer(50)]);
  const sent = prompts(entry);
  assert.equal(sent.length, 1);
  assert.match(sent[0].params.prompt[0].text, /^Note from the Agent Bridge: your turn ends, and 1 object\(s\) you changed in this turn have no proof after their last change: `Shop\.sq:SaveOrder` \(backend\)\. Prove them now/);
  assert.equal(types(entry, "turn/nudge")[0].data.reason, "unproven_changes");
  for (const text of ["Voulez-vous que je la teste ?", "SaveOrder est modifi\u00e9e mais non v\u00e9rifi\u00e9e."]) {
    const asked = turn(51);
    proofState("agent-conv-1", [item("Shop.sq:SaveOrder", "backend", clock + 1)]);
    clock += 10;
    play(asked, [...acted, say(text), answer(51)]);
    assert.equal(prompts(asked).length, 0, text);
    assert.equal(types(asked, "warning").find((event) => event.data.reason === "unverified_changes").data.nudged, false, text);
  }
});
