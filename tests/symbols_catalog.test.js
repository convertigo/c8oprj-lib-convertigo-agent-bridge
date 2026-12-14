// The part of lib_ConvertigoAgentBridge in the "Server symbols" page of C8Oforms (Administration): the Private sequence
// SymbolsCatalog and its entries (js/symbols_catalog.js). The shape C8Oforms validates (prefix, topic, types, levels,
// effects, five languages), the typing of secrets, the defaults and choices of each entry against the code that reads
// the symbol, and every agentbridge. name the code reads in the catalog.
// node --test tests/symbols_catalog.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
// values of another realm compared as plain JSON
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadCatalog() {
  const sandbox = {};
  vm.runInNewContext(read("js/symbols_catalog.js"), sandbox);
  return sandbox.C8O.agentBridgeSymbolsCatalog;
}
const catalog = loadCatalog();
const symbols = plain(catalog.symbols());
const entry = (name) => {
  const found = symbols.find((s) => s.name === name);
  assert.ok(found, name + " is in the catalog");
  return found;
};

// what C8Oforms' merge accepts from a library (js/symbols_catalog.js of C8Oforms, the format agreed for 2.4)
const FIELDS = ["name", "topic", "type", "def", "values", "level", "effect", "readers", "feature", "advanced", "label", "description"];
const TYPES = ["text", "number", "boolean", "enum", "url", "secret"];
const LEVELS = ["app", "server"];
const EFFECTS = ["now", "start", "login", "run"];
const LANGUAGES = ["en", "fr", "es", "it", "zh-CN"];
const PROJECTS = ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant", "lib_ConvertigoMCP"];
// names under assistant. this project reads: lib_ConvertigoAssistant describes them, under its own prefix
const DESCRIBED_BY_THE_ASSISTANT = ["assistant.agents.directory", "assistant.nocode.contract_preload"];

const SEQUENCE = "_c8oProject/sequences/SymbolsCatalog.yaml";

// the engine code of the Bridge with the global symbols of a test
let values = {};
const engine = new Proxy(function () {}, {
  get(_target, key) {
    if (key === Symbol.toPrimitive) return () => "";
    if (key === "symbolsGetValue") return (name) => (Object.prototype.hasOwnProperty.call(values, name) ? values[name] : null);
    return engine;
  },
  apply: () => engine,
  construct: () => engine
});
const bridge = vm.createContext({ Packages: engine, context: engine, log: engine, C8O: { agentBridge: {} } });
vm.runInContext(read("js/agent_bridge_common.js"), bridge);
function withSymbols(set, run) {
  const saved = values;
  values = set;
  try { return run(); } finally { values = saved; }
}

test("SymbolsCatalog is a Private sequence without variables that answers library, version and symbols", () => {
  const yaml = read(SEQUENCE);
  assert.match(yaml, /^accessibility: Private$/m);
  assert.doesNotMatch(yaml, /RequestableVariable|requireCaller|authenticatedContextRequired/, "it takes nothing from its caller");
  assert.match(read("c8oProject.yaml"), /^ {2}↓SymbolsCatalog \[sequences\.GenericSequence\]: 🗏 sequences\/SymbolsCatalog\.yaml$/m);
  // one JsonToXmlStep per key of the answer, at its root: { library, version, symbols }
  const steps = [...yaml.matchAll(/^↓(\w+) \[steps\.JsonToXmlStep-\d+\]: \n([\s\S]*?)(?=^↓|(?![\s\S]))/gm)];
  assert.deepEqual(steps.map((m) => m[1]), ["library", "version", "symbols"]);
  for (const [, key, body] of steps) {
    assert.match(body, new RegExp("↑mode: JS\\n {8}- →→: catalog\\." + key + "\\n"), key + " is catalog." + key);
    assert.match(body, new RegExp("↑mode: PLAIN\\n {8}- →→: " + key + "\\n"), key + " is its key");
  }
  // the space after "key: " that the Convertigo YAML needs, which an editor may strip
  for (const line of yaml.split("\n")) {
    assert.doesNotMatch(line, /^\s*(↓.*\]|jsonObject|key|- xmlizable|- SmartType):$/, "trailing space kept: " + line);
  }
});

