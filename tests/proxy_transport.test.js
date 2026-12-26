const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function scope() {
  const javaStub = new Proxy(function () {}, {
    get(_target, key) { return key === Symbol.toPrimitive ? () => '' : javaStub; },
    apply() { return javaStub; }, construct() { return javaStub; }
  });
  const s = vm.createContext({ Packages: javaStub, context: javaStub, log: javaStub, C8O: { agentBridge: {} } });
  vm.runInContext(fs.readFileSync('js/agent_bridge_common.js', 'utf8'), s);
  return s;
}

test('loopback bypass survives replaced exclusions, disabled proxy and DIRECT', () => {
  const s = scope();
  for (const settings of [{}, { enabled: false }, { enabled: true, direct: true }, {
    enabled: true, host: 'proxy.example', port: 3128, noProxy: 'intranet.example'
  }]) {
    const env = s.proxyEnvironmentFromSettings(settings);
    for (const host of ['localhost', '127.0.0.1', '::1']) assert.ok(env.NO_PROXY.split(',').includes(host));
    assert.equal(env.no_proxy, env.NO_PROXY);
    if (!settings.host) assert.equal(env.HTTPS_PROXY, undefined);
    else assert.ok(env.NO_PROXY.includes('intranet.example'));
  }
});

// Studio 8.4.4 to 8.4.7: ProxyManager.getPacInfos, no ProcessUtils.configureProxyEnvironment
function olderEngine(pac, method = 'anonymous') {
  const s = scope(), asked = [];
  s.engineProcessProxyAvailable = () => false;
  s.Packages = {
    java: { net: { URI: function (url) { const u = new URL(url); this.getHost = () => u.hostname; this.getPort = () => Number(u.port); } },
      util: { Base64: { getEncoder: () => ({ encodeToString: b => Buffer.from(b).toString('base64') }) } },
      lang: { String: function (text) { this.getBytes = () => String(text); } } },
    org: { apache: { http: { HttpHost: function (host, port) { this.host = host; this.port = port; } } } }
  };
  s.StandardCharsets = {};
  s.Engine = { theApp: { proxyManager: {
    isEnabled: () => true, proxyMode: 'auto', proxyMethod: method,
    getProxyServer: () => 'unused.example', getProxyPort: () => 1,
    getProxyUser: () => 'user', getProxyPassword: () => 'p@ss', getBypassDomains: () => ['intranet.example'],
    getPacInfos(url, host) { asked.push([url, host]); return pac(url, host); }
  } } };
  return { s, asked };
}
const pacProxy = () => ({ getServer: () => 'proxy.example', getPort: () => 3128 });
function childEnvironment(s, target) {
  const values = {};
  s.applyEngineProxyEnvironment({ put(k, v) { values[k] = v; } }, target);
  return values;
}

test('an older engine gives a child process the PAC route of its target', () => {
  let { s, asked } = olderEngine(pacProxy);
  let env = childEnvironment(s, 'https://api.mistral.ai');
  assert.deepEqual(asked, [['https://api.mistral.ai', 'api.mistral.ai']]);
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'npm_config_https_proxy', 'PIP_PROXY']) assert.equal(env[key], 'http://proxy.example:3128');
  for (const host of ['intranet.example', 'localhost', '127.0.0.1', '::1']) assert.ok(env.NO_PROXY.split(',').includes(host));

  ({ s } = olderEngine(pacProxy, 'basic'));
  assert.equal(childEnvironment(s, 'https://pypi.org').HTTPS_PROXY, 'http://user:p%40ss@proxy.example:3128');

  // DIRECT, and a local command without a target
  ({ s } = olderEngine(() => null));
  assert.equal(childEnvironment(s, 'https://pypi.org').HTTPS_PROXY, undefined);
  ({ s, asked } = olderEngine(pacProxy));
  env = childEnvironment(s, '');
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.ok(env.NO_PROXY.includes('localhost'));
  assert.equal(asked.length, 0);
});

