// Vibe processes used to live until the engine stopped: only Codex and Claude starts swept, and the No Code server kept
// every conversation's vibe-acp (165 MB each, 8 of them on test-nocode). The sweep now runs at each Vibe start, on
// event reads and every minute; a No Code process stops after 1 h idle, a prewarmed one after 30 min without its first
// message (they were 20 min and 3 min: a new vibe-acp costs 15-20 s on the servers), a No Code user keeps at most 3 Vibe
// processes and the engine 16, never losing one in a turn. Global symbols change each of them at the next sweep.
// node --test tests/vibe_process_guards.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const javaProxy = new Proxy(function(){},{get(_t,p){if(p===Symbol.toPrimitive)return ()=>'';return javaProxy;},apply(){return javaProxy;},construct(){return javaProxy;}});
global.Packages=javaProxy;global.context=javaProxy;global.C8O={agentBridge:{}};
for(const name of ['common','codex','claude','vibe'])vm.runInThisContext(fs.readFileSync(path.join(root,'js/agent_bridge_'+name+'.js'),'utf8'));
const vibeSource = fs.readFileSync(path.join(root, 'js/agent_bridge_vibe.js'), 'utf8');
const commonSource = fs.readFileSync(path.join(root, 'js/agent_bridge_common.js'), 'utf8');
const startSequence = fs.readFileSync(path.join(root, '_c8oProject/sequences/agent_vibe_start.yaml'), 'utf8');

const MIN = 60000;
const NOW = 100 * MIN;

function registryOf(entries) {
  const map = new Map(entries.map(entry => [entry.handle, entry]));
  return {
    map,
    keySet: () => ({ iterator: () => { const keys = [...map.keys()]; let i = 0; return { hasNext: () => i < keys.length, next: () => keys[i++] }; } }),
    get: handle => map.has(handle) ? map.get(handle) : null,
    remove: handle => { map.delete(handle); }
  };
}

function vibeEntry(handle, fields) {
  return vibe(handle, fields);
}

function vibe(handle, fields) {
  return Object.assign({ handle, provider: 'vibe', status: 'running', noCode: true, ownerKey: 'u1', prewarm: false,
    turnActive: false, createdAt: NOW - 30 * MIN, lastAccess: NOW - MIN, ttlMillis: 20 * MIN, workspaceRoot: '/workspace',
    process: { isAlive: () => true } }, fields);
}

function withFakes(run) {
  const stops = [];
  const lines = [];
  const fakes = {
    now: () => NOW,
    stopEntry: entry => { stops.push(entry.handle); entry.status = 'closed'; },
    statusOf: entry => ({ handle: entry.handle }),
    forgetSessionHandle() {},
    writeStartupTimings: (timer, workspaceRoot, outcome) => { lines.push(Object.assign({ kind: timer.kind, workspaceRoot, outcome }, timer.fields)); }
  };
  const saved = {};
  for (const [name, value] of Object.entries(fakes)) { saved[name] = global[name]; global[name] = value; }
  try { return Object.assign(run(), { stops, lines }); } finally { for (const [name, value] of Object.entries(saved)) global[name] = value; }
}

// the global symbols of the engine, as symbolsGetValue answers them, for the length of `run`
function withSymbols(symbols, run) {
  const saved = global.Packages;
  const engine = { twinsoft: { convertigo: { engine: { Engine: { theApp: { databaseObjectsManager: {
    symbolsGetValue: name => Object.prototype.hasOwnProperty.call(symbols, name) ? symbols[name] : null
  } } } } } } };
  global.Packages = new Proxy(saved, { get: (target, name) => name === 'com' ? engine : target[name] });
  try { return run(); } finally { global.Packages = saved; }
}