test("the step of the sequence builds the answer from js/symbols_catalog.js with the version of the project", () => {
  const block = /^ {2}expression: \|\n((?: {4}.*\n)+)/m.exec(read(SEQUENCE));
  assert.ok(block, "the Catalog step has a script");
  const sandbox = {
    context: { project: { getVersion: () => "0.5.0-beta.99" } },
    include: (file) => vm.runInContext(read(file), sandbox)
  };
  vm.createContext(sandbox);
  vm.runInContext(block[1].replace(/^ {4}/gm, ""), sandbox);
  const answer = plain({ library: sandbox.catalog.library, version: sandbox.catalog.version, symbols: sandbox.catalog.symbols });
  assert.deepEqual(answer, { library: "lib_ConvertigoAgentBridge", version: "0.5.0-beta.99", symbols });
  const first = catalog.symbols();
  first[0].name = "changed";
  assert.equal(catalog.symbols()[0].name, symbols[0].name, "each call gets its own copy");
});

test("every entry has the shape C8Oforms accepts from a library, under the agentbridge. prefix only", () => {
  assert.equal(catalog.library, "lib_ConvertigoAgentBridge");
  assert.equal(catalog.prefix, "agentbridge.");
  assert.deepEqual(plain(catalog.languages), LANGUAGES);
  assert.equal(new Set(symbols.map((s) => s.name)).size, symbols.length, "one entry per name");
  for (const s of symbols) {
    const where = s.name;
    assert.deepEqual(Object.keys(s).filter((key) => !FIELDS.includes(key)), [], where + ": no field C8Oforms does not know, never a value");
    assert.match(s.name, /^agentbridge\.[a-z0-9_]+(\.[a-z0-9_]+)+$/, where);
    assert.ok(s.name.length <= 200, where + ": C8Oforms takes names of 200 characters at most");
    assert.equal(s.topic, "tigo", where);
    assert.ok(TYPES.includes(s.type), where + ": type " + s.type);
    assert.ok(LEVELS.includes(s.level), where + ": level " + s.level);
    assert.ok(EFFECTS.includes(s.effect), where + ": effect " + s.effect);
    assert.ok(Array.isArray(s.readers) && s.readers.length > 0, where + ": readers");
    assert.deepEqual(s.readers.filter((r) => !PROJECTS.includes(r)), [], where + ": readers are Tigo projects");
    assert.equal(new Set(s.readers).size, s.readers.length, where + ": readers once each");
    assert.ok(s.def === null || (typeof s.def === "string" && s.def.length > 0), where + ": def is a text or null");
    if (s.advanced !== undefined) assert.equal(s.advanced, true, where + ": advanced is true or absent");
    for (const field of ["label", "description"]) {
      assert.deepEqual(Object.keys(s[field]), LANGUAGES, where + ": " + field + " in the five languages of C8Oforms");
      for (const language of LANGUAGES) {
        const text = s[field][language];
        assert.ok(typeof text === "string" && text.trim() === text && text.length > 2, where + ": " + field + "." + language);
        // C8Oforms cuts a label past 120 characters and a description past 1000
        assert.ok(text.length <= (field === "label" ? 120 : 1000), where + ": " + field + "." + language + " is too long");
      }
      // a label may be a name kept in every language; a description is a sentence, translated
      if (field === "description") assert.equal(new Set(LANGUAGES.map((l) => s[field][l])).size, LANGUAGES.length, where + ": description translated");
    }
    if (s.type === "enum") {
      assert.ok(Array.isArray(s.values) && s.values.length >= 2, where + ": values of an enum");
      assert.equal(new Set(s.values).size, s.values.length, where + ": values once each");
      assert.ok(s.values.every((v) => typeof v === "string" && v.length > 0), where + ": values are texts");
      assert.ok(s.def === null || s.values.includes(s.def), where + ": the default is one of the values");
    } else {
      assert.equal(s.values, undefined, where + ": values only for an enum");
    }
    if (s.type === "boolean") assert.ok([null, "true", "false"].includes(s.def), where + ": boolean default");
    if (s.type === "url" && s.def !== null) assert.match(s.def, /^https:\/\/[^\s]+$/, where);
  }
});

