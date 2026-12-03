// A full settings read of a No Code user took 10 s on test-nocode (28/10) since Codex was installed there: each panel
// opening ran `npm --version` six times and the Playwright MCP three times, Codex being detected before and after its
// home was prepared, then again for Claude. A settings read now probes each command once, and its timings line says
// what each provider took.
// node --test tests/settings_probe_once.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const javaProxy = new Proxy(function(){},{get(_t,p){if(p===Symbol.toPrimitive)return ()=>'';return javaProxy;},apply(){return javaProxy;},construct(){return javaProxy;}});
global.Packages=javaProxy;global.context=javaProxy;global.C8O={agentBridge:{}};
for(const name of ['common','codex','claude','vibe'])vm.runInThisContext(fs.readFileSync(path.join(root,'js/agent_bridge_'+name+'.js'),'utf8'));

function withGlobals(fakes, run) {
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return run(); } finally { for (const [name, value] of Object.entries(saved)) global[name] = value; }
}

test('inside a settings read, a command is probed once; outside, every time', () => {
  const probes = [];
  withGlobals({ runCommand: args => { probes.push(args.join(' ')); return { ok: true, stdout: '10.9.2', stderr: '' }; } }, () => {
    activeProbeMemo = {};
    try {
      const first = firstWorkingCommand(['/node/bin/npm', 'npm'], ['--version']);
      const second = firstWorkingCommand(['/node/bin/npm', 'npm'], ['--version']);
      assert.equal(first.found, true);
      assert.equal(second, first, 'the same answer');
      firstWorkingCommand(['/node/bin/npx', 'npx'], ['--version']);
      firstWorkingCommand(['/node/bin/npm', 'npm'], ['--version'], '/extra/bin');
    } finally {
      activeProbeMemo = null;
    }
    assert.deepEqual(probes, ['/node/bin/npm --version', '/node/bin/npx --version', '/node/bin/npm --version']);
    firstWorkingCommand(['/node/bin/npm', 'npm'], ['--version']);
    firstWorkingCommand(['/node/bin/npm', 'npm'], ['--version']);
    assert.equal(probes.length, 5, 'an install or a start probes again');
  });
});

test('inside a settings read, the Playwright MCP is probed once per install directory', () => {
  const probes = [];
  withGlobals({ probeCodexPlaywrightRuntime: (options, installDir) => { probes.push(installDir); return { found: true, installDir }; } }, () => {
    activeProbeMemo = {};
    try {
      const codex = detectCodexPlaywrightRuntime({}, '/ws/agents/codex');
      assert.equal(detectCodexPlaywrightRuntime({}, '/ws/agents/codex'), codex);
      detectCodexPlaywrightRuntime({}, '/ws/agents/claude');
    } finally {
      activeProbeMemo = null;
    }
    detectCodexPlaywrightRuntime({}, '/ws/agents/codex');
    assert.deepEqual(probes, ['/ws/agents/codex', '/ws/agents/claude', '/ws/agents/codex']);
  });
});

test('a settings read probes in its own memo, gone once it answers, and times each provider', () => {
  let clock = 1000;
  const memos = [];
  const lines = [];
  const provider = (id, ms) => () => { memos.push(activeProbeMemo); clock += ms; return { id, ready: id === 'convertigo', status: id === 'convertigo' ? 'ready' : 'missing', models: [] }; };
  withGlobals({
    now: () => clock,
    optionsWithRequestFallbacks: options => options,
    hydrateProviderSettingsFromCache: (_root, provider) => provider, requireCachedProviderConfiguration: provider => provider,
    requireProviderAuthentication: provider => provider, readPersistentAgentPreferences: () => null, validatedAgentPreferences: () => null,
    cleanupAgentStorage: () => ({ status: 'skipped', removed: [], errors: [] }), windowsRuntimeDiagnostics: () => null,
    publicAgentCapabilityProfile: () => ({}), publicAgentCapabilityProfiles: () => [],
    vibeSettings: options => provider(options.vibeProfile === 'mistral' ? 'vibe' : 'convertigo', options.vibeProfile === 'mistral' ? 30 : 400)(),
    codexSettings: provider('codex', 6000),
    claudeSettings: provider('claude', 2500),
    writeStartupTimings: (timer, workspaceRoot, outcome) => lines.push({ fields: timer.fields, steps: timer.marks, outcome })
  }, () => {
    activeProbeMemo = null;
    C8O.agentBridge.settings({ workspaceRoot: '', userId: 'forms-user', runtimePresenceOnly: 'true' });
  });
  assert.equal(memos.length, 4);
  assert.ok(memos.every(memo => memo !== null && memo === memos[0]), 'one memo for the whole read');
  assert.equal(activeProbeMemo, null);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].fields.providerMs, { convertigo: 400, codex: 6000, vibe: 30, claude: 2500 });
  assert.deepEqual(lines[0].steps.map(step => step.step), ['settings/providers', 'settings/discover']);
  assert.equal(lines[0].steps[0].ms, 8930, 'settings/providers keeps its meaning');
});

