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
// a Vibe home of the Studio takes its AGENTS.md from the Convertigo MCP project (_setupVibe), whose last line is the rule
// (vibeStudioPlaywrightRule, added by the Bridge when an older project did not write it): the sections the Bridge adds on
// top of it (c8o of a Flow or a Low Code conversation) do not repeat it; a Flow facade home, whose AGENTS.md the Bridge
// writes alone, has it once
assert.match(vibeFlowFacadeAgents('http://localhost:18080/convertigo/api/flow-mcp'), /In `run_typescript`, call the Playwright tools by their exact names, without any tool search: `tools\.mcp_playwright\.browser_navigate\(\{ url \}\)`/, 'Flow facade');
for (const [name, text] of [['c8o, Flow conversation', vibeFlowCliFlowSection()], ['c8o, Low Code session', vibeFlowCliSection()]]) {
  assert.doesNotMatch(text, /tools\.mcp_playwright/, name);
}
assert.ok(vibeStudioPlaywrightRule().startsWith('- When this home has the `playwright` MCP server and you call Playwright yourself, in `run_typescript`, call the Playwright tools by their exact names, without any tool search: `tools.mcp_playwright.browser_navigate({ url })`'));
assert.doesNotMatch(vibeStudioPlaywrightRule(), /browser-verify|sub-agent/, 'a lead-in for every profile');
// every call the rule writes out fits the tools/list of the Playwright MCP a new install takes by default (0.0.86): Vibe
// validates the arguments of a run_typescript call against that schema and refuses an unknown key or a missing required
// one (e8 series of 07/12: `ref`, `elements`, a screenshot without `scale`). The fixture is the one of the default
// version: raising the default without a fixture of its own tools/list fails here.
assert.equal(codexPlaywrightMcpPackageSpec({}), '@playwright/mcp@0.0.86', 'a new install takes the version the rule was checked against, not latest');
const pinned = codexPlaywrightMcpPackageSpec({}).split('@').pop();
const fixture = JSON.parse(fs.readFileSync('tests/fixtures/playwright-mcp-' + pinned + '-tools.json', 'utf8'));
assert.equal(fixture.source.split(',')[0], '@playwright/mcp ' + pinned, 'the fixture is the tools/list of the default version');
// the options still choose another version or package
assert.equal(codexPlaywrightMcpPackageSpec({ playwrightMcpVersion: 'latest' }), '@playwright/mcp@latest');
assert.equal(codexPlaywrightMcpPackageSpec({ codexPlaywrightMcpVersion: '0.0.90' }), '@playwright/mcp@0.0.90');
assert.equal(codexPlaywrightMcpPackageSpec({ playwrightMcpPackage: '@acme/mcp', playwrightVersion: '1.2.3' }), '@acme/mcp@1.2.3');
const schemas = Object.fromEntries(fixture.tools.map((t) => [t.name, t.inputSchema]));
const fits = (schema, value, where) => {
  for (const key of Object.keys(value)) assert.ok(schema.properties && key in schema.properties, where + ': unknown key ' + key);
  for (const key of schema.required || []) assert.ok(key in value, where + ': missing ' + key);
  for (const [key, v] of Object.entries(value)) {
    const s = schema.properties[key];
    if (s.type === 'array' && Array.isArray(v)) v.forEach((item, i) => fits(s.items, item, where + '.' + key + '[' + i + ']'));
    const type = Array.isArray(v) ? 'array' : typeof v;
    if (s.type) assert.equal(type, s.type === 'integer' ? 'number' : s.type, where + '.' + key + ': ' + type + ' instead of ' + s.type);
    if (s.enum) assert.ok(s.enum.includes(v), where + '.' + key + ': ' + v + ' not in ' + s.enum.join('|'));
  }
};
const calls = [...VIBE_PLAYWRIGHT_TOOLS_RULE.matchAll(/`tools\.mcp_playwright\.(browser_\w+)\((\{.*?\})\)`/g)];
assert.ok(calls.length >= 8, 'the rule writes out its calls: ' + calls.length);
for (const [, name, literal] of calls) {
  assert.ok(schemas[name], name + ' is a tool of the pinned server');
  const value = vm.runInNewContext('(' + literal + ')', { url: 'u', element: 'e', target: 't', text: 'x', name: 'n', value: 'v' });
  fits(schemas[name], value, name);
}
assert.match(VIBE_PLAYWRIGHT_TOOLS_RULE, /`run_typescript` refuses `setTimeout` with a delay/);
// the server is named playwright in the Vibe configuration, hence the mcp_playwright group of its tools
assert.match(fs.readFileSync('js/agent_bridge_common.js', 'utf8'), /'name = "playwright"'/);
console.log('vibe playwright tool names ok');