test("a name ending in .secret is a secret, a secret has such a name and no default", () => {
  assert.match(read("js/symbols_catalog.js"), /if \(\/\\\.secret\$\/\.test\(name\)\) \{\n\s+entry\.type = "secret";/);
  for (const s of symbols) {
    assert.equal(/\.secret$/.test(s.name), s.type === "secret", s.name);
    if (s.type === "secret") assert.equal(s.def, null, s.name);
  }
  assert.equal(entry("agentbridge.gateway.apikey.secret").type, "secret");
});

test("the module is data only: it reads no symbol and no engine state", () => {
  assert.doesNotMatch(read("js/symbols_catalog.js"), /symbolsGetValue|Packages|Engine\b|context\./);
});

// The levels are a proposal for the product owner (a security choice): app, a C8Oforms administrator may change it;
// server, the server administrator only.
test("levels: every symbol of the Bridge is the server administrator's (key, its address, costs, processes, logs)", () => {
  assert.deepEqual(Object.fromEntries(symbols.map((s) => [s.name, s.level])), {
    "agentbridge.gateway.url": "server",
    "agentbridge.gateway.default_model": "server",
    "agentbridge.gateway.apikey.secret": "server",
    "agentbridge.gateway.models": "server",
    "agentbridge.gateway.flash_model": "server",
    "agentbridge.gateway.verifier_model": "server",
    "agentbridge.gateway.vision_model": "server",
    "agentbridge.mcp.nolog": "server",
    "agentbridge.process.guard": "server",
    "agentbridge.playwright.guard": "server",
    "agentbridge.vibe.printed_call_retries": "server",
    "agentbridge.nocode.idle_ttl_seconds": "server",
    "agentbridge.vibe.prewarm_ttl_seconds": "server",
    "agentbridge.nocode.max_vibe_per_user": "server",
    "agentbridge.vibe.max_processes": "server"
  });
});

test("the lifetimes of the Vibe processes as js/agent_bridge_common.js reads them (processLimits)", () => {
  const limits = (set) => plain(withSymbols(set, () => bridge.processLimits()));
  const idle = entry("agentbridge.nocode.idle_ttl_seconds");
  const prewarm = entry("agentbridge.vibe.prewarm_ttl_seconds");
  const perUser = entry("agentbridge.nocode.max_vibe_per_user");
  const engine = entry("agentbridge.vibe.max_processes");
  assert.deepEqual(limits({}), { noCodeIdleTtlMs: Number(idle.def) * 1000, prewarmTtlMs: Number(prewarm.def) * 1000,
    maxVibePerUser: Number(perUser.def), maxVibeProcesses: Number(engine.def) });
  assert.deepEqual(limits({ [idle.name]: "900", [prewarm.name]: "600", [perUser.name]: "2", [engine.name]: "0" }),
    { noCodeIdleTtlMs: 900000, prewarmTtlMs: 600000, maxVibePerUser: 2, maxVibeProcesses: 0 });
  assert.deepEqual(prewarm.readers, ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant"], "the Assistant takes a spare within this time");
  for (const s of [idle, prewarm, perUser, engine]) assert.equal(s.type, "number", s.name);
});

test("the gateway: address, default model and key as js/agent_bridge_common.js reads them", () => {
  const url = entry("agentbridge.gateway.url");
  assert.equal(bridge.CONVERTIGO_LLM_GATEWAY_URL_SYMBOL, url.name);
  assert.equal(withSymbols({}, () => bridge.convertigoGatewayUrl({})), url.def);
  assert.equal(withSymbols({ [url.name]: "https://gateway.example.test/v1" }, () => bridge.convertigoGatewayUrl({})), "https://gateway.example.test/v1");
  assert.equal(withSymbols({ [url.name]: "http://gateway.example.test/v1" }, () => bridge.convertigoGatewayUrl({})), url.def, "http elsewhere than this machine is ignored");
  // a live Vibe process is reused whatever the address: only the agents started next take a new one
  assert.equal(url.effect, "run");

  const model = entry("agentbridge.gateway.default_model");
  assert.equal(bridge.CONVERTIGO_LLM_GATEWAY_DEFAULT_MODEL_SYMBOL, model.name);
  assert.equal(bridge.CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS, model.def);
  assert.equal(withSymbols({}, () => bridge.convertigoGatewayPreferredAlias(["mistral/zai-glm-5-3", "mistral/mistral-large-4"])), model.def);
  assert.equal(withSymbols({ [model.name]: "glm-5-3" }, () => bridge.convertigoGatewayPreferredAlias(["mistral/zai-glm-5-3", "mistral/mistral-large-4"])), "glm-5-3");
  // a model the gateway does not list: the built-in default when listed, else the first model listed (the description says so)
  assert.equal(withSymbols({ [model.name]: "retired-model" }, () => bridge.convertigoGatewayPreferredAlias(["mistral/zai-glm-5-3", "mistral/mistral-large-4"])), model.def);
  assert.equal(withSymbols({ [model.name]: "retired-model" }, () => bridge.convertigoGatewayPreferredAlias(["mistral/zai-glm-5-3", "mistral/devstral-3"])), "glm-5-3");
  assert.match(model.description.en, /mistral-large-4 if listed, else the first model listed/);

  const key = entry("agentbridge.gateway.apikey.secret");
  assert.equal(bridge.CONVERTIGO_LLM_API_KEY_SYMBOL, key.name);
  assert.deepEqual(plain(withSymbols({}, () => bridge.configuredGatewayApiKey())), { set: false, key: "" }, "no default key");
  assert.deepEqual(key.readers, ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant", "lib_ConvertigoMCP"]);
});

test("the guards of the agents and the retry of a printed call as js/agent_bridge_common.js reads them", () => {
  const process = entry("agentbridge.process.guard");
  assert.equal(String(withSymbols({}, () => bridge.agentGuardEnabled({}))), process.def);
  assert.equal(withSymbols({ [process.name]: "false" }, () => bridge.agentGuardEnabled({})), false);
  assert.equal(withSymbols({ [process.name]: "true" }, () => bridge.agentGuardEnabled({})), true);

  const playwright = entry("agentbridge.playwright.guard");
  assert.equal(String(withSymbols({}, () => bridge.playwrightMcpGuardEnabled({}))), playwright.def);
  assert.equal(withSymbols({ [playwright.name]: "false" }, () => bridge.playwrightMcpGuardEnabled({})), false);
  assert.equal(withSymbols({ [playwright.name]: "true" }, () => bridge.playwrightMcpGuardEnabled({})), true);

  const retries = entry("agentbridge.vibe.printed_call_retries");
  assert.equal(String(withSymbols({}, () => bridge.vibePrintedCallRetryLimit())), retries.def);
  for (const value of retries.values) {
    assert.equal(String(withSymbols({ [retries.name]: value }, () => bridge.vibePrintedCallRetryLimit())), value);
  }
  assert.equal(withSymbols({ [retries.name]: "7" }, () => bridge.vibePrintedCallRetryLimit()), 1, "the code keeps it within the values");
});

test("the logs of the agents' requests: quiet unless agentbridge.mcp.nolog is false", () => {
  const nolog = entry("agentbridge.mcp.nolog");
  const run = (value) => {
    const removed = [];
    const sandbox = { Packages: { com: { twinsoft: { convertigo: { engine: { Engine: { theApp: { databaseObjectsManager: {
      symbolsGetValue: (name) => (name === nolog.name ? value : null) } } } } } } }, org: { apache: { log4j: { MDC: { remove: (key) => removed.push(key) } } } } } };
    vm.runInNewContext(read("js/tigo_request_logs.js"), sandbox);
    return removed.length === 0;
  };
  assert.equal(String(run(null)), nolog.def, "not set: the requests stay out of the logs");
  assert.equal(run("true"), true);
  assert.equal(run("false"), false);
  assert.deepEqual(nolog.readers, ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant", "lib_ConvertigoMCP"]);
});

// Names this project reads: quoted names in js/, ${…} and symbolsGetValue in the YAML.
function namesReadByThisProject(prefix) {
  const names = new Set();
  const pattern = new RegExp('"(' + prefix.replace(".", "\\.") + '[a-z0-9_]+(?:\\.[a-z0-9_]+)+)"', "g");
  for (const file of fs.readdirSync(path.join(root, "js")).filter((f) => f.endsWith(".js") && f !== "symbols_catalog.js")) {
    for (const m of read("js/" + file).matchAll(pattern)) names.add(m[1]);
  }
  const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).forEach((d) => {
    if (d.isDirectory()) { walk(dir + "/" + d.name); return; }
    if (!d.name.endsWith(".yaml")) return;
    const text = read(dir + "/" + d.name);
    for (const m of text.matchAll(/\$\{([a-z][A-Za-z0-9_.]+?)(?:=[^}]*)?\}/g)) if (m[1].startsWith(prefix)) names.add(m[1]);
    for (const m of text.matchAll(/symbolsGetValue\("([a-z][A-Za-z0-9_.]+)"\)/g)) if (m[1].startsWith(prefix)) names.add(m[1]);
  });
  walk("_c8oProject");
  return names;
}

test("every agentbridge. name the code reads is in the catalog, and no entry is stale", () => {
  const readHere = namesReadByThisProject("agentbridge.");
  assert.deepEqual([...readHere].sort(), symbols.map((s) => s.name).sort());
  for (const s of symbols) assert.ok(s.readers.includes("lib_ConvertigoAgentBridge"), s.name + " is read by the Bridge");
  // the assistant. names it reads belong to the catalog of lib_ConvertigoAssistant (C8Oforms refuses them from here)
  assert.deepEqual([...namesReadByThisProject("assistant.")].sort(), DESCRIBED_BY_THE_ASSISTANT);
});