test('an older engine gives an HTTP request the PAC route of its URL', () => {
  const send = method => {
    const { s } = olderEngine(pacProxy, method), headers = {};
    let proxy = null;
    s.configureHttpRequestProxy({ setHeader(k, v) { headers[k] = v; } }, { setProxy(p) { proxy = p; } }, 'https://models.example/v1/models');
    return { proxy, headers };
  };
  const anonymous = send('anonymous');
  assert.deepEqual([anonymous.proxy.host, anonymous.proxy.port], ['proxy.example', 3128]);
  assert.deepEqual(anonymous.headers, {});
  assert.equal(send('basic').headers['Proxy-Authorization'], 'Basic ' + Buffer.from('user:p@ss').toString('base64'));
});

test('an older engine refuses a PAC-selected NTLM proxy, which it cannot give credentials to', () => {
  let { s } = olderEngine(pacProxy, 'ntlm');
  const refusal = /PAC proxy support with NTLM.*8\.4\.8 or later/;
  assert.throws(() => s.applyEngineProxyEnvironment({ put() { assert.fail('no environment'); } }, 'https://pypi.org'), refusal);
  assert.throws(() => s.configureHttpRequestProxy({ setHeader() {} }, { setProxy() { assert.fail('no proxy'); } }, 'https://models.example/v1/models'), refusal);
  // no proxy to authenticate to: DIRECT, or a local command
  assert.equal(childEnvironment(s, '').HTTPS_PROXY, undefined);
  ({ s } = olderEngine(() => null, 'ntlm'));
  assert.equal(childEnvironment(s, 'https://pypi.org').HTTPS_PROXY, undefined);
});

test('the PAC is asked for the address the agent really calls', () => {
  // an internal gateway reached directly, everything else through the proxy
  const { s, asked } = olderEngine((_url, host) => (host === 'gateway.example' ? null : pacProxy()));
  s.configuredGatewayUrl = () => '';
  const route = options => childEnvironment(s, s.agentProxyTargetUrl('vibe', {}, options)).HTTPS_PROXY;
  assert.equal(route({ vibeProfile: 'convertigo', llmGatewayUrl: 'https://gateway.example/v1/' }), undefined);
  assert.equal(route({ vibeProfile: 'convertigo' }), 'http://proxy.example:3128');
  assert.equal(route({ vibeProfile: 'mistral' }), 'http://proxy.example:3128');
  assert.equal(route(undefined), 'http://proxy.example:3128');
  s.configuredGatewayUrl = () => 'https://gateway.example/v1';
  assert.equal(route({ provider: 'convertigo' }), undefined, 'the gateway of the global symbol');
  assert.deepEqual(asked.map(a => a[1]), ['gateway.example', 'llm.convertigo.com', 'api.mistral.ai', 'api.mistral.ai', 'gateway.example']);
  assert.match(fs.readFileSync('js/agent_bridge_common.js', 'utf8'), /applyEngineProxyEnvironment\(pb\.environment\(\), agentProxyTargetUrl\(entry\.provider, env, entry\.startOptions\)\)/);
});

test('an older engine starts no child process when the PAC cannot be resolved', () => {
  const { s } = olderEngine(() => { throw new Error('For input string: "3128; DIRECT"'); });
  assert.throws(() => s.applyEngineProxyEnvironment({ put() { assert.fail('no environment on PAC failure'); } }, 'https://pypi.org'), /proxy settings \(auto\).*several choices.*8\.4\.8/);
  let started = false;
  s.File = { createTempFile: () => ({ delete() {} }) };
  s.ProcessBuilder = function () { return { environment: () => ({}), start() { started = true; } }; };
  s.toJavaList = a => a;
  const result = s.runCommandCaptured(['python', '-m', 'pip'], { proxyTargetUrl: 'https://pypi.org' });
  assert.equal(result.ok, false);
  assert.match(result.error, /proxy settings \(auto\)/);
  assert.equal(started, false);
});

