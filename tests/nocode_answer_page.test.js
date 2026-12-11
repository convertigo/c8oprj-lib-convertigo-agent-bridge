// MCP 0.3.0-beta.34 bounds every tool answer under ~14,000 characters (indented JSON, as Vibe weighs a script return):
// a longer one comes as partialAnswer pages read with answer-page. The No Code instruction listed the only Convertigo
// tools a No Code agent may call; answer-page must be among them, or the agent cannot read the rest of a long answer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the No Code agent may read the next pages of a long answer with answer-page', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'agent_bridge_common.js'), 'utf8');
  assert.match(source, /nocode-report-create when it is listed, answer-page for the next pages of a long answer \(partialAnswer\), next-steps for the offers that end a turn, and the project tools nocode-requests-update, nocode-decision-ask, nocode-validation-ask and nocode-publish-ask when they are listed\. A No Code session has no log-view and no other Convertigo tool\./);
});

// MCP 0.3.0-beta.33 added nocode-attachment-read, which reads the files the user attaches in the Tigo panel: the same
// list must name it, or "no other Convertigo tool" forbids it.
test('the No Code agent may read the files the user attaches with nocode-attachment-read', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'agent_bridge_common.js'), 'utf8');
  assert.match(source, /nocode-baserow-\*, nocode-attachment-read for the files the user attaches, nocode-report-create when it is listed/);
});

// MCP next-steps (0.3.0-beta.80) and the project mode of No Code (the cards of the Tigo panel): the same list names them,
// or "no other Convertigo tool" forbids them; a card ends the turn, and a refused card is asked in the text.
test('the No Code agent may offer next steps and use the project tools, and a card ends its turn', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'agent_bridge_common.js'), 'utf8');
  assert.match(source, /next-steps for the offers that end a turn, and the project tools nocode-requests-update, nocode-decision-ask, nocode-validation-ask and nocode-publish-ask when they are listed/);
  assert.match(source, /"A decision, a validation or a go asked with a project tool ends your turn: write one sentence, stop, and read the user's answer in the next message, whose turn context says what it answers\. When a project tool answers panel_unsupported, ask in your text instead: one question, no card\.",/);
});
