// On a server, an agent calls the Convertigo MCP of its own engine: several engines can share one address behind a front
// without affinity, and the MCP keeps the leases of its tokens and the requests of the panel in the memory of the engine
// that made them. The public address stays in X-Convertigo-Request-Host / X-Convertigo-Https-State for the links.
// node tests/local_mcp_route.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const NodeURL = URL;
const javaProxy = new Proxy(function(){},{get(_t,p){if(p===Symbol.toPrimitive)return ()=>'';return javaProxy;},apply(){return javaProxy;},construct(){return javaProxy;}});
global.Packages=javaProxy;global.context=javaProxy;global.C8O={agentBridge:{}};
for(const name of ['common','codex','claude'])vm.runInThisContext(fs.readFileSync('js/agent_bridge_'+name+'.js','utf8'));
tigoVibeServers = () => [];
managedMcpCatalogRevision = () => '';
mcpProjectGuidanceVersion = () => 'g1';
// java.net.URL, as the engine has it
URL = function (text) {
  const u = new NodeURL(text);
  this.getProtocol = () => u.protocol.replace(/:$/, '');
  this.getHost = () => u.hostname;
  this.getPort = () => (u.port === '' ? -1 : Number(u.port));
  this.getPath = () => u.pathname;
};
const kept = new Map();
const server = { get: k => (kept.has(k) ? kept.get(k) : null), set: (k, v) => kept.set(k, v) };
const request = (port, attributes = {}) => ({
  getLocalPort: () => port,
  getContextPath: () => '/convertigo',
  getAttribute: name => (name in attributes ? attributes[name] : null)
});
let studio = false;
engineIsLocalStudio = () => studio;
const named = (headers, name) => headers.filter(h => h.name === name).map(h => h.value);
const session = endpoint => buildMcpServers(endpoint, { conversationId: 'agent-1', skillProfile: 'nocode' })[0];

global.context = { httpServletRequest: request(28080), server };
let s = session('https://tigo.example.com/convertigo/api/mcp');
assert.match(s.url, /^http:\/\/127\.0\.0\.1:28080\/convertigo\/api\/mcp\?/, 'the MCP of this engine, on the loopback address');
assert.deepEqual(named(s.headers, 'X-Convertigo-Request-Host'), ['tigo.example.com']);
assert.deepEqual(named(s.headers, 'X-Convertigo-Https-State'), ['on']);
assert.equal(named(s.headers, 'Authorization').length <= 1, true);

s = session('http://10.1.2.3:28080/convertigo/api/mcp?x=1');
assert.match(s.url, /^http:\/\/127\.0\.0\.1:28080\/convertigo\/api\/mcp\?x=1&/, 'the query of the endpoint is kept');
assert.deepEqual(named(s.headers, 'X-Convertigo-Request-Host'), ['10.1.2.3:28080'], 'a port of the address is kept');
assert.deepEqual(named(s.headers, 'X-Convertigo-Https-State'), ['off']);

// out of a request (a Vibe a thread of the Bridge starts again): the connector seen last
global.context = { httpServletRequest: null, server };
assert.match(session('https://tigo.example.com/convertigo/api/mcp').url, /^http:\/\/127\.0\.0\.1:28080\//);

const unchanged = (endpoint, why) => {
  const r = session(endpoint);
  assert.ok(r.url.startsWith(endpoint.split('?')[0] + '?'), why + ': ' + r.url);
  assert.deepEqual(named(r.headers, 'X-Convertigo-Request-Host'), [], why);
};
global.context = { httpServletRequest: request(28080), server };
unchanged('http://localhost:28080/convertigo/api/mcp', 'already on the loopback address');
s = session('http://localhost:8080/convertigo/api/mcp');
assert.match(s.url, /^http:\/\/127\.0\.0\.1:28080\//, 'the loopback address on another port is a front of its own');
assert.deepEqual(named(s.headers, 'X-Convertigo-Request-Host'), ['localhost:8080']);
unchanged('https://tigo.example.com/other/api/mcp', 'another context than this engine');
studio = true;
unchanged('https://tigo.example.com/convertigo/api/mcp', 'a Studio of a desktop keeps its address');
studio = false;
kept.clear();
global.context = { httpServletRequest: request(28443, { 'javax.servlet.request.cipher_suite': 'TLS_AES_128_GCM_SHA256' }), server };
unchanged('https://tigo.example.com/convertigo/api/mcp', 'an engine called over TLS only');
global.context = { httpServletRequest: request(28080), server };

// config.toml: the url and the headers of the `Convertigo` and `convertigo-flow` servers
const lines = vibeConfigMcpHeaderLines({ skillProfile: 'nocode' }, 'https://tigo.example.com/convertigo/api/mcp');
assert.ok(lines.includes('"X-Convertigo-Request-Host" = "tigo.example.com"'), lines.join('\n'));
assert.ok(lines.includes('"X-Convertigo-Https-State" = "on"'));
assert.deepEqual(vibeConfigMcpHeaderLines({}, 'http://localhost:28080/convertigo/api/mcp').filter(l => /Request-Host/.test(l)), []);
assert.match(vibeFlowMcpTransportEndpoint('https://tigo.example.com/convertigo/api/flow-mcp', {}), /^http:\/\/127\.0\.0\.1:28080\/convertigo\/api\/flow-mcp/);
// the probe of a session reads the tools where the agent will
const probe = convertigoMcpProbeTarget('https://tigo.example.com/convertigo/api/mcp', { skillProfile: 'nocode' });
assert.match(probe.url, /^http:\/\/127\.0\.0\.1:28080\//);
assert.deepEqual(named(probe.headers, 'X-Convertigo-Request-Host'), ['tigo.example.com']);
console.log('local mcp route ok');
