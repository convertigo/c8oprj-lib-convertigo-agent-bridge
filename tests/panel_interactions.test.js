// Interactions the Tigo panel answers: the agent's questions (ACP elicitation/create) and, in the "ask" permission
// mode, its permission requests are held, pushed as question/request and permission/request, answered through
// agent_interaction_answer, cancelled after their timeout or when the turn stops. Claude's edits and writes carry
// their changes as diffs.
// node --test tests/panel_interactions.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const java = new Proxy(function () {}, { get(_t, p) { if (p === Symbol.toPrimitive) return () => ''; return java; }, apply() { return java; }, construct() { return java; } });
const common = fs.readFileSync(path.join(__dirname, '../js/agent_bridge_common.js'), 'utf8');
const claude = fs.readFileSync(path.join(__dirname, '../js/agent_bridge_claude.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function harness(entryFields) {
  const s = { Packages: java, context: java, C8O: { agentBridge: {} } };
  vm.createContext(s);
  vm.runInContext(common, s);
  const answers = [], events = [];
  const entry = Object.assign({}, entryFields || {});
  s.sendJsonResponse = (_entry, id, result) => answers.push({ id, result: plain(result) });
  s.pushEvent = (_entry, type, data) => events.push({ type, data: plain(data) });
  s.resolveHandle = h => String(h || '');
  s.getRegistry = () => ({ get: h => (h === 'h1' ? entry : null) });
  return { s, entry, answers, events };
}

const question = { id: 7, method: 'elicitation/create', params: { sessionId: 's1', toolCallId: 't1', message: 'User input required', mode: 'form',
  requestedSchema: { properties: { q0: { type: 'string', title: 'Base', description: 'Which base?', oneOf: [{ const: 'Prod', title: 'Prod' }, { const: 'Test', title: 'Test' }] } }, required: ['q0'] } } };

test('the start options say which interactions the panel shows', () => {
  const { s } = harness();
  assert.deepEqual(plain(s.panelInteractionsOf({ panelInteractions: 'questions,permissions' })), { questions: true, permissions: true });
  assert.deepEqual(plain(s.panelInteractionsOf({ panelInteractions: 'questions' })), { questions: true, permissions: false });
  assert.deepEqual(plain(s.panelInteractionsOf({})), { questions: false, permissions: false });
});

test('a question goes to a panel that shows questions, and its answer goes back to the agent', () => {
  const { s, entry, answers, events } = harness({ panelQuestions: true });
  s.handleAgentRequest(entry, question);
  assert.equal(answers.length, 0, 'held: no answer yet');
  const request = events.find(e => e.type === 'question/request').data;
  assert.equal(request.message, 'User input required');
  assert.equal(request.toolCallId, 't1');
  assert.equal(request.schema.properties.q0.title, 'Base');
  assert.equal(request.expiresInMs, 600000);
  const refused = s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId: request.requestId, action: 'accept', content: '' });
  assert.equal(refused.ok, false, 'an accepted question needs its answers');
  const done = s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId: request.requestId, action: 'accept', content: '{"q0":"Test"}' });
  assert.equal(done.status, 'answered');
  assert.deepEqual(answers, [{ id: 7, result: { action: 'accept', content: { q0: 'Test' } } }]);
  assert.deepEqual(events.find(e => e.type === 'question/resolved').data, { requestId: request.requestId, action: 'accept', content: { q0: 'Test' } });
  assert.equal(s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId: request.requestId, action: 'decline' }).status, 'not_pending', 'answered once');
});

test('the answers may come as text that is not a JS string (a java.lang.String sequence variable)', () => {
  const { s, entry, answers, events } = harness({ panelQuestions: true });
  s.handleAgentRequest(entry, question);
  const requestId = events.find(e => e.type === 'question/request').data.requestId;
  const javaString = { toString: () => '{"q0":"Test"}', [Symbol.toStringTag]: 'JavaObject' };
  assert.equal(s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId, action: 'accept', content: javaString }).status, 'answered');
  assert.deepEqual(answers, [{ id: 7, result: { action: 'accept', content: { q0: 'Test' } } }]);
});

test('without the panel, or past its timeout, a question is cancelled', () => {
  const plainPanel = harness({});
  plainPanel.s.handleAgentRequest(plainPanel.entry, question);
  assert.deepEqual(plainPanel.answers, [{ id: 7, result: { action: 'cancel' } }]);
  const { s, entry, answers, events } = harness({ panelQuestions: true });
  s.handleAgentRequest(entry, question);
  const requestId = events.find(e => e.type === 'question/request').data.requestId;
  assert.equal(s.settleInteractions(entry, 'expired', false), 0, 'not yet');
  entry.pendingInteractions[requestId].expiresAt = 0;
  assert.equal(s.settleInteractions(entry, 'expired', false), 1);
  assert.deepEqual(answers, [{ id: 7, result: { action: 'cancel' } }]);
  assert.equal(events.find(e => e.type === 'question/expired').data.requestId, requestId);
});

const permission = { id: 9, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'e1', title: 'bash: rm -rf build', kind: 'execute' },
  options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow_always', name: 'Allow for this session', kind: 'allow_always' }, { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' }] } };