test('the sweep stops the dead, the idle beyond their TTL and the prewarms idle 30 min, and traces each stop', () => {
  const registry = registryOf([
    vibe('dead', { process: { isAlive: () => false } }),
    vibe('idle-21min', { lastAccess: NOW - 21 * MIN }),
    vibe('idle-19min', { lastAccess: NOW - 19 * MIN }),
    vibe('nocode-61min', { noCodeIdleTtl: true, lastAccess: NOW - 61 * MIN, ownerKey: 'u5' }),
    vibe('nocode-59min', { noCodeIdleTtl: true, lastAccess: NOW - 59 * MIN, ownerKey: 'u6' }),
    vibe('turn-30min', { lastAccess: NOW - 30 * MIN, turnActive: true }),
    vibe('prewarm-31min', { prewarm: true, lastAccess: NOW - 31 * MIN, ownerKey: 'u2' }),
    vibe('prewarm-29min', { prewarm: true, lastAccess: NOW - 29 * MIN, ownerKey: 'u3', ttlMillis: 60 * MIN }),
    vibe('starting', { status: 'starting', process: null, createdAt: NOW - 5000, lastAccess: NOW - 5000, ownerKey: 'u4' })
  ]);
  const { result, stops, lines } = withFakes(() => ({ result: sweepRegistry(registry, {}) }));
  assert.deepEqual(stops.sort(), ['dead', 'idle-21min', 'nocode-61min', 'prewarm-31min']);
  assert.deepEqual(result.stopped.map(s => s.handle + ':' + s.reason).sort(),
    ['dead:dead', 'idle-21min:idle', 'nocode-61min:idle', 'prewarm-31min:prewarm_expired']);
  assert.deepEqual([...registry.map.keys()].sort(), ['idle-19min', 'nocode-59min', 'prewarm-29min', 'starting', 'turn-30min'],
    'a turn keeps at least 1 h, a start its grace, a started TTL stays, a No Code process follows the No Code idle time');
  assert.deepEqual(result.limits, { noCodeIdleTtlMs: 60 * MIN, prewarmTtlMs: 30 * MIN, maxVibePerUser: 3, maxVibeProcesses: 16 });
  assert.equal(lines.length, 4);
  assert.equal(lines.find(line => line.handle === 'prewarm-31min').prewarm, true, 'a stop line tells a prewarm');
  const idle = lines.find(line => line.handle === 'idle-21min');
  assert.equal(idle.kind, 'stop');
  assert.equal(idle.reason, 'idle');
  assert.equal(idle.outcome, 'idle');
  assert.equal(idle.workspaceRoot, '/workspace');
  assert.equal(idle.idleMs, 21 * MIN);
  assert.equal(idle.aliveMs, 30 * MIN);
});

test('global symbols set the lifetimes and counts at the next sweep, and a wrong value keeps the default', () => {
  const entries = () => registryOf([
    vibe('nocode-11min', { noCodeIdleTtl: true, lastAccess: NOW - 11 * MIN }),
    vibe('prewarm-3min', { prewarm: true, noCodeIdleTtl: true, lastAccess: NOW - 3 * MIN, ownerKey: 'u2' }),
    vibe('u3-a', { noCodeIdleTtl: true, lastAccess: NOW - 5 * MIN, ownerKey: 'u3' }),
    vibe('u3-b', { noCodeIdleTtl: true, lastAccess: NOW - 4 * MIN, ownerKey: 'u3' }),
    vibe('u3-c', { noCodeIdleTtl: true, lastAccess: NOW - 1 * MIN, ownerKey: 'u3' })
  ]);
  const symbols = {
    'agentbridge.nocode.idle_ttl_seconds': '600',
    'agentbridge.vibe.prewarm_ttl_seconds': ' 120 ',
    'agentbridge.nocode.max_vibe_per_user': '2',
    'agentbridge.vibe.max_processes': '0'
  };
  const set = withSymbols(symbols, () => withFakes(() => ({ result: sweepRegistry(entries(), {}) })));
  assert.deepEqual(set.result.limits, { noCodeIdleTtlMs: 10 * MIN, prewarmTtlMs: 2 * MIN, maxVibePerUser: 2, maxVibeProcesses: 0 });
  assert.deepEqual(set.result.stopped.map(s => s.handle + ':' + s.reason).sort(),
    ['nocode-11min:idle', 'prewarm-3min:prewarm_expired', 'u3-a:user_limit']);
  const wrong = withSymbols({ 'agentbridge.nocode.idle_ttl_seconds': '10 min', 'agentbridge.vibe.prewarm_ttl_seconds': '-5',
    'agentbridge.nocode.max_vibe_per_user': '', 'agentbridge.vibe.max_processes': '1x' },
  () => withFakes(() => ({ result: sweepRegistry(entries(), {}) })));
  assert.deepEqual(wrong.result.limits, { noCodeIdleTtlMs: 60 * MIN, prewarmTtlMs: 30 * MIN, maxVibePerUser: 3, maxVibeProcesses: 16 });
  assert.deepEqual(wrong.result.stopped, []);
  const bounds = withSymbols({ 'agentbridge.nocode.idle_ttl_seconds': '5', 'agentbridge.vibe.prewarm_ttl_seconds': '999999',
    'agentbridge.nocode.max_vibe_per_user': '0' }, () => processLimits());
  assert.deepEqual(bounds, { noCodeIdleTtlMs: 60000, prewarmTtlMs: 86400000, maxVibePerUser: 1, maxVibeProcesses: 16 }, 'within bounds');
});