test('an empty or blank JSON file reads as nothing, without trimming the whole text', () => {
  withGlobals({ readTextFile: file => file.text }, () => {
    assert.equal(readJsonFile({ text: '' }), null);
    assert.equal(readJsonFile({ text: ' \n\t ' }), null);
    assert.deepEqual(readJsonFile({ text: '\n  {"checks": {}}\n' }), { checks: {} });
    assert.equal(readJsonFile({ text: '{broken' }), null);
  });
});

test('expired Codex settings leave the other providers ready without a Codex authentication wait', () => {
  const expiry = { checked: true, valid: false, unauthorized: false, error: 'HTTP 401: Provided authentication token is expired' };
  const setup = { codex: { found: true, path: '/test/bin/codex' }, codexHome: '/test/codex', mcp: {} };
  const local = () => ({ configured: true, status: 'configured', method: 'scoped_home', home: setup.codexHome, updatedAt: 123 });
  let inspect = () => authenticationInfo(false, '', 'codex_login', 'expired');
  let cached = null;
  let clock = 1000;
  const commands = [];
  const provider = (id, ms) => {
    clock += ms;
    return { id, ready: true, status: 'ready', defaultModel: `${id}-model`, models: [{ id: `${id}-model` }],
      runtime: { installed: true }, authentication: authenticationInfo(true, 'scoped_home', '') };
  };
  withGlobals({
    now: () => clock,
    optionsWithRequestFallbacks: options => options,
    publicAgentCapabilityProfile: () => ({ supportedProviders: ['convertigo', 'vibe', 'claude', 'codex'] }),
    publicAgentCapabilityProfiles: () => [],
    detectCodexRuntime: () => setup, detectCodexRuntimePresence: () => setup,
    codexLatestVersion: () => ({}), runtimeUpdateStatus: () => ({ installed: true }),
    resolveWorkspaceRoot: () => '/test', resolveMcpEndpoint: () => '',
    bootstrapCodexHome: () => ({ ok: true, authenticationImported: false }),
    installAgentSkills: () => { commands.push('sync Codex skills'); return { ok: true }; },
    inspectCodexAuthentication: () => inspect(), codexRuntimeEnv: () => ({}), hashShort: value => value,
    runCommandCaptured: (args, options) => {
      commands.push(args.slice(1).join(' '));
      clock += options.timeoutMs;
      return { ok: false, error: 'timeout', stdout: '', stderr: '' };
    },
    readCachedRuntimeUpdate: key => {
      assert.equal(key, 'codex-auth:/test/codex:123');
      return cached;
    },
    cachedRuntimeUpdate: (_key, _options, _root, loader) => loader(),
    codexAppServerAuthenticationProbe: () => { commands.push('app-server'); clock += 50; return expiry; },
    hydrateProviderSettingsFromCache: (_root, result) => result, providerSettingsCacheFresh: () => true,
    writePersistentProviderSettingsCache: () => {},
    readPersistentAgentPreferences: () => null, validatedAgentPreferences: () => null,
    cleanupAgentStorage: () => ({ status: 'skipped', removed: [], errors: [] }), windowsRuntimeDiagnostics: () => null,
    vibeSettings: options => options.vibeProfile === 'mistral' ? provider('vibe', 30) : provider('convertigo', 400),
    claudeSettings: () => provider('claude', 2500),
    writeStartupTimings: () => {}
  }, () => {
    const checkOverview = options => {
      const started = clock;
      const result = C8O.agentBridge.settings({ workspaceRoot: '/test', ...options });
      assert.equal(clock - started, 2930, 'only the other providers contribute to the simulated latency');
      const codex = result.providers.find(item => item.id === 'codex');
      assert.equal(codex.status, 'authentication_required');
      assert.equal(codex.ready, false);
      assert.equal(codex.authentication.status, 'expired');
      assert.equal(codex.authentication.action, 'codex_login');
      assert.deepEqual(result.providers.filter(item => item.ready).map(item => item.id), ['convertigo', 'vibe', 'claude']);
      assert.equal(result.defaults.provider, 'convertigo');
    };
    checkOverview({});
    checkOverview({ runtimePresenceOnly: true });
    inspect = local;
    cached = expiry;
    checkOverview({});
    assert.deepEqual(commands, []);

    cached = null;
    const presence = C8O.agentBridge.settings({ provider: 'codex', runtimePresenceOnly: true });
    assert.equal(presence.providers[0].authentication.status, 'configured');
    assert.deepEqual(commands, []);
    const targeted = C8O.agentBridge.settings({ provider: 'codex' });
    assert.deepEqual(targeted.providers.map(item => item.id), ['codex']);
    assert.equal(targeted.providers[0].status, 'authentication_required');
    assert.equal(targeted.providers[0].authentication.check.unauthorized, true);
    assert.equal(targeted.providers[0].authentication.check.error, undefined);
    assert.deepEqual(commands, ['app-server'], 'a live 401 needs no doctor or model discovery');
  });
});