test('the engine relay environment replaces inherited installer proxies and keeps loopback direct', () => {
  const s = scope();
  s.engineProcessProxyAvailable = () => true;
  const values = new Map([['HTTP_PROXY', 'http://old.invalid:8080'], ['PIP_PROXY', 'http://old.invalid:8080']]);
  const env = { put: (k, v) => values.set(k, v), get: k => values.get(k) || null };
  let calls = 0;
  s.ProcessUtils = { configureProxyEnvironment(e) {
    calls++;
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) e.put(key, 'http://127.0.0.1:19080');
    e.put('NO_PROXY', 'internal.example'); e.put('NODE_USE_ENV_PROXY', '1');
  } };
  s.Engine = {theApp: {proxyManager: {isEnabled: () => true}}};
  s.applyEngineProxyEnvironment(env, 'https://registry.npmjs.org');
  assert.equal(calls, 1);
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'npm_config_proxy', 'npm_config_https_proxy', 'NPM_CONFIG_PROXY', 'NPM_CONFIG_HTTPS_PROXY', 'PIP_PROXY']) assert.equal(values.get(key), 'http://127.0.0.1:19080');
  assert.equal(values.get('NODE_USE_ENV_PROXY'), '1');
  for (const host of ['internal.example', 'localhost', '127.0.0.1', '::1']) assert.ok(values.get('NO_PROXY').split(',').includes(host));
});

test('the optional engine proxy API is detected by its exact public method', () => {
  const s = scope();
  let methods = [{getName: () => 'configureProxyEnvironment', getParameterTypes: () => [{getName: () => 'java.util.Map'}]}];
  s.Packages = {java:{lang:{Class:{forName(name) {
    assert.equal(name, 'com.twinsoft.convertigo.engine.util.ProcessUtils');
    return {getMethods: () => methods};
  }}}}};
  assert.equal(s.engineProcessProxyAvailable(), true);
  methods = [{getName: () => 'configureProxyEnvironment', getParameterTypes: () => []}];
  assert.equal(s.engineProcessProxyAvailable(), false);
  methods = [];
  assert.equal(s.engineProcessProxyAvailable(), false);
});

test('modern HTTP requests let the engine select and authenticate the proxy in every mode', () => {
  const s = scope(); s.engineProcessProxyAvailable = () => true;
  s.engineProxySettings = () => assert.fail('HTTP must not resolve a subprocess proxy');
  for (const mode of ['auto', 'manual', 'off']) for (const method of ['anonymous', 'basic', 'ntlm']) {
    s.Engine = {theApp: {proxyManager: {proxyMode: mode, proxyMethod: method}}};
    const result = s.configureHttpRequestProxy({setHeader() { assert.fail('no library proxy headers'); }}, {setProxy() {assert.fail('no explicit proxy');}}, 'https://models.example/v1/models');
    assert.equal(result.mode, 'engine');
  }
});

test('a relay setup failure never falls back to the old proxy or starts a child', () => {
  const s = scope(); s.engineProcessProxyAvailable = () => true;
  s.ProcessUtils = { configureProxyEnvironment() {throw new Error('relay unavailable');} };
  s.engineProxySettings = () => assert.fail('no legacy fallback after a relay error');
  let started = false;
  s.ProcessBuilder = function () { return { environment: () => ({}), start() { started = true; } }; };
  s.toJavaList = a => a;
  const result = s.runCommand(['python', '-m', 'pip'], {});
  assert.equal(result.ok, false); assert.match(result.error, /relay unavailable/); assert.equal(started, false);
});

test('every caller merges its runtime environment before applying the engine proxy', () => {
  const common = fs.readFileSync('js/agent_bridge_common.js', 'utf8');
  for (const name of ['runCommand', 'runCommandCaptured', 'runProcessBuilder']) {
    const start = common.indexOf('  function ' + name + '(');
    const body = common.slice(start, common.indexOf('\n  function ', start + 4));
    assert.ok(body.indexOf('envObjectToMap(pb.environment(), options.env)') < body.indexOf('applyEngineProxyEnvironment(pb.environment()'), name);
  }
  for (const file of ['agent_bridge_vibe.js', 'agent_bridge_claude.js', 'agent_bridge_codex.js']) {
    const source = fs.readFileSync('js/' + file, 'utf8');
    const at = source.indexOf('    var pb = new ProcessBuilder');
    const body = source.slice(at, source.indexOf('pb.start()', at));
    assert.ok(body.indexOf('envObjectToMap(pb.environment()') < body.indexOf('applyEngineProxyEnvironment(pb.environment()'), file);
  }
});