test('the engine keeps at most max_processes Vibe processes: the least recently used idle ones of any user stop', () => {
  const vibe = (handle, fields) => Object.assign(vibeEntry(handle, { ttlMillis: 120 * MIN }), fields);
  const registry = registryOf([
    vibe('u1-turn', { lastAccess: NOW - 50 * MIN, turnActive: true }),
    vibe('u2-old', { lastAccess: NOW - 40 * MIN, ownerKey: 'u2' }),
    vibe('u3-prewarm', { prewarm: true, lastAccess: NOW - 20 * MIN, ownerKey: 'u3' }),
    vibe('studio', { noCode: false, ownerKey: 'studio', lastAccess: NOW - 10 * MIN, ttlMillis: 60 * MIN }),
    vibe('u4-starting', { status: 'starting', process: null, createdAt: NOW - 5000, lastAccess: NOW - 60 * MIN, ownerKey: 'u4' }),
    vibe('read', { lastAccess: NOW - 45 * MIN, ownerKey: 'u5' }),
    vibe('u6-recent', { lastAccess: NOW - MIN, ownerKey: 'u6' }),
    vibe('probe', { ownerKey: '', settingsProbe: true, lastAccess: NOW - 59 * MIN }),
    Object.assign(vibe('codex', { lastAccess: NOW - 59 * MIN }), { provider: 'codex', noCode: false, ownerKey: '' })
  ]);
  const { result } = withSymbols({ 'agentbridge.vibe.max_processes': '4' },
    () => withFakes(() => ({ result: sweepRegistry(registry, { keep: 'read' }) })));
  assert.deepEqual(result.stopped.map(s => s.handle + ':' + s.reason), ['u2-old:global_limit', 'u3-prewarm:global_limit', 'studio:global_limit'],
    '7 Vibe processes for 4: never the turn, the start or the conversation being read; probes and other runtimes do not count');
  assert.deepEqual([...registry.map.keys()].sort(), ['codex', 'probe', 'read', 'u1-turn', 'u4-starting', 'u6-recent']);
  const busy = registryOf([vibe('t1', { turnActive: true }), vibe('t2', { turnActive: true, ownerKey: 'u2' }), vibe('t3', { turnActive: true, ownerKey: 'u3' })]);
  const over = withSymbols({ 'agentbridge.vibe.max_processes': '2' }, () => withFakes(() => ({ result: sweepRegistry(busy, {}) })));
  assert.deepEqual(over.result.stopped, [], 'a turn never loses its process to the limit');
});

test('a new Vibe process stops the least recently used idle process of the engine above max_processes, never itself', () => {
  const registry = registryOf([
    vibe('a', { lastAccess: NOW - 30 * MIN, ownerKey: 'u1' }),
    vibe('b', { lastAccess: NOW - 20 * MIN, ownerKey: 'u2' }),
    vibe('c', { lastAccess: NOW - 10 * MIN, ownerKey: 'u3' })
  ]);
  const fresh = vibe('new', { status: 'starting', process: null, createdAt: NOW, lastAccess: NOW, ownerKey: 'u4' });
  registry.map.set('new', fresh);
  const { stopped } = withSymbols({ 'agentbridge.vibe.max_processes': '3' }, () => withFakes(() => ({ stopped: enforceProcessLimits(registry, fresh) })));
  assert.deepEqual(stopped.map(s => s.handle + ':' + s.reason), ['a:global_limit']);
  assert.deepEqual([...registry.map.keys()].sort(), ['b', 'c', 'new']);
  const probe = vibe('probe-new', { status: 'starting', process: null, settingsProbe: true, ownerKey: '' });
  registry.map.set('probe-new', probe);
  const none = withSymbols({ 'agentbridge.vibe.max_processes': '1' }, () => withFakes(() => ({ stopped: enforceProcessLimits(registry, probe) })));
  assert.deepEqual(none.stopped, [], 'a settings probe stops nobody');
});