test('a rejected refresh of an expired Codex login is reused as connection required', {
  skip: process.env.CODEX_TEST_BINARY ? false : 'CODEX_TEST_BINARY not set'
}, async () => {
  const { rejectedRefresh } = require('./helpers/codex_refresh_fixture');
  const scratch = path.join(root, '_private', 'codex-refresh-contract');
  fs.mkdirSync(scratch, { recursive: true });
  const home = fs.mkdtempSync(path.join(scratch, 'home-'));
  try {
    const message = await rejectedRefresh(process.env.CODEX_TEST_BINARY, home);
    // The local inspection reads only the fixture home. The personal-home fallback is outside this test.
    const configured = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
    const decode = value => JSON.parse(Buffer.from(value.split('.')[1], 'base64url').toString('utf8'));
    let liveReads = 0;
    let cached = null;
    let catalogueCache = '';
    const cacheFile = { getParentFile: () => '/test/agents' };
    const setup = { codex: { found: true, path: '/test/bin/codex' }, codexHome: home, mcp: {} };
    const inspect = () => {
      const candidate = { lastModified: () => 1 };
      const info = withGlobals({ fileHasContent: object => object === candidate,
        readJsonFile: object => { assert.equal(object, candidate); return configured; } }, () => codexAuthFileState(candidate));
      assert.equal(info.expired, true);
      assert.equal(info.hasRefreshToken, true);
      return { ...authenticationInfo(false, '', 'codex_login', 'expired'), ...info, home };
    };
    withGlobals({
      now: () => Date.now(), decodeJwtPayload: decode, hashShort: value => value,
      resolveWorkspaceRoot: () => '/test', readCachedRuntimeUpdate: () => cached,
      cachedRuntimeUpdate: (_key, _options, _root, load) => (cached = { ...load(), durationMs: 1 }),
      optionsWithRequestFallbacks: options => options,
      publicAgentCapabilityProfile: () => ({ supportedProviders: ['codex', 'claude'] }), publicAgentCapabilityProfiles: () => [],
      detectCodexRuntime: () => setup, detectCodexRuntimePresence: () => setup,
      codexLatestVersion: () => ({}), runtimeUpdateStatus: () => ({ installed: true }),
      resolveMcpEndpoint: () => '', bootstrapCodexHome: () => ({ ok: true, authenticationImported: false }),
      inspectCodexAuthentication: inspect,
      runCommandCaptured: () => assert.fail('a rejected refresh needs no doctor or model discovery'),
      runtimeUpdateCacheFile: () => cacheFile, readTextFile: () => catalogueCache,
      acquireFileLock: () => ({ release() {} }), writeTextFile: (_file, value) => { catalogueCache = value; },
      claudeSettings: options => ({
        id: 'claude', status: 'ready', ready: true, runtime: { installed: true },
        authentication: authenticationInfo(true, 'scoped_home', ''),
        models: options.runtimePresenceOnly ? [] : [{ id: 'claude-model' }], defaultModel: 'claude-model'
      }),
      readPersistentAgentPreferences: () => null,
      cleanupAgentStorage: () => ({ status: 'skipped', removed: [], errors: [] }), windowsRuntimeDiagnostics: () => null,
      writeStartupTimings: () => {},
      codexAppServerAuthenticationProbe: () => {
        liveReads++;
        return { checked: true, valid: false, unauthorized: false, error: message };
      }
    }, () => {
      const read = options => C8O.agentBridge.settings({ workspaceRoot: '/test', ...options }).providers[0];
      const descriptor = read({ provider: 'codex' });
      assert.equal(descriptor.status, 'authentication_required');
      const rejected = descriptor.authentication;
      assert.equal(rejected.action, 'codex_login');
      assert.equal(rejected.check.unauthorized, true);
      assert.equal(rejected.check.error, undefined);
      assert.equal(read({ provider: 'claude' }).ready, true);
      assert.deepEqual(read({ provider: 'claude', runtimePresenceOnly: true }).models.map(model => model.id), ['claude-model']);
      assert.deepEqual(Object.keys(JSON.parse(catalogueCache).providers), ['claude']);
      assert.equal(read({ provider: 'codex', refreshUpdateCheck: true }).status, 'authentication_required');
      assert.equal(read({ provider: 'codex', runtimePresenceOnly: true }).authentication.status, 'expired');
      assert.equal(liveReads, 1, 'a conclusive 401 is reused for this file revision');
    });
  } finally {
    fs.rmSync(home, { recursive: true });
  }
});