test('gateway metadata uses the engine proxy client and closes responses on success or refusal', () => {
  const s = scope();
  let status = 200, executed = 0, closed = 0, streamClosed = 0, configured = 0;
  const config = new Proxy({}, { get: (_t, k) => k === 'build' ? () => config : () => config });
  s.Packages = { org: { apache: { http: { client: {
    methods: { HttpGet: function (url) { this.url = url; this.headers = {}; this.setHeader = (k, v) => { this.headers[k] = v; }; this.setConfig = () => {}; } },
    config: { RequestConfig: { custom: () => config } }
  } } } } };
  s.java = { lang: { String: function (text) { return new String(text); } } };
  s.configureHttpRequestProxy = (get, _config, url) => {
    configured++;
    assert.equal(url, 'https://llm.convertigo.com/v1/models');
    assert.equal(get.headers.Authorization, 'Bearer synthetic-invalid-key');
  };
  s.Engine = { theApp: { httpClient4: { execute(get) {
    executed++;
    assert.equal(get.url, 'https://llm.convertigo.com/v1/models');
    return { getStatusLine: () => ({ getStatusCode: () => status }), close: () => { closed++; },
      getEntity: () => ({ getContent: () => ({ readAllBytes: () => '{"data":[{"id":"test/model"}]}', close: () => { streamClosed++; } }) }) };
  } } } };
  assert.deepEqual(Array.from(s.fetchConvertigoGatewayModelIds({}, 'synthetic-invalid-key')), ['test/model']);
  assert.equal(streamClosed, 1);
  // the body is not a LiteLLM error: only the 401 reads as a refused key, a 403 or a 407 as the network
  for (status of [401, 403, 407, 500]) {
    assert.equal(s.fetchConvertigoGatewayModelIds({}, 'synthetic-invalid-key').length, 0);
    assert.equal(s.convertigoGatewayKeyRejected, status === 401);
    assert.equal(s.convertigoGatewayBlocked === null ? 0 : s.convertigoGatewayBlocked.status, status === 403 || status === 407 ? status : 0);
  }
  assert.equal(executed, 5); assert.equal(configured, 5); assert.equal(closed, 5);
  s.Engine.theApp.httpClient4.execute = () => { throw new Error('proxy unreachable'); };
  assert.equal(s.fetchConvertigoGatewayModelIds({}, 'synthetic-invalid-key').length, 0);
});

test('both managed Vibe profiles retain system trust through rewrites and migrations', () => {
  const s = scope();
  let content;
  s.ensureDirectory = () => {};
  s.writeTextFile = (_file, text) => { content = String(text); };
  for (const options of [{}, { vibeProfile: 'convertigo', gatewayModelIds: ['mistral/zai-glm-5-3'] }]) {
    for (let i = 0; i < 2; i++) {
      s.writeLocalVibeConfig('/managed/test-home', 'http://localhost:18080/convertigo/api/mcp', 'glm-5-3', options);
      assert.match(content.split('[[providers]]')[0], /^enable_system_trust_store = true$/m);
      assert.equal((content.match(/^enable_system_trust_store = /gm) || []).length, 1);
      assert.match(s.migrateManagedVibeModelPresets(content).text, /^enable_system_trust_store = true$/m);
    }
  }
});

test('managed installation requests the newest Vibe of the managed 3.2 line', () => {
  const source = fs.readFileSync('js/agent_bridge_vibe.js', 'utf8');
  assert.match(source, /"pip", "install", "--upgrade", managedVibePackageRequirement\(\)/);
  assert.equal(scope().managedVibePackageRequirement(), "mistral-vibe>=3.2.2,<3.3");
  assert.doesNotMatch(source, /"pip", "install", "--upgrade", "mistral-vibe"/);
});