test('a No Code user keeps 3 Vibe processes: the least recently used idle ones stop, never one in a turn', () => {
  const registry = registryOf([
    vibe('a', { lastAccess: NOW - 10 * MIN, turnActive: true }),
    vibe('b', { lastAccess: NOW - 8 * MIN }),
    vibe('c', { lastAccess: NOW - 6 * MIN }),
    vibe('d', { lastAccess: NOW - 4 * MIN }),
    vibe('e', { lastAccess: NOW - 2 * MIN }),
    vibe('studio-1', { noCode: false, ownerKey: 'studio', ttlMillis: 60 * MIN }),
    vibe('studio-2', { noCode: false, ownerKey: 'studio', ttlMillis: 60 * MIN }),
    vibe('studio-3', { noCode: false, ownerKey: 'studio', ttlMillis: 60 * MIN }),
    vibe('studio-4', { noCode: false, ownerKey: 'studio', ttlMillis: 60 * MIN }),
    vibe('probe', { ownerKey: '' })
  ]);
  const { result } = withFakes(() => ({ result: sweepRegistry(registry, {}) }));
  assert.deepEqual(result.stopped.map(s => s.handle + ':' + s.reason), ['b:user_limit', 'c:user_limit']);
  assert.deepEqual([...registry.map.keys()].filter(h => !h.startsWith('studio')).sort(), ['a', 'd', 'e', 'probe'],
    'the Studio and settings probes have no limit');
  assert.deepEqual(result.kept.map(k => k.handle).filter(h => /^[a-e]$/.test(h)).sort(), ['a', 'd', 'e']);
});

test('a new process of a user stops the least recently used idle one above 3, and a new prewarm the previous one', () => {
  const registry = registryOf([
    vibe('old', { lastAccess: NOW - 9 * MIN }),
    vibe('mid', { lastAccess: NOW - 5 * MIN }),
    vibe('recent', { lastAccess: NOW - MIN }),
    vibe('other-user', { ownerKey: 'u9', lastAccess: NOW - 30 * MIN, ttlMillis: 60 * MIN })
  ]);
  const fresh = vibe('new', { status: 'starting', process: null, createdAt: NOW, lastAccess: NOW });
  registry.map.set('new', fresh);
  const first = withFakes(() => ({ stopped: enforceUserLimit(registry, fresh) }));
  assert.deepEqual(first.stopped.map(s => s.handle + ':' + s.reason), ['old:user_limit']);
  const prewarm = vibe('prewarm-1', { prewarm: true, lastAccess: NOW - MIN, ownerKey: 'u5' });
  const next = vibe('prewarm-2', { prewarm: true, status: 'starting', process: null, createdAt: NOW, lastAccess: NOW, ownerKey: 'u5' });
  const prewarms = registryOf([prewarm, next]);
  const second = withFakes(() => ({ stopped: enforceUserLimit(prewarms, next) }));
  assert.deepEqual(second.stopped.map(s => s.handle + ':' + s.reason), ['prewarm-1:prewarm_replaced'], 'one prewarm per user');
});

