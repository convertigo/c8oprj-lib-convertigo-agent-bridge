// Vibe keeps the tools of its MCP servers behind search_tool_functions, a model request of several seconds each time:
// the instructions of a Vibe session name the Playwright tools as run_typescript calls them, so that the first browser
// proof needs no search. The other providers keep their own names.
// node tests/vibe_playwright_tool_names.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const javaProxy = new Proxy(function(){},{get(_t,p){if(p===Symbol.toPrimitive)return ()=>'';return javaProxy;},apply(){return javaProxy;},construct(){return javaProxy;}});
global.Packages=javaProxy;global.context=javaProxy;global.C8O={agentBridge:{}};
for(const name of ['common','codex','claude'])vm.runInThisContext(fs.readFileSync('js/agent_bridge_'+name+'.js','utf8'));

flowCapabilityAvailable = () => true;
for (const profile of ['flow', 'generalist']) {
  const vibe = agentSkillInstructions('vibe', profile);
  assert.match(vibe, /In `run_typescript`, call the Playwright tools by their exact names, without any tool search/, profile);
  for (const call of ['browser_navigate({ url })', 'browser_snapshot({})', 'browser_evaluate({ function:', 'browser_take_screenshot({ filename:'])
    assert.ok(vibe.includes('`tools.mcp_playwright.' + call), profile + ': ' + call);
  assert.match(vibe, /`tools\.mcp_playwright\.browser_tabs\(\{action:"list"\}\)`/, profile + ': the fast check with the names of Vibe');
  assert.doesNotMatch(vibe, /`playwright\.browser_/, profile + ': no name another provider uses');
}
for (const provider of ['codex', 'claude']) {
  const text = agentSkillInstructions(provider, 'flow');
  assert.doesNotMatch(text, /tools\.mcp_playwright/, provider);
  assert.match(text, /`playwright\.browser_tabs\(\{action:"list"\}\)`/, provider);
}
// a Vibe home of the Studio takes its AGENTS.md from the Convertigo MCP project (_setupVibe): the sections the Bridge
// writes there (c8o of a Flow or a Low Code conversation, the Flow facade) carry the rule
for (const [name, text] of [['c8o, Flow conversation', vibeFlowCliFlowSection()], ['c8o, Low Code session', vibeFlowCliSection()],
  ['Flow facade', vibeFlowFacadeAgents('http://localhost:18080/convertigo/api/flow-mcp')]]) {
  assert.match(text, /In `run_typescript`, call the Playwright tools by their exact names, without any tool search: `tools\.mcp_playwright\.browser_navigate\(\{ url \}\)`/, name);
}
assert.match(mergeVibeFlowCliSection('# Convertigo Vibe Workspace\n', true, true), /tools\.mcp_playwright\.browser_navigate/, 'merged into the home');
// the server is named playwright in the Vibe configuration, hence the mcp_playwright group of its tools
assert.match(fs.readFileSync('js/agent_bridge_common.js', 'utf8'), /'name = "playwright"'/);
console.log('vibe playwright tool names ok');