test('in the ask mode a permission waits for the panel, which picks one of its options', () => {
  const { s, entry, answers, events } = harness({ panelPermissions: true, permissionMode: 'ask' });
  s.handleAgentRequest(entry, permission);
  assert.equal(answers.length, 0);
  const request = events.find(e => e.type === 'permission/request').data;
  assert.deepEqual(request.options.map(o => o.optionId), ['allow_once', 'allow_always', 'reject_once']);
  assert.equal(request.toolCall.title, 'bash: rm -rf build');
  assert.equal(s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId: request.requestId, optionId: 'yolo' }).ok, false, 'only an offered option');
  s.C8O.agentBridge.answerInteraction({ handle: 'h1', requestId: request.requestId, optionId: 'reject_once' });
  assert.deepEqual(answers, [{ id: 9, result: { outcome: { outcome: 'selected', optionId: 'reject_once' } } }]);
  assert.equal(events.find(e => e.type === 'permission/selected').data.byUser, true);
});

test('the auto mode, a panel without permissions and No Code keep answering at once', () => {
  for (const fields of [{ panelPermissions: true, permissionMode: 'auto' }, { permissionMode: 'ask' }, { panelPermissions: true, permissionMode: 'ask', noCode: true }]) {
    const { s, entry, answers, events } = harness(fields);
    s.handleAgentRequest(entry, permission);
    assert.equal(answers.length, 1, JSON.stringify(fields));
    assert.ok(!events.some(e => e.type === 'permission/request'));
  }
});

test('a stopped turn cancels what waits for the panel: a permission gets its reject option', () => {
  const { s, entry, answers, events } = harness({ panelPermissions: true, permissionMode: 'ask', panelQuestions: true });
  s.handleAgentRequest(entry, permission);
  s.handleAgentRequest(entry, question);
  assert.equal(s.settleInteractions(entry, 'interrupted', true), 2);
  assert.deepEqual(answers.map(a => a.result), [{ outcome: { outcome: 'selected', optionId: 'reject_once' } }, { action: 'cancel' }]);
  assert.ok(events.some(e => e.type === 'permission/cancelled' && e.data.reason === 'interrupted'));
  assert.ok(events.some(e => e.type === 'question/resolved' && e.data.action === 'cancel'));
});

test('Vibe hears of form support only for a panel that shows questions, and the prompt sets the permission mode', () => {
  const vibe = fs.readFileSync(path.join(__dirname, '../js/agent_bridge_vibe.js'), 'utf8');
  assert.match(vibe, /elicitation: entry\.panelQuestions === true \? \{ form: \{\} \} : undefined/);
  assert.match(vibe, /entry\.permissionMode = trim\([^;]+=== "ask" \? "ask" : "auto";/);
  assert.match(common, /settleInteractions\(entry, "expired", false\);\n\s+\}\n\s+var cursor = intValue\(options\.cursor/);
  assert.match(common, /settleInteractions\(entry, "interrupted", true\);/);
  const sequence = fs.readFileSync(path.join(__dirname, '../_c8oProject/sequences/agent_interaction_answer.yaml'), 'utf8');
  assert.match(sequence, /C8O\.agentBridge\.answerInteraction\(\{/);
  assert.match(fs.readFileSync(path.join(__dirname, '../c8oProject.yaml'), 'utf8'), /↓agent_interaction_answer \[sequences\.GenericSequence\]: 🗏 sequences\/agent_interaction_answer\.yaml/);
});

test('Claude edits and writes carry their changes, numbered from the structured patch', () => {
  const s = { Packages: java, context: java, C8O: { agentBridge: {} } };
  vm.createContext(s);
  vm.runInContext(common, s);
  vm.runInContext(claude, s);
  assert.deepEqual(plain(s.claudeInputDiffs('Edit', { file_path: '/w/a.ts', old_string: 'a', new_string: 'b' })), [{ path: '/w/a.ts', oldText: 'a', newText: 'b' }]);
  assert.deepEqual(plain(s.claudeInputDiffs('MultiEdit', { file_path: '/w/a.ts', edits: [{ old_string: 'x', new_string: 'y' }, { old_string: 'p', new_string: 'q' }] })).length, 2);
  assert.deepEqual(plain(s.claudeInputDiffs('Write', { file_path: '/w/n.md', content: '# T' })), [{ path: '/w/n.md', oldText: '', newText: '# T' }]);
  assert.deepEqual(plain(s.claudeInputDiffs('Bash', { command: 'ls' })), []);
  assert.deepEqual(plain(s.claudeResultDiffs({ filePath: '/w/a.ts', structuredPatch: [{ oldStart: 10, newStart: 10, lines: [' keep', '-old', '+new'] }] })),
    [{ path: '/w/a.ts', oldText: 'keep\nold', newText: 'keep\nnew', startLine: 10 }]);
  assert.deepEqual(plain(s.claudeResultDiffs({ type: 'create', filePath: '/w/n.md', content: '# T', structuredPatch: [] })), [{ path: '/w/n.md', oldText: '', newText: '# T', startLine: 1 }]);
  const big = s.claudeInputDiffs('Edit', { file_path: '/w/a.ts', old_string: 'x'.repeat(5000), new_string: 'y' });
  assert.equal(big[0].oldText.length, 4000);
  assert.equal(big[0].truncated, true);
});