test('the events read sweeps at most every 10 s and never the conversation it reads', () => {
  let clockValue = 0;
  const clock = { get: () => clockValue, compareAndSet: (expected, value) => { if (clockValue !== expected) return false; clockValue = value; return true; } };
  const registry = registryOf([vibe('read', { lastAccess: NOW - 25 * MIN }), vibe('other', { lastAccess: NOW - 25 * MIN })]);
  const first = withFakes(() => ({ result: sweepIfDue(registry, clock, 10000, { keep: 'read' }) }));
  assert.deepEqual(first.result.stopped.map(s => s.handle), ['other']);
  const second = withFakes(() => ({ result: sweepIfDue(registry, clock, 10000, { keep: 'read' }) }));
  assert.equal(second.result, null, 'one sweep in 10 s');
  assert.ok(registry.map.has('read'));
  assert.match(commonSource, /ensureAgentReaper\(\);\n\s+try \{\n\s+sweepIfDue\(getRegistry\(\), sweepClock\(\), SWEEP_MIN_INTERVAL_MILLIS, \{ keep: handle \}\);/);
});

test('one reaper thread per engine sweeps every minute and gives way to a newer revision', () => {
  const properties = {};
  const threads = [];
  const saved = { System: global.System, Thread: global.Thread, Runnable: global.Runnable, UUID: global.UUID, now: global.now, getRegistry: global.getRegistry, sweepClock: global.sweepClock, sweepIfDue: global.sweepIfDue };
  let sweeps = 0;
  let uuid = 0;
  global.System = { getProperty: key => properties[key] ?? null, setProperty: (key, value) => { properties[key] = value; } };
  global.Thread = function (runnable, name) { this.runnable = runnable; this.name = name; this.setDaemon = d => { this.daemon = d; }; this.start = () => threads.push(this); };
  global.Thread.sleep = () => {};
  global.Runnable = function (impl) { return impl; };
  global.UUID = { randomUUID: () => 'id-' + (++uuid) };
  global.now = () => NOW;
  global.getRegistry = () => registryOf([]);
  global.sweepClock = () => ({});
  global.sweepIfDue = () => { sweeps++; return null; };
  try {
    assert.equal(ensureAgentReaper(), true);
    assert.equal(ensureAgentReaper(), false, 'already running');
    assert.equal(threads.length, 1);
    assert.equal(threads[0].daemon, true);
    assert.equal(threads[0].name, 'c8o-agent-bridge-reaper');
    assert.equal(reaperTick('id-1', null, null), true);
    assert.equal(sweeps, 1);
    // an older revision's thread stops at its next tick
    properties['lib_ConvertigoAgentBridge.reaper'] = '0|id-0|' + NOW;
    assert.equal(ensureAgentReaper(), true);
    assert.equal(reaperTick('id-1', null, null), false);
    assert.equal(reaperTick('id-2', null, null), true);
    // a reaper that stopped beating is replaced
    properties['lib_ConvertigoAgentBridge.reaper'] = '1|id-2|' + (NOW - 4 * MIN);
    assert.equal(ensureAgentReaper(), true);
  } finally {
    Object.assign(global, saved);
  }
});

test('Vibe starts sweep, apply the No Code TTL and the user limit, and the prewarm is taken by the first start or prompt', () => {
  assert.match(vibeSource, /ensureAgentReaper\(\);\n\s+try \{\n\s+sweepIfDue\(registry, sweepClock\(\), 0, \{\}\);/);
  assert.match(vibeSource, /intValue\(options\.ttlSeconds, noCode \? NOCODE_TTL_SECONDS : DEFAULT_TTL_SECONDS, 30, 86400\)/);
  assert.match(vibeSource, /registry\.put\(handle, entry\);\n\s+try \{\n\s+enforceProcessLimits\(registry, entry\);/);
  assert.match(vibeSource, /entry\.noCodeIdleTtl = noCode && !trim\(options\.ttlSeconds\)\.length;/);
  assert.match(vibeSource, /existing\.status === "starting"\) \{\n\s+if \(!waitWhileStarting\(existing, STARTING_GRACE_MILLIS\)\)/);
  assert.match(vibeSource, /if \(boolValue\(options\.prewarm, false\) && existing !== null[^{]+\{\n\s+if \(existing\.prewarm === true\) \{\n\s+existing\.lastAccess = now\(\);\n\s+\}\n\s+return \{ ok: true, status: "already_running"/,
    'a late prewarm leaves the process alone, a spare asked again stays');
  assert.match(vibeSource, /if \(existing\.prewarm === true && !boolValue\(options\.prewarm, false\)\) \{[^}]*existing\.prewarm = false;\n\s+if \(activeStartupTimer !== null\) \{\n\s+activeStartupTimer\.fields\.tookPrewarm = true;/);
  assert.match(vibeSource, /"received"\);\n\s+entry\.prewarm = false;/);
  assert.match(vibeSource, /activeStartupTimer\.fields\.tookPrewarm = true;\n\s+\}\n\s+\}\n\s+\/\/ its prompt follows[^\n]*\n\s+existing\.lastAccess = now\(\);/);
  assert.match(vibeSource, /settingsProbe: true,/);
  assert.match(startSequence, /prewarm: typeof prewarm === "undefined" \? false : prewarm\n\s+\}\);'/);
  assert.match(startSequence, /\n↓prewarm \[variables\.RequestableVariable-\d+\]: \n  comment: [^\n]+\n  description: [^\n]+\n  schemaType: xsd:boolean/);
  assert.equal(NOCODE_TTL_SECONDS, 3600);
  assert.equal(PREWARM_TTL_SECONDS, 1800);
  assert.equal(NOCODE_MAX_VIBE_PER_USER, 3);
  assert.equal(VIBE_MAX_PROCESSES, 16);
  assert.equal(REAPER_REVISION, '2', 'the sweep changed: an older reaper thread gives way');
});

test('a start waits for the prewarm of its conversation still starting', () => {
  const entry = { status: 'starting' };
  let ticks = 0;
  const saved = { Thread: global.Thread, now: global.now };
  global.Thread = { sleep: () => { if (++ticks === 3) entry.status = 'running'; } };
  let clock = 0;
  global.now = () => (clock += 100);
  try {
    assert.equal(waitWhileStarting(entry, 10000), true);
    assert.equal(ticks, 3);
    const stuck = { status: 'starting' };
    assert.equal(waitWhileStarting(stuck, 1000), false);
  } finally {
    Object.assign(global, saved);
  }
});

// A fake java.util.concurrent.locks.ReentrantLock and ConcurrentHashMap, enough for withVibeStartLock.
function fakeLocks() {
  const map = new Map();
  let created = 0;
  function Lock() { this.id = ++created; this.holds = 0; this.queued = 0; this.busy = false; }
  Lock.prototype.tryLock = function () { if (this.busy) return false; this.holds++; return true; };
  Lock.prototype.unlock = function () { this.holds--; };
  Lock.prototype.getHoldCount = function () { return this.holds; };
  Lock.prototype.hasQueuedThreads = function () { return this.queued > 0; };
  Lock.prototype.equals = function (other) { return other === this; };
  const locks = {
    map,
    putIfAbsent: (key, value) => { if (map.has(key)) return map.get(key); map.set(key, value); return null; },
    get: key => (map.has(key) ? map.get(key) : null),
    remove: (key, value) => { if (map.get(key) === value) { map.delete(key); return true; } return false; }
  };
  return { Lock, locks, created: () => created };
}

test('the starts of one conversation run one at a time, and the lock leaves the server store with its last holder', () => {
  const { Lock, locks } = fakeLocks();
  const saved = { ReentrantLock: global.ReentrantLock, vibeStartLocks: global.vibeStartLocks, now: global.now };
  global.ReentrantLock = Lock;
  global.vibeStartLocks = () => locks;
  global.now = () => NOW;
  try {
    const nested = withVibeStartLock('agent-1', 1000, () => withVibeStartLock('agent-1', 1000, () => locks.map.size));
    assert.deepEqual(nested, { ran: true, value: { ran: true, value: 1 } }, 'a start within a start of the same conversation goes through');
    assert.equal(locks.map.size, 0, 'dropped by its last holder');
    // another start of the conversation holds it past the wait: no second process
    const busy = new Lock();
    busy.busy = true;
    locks.map.set('agent-2', busy);
    let ran = false;
    assert.deepEqual(withVibeStartLock('agent-2', 1000, () => { ran = true; }), { ran: false });
    assert.equal(ran, false);
    // a waiter keeps the lock in the map for the next start
    const waited = new Lock();
    waited.queued = 1;
    locks.map.set('agent-3', waited);
    withVibeStartLock('agent-3', 1000, () => null);
    assert.equal(locks.map.get('agent-3'), waited);
    // a start without a handle (a new one is made) needs no lock
    assert.deepEqual(withVibeStartLock('', 1000, () => 'free'), { ran: true, value: 'free' });
  } finally {
    Object.assign(global, saved);
  }
  assert.match(vibeSource, /var locked = withVibeStartLock\(handle, STARTING_GRACE_MILLIS, function \(\) \{\n\s+startupMark\("start\/lock"\);\n\s+return vibeStartSteps\(options\);/);
  assert.match(vibeSource, /if \(!lock\.equals\(locks\.get\(handle\)\)\) \{\n\s+lock\.unlock\(\);\n\s+continue;/, 'a lock dropped meanwhile is taken again from the map');
});