test('a timed-out provider does not prevent independent catalogues from being written and read back', () => {
  let clock = 1000;
  let serialized = '';
  const file = { getParentFile: () => '/test/agents' };
  const read = [];
  const provider = (id, models) => ({ id, ready: true, status: 'ready', models, defaultModel: models[0]?.id || '',
    runtime: { installed: true }, authentication: authenticationInfo(true, 'scoped_home', '') });
  withGlobals({
    now: () => clock, optionsWithRequestFallbacks: options => options,
    runtimeUpdateCacheFile: () => file, readTextFile: target => { assert.equal(target, file); return serialized; },
    acquireFileLock: () => ({ release() {} }), writeTextFile: (_file, value) => { serialized = value; },
    publicAgentCapabilityProfile: () => ({}), publicAgentCapabilityProfiles: () => [],
    providerSettingsCacheFresh: () => true,
    codexSettings: () => {
      const limit = settingsProbeTimeout(20000);
      assert.equal(limit, 1000);
      clock += limit;
      return provider('codex', [{ id: 'late' }]);
    },
    claudeSettings: options => {
      read.push('claude');
      assert.equal(settingsProbeTimeout(20000), 1000, 'Claude has its own budget');
      return provider('claude', options.runtimePresenceOnly ? [] : [{ id: 'claude-model' }]);
    },
    vibeSettings: options => provider(options.vibeProfile === 'mistral' ? 'vibe' : 'convertigo', [{ id: 'vibe-model' }]),
    readPersistentAgentPreferences: () => ({ confirmed: true, provider: 'claude' }),
    cleanupAgentStorage: () => ({ status: 'skipped', removed: [], errors: [] }), windowsRuntimeDiagnostics: () => null,
    writeStartupTimings: () => {}
  }, () => {
    const result = C8O.agentBridge.settings({ workspaceRoot: '/test', settingsTimeoutMs: 1000 });
    assert.deepEqual(result.providers.map(p => p.status), ['ready', 'settings_error', 'ready', 'ready']);
    assert.equal(result.providers[1].source.error, 'Provider settings check timed out');
    assert.equal(result.defaults.provider, 'claude');
    assert.deepEqual(Object.keys(JSON.parse(serialized).providers).sort(), ['claude', 'convertigo', 'vibe']);
    const warmed = C8O.agentBridge.settings({ workspaceRoot: '/test', provider: 'claude', runtimePresenceOnly: true, settingsTimeoutMs: 1000 });
    assert.deepEqual(warmed.providers[0].models.map(model => model.id), ['claude-model']);
    assert.equal(warmed.providers[0].ready, true);
    assert.deepEqual(read, ['claude', 'claude']);
    assert.equal(settingsProbeTimeout(20000), 20000, 'outside settings the normal limits apply');
  });
});
