// Shared storage contract across Tigo projects. Resolved only on the engine.
if (typeof C8O === "undefined") { var C8O = {}; }
if (typeof C8O.tigoAgentsDirectory !== "function") {
  C8O.tigoAgentsDirectory = function (workspaceRoot, FileClass) {
    var F = FileClass || Packages.java.io.File;
    var configured = "";
    try {
      var value = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue("assistant.agents.directory");
      configured = value == null ? "" : String(value).replace(/^\s+|\s+$/g, "");
    } catch (_noAgentsDirectorySymbol) {}
    if (!configured.length) { return new F(workspaceRoot, "agents"); }
    if (configured.indexOf("\u0000") !== -1) { throw new Error("Invalid assistant.agents.directory"); }
    var directory = new F(configured);
    if (!directory.isAbsolute()) { throw new Error("assistant.agents.directory must be an absolute path"); }
    if (directory.getParentFile() === null) { throw new Error("assistant.agents.directory must be a dedicated directory, not a filesystem root"); }
    return directory;
  };
}
// End shared storage contract.

// Shared sub-agent stop contract across Tigo projects (lib_ConvertigoMCP starts the runs, lib_ConvertigoAgentBridge stops
// the runs of a conversation it interrupts or closes). Keep this block identical in both. Resolved only on the engine.
// A run lives in <user workspace>/subagents/<runId>/run.json {conversationId, pid, lockFile}; the runner process started
// by the Studio is no child of the agent, so stopping the agent's turn or process left it building, and its project lock
// refused every other write (measured run, 17/11). tigoConversationSubagentRuns lists the live runs of a conversation (a
// quick read); tigoStopConversationSubagents stops them: stop.json written in the run folder (the runner reports why),
// SIGTERM to the runner (it stops its own agent and removes its lock), then a hard stop of what is left after 3 s and of
// the lock it still names. It returns the runIds stopped.
if (typeof C8O.tigoStopConversationSubagents !== "function") {
  C8O.tigoConversationSubagentRuns = function (conversationId) {
    var runs = [];
    var id = String(conversationId == null ? "" : conversationId).replace(/^\s+|\s+$/g, "");
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) { return runs; }
    var File = Packages.java.io.File;
    var Files = Packages.java.nio.file.Files;
    var root = new File(new File(String(Packages.com.twinsoft.convertigo.engine.Engine.USER_WORKSPACE_PATH)).getCanonicalFile(), "subagents");
    var dirs = root.isDirectory() ? root.listFiles() : null;
    for (var i = 0; dirs !== null && i < dirs.length; i++) {
      try {
        var runId = String(dirs[i].getName());
        var runFile = new File(dirs[i], "run.json");
        if (!/^(verify|build|sa)-\d{8}-\d{6}-[0-9a-f]{8}$/.test(runId) || !runFile.isFile()) { continue; }
        var meta = JSON.parse(String(new Packages.java.lang.String(Files.readAllBytes(runFile.toPath()), "UTF-8")));
        if (String(meta.conversationId || "") !== id) { continue; }
        var found = Packages.java.lang.ProcessHandle.of(Number(meta.pid || 0));
        if (found.isPresent() && found.get().isAlive()) {
          runs.push({ runId: runId, dir: dirs[i], root: root, lockFile: String(meta.lockFile || ""), process: found.get() });
        }
      } catch (_ignoreRun) {}
    }
    return runs;
  };
  C8O.tigoStopConversationSubagents = function (conversationId, reason) {
    var stopped = [];
    var Files = Packages.java.nio.file.Files;
    var System = Packages.java.lang.System;
    var runs = C8O.tigoConversationSubagentRuns(conversationId);
    for (var i = 0; i < runs.length; i++) {
      try {
        var run = runs[i];
        Files.write(new Packages.java.io.File(run.dir, "stop.json").toPath(), new Packages.java.lang.String(JSON.stringify({
          reason: String(reason || "its conversation was stopped"), at: Number(System.currentTimeMillis())
        })).getBytes("UTF-8"));
        var children = run.process.descendants().toArray();
        run.process.destroy();
        for (var deadline = System.currentTimeMillis() + 3000; run.process.isAlive() && System.currentTimeMillis() < deadline;) {
          Packages.java.lang.Thread.sleep(100);
        }
        for (var c = 0; c < children.length; c++) {
          if (children[c].isAlive()) { children[c].destroyForcibly(); }
        }
        if (run.process.isAlive()) { run.process.destroyForcibly(); }
        var lock = new Packages.java.io.File(run.lockFile);
        if (run.lockFile.length && lock.isFile() && String(lock.getCanonicalFile().getParent()) === String(run.root.getPath())) {
          var holder = {};
          try { holder = JSON.parse(String(new Packages.java.lang.String(Files.readAllBytes(lock.toPath()), "UTF-8"))); } catch (_badLock) {}
          if (String(holder.runId || "") === run.runId) { lock["delete"](); }
        }
        stopped.push(run.runId);
      } catch (_ignoreStop) {}
    }
    return stopped;
  };
}
// End shared sub-agent stop contract.

// Common runtime, process registry, event buffer and shared helpers.
// Loaded by vibe_agent_bridge.js inside one Rhino scope.
  function agentsDirectory(workspaceRoot) { return C8O.tigoAgentsDirectory(workspaceRoot, File); }

  var REGISTRY_KEY = "lib_ConvertigoAgentBridge.agentProcessRegistry.v1";
  var SESSION_HANDLE_ATTR = "lib_ConvertigoAgentBridge.currentHandle";
  var SESSION_CONVERSATION_ATTR = "lib_ConvertigoAgentBridge.currentConversationId";
  var FALLBACK_MCP_PATH = "/api/mcp";
  // Vibe compacts the conversation when its context reaches this many tokens; the Assistant shows it as the gauge limit.
  // Default for models whose real window is not verified; VIBE_MODEL_COMPACT_THRESHOLDS raises it per model.
  var VIBE_AUTO_COMPACT_THRESHOLD = 200000;
  // Per-model thresholds, keyed by the gateway model name (its alias matches too). Each value was measured on the
  // gateway: mistral/zai-glm-5-3 accepted a 975,713-token input. Its runs trigger a Convertigo /compact themselves at
  // 900k, so Vibe's native compaction at 950k (of the 1M window) is only the safety net.
  // mistral/mistral-large-4 has a 1M window too (2026-10-18): same margin as GLM 5.3.
  // mistral/deepseek-v4-1-flash-1017 (DeepSeek V4.1 Flash, Mistral Public Preview): a 1M window as Mistral's
  // documentation gives it (docs.mistral.ai, 2026-12-08), not measured to its end: the largest prompt of the 43 calls
  // the gateway billed on 2026-12-08 was 44,856 tokens. Same margin as the other 1M models.
  // mistral/mistral-5-0-flash and mistral/mistral-5-0-nano (Mistral 5 Flash and Nano, Mistral Public Preview): a 1M
  // window as Mistral gives it (2026-12-18), not measured to its end. Same margin.
  var VIBE_MODEL_COMPACT_THRESHOLDS = {
    "mistral/zai-glm-5-3": 950000,
    "mistral/mistral-large-4": 950000,
    "mistral/deepseek-v4-1-flash-1017": 950000,
    "mistral/mistral-5-0-flash": 950000,
    "mistral/mistral-5-0-nano": 950000
  };
  // Real context window per model (Vibe max_context_length), when measured: GLM 5.3 accepted a
  // 975,713-token prompt through the Convertigo gateway. Unknown models declare no window. DeepSeek V4.1 Flash: 1M from
  // Mistral's documentation (docs.mistral.ai, 2026-12-08); largest prompt seen in the 43 calls the gateway billed on
  // 2026-12-08: 44,856 tokens.
  var VIBE_MODEL_CONTEXT_WINDOWS = {
    "mistral/zai-glm-5-3": 1000000,
    "mistral/mistral-large-4": 1000000,
    "mistral/deepseek-v4-1-flash-1017": 1000000,
    "mistral/mistral-5-0-flash": 1000000,
    "mistral/mistral-5-0-nano": 1000000
  };
  // Output cap per request (Vibe max_output_tokens), when the model has one below its context window. Vibe 3 sends
  // max_tokens = the room left in max_context_length when no cap is declared, and Mistral Large 4 refuses more than
  // 262,144 completion tokens ("max_tokens is too large: 985451", 2026-10-20). Vibe 2 already reads the key.
  // Vibe 3.1 (3.1.0 and 3.1.5) sends no max_tokens on an agent call, window declared or not: on the gateway's records
  // of 2026-12-06 to 2026-12-08, 1,960 Mistral Large 4 and 36 DeepSeek V4.1 Flash agent calls went without one. So
  // DeepSeek V4.1 Flash has no entry: the cap it accepts is not measured (it needs a direct gateway call).
  // Mistral 5 Flash and Nano have none either: through the gateway both took max_tokens 262,145 and 999,999 (direct
  // calls, 2026-12-18).
  var VIBE_MODEL_MAX_OUTPUT_TOKENS = {
    "mistral/mistral-large-4": 262144
  };
  // Prices per million tokens of the gateway models ($: input, cached input, output), used for the cost of a Vibe session.
  // mistral/mistral-large-4 was fitted on 40 calls the gateway billed (2026-10-18): every one matches to the cent.
  // mistral/deepseek-v4-1-flash-1017: Mistral's published prices (docs.mistral.ai/inference/pricing), which all 43 calls
  // the gateway billed on 2026-12-08 match exactly (reasoning tokens count as output).
  // mistral/mistral-5-0-flash and mistral/mistral-5-0-nano: the prices the gateway bills them at (its model info,
  // 2026-12-18), Nano half of Flash; the cost the gateway returned for 10 direct calls matches them exactly.
  // Other models keep the GLM 5.3 prices.
  var VIBE_MODEL_PRICES = {
    "mistral/zai-glm-5-3": { inputPrice: "1.4", cachedInputPrice: "0.14", outputPrice: "4.4" },
    "mistral/mistral-large-4": { inputPrice: "0.68", cachedInputPrice: "0.068", outputPrice: "2.09" },
    "mistral/deepseek-v4-1-flash-1017": { inputPrice: "0.3", cachedInputPrice: "0.007", outputPrice: "1.2" },
    "mistral/mistral-5-0-flash": { inputPrice: "0.21", cachedInputPrice: "0.025", outputPrice: "0.6" },
    "mistral/mistral-5-0-nano": { inputPrice: "0.105", cachedInputPrice: "0.0125", outputPrice: "0.3" }
  };
  // Other spellings of the models of the tables above. Mistral publishes Mistral 5 Flash and Nano both as
  // mistral-5-0-flash / mistral-5-0-nano and as mistral-5-flash / mistral-5-nano, and a gateway may give a model a dated
  // suffix (as deepseek-v4-1-flash-1017): such a name, with or without the mistral/ path, takes the entry of the
  // table's name. A model setting (agentbridge.gateway.models) still goes by the name the gateway lists.
  var GATEWAY_MODEL_SPELLINGS = [
    { pattern: /^(?:mistral\/)?mistral-5(?:-0)?-flash(?:-\d{4})?$/i, name: "mistral/mistral-5-0-flash" },
    { pattern: /^(?:mistral\/)?mistral-5(?:-0)?-nano(?:-\d{4})?$/i, name: "mistral/mistral-5-0-nano" }
  ];

  // The name a model has in the tables: the table's spelling of a known model (GATEWAY_MODEL_SPELLINGS), else itself.
  function gatewayModelTableName(model) {
    var key = trim(model);
    for (var i = 0; i < GATEWAY_MODEL_SPELLINGS.length; i++) {
      if (GATEWAY_MODEL_SPELLINGS[i].pattern.test(key)) {
        return GATEWAY_MODEL_SPELLINGS[i].name;
      }
    }
    return key;
  }
  var VIBE_DEFAULT_PRICES = VIBE_MODEL_PRICES["mistral/zai-glm-5-3"];

  // Settings per model of the gateway, for a gateway whose models the tables above do not know (a customer's own
  // OpenAI-compatible endpoint, vLLM or TGI, set with agentbridge.gateway.url). The global symbol
  // agentbridge.gateway.models is a JSON object: model id as GET /models lists it, or its alias -> {contextWindow,
  // compactAt, maxOutputTokens, images, reasoning, inputPrice, cachedInputPrice, outputPrice}, each optional. A setting
  // wins over the tables; the tables stay the default of the Convertigo gateway's models. A value that is not a JSON
  // object is ignored whole, a field of the wrong type or out of range alone; each case logs one warning (once per
  // distinct value of the symbol). Contract shared with lib_ConvertigoMCP (js/gateway_models.js).
  var GATEWAY_MODEL_SETTINGS_SYMBOL = "agentbridge.gateway.models";
  var GATEWAY_MODEL_SETTING_FIELDS = {
    contextWindow: { kind: "integer", min: 8192, max: 10000000 },
    compactAt: { kind: "integer", min: 4096, max: 10000000 },
    maxOutputTokens: { kind: "integer", min: 256, max: 10000000 },
    images: { kind: "boolean" },
    reasoning: { kind: "boolean" },
    inputPrice: { kind: "price" },
    cachedInputPrice: { kind: "price" },
    outputPrice: { kind: "price" }
  };
  // The compaction threshold of a model whose window is set without compactAt: 85 % of the window, and at least
  // maxOutputTokens + 8,192 tokens below it when the cap is set, never under half the window. Vibe checks the threshold
  // between two requests: the next request still carries one more tool result (Vibe cuts them near 16k characters) and
  // the answer, and the compaction request itself sends the whole conversation and gets the summary back. 15 % of a
  // 128k window is 19,660 tokens.
  var GATEWAY_COMPACT_SHARE = 0.85;
  var GATEWAY_COMPACT_OUTPUT_MARGIN = 8192;
  var gatewayModelSettingsMemo = { text: null, settings: {} };
  var GATEWAY_MODEL_SETTINGS_WARNED_KEY = "lib_ConvertigoAgentBridge.gatewayModelSettingsWarned";

  // A warning about the server's configuration (a symbol, a model id, a field and its range: no user data), written even
  // in a request of Tigo kept out of the logs (agentbridge.mcp.nolog, the MDC key nolog): the administrator who set the
  // symbol must see why it was ignored.
  function logConfigurationWarning(message) {
    var mdc = null, previous = null;
    try {
      mdc = Packages.org.apache.log4j.MDC;
      previous = mdc.get("nolog");
      if (previous != null) { mdc.remove("nolog"); }
    } catch (_ignoreNoMdc) { mdc = null; }
    try { log.warn(message); } catch (_ignoreConfigurationLog) {}
    try { if (mdc !== null && previous != null) { mdc.put("nolog", previous); } } catch (_ignoreMdcRestore) {}
  }

  function gatewayModelSettingsWarn(message) {
    logConfigurationWarning("Global symbol " + GATEWAY_MODEL_SETTINGS_SYMBOL + ": " + message);
  }

  // The settings of a symbol value (a JSON text): {model: {field: value}}, each field checked. warn(message) gets one
  // line per refused part.
  function parseGatewayModelSettings(text, warn) {
    warn = warn || function () {};
    var raw = trim(text);
    var settings = {};
    if (!raw.length) { return settings; }
    var parsed = null;
    try { parsed = JSON.parse(raw); } catch (parseError) {
      warn("ignored, not JSON (" + String(parseError && parseError.message ? parseError.message : parseError).substring(0, 120) + ").");
      return settings;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      warn("ignored, it must be a JSON object: model id -> settings.");
      return settings;
    }
    for (var model in parsed) {
      if (!Object.prototype.hasOwnProperty.call(parsed, model)) { continue; }
      var name = trim(model);
      var value = parsed[model];
      if (!name.length || !/^[A-Za-z0-9._\/:-]+$/.test(name)) {
        warn("model \"" + name.substring(0, 80) + "\" ignored: not a model id.");
        continue;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        warn("model " + name + " ignored: its settings must be a JSON object.");
        continue;
      }
      var kept = {};
      for (var field in value) {
        if (!Object.prototype.hasOwnProperty.call(value, field)) { continue; }
        var rule = Object.prototype.hasOwnProperty.call(GATEWAY_MODEL_SETTING_FIELDS, field) ? GATEWAY_MODEL_SETTING_FIELDS[field] : null;
        var v = value[field];
        if (rule === null) {
          warn("model " + name + ": unknown field " + String(field).substring(0, 40) + " ignored (known: " + Object.keys(GATEWAY_MODEL_SETTING_FIELDS).join(", ") + ").");
        } else if (rule.kind === "boolean") {
          if (typeof v === "boolean") { kept[field] = v; } else { warn("model " + name + ": " + field + " ignored, it must be true or false."); }
        } else if (rule.kind === "integer") {
          if (typeof v === "number" && isFinite(v) && Math.floor(v) === v && v >= rule.min && v <= rule.max) { kept[field] = v; }
          else { warn("model " + name + ": " + field + " ignored, it must be a whole number of tokens from " + rule.min + " to " + rule.max + "."); }
        } else if (typeof v === "number" && isFinite(v) && v >= 0 && v < 100000) {
          kept[field] = v;
        } else {
          warn("model " + name + ": " + field + " ignored, it must be a number of US dollars per million tokens, 0 or more.");
        }
      }
      if (kept.contextWindow) {
        if (kept.compactAt && kept.compactAt >= kept.contextWindow) {
          warn("model " + name + ": compactAt ignored, it must be below contextWindow (" + kept.contextWindow + ").");
          delete kept.compactAt;
        }
        if (kept.maxOutputTokens && kept.maxOutputTokens >= kept.contextWindow) {
          warn("model " + name + ": maxOutputTokens ignored, it must be below contextWindow (" + kept.contextWindow + ").");
          delete kept.maxOutputTokens;
        }
      }
      settings[name] = kept;
    }
    return settings;
  }

  // The settings of the symbol, read at each use (an administrator's change applies to the agents started next); the
  // parse and its warnings once per distinct value.
  function gatewayModelSettings() {
    var text = "";
    try { text = trim(Engine.theApp.databaseObjectsManager.symbolsGetValue(GATEWAY_MODEL_SETTINGS_SYMBOL)); } catch (_ignoreNoSettingsSymbol) {}
    if (gatewayModelSettingsMemo.text !== text) {
      var lines = [];
      gatewayModelSettingsMemo = { text: text, settings: parseGatewayModelSettings(text, function (line) { lines.push(line); }) };
      // each request loads the Bridge in a scope of its own: the server store keeps the value already reported
      var store = null, reported = null;
      try { store = getServerStore(); reported = store ? store.get(GATEWAY_MODEL_SETTINGS_WARNED_KEY) : null; } catch (_ignoreWarnedStore) { store = null; }
      if (lines.length && (reported == null || String(reported) !== text)) {
        for (var w = 0; w < lines.length; w++) { gatewayModelSettingsWarn(lines[w]); }
        try { if (store) { store.set(GATEWAY_MODEL_SETTINGS_WARNED_KEY, text); } } catch (_ignoreWarnedWrite) {}
      }
    }
    return gatewayModelSettingsMemo.settings;
  }

  // The settings of a model (a gateway id or its alias), or null: its exact id first, then any key with the same alias.
  function gatewayModelSetting(model) {
    var key = trim(model);
    if (!key.length) { return null; }
    var settings = gatewayModelSettings();
    if (Object.prototype.hasOwnProperty.call(settings, key)) { return settings[key]; }
    var alias = gatewayModelAlias(key);
    for (var name in settings) {
      if (Object.prototype.hasOwnProperty.call(settings, name) && gatewayModelAlias(name) === alias) { return settings[name]; }
    }
    return null;
  }

  function gatewayModelSettingValue(model, field) {
    var setting = gatewayModelSetting(model);
    return setting !== null && Object.prototype.hasOwnProperty.call(setting, field) ? setting[field] : undefined;
  }

  // The compaction threshold derived from a window (GATEWAY_COMPACT_SHARE above).
  function derivedCompactThreshold(contextWindow, maxOutputTokens) {
    var threshold = Math.floor(contextWindow * GATEWAY_COMPACT_SHARE);
    if (maxOutputTokens > 0) {
      threshold = Math.min(threshold, contextWindow - maxOutputTokens - GATEWAY_COMPACT_OUTPUT_MARGIN);
    }
    return Math.max(threshold, Math.floor(contextWindow / 2));
  }

  function vibeModelPricesFor(model) {
    var setting = gatewayModelSetting(model);
    if (setting !== null && (setting.inputPrice !== undefined || setting.outputPrice !== undefined || setting.cachedInputPrice !== undefined)) {
      var base = vibeTableModelPricesFor(model);
      return {
        inputPrice: setting.inputPrice !== undefined ? String(setting.inputPrice) : base.inputPrice,
        cachedInputPrice: setting.cachedInputPrice !== undefined ? String(setting.cachedInputPrice)
          : (setting.inputPrice !== undefined ? String(setting.inputPrice) : base.cachedInputPrice),
        outputPrice: setting.outputPrice !== undefined ? String(setting.outputPrice) : base.outputPrice
      };
    }
    return vibeTableModelPricesFor(model);
  }

  function vibeTableModelPricesFor(model) {
    var key = gatewayModelTableName(model);
    if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_PRICES, key)) {
      return VIBE_MODEL_PRICES[key];
    }
    for (var name in VIBE_MODEL_PRICES) {
      if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_PRICES, name) && gatewayModelAlias(name) === key) {
        return VIBE_MODEL_PRICES[name];
      }
    }
    return VIBE_DEFAULT_PRICES;
  }

  // The thinking level a gateway model starts on when nobody chose one, keyed by the gateway model name (its alias
  // matches too). A level the user or an admin saved still wins: the Assistant sends it as reasoningEffort. Without an
  // entry a model keeps the profile's preference (CONVERTIGO_LLM_GATEWAY_THINKING), or in the settings offer the level of
  // the catalog session. mistral/mistral-large-4: medium, measured on a CRM build (faster than high, same score); before,
  // its offer took the level of the session's active model, GLM 5.3's high. The gateway takes low, medium and high for it
  // (probed); where it refuses medium, the clamp (vibeThinkingFor, gatewayEffortFor) moves it up to high.
  // mistral/deepseek-v4-1-flash-1017 has no entry: no run measured a level against another. The gateway takes low, high
  // and max for it (probed on test-nocode, 2026-12-08; Mistral refuses medium and lists none, low, high, xhigh and
  // max), so the profile's medium starts it on high. mistral/mistral-5-0-flash and mistral/mistral-5-0-nano: no entry
  // either. Mistral takes low, high and max for both and refuses none, minimal, medium and xhigh (direct calls through
  // the gateway, 2026-12-18), so they start on high as DeepSeek does. A gateway that does not declare reasoning_effort
  // for them (LiteLLM: UnsupportedParamsError, until allowed_openai_params lists it) refuses every level: the probe
  // finds none and the turns send no reasoning_effort; the models still reason at Mistral's default.
  var VIBE_MODEL_DEFAULT_THINKING = {
    "mistral/mistral-large-4": "medium"
  };

  function vibeModelDefaultThinking(model) {
    var key = gatewayModelTableName(model);
    if (!key.length) {
      return "";
    }
    if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_DEFAULT_THINKING, key)) {
      return VIBE_MODEL_DEFAULT_THINKING[key];
    }
    for (var name in VIBE_MODEL_DEFAULT_THINKING) {
      if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_DEFAULT_THINKING, name) && gatewayModelAlias(name) === gatewayModelAlias(key)) {
        return VIBE_MODEL_DEFAULT_THINKING[name];
      }
    }
    return "";
  }

  // Compaction prompt installed in every Vibe home (VIBE_HOME/prompts/<id>.md, selected by compaction_prompt_id).
  var VIBE_COMPACTION_PROMPT_ID = "convertigo_compact";
  var FALLBACK_FLOW_MCP_PATH = "/api/flow-mcp";
  var DEFAULT_TTL_SECONDS = 3600;
  // How long Vibe processes live and how many stay (see sweepRegistry). A new vibe-acp costs 15-20 s on the No Code
  // servers (test-nocode 10/12/2026: 11-15 s until it answers initialize, its venv on NFS, 4 CPUs at a load of 3.5-4):
  // a process kept is a conversation that answers at once. The defaults below give way to global symbols, read at each
  // sweep (lifetimeSymbol):
  // - agentbridge.nocode.idle_ttl_seconds: a No Code conversation's process idle this long stops (was 20 min);
  // - agentbridge.vibe.prewarm_ttl_seconds: a prewarmed process (the spare a user's next conversation takes) idle this
  //   long without its first message stops (was 3 min: 164 of 273 prewarms on test-nocode expired unused, and 14 of the
  //   25 new conversations that paid a cold start came after their user's prewarm expired);
  // - agentbridge.nocode.max_vibe_per_user: Vibe processes of one No Code user (2 conversations and the spare);
  // - agentbridge.vibe.max_processes: Vibe processes of the engine, 0 for no limit. Above it the least recently used idle
  //   process stops ("global_limit"), never one in a turn or starting.
  var NOCODE_TTL_SECONDS = 3600;
  var PREWARM_TTL_SECONDS = 1800;
  var NOCODE_MAX_VIBE_PER_USER = 3;
  var VIBE_MAX_PROCESSES = 16;
  var NOCODE_TTL_SYMBOL = "agentbridge.nocode.idle_ttl_seconds";
  var PREWARM_TTL_SYMBOL = "agentbridge.vibe.prewarm_ttl_seconds";
  var NOCODE_MAX_VIBE_PER_USER_SYMBOL = "agentbridge.nocode.max_vibe_per_user";
  var VIBE_MAX_PROCESSES_SYMBOL = "agentbridge.vibe.max_processes";
  var STARTING_GRACE_MILLIS = 150000;
  var SWEEP_MIN_INTERVAL_MILLIS = 10000;
  var SWEEP_CLOCK_KEY = "lib_ConvertigoAgentBridge.sweepClock.v1";
  var REAPER_PROPERTY = "lib_ConvertigoAgentBridge.reaper";
  // Bump it when the sweep changes: the reaper thread of an older revision then stops at its next tick.
  var REAPER_REVISION = "2";
  var REAPER_PERIOD_MILLIS = 60000;
  var RUNTIME_UPDATE_CACHE_KEY = "lib_ConvertigoAgentBridge.runtimeUpdateCache.v1";
  var RUNTIME_UPDATE_CACHE_FILE = "runtime-update-checks.json";
  var DEFAULT_RUNTIME_UPDATE_CACHE_MS = 21600000;
  // The managed Vibe runtime: any release of the 3.2 line from 3.2.2 on (3.2.2 and later 3.2.x), never 3.3 or later.
  // Installs ask pip for the newest of them; an installed one is up to date unless the registry has a newer 3.2.x.
  // 3.2.2 is the first release whose vibe-acp advertises session/resume (see vibeRestoreSession). An installed 3.1.x
  // keeps working (session/load, the "A turn is already running" text) until an explicit update replaces it.
  var MANAGED_VIBE_LINE = "3.2";
  var MANAGED_VIBE_MINIMUM = "3.2.2";
  var STORAGE_CLEANUP_FILE = "storage-cleanup.json";
  var DEFAULT_STORAGE_CLEANUP_INTERVAL_MS = 21600000;
  var DEFAULT_STORAGE_ORPHAN_GRACE_MS = 86400000;
  var DEFAULT_EVENT_LIMIT = 100;
  var MAX_EVENT_LIMIT = 500;
  var MAX_EVENT_BUFFER = 5000;
  var NOCODE_MCP_TOKEN_ENV = "C8O_NOCODE_MCP_TOKEN";
  var MCP_TOKEN_ENV = "CONVERTIGO_MCP_TOKEN";
  // Last-resort value only. The guidance version has exactly one producer, the
  // lib_ConvertigoMCP project, which computes it from the content of the skill
  // sources (see js/guidance_version.js there). This constant is used only when
  // that project is missing or too old to expose a computable version, so an
  // older lib_ConvertigoMCP that still ships the hard-coded constant keeps
  // working. Never edit it to "refresh" guidance: it no longer drives anything.
  var MCP_GUIDANCE_VERSION_FALLBACK = "2026-09-04.vibe-serial-transport-v1";
  var MCP_CATALOG_PROJECT = "lib_ConvertigoMCP";
  // GLM 5.2 routed through the Mistral account has no vision: Mistral answers
  // "Image input is not enabled for this model" (400, code 3051) when an image
  // block is sent. Verified on 2026-09-14; flip only after a new live check.
  var VIBE_GLM_SUPPORTS_IMAGES = false;
  // "Convertigo" agent mode: Vibe talks to the Convertigo LiteLLM gateway with a
  // per-user virtual key instead of a personal Mistral account.
  var CONVERTIGO_LLM_GATEWAY_URL = "https://llm.convertigo.com/v1";
  // Fallback only: the offer normally comes from the gateway (GET /models). It is the default model too, so a catalog
  // read before the gateway answered never offers another model than the one conversations start on.
  var CONVERTIGO_LLM_GATEWAY_MODEL = "mistral/mistral-large-4";
  var CONVERTIGO_LLM_GATEWAY_ALIAS = "mistral-large-4";
  // The model a Convertigo conversation starts on when nobody chose one (17/11/2026: Mistral Large 4, at the medium
  // effort of VIBE_MODEL_DEFAULT_THINKING; it did the everyday tasks of an A/B against GLM 5.3 at about half the price
  // and a third of the time per request). Explicit, never the order of the gateway list, which sorts glm-5-3 first.
  // The global symbol agentbridge.gateway.default_model replaces it; a gateway that does not list it falls back on the
  // first listed model.
  var CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS = "mistral-large-4";
  var CONVERTIGO_LLM_API_KEY_ENV = "CONVERTIGO_LLM_API_KEY";
  // The gateway lets reasoning_effort through for GLM 5.2 (allowed_openai_params on the
  // model); think by default, llmGatewayThinking or the ACP reasoning effort override it.
  var CONVERTIGO_LLM_GATEWAY_THINKING = "medium";

  // include() shares the sequence scope: never shadow the public vibeProfile input.
  function resolveVibeProfile(options) {
    options = options || {};
    var raw = trim(options.vibeProfile || options.gatewayProfile || options.agentMode).toLowerCase();
    if (!raw.length) {
      var provider = trim(options.provider || options.agent || options.agentProvider).toLowerCase();
      raw = provider === "convertigo" ? "convertigo" : "";
    }
    return raw === "convertigo" || raw === "gateway" || raw === "convertigo-gateway" ? "convertigo" : "mistral";
  }

  function isConvertigoGatewayProfile(options) {
    return resolveVibeProfile(options) === "convertigo";
  }

  function withVibeProfile(options, profile) {
    var copy = {};
    for (var key in (options || {})) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        copy[key] = options[key];
      }
    }
    copy.vibeProfile = profile;
    if (profile === "convertigo" && normalizeProvider(copy.provider || "vibe") === "convertigo") {
      copy.provider = "vibe";
    }
    return copy;
  }

  // The operator may point the agents at another gateway (staging, a test double): global symbol agentbridge.gateway.url,
  // an https URL, or http on this machine only (loopback, Docker's host.docker.internal). Anything else is ignored.
  var CONVERTIGO_LLM_GATEWAY_URL_SYMBOL = "agentbridge.gateway.url";

  function configuredGatewayUrl() {
    var value = "";
    try { value = trim(Engine.theApp.databaseObjectsManager.symbolsGetValue(CONVERTIGO_LLM_GATEWAY_URL_SYMBOL)); } catch (_ignoreNoGatewaySymbol) {}
    if (!value.length) {
      return "";
    }
    var https = /^https:\/\/[^\s\/?#@]+(\/[^\s?#]*)?$/.test(value);
    var localHttp = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\]|host\.docker\.internal)(:\d{1,5})?(\/[^\s?#]*)?$/.test(value);
    return https || localHttp ? value : "";
  }

  // The gateway key of the server, set or rotated from the Convertigo console by an administrator who cannot reach the
  // server's files: the global symbol agentbridge.gateway.apikey.secret (the .secret suffix makes the console cipher
  // it; the engine gives it back clear). Set, it wins over an explicit option and over the key file
  // (agents/convertigo/llm-api-key), and every Vibe home takes it at its next start (syncConvertigoGatewayKey). Empty,
  // the key file decides as before. Per-user keys (userGatewayKeysOn) never read it. Its value is never logged, written
  // to a diagnostic, an error or an answer: messages name the symbol only.
  var CONVERTIGO_LLM_API_KEY_SYMBOL = "agentbridge.gateway.apikey.secret";
  // a gateway key is one token: anything else (spaces, a line break that would add a line to a home .env) is refused
  var CONVERTIGO_LLM_API_KEY_SYMBOL_PATTERN = /^[A-Za-z0-9._~+\/=:-]{8,512}$/;

  // {set: false} without the symbol; {set: true, key} with it, key "" when its value cannot be a key: the agent then
  // has no key (the administrator meant this symbol, never an older key from the file)
  function configuredGatewayApiKey() {
    var value = "";
    try { value = trim(Engine.theApp.databaseObjectsManager.symbolsGetValue(CONVERTIGO_LLM_API_KEY_SYMBOL)); } catch (_ignoreNoKeySymbol) {}
    if (!value.length) {
      return { set: false, key: "" };
    }
    return { set: true, key: CONVERTIGO_LLM_API_KEY_SYMBOL_PATTERN.test(value) ? value : "" };
  }

  function convertigoGatewayUrl(options) {
    var url = trim(options && (options.llmGatewayUrl || options.gatewayUrl)) || configuredGatewayUrl() || CONVERTIGO_LLM_GATEWAY_URL;
    return url.replace(/\/+$/, "");
  }

  function convertigoGatewayModel(options) {
    return trim(options && (options.llmGatewayModel || options.gatewayModel)) || CONVERTIGO_LLM_GATEWAY_MODEL;
  }

  function convertigoGatewayThinking(options) {
    var value = trim(options && (options.llmGatewayThinking || options.gatewayThinking)).toLowerCase();
    if (value === "off" || value === "none" || value === "false") {
      return "";
    }
    if (value === "low" || value === "medium" || value === "high") {
      return value;
    }
    return CONVERTIGO_LLM_GATEWAY_THINKING === "off" ? "" : CONVERTIGO_LLM_GATEWAY_THINKING;
  }

  // The Convertigo mode offers whatever the gateway exposes to the user's key (GET /models),
  // so declaring or retiring a model in LiteLLM needs no Bridge release. Aliases drop the
  // upstream provider path and the vendor prefix: mistral/zai-glm-5-3 -> glm-5-3.
  var CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS = 5 * 60 * 1000;
  var CONVERTIGO_LLM_GATEWAY_DEFAULT_MODEL_SYMBOL = "agentbridge.gateway.default_model";

  function gatewayModelAlias(name) {
    var text = trim(name);
    var slash = text.lastIndexOf("/");
    if (slash >= 0) {
      text = text.substring(slash + 1);
    }
    text = text.replace(/^zai-/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    return text.length ? text : CONVERTIGO_LLM_GATEWAY_ALIAS;
  }

  // A model of Anthropic on the gateway (its name without the upstream path starts with claude-: anthropic/claude-sonnet-5-5)
  // runs with the Claude harness, never Vibe: Claude Code on the gateway's /v1/messages (agent_bridge_claude.js,
  // claudeGatewayModel), on the key of the Convertigo agent. Which keys see such a model is the gateway's business, key by
  // key or team by team: nothing here opens or closes one. Its efforts are Claude Code's (--effort), never probed through
  // the chat completions of Vibe's backend.
  var CONVERTIGO_CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"];
  var CONVERTIGO_CLAUDE_DEFAULT_EFFORT = "medium";

  function gatewayClaudeModel(name) {
    var text = trim(name);
    return text.indexOf("/") > 0 && /^claude-/i.test(gatewayModelAlias(text));
  }

  function compareGatewayModelNames(left, right) {
    // Newest first: numeric chunks compare as numbers, so glm-5-10 sorts before glm-5-3.
    var a = gatewayModelAlias(left).split(/(\d+)/), b = gatewayModelAlias(right).split(/(\d+)/);
    for (var i = 0; i < Math.max(a.length, b.length); i++) {
      var x = a[i] === undefined ? "" : a[i], y = b[i] === undefined ? "" : b[i];
      if (x === y) { continue; }
      if (/^\d+$/.test(x) && /^\d+$/.test(y)) { return Number(y) - Number(x); }
      return x < y ? -1 : 1;
    }
    return 0;
  }

  function normalizeGatewayModelIds(value) {
    var list = value;
    if (list && typeof list === "object" && !Array.isArray(list)) { list = String(list); }
    if (typeof list === "string") { list = list.split(/[\s,;]+/); }
    if (!Array.isArray(list)) { return []; }
    var seen = {}, names = [];
    for (var i = 0; i < list.length; i++) {
      var name = trim(list[i]);
      if (name.length && !seen[name] && /^[A-Za-z0-9._\/:-]+$/.test(name)) {
        seen[name] = true;
        names.push(name);
      }
    }
    return names.sort(compareGatewayModelNames);
  }

  function convertigoGatewayApiKey(options, vibeHome) {
    // per-user keys: the user's key from its handle, else none (never the key file, a home .env or a raw option)
    if (userGatewayKeysOn(options)) { return userGatewayCredential(options).key; }
    // the server's symbol, when set, before an explicit option and the key file
    var symbol = configuredGatewayApiKey();
    if (symbol.set) { return symbol.key; }
    var explicit = trim(options && (options.gatewayApiKey || options.llmGatewayApiKey));
    if (explicit.length) { return explicit; }
    return resolveConvertigoGatewayKey(options, vibeHome).key;
  }

  function convertigoGatewayModelsCacheFile(options) {
    try {
      var keyFile = convertigoGatewayKeyFile(options);
      return keyFile === null ? null : new File(keyFile.getParentFile(), "gateway-models.json");
    } catch (_ignoreGatewayCacheFile) {
      return null;
    }
  }

  function readConvertigoGatewayModelsCache(options) {
    try {
      var file = convertigoGatewayModelsCacheFile(options);
      if (file === null || !file.isFile()) { return null; }
      var cached = JSON.parse(readTextFile(file));
      if (trim(cached.url) !== convertigoGatewayUrl(options)) { return null; }
      var names = normalizeGatewayModelIds(cached.models);
      return names.length ? { models: names, at: Number(cached.at) || 0, listAt: Number(cached.listAt) || 0, keySha: trim(cached.keySha), efforts: cached.efforts && typeof cached.efforts === "object" ? cached.efforts : {},
        effortsAt: cached.effortsAt && typeof cached.effortsAt === "object" ? cached.effortsAt : {},
        refused: cached.refused && typeof cached.refused === "object" ? cached.refused : {} } : null;
    } catch (_ignoreGatewayCacheRead) {
      return null;
    }
  }

  // gateway-models.json, one file for the whole server: the listed models, when the list was read in full (at, with
  // the effort probes) and last read at all (listAt), the efforts of each listed model, and the models the provider
  // refused (refused: name -> when), each kept for the listed models only.
  function writeConvertigoGatewayModelsCache(options, record) {
    var file = convertigoGatewayModelsCacheFile(options);
    if (file === null) { return; }
    var keep = function (map) {
      var kept = {};
      for (var i = 0; map && i < record.models.length; i++) {
        if (Object.prototype.hasOwnProperty.call(map, record.models[i])) { kept[record.models[i]] = map[record.models[i]]; }
      }
      return kept;
    };
    ensureDirectory(file.getParentFile());
    writeTextFile(file, JSON.stringify({ url: convertigoGatewayUrl(options), at: record.at, listAt: record.listAt || record.at, keySha: record.keySha || "",
      models: record.models, efforts: keep(record.efforts), effortsAt: keep(record.effortsAt), refused: keep(record.refused) }));
  }

  var convertigoGatewayKeyRejected = false;
  // The last /models answer of the gateway that the network gave instead of the gateway (gatewayAccessVerdict
  // "blocked"): {status, host}, else null. The settings show it (blockedGatewayAuthentication) instead of a refused key.
  var convertigoGatewayBlocked = null;

  // Who refused a request to the Convertigo gateway: "rejected" (the key), "blocked" (the network in front of the
  // gateway) or "" (not a refusal). The gateway is LiteLLM. It refuses a key with HTTP 401 and the JSON body
  // {"error": {"message", "type", "param", "code"}}: llm.convertigo.com, 13/12, an invalid "sk-" key answers 401
  // {"error":{"message":"Authentication Error, Invalid API key provided.","type":"token_not_found_in_db","param":"key",
  // "code":"401"}} on /models and /chat/completions, another key 401 auth_error; and a model its key does not hold with
  // 403 and the same shape (team_model_access_denied). A proxy that decrypts HTTPS or an application firewall in front of
  // it answers 403 with its own page (HTML, empty, or another JSON), a proxy that asks for authentication 407: the key is
  // not at fault then. Until 13/12 every 401 or 403 read as a refused key, and the user looked for a wrong key while a
  // proxy blocked llm.convertigo.com.
  function gatewayAccessVerdict(status, bodyText) {
    status = Number(status) || 0;
    if (status === 401) { return "rejected"; }
    if (status === 403) { return liteLlmErrorBody(bodyText) ? "rejected" : "blocked"; }
    if (status === 407) { return "blocked"; }
    return "";
  }

  // A LiteLLM error body: a JSON object whose error is an object with a message or a type.
  function liteLlmErrorBody(bodyText) {
    try {
      var parsed = JSON.parse(String(bodyText || ""));
      var error = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed.error : null;
      return !!error && typeof error === "object" && !Array.isArray(error)
        && (typeof error.message === "string" || typeof error.type === "string");
    } catch (_notLiteLlmJson) {
      return false;
    }
  }

  // What the body of a refusal looked like, for the engine log, never the body itself: json, html, empty or other.
  function gatewayBodyKind(contentType, bodyText) {
    var text = trim(bodyText);
    if (!text.length) { return "empty"; }
    if (text.charAt(0) === "<" || /html/i.test(String(contentType || ""))) { return "html"; }
    try { JSON.parse(text); return "json"; } catch (_notJsonBody) {}
    return "other";
  }

  // The media type of a response, without its parameters and only with the characters a media type has.
  function gatewayContentTypeName(contentType) {
    var name = trim(String(contentType || "").split(";")[0]).toLowerCase();
    return /^[a-z0-9.+\/-]{1,80}$/.test(name) ? name : (name.length ? "unknown" : "none");
  }

  // The host of the gateway, the only part of its url a message names.
  function convertigoGatewayHost(options) {
    var match = /^https?:\/\/([^\/:?#@]+)/i.exec(convertigoGatewayUrl(options));
    return match ? match[1].toLowerCase() : "llm.convertigo.com";
  }

  // The status a proxy refused the tunnel (CONNECT) to an https gateway with, else 0. The engine's HTTP client then
  // throws TunnelRefusedException ("CONNECT refused by proxy: HTTP/1.1 403 Forbidden") and gives no response.
  function gatewayTunnelRefusalStatus(error) {
    try {
      var cause = error && error.javaException ? error.javaException : error;
      for (var depth = 0; cause && depth < 6; depth++) {
        var className = "";
        try { className = String(cause.getClass().getName()); } catch (_noJavaClass) {}
        if (/TunnelRefusedException$/.test(className)) {
          try {
            var status = Number(cause.getResponse().getStatusLine().getStatusCode()) || 0;
            if (status > 0) { return status; }
          } catch (_noTunnelResponse) {}
        }
        var text = /CONNECT refused by proxy:\s*HTTP\/[0-9.]+\s+([0-9]{3})/.exec(String(cause && cause.getMessage ? cause.getMessage() : cause));
        if (text) { return Number(text[1]); }
        cause = cause && typeof cause.getCause === "function" ? cause.getCause() : null;
      }
    } catch (_ignoreTunnelStatus) {}
    return 0;
  }

  // The panel's text for a gateway the network did not let through: the HTTP status and the gateway's host only,
  // never a header, a body or the url.
  function convertigoGatewayBlockedMessage(status, host) {
    return Number(status) === 407
      ? "The Convertigo gateway could not be reached through the network (HTTP 407: the proxy asks for authentication). Check the proxy settings of the Convertigo engine and that the proxy allows " + host + "."
      : "The Convertigo gateway could not be reached through the network (HTTP " + status + " from a proxy or firewall). Check that the proxy allows " + host + ".";
  }

  // An answer of the gateway's /models, for the settings and the engine log: the key refused, the network in the way,
  // or neither. tunnel: the proxy refused the CONNECT. A per-user key that the gateway refuses is not the key file's
  // fault, and a per-user key mode keeps its own state: the log says which case it was, the settings do not change.
  function noteConvertigoGatewayAccess(options, status, contentType, bodyText, tunnel) {
    var verdict = tunnel === true ? "blocked" : gatewayAccessVerdict(status, bodyText);
    var perUser = userGatewayKeysOn(options);
    var host = convertigoGatewayHost(options);
    convertigoGatewayKeyRejected = verdict === "rejected" && !perUser;
    convertigoGatewayBlocked = verdict === "blocked" && !perUser ? { status: Number(status) || 0, host: host } : null;
    var seen = tunnel === true ? "the proxy refused the tunnel" : gatewayContentTypeName(contentType) + ", " + gatewayBodyKind(contentType, bodyText) + " body";
    try {
      if (verdict === "rejected") {
        log.warn("The Convertigo gateway rejected the " + (perUser ? "user's" : "agent") + " key (HTTP " + status + ", " + seen + ")." +
          (perUser ? "" : " Check " + convertigoGatewayKeySourceName(options)));
      } else if (verdict === "blocked") {
        log.warn("The Convertigo gateway " + host + " was not reached: HTTP " + status + " came from the network (" + seen +
          "), not from the gateway. A proxy or firewall blocks it; the agent key was not checked.");
      }
    } catch (_ignoreGatewayAccessLog) {}
    return verdict;
  }

  // One GET of the gateway's /models: {status, contentType, body} when it answered, {tunnelStatus} when a proxy refused
  // the tunnel, {error} when it could not be read.
  function readConvertigoGatewayModels(options, apiKey, timeouts) {
    var response = null, stream = null;
    try {
      var url = convertigoGatewayUrl(options) + "/models";
      var get = new Packages.org.apache.http.client.methods.HttpGet(url);
      get.setHeader("Accept", "application/json");
      get.setHeader("Authorization", "Bearer " + apiKey);
      var requestConfig = Packages.org.apache.http.client.config.RequestConfig.custom()
        .setConnectTimeout(settingsProbeTimeout(timeouts ? timeouts.connect : 4000)).setSocketTimeout(settingsProbeTimeout(timeouts ? timeouts.socket : 6000))
        .setConnectionRequestTimeout(settingsProbeTimeout(timeouts ? timeouts.connect : 4000)).setRedirectsEnabled(false);
      configureHttpRequestProxy(get, requestConfig, url);
      get.setConfig(requestConfig.build());
      response = Engine.theApp.httpClient4.execute(get);
      var status = Number(response.getStatusLine().getStatusCode());
      var entity = response.getEntity();
      var contentType = "";
      try {
        var header = entity === null || typeof entity.getContentType !== "function" ? null : entity.getContentType();
        contentType = header === null || typeof header === "undefined" ? "" : String(header.getValue());
      } catch (_ignoreGatewayContentType) {}
      stream = entity === null ? null : entity.getContent();
      var body = stream === null ? "" : String(new java.lang.String(stream.readAllBytes(), "UTF-8"));
      return { status: status, contentType: contentType, body: body };
    } catch (gatewayError) {
      var tunnelStatus = gatewayTunnelRefusalStatus(gatewayError);
      return tunnelStatus > 0 ? { tunnelStatus: tunnelStatus } : { error: gatewayError };
    } finally {
      try { if (stream !== null) stream.close(); } catch (_ignoreGatewayStreamClose) {}
      try { if (response !== null) response.close(); } catch (_ignoreGatewayResponseClose) {}
    }
  }

  // timeouts: {connect, socket} in ms (a presence read's shorter ones), else the settings read's
  function fetchConvertigoGatewayModelIds(options, apiKey, timeouts) {
    var answer = readConvertigoGatewayModels(options, apiKey, timeouts);
    if (answer.tunnelStatus) {
      noteConvertigoGatewayAccess(options, answer.tunnelStatus, "", "", true);
      return [];
    }
    if (answer.error) {
      try { log.warn("Unable to list the Convertigo gateway models: " + String(answer.error)); } catch (_ignoreGatewayModelsLog) {}
      return [];
    }
    noteConvertigoGatewayAccess(options, answer.status, answer.contentType, answer.body, false);
    if (answer.status !== 200) { return []; }
    try {
      var data = JSON.parse(answer.body).data || [];
      var ids = [];
      for (var i = 0; i < data.length; i++) { ids.push(data[i] && data[i].id); }
      return normalizeGatewayModelIds(ids);
    } catch (_ignoreGatewayModels) {
      try { log.warn("Unable to list the Convertigo gateway models: " + String(_ignoreGatewayModels)); } catch (_ignoreGatewayModelsBodyLog) {}
      return [];
    }
  }

  // Accepted reasoning_effort values differ per model (GLM 5.2 takes medium, GLM 5.3 does not)
  // and the gateway does not publish them, so new models are probed with one-token requests.
  // Empty results are retried after cache expiry; an explicit refresh rechecks the models whose efforts were probed more
  // than GATEWAY_EFFORTS_REPROBE_MS ago (effortsAt in gateway-models.json). Rechecking every model on each refresh took
  // 3 models x 4 efforts one-token requests, twice per settings read (the provider, then the config of the settings
  // Vibe): 29 s of the 62 s an administrator waited on test-nocode (16/11).
  var GATEWAY_REASONING_EFFORTS = ["low", "medium", "high", "max"];
  var GATEWAY_EFFORTS_REPROBE_MS = 24 * 60 * 60 * 1000;

  // A model the gateway lists but does not give to its key. Mistral answers HTTP 403 {"type": "tier_not_allowed",
  // "code": "1910", "message": "This model is not available in your subscription tier"} for a model outside the
  // account's tier (test-nocode, 2026-12-08: an effort probe and a Vibe 3.1.5 turn); LiteLLM passes that body on in its
  // message, and Vibe 3.1 reports any 403 as "The model provider refused this request: <the body>". LiteLLM refuses a
  // model the key does not hold with key_model_access_denied, and the Convertigo gateway a model its key's team does not
  // hold with HTTP 403 team_model_access_denied, "The requested model '<name>' is not available for this API key" (the
  // bench key on DeepSeek, 2026-12-09). /models still lists a model the provider refuses, so every
  // turn on it failed: it goes into refused of gateway-models.json, out of the offer, until a full read of the list
  // probes it again and the gateway takes it (convertigoGatewayModelNames, noteGatewayModelRefusal).
  var GATEWAY_MODEL_REFUSED = "refused";
  var GATEWAY_MODEL_REFUSAL_PATTERN = /tier_not_allowed|not available in your subscription tier|key_model_access_denied|team_model_access_denied|is not available for this API key|not allowed to access model|model_not_found|does not have access to (?:the )?model/i;

  function gatewayModelRefusal(value) {
    var text = gatewayErrorTexts(value, 0, []).join("\n");
    return text.length > 0 && GATEWAY_MODEL_REFUSAL_PATTERN.test(text);
  }

  // The listed models but those the provider refused; all of them when it refused every one.
  function offeredGatewayModels(known) {
    var offered = [];
    for (var i = 0; i < known.models.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(known.refused || {}, known.models[i])) { offered.push(known.models[i]); }
    }
    return offered.length ? offered : known.models;
  }

  // A presence read (runtimePresenceOnly: a panel start, a conversation created) must stay fast: no settings Vibe and
  // no effort probe. It served the cached list whatever its age, so a model added to or removed from the gateway's key
  // reached the users only through the refresh button, a sign-in or a key change (test-nocode, 2026-12-08: a model
  // taken off the key stayed offered to every user until someone refreshed). When the list is older than
  // CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS, a presence read now reads /models again, the list only, with short
  // timeouts: a new model has no efforts until a full read probes it (a full read probes the new models only, as
  // before); a gateway that does not answer leaves the cached list; either way listAt makes the next presence reads
  // wait the same delay again. Without a usable list (none yet on a new server, or one read on another gateway when the
  // symbol agentbridge.gateway.url changed) it offered the default model only, with the levels of the Vibe catalog: the
  // panel showed one model and a level its turn did not run at (11/12). It now reads /models once the same way, writes
  // the list with at 0 (no full read yet: the next one probes the efforts), and remembers a gateway that did not answer
  // so that each panel start does not wait on it again before the delay.
  var GATEWAY_MODELS_PRESENCE_TIMEOUTS = { connect: 1500, socket: 2500 };
  var gatewayPresenceListAttempts = {};

  function forgetGatewayPresenceListAttempts() {
    gatewayPresenceListAttempts = {};
  }

  // No usable list for this gateway: its models read once, the list only, with the short timeouts. null when the gateway
  // gives none (no key, no answer, an empty list): the default model stays offered, and the gateway is not asked again
  // before the delay.
  function firstGatewayModelList(options, vibeHome) {
    var url = convertigoGatewayUrl(options);
    var tried = Number(gatewayPresenceListAttempts[url]) || 0;
    if (tried > 0 && now() - tried < CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS) {
      return null;
    }
    gatewayPresenceListAttempts[url] = now();
    var apiKey = "";
    try { apiKey = convertigoGatewayApiKey(options, vibeHome); } catch (_ignoreFirstListKey) {}
    if (!apiKey.length) { return null; }
    var fetched = fetchConvertigoGatewayModelIds(options, apiKey, GATEWAY_MODELS_PRESENCE_TIMEOUTS);
    if (!fetched.length) { return null; }
    var known = { at: 0, listAt: now(), keySha: "", models: fetched, efforts: {}, effortsAt: {}, refused: {} };
    try { writeConvertigoGatewayModelsCache(options, known); } catch (_ignoreFirstListWrite) {}
    return known;
  }

  function refreshedGatewayModelList(options, vibeHome, cached) {
    if (boolValue(options.dryRun, false)) {
      return cached;
    }
    if (cached === null) {
      return firstGatewayModelList(options, vibeHome);
    }
    if (now() - Math.max(Number(cached.at) || 0, Number(cached.listAt) || 0) < CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS) {
      return cached;
    }
    var apiKey = "";
    try { apiKey = convertigoGatewayApiKey(options, vibeHome); } catch (_ignorePresenceKey) {}
    if (!apiKey.length) { return cached; }
    var fetched = fetchConvertigoGatewayModelIds(options, apiKey, GATEWAY_MODELS_PRESENCE_TIMEOUTS);
    var known = { at: cached.at, listAt: now(), keySha: cached.keySha, models: fetched.length ? fetched : cached.models,
      efforts: cached.efforts, effortsAt: cached.effortsAt, refused: cached.refused };
    try { writeConvertigoGatewayModelsCache(options, known); } catch (_ignorePresenceWrite) {}
    return known;
  }

  // One JSON POST to the gateway's chat completions through the engine's HTTP client and its proxy settings, as the
  // model list (fetchConvertigoGatewayModelIds): {status, text}, or null when it could not be sent or read.
  function postGatewayChatCompletion(options, apiKey, payload, readTimeoutMs) {
    var response = null, stream = null;
    try {
      var url = convertigoGatewayUrl(options) + "/chat/completions";
      var post = new Packages.org.apache.http.client.methods.HttpPost(url);
      post.setHeader("Accept", "application/json");
      post.setHeader("Authorization", "Bearer " + apiKey);
      post.setEntity(new Packages.org.apache.http.entity.StringEntity(JSON.stringify(payload),
        Packages.org.apache.http.entity.ContentType.APPLICATION_JSON));
      var requestConfig = Packages.org.apache.http.client.config.RequestConfig.custom()
        .setConnectTimeout(settingsProbeTimeout(4000)).setSocketTimeout(settingsProbeTimeout(readTimeoutMs)).setConnectionRequestTimeout(settingsProbeTimeout(4000)).setRedirectsEnabled(false);
      configureHttpRequestProxy(post, requestConfig, url);
      post.setConfig(requestConfig.build());
      response = Engine.theApp.httpClient4.execute(post);
      var status = Number(response.getStatusLine().getStatusCode());
      var entity = response.getEntity();
      stream = entity === null ? null : entity.getContent();
      var text = stream === null ? "" : String(new java.lang.String(stream.readAllBytes(), "UTF-8"));
      return { status: status, text: text };
    } catch (_ignoreGatewayPost) {
      return null;
    } finally {
      try { if (stream !== null) stream.close(); } catch (_ignoreGatewayPostStreamClose) {}
      try { if (response !== null) response.close(); } catch (_ignoreGatewayPostResponseClose) {}
    }
  }

  // state (one per model and probe run) keeps the answer to the same request without reasoning_effort.
  function probeGatewayModelEffort(options, apiKey, name, effort, state) {
    var answer = postGatewayChatCompletion(options, apiKey,
      { model: name, messages: [{ role: "user", content: "ok" }], max_tokens: 1, stream: false, reasoning_effort: effort }, 20000);
    if (answer === null) { return "unknown"; }
    if (answer.status === 200) { return "yes"; }
    // a used-up budget refuses every probe the same way: no further one (convertigoGatewayModelNames). Read before the
    // 400/422 cases: LiteLLM answers a budget refusal with 422 from 1.104 on (429 before).
    if (gatewayBudgetRefusalAnswer(answer) !== null) { return "budget"; }
    if ((answer.status === 400 || answer.status === 422) && /reasoning_effort|thinking_level/i.test(answer.text)) { return "no"; }
    // A server that refuses the parameter without naming it (another OpenAI-compatible server than LiteLLM: a strict
    // schema, a proxy in front of vLLM): the same request without reasoning_effort decides. Taken, the level is refused;
    // the model then runs at its own default instead of the turn failing on a level it cannot take. Sent once per model.
    if (answer.status === 400 || answer.status === 422) {
      state = state || {};
      if (state.plain === undefined) {
        var plain = postGatewayChatCompletion(options, apiKey,
          { model: name, messages: [{ role: "user", content: "ok" }], max_tokens: 1, stream: false }, 20000);
        state.plain = plain === null ? 0 : plain.status;
      }
      if (state.plain === 200) { return "no"; }
    }
    // the provider behind the gateway does not give this model to the gateway's key (convertigoGatewayModelNames)
    if (gatewayModelRefusal(answer.text)) { return "refused"; }
    return "unknown";
  }

  // The budget error of a gateway answer, or null: a 4xx whose body is a LiteLLM budget refusal (429 on 1.99.1, 422 from
  // 1.104 on; the type decides). An RPM/TPM limit or an upstream 429 is not one.
  function gatewayBudgetRefusalAnswer(answer) {
    if (!answer || !(Number(answer.status) >= 400 && Number(answer.status) < 500)) { return null; }
    return gatewayBudgetError(answer.text);
  }

  // A request the gateway refuses before any model call when a budget is used up (else one output token): the budget
  // error, or null. For a runtime that retries every 429 without reading its body (Claude Code's api_retry).
  function probeGatewayBudget(options, apiKey, model) {
    var answer = postGatewayChatCompletion(options, apiKey,
      { model: model, messages: [{ role: "user", content: "ok" }], max_tokens: 1, stream: false }, 8000);
    return gatewayBudgetRefusalAnswer(answer);
  }

  function probeGatewayModelEfforts(options, apiKey, name) {
    var supported = [];
    var state = {};
    for (var i = 0; i < GATEWAY_REASONING_EFFORTS.length; i++) {
      var answer = probeGatewayModelEffort(options, apiKey, name, GATEWAY_REASONING_EFFORTS[i], state);
      if (answer === "budget" && options) { options.gatewayBudgetRefused = true; }
      if (answer === "refused") { return GATEWAY_MODEL_REFUSED; }
      if (answer === "unknown" || answer === "budget") { return null; }
      if (answer === "yes") { supported.push(GATEWAY_REASONING_EFFORTS[i]); }
    }
    return supported;
  }

  function normalizeGatewayEfforts(value) {
    if (typeof value === "string") { value = value.split(/[\s,;]+/); }
    if (!Array.isArray(value)) { return null; }
    var levels = [];
    for (var i = 0; i < GATEWAY_REASONING_EFFORTS.length; i++) {
      if (value.indexOf(GATEWAY_REASONING_EFFORTS[i]) >= 0) { levels.push(GATEWAY_REASONING_EFFORTS[i]); }
    }
    return levels;
  }

  // null: not probed yet; []: the model takes no reasoning_effort at all, which a reasoning: false setting says too
  // (agentbridge.gateway.models).
  function convertigoGatewayModelEfforts(options, name) {
    if (gatewayModelSettingValue(name, "reasoning") === false) { return []; }
    var explicit = options && options.gatewayModelEfforts;
    if (explicit && typeof explicit === "object" && Object.prototype.hasOwnProperty.call(explicit, name)) {
      return normalizeGatewayEfforts(explicit[name]);
    }
    var cached = readConvertigoGatewayModelsCache(options || {});
    return cached !== null && Object.prototype.hasOwnProperty.call(cached.efforts, name) ? normalizeGatewayEfforts(cached.efforts[name]) : null;
  }

  function gatewayEffortsForAlias(options, alias) {
    alias = trim(alias);
    var explicit = options && options.gatewayModelEfforts;
    var names = [];
    if (explicit && typeof explicit === "object") { for (var key in explicit) { names.push(key); } }
    var cached = readConvertigoGatewayModelsCache(options || {});
    if (cached !== null) { names = names.concat(cached.models); }
    for (var i = 0; i < names.length; i++) {
      if (names[i] === alias || gatewayModelAlias(names[i]) === alias) { return convertigoGatewayModelEfforts(options, names[i]); }
    }
    return null;
  }

  function gatewayEffortFor(requested, supported) {
    requested = trim(requested).toLowerCase();
    if (!requested.length || requested === "off" || requested === "none") { return ""; }
    if (supported === null) { return requested === "medium" ? "high" : requested; }
    if (!supported.length) { return ""; }
    if (supported.indexOf(requested) >= 0) { return requested; }
    // Closest accepted level, preferring the stronger one: medium becomes high on GLM 5.3.
    var rank = GATEWAY_REASONING_EFFORTS.indexOf(requested);
    for (var up = rank + 1; rank >= 0 && up < GATEWAY_REASONING_EFFORTS.length; up++) {
      if (supported.indexOf(GATEWAY_REASONING_EFFORTS[up]) >= 0) { return GATEWAY_REASONING_EFFORTS[up]; }
    }
    return supported[supported.length - 1];
  }

  // The Vibe session option `thinking`, weakest first. It is NOT the provider reasoning_effort.
  var VIBE_THINKING_LEVELS = ["off", "low", "medium", "high", "max"];
  // Vibe's native Mistral backend (`backend = "mistral"`) rewrites its thinking level before
  // calling the API: the official `mistralai` SDK types reasoning_effort as Literal["none","high"],
  // so `low` becomes the provider value "none", which GLM models refuse, and `medium`/`high`/`max`
  // all collapse onto "high". The generic OpenAI-style backend (`backend = "generic"`, used by the
  // Convertigo gateway profile and, since the `mistral-direct` provider, by the managed GLM presets
  // of the Vibe profile) forwards the level verbatim and drops it on `off`.
  var VIBE_MISTRAL_THINKING_EFFORT = { off: "", low: "none", medium: "high", high: "high", max: "high" };
  var VIBE_DEFAULT_THINKING = "high";

  // The reasoning_effort a Vibe session with this thinking level really sends to the provider.
  // "" means: no reasoning_effort at all.
  function vibeThinkingEffort(level, genericBackend) {
    level = trim(level).toLowerCase();
    if (!level.length || level === "off" || level === "none") { return ""; }
    if (genericBackend) { return level; }
    return Object.prototype.hasOwnProperty.call(VIBE_MISTRAL_THINKING_EFFORT, level) ? VIBE_MISTRAL_THINKING_EFFORT[level] : "";
  }

  // An agent always needs thinking: a level that turns reasoning off is never offered, whatever
  // the provider or the backend. `off` (and the `none` spelling) stays in VIBE_THINKING_LEVELS
  // only as a rank, so a session that arrives on it is clamped up to the weakest offered level.
  function reasoningLevelDisablesThinking(level) {
    var id = trim(level).toLowerCase();
    return !id.length || id === "off" || id === "none";
  }

  // Drops the "off"/"none" entries of an offered {id,label,description} level list.
  function offeredReasoningLevels(levels) {
    var kept = [];
    for (var i = 0; levels && i < levels.length; i++) {
      if (!reasoningLevelDisablesThinking(levels[i] && levels[i].id)) { kept.push(levels[i]); }
    }
    return kept;
  }

  function reasoningLevelIds(levels) {
    var ids = [];
    for (var i = 0; levels && i < levels.length; i++) {
      ids.push(trim(levels[i] && levels[i].id).toLowerCase());
    }
    return ids;
  }

  // The thinking levels a session may take for a model whose provider accepts `accepted`
  // (null: unknown, []: the model takes no reasoning_effort at all). A level whose provider value
  // the model refuses is never offered, and neither is a level that sends no effort at all.
  function vibeThinkingLevelsFor(accepted, genericBackend) {
    if (accepted === null || typeof accepted === "undefined") { return null; }
    var levels = [];
    for (var i = 0; i < VIBE_THINKING_LEVELS.length; i++) {
      var level = VIBE_THINKING_LEVELS[i];
      if (reasoningLevelDisablesThinking(level)) { continue; }
      var effort = vibeThinkingEffort(level, genericBackend);
      if (effort.length && accepted.indexOf(effort) >= 0 && levels.indexOf(level) < 0) {
        levels.push(level);
      }
    }
    return levels;
  }

  // Clamp any request (including "off", empty or unknown) onto a level the model really takes,
  // preferring the closest stronger one, then the closest weaker one.
  function vibeThinkingFor(requested, levels) {
    requested = trim(requested).toLowerCase();
    if (levels === null || typeof levels === "undefined") { return requested; }
    if (!levels.length) { return ""; }
    // An unknown or empty ask is treated as the default level.
    if (VIBE_THINKING_LEVELS.indexOf(requested) < 0) { requested = VIBE_DEFAULT_THINKING; }
    if (levels.indexOf(requested) >= 0) { return requested; }
    var rank = VIBE_THINKING_LEVELS.indexOf(requested);
    for (var up = rank + 1; up < VIBE_THINKING_LEVELS.length; up++) {
      if (levels.indexOf(VIBE_THINKING_LEVELS[up]) >= 0) { return VIBE_THINKING_LEVELS[up]; }
    }
    for (var down = rank - 1; down >= 0; down--) {
      if (levels.indexOf(VIBE_THINKING_LEVELS[down]) >= 0) { return VIBE_THINKING_LEVELS[down]; }
    }
    return levels[0];
  }

  // The level a model starts on when nothing was chosen: the configured preference when the model
  // takes it, the closest accepted one otherwise.
  function vibeDefaultThinkingFor(levels, preferred) {
    preferred = trim(preferred).toLowerCase();
    if (reasoningLevelDisablesThinking(preferred)) { preferred = VIBE_DEFAULT_THINKING; }
    var resolved = vibeThinkingFor(preferred, levels);
    // An empty level list means the model takes no reasoning_effort at all: nothing to send.
    if (levels && !levels.length) { return resolved; }
    // `levels` may be null (unknown) or carry a stale "off": never hand one back.
    return reasoningLevelDisablesThinking(resolved) ? VIBE_DEFAULT_THINKING : resolved;
  }

  // Whether the reasoning_effort of this model is forwarded verbatim. True for every model of the
  // Convertigo gateway profile, and, on the Vibe profile, for the managed GLM presets: they are
  // declared on the `mistral-direct` provider (`backend = "generic"`) instead of Vibe's native
  // Mistral backend, so they really take the levels the model advertises. Anything else on the
  // Vibe profile still goes through `backend = "mistral"` and its two-value mapping.
  function vibeModelUsesGenericBackend(alias, convertigoMode) {
    if (convertigoMode === true) { return true; }
    var preset = managedVibeGlmPreset(alias);
    return preset !== null && preset.genericBackend === true;
  }

  // Managed config changes rewrite existing homes and restart resident sessions.
  // telemetry-off: every generated config.toml has enable_telemetry = false. Vibe 3.2.2's vibe-acp opens a connection to
  // Mistral's crash reports (Sentry, o4507101628137472.ingest.de.sentry.io) as it starts: seen through a refusing proxy on
  // 09/12, where 3.1.5 made no call. Crash reports are gated by enable_telemetry (crash_reports_allowed,
  // vibe/core/config/_self_hosted.py), like telemetry events and experiments; with the line the bench saw no call.
  var VIBE_MODEL_CONFIG_REVISION = "gateway-output-cap-v3-stream-timeouts-telemetry-off";
  var VIBE_FIRST_OUTPUT_TIMEOUT = "90.0";
  var VIBE_STREAM_IDLE_TIMEOUT = "120.0";

  // What a No Code session may do besides the Convertigo MCP: agents.tool_policy (agentSandbox() below), files when
  // nothing sets it. Vibe's own shell, file and web tools ran in the engine container with the engine's
  // rights, its cwd the whole workspace (test-nocode, Mistral run: `bash: jq ...` approved by choosePermissionOption).
  // - mcp-only: none of them, but read_file on the tool results Vibe saved in the user's VIBE_HOME and on the files of
  //   the No Code skill (its SKILL.md names drawers next to it);
  // - files: read_file, write_file and edit in the session's own folder (its cwd), read_file on the tool results Vibe
  //   saved in the user's VIBE_HOME and on the No Code skill, no shell, grep, web or subagent;
  // - sandboxed-shell: files and the shell, which reaches the web (Landlock holds the file system, not the network): its
  //   instructions name the Bridge's page reader, sandbox/python/c8o_web_read.py (noCodeWebReadRule);
  // - full: as a Studio session.
  // Vibe 3 (3.0.1 on test-nocode, 3.1.0 too) has no web tool of its own: `web_fetch` and `web_search` of disabled_tools
  // name nothing its runtime offers (checked 16/11 on test-nocode: a vibe-acp 3.0.1 whose config.toml left them on gave
  // the model no web tool, and run_typescript's `tools` held file_system, self and vibe only). Its web search and page
  // reading (web_search, open_url) are Mistral's web_search connector, set up only with a provider of the Mistral
  // backend and its key; the Convertigo gateway does not relay /v1/connectors/*. They stay listed for an older Vibe.
  // Wherever the kernel confines (Landlock), vibe-acp and every process it starts under mcp-only, files and
  // sandboxed-shell run through the helper, confined to the runtime (read only), the user's VIBE_HOME and the
  // session's folder.
  // The config.toml removes the tools a policy leaves out; Vibe's runtime builtins (bash, read_file...) stay in the
  // model's tool list and Vibe refuses to run them (test-nocode: `bash` answered "denied by approval policy"); under mcp-only and
  // files the Bridge also refuses any permission asked for another tool than a Convertigo MCP one. The Studio's own
  // session (user studio) is never limited by these policies (only by its own "Lecture seule", below). Bumped when a
  // policy changes: No Code homes rewrite config.toml, resident No Code sessions restart.
  var VIBE_NOCODE_TOOL_POLICY_REVISION = "v8";
  var VIBE_NOCODE_POLICIES = ["mcp-only", "files", "sandboxed-shell", "full"];
  var VIBE_NOCODE_SHELL_TOOLS = ["bash*", "git_bash*", "powershell*"];
  var VIBE_NOCODE_OTHER_TOOLS = ["grep", "web_fetch", "web_search", "task"];

  // "Lecture seule" of the Tigo panel in a Studio (lib_ConvertigoAssistant js/agent_write_confirm.js): the MCP refuses
  // every write of the agent's managed token (lib_ConvertigoMCP js/studio_write_confirm.js), but the agent's own file
  // and shell tools never reach the MCP. While the Studio is read only, its conversations run without them:
  // - Codex: each turn runs in its read-only sandbox (turn/start sandboxPolicy), no restart;
  // - the provider runtime: --disallowedTools for its file writers and its shell (claudeCommand), restart on a change;
  // - Vibe: disabled_tools in config.toml (vibeToolPolicyLines; its runtime denies a builtin the catalogue lacks, whatever
  //   its permission), restart on a change through toolPolicy.
  // The choice is "user:studio" of lib_ConvertigoAssistant.writeConfirm (context.server), which the Assistant publishes
  // when the user switches and at each message, before it starts and prompts the agent: a switch applies at the next
  // turn, never in the running one (the MCP refuses the writes of that turn at once). A No Code session never runs read
  // only (the Assistant refuses the choice to a No Code user; the MCP keeps "user:studio" to the managed tokens).
  var STUDIO_WRITE_CONFIRM_KEY = "lib_ConvertigoAssistant.writeConfirm";
  var STUDIO_WRITE_CONFIRM_OWNER = "user:studio";
  // a Vibe home's toolPolicy while read only; bumped when the tools it removes change
  var VIBE_STUDIO_READ_ONLY_POLICY = "studio-readonly-v1";
  var VIBE_STUDIO_READ_ONLY_DISABLED_TOOLS = VIBE_NOCODE_SHELL_TOOLS.concat(["write_file", "edit"]);

  // The confinement of the No Code agents. The Bridge carries it: it was engine.util.AgentSandbox of the engine branch
  // hotfix-optims (8.4.7), which nothing but the Bridge used, and a policy that follows the agents had to wait for an
  // engine release. Same contract: describe() and wrap().
  // The policy is the system property convertigo.engine.agents.tool_policy, which wins: the platform sets it (the
  // javaOpts of a cloud server) and the console of the server cannot lift it. Else the global symbol agents.tool_policy,
  // else the engine property of an engine that still has it. auto, nothing or a value no policy has is files.
  // The helper is the static program of this project, sandbox/linux-<arch>/c8o-agent-sandbox (its source, checks and CI
  // beside it), unless the system property convertigo.agent.sandbox.helper names another one, else the one of a Docker
  // image that still ships it. It applies Landlock and no_new_privs, then runs the command, and every process it starts
  // inherits both; `--probe` prints the Landlock version of the kernel (0, a failure or no helper: it cannot confine,
  // and sandboxed-shell is files).
  var AGENT_SANDBOX_POLICY_PROPERTY = "convertigo.engine.agents.tool_policy";
  var AGENT_SANDBOX_POLICY_SYMBOL = "agents.tool_policy";
  var AGENT_SANDBOX_HELPER_PROPERTY = "convertigo.agent.sandbox.helper";
  var AGENT_SANDBOX_IMAGE_HELPER = "/usr/local/bin/c8o-agent-sandbox";
  var AGENT_SANDBOX_PROBE_CACHE = "lib_ConvertigoAgentBridge.sandboxProbe";
  var AGENT_SANDBOX_PROBE_TIMEOUT_MS = 5000;
  // What every confined process reads and runs: the system, neither /usr/local (Tomcat, the engine) nor /workspace. Of
  // /proc, the command's own entries (/proc/self, resolved by the helper to the pid the command keeps) and the
  // system-wide files only: with the whole of /proc, a confined shell read the command line of the engine and the
  // passwords it holds (test-nocode, 23/10). A process space of its own is not an option there: the container refuses
  // to mount another /proc.
  var AGENT_SANDBOX_SYSTEM_READ_ONLY = ["/bin", "/sbin", "/lib", "/lib32", "/lib64", "/usr/bin", "/usr/sbin", "/usr/lib",
    "/usr/lib32", "/usr/lib64", "/usr/libexec", "/usr/share", "/etc", "/sys", "/dev", "/proc/self", "/proc/thread-self",
    "/proc/cpuinfo", "/proc/meminfo", "/proc/stat", "/proc/loadavg", "/proc/uptime", "/proc/version",
    "/proc/filesystems", "/proc/sys"];
  // what every confined process writes besides its folders
  var AGENT_SANDBOX_SYSTEM_READ_WRITE = ["/dev/null"];

  function agentSandboxPolicyName(value) {
    var name = trim(value).toLowerCase();
    if (VIBE_NOCODE_POLICIES.indexOf(name) >= 0) {
      return name;
    }
    if (name.length && name !== "auto") {
      try { log.warn("(lib_ConvertigoAgentBridge) agents.tool_policy=" + value + " names no policy: auto is used"); } catch (_ignoreNoLog) {}
    }
    return "files";
  }

  function agentSandboxConfiguredPolicy() {
    var value = "";
    try { value = trim(System.getProperty(AGENT_SANDBOX_POLICY_PROPERTY)); } catch (_ignoreNoProperty) {}
    if (!value.length) {
      try { value = trim(Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue(AGENT_SANDBOX_POLICY_SYMBOL)); } catch (_ignoreNoSymbol) {}
    }
    if (!value.length) {
      try {
        var properties = Packages.com.twinsoft.convertigo.engine.EnginePropertiesManager;
        value = trim(properties.getProperty(properties.PropertyName.valueOf("AGENTS_TOOL_POLICY")));
      } catch (_ignoreEngineWithoutIt) {}
    }
    return value;
  }

  function isLinuxHost() {
    return /linux/i.test(String(System.getProperty("os.name") || ""));
  }

  function agentSandboxArchitecture() {
    var arch = String(System.getProperty("os.arch") || "").toLowerCase();
    return arch === "amd64" || arch === "x86_64" ? "linux-amd64" : (arch === "aarch64" || arch === "arm64" ? "linux-arm64" : "");
  }

  // The helper of this project for this machine, made executable (a .car or a checkout can lose the bit); null without one.
  function shippedAgentSandboxHelper() {
    var arch = agentSandboxArchitecture();
    var bridgeDir = arch.length ? projectDirectoryByName("lib_ConvertigoAgentBridge") : null;
    if (bridgeDir === null) {
      return null;
    }
    var file = new File(new File(new File(bridgeDir, "sandbox"), arch), "c8o-agent-sandbox");
    if (!file.isFile()) {
      return null;
    }
    if (!file.canExecute()) {
      try { file.setExecutable(true, true); } catch (_ignoreChmod) {}
    }
    return file.canExecute() ? filePath(file) : null;
  }

  function agentSandboxHelper() {
    var configured = "";
    try { configured = trim(System.getProperty(AGENT_SANDBOX_HELPER_PROPERTY)); } catch (_ignoreNoHelperProperty) {}
    return configured.length ? configured : (shippedAgentSandboxHelper() || AGENT_SANDBOX_IMAGE_HELPER);
  }

  // What `helper --probe` prints: the Landlock version, on success only; 0 for a missing helper, a failure or a timeout.
  function probeAgentSandbox(helper, timeoutMs) {
    var file = new File(helper);
    if (!file.isFile() || !file.canExecute()) {
      return 0;
    }
    var run = runProcessBuilder(new ProcessBuilder(toJavaList([helper, "--probe"])), { timeoutMs: timeoutMs });
    if (!run.ok) {
      return 0;
    }
    var line = trim(String(run.stdout || "").split(/\r?\n/)[0]);
    var abi = /^\d+$/.test(line) ? parseInt(line, 10) : 0;
    return abi > 0 ? abi : 0;
  }

  // The Landlock version the helper finds, probed once per helper (its path, date and bit) and engine; 0 off Linux.
  function agentSandboxLandlockAbi(helper) {
    if (!isLinuxHost()) {
      return 0;
    }
    var file = new File(helper);
    var key = helper + "|" + (file.isFile() ? file.lastModified() + "|" + file.canExecute() : "missing") + "|";
    var cached = "";
    try { cached = String(System.getProperty(AGENT_SANDBOX_PROBE_CACHE) || ""); } catch (_ignoreNoCache) {}
    if (cached.indexOf(key) === 0) {
      return Number(cached.substring(key.length)) || 0;
    }
    var abi = probeAgentSandbox(helper, AGENT_SANDBOX_PROBE_TIMEOUT_MS);
    try { System.setProperty(AGENT_SANDBOX_PROBE_CACHE, key + abi); } catch (_ignoreCacheWrite) {}
    return abi;
  }

  function agentSandboxPaths(system, given) {
    var paths = system.slice(0);
    (given || []).forEach(function (path) {
      var text = path == null ? "" : String(path);
      if (!text.length || text.indexOf("\u0000") >= 0 || !new File(text).isAbsolute()) {
        throw new Error("Not an absolute path: " + path);
      }
      if (paths.indexOf(text) < 0) {
        paths.push(text);
      }
    });
    return paths;
  }

  // helper, --ro and --rw for the system and the given folders (each once), --, the command
  function buildAgentSandboxCommand(helper, command, readOnly, readWrite) {
    var commandArgs = (command || []).map(String);
    if (!commandArgs.length) {
      throw new Error("No command to confine");
    }
    var args = [helper];
    agentSandboxPaths(AGENT_SANDBOX_SYSTEM_READ_ONLY, readOnly).forEach(function (path) { args.push("--ro", path); });
    agentSandboxPaths(AGENT_SANDBOX_SYSTEM_READ_WRITE, readWrite).forEach(function (path) { args.push("--rw", path); });
    args.push("--");
    return args.concat(commandArgs);
  }

  function agentSandbox() {
    return {
      // {"policy", "effective", "landlockAbi", "helper"}, as engine.util.AgentSandbox.describe() gave them
      describe: function () {
        var helper = agentSandboxHelper();
        var abi = agentSandboxLandlockAbi(helper);
        var policy = agentSandboxPolicyName(agentSandboxConfiguredPolicy());
        return JSON.stringify({ policy: policy, effective: policy === "sandboxed-shell" && abi < 1 ? "files" : policy, landlockAbi: abi, helper: helper });
      },
      // the command run confined to the system (read only), readOnly and readWrite; never unconfined: an error where
      // the kernel cannot confine it
      wrap: function (command, readOnly, readWrite) {
        var helper = agentSandboxHelper();
        if (agentSandboxLandlockAbi(helper) < 1) {
          throw new Error("The agent's command cannot be confined here: " + helper + " or Landlock is missing");
        }
        return buildAgentSandboxCommand(helper, command, readOnly, readWrite);
      }
    };
  }

  // The policy the engine gives its No Code agents, its effective one (sandboxed-shell is files where the engine cannot
  // confine), the one agents.tool_policy names, and the Landlock version it confines with (0: it cannot). An engine
  // older than agents.tool_policy gives files, unconfined, and names none.
  function engineNoCodeToolInfo() {
    try {
      var described = JSON.parse(String(agentSandbox().describe()));
      var policy = trim(described.effective);
      var configured = trim(described.policy);
      var abi = Number(described.landlockAbi) > 0 ? Number(described.landlockAbi) : 0;
      policy = VIBE_NOCODE_POLICIES.indexOf(policy) >= 0 ? policy : "files";
      if (abi === 0 && (policy === "files" || policy === "sandboxed-shell")) {
        policy = "mcp-only";
      }
      // per-user Tigo keys: no shell until Vibe keeps the key out of its tools' reach (docs/nocode-user-keys.md)
      if (policy === "sandboxed-shell" && serverUsesUserGatewayKeys()) {
        policy = "files";
      }
      return {
        policy: policy,
        configured: VIBE_NOCODE_POLICIES.indexOf(configured) >= 0 ? configured : "",
        landlockAbi: Number(described.landlockAbi) > 0 ? Number(described.landlockAbi) : 0
      };
    } catch (_ignoreOlderEngine) {
      return { policy: "mcp-only", configured: "", landlockAbi: 0 };
    }
  }

  // What a session may do, as its status tells the Assistant: the Studio's own session is never limited (source
  // studio); a No Code session gets the engine's policy where its harness applies it, Vibe (source engine), and runs
  // as a Studio session elsewhere, Codex and Claude (source harness). confined: the kernel holds the session's
  // processes (Landlock); configured: the policy agents.tool_policy names, when the engine gives another one.
  function agentSessionSandbox(options, provider, noCodeSandbox) {
    if (normalizeSkillProfile(options || {}) !== "nocode") {
      return { scope: "studio", policy: "full", source: "studio", configured: "", confined: false, landlockAbi: 0 };
    }
    var info = engineNoCodeToolInfo();
    var applied = normalizeProvider(provider) === "vibe";
    var policy = !applied ? "full" : (noCodeSandbox ? noCodeSandbox.policy : info.policy);
    return {
      scope: "nocode",
      policy: policy,
      source: applied ? "engine" : "harness",
      configured: applied && info.configured.length && info.configured !== policy ? info.configured : "",
      confined: !!(applied && noCodeSandbox && noCodeSandbox.confined === true),
      landlockAbi: info.landlockAbi
    };
  }

  // "" for a Studio session, else the policy of this No Code session
  function noCodeToolPolicyName(options) {
    return normalizeSkillProfile(options || {}) === "nocode" ? engineNoCodeToolInfo().policy : "";
  }

  // The Studio's choice for Tigo's changes: "readonly", "confirm" or "off" (nothing published, or unreadable: off), as
  // lib_ConvertigoMCP reads it.
  function studioWriteConfirmMode() {
    try {
      var store = getServerStore();
      var choices = store === null ? null : store.get(STUDIO_WRITE_CONFIRM_KEY);
      var json = choices === null || typeof choices === "undefined" ? null : choices.get(STUDIO_WRITE_CONFIRM_OWNER);
      if (json === null || typeof json === "undefined") {
        return "off";
      }
      var choice = JSON.parse(String(json));
      var mode = trim(choice && choice.mode).toLowerCase();
      if (mode === "off" || mode === "confirm" || mode === "readonly") {
        return mode;
      }
      return choice && choice.on === true ? "confirm" : "off";
    } catch (_unreadableChoice) {
      return "off";
    }
  }

  // Whether a session of this profile ("nocode", "generalist", "flow"...) runs without its own file writers and shell.
  function studioReadOnlyProfile(profileId) {
    return trim(profileId).toLowerCase() !== "nocode" && studioWriteConfirmMode() === "readonly";
  }

  function studioReadOnly(options) {
    return studioReadOnlyProfile(normalizeSkillProfile(options || {}));
  }

  // The edit profile of a Studio conversation, for the A/B of the surfaces an agent changes a project with. The Tigo
  // panel switches it per conversation ("/profil yaml|html|mcp", lib_ConvertigoAssistant keeps it in the
  // conversation.json) and passes it at each start as `editProfile`. "" is the default (the MCP edit tools) and changes
  // nothing. A Vibe conversation with a home of its own only (a leased viewer port), as the profile is written in that
  // home:
  // - "yaml": the MCP leaves out the tools that change a project (lib_ConvertigoMCP js/edit_profile.js, header
  //   X-Convertigo-Edit-Profile); the agent edits c8oProject.yaml, _c8oProject/** and js/** of the project with its
  //   file tools, which write nowhere else, then calls project-reload;
  // - "html": the MCP tools stay, project-reload imports the edited generated files of the NGX pages (fromIonic), and
  //   the file tools write in _private/ionic/src/app of the project only.
  // The header goes into config.toml and the ACP session server (buildMcpServers), the file tools get permission
  // tables in config.toml and the agent a section of the home's AGENTS.md (syncVibeEditProfile); a change of profile is
  // a change of tool policy (vibeToolPolicy): the config is written again and the process restarts on its session.
  // The shell keeps the Studio's settings: only the instructions keep it from writing elsewhere.
  var EDIT_PROFILES = { yaml: true, html: true };
  var EDIT_PROFILE_HEADER = "X-Convertigo-Edit-Profile";
  var VIBE_EDIT_PROFILE_POLICY_REVISION = "v1";
  var VIBE_EDIT_PROFILE_HEADING = "## Conversation edit profile (A/B)";
  var VIBE_EDIT_PROFILE_FILE_TOOLS = ["write_file", "edit"];
  // The guides of the profiles live in the guide drawers of lib_ConvertigoMCP since 0.3.0-beta.31; an older MCP (a Studio
  // that updated the Bridge alone) answers not found for them, and its own URIs, kept as stubs, still lead there.
  var EDIT_PROFILE_YAML_GUIDE = "convertigo://guides/yaml-editing";
  var EDIT_PROFILE_YAML_GUIDE_BEFORE = "convertigo://resources/convertigo-yaml-editing";
  var EDIT_PROFILE_HTML_GUIDE = "convertigo://guides/html-roundtrip";
  var EDIT_PROFILE_HTML_GUIDE_BEFORE = "convertigo://resources/convertigo-ngx-html-roundtrip";

  // html exists on an engine of 8.5.0 or more whose NgxIonicRoundTripConverter has the static
  // importIntoLoadedProject(String, String), looked up by reflection (an 8.4 Studio patched in September has the class
  // without it), as lib_ConvertigoMCP js/edit_profile.js decides; elsewhere an html conversation runs as the default.
  var EDIT_PROFILE_HTML_MINIMUM_VERSION = "8.5.0";
  var ionicRoundTripAvailableCache = null;

  function ionicRoundTripMethodPresent() {
    try {
      var loader = Thread.currentThread().getContextClassLoader();
      var name = "com.twinsoft.convertigo.engine.util.NgxIonicRoundTripConverter";
      var type = loader != null ? loader.loadClass(name) : Packages.java.lang.Class.forName(name);
      var methods = type.getMethods();
      for (var i = 0; i < methods.length; i++) {
        var parameters = methods[i].getParameterTypes();
        if (String(methods[i].getName()) === "importIntoLoadedProject" && parameters.length === 2
            && String(parameters[0].getName()) === "java.lang.String" && String(parameters[1].getName()) === "java.lang.String"
            && Packages.java.lang.reflect.Modifier.isStatic(methods[i].getModifiers())) {
          return true;
        }
      }
    } catch (_noRoundTrip) {}
    return false;
  }

  function ionicRoundTripAvailable() {
    if (ionicRoundTripAvailableCache === null) {
      ionicRoundTripAvailableCache = versionAtLeast(engineProductVersion(), EDIT_PROFILE_HTML_MINIMUM_VERSION) && ionicRoundTripMethodPresent();
    }
    return ionicRoundTripAvailableCache;
  }

  function conversationEditProfile(options) {
    options = options || {};
    var value = trim(optionOrRequest(options, "editProfile")).toLowerCase();
    if (EDIT_PROFILES[value] !== true) {
      return "";
    }
    if (value === "html" && !ionicRoundTripAvailable()) {
      return "";
    }
    var userId = requestedUserId(options);
    if (userId.length && userId.toLowerCase() !== "studio") {
      return "";
    }
    if (normalizeSkillProfile(options) !== "generalist") {
      return "";
    }
    var ownHome = intValue(options.viewerDebugPort, 0, 0, 65535) >= 1024
      || trim(options.vibeHomeScope || options.codexHomeScope || options.claudeHomeScope || options.homeScope).toLowerCase() === "conversation";
    return ownHome ? value : "";
  }

  // The projects whose files the profile lets the file tools write: the conversation's project, or every loaded project
  // but the Tigo libraries and the Mobile Builder templates (mobilebuilder_tpl_*, loaded like projects, never one to
  // edit) when the conversation has none. [{name, dir}]
  function editProfileProjects(options) {
    var named = resolveProjectIdOption(options || {});
    var names = [];
    if (named.length) {
      names.push(named);
    } else {
      try {
        var list = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.getAllProjectNamesList();
        for (var i = 0; list !== null && i < list.size(); i++) {
          var name = String(list.get(i));
          if (!/^(lib_ConvertigoAgentBridge|lib_ConvertigoAssistant|lib_ConvertigoMCP)$/.test(name) && !/^mobilebuilder_tpl_/.test(name)) {
            names.push(name);
          }
        }
      } catch (_ignoreProjectList) {}
    }
    var projects = [];
    for (var j = 0; j < names.length; j++) {
      var dir = projectDirectoryByName(names[j]);
      if (dir !== null) {
        projects.push({ name: names[j], dir: filePath(dir) });
      }
    }
    return projects;
  }

  function vibePathGrant(scope, path) {
    return "vibe-path:" + scope + ":" + String(path).replace(/[\\/]+$/, "");
  }

  // What write_file and edit may write in this profile (Vibe path grants, every other path refused), [] for none.
  // cli: the c8o command of the yaml profile, which creates projects (c8o import): with no project in the conversation,
  // the project files of any folder of the workspace too, by Vibe path globs (absolute, one glob per depth: a `*` does
  // not cross a folder, and the files of a project lie 1 to 3 levels under _c8oProject or js).
  function vibeEditProfileGrants(options, profile, cli) {
    var grants = [];
    var projects = editProfileProjects(options);
    for (var i = 0; i < projects.length; i++) {
      var dir = projects[i].dir;
      if (profile === "yaml") {
        grants.push(vibePathGrant("exact", childPath(dir, "c8oProject.yaml")));
        grants.push(vibePathGrant("directory_recursive", childPath(dir, "_c8oProject")));
        grants.push(vibePathGrant("directory_recursive", childPath(dir, "js")));
      } else if (profile === "html") {
        grants.push(vibePathGrant("directory_recursive", childPath(childPath(childPath(childPath(dir, "_private"), "ionic"), "src"), "app")));
      }
    }
    var workspaceRoot = trim(resolveWorkspaceRoot(options || {}));
    var projectsRoot = profile === "yaml" && cli === true && !resolveProjectIdOption(options || {}).length ? cliProjectsRoot(options) : "";
    if (projectsRoot.length) {
      var anyProject = childPath(projectsRoot, "*");
      grants.push(childPath(anyProject, "c8oProject.yaml"));
      var folders = ["_c8oProject", "js"];
      for (var f = 0; f < folders.length; f++) {
        var glob = childPath(anyProject, folders[f]);
        for (var depth = 1; depth <= 3; depth++) {
          glob = childPath(glob, "*");
          grants.push(glob);
        }
      }
    }
    if (workspaceRoot.length) {
      grants.push(vibePathGrant("directory_recursive", childPath(workspaceRoot, AGENT_TEMP_DIR_NAME)));
    }
    return grants;
  }

  // The folder of the projects a c8o conversation creates (c8o import) and works in: the projects folder of the engine
  // (the Eclipse workspace of a Studio, the cwd agentWorkingDirectory gives), never the Studio's own folder under
  // .metadata that resolveWorkspaceRoot answers in a Studio (07/12: the globs and AGENTS.md named that folder)
  function cliProjectsRoot(options) {
    return engineProjectsPath() || trim(resolveWorkspaceRoot(options || {}));
  }

  function vibeEditProfileProjectKey(options) {
    var projects = editProfileProjects(options);
    var names = [];
    for (var i = 0; i < projects.length; i++) {
      names.push(projects[i].name);
    }
    return names.length ? names.join(",") : "-";
  }

  // The tables of write_file and edit in a profile's home: refused unless their path is one of the grants.
  function vibeEditProfileTables(grants) {
    var lines = [];
    for (var i = 0; i < VIBE_EDIT_PROFILE_FILE_TOOLS.length; i++) {
      lines.push("[tools." + VIBE_EDIT_PROFILE_FILE_TOOLS[i] + "]", 'permission = "never"', "allowlist = " + tomlArray(grants), "");
    }
    return lines;
  }

  // The [tools.write_file] and [tools.edit] tables of config.toml: {permission, allowlist[]} per tool, read in both the
  // forms the Bridge and Vibe write (inline or multi-line arrays).
  function vibeFileToolTables(text) {
    var lines = String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
    var tables = {};
    var current = null;
    for (var i = 0; i < lines.length; i++) {
      // a table ends at the next table header ([x] or [[x]])
      if (/^\s*\[/.test(lines[i])) {
        if (current !== null) {
          tables[current].end = i;
        }
        var header = /^\s*\[\s*tools\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*\]\s*$/.exec(lines[i]);
        var name = header === null ? "" : String(header[1] || header[2] || "");
        current = VIBE_EDIT_PROFILE_FILE_TOOLS.indexOf(name) >= 0 && !tables[name] ? name : null;
        if (current !== null) {
          tables[current] = { start: i, end: lines.length, body: "" };
        }
        continue;
      }
      if (current !== null) {
        tables[current].body += lines[i] + "\n";
      }
    }
    for (var tool in tables) {
      if (Object.prototype.hasOwnProperty.call(tables, tool)) {
        var body = tables[tool].body;
        var permission = /^\s*permission\s*=\s*["']([^"']*)["']/m.exec(body);
        var allowlist = /^\s*allowlist\s*=\s*\[([\s\S]*?)\]/m.exec(body);
        tables[tool].permission = permission === null ? "" : trim(permission[1]).toLowerCase();
        tables[tool].allowlist = allowlist === null ? [] : tomlStringArrayValues(allowlist[1]);
      }
    }
    return { lines: lines, tables: tables };
  }

  // config.toml with the file tool tables of the profile, or, without a profile, with the tables a profile wrote put back
  // to the Studio's ("always", as lib_ConvertigoMCP._setupVibe writes them). A home that never had a profile is left as
  // it is.
  function mergeVibeEditProfileConfig(text, profile, grants) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var parsed = vibeFileToolTables(source);
    var wanted = profile.length;
    var same = true;
    var touched = false;
    for (var i = 0; i < VIBE_EDIT_PROFILE_FILE_TOOLS.length; i++) {
      var table = parsed.tables[VIBE_EDIT_PROFILE_FILE_TOOLS[i]];
      var ours = table && table.permission === "never" && table.allowlist.some(function (grant) { return grant.indexOf("vibe-path:") === 0; });
      touched = touched || !!ours;
      if (!table || table.permission !== "never" || table.allowlist.join("\n") !== grants.join("\n")) {
        same = false;
      }
    }
    if ((wanted && same) || (!wanted && !touched)) {
      return source;
    }
    var drop = {};
    for (var tool in parsed.tables) {
      if (Object.prototype.hasOwnProperty.call(parsed.tables, tool)) {
        for (var line = parsed.tables[tool].start; line < parsed.tables[tool].end; line++) {
          drop[line] = true;
        }
      }
    }
    var kept = [];
    for (var k = 0; k < parsed.lines.length; k++) {
      if (drop[k] !== true) {
        kept.push(parsed.lines[k]);
      }
    }
    var added = wanted ? vibeEditProfileTables(grants)
      : ["[tools.write_file]", 'permission = "always"', "", "[tools.edit]", 'permission = "always"', ""];
    return kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n\n") + added.join("\n").replace(/\n*$/, "\n");
  }

  // cli: the yaml profile with the Legacy c8o (legacyCliMode), whose section replaces the MCP tools by c8o.
  function vibeEditProfileSection(profile, projects, cli, workspaceRoot) {
    var folders = [];
    for (var i = 0; i < projects.length; i++) {
      folders.push("`" + projects[i].name + "`: `" + projects[i].dir + "`");
    }
    var where = folders.length ? folders.join("; ") : "none loaded";
    var lines = [VIBE_EDIT_PROFILE_HEADING, ""];
    if (profile === "yaml" && cli === true) {
      // with no project, c8o import creates it: any project folder of the workspace (the grants of vibeEditProfileGrants)
      var cliWhere = trim(workspaceRoot).length
        ? "a project folder of the workspace (`" + trim(workspaceRoot) + "/<Project>`: the one `c8o import` creates" + (folders.length ? ", or " + folders.join("; ") : "") + "; never `lib_*` nor `mobilebuilder_tpl_*`)"
        : "the project (" + where + ")";
      lines.push(
        "This conversation runs in the `yaml` edit profile with the `c8o` command: you change Convertigo projects by editing their files, then `c8o sync`. Use the `" + LEGACY_CLI_SKILL_SLUG + "` skill (`c8o help`). It overrides, in this conversation only, every rule above about the `Convertigo` MCP server, its tools or another skill, and every rule that forbids editing project YAML.",
        "",
        "- The `Convertigo` MCP tools are not offered here. The reading and testing ones are `c8o` commands (`c8o tools` lists them, `c8o <tool> key=value` calls one); no tool changes a project but `c8o import` (a marketplace template or library). Do not look for a way round.",
        "- `c8o` calls this engine with the authorization of this conversation: never print, copy or pass its token.",
        "- The rules of the files are in the skill: read it before any change, then the files you change; open a guide drawer only when the skill points to it.",
        "- Your file tools (`write_file`, `edit`) write only `c8oProject.yaml`, `_c8oProject/**` and `js/**` of " + cliWhere + " and your temporary folder; any other path is refused. Never write `_private/`, `DisplayObjects/` or other generated files, with any tool.",
        "- Keep the trailing space of every line that ends with `: ` (a bean line `↓Name [type-priority]: ` or an empty `key: `): the engine cannot read the file without it.",
        "- After a change: `c8o sync` in the project folder (it checks the files first, and loads nothing while one is wrong) and read every line of its answer; then `c8o run`, `c8o lint` or `c8o view` as the task needs (`c8o view` itself waits until the viewer is ready, up to about 95 s: run it in the foreground, never with `&` or `nohup`, and do not `sleep` after it). No sub-agent in this conversation.",
        ""
      );
    } else if (profile === "yaml") {
      lines.push(
        "This conversation runs in the `yaml` edit profile: you change Convertigo projects by editing their YAML files, not through the MCP edit tools. It overrides, in this conversation only, every rule above or in the skill that sends a change through `databaseobject-tree-apply`, the generators or `project-save`, or that forbids editing project YAML.",
        "",
        "- Read `" + EDIT_PROFILE_YAML_GUIDE + "` before any change (`requestable-execute` with `requestable:\"lib_ConvertigoMCP.mcp_resources_read\"` and `variables:{uri:\"" + EDIT_PROFILE_YAML_GUIDE + "\"}`; when it answers not found, an older MCP, read `" + EDIT_PROFILE_YAML_GUIDE_BEFORE + "` the same way), then the YAML files you change.",
        "- The MCP tools that change a project are not offered here: `databaseobject-tree-apply`, `-delete`, `-move`, `-rename`, the generators (`ngx-page-create`, `business-sequence-create`, `sql-transaction-create`, `upsert-crud`...), `project-js-set`, `project-save`. They are refused through `batch-call`, `requestable-execute` and `subagent-run` too: do not look for a way round.",
        "- Your file tools (`write_file`, `edit`) write only `c8oProject.yaml`, `_c8oProject/**` and `js/**` of the project (" + where + ") and your temporary folder; any other path is refused. Never write `_private/`, `DisplayObjects/` or other generated files, with any tool.",
        "- Keep the trailing space of every line that ends with `: ` (a bean line `↓Name [type-priority]: ` or an empty `key: `): the engine cannot read the file without it.",
        "- After a change: `project-reload(project)` and read its `errors`; then check with `project-lint`, `requestable-execute`, `mobile-builder-build` or `mobile-builder-open`, and `browser-verify` as the task needs.",
        ""
      );
    } else if (profile === "html") {
      lines.push(
        "This conversation runs in the `html` edit profile: visual changes of existing NGX pages and shared components are made in their generated files, then imported back into the Convertigo objects. It overrides, for these files only, every rule above or in the skill that forbids editing `_private/ionic`.",
        "",
        "- Read `" + EDIT_PROFILE_HTML_GUIDE + "` before any visual change (`requestable-execute` with `requestable:\"lib_ConvertigoMCP.mcp_resources_read\"` and `variables:{uri:\"" + EDIT_PROFILE_HTML_GUIDE + "\"}`; when it answers not found, an older MCP, read `" + EDIT_PROFILE_HTML_GUIDE_BEFORE + "` the same way).",
        "- `mobile-builder-open` lists `ionicFiles` (the html of each page and shared component; the scss and ts lie next to it). Edit them with your file tools, which write only under `_private/ionic/src/app` of the project (" + where + ") and your temporary folder.",
        "- Import with `project-reload(project, fromIonic:true, ionicTarget:<edited file or folder>)` and read its `ionicReport` (`skipped`, `warnings`) before going on; import before any tree change of the same page.",
        "- Data, sequences, actions and bindings stay on the MCP tree tools.",
        ""
      );
    }
    return lines.join("\n");
  }

  // AGENTS.md with the profile section placed before the compaction rules (or at the end), or without it.
  function mergeVibeEditProfileAgents(text, section) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var start = source.indexOf(VIBE_EDIT_PROFILE_HEADING);
    var without = source;
    if (start >= 0) {
      var end = source.indexOf("\n## ", start + VIBE_EDIT_PROFILE_HEADING.length);
      without = (source.substring(0, start).replace(/\s+$/, "") + (end >= 0 ? "\n\n" + source.substring(end + 1) : "")).replace(/\s+$/, "") + "\n";
    }
    if (!trim(section).length) {
      return start >= 0 ? without : source;
    }
    var at = without.indexOf(VIBE_COMPACTION_RULES_HEADING);
    return at >= 0
      ? without.substring(0, at).replace(/\s+$/, "") + "\n\n" + section.replace(/\s+$/, "") + "\n\n" + without.substring(at)
      : without.replace(/\s+$/, "") + "\n\n" + section.replace(/\s+$/, "") + "\n";
  }

  // Writes the profile of a Studio home (or takes a former one away) after lib_ConvertigoMCP._setupVibe and the Flow pack.
  function syncVibeEditProfile(options, vibeHome, report) {
    if (report.ok !== true || boolValue(options && options.dryRun, false)) {
      return report;
    }
    var profile = conversationEditProfile(options);
    var cli = profile === "yaml" && legacyCliMode("vibe", resolveMcpEndpoint(options), options);
    try {
      var configFile = new File(vibeHome, "config.toml");
      if (configFile.isFile()) {
        var config = String(readTextFile(configFile));
        var merged = mergeVibeEditProfileConfig(config, profile, profile.length ? vibeEditProfileGrants(options, profile, cli) : []);
        if (merged !== config.replace(/\r\n?/g, "\n")) {
          writeTextFile(configFile, merged);
          report.generated.push("config.toml (edit profile " + (profile || "mcp") + ")");
        }
      }
      var agentsFile = new File(vibeHome, "AGENTS.md");
      if (agentsFile.isFile()) {
        var agents = String(readTextFile(agentsFile));
        var cliRoot = cli && !resolveProjectIdOption(options || {}).length ? cliProjectsRoot(options) : "";
        var mergedAgents = mergeVibeEditProfileAgents(agents, profile.length ? vibeEditProfileSection(profile, editProfileProjects(options), cli, cliRoot) : "");
        if (mergedAgents !== agents.replace(/\r\n?/g, "\n")) {
          writeTextFile(agentsFile, mergedAgents);
          report.generated.push("AGENTS.md (edit profile " + (profile || "mcp") + ")");
        }
      }
      report.editProfile = profile || "mcp";
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to write the edit profile of the Vibe home";
    }
    return report;
  }

  // what a resident process was started with: a change of policy or of confinement restarts it
  function vibeToolPolicy(options) {
    if (normalizeSkillProfile(options || {}) !== "nocode") {
      if (studioReadOnly(options)) {
        return VIBE_STUDIO_READ_ONLY_POLICY;
      }
      // the edit profile of the conversation (conversationEditProfile) and the projects its file tools write
      var editProfile = conversationEditProfile(options);
      // the Legacy c8o (legacyCliMode) hides the Convertigo tools: getting or leaving it writes the home again
      return editProfile.length
        ? "studio-edit-" + editProfile + "-" + VIBE_EDIT_PROFILE_POLICY_REVISION + ":" + vibeEditProfileProjectKey(options)
          + (editProfile === "yaml" && legacyCliMode("vibe", resolveMcpEndpoint(options), options) ? ":c8o-" + LEGACY_CLI_REVISION : "")
        : "";
    }
    var info = engineNoCodeToolInfo();
    var confined = info.policy !== "full" && info.landlockAbi > 0;
    return "nocode-" + info.policy + (confined ? "-landlock" : "") + "-" + VIBE_NOCODE_TOOL_POLICY_REVISION;
  }

  // The top-level keys of a No Code config.toml. run_typescript reaches background processes (tools.process) and
  // subagents (tools.subagent) on their own switches. Both stay off under every policy, the shell included: with
  // either on, Vibe offers its `wait` builtin, which waits for input sent during the turn, and the Tigo panel sends
  // none (test-nocode, sandboxed-shell: an agent asked a question then waited 300 s on « Waiting for input »).
  function vibeToolPolicyLines(options) {
    // a read-only Studio home: no shell (its redirections write), no file writer; read_file, grep and the MCP stay
    if (studioReadOnly(options)) {
      return ["disabled_tools = " + tomlArray(VIBE_STUDIO_READ_ONLY_DISABLED_TOOLS)];
    }
    var policy = noCodeToolPolicyName(options);
    if (!policy.length || policy === "full") {
      return [];
    }
    var disabled = VIBE_NOCODE_OTHER_TOOLS.slice(0);
    if (policy !== "sandboxed-shell") {
      disabled = VIBE_NOCODE_SHELL_TOOLS.concat(disabled);
    }
    if (policy === "mcp-only") {
      // read_file stays, refused everywhere but the saved tool results and the skill folder (vibeToolPolicyTables)
      disabled = disabled.concat(["write_file", "edit"]);
    }
    return [
      'default_agent = "accept-edits"',
      "enable_auto_approve = false",
      "bypass_tool_permissions = false",
      'outside_workdir = "deny"',
      "disabled_tools = " + tomlArray(disabled),
      "enable_background_processes = false",
      "enable_subagents = false"
    ];
  }

  // Its tables: writes in the session's folder need no permission; outside it Vibe asks, and the Bridge refuses.
  // A tool result Vibe saved to a file lies in VIBE_HOME, outside that folder: read_file reads it back without asking
  // (test-nocode: without it the read was refused and the agent saw an excerpt only). Vibe 3 (3.0.1 on test-nocode)
  // saves there, in the session's own records (<VIBE_HOME>/logs/session/unified/<session>/tool-results/<tool>-<id>.json),
  // both a tool answer over 16,000 characters and a run_typescript return too large for the model: its core asks the
  // host to write either under tool-results and nowhere else (mistralai_vibe_local_harness/vibe/_local_actions.py
  // _write_file). The glob takes one session folder and one file in its tool-results (Vibe matches an absolute
  // allowlist glob with PurePath.match, whose `*` never crosses a `/`, on the resolved path): neither the session's
  // journal, chunks, attachments or scratchpad (which its own unified_harness_scratchpad tool reads), nor config.toml
  // or anything else of the home. Another session of the same user stays readable: config.toml is the home's, written
  // before Vibe names a session, and that home is the user's own (Landlock already lets the process read all of it).
  // The No Code skill too: Vibe's skill tool gives SKILL.md and its folder, the agent reads the drawers SKILL.md names
  // there. Under mcp-only read_file is `never` but on those two: Vibe lets an allowlist excuse a `never` read_file, and
  // refuses everything else, the session's folder included (only its scratch .tmp stays readable, as for any tool).
  function vibeToolPolicyTables(options, vibeHome) {
    var policy = noCodeToolPolicyName(options);
    var home = trim(vibeHome);
    var readable = home.length
      ? "allowlist = " + tomlArray([home + "/logs/session/unified/*/tool-results/*", home + "/skills/convertigo-nocode/*"])
      : "";
    if (policy === "mcp-only") {
      return readable.length ? ["[tools.read_file]", 'permission = "never"', 'outside_workdir = "deny"', readable, ""] : [];
    }
    if (policy !== "files" && policy !== "sandboxed-shell") {
      return [];
    }
    var tables = ["[tools.write_file]", 'permission = "always"', "", "[tools.edit]", 'permission = "always"', ""];
    if (readable.length) {
      tables.push("[tools.read_file]", 'outside_workdir = "deny"', readable, "");
    }
    return tables;
  }

  // The session's own folder, beside the user's VIBE_HOME: its cwd, its TMPDIR (Vibe's scratchpad) and, confined,
  // the only folder it writes with that home.
  function noCodeScratchDir(options, vibeHome) {
    var key = trim(options && options.conversationId) || trim(options && options.handle) || "session";
    return isWindows() ? childPath(childPath(vibeHome, "s"), stableId("conversation", key)) : childPath(childPath(filePath(new File(vibeHome).getParentFile()), "scratch"), stableId("conversation", key));
  }

  // The folders a confined vibe-acp reads besides the system: its runtime (the venv of the managed Vibe, the Python
  // of that venv, Node). The venv only: the Vibe install folder also holds every user's VIBE_HOME (test-nocode: with
  // it read only, a confined agent listed another user's home).
  // The bin folder of the CPython behind Vibe's venv (home in pyvenv.cfg), "" without one.
  function venvPythonBin(setup) {
    try {
      var config = readTextFile(new File(new File(setup.installDir, ".venv"), "pyvenv.cfg"));
      var home = /^home\s*=\s*(.+)$/m.exec(config);
      return home ? filePath(new File(trim(home[1]))) : "";
    } catch (_ignoreNoVenvConfig) {
      return "";
    }
  }

  function noCodeRuntimeFolders(setup, options) {
    var folders = [];
    var add = function (path) {
      var value = trim(path);
      if (value.length && folders.indexOf(value) < 0) {
        folders.push(value);
      }
    };
    if (setup && trim(setup.installDir).length) {
      add(childPath(setup.installDir, ".venv"));
    }
    var pythonBin = venvPythonBin(setup);
    if (pythonBin.length) {
      add(filePath(new File(pythonBin).getParentFile()));
    }
    var nodePath = nodeRuntimeSearchPath(options || {});
    if (nodePath.length) {
      nodePath.split(String(File.pathSeparator)).forEach(add);
    }
    return folders;
  }

  // Landlock ABI 1 refuses to move or link a file into another directory (EXDEV), even where the process may write,
  // and Vibe's plugin store moves every file it publishes: a user's first confined Vibe died on its built-in plugin.
  // sandbox/python/sitecustomize.py, found first on PYTHONPATH, makes the confined Python copy into the target's
  // directory and rename there instead, as mv does. "" when the Bridge's folder or the module cannot be found.
  function confinedPythonPath() {
    var bridgeDir = projectDirectoryByName("lib_ConvertigoAgentBridge");
    var folder = bridgeDir === null ? null : new File(new File(bridgeDir, "sandbox"), "python");
    return folder !== null && new File(folder, "sitecustomize.py").isFile() ? filePath(folder) : "";
  }

  // The page reader of a No Code Vibe session under sandboxed-shell: its confined shell reaches the web, Vibe has no web
  // tool (VIBE_NOCODE_POLICIES above), and sandbox/python, beside sitecustomize.py, is on the confined process's
  // read-only folders (noCodeSessionSandbox) with the CPython behind Vibe's venv first on its PATH. It prints a public
  // page as text, 12,000 characters a call (under Vibe's ~16,000-character set-aside), the rest by --offset. "" for any
  // other session: the policy is the effective one, files where the server holds per-user keys (engineNoCodeToolInfo).
  var NOCODE_WEB_READER = "c8o_web_read.py";

  function noCodeWebReadRule(provider, options) {
    if (normalizeProvider(provider) !== "vibe" || noCodeToolPolicyName(options) !== "sandboxed-shell") {
      return "";
    }
    var folder = confinedPythonPath();
    if (!folder.length || !new File(folder, NOCODE_WEB_READER).isFile()) {
      return "";
    }
    var reader = childPath(folder, NOCODE_WEB_READER);
    return "To read a public web page (documentation, an article, a public data file), run `python3 '" + reader +
      "' '<address>'` in your shell: it prints the page as text, at most 12,000 characters a call. When it says more" +
      " remains, run it again with the --offset it gives; add --links to see where the links go. You have no web" +
      " search: when you need a page whose address you do not know, ask the user for it.";
  }

  // How to call Python in Vibe's shell (VIBE_SHELL_PYTHON_RULE) for a No Code Vibe session that has one: sandboxed-shell
  // or full, the effective policy. "" for any other session.
  function noCodeShellPythonRule(provider, options) {
    var policy = normalizeProvider(provider) === "vibe" ? noCodeToolPolicyName(options) : "";
    return policy === "sandboxed-shell" || policy === "full" ? VIBE_SHELL_PYTHON_RULE.replace(/^- /, "") : "";
  }

  // null for a Studio session or under full; else where the session works and whether its command runs through
  // agentSandbox().wrap. Wherever the kernel confines (Landlock), every No Code policy but full is confined: the kernel
  // then holds what Vibe's own path checks hold under mcp-only and files, and what the shell could reach under
  // sandboxed-shell. wrap() refuses where it cannot confine, so a confined session never runs unconfined.
  function noCodeSessionSandbox(options, setup, vibeHome) {
    if (normalizeSkillProfile(options || {}) !== "nocode" || !trim(vibeHome).length) {
      return null;
    }
    var info = engineNoCodeToolInfo();
    var policy = info.policy;
    if (policy === "full") {
      return null;
    }
    var scratch = noCodeScratchDir(options, vibeHome);
    var tmp = childPath(scratch, ".tmp");
    ensureDirectory(new File(tmp));
    var confined = info.landlockAbi > 0;
    var pythonPath = confined ? confinedPythonPath() : "";
    var readOnly = noCodeRuntimeFolders(setup, options);
    if (pythonPath.length) {
      readOnly.push(pythonPath);
    }
    return {
      policy: policy,
      cwd: scratch,
      tmp: tmp,
      // a confined process writes nowhere else: HOME and the caches go to the session's folder
      home: scratch,
      cache: childPath(scratch, ".cache"),
      confined: confined,
      pythonPath: pythonPath,
      // the engine's container has no python3 on its PATH: a sandboxed-shell agent tried it and lost a step
      pythonBin: confined ? venvPythonBin(setup) : "",
      readOnly: readOnly,
      readWrite: [trim(vibeHome), scratch],
      wrap: function (command) {
        return agentSandbox().wrap(command, this.readOnly, this.readWrite);
      }
    };
  }

  // The only tools a No Code session may be asked to run under mcp-only and files: the Convertigo MCP ones
  // (`mcp_Convertigo.nocode_app_create` from run_typescript, `Convertigo_nocode-form-get` called directly).
  function isConvertigoMcpToolTitle(title) {
    return /^(mcp_convertigo\.|convertigo_)/i.test(trim(title));
  }

  // The title Vibe gave the tool call a permission request names (its tool_call update comes first, with the same id).
  // An id Vibe built from the tool name stands for it; an unknown effect id stays unknown.
  function permissionToolTitle(entry, toolCall) {
    toolCall = toolCall || {};
    var id = trim(toolCall.toolCallId || toolCall.tool_call_id);
    var title = trim(toolCall.title) || trim(entry && entry.toolCallTitles && id.length ? entry.toolCallTitles[id] : "");
    if (!title.length && id.length && id.indexOf("effect-") !== 0) {
      title = id;
    }
    return title;
  }

  // Under sandboxed-shell the kernel confines what the agent runs, under full nothing is limited.
  function noCodePermissionRefused(entry, params) {
    var policy = trim(entry && entry.noCodePolicy);
    if (policy !== "mcp-only" && policy !== "files") {
      return false;
    }
    var call = (params || {}).toolCall || (params || {}).tool_call || {};
    var id = trim(call.toolCallId || call.tool_call_id);
    var nativeKind = trim(call.kind) || trim(entry && entry.toolCallKinds && entry.toolCallKinds[id]);
    // A native operation's argument cannot become an MCP identity through its display title.
    if (nativeKind.length && nativeKind !== "other") { return true; }
    var title = permissionToolTitle(entry, call);
    // Requests outside the session folder and missing tool notifications stay refused.
    return !isConvertigoMcpToolTitle(title);
  }

  function rememberToolCallTitle(entry, toolCallId, title, kind) {
    var id = trim(toolCallId);
    if (!entry || !id.length || !trim(title).length) {
      return;
    }
    if (!entry.toolCallTitles) {
      entry.toolCallTitles = {};
      entry.toolCallTitleOrder = [];
    }
    if (!Object.prototype.hasOwnProperty.call(entry.toolCallTitles, id)) {
      entry.toolCallTitleOrder.push(id);
      if (entry.toolCallTitleOrder.length > 200) {
        var expiredId = entry.toolCallTitleOrder.shift();
        delete entry.toolCallTitles[expiredId];
        if (entry.toolCallKinds) { delete entry.toolCallKinds[expiredId]; }
      }
    }
    entry.toolCallTitles[id] = trim(title);
    if (trim(kind).length) {
      entry.toolCallKinds = entry.toolCallKinds || {};
      entry.toolCallKinds[id] = trim(kind);
    }
  }

  function gatewayModelCatalogRefreshRequested(options) {
    options = options || {};
    return boolValue(options.refreshModelCatalog, false) || boolValue(options.refreshProviderSettings, false) || boolValue(options.refreshUpdateCheck, false);
  }

  // Mistral Large 4 accepts image inputs. GLM keeps its verified text-only behavior. DeepSeek V4.1 Flash
  // (deepseek-v4-1-flash-1017) takes them on the strength of Mistral's documentation (text and image input), by the
  // user's decision of 2026-12-08, without any image sent through the gateway yet: the first Tigo turn with an image
  // after the release that carries it is installed is the check. Mistral 5 Flash and Nano (mistral-5-0-flash,
  // mistral-5-0-nano, also spelled mistral-5-flash, mistral-5-nano) read images too: each named the two colours of a
  // test picture sent through the gateway (2026-12-18).
  // Match the full gateway id as well as the alias used by the ACP session.
  // The images setting of agentbridge.gateway.models wins, for any model.
  function gatewayModelSupportsImages(name) {
    var configured = gatewayModelSettingValue(name, "images");
    if (configured !== undefined) {
      return configured === true;
    }
    return /^(?:mistral-large-4|deepseek-v4-1-flash|mistral-5(?:-0)?-(?:flash|nano))(?:[-.]|$)/i.test(gatewayModelAlias(name));
  }

  // The model of a side function (Flash, the verifier, image descriptions) -------------------------------------------
  //
  // Global symbols agentbridge.gateway.flash_model, .verifier_model and .vision_model: a model the gateway lists, or off.
  // Empty: the built-in choice. The Convertigo MCP resolves Flash, the verifier and its own image descriptions
  // (js/gateway_models.js, same rule); the Bridge resolves the descriptions it asks for a model that cannot see
  // (describeImagesForBlindModel). The rule, first hit wins: off; the symbol's model when listed; the built-in models
  // when listed; the default model (agentbridge.gateway.default_model) when listed and, for a function that sends
  // images, when it reads them; else the function is off on this gateway. Without a list of the gateway (none read yet),
  // a built-in name is kept on the Convertigo gateway only: never one of its names to another gateway that may not have
  // it; a name an administrator wrote in a symbol is kept.
  var GATEWAY_SIDE_MODEL_SYMBOLS = {
    flash: "agentbridge.gateway.flash_model",
    verifier: "agentbridge.gateway.verifier_model",
    vision: "agentbridge.gateway.vision_model"
  };
  var GATEWAY_SIDE_MODEL_LABELS = { flash: "Flash", verifier: "The verifier", vision: "Image description" };
  var GATEWAY_SIDE_MODEL_IMAGES = { flash: false, verifier: true, vision: true };
  var GATEWAY_SIDE_MODEL_OFF = /^(?:off|none|disabled)$/i;

  function convertigoGatewayIsDefault(options) {
    return convertigoGatewayUrl(options) === CONVERTIGO_LLM_GATEWAY_URL;
  }

  function configuredSideModel(role) {
    try { return trim(Engine.theApp.databaseObjectsManager.symbolsGetValue(GATEWAY_SIDE_MODEL_SYMBOLS[role])); } catch (_ignoreNoSideSymbol) {}
    return "";
  }

  // The listed id of `wanted` (an id or an alias) in `listed`, "" when not listed; listed null: `wanted` itself when
  // `trusted`, else "".
  function listedGatewayName(listed, wanted, trusted) {
    wanted = trim(wanted);
    if (!wanted.length) { return ""; }
    if (listed === null) { return trusted ? wanted : ""; }
    for (var i = 0; i < listed.length; i++) {
      if (listed[i] === wanted || gatewayModelAlias(listed[i]) === gatewayModelAlias(wanted)) { return listed[i]; }
    }
    return "";
  }

  // {model, source: "symbol"|"builtin"|"default"} or {off: true, code: "side_model_off"|"side_model_unavailable",
  // message}. deps (tests): symbol, defaultModel, listed (null: unknown), ours.
  function gatewaySideModel(role, options, builtIns, deps) {
    deps = deps || {};
    var label = GATEWAY_SIDE_MODEL_LABELS[role] || role;
    var symbolName = GATEWAY_SIDE_MODEL_SYMBOLS[role];
    var needsImages = GATEWAY_SIDE_MODEL_IMAGES[role] === true;
    var symbol = deps.symbol !== undefined ? trim(deps.symbol) : configuredSideModel(role);
    if (GATEWAY_SIDE_MODEL_OFF.test(symbol)) {
      return { off: true, code: "side_model_off", message: label + " is turned off on this server (global symbol " + symbolName + " = off)." };
    }
    var listed = deps.listed;
    if (listed === undefined) {
      var cached = readConvertigoGatewayModelsCache(options || {});
      listed = cached !== null ? offeredGatewayModels(cached) : null;
    }
    var ours = deps.ours !== undefined ? deps.ours === true : convertigoGatewayIsDefault(options);
    if (symbol.length) {
      var chosen = listedGatewayName(listed, symbol, true);
      if (chosen.length) { return { model: chosen, source: "symbol" }; }
      logConfigurationWarning("Global symbol " + symbolName + ": the gateway does not list the model " + symbol.substring(0, 120) + "; the built-in choice applies.");
    }
    for (var i = 0; builtIns && i < builtIns.length; i++) {
      var builtIn = listedGatewayName(listed, builtIns[i], ours);
      if (builtIn.length) { return { model: builtIn, source: "builtin" }; }
    }
    var defaultModel = deps.defaultModel !== undefined ? trim(deps.defaultModel) : configuredGatewayDefaultModel();
    var fallback = listedGatewayName(listed, defaultModel, true);
    if (fallback.length && (!needsImages || gatewayModelSupportsImages(fallback))) {
      return { model: fallback, source: "default" };
    }
    return {
      off: true,
      code: "side_model_unavailable",
      message: label + " has no model on this gateway: it lists none of the models it uses (" + (builtIns || []).map(gatewayModelAlias).join(", ") + ")"
        + (needsImages && fallback.length ? ", and the default model " + gatewayModelAlias(fallback) + " does not read images" : "")
        + ". Set the global symbol " + symbolName + " to a model the gateway lists" + (needsImages ? ", one that reads images" : "") + ", or to off."
    };
  }

  // The vision model of a Tigo conversation, for the Convertigo MCP of the same engine -------------------------------
  //
  // lib_ConvertigoMCP's verifier (subagent-run, browser-verify) and image-describe (also behind the No Code preview
  // captures) called mistral/mistral-large-4 whatever the conversation. Measured on 08/12 (AB-99): DeepSeek V4.1 Flash
  // found the same seeded defects with no false alarm, 4.2 times faster and 2.1 times cheaper. So these tools follow the
  // conversation's model when it reads images and the gateway gives access to it, else keep Large 4. The Bridge knows
  // both (gatewayModelSupportsImages, refused of gateway-models.json): at each prompt of a gateway Vibe conversation and
  // whenever its model changes (a model chosen during a conversation changes no MCP header), it puts under
  // CONVERSATION_MODELS_KEY of the server store a map from the conversation id (X-Convertigo-Conversation-Id) to a JSON
  // string {"v":1, "at", "model": the gateway name of the conversation's model, "visionModel": that name when the MCP
  // may use it, else ""}. Entries older than CONVERSATION_MODEL_KEEP_MS go. An older MCP reads nothing: Large 4.
  var CONVERSATION_MODELS_KEY = "lib_ConvertigoAgentBridge.conversationModels";
  var CONVERSATION_MODEL_KEEP_MS = 24 * 3600 * 1000;
  var CONVERSATION_MODELS_MAX = 500;

  // {model, visionModel} of the model (a gateway name or the alias Vibe shows) of a gateway conversation, with the
  // cached list of gateway-models.json: its listed name, and that name again when it reads images, the provider did not
  // refuse it and it runs on the chat completions (not a model of the other gateway agent runtime, gatewayClaudeModel). A
  // model the list does not name has no vision model: the MCP could not name it to the gateway.
  function conversationVisionModel(model, cached) {
    var wanted = trim(model);
    var names = cached && cached.models ? cached.models : [];
    var name = "";
    for (var i = 0; wanted.length && i < names.length && !name.length; i++) {
      if (names[i] === wanted || gatewayModelAlias(names[i]) === gatewayModelAlias(wanted)) {
        name = names[i];
      }
    }
    var refused = name.length && cached && cached.refused && Object.prototype.hasOwnProperty.call(cached.refused, name);
    return {
      model: name || wanted,
      visionModel: name.length && !refused && !gatewayClaudeModel(name) && gatewayModelSupportsImages(name) ? name : ""
    };
  }

  // Puts the conversation's vision model in the server store for the MCP; true when written.
  function publishConversationVisionModel(entry) {
    try {
      var id = trim(entry && entry.mcpConversationId);
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(id) || normalizeProvider(entry.provider) !== "vibe" || trim(entry.vibeProfile) !== "convertigo") {
        return false;
      }
      var store = getServerStore();
      if (store === null || typeof store === "undefined") {
        return false;
      }
      var record = conversationVisionModel(entry.model, readConvertigoGatewayModelsCache({ workspaceRoot: entry.workspaceRoot }));
      // context.server has no putIfAbsent: the first conversation of the engine creates the map
      if (store.get(CONVERSATION_MODELS_KEY) == null) {
        store.set(CONVERSATION_MODELS_KEY, new ConcurrentHashMap());
      }
      var models = store.get(CONVERSATION_MODELS_KEY);
      var at = now();
      var kept = models.entrySet().iterator();
      var oldest = null;
      while (kept.hasNext()) {
        var item = kept.next();
        var known = null;
        try { known = JSON.parse(String(item.getValue())); } catch (_unreadable) {}
        if (!known || !(at - Number(known.at) < CONVERSATION_MODEL_KEEP_MS)) {
          kept.remove();
        } else if (String(item.getKey()) !== id && (oldest === null || Number(known.at) < oldest.at)) {
          oldest = { key: item.getKey(), at: Number(known.at) };
        }
      }
      if (oldest !== null && models.size() >= CONVERSATION_MODELS_MAX && models.get(id) == null) {
        models.remove(oldest.key);
      }
      models.put(id, JSON.stringify({ v: 1, at: at, model: record.model, visionModel: record.visionModel }));
      return true;
    } catch (_ignoreConversationModel) {
      return false;
    }
  }

  function vibeRuntimeCatalogNeedsRestart(entry, requestedModel) {
    if (trim(entry.modelConfigRevision) !== VIBE_MODEL_CONFIG_REVISION) { return true; }
    var models = entry.providerSettings && entry.providerSettings.models || [];
    requestedModel = trim(requestedModel);
    return requestedModel.length > 0 && models.length > 0 && !models.some(function (model) {
      return trim(model.id) === requestedModel || trim(model.configuredName) === requestedModel;
    });
  }

  function convertigoGatewayModelNames(options, vibeHome) {
    options = options || {};
    // An explicit model, or an explicit list, pins the offer and skips the gateway.
    var pinned = trim(options.llmGatewayModel || options.gatewayModel);
    if (pinned.length) { return [pinned]; }
    var listed = normalizeGatewayModelIds(options.gatewayModelIds || options.llmGatewayModels);
    if (listed.length) { return listed; }
    var cached = readConvertigoGatewayModelsCache(options);
    if (boolValue(options.runtimePresenceOnly, false)) {
      var known = refreshedGatewayModelList(options, vibeHome, cached);
      return known !== null ? offeredGatewayModels(known) : [CONVERTIGO_LLM_GATEWAY_MODEL];
    }
    var apiKey = boolValue(options.dryRun, false) ? "" : convertigoGatewayApiKey(options, vibeHome);
    // The server key's fingerprint goes with the list: a list read with another key (the symbol rotated, the key file
    // replaced) is read again at once, so a refused key shows in the settings. Per-user keys share the list (no mark).
    var serverKeySha = apiKey.length && !userGatewayKeysOn(options) ? gatewayKeyFingerprint(apiKey) : "";
    var keyChanged = cached !== null && trim(cached.keySha).length > 0 && serverKeySha.length > 0 && trim(cached.keySha) !== serverKeySha;
    if (!gatewayModelCatalogRefreshRequested(options) && !keyChanged && cached !== null && now() - cached.at < CONVERTIGO_LLM_GATEWAY_MODELS_CACHE_MS) { return offeredGatewayModels(cached); }
    if (apiKey.length) {
      var fetched = fetchConvertigoGatewayModelIds(options, apiKey);
      if (fetched.length) {
        var refused = {};
        try {
          var knownEfforts = cached !== null ? cached.efforts : {};
          var knownEffortsAt = cached !== null && cached.effortsAt && typeof cached.effortsAt === "object" ? cached.effortsAt : {};
          var efforts = {};
          var effortsAt = {};
          var otherGateway = !convertigoGatewayIsDefault(options);
          for (var effortIndex = 0; effortIndex < fetched.length; effortIndex++) {
            var modelName = fetched[effortIndex];
            if (gatewayClaudeModel(modelName)) {
              // Claude Code's levels: no one-token probe of its chat completions
              efforts[modelName] = CONVERTIGO_CLAUDE_EFFORTS.slice();
              continue;
            }
            var levels = Object.prototype.hasOwnProperty.call(knownEfforts, modelName) ? normalizeGatewayEfforts(knownEfforts[modelName]) : null;
            var probedAt = Number(knownEffortsAt[modelName]) || 0;
            // an explicit refresh rechecks efforts probed long ago (or before effortsAt existed), not those of the last day
            var recheck = gatewayModelCatalogRefreshRequested(options) && (probedAt <= 0 || now() - probedAt > GATEWAY_EFFORTS_REPROBE_MS);
            // a model the provider refused is probed again until it takes it
            var refusedAt = cached !== null && cached.refused && Object.prototype.hasOwnProperty.call(cached.refused, modelName) ? Number(cached.refused[modelName]) || 1 : 0;
            if (refusedAt) { refused[modelName] = refusedAt; }
            // reasoning: false in agentbridge.gateway.models: no level, and no probe
            var reasoningOff = gatewayModelSettingValue(modelName, "reasoning") === false;
            if (reasoningOff) { levels = []; }
            // an empty list is probed again at each full read on the Convertigo gateway; on another one (a server that
            // refuses reasoning_effort) it holds as long as a list of levels does
            var emptyHolds = levels !== null && !levels.length && otherGateway && probedAt > 0 && now() - probedAt < GATEWAY_EFFORTS_REPROBE_MS;
            if (!reasoningOff && options.gatewayBudgetRefused !== true && (levels === null || (!levels.length && !emptyHolds) || recheck || refusedAt)) {
              var probedLevels = probeGatewayModelEfforts(options, apiKey, modelName);
              // A timeout, quota or access error is not evidence that reasoning is unsupported.
              if (probedLevels === GATEWAY_MODEL_REFUSED) {
                refused[modelName] = now();
              } else if (probedLevels !== null) {
                levels = probedLevels;
                probedAt = now();
                delete refused[modelName];
              }
            }
            if (levels !== null) { efforts[modelName] = levels; }
            if (levels !== null && probedAt > 0) { effortsAt[modelName] = probedAt; }
          }
          writeConvertigoGatewayModelsCache(options, { at: now(), listAt: now(), keySha: serverKeySha, models: fetched, efforts: efforts, effortsAt: effortsAt, refused: refused });
        } catch (_ignoreGatewayCacheWrite) {}
        return offeredGatewayModels({ models: fetched, refused: refused });
      }
    }
    // Gateway unreachable or no key yet: last known offer, then the built-in model.
    return cached !== null ? offeredGatewayModels(cached) : [CONVERTIGO_LLM_GATEWAY_MODEL];
  }

  function configuredGatewayDefaultModel() {
    try {
      var symbol = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue(CONVERTIGO_LLM_GATEWAY_DEFAULT_MODEL_SYMBOL);
      return symbol === null || typeof symbol === "undefined" ? "" : trim(String(symbol));
    } catch (_ignoreGatewayDefaultSymbol) {
      return "";
    }
  }

  // The alias of `wanted` among the gateway names or aliases, "" when the gateway does not list it.
  function listedGatewayAlias(names, wanted) {
    wanted = trim(wanted);
    for (var i = 0; wanted.length && names && i < names.length; i++) {
      if (names[i] === wanted || gatewayModelAlias(names[i]) === wanted || gatewayModelAlias(names[i]) === gatewayModelAlias(wanted)) {
        return gatewayModelAlias(names[i]);
      }
    }
    return "";
  }

  // The model nobody chose, among the listed ones (names or aliases): the operator's symbol, else
  // CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS, else the first listed model.
  function convertigoGatewayPreferredAlias(names) {
    if (!names || !names.length) {
      return CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS;
    }
    return listedGatewayAlias(names, configuredGatewayDefaultModel())
      || listedGatewayAlias(names, CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS)
      || gatewayModelAlias(names[0]);
  }

  // The model of a session: the one the caller asked for when listed, else the model nobody chose.
  function convertigoGatewayDefaultAlias(options, names) {
    var wanted = trim(options && (options.llmGatewayDefaultModel || options.model || options.agentModel));
    return listedGatewayAlias(names, wanted) || convertigoGatewayPreferredAlias(names);
  }

  // The window of a model: its agentbridge.gateway.models setting, else the table, else 0 (none declared).
  function vibeContextWindowFor(model) {
    var key = trim(model);
    if (!key.length) {
      return 0;
    }
    var configured = gatewayModelSettingValue(key, "contextWindow");
    if (configured !== undefined) {
      return configured;
    }
    key = gatewayModelTableName(key);
    if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_CONTEXT_WINDOWS, key)) {
      return VIBE_MODEL_CONTEXT_WINDOWS[key];
    }
    for (var name in VIBE_MODEL_CONTEXT_WINDOWS) {
      if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_CONTEXT_WINDOWS, name) && gatewayModelAlias(name) === key) {
        return VIBE_MODEL_CONTEXT_WINDOWS[name];
      }
    }
    return 0;
  }

  // The output cap of a model: its setting, else the table, else 0 (none declared). A setting at or above the window
  // the table gives is left out (the setting's own window is checked when the symbol is read).
  function vibeMaxOutputTokensFor(model) {
    var key = trim(model);
    if (!key.length) {
      return 0;
    }
    var configured = gatewayModelSettingValue(key, "maxOutputTokens");
    if (configured !== undefined) {
      var knownWindow = vibeContextWindowFor(key);
      return !knownWindow || configured < knownWindow ? configured : 0;
    }
    var table = 0;
    var tableKey = gatewayModelTableName(key);
    if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_MAX_OUTPUT_TOKENS, tableKey)) {
      table = VIBE_MODEL_MAX_OUTPUT_TOKENS[tableKey];
    }
    for (var name in VIBE_MODEL_MAX_OUTPUT_TOKENS) {
      if (!table && Object.prototype.hasOwnProperty.call(VIBE_MODEL_MAX_OUTPUT_TOKENS, name) && gatewayModelAlias(name) === tableKey) {
        table = VIBE_MODEL_MAX_OUTPUT_TOKENS[name];
      }
    }
    // a window set smaller than the table's cap (Mistral Large 4 behind a gateway that gives it less) drops the cap
    var setWindow = gatewayModelSettingValue(key, "contextWindow");
    return setWindow !== undefined && table >= setWindow ? 0 : table;
  }

  // The compaction threshold of a model: its compactAt setting; else, when a setting gives its window, the threshold
  // derived from it (derivedCompactThreshold); else the table; else VIBE_AUTO_COMPACT_THRESHOLD, capped by the window
  // when one is known.
  function vibeCompactThresholdFor(model) {
    var key = trim(model);
    if (!key.length) {
      return VIBE_AUTO_COMPACT_THRESHOLD;
    }
    var setting = gatewayModelSetting(key);
    if (setting !== null) {
      var knownWindow = vibeContextWindowFor(key);
      if (setting.compactAt !== undefined && (!knownWindow || setting.compactAt < knownWindow)) {
        return setting.compactAt;
      }
      if (setting.contextWindow !== undefined) {
        return derivedCompactThreshold(setting.contextWindow, vibeMaxOutputTokensFor(key));
      }
    }
    key = gatewayModelTableName(key);
    if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_COMPACT_THRESHOLDS, key)) {
      return VIBE_MODEL_COMPACT_THRESHOLDS[key];
    }
    for (var name in VIBE_MODEL_COMPACT_THRESHOLDS) {
      if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_COMPACT_THRESHOLDS, name) && gatewayModelAlias(name) === key) {
        return VIBE_MODEL_COMPACT_THRESHOLDS[name];
      }
    }
    return VIBE_AUTO_COMPACT_THRESHOLD;
  }

  function vibeGatewayModelSpecs(options, vibeHome) {
    var names = convertigoGatewayModelNames(options, vibeHome);
    var active = convertigoGatewayDefaultAlias(options, names);
    var thinking = convertigoGatewayThinking(options);
    // llmGatewayThinking set by the caller applies to every model; otherwise a model's own default comes first.
    var explicitThinking = trim(options && (options.llmGatewayThinking || options.gatewayThinking)).length > 0;
    var specs = [], seenAlias = {};
    // Another gateway than Convertigo's (agentbridge.gateway.url): a model whose levels are not probed yet gets none, so
    // that a server which refuses reasoning_effort does not fail the turn; on the Convertigo gateway, the guess of before.
    var otherGateway = !convertigoGatewayIsDefault(options);
    for (var i = 0; i < names.length; i++) {
      var alias = gatewayModelAlias(names[i]);
      if (seenAlias[alias]) { continue; }
      seenAlias[alias] = true;
      var modelEfforts = convertigoGatewayModelEfforts(options, names[i]);
      if (modelEfforts === null && otherGateway) { modelEfforts = []; }
      specs.push({
        activeModel: active,
        name: names[i],
        alias: alias,
        provider: "convertigo",
        efforts: modelEfforts,
        thinking: gatewayEffortFor(explicitThinking ? thinking : (vibeModelDefaultThinking(names[i]) || thinking), modelEfforts),
        temperature: "1.0",
        inputPrice: vibeModelPricesFor(names[i]).inputPrice,
        outputPrice: vibeModelPricesFor(names[i]).outputPrice,
        cachedInputPrice: vibeModelPricesFor(names[i]).cachedInputPrice,
        builtIn: false,
        supportsImages: gatewayModelSupportsImages(names[i]),
        compactThreshold: vibeCompactThresholdFor(names[i]),
        contextWindow: vibeContextWindowFor(names[i]),
        maxOutputTokens: vibeMaxOutputTokensFor(names[i])
      });
    }
    return specs;
  }

  function vibeGatewayModelsFingerprint(specs) {
    // Name and thinking level: a level that a model stopped accepting rewrites the config too.
    var names = [];
    // A model with agentbridge.gateway.models settings adds its output cap and images, so that changing them rewrites
    // the homes; the others keep the fingerprint of before (no restart of every session at the upgrade).
    for (var i = 0; i < specs.length; i++) {
      names.push(specs[i].name + ":" + specs[i].thinking + ":" + (specs[i].compactThreshold || VIBE_AUTO_COMPACT_THRESHOLD) + ":" + (specs[i].contextWindow || 0) + ":" + [specs[i].inputPrice, specs[i].cachedInputPrice, specs[i].outputPrice].join("/")
        + (gatewayModelSetting(specs[i].name) !== null ? ":" + (specs[i].maxOutputTokens || 0) + ":" + (specs[i].supportsImages === true ? "images" : "text") : ""));
    }
    return names.sort().join(",");
  }

  function vibeGatewayModelSpec(options, vibeHome) {
    var specs = vibeGatewayModelSpecs(options, vibeHome);
    for (var i = 0; i < specs.length; i++) {
      if (specs[i].alias === specs[i].activeModel) { return specs[i]; }
    }
    return specs[0];
  }

  function convertigoGatewayKeyFile(options) {
    // Stable drop location for the per-user gateway key (filled by the future automatic
    // onboarding, or by hand meanwhile). The first line is the key.
    try {
      var workspaceRoot = resolveWorkspaceRoot(options || {});
      return new File(childPath(filePath(agentsDirectory(workspaceRoot)), "convertigo"), "llm-api-key");
    } catch (_ignoreGatewayKeyFile) {
      return null;
    }
  }

  function readConvertigoGatewayKeyFile(options) {
    try {
      var file = convertigoGatewayKeyFile(options);
      if (file !== null && file.isFile()) {
        var first = trim(readTextFile(file).split(/\r?\n/)[0]);
        return first.length && first.indexOf("#") !== 0 ? first : "";
      }
    } catch (_ignoreGatewayKeyRead) {}
    return "";
  }

  // The key file is the stable drop location: whenever its content changes, it replaces the key
  // of every Vibe home at the next start. The .env remembers the fingerprint of the file key it
  // was given, because file dates are useless here (the .env is copied between homes). A key
  // stored through vibeGatewayKeyStore stays until the file changes again.
  var CONVERTIGO_LLM_API_KEY_FILE_MARKER = "CONVERTIGO_LLM_API_KEY_FILE_SHA";

  function gatewayKeyFingerprint(key) {
    try {
      var digest = java.security.MessageDigest.getInstance("SHA-256").digest(new java.lang.String(String(key)).getBytes("UTF-8"));
      var hex = "";
      for (var i = 0; i < 8; i++) {
        var value = (digest[i] & 0xff).toString(16);
        hex += value.length < 2 ? "0" + value : value;
      }
      return hex;
    } catch (_ignoreKeyFingerprint) {
      return "";
    }
  }

  // The source of the key a home holds: "symbol" when agentbridge.gateway.apikey.secret gave it, so that clearing the
  // symbol on a server without a key file also takes the key away from the homes.
  var CONVERTIGO_LLM_API_KEY_SOURCE_MARKER = "CONVERTIGO_LLM_API_KEY_SOURCE";

  // fileKey/fileFingerprint: the key of the source and its fingerprint; source "symbol" (the server's symbol, which
  // always replaces another key of a home) or "file" (the key file, as before); envSource: the source marker of the home.
  function gatewayKeySyncDecision(envKey, envMarker, fileKey, fileFingerprint, envSource, source) {
    envKey = trim(envKey); envMarker = trim(envMarker); fileKey = trim(fileKey); fileFingerprint = trim(fileFingerprint);
    envSource = trim(envSource); source = trim(source) === "symbol" ? "symbol" : "file";
    var symbol = source === "symbol";
    if (!fileKey.length) {
      if (symbol) {
        // a symbol that holds no usable key: no key at all, never an older one
        return { key: "", write: envKey.length > 0, reason: "symbol_invalid", source: source };
      }
      if (envSource === "symbol" && envKey.length) {
        // the symbol was cleared and no key file is left: the key it gave goes away too
        return { key: "", write: true, reason: "symbol_cleared", source: source };
      }
      return { key: envKey, write: false, reason: "no_key_file", source: source };
    }
    if (!envKey.length) {
      return { key: fileKey, write: true, reason: "env_empty", source: source };
    }
    // a key stored from the UI after the file was applied stays until the file changes; the symbol always wins
    if (fileFingerprint.length && envMarker === fileFingerprint && (!symbol || envKey === fileKey)) {
      return { key: envKey, write: symbol !== (envSource === "symbol"), reason: symbol ? "symbol_already_applied" : "file_already_applied", source: source };
    }
    // Unknown or outdated marker: the source changed since this home was written, or the home
    // predates the marker (it may hold a placeholder typed before the real key was dropped).
    return { key: fileKey, write: true, reason: envKey === fileKey ? "marker_missing" : (symbol ? "symbol_changed" : "file_changed"), source: source };
  }

  function resolveConvertigoGatewayKey(options, vibeHome) {
    var envKey = "", envMarker = "", envSource = "";
    try {
      if (trim(vibeHome).length) {
        var parsed = readEnvFile(new File(trim(vibeHome), ".env"));
        envKey = trim(parsed.values[CONVERTIGO_LLM_API_KEY_ENV]);
        envMarker = trim(parsed.values[CONVERTIGO_LLM_API_KEY_FILE_MARKER]);
        envSource = trim(parsed.values[CONVERTIGO_LLM_API_KEY_SOURCE_MARKER]);
      }
    } catch (_ignoreGatewayEnvRead) {}
    var symbol = configuredGatewayApiKey();
    var sourceKey = symbol.set ? symbol.key : readConvertigoGatewayKeyFile(options);
    var fingerprint = sourceKey.length ? gatewayKeyFingerprint(sourceKey) : "";
    var decision = gatewayKeySyncDecision(envKey, envMarker, sourceKey, fingerprint, envSource, symbol.set ? "symbol" : "file");
    decision.fileFingerprint = fingerprint;
    return decision;
  }

  // Where the key of the server comes from, for a message: the symbol's name or the key file's path, never the key.
  function convertigoGatewayKeySourceName(options) {
    if (configuredGatewayApiKey().set) {
      return "the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL;
    }
    var file = convertigoGatewayKeyFile(options);
    return file === null ? "the agents/convertigo/llm-api-key file" : filePath(file);
  }

  function syncConvertigoGatewayKey(options, homeDir, report) {
    var decision = resolveConvertigoGatewayKey(options, filePath(homeDir));
    if (decision.write) {
      var envFile = new File(homeDir, ".env");
      if (!decision.key.length) {
        // the symbol was cleared or holds no key: the home keeps no key of it
        scrubGatewayKeyFromEnvFile(envFile);
      } else {
        writeEnvFileValue(envFile, CONVERTIGO_LLM_API_KEY_ENV, decision.key);
        if (decision.fileFingerprint.length) {
          writeEnvFileValue(envFile, CONVERTIGO_LLM_API_KEY_FILE_MARKER, decision.fileFingerprint);
        }
        writeEnvFileValue(envFile, CONVERTIGO_LLM_API_KEY_SOURCE_MARKER, decision.source === "symbol" ? "symbol" : "file");
      }
      if (report && report.copied) { report.copied.push(".env"); }
      try {
        if (decision.reason === "file_changed" || decision.reason === "symbol_changed") {
          log.info("Convertigo agent key replaced from " + convertigoGatewayKeySourceName(options) + " in " + filePath(homeDir));
        } else if (decision.reason === "symbol_cleared") {
          log.info("Convertigo agent key removed from " + filePath(homeDir) + ": the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + " was cleared");
        }
      } catch (_ignoreKeySyncLog) {}
    }
    if (decision.reason === "symbol_invalid") {
      try { log.warn("The global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + " holds no valid gateway key: the Convertigo agent has none"); } catch (_ignoreInvalidKeyLog) {}
    }
    return decision;
  }

  // ---- No Code per-user gateway key (tigo-nocode-contract.md section 8) ----
  // On a server whose C8Oforms issues one gateway key per user (APIV2_TigoUserKey), a No Code agent on the Convertigo
  // gateway runs on its user's key only. The Assistant gets that key server side, keeps it in server memory behind an
  // opaque handle (gatewayKeyHandle) and passes the handle; the Bridge puts the key in the agent's environment at launch.
  // It is never written to the workspace key file, a home .env or a log, and nothing falls back to the server key: a
  // missing, expired or foreign handle refuses the call (gateway_credential_missing). The Studio keeps its key file.
  var USER_GATEWAY_KEY_PROJECT = "C8Oforms";
  var USER_GATEWAY_KEY_SEQUENCE = "APIV2_TigoUserKey";
  // the server's registration with TigoAccess (piece A3): without it C8Oforms answers not_configured, the server is not
  // in the per-user scheme yet and keeps its shared key; once registered, not again until the symbol is deliberately
  // removed (userGatewayKeysSettle)
  var USER_GATEWAY_KEY_SERVER_SYMBOL = "C8Oforms.tigo.server.id";
  var USER_GATEWAY_KEY_HANDLE_PATTERN = /^lib_ConvertigoAssistant\.gatewayKey\.[A-Za-z0-9_-]{8,128}$/;
  var USER_GATEWAY_KEY_PATTERN = /^sk-[A-Za-z0-9_-]{16,256}$/;

  // What the engine says of the registration now: "on" (C8Oforms loaded with APIV2_TigoUserKey, C8Oforms.tigo.server.id
  // set), "off" (the same C8Oforms and sequence, and a symbol table that is loaded but holds no server id: an admin
  // removed or emptied the symbol) or "unknown" (C8Oforms or its sequence missing, being reloaded or redeployed, an
  // empty symbol table, any read that throws). Only "off" can end the per-user mode, and only once confirmed.
  function userGatewayKeyRegistration() {
    try {
      var manager = Engine.theApp.databaseObjectsManager;
      var project = manager.getOriginalProjectByName(USER_GATEWAY_KEY_PROJECT);
      if (project == null) {
        return "unknown";
      }
      // getSequenceByName throws for a missing sequence on the engine: caught below, "unknown"
      if (project.getSequenceByName(USER_GATEWAY_KEY_SEQUENCE) == null) {
        return "unknown";
      }
      var server = manager.symbolsGetValue(USER_GATEWAY_KEY_SERVER_SYMBOL);
      if (server !== null && typeof server !== "undefined" && trim(String(server)).length > 0) {
        return "on";
      }
      // The engine reloads its global symbols by clearing the table and filling it again (a clear-import from the
      // console, reloadSymbolsFromFile on a shared workspace, where a missing file gives an empty table): an empty table
      // is a reload, never a removal. A table being filled again is caught by the confirmation.
      var names = manager.symbolsGetNames();
      if (names == null || Number(names.size()) <= 0) {
        return "unknown";
      }
      return "off";
    } catch (_ignoreRegistrationRead) {
      return "unknown";
    }
  }

  function userGatewayKeySequenceAvailable() {
    return userGatewayKeyRegistration() === "on";
  }

  function engineIsStudio() {
    try {
      return Engine.isStudioMode() == true;
    } catch (_ignoreNoStudioMode) {
      return false;
    }
  }

  // Once seen on this engine, the per-user path stays on while the registration cannot be read for sure: a C8Oforms
  // reloaded or redeployed without APIV2_TigoUserKey for a while, a symbol table being reloaded or a read that throws
  // must not put the server key back, nor let an unconfined agent start while other agents hold their users' keys.
  // Only a deliberate removal ends it (userGatewayKeysSettle). lib_ConvertigoMCP reads the same flag
  // (js/user_key_server_policy.js), so its agent tools follow.
  var USER_GATEWAY_KEYS_SEEN = "lib_ConvertigoAgentBridge.userGatewayKeysSeen";
  // When the registration was first read "off" while the mode was on: the removal is confirmed once every read for
  // USER_GATEWAY_KEYS_RELEASE_CONFIRM_MS says "off" (a symbol table refilled by the engine is back within milliseconds).
  var USER_GATEWAY_KEYS_OFF_SINCE = "lib_ConvertigoAgentBridge.userGatewayKeysOffSince";
  var USER_GATEWAY_KEYS_RELEASE_CONFIRM_MS = 1500;
  var USER_GATEWAY_KEYS_RELEASE_POLL_MS = 250;
  var userGatewayKeysSleep = function (ms) {
    Thread.sleep(ms);
  };
  var userGatewayKeysReleasing = false;

  function userGatewayKeysSeen(mark) {
    try {
      var store = getServerStore();
      if (store === null) {
        return false;
      }
      if (mark === true) {
        store.set(USER_GATEWAY_KEYS_SEEN, "true");
        return true;
      }
      if (mark === false) {
        store.set(USER_GATEWAY_KEYS_SEEN, "false");
        return false;
      }
      var value = store.get(USER_GATEWAY_KEYS_SEEN);
      return value !== null && typeof value !== "undefined" && String(value) === "true";
    } catch (_ignoreSeen) {
      return false;
    }
  }

  // the time of the first "off" read of a removal being confirmed (0: none); reset: forget it
  function userGatewayKeysOffSince(reset) {
    try {
      var store = getServerStore();
      if (store === null) {
        return 0;
      }
      if (reset === true) {
        store.set(USER_GATEWAY_KEYS_OFF_SINCE, "");
        return 0;
      }
      var since = Number(String(store.get(USER_GATEWAY_KEYS_OFF_SINCE) || ""));
      if (since > 0) {
        return since;
      }
      since = now();
      store.set(USER_GATEWAY_KEYS_OFF_SINCE, String(since));
      return since;
    } catch (_ignoreOffSince) {
      return 0;
    }
  }

  // The processes started in per-user mode: each holds its user's key in its environment (Vibe, Claude Code on a gateway
  // model) or runs on its rules. Before the mode ends they are stopped, as the idle sweep stops one, so that no
  // unconfined agent started afterwards can read a key in their /proc/<pid>/environ. Their conversations go on at the next
  // message, on the server's key (Vibe resumes its session). true when none is left.
  function stopUserGatewayKeyAgents() {
    var registry = getRegistry();
    var entries = registryEntries(registry);
    var current = now();
    var left = 0;
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      if (!entry || entry.userGatewayKeys !== true) {
        continue;
      }
      try {
        stopSweptEntry(registry, entry, "user_gateway_keys_off", current);
      } catch (_ignoreUserKeyAgentStop) {}
      if (processAlive(entry.process)) {
        left++;
        // keep it known: the next call stops it again
        try { registry.put(entry.handle, entry); } catch (_ignoreKeepEntry) {}
      }
    }
    return left === 0;
  }

  // Whether the per-user mode is on now, for a server (not the Studio): reads the registration, marks it seen when "on",
  // and ends the mode on a confirmed removal. The first call that reads "off" confirms it by reading again for
  // USER_GATEWAY_KEYS_RELEASE_CONFIRM_MS (counted from the first "off" read, so a later call waits less or not at all);
  // any other read on the way keeps the mode. Then the agents started in per-user mode are stopped and the mode ends;
  // one that cannot be stopped keeps it on (the next call tries again). Registering again turns it on at the next read.
  function userGatewayKeysSettle() {
    var state = userGatewayKeyRegistration();
    if (state === "on") {
      userGatewayKeysOffSince(true);
      return userGatewayKeysSeen(true);
    }
    if (!userGatewayKeysSeen()) {
      return false;
    }
    if (state !== "off") {
      userGatewayKeysOffSince(true);
      return true;
    }
    var since = userGatewayKeysOffSince(false);
    if (since <= 0) {
      return true;
    }
    while (now() - since < USER_GATEWAY_KEYS_RELEASE_CONFIRM_MS) {
      userGatewayKeysSleep(Math.max(1, Math.min(USER_GATEWAY_KEYS_RELEASE_POLL_MS, USER_GATEWAY_KEYS_RELEASE_CONFIRM_MS - (now() - since))));
      state = userGatewayKeyRegistration();
      if (state !== "off") {
        userGatewayKeysOffSince(true);
        return state === "on" ? userGatewayKeysSeen(true) : true;
      }
    }
    if (!userGatewayKeysSeen()) {
      // another call ended it meanwhile
      return false;
    }
    // the stops below must not settle again (an event, a sweep): the mode is on until they are done
    if (userGatewayKeysReleasing) {
      return true;
    }
    var stopped = false;
    userGatewayKeysReleasing = true;
    try {
      stopped = stopUserGatewayKeyAgents();
    } finally {
      userGatewayKeysReleasing = false;
    }
    if (!stopped) {
      logConfigurationWarning("Per-user Tigo keys: the registration of this server was removed, but an agent started with a user's key could not be stopped; the per-user mode stays on");
      return true;
    }
    userGatewayKeysSeen(false);
    userGatewayKeysOffSince(true);
    // written even in a request kept out of the logs (nolog): the administrator sees the mode end
    logConfigurationWarning("Per-user Tigo keys: the global symbol " + USER_GATEWAY_KEY_SERVER_SYMBOL + " was removed; the per-user mode ended and the agents started with users' keys were stopped");
    return false;
  }

  // A server (not the Studio) whose C8Oforms issues user keys, or did and whose registration cannot be read for sure:
  // whatever the profile of a call, its agents must not read the No Code agents' environment.
  function serverUsesUserGatewayKeys() {
    if (engineIsStudio()) {
      return false;
    }
    return userGatewayKeysSettle();
  }

  // true where the per-user path is the only one: a No Code session, on a server whose C8Oforms issues user keys (or
  // did, while its removal is not confirmed)
  function userGatewayKeysOn(options) {
    if (normalizeSkillProfile(options || {}) !== "nocode" || engineIsStudio()) {
      return false;
    }
    return userGatewayKeysSettle();
  }

  function userGatewayKeyHandle(options) {
    options = options || {};
    return trim(options.gatewayKeyHandle || optionOrRequest(options, "gatewayKeyHandle"));
  }

  // {key, fingerprint, handle, reason}: reason "ok", or why there is no key (missing, invalid, expired, foreign)
  function userGatewayCredential(options) {
    options = options || {};
    var handle = userGatewayKeyHandle(options);
    var none = function (reason) { return { key: "", fingerprint: "", handle: handle, reason: reason }; };
    if (!handle.length) {
      return none("missing");
    }
    if (!USER_GATEWAY_KEY_HANDLE_PATTERN.test(handle)) {
      return none("invalid");
    }
    var raw = serverSecretGet(handle);
    if (!raw.length) {
      return none("expired");
    }
    var bundle = null;
    try { bundle = JSON.parse(raw); } catch (_ignoreBadBundle) {}
    if (!bundle || typeof bundle !== "object") {
      return none("invalid");
    }
    var owner = trim(bundle.owner);
    var user = trim(options.userId || options.ownerKey);
    if (!owner.length || !user.length || owner !== user) {
      return none("foreign");
    }
    var key = trim(bundle.key);
    if (!USER_GATEWAY_KEY_PATTERN.test(key)) {
      return none("invalid");
    }
    var fingerprint = gatewayKeyFingerprint(key);
    // expired for a new start; a running process may go on with the key it already holds (acceptFingerprint)
    if (!(Number(bundle.expiresAt) > now()) && !(trim(options.acceptFingerprint).length && trim(options.acceptFingerprint) === fingerprint)) {
      return none("expired");
    }
    return { key: key, fingerprint: fingerprint, handle: handle, reason: "ok" };
  }

  // Condition 8 of the A4 security review: the keys an entry was given stay with it, in memory only, so that its events
  // are redacted after the handle it started with is purged or replaced (the Assistant renews the same key under a new
  // handle). A non-enumerable property: JSON.stringify, for...in and Object.keys never see it.
  var ENTRY_GATEWAY_KEYS_PROPERTY = "__gatewayRedactionKeys";
  var ENTRY_GATEWAY_KEYS_MAX = 8;

  function entryRedactionKeys(entry) {
    var keys = entry ? entry[ENTRY_GATEWAY_KEYS_PROPERTY] : null;
    return Array.isArray(keys) ? keys : [];
  }

  function keepEntryRedactionKey(entry, key) {
    if (!USER_GATEWAY_KEY_PATTERN.test(trim(key))) {
      return;
    }
    var keys = entryRedactionKeys(entry);
    if (keys.indexOf(String(key)) >= 0) {
      return;
    }
    // the first key is the one the process environment holds: it stays, the others make room
    var kept = keys.length < ENTRY_GATEWAY_KEYS_MAX ? keys : [keys[0]].concat(keys.slice(keys.length - ENTRY_GATEWAY_KEYS_MAX + 2));
    Object.defineProperty(entry, ENTRY_GATEWAY_KEYS_PROPERTY, {
      value: kept.concat([String(key)]), enumerable: false, writable: true, configurable: true
    });
  }

  // The key the process environment holds, from the entry's memory (by its fingerprint): "" without one.
  function entryHeldGatewayKey(entry) {
    var keys = entryRedactionKeys(entry);
    for (var i = 0; i < keys.length; i++) {
      if (gatewayKeyFingerprint(keys[i]) === trim(entry.gatewayKeyFingerprint)) {
        return keys[i];
      }
    }
    return "";
  }

  // At its start and at each prompt: the user's key behind the handle it was given joins the entry's redaction keys, and
  // a newer handle of the same key replaces the one it started with. True when the handle holds a key of its user.
  function rememberEntryGatewayKey(entry, options) {
    if (!entry || entry.userGatewayKeys !== true) {
      return false;
    }
    var credential = userGatewayCredential(options);
    if (credential.reason !== "ok") {
      return false;
    }
    keepEntryRedactionKey(entry, credential.key);
    if (credential.fingerprint === trim(entry.gatewayKeyFingerprint) && credential.handle !== trim(entry.gatewayKeyHandle)) {
      entry.gatewayKeyHandle = credential.handle;
    }
    return true;
  }

  // The user's keys a running entry holds, for redaction only: those it kept in memory, and the one behind its handle
  // even past its lifetime.
  function entryGatewayKeysForRedaction(entry) {
    if (!entry || entry.userGatewayKeys !== true) {
      return [];
    }
    if (trim(entry.gatewayKeyHandle).length) {
      try {
        var bundle = JSON.parse(serverSecretGet(entry.gatewayKeyHandle) || "null");
        var key = bundle ? trim(bundle.key) : "";
        if (USER_GATEWAY_KEY_PATTERN.test(key) && gatewayKeyFingerprint(key) === trim(entry.gatewayKeyFingerprint)) {
          keepEntryRedactionKey(entry, key);
        }
      } catch (_ignoreRedactionKey) {}
    }
    return entryRedactionKeys(entry);
  }

  // The floor under the known keys, for an entry with a per-user key: any key-shaped token in its events and stderr.
  // A letter or digit right before "sk-" is part of a word ("desk-booking-...", "risk-assessment-..."), not a key,
  // except at the end of an ANSI color code ("\u001b[1m"), a percent-encoded byte ("%20", "%3D") or an escaped "\n".
  // A new RegExp at each use: the stdout and stderr readers of an entry redact in two threads, and a shared /g
  // expression keeps its lastIndex between them.
  var USER_GATEWAY_KEY_FLOOR_SOURCE = "(^|[^A-Za-z0-9]|\\u001b\\[[0-9;]*m|%[0-9A-Fa-f]{2}|\\\\[nrt])sk-[A-Za-z0-9_-]{16,}";

  function userGatewayKeyFloor(global) {
    return new RegExp(USER_GATEWAY_KEY_FLOOR_SOURCE, global ? "g" : "");
  }

  function replacePatternInStrings(value, pattern, replacement, depth) {
    if (depth > 12 || value === null || typeof value === "undefined") {
      return value;
    }
    if (typeof value === "string") {
      return value.replace(pattern, replacement);
    }
    if (Array.isArray(value)) {
      return value.map(function (item) { return replacePatternInStrings(item, pattern, replacement, depth + 1); });
    }
    if (typeof value === "object") {
      var copy = {};
      for (var name in value) {
        if (Object.prototype.hasOwnProperty.call(value, name)) {
          copy[name] = replacePatternInStrings(value[name], pattern, replacement, depth + 1);
        }
      }
      return copy;
    }
    return value;
  }

  function containsPattern(value, pattern, depth) {
    if (depth > 12 || value === null || typeof value === "undefined") {
      return false;
    }
    if (typeof value === "string") {
      return pattern.test(value);
    }
    if (typeof value === "object") {
      for (var name in value) {
        if (Object.prototype.hasOwnProperty.call(value, name) && containsPattern(value[name], pattern, depth + 1)) {
          return true;
        }
      }
    }
    return false;
  }

  function replaceInStrings(value, search, replacement, depth) {
    if (depth > 12 || value === null || typeof value === "undefined") {
      return value;
    }
    if (typeof value === "string") {
      return value.indexOf(search) >= 0 ? value.split(search).join(replacement) : value;
    }
    if (Array.isArray(value)) {
      return value.map(function (item) { return replaceInStrings(item, search, replacement, depth + 1); });
    }
    if (typeof value === "object") {
      var copy = {};
      for (var name in value) {
        if (Object.prototype.hasOwnProperty.call(value, name)) {
          copy[name] = replaceInStrings(value[name], search, replacement, depth + 1);
        }
      }
      return copy;
    }
    return value;
  }

  function containsString(value, search, depth) {
    if (depth > 12 || value === null || typeof value === "undefined") {
      return false;
    }
    if (typeof value === "string") {
      return value.indexOf(search) >= 0;
    }
    if (typeof value === "object") {
      for (var name in value) {
        if (Object.prototype.hasOwnProperty.call(value, name) && containsString(value[name], search, depth + 1)) {
          return true;
        }
      }
    }
    return false;
  }

  // An agent allowed a shell can print its own key (env, /proc/self/environ): it never travels further in an event of
  // the Bridge (the panel, the conversation record, the feedback). What the runtime itself writes (its journal) and
  // what it sends its model stay outside the Bridge (docs/nocode-user-keys.md).
  function redactUserGatewayKey(entry, data) {
    if (!entry || entry.userGatewayKeys !== true) {
      return data;
    }
    var keys = entryGatewayKeysForRedaction(entry);
    for (var i = 0; i < keys.length; i++) {
      if (containsString(data, keys[i], 0)) {
        data = replaceInStrings(data, keys[i], "sk-***", 0);
      }
    }
    return containsPattern(data, userGatewayKeyFloor(false), 0) ? replacePatternInStrings(data, userGatewayKeyFloor(true), "$1sk-***", 0) : data;
  }

  // What a running entry was started with, to check its user's key again at a prompt (the prompt's handle first).
  function entryGatewayKeyOptions(entry, options) {
    options = options || {};
    return {
      skillProfile: "nocode",
      provider: entry.provider,
      vibeProfile: entry.vibeProfile,
      model: entry.model,
      gatewayKeyHandle: trim(options.gatewayKeyHandle) || trim(entry.gatewayKeyHandle),
      userId: trim(entry.ownerKey) || trim(entry.userId),
      acceptFingerprint: trim(entry.gatewayKeyFingerprint)
    };
  }

  // Does this runtime call the gateway? Vibe on the convertigo profile, Claude Code on a gateway model (provider/model).
  function runtimeUsesGateway(provider, options) {
    provider = normalizeProvider(provider);
    if (provider === "vibe" || provider === "convertigo") {
      return provider === "convertigo" || resolveVibeProfile(options || {}) === "convertigo";
    }
    if (provider === "claude") {
      // claudeGatewayModel (agent_bridge_claude.js)
      var model = trim((options || {}).model || (options || {}).agentModel);
      return model.indexOf("/") > 0 && !/^claude-/.test(model);
    }
    return false;
  }

  // The fingerprint of the server's gateway key an agent on the gateway would start with now: "" with per-user keys
  // (gatewayKeyFingerprint follows them) or off the gateway, "none" without a key. A running process started with another
  // one (agentbridge.gateway.apikey.secret rotated or cleared, the key file replaced) restarts on its conversation, as for
  // a user's new key: it read its key once, at its start.
  function serverGatewayKeyFingerprint(provider, options, vibeHome) {
    if (userGatewayKeysOn(options) || !runtimeUsesGateway(provider, options)) {
      return "";
    }
    var key = convertigoGatewayApiKey(options, vibeHome);
    return key.length ? gatewayKeyFingerprint(key) : "none";
  }

  function serverGatewayKeyChanged(entry, provider, options) {
    var started = trim(entry && entry.serverGatewayKeyFingerprint);
    return started.length > 0 && started !== serverGatewayKeyFingerprint(provider, options, trim(entry.vibeHome));
  }

  // On a multi-user server an agent must not read another agent's /proc/<pid>/environ, where the per-user key is. The
  // Landlock helper gives a confined process /proc/self and the system-wide files only, and Landlock refuses ptrace
  // (hence /proc/<pid>/environ) across domains. An unconfined process of the engine's user reads every agent's
  // environment: with per-user keys on, a No Code agent runs confined, or without native tools (mcp-only).
  // noCodeSandbox: what noCodeSessionSandbox gave Vibe (null: none); Claude Code and Codex are not confined.
  function userGatewayKeyIsolationRefusal(options, provider, noCodeSandbox) {
    // every agent of such a server, whatever its profile or caller (a WEB_ADMIN low-code session too): Landlock does
    // not hold an unconfined reader back
    if (!serverUsesUserGatewayKeys()) {
      return null;
    }
    provider = normalizeProvider(provider);
    if ((provider === "vibe" || provider === "convertigo") && noCodeSandbox && noCodeSandbox.confined === true
        && (noCodeSandbox.policy === "files" || noCodeSandbox.policy === "mcp-only")) {
      return null;
    }
    return {
      ok: false,
      status: "failed",
      code: "agent_isolation_unavailable",
      error: "agent_isolation_unavailable: This agent cannot run isolated from the other users' agents on this server. "
        + "With per-user Tigo keys, only a No Code agent confined by Landlock (files or mcp-only) runs here.",
      timestamp: now()
    };
  }

  // null, or the refusal of a call that needs the user's key and has none. No fallback to the server key.
  function userGatewayKeyRefusal(options, provider) {
    if (!userGatewayKeysOn(options) || !runtimeUsesGateway(provider, options)) {
      return null;
    }
    var credential = userGatewayCredential(options);
    if (credential.reason === "ok") {
      return null;
    }
    return {
      ok: false,
      status: "failed",
      code: "gateway_credential_missing",
      reason: credential.reason,
      error: "gateway_credential_missing: The Tigo key of this account is not available. Try again in a moment.",
      timestamp: now()
    };
  }

  // null, or the refusal of a call on another user's process. On a server with per-user keys a process (a prewarmed
  // spare or a kept-alive one included) belongs to the user it started for, whose key its environment holds: another
  // user's start on its handle neither takes it, nor restarts it on that user's key with its session, and another user's
  // prompt does not run on its key. The process is left as it is. requireUser: a call without a user is refused too (a
  // start; a prompt that names no user is checked by its key handle, userGatewayCredential).
  function userGatewayKeyOwnerRefusal(entry, options, requireUser) {
    if (!entry || !serverUsesUserGatewayKeys()) {
      return null;
    }
    var owner = trim(entry.ownerKey);
    if (!owner.length) {
      return null;
    }
    options = options || {};
    var user = trim(options.userId || optionOrRequest(options, "userId"));
    if (user === owner || (!user.length && requireUser !== true)) {
      return null;
    }
    return {
      ok: false,
      status: "failed",
      code: "conversation_not_owned",
      error: "conversation_not_owned: This agent session belongs to another user.",
      timestamp: now()
    };
  }

  // The per-user key replaces whatever the engine's environment or a home .env held: a No Code process gets its user's
  // key, or no gateway key at all. unset: the names the process must not inherit from the engine (startProcess).
  function applyUserGatewayKey(env, options, provider) {
    var applied = { on: false, fingerprint: "", handle: "", unset: [] };
    if (!userGatewayKeysOn(options)) {
      return applied;
    }
    applied.on = true;
    delete env[CONVERTIGO_LLM_API_KEY_ENV];
    delete env[CONVERTIGO_LLM_API_KEY_FILE_MARKER];
    applied.unset = [CONVERTIGO_LLM_API_KEY_ENV, CONVERTIGO_LLM_API_KEY_FILE_MARKER];
    if (runtimeUsesGateway(provider, options)) {
      var credential = userGatewayCredential(options);
      if (credential.reason === "ok") {
        if (normalizeProvider(provider) !== "claude") {
          env[CONVERTIGO_LLM_API_KEY_ENV] = credential.key;
        }
        applied.fingerprint = credential.fingerprint;
        applied.handle = credential.handle;
      }
    }
    return applied;
  }

  // ---- Gateway budget exhaustion (tigo-nocode-contract.md section 6) ----
  // LiteLLM refuses a request over a budget with the error type "budget_exceeded" (BudgetExceededError, turned into a
  // ProxyException by auth_exception_handler.py): HTTP 429 on 1.99.1, 422 from 1.104 on. The type decides, never the
  // status. A member budget refusal carries the entity team_member (scope member, whatever field or message holds it).
  // Its message names the level:
  //   "Budget has been exceeded! Key=<descriptor> Current cost: X, Max budget: Y"            key
  //   "ExceededBudget: Key over <duration> budget. Spend=..., Limit=..."                       key
  //   "Budget has been exceeded! User=<id> in Team=<id> Current cost: X, Max budget: Y"      member
  //   "Budget has been exceeded! Team=<id> Current cost: X, Max budget: Y"                     team
  //   "ExceededBudget: Team=<id> over <duration> budget. ..."                                  team
  //   "ExceededBudget: User=<id> over budget. Spend=X, Budget=Y"                               user
  //   "ExceededBudget: End User=<id> over budget. ..."                                         user
  //   "Budget has been exceeded! Current cost: X, Max budget: Y" (the member check of the key
  //   authentication, an organisation, a project, a tag, the proxy itself)                    unknown
  // An RPM/TPM limit ("Rate limit exceeded for ...") or an upstream 429 is not a budget: it keeps its retryable
  // handling. The Bridge is the first trusted component that sees the runtime's failure: from here on the error is
  // {code: "budget_exceeded", scope, retryable: false}, without the gateway message or any entity id.
  var GATEWAY_BUDGET_SCOPES = ["member", "team", "key", "user", "unknown"];
  var GATEWAY_BUDGET_MESSAGE = "budget_exceeded: The Tigo budget is used up.";
  var GATEWAY_BUDGET_EVENT_TYPES = { "turn/error": true, "acp/response_error": true, "error": true, "stderr": true, "turn/failed": true };

  function gatewayErrorTexts(value, depth, out) {
    if (value === null || value === undefined || depth > 6 || out.length > 60) {
      return out;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      out.push(String(value));
      return out;
    }
    if (typeof value === "object") {
      for (var name in value) {
        if (Object.prototype.hasOwnProperty.call(value, name)) {
          if (name === "type" || name === "code" || name === "errorType") {
            out.push(name + ":" + String(value[name]));
          }
          gatewayErrorTexts(value[name], depth + 1, out);
        }
      }
      return out;
    }
    try { out.push(String(value)); } catch (_ignoreText) {}
    return out;
  }

  function gatewayBudgetScope(text) {
    if (/(^|[^A-Za-z0-9_])team_member([^A-Za-z0-9_]|$)|\bTeam Member\b/i.test(text)) { return "member"; }
    if (/\bUser=\S+\s+in\s+Team=/.test(text)) { return "member"; }
    if (/\bEnd User=/.test(text)) { return "user"; }
    if (/\bKey=|\bKey over\b/.test(text)) { return "key"; }
    if (/\bTeam=/.test(text)) { return "team"; }
    if (/ExceededBudget:\s*User=/.test(text)) { return "user"; }
    return "unknown";
  }

  // {code: "budget_exceeded", scope, retryable: false} for a LiteLLM budget refusal (an error object, its text, or an
  // already normalized error), else null
  function gatewayBudgetError(value) {
    if (value && typeof value === "object" && value.code === "budget_exceeded" && GATEWAY_BUDGET_SCOPES.indexOf(value.scope) >= 0) {
      return { code: "budget_exceeded", scope: value.scope, retryable: false };
    }
    if (value && typeof value === "object" && value.budget && typeof value.budget === "object") {
      var announced = gatewayBudgetError(value.budget);
      if (announced !== null) {
        return announced;
      }
    }
    var text = gatewayErrorTexts(value, 0, []).join("\n");
    if (!text.length) {
      return null;
    }
    var typed = /(^|[^A-Za-z0-9_])budget_exceeded([^A-Za-z0-9_]|$)/.test(text);
    var worded = /Budget has been exceeded!|ExceededBudget:/.test(text);
    if (!typed && !worded) {
      return null;
    }
    return { code: "budget_exceeded", scope: gatewayBudgetScope(text), retryable: false };
  }

  // The data of an error event (or a stderr line) that carries a budget refusal: the normalized error, the turn's
  // request id and provider, a neutral message; never the gateway message, a key descriptor or an entity id.
  function normalizedBudgetEventData(type, data) {
    if (GATEWAY_BUDGET_EVENT_TYPES[type] !== true || !data || typeof data !== "object" || data.budgetNormalized === true) {
      return data;
    }
    var budget = gatewayBudgetError(data);
    if (budget === null) {
      return type === "stderr" ? data : providerErrorEventData(data);
    }
    if (type === "stderr") {
      return { line: "[gateway] " + GATEWAY_BUDGET_MESSAGE, code: budget.code, scope: budget.scope, retryable: false, budgetNormalized: true };
    }
    var normalized = { code: budget.code, scope: budget.scope, retryable: false, budget: budget, message: GATEWAY_BUDGET_MESSAGE, budgetNormalized: true };
    ["requestId", "method", "provider", "phase", "turnId", "threadId", "sessionId"].forEach(function (name) {
      if (data[name] !== null && typeof data[name] !== "undefined") {
        normalized[name] = data[name];
      }
    });
    return normalized;
  }

  // ---- Credit and errors of the model provider ----
  // The runtime passes the provider's text through: "Client error '402 Payment Required' for url ... Out of credits. Top
  // up...", "You're out of Vibe allowance." (Vibe -31001, data.reason usage_limit), "API error occurred: Status 402.
  // Body: {...}" (the provider SDK). Users read them raw, with urls and bodies (feedback groups 7263f120, 091122d2,
  // 7e04eaa0). An error event that carries one becomes {code, status, retryable, message} saying what happened and what
  // to do: provider_credit_exhausted (402, out of credits or allowance), provider_rate_limited (429), provider_error
  // (another 4xx, a 5xx). A key refused (401, 403, 407), a gateway budget, a model refused or a refused sign-in keep
  // their own handling; nothing of the provider's body or url is kept.
  var PROVIDER_CREDIT_TEXT = /out of credits|out of (?:vibe )?allowance|(?:^|[^a-z_])usage_limit(?:[^a-z_]|$)|insufficient[_ ](?:credits?|balance|funds|quota)|payment required|top up your/i;
  var PROVIDER_STATUS_TEXT = /API error occurred:\s*Status (\d{3})|(?:Client|Server) error '(\d{3})[^']*' for url '?([^'\s]*)/i;
  // the Convertigo MCP or another local server answering an HTTP error is no provider
  var PROVIDER_LOCAL_URL = /^https?:\/\/(?:localhost|127\.|\[::1\])|\/convertigo\/api\//i;

  // {code, status, retryable, message} of a provider's credit or error text, or null.
  function providerErrorOf(data) {
    if (!data || typeof data !== "object" || data.authRefusal || data.modelRefused || data.budget || data.providerNormalized === true) {
      return null;
    }
    var text = gatewayErrorTexts(data, 0, []).join("\n");
    if (!text.length) {
      return null;
    }
    var found = PROVIDER_STATUS_TEXT.exec(text);
    var status = found ? Number(found[1] || found[2]) : 0;
    if (found && found[3] && PROVIDER_LOCAL_URL.test(found[3])) {
      return null;
    }
    if (status === 401 || status === 403 || status === 407) {
      return null;
    }
    if (status === 402 || PROVIDER_CREDIT_TEXT.test(text)) {
      var reset = /\bIt resets on ([^.\n]{3,40})\./.exec(text);
      return { code: "provider_credit_exhausted", status: status || 402, retryable: false,
        message: "provider_credit_exhausted: The model provider's credit or allowance for this account is used up" + (reset ? " (it resets on " + trim(reset[1]) + ")" : "")
          + ". Top up the provider account or wait for the allowance to renew, or choose another model or agent in the settings; then send the message again." };
    }
    if (status === 429) {
      return { code: "provider_rate_limited", status: 429, retryable: true,
        message: "provider_rate_limited: The model provider limits the requests of this account (status 429). Wait a minute, then send the message again." };
    }
    if (status >= 500 && status <= 599) {
      return { code: "provider_error", status: status, retryable: true,
        message: "provider_error: The model provider answered with an error (status " + status + "). Try again in a few minutes, or choose another model." };
    }
    if (status >= 400 && status <= 499) {
      return { code: "provider_error", status: status, retryable: false,
        message: "provider_error: The model provider refused the request (status " + status + "). Send the message again; if it fails again, choose another model or start a new conversation." };
    }
    return null;
  }

  // The data of an error event that carries a provider's credit or error text: the translated error, the turn's ids.
  function providerErrorEventData(data) {
    var provider = providerErrorOf(data);
    if (provider === null) {
      return data;
    }
    var normalized = { code: provider.code, status: provider.status, retryable: provider.retryable, message: provider.message,
      error: { code: provider.code, status: provider.status, message: provider.message }, providerError: provider, providerNormalized: true };
    ["requestId", "method", "provider", "phase", "turnId", "threadId", "sessionId"].forEach(function (name) {
      if (data[name] !== null && typeof data[name] !== "undefined") {
        normalized[name] = data[name];
      }
    });
    return normalized;
  }

  // Vibe 3.1 reports any 429 as "Rate limit exceeded" (ACP -31001), the gateway's body dropped: the runtime's budget
  // hook (sandbox/python/c8o_gateway_budget.py) prints GATEWAY_BUDGET_MARKER {"scope": ...} on stderr when the 4xx it
  // reads is a budget refusal (by its type), and gives up instead of retrying. The Bridge keeps it for the error of the turn.
  var GATEWAY_BUDGET_MARKER = "C8O_GATEWAY_BUDGET_EXCEEDED";

  function noteGatewayBudgetMarker(entry, line) {
    var text = trim(line);
    if (text.indexOf(GATEWAY_BUDGET_MARKER) !== 0 || !entry || normalizeProvider(entry.provider) !== "vibe" || trim(entry.vibeProfile) !== "convertigo") {
      return false;
    }
    var scope = "unknown";
    try {
      var parsed = JSON.parse(trim(text.substring(GATEWAY_BUDGET_MARKER.length)));
      if (parsed && GATEWAY_BUDGET_SCOPES.indexOf(parsed.scope) >= 0) {
        scope = parsed.scope;
      }
    } catch (_ignoreBadMarker) {}
    var first = !entry.gatewayBudgetRefusal;
    entry.gatewayBudgetRefusal = { code: "budget_exceeded", scope: scope, retryable: false, at: now() };
    if (first) {
      pushEvent(entry, "gateway/budget_exceeded", { code: "budget_exceeded", scope: scope, retryable: false });
    }
    return true;
  }

  // stdout and stderr have a reader thread each: the marker printed before Vibe's error can be read after it. A
  // rate-limited prompt error of a Vibe on the gateway waits for it a little (the stdout reader, on this error only).
  var GATEWAY_BUDGET_MARKER_WAIT_MS = 500;

  function awaitGatewayBudgetMarker(entry, error) {
    if (!entry || entry.gatewayBudgetRefusal || normalizeProvider(entry.provider) !== "vibe" || trim(entry.vibeProfile) !== "convertigo") {
      return;
    }
    var code = error && typeof error === "object" ? Number(error.code) : 0;
    // -31001: Vibe's 429 (LiteLLM 1.99.1); a 422 (LiteLLM 1.104 on) is not retried and comes as another error
    if (code !== -31001 && !/rate limit|429|422|budget/i.test(gatewayErrorTexts(error, 0, []).join(" "))) {
      return;
    }
    var deadline = now() + GATEWAY_BUDGET_MARKER_WAIT_MS;
    while (!entry.gatewayBudgetRefusal && now() < deadline) {
      try { java.lang.Thread.sleep(25); } catch (_ignoreMarkerWait) { return; }
    }
  }

  // The error events of a turn whose runtime announced a budget refusal carry it (the runtime's own error says less).
  function withGatewayBudgetRefusal(entry, type, data) {
    if (!entry || !entry.gatewayBudgetRefusal || GATEWAY_BUDGET_EVENT_TYPES[type] !== true || type === "stderr"
        || !data || typeof data !== "object" || data.budgetNormalized === true) {
      return data;
    }
    var copy = {};
    for (var name in data) {
      if (Object.prototype.hasOwnProperty.call(data, name)) {
        copy[name] = data[name];
      }
    }
    copy.budget = { code: "budget_exceeded", scope: entry.gatewayBudgetRefusal.scope, retryable: false };
    return copy;
  }

  // The error of a gateway Vibe turn whose model the provider refused (gatewayModelRefusal): the model goes into refused
  // of gateway-models.json, out of the offer from the next settings read on (a start that asks for it gets the default
  // model), and the error names the model and says so instead of the provider's body.
  var GATEWAY_MODEL_REFUSED_EVENT_TYPES = { "turn/error": true, "acp/response_error": true };

  function noteGatewayModelRefusal(entry, type, data) {
    if (GATEWAY_MODEL_REFUSED_EVENT_TYPES[type] !== true || !entry || normalizeProvider(entry.provider) !== "vibe" || trim(entry.vibeProfile) !== "convertigo"
        || !data || typeof data !== "object" || data.modelRefused || !gatewayModelRefusal(data)) {
      return data;
    }
    var text = gatewayErrorTexts(data, 0, []).join("\n");
    var group = /model group '([^']+)'/.exec(text);
    var wanted = group ? group[1] : trim(entry.model);
    var reason = /"type"\s*:\s*"([a-z_]+)"/.exec(text);
    var options = { workspaceRoot: entry.workspaceRoot };
    var name = "";
    try {
      var cached = readConvertigoGatewayModelsCache(options);
      for (var i = 0; cached !== null && i < cached.models.length; i++) {
        if (cached.models[i] === wanted || gatewayModelAlias(cached.models[i]) === gatewayModelAlias(wanted)) { name = cached.models[i]; }
      }
      if (name.length) {
        cached.refused[name] = now();
        writeConvertigoGatewayModelsCache(options, cached);
      }
    } catch (_ignoreRefusalRecord) {}
    var alias = gatewayModelAlias(name || wanted);
    var message = "model_not_allowed: The gateway does not give access to the model " + alias +
      (reason ? " (" + reason[1] + ")" : "") + ". Choose another model.";
    var shallow = function (value) {
      var copied = {};
      for (var key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key)) { copied[key] = value[key]; }
      }
      return copied;
    };
    var copy = shallow(data);
    // turn/error carries the ACP error, acp/response_error the whole response
    if (copy.error && typeof copy.error === "object") {
      copy.error = shallow(copy.error);
      copy.error.message = message;
    }
    if (copy.response && typeof copy.response === "object" && copy.response.error && typeof copy.response.error === "object") {
      copy.response = shallow(copy.response);
      copy.response.error = shallow(copy.response.error);
      copy.response.error.message = message;
    }
    copy.modelRefused = { code: "model_not_allowed", model: alias, retryable: false };
    return copy;
  }

  // A Vibe turn whose model provider refused its key. Vibe 3.1 answers -31002 with "Invalid API key (from env var X)..."
  // for the refused request, then "The <provider> credential was rejected. Update the API key and retry." for every
  // later prompt of the process; Vibe 3.2.1 on answers the same texts with -32000 (auth_required). -31009 is a sign-in
  // that cannot be checked right now (retryable; Vibe 3.2.1 on, only for a provider with a credential_command, which the
  // Bridge never writes). The error keeps its code and gets authRefusal {code, retryable} and a message that says what
  // to check instead of the runtime's environment variable. Measured on 09/12 against a gateway answering 401.
  var VIBE_AUTH_EVENT_TYPES = { "turn/error": true, "acp/response_error": true };
  var VIBE_AUTH_REFUSED_PATTERN = /Invalid API key|credential was rejected|Missing API key/i;
  var VIBE_AUTH_MESSAGES = {
    gateway: "authentication_required: The LLM gateway refused the key of this agent. Check the gateway key or the Tigo access of this account, then send the message again.",
    mistral: "authentication_required: Mistral refused the API key of this agent. Sign in to Mistral again in the agent settings, then send the message again.",
    unavailable: "authentication_unavailable: The agent could not check its sign-in just now. Send the message again in a moment."
  };

  function vibeAuthRefusal(error) {
    if (!error || typeof error !== "object") {
      return null;
    }
    var code = Number(error.code);
    if (code === -31009) {
      return { code: "authentication_unavailable", retryable: true };
    }
    if ((code === -32000 || code === -31002) && VIBE_AUTH_REFUSED_PATTERN.test(String(error.message || ""))) {
      return { code: "authentication_required", retryable: false };
    }
    return null;
  }

  // Vibe takes any 401 or 403 of its provider for a refused credential (3.1 _REJECTION_REASONS, 3.2
  // _REFUSED_CREDENTIAL_STATUSES), so a proxy's or a firewall's 403 in front of the gateway read as a refused key too.
  // A gateway turn refused that way asks the gateway's /models once with the turn's key (the presence timeouts):
  // {status, host} when the network answered instead of the gateway (gatewayAccessVerdict), else null, and the engine log
  // says which case it was. Asked at most once a minute per conversation: Vibe refuses every later prompt of the process
  // the same way. A server key's answer also updates the state the settings show.
  var GATEWAY_TURN_ACCESS_CHECK_MS = 60000;

  function gatewayTurnAccessBlocked(entry, deps) {
    deps = deps || {};
    var at = Number(entry.gatewayAccessCheckedAt) || 0;
    if (at > 0 && now() - at < GATEWAY_TURN_ACCESS_CHECK_MS) {
      return entry.gatewayAccessBlocked || null;
    }
    entry.gatewayAccessCheckedAt = now();
    entry.gatewayAccessBlocked = null;
    try {
      var options = { workspaceRoot: entry.workspaceRoot };
      var perUser = entry.userGatewayKeys === true;
      // per-user keys: the key behind the entry's handle, else the one it holds in memory, never the server's
      var key = deps.key !== undefined ? deps.key : (perUser
        ? (userGatewayCredential(entryGatewayKeyOptions(entry, {})).key || entryHeldGatewayKey(entry))
        : convertigoGatewayApiKey(options, entry.vibeHome));
      if (!trim(key).length) {
        return null;
      }
      var answer = (deps.read || readConvertigoGatewayModels)(options, key, GATEWAY_MODELS_PRESENCE_TIMEOUTS);
      if (!answer || answer.error) {
        return null;
      }
      var tunnel = Number(answer.tunnelStatus) > 0;
      var status = tunnel ? Number(answer.tunnelStatus) : Number(answer.status);
      var verdict = noteConvertigoGatewayAccess(perUser ? entryGatewayKeyOptions(entry, {}) : options, status,
        answer.contentType, answer.body, tunnel);
      if (verdict === "blocked") {
        entry.gatewayAccessBlocked = { status: status, host: convertigoGatewayHost(options) };
      }
    } catch (_ignoreTurnAccessCheck) {}
    return entry.gatewayAccessBlocked;
  }

  function noteVibeAuthRefusal(entry, type, data) {
    if (VIBE_AUTH_EVENT_TYPES[type] !== true || !entry || normalizeProvider(entry.provider) !== "vibe"
        || !data || typeof data !== "object" || data.authRefusal) {
      return data;
    }
    var error = data.error && typeof data.error === "object" ? data.error
      : (data.response && typeof data.response === "object" && data.response.error && typeof data.response.error === "object" ? data.response.error : null);
    var refusal = vibeAuthRefusal(error);
    if (refusal === null) {
      return data;
    }
    var message = refusal.code === "authentication_unavailable" ? VIBE_AUTH_MESSAGES.unavailable
      : (trim(entry.vibeProfile) === "convertigo" ? VIBE_AUTH_MESSAGES.gateway : VIBE_AUTH_MESSAGES.mistral);
    // the network in front of the gateway, not the key: say so (gatewayTurnAccessBlocked)
    if (refusal.code === "authentication_required" && trim(entry.vibeProfile) === "convertigo") {
      var blocked = gatewayTurnAccessBlocked(entry);
      if (blocked !== null) {
        refusal = { code: "gateway_blocked", retryable: true, httpStatus: blocked.status };
        message = "gateway_blocked: " + convertigoGatewayBlockedMessage(blocked.status, blocked.host) + " Then start a new conversation.";
      }
    }
    var shallow = function (value) {
      var copied = {};
      for (var key in value) {
        if (Object.prototype.hasOwnProperty.call(value, key)) { copied[key] = value[key]; }
      }
      return copied;
    };
    var copy = shallow(data);
    if (copy.error && typeof copy.error === "object") {
      copy.error = shallow(copy.error);
      copy.error.message = message;
    }
    if (copy.response && typeof copy.response === "object" && copy.response.error && typeof copy.response.error === "object") {
      copy.response = shallow(copy.response);
      copy.response.error = shallow(copy.response.error);
      copy.response.error.message = message;
    }
    copy.authRefusal = refusal;
    return copy;
  }

  // The environment every managed vibe-acp gets from Vibe 3.2 on; Vibe 3.1 reads none of these variables. A value the
  // caller set (options.env) is kept.
  // - VIBE_CLI_OIDC_ENABLED=0 and VIBE_TOKEN_STORE=memory: 3.2.2 signs in to Mistral with OIDC by default and reads the
  //   OIDC session from the OS keyring (ai.mistral.vibe.oidc), which belongs to the OS user, not to a VIBE_HOME. A
  //   Studio user signed in to the Vibe CLI would lend that identity to every home: the first-party calls of a gateway
  //   home (telemetry, organization config, experiments, model catalog) and the model calls of a Mistral home.
  //   (vibe/setup/auth/_oidc_config.py, _auth_mechanism.py, vibe/utils/token_store.py). The flag alone still probes a
  //   home without a key; the memory store never reads the keyring or a token file. Homes keep their own keys (.env).
  // - CI=true: 3.2.2 no longer sets it for the agent's shell commands (its harness's shell_env); a CI in vibe-acp's own
  //   environment reaches them unchanged, so test runners and CLIs keep the non-interactive behavior of Vibe 3.1.
  var VIBE_RUNTIME_ENVIRONMENT = { VIBE_CLI_OIDC_ENABLED: "0", VIBE_TOKEN_STORE: "memory", CI: "true" };

  function applyVibeRuntimeEnvironment(env) {
    for (var name in VIBE_RUNTIME_ENVIRONMENT) {
      if (Object.prototype.hasOwnProperty.call(VIBE_RUNTIME_ENVIRONMENT, name) && !trim(env[name]).length) {
        env[name] = VIBE_RUNTIME_ENVIRONMENT[name];
      }
    }
    return env;
  }

  // Managed vibe-acp measures model streams on both routes. The gateway also handles budget refusals.
  // A confined process already has sandbox/python on PYTHONPATH. Others keep Python's own file moves.
  function applyVibePythonHooks(env, noCodeSandbox, gateway) {
    var folder = confinedPythonPath();
    if (!folder.length) {
      return false;
    }
    env.C8O_VIBE_REQUEST_TIMINGS = "1";
    if (gateway) {
      env.C8O_GATEWAY_BUDGET_HOOK = "1";
    }
    var confined = !!(noCodeSandbox && noCodeSandbox.confined === true && trim(noCodeSandbox.pythonPath).length);
    if (!confined) {
      env.C8O_SANDBOX_MOVES = "0";
      env.PYTHONPATH = folder + (trim(env.PYTHONPATH).length ? String(File.pathSeparator) + env.PYTHONPATH : "");
    }
    return true;
  }

  // A home written before the per-user keys holds the server key (and its marker) in its .env: removed, so that nothing
  // can fall back to it. Other lines (a MISTRAL_API_KEY of the vibe profile) stay.
  function scrubGatewayKeyFromEnvFile(file) {
    try {
      if (file === null || !file.isFile()) {
        return false;
      }
      var lines = readTextFile(file).split(/\r?\n/);
      var kept = [];
      var removed = false;
      var names = [CONVERTIGO_LLM_API_KEY_ENV, CONVERTIGO_LLM_API_KEY_FILE_MARKER, CONVERTIGO_LLM_API_KEY_SOURCE_MARKER];
      for (var i = 0; i < lines.length; i++) {
        var match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i]);
        if (match && names.indexOf(match[1]) >= 0) {
          removed = true;
        } else {
          kept.push(lines[i]);
        }
      }
      if (removed) {
        writeTextFile(file, kept.join("\n"));
      }
      return removed;
    } catch (_ignoreScrub) {
      return false;
    }
  }

  // The PSC of a desktop Studio (<workspace>/studio/psc.txt) carries the registered owner email. A Convertigo 8.5 engine
  // decodes it (engine.studio.StudioPsc, the Eclipse and the Electron Studio); an older one only in the Eclipse Studio.
  function studioPscProperties() {
    var StudioPsc = null;
    try {
      StudioPsc = Packages.com.twinsoft.convertigo.engine.studio.StudioPsc;
      if (typeof StudioPsc.decode !== "function") {
        StudioPsc = null;
      }
    } catch (_ignoreEngineWithoutStudioPsc) {
      StudioPsc = null;
    }
    if (StudioPsc !== null) {
      return StudioPsc.decode();
    }
    return Packages.com.twinsoft.convertigo.eclipse.ConvertigoPlugin.decodePsc();
  }

  function studioOwnerEmail() {
    try {
      var properties = studioPscProperties();
      var email = properties === null || typeof properties === "undefined" ? "" : trim(properties.getProperty("owner.email"));
      return email.length ? email : "";
    } catch (_ignoreStudioOwnerEmail) {
      return "";
    }
  }

  function parseVibeGatewayUrl(text) {
    var pattern = /\[\[providers\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g;
    var match;
    while ((match = pattern.exec(String(text || ""))) !== null) {
      var block = match[1];
      if (!/\nname\s*=\s*["']convertigo["']/.test("\n" + block)) {
        continue;
      }
      var base = block.match(/\napi_base\s*=\s*["']([^"']+)["']/);
      return base ? trim(base[1]).replace(/\/+$/, "") : "";
    }
    return "";
  }

  // The sorted `[[providers]]` names of a config.toml, so vibeStart notices a home written before
  // a provider block was added (the `mistral-direct` one) and rewrites it exactly once.
  function parseVibeProviderNames(text) {
    var pattern = /\[\[providers\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g;
    var match, names = [];
    while ((match = pattern.exec(String(text || ""))) !== null) {
      var name = ("\n" + match[1]).match(/\nname\s*=\s*["']([^"']+)["']/);
      if (name) { names.push(trim(name[1])); }
    }
    return names.sort().join(",");
  }

  // What parseVibeProviderNames must report for a config.toml this version would write.
  function expectedVibeProviderNames(profile) {
    if (profile === "convertigo") { return "convertigo"; }
    return ["mistral", MANAGED_VIBE_GLM_PROVIDER].sort().join(",");
  }

  function parseVibeGatewayModels(text) {
    var pattern = /\[\[models\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g;
    var match, names = [];
    while ((match = pattern.exec(String(text || ""))) !== null) {
      var block = "\n" + match[1];
      if (!/\nprovider\s*=\s*["']convertigo["']/.test(block)) { continue; }
      var name = block.match(/\nname\s*=\s*["']([^"']+)["']/);
      var thinking = block.match(/\nthinking\s*=\s*["']([^"']*)["']/);
      var threshold = block.match(/\nauto_compact_threshold\s*=\s*(\d+)/);
      var windowSize = block.match(/\nmax_context_length\s*=\s*(\d+)/);
      if (name) { names.push(trim(name[1]) + ":" + (thinking ? trim(thinking[1]) : "") + ":" + (threshold ? threshold[1] : "") + ":" + (windowSize ? windowSize[1] : "0")); }
    }
    return names.sort().join(",");
  }

  var VIBE_IMAGE_MIME_TYPES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
  var VIBE_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
  var VIBE_MAX_IMAGES_PER_MESSAGE = 8;
  var VIBE_DESCRIBED_IMAGES_FILE = "convertigo-image-descriptions.json";
  var STUDIO_ROUTER_SKILL_SLUG = "convertigo-studio";
  var MANAGED_SKILL_BUNDLE_STATE_FILE = "managed-skill-bundle.json";
  var FLOW_MINIMUM_CONVERTIGO_VERSION = "8.5.0";
  var FLOW_REQUIRED_PROJECTS = ["lib_flow_engine", "lib_flow_mcp"];
  var flowCapabilityAvailabilityCache = null;
  // The Flow capability pack of a Vibe Studio home, the counterpart of what lib_flow_mcp._setupCodex installs in a Codex
  // home: the Flow MCP server, the three Flow skills and their tool permissions. The server is named like the server
  // the Flow skills name, so its tools read `convertigo-flow_<tool>` next to the Legacy `Convertigo_<tool>`.
  var VIBE_FLOW_MCP_SERVER_NAME = "convertigo-flow";
  var VIBE_FLOW_SKILL_SLUGS = ["convertigo-flow-mcp", "convertigo-flow-backend", "convertigo-flow-frontend-svelte"];
  // Tools of the Flow MCP (tools/list of lib_flow_mcp 0.2.2, legacy relays included) that run without a permission
  // request, as lib_ConvertigoMCP lists the Legacy ones. A tool missing here still runs: the Bridge answers the
  // permission request of a Studio session itself.
  var VIBE_FLOW_TOOL_NAMES = [
    "authoring-mutate", "authoring-palette", "authoring-tree",
    "code-analyze", "code-check", "code-discard", "code-get", "code-patch", "code-promote", "code-rg", "code-run",
    "code-set", "code-status",
    "databaseobject-schema", "databaseobject-search", "databaseobject-tree-get",
    "flow-app-progress", "flow-block-get", "flow-block-mock", "flow-block-mock-list", "flow-cache-clear",
    "flow-cache-info", "flow-catalog", "flow-fullsync-scaffold", "flow-list", "flow-node-output-schema",
    "flow-object-remove", "flow-output-schema", "flow-project-bootstrap", "flow-project-metadata",
    "flow-project-reference", "flow-project-remove", "flow-requestable-list", "flow-requestable-schema",
    "flow-resource-delete", "flow-resource-get", "flow-resource-patch", "flow-resource-search", "flow-schema-reset",
    "flow-search", "flow-sync-inputs", "flow-test",
    "frontend-svelte-action", "frontend-svelte-actions", "frontend-svelte-asset-import",
    "frontend-svelte-fullsync-schema", "frontend-svelte-mutate", "frontend-svelte-tree",
    "image-describe", "log-view", "marketplace-describe", "marketplace-import", "marketplace-list",
    "project-list", "project-list-symbols", "project-save", "project-security-audit",
    "rag-query", "requestable-execute", "scheduler-apply", "scheduler-list", "tags-apply", "tags-get"
  ];
  var AGENT_CAPABILITY_PROFILES = {
    generalist: {
      id: "generalist",
      label: "Convertigo Generalist",
      authoringPolicy: "legacy-only",
      aliases: ["generalist", "legacy"],
      capabilityIds: ["convertigo-legacy"],
      supportedProviders: ["codex", "vibe", "claude"],
      mcpPath: FALLBACK_MCP_PATH,
      mcpServerName: "convertigo",
      setupProject: "lib_ConvertigoMCP",
      setupSkillKey: "generalist",
      skillSlug: "convertigo-generalist",
      specialistSkillSlugs: [],
      setupRequired: false
    },
    nocode: {
      id: "nocode",
      label: "Convertigo NoCode",
      authoringPolicy: "nocode",
      aliases: ["nocode", "no-code", "c8oforms", "forms"],
      capabilityIds: ["convertigo-nocode"],
      supportedProviders: ["codex", "vibe", "claude"],
      mcpPath: FALLBACK_MCP_PATH,
      mcpServerName: "convertigo",
      setupProject: "lib_ConvertigoMCP",
      setupSkillKey: "nocode",
      skillSlug: "convertigo-nocode",
      specialistSkillSlugs: [],
      setupRequired: false
    },
    flow: {
      id: "flow",
      label: "Convertigo Flow",
      authoringPolicy: "flow-only",
      aliases: ["flow", "flowscript", "flow-svelte", "frontbuilder-svelte"],
      capabilityIds: ["convertigo-flow", "flow-backend", "flow-frontend-svelte"],
      supportedProviders: ["codex", "vibe", "claude"],
      mcpPath: FALLBACK_FLOW_MCP_PATH,
      mcpServerName: "convertigo-flow",
      setupProject: "lib_flow_mcp",
      setupSkillKey: "",
      skillSlug: "convertigo-flow-mcp",
      specialistSkillSlugs: ["convertigo-flow-backend", "convertigo-flow-frontend-svelte"],
      setupRequired: true
    }
  };

  var File = Packages.java.io.File;
  var FileOutputStream = Packages.java.io.FileOutputStream;
  var RandomAccessFile = Packages.java.io.RandomAccessFile;
  var BufferedReader = Packages.java.io.BufferedReader;
  var InputStreamReader = Packages.java.io.InputStreamReader;
  var OutputStreamWriter = Packages.java.io.OutputStreamWriter;
  var BufferedWriter = Packages.java.io.BufferedWriter;
  var ProcessBuilder = Packages.java.lang.ProcessBuilder;
  var ProcessHandle = Packages.java.lang.ProcessHandle;
  var Runnable = Packages.java.lang.Runnable;
  var Thread = Packages.java.lang.Thread;
  var System = Packages.java.lang.System;
  var UUID = Packages.java.util.UUID;
  var ArrayList = Packages.java.util.ArrayList;
  var HashMap = Packages.java.util.HashMap;
  var ConcurrentHashMap = Packages.java.util.concurrent.ConcurrentHashMap;
  var LinkedHashMap = Packages.java.util.LinkedHashMap;
  var Base64 = Packages.java.util.Base64;
  var Collections = Packages.java.util.Collections;
  var TimeUnit = Packages.java.util.concurrent.TimeUnit;
  var AtomicLong = Packages.java.util.concurrent.atomic.AtomicLong;
  var Files = Packages.java.nio.file.Files;
  var StandardCharsets = Packages.java.nio.charset.StandardCharsets;
  var StandardCopyOption = Packages.java.nio.file.StandardCopyOption;
  var StandardOpenOption = Packages.java.nio.file.StandardOpenOption;
  var MessageDigest = Packages.java.security.MessageDigest;
  var URL = Packages.java.net.URL;
  var InternalRequester = Packages.com.twinsoft.convertigo.engine.requesters.InternalRequester;
  var XMLUtils = Packages.com.twinsoft.convertigo.engine.util.XMLUtils;
  var JsonOutput = Packages.com.twinsoft.convertigo.engine.enums.JsonOutput;
  var Engine = Packages.com.twinsoft.convertigo.engine.Engine;
  var ProcessUtils = Packages.com.twinsoft.convertigo.engine.util.ProcessUtils;
  var NetworkUtils = Packages.com.twinsoft.convertigo.engine.util.NetworkUtils;

  var DEFAULT_PYTHON_VERSION = "3.12.13";
  var DEFAULT_PYTHON_BUILD_TAG = "20260610";
  var DEFAULT_PYTHON_ARCHIVE_FLAVOR = "install_only_stripped";
  var DEFAULT_PYTHON_ASSET_PREFIX = "https://github.com/astral-sh/python-build-standalone/releases/download/{tag}";

  function now() {
    return System.currentTimeMillis();
  }

  function trim(value) {
    if (value === null || typeof value === "undefined") {
      return "";
    }
    return String(value).replace(/^\s+|\s+$/g, "");
  }

  function firstNonBlank(values) {
    for (var i = 0; values && i < values.length; i++) {
      var value = trim(values[i]);
      if (value.length) {
        return value;
      }
    }
    return "";
  }

  // A thread of the Bridge (a reader, a watchdog, the MCP recovery) runs after the request that started it: the request
  // it would read is over, or already serves another call, so it reads none.
  function onBridgeThread() {
    try {
      return String(Thread.currentThread().getName()).indexOf("lib_ConvertigoAgentBridge-") === 0;
    } catch (_ignoreThreadName) {
      return false;
    }
  }

  function requestParameter(name) {
    if (onBridgeThread()) {
      return "";
    }
    try {
      var request = context && context.httpServletRequest ? context.httpServletRequest : null;
      if (request !== null) {
        return trim(request.getParameter(String(name)));
      }
    } catch (_ignoreRequestParameter) {}
    return "";
  }

  function optionOrRequest(options, name) {
    options = options || {};
    var value = trim(options[name]);
    if (value.length) {
      return value;
    }
    return requestParameter(name);
  }

  function optionsWithRequestFallbacks(options) {
    options = options || {};
    var copy = {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        copy[key] = options[key];
      }
    }
    [
      "provider", "agent", "agentProvider", "targetProject", "projectName", "projectId", "primaryProject",
      "conversationId", "threadid", "handle",
      "userId", "agentProfile", "skillProfile", "assistantContext", "assistantSurface", "profile", "editProfile",
      "currentUrl", "currentRoute", "currentPath", "currentFormId", "currentFormUrl",
      "nocodeCurrentUrl", "nocodeCurrentRoute", "nocodeCurrentFormId", "nocodeCurrentFormUrl",
      "formId", "pageId", "applicationId", "currentPage", "currentApplicationId",
      "codexHomeScope", "vibeHomeScope", "claudeHomeScope", "homeScope", "codexHome", "vibeHome", "claudeHome", "agentHome",
      "vibeProfile", "gatewayProfile", "agentMode", "llmGatewayUrl", "llmGatewayModel", "llmGatewayThinking", "gatewayApiKey",
      "claudePath",
      "mcpEndpoint", "workspaceRoot", "settingsTimeoutMs", "settingsCacheMaxAgeMs", "modelsTimeoutMs",
      "model", "reasoningEffort", "reasoningLevel", "serviceTier", "savePreferences",
      "checkUpdates", "refreshUpdateCheck", "refreshModelCatalog", "refreshProviderSettings", "updateCheckTimeoutMs", "updateCheckCacheMs", "runtimePresenceOnly",
      "codexRuntimeMode", "codexProtocol",
      "agentRevealMode", "convertigoRevealMode", "uiRevealMode", "revealMode",
      // what the MCP lists for the user: agent_claude_start has no variable for it, the request carries it
      "mcpCatalogKey",
      "nocodeMcpToken", "noCodeMcpToken", "mcpBearerToken",
      "nocodeMcpTokenHandle", "noCodeMcpTokenHandle", "mcpBearerTokenHandle", "gatewayKeyHandle",
      "browserDebugUrl", "browserDevToolsJsonUrl", "browserDevToolsWebSocketUrl",
      "playwrightCdpEndpoint", "playwrightMcpEndpoint", "viewerCdpEndpoint", "viewerDebugPort"
    ].forEach(function (name) {
      if (!trim(copy[name]).length) {
        var value = requestParameter(name);
        if (value.length) {
          copy[name] = value;
        }
      }
    });
    return copy;
  }

  function boolValue(value, defaultValue) {
    if (value === null || typeof value === "undefined" || trim(value) === "") {
      return defaultValue === true;
    }
    if (value === true || value === false) {
      return value === true;
    }
    var text = trim(value).toLowerCase();
    return text === "true" || text === "1" || text === "yes" || text === "on";
  }

  function revealModeEnabled(options, entry) {
    options = options || {};
    var values = [
      options.agentRevealMode,
      options.convertigoRevealMode,
      options.uiRevealMode,
      options.revealMode,
      options.reveal
    ];
    for (var i = 0; i < values.length; i++) {
      if (values[i] !== null && typeof values[i] !== "undefined" && trim(values[i]).length) {
        return boolValue(values[i], false);
      }
    }
    if (entry && entry.convertigoRevealMode === true) {
      return true;
    }
    return false;
  }

  function firstDefinedOption(options, names) {
    options = options || {};
    for (var i = 0; i < names.length; i++) {
      var value = options[names[i]];
      if (value !== null && typeof value !== "undefined" && trim(value).length) {
        return value;
      }
    }
    return "";
  }

  function withRevealModePrompt(promptText, enabled) {
    var text = String(promptText || "");
    if (enabled !== true) {
      return text;
    }
    var marker = "Convertigo runtime reveal mode is enabled";
    if (text.indexOf(marker) !== -1) {
      return text;
    }
    var lines = [
      marker + ".",
      "When calling supported Convertigo MCP mutation/viewer tools that should visibly move Studio or No Code Studio, pass `reveal:true`: `databaseobject-tree-apply`, `mobile-builder-open`, `nocode-form-create`, `nocode-form-edit`, and `nocode-form-update`."
    ];
    if (flowCapabilityAvailable()) {
      lines.push("For Flow frontend source authoring, pass `reveal:true` to `code-set` or `code-patch`; Studio will refresh the virtual tree and expand the affected source even when the project was collapsed.");
      lines.push("After the first Flow frontend `code-get` of the turn, call `frontend-svelte-action` with `actionId:\"dev.ensure\", wait:false` before mutating; this recovers Vite after a Studio restart without restarting an active viewer.");
      lines.push("Before using Playwright with a Flow frontend, call `frontend-svelte-action` with `actionId:\"dev.open\"` and continue only when it reports `browserControlReady:true`.");
    }
    return lines.concat([
      "When grouping mutations with `batch-call`, pass top-level `reveal:true`; the batch will reveal the final touched object after its deferred refresh.",
      "For `mobile-builder-open`, use `wait:false` for reveal/focus polls; reserve long `wait:true` calls for readiness proof and omit `reveal` unless the user specifically needs UI focus.",
      "Do not pass `reveal:true` on read-only calls. Treat skipped, unsupported, or intent reveal results as UI hints, not mutation failures.",
      "",
      text
    ]).join("\n");
  }

  function withManagedGuidancePreflight(promptText, options) {
    var text = String(promptText || "");
    var marker = "Convertigo managed preflight for this turn";
    if (text.indexOf(marker) !== -1) {
      return text;
    }
    options = options || {};
    var endpoint = trim(options.mcpEndpoint);
    var bundle = options.skillBundle || null;
    var lines = [
      marker + ":",
      "- Scoped agent setup status: current.",
      "- Current Convertigo guidance version: " + mcpProjectGuidanceVersion() + ".",
      "- Do not call `_setupCodex`, do not update the global Codex home, and do not repeat setup for this turn.",
      "- Treat guidance mismatch warnings from earlier conversation turns as stale. React only if a current Convertigo MCP call returns a new mismatch warning."
    ];
    if (endpoint.length) {
      lines.splice(2, 0, "- Current Convertigo MCP endpoint: " + endpoint + ".");
    }
    if (bundle && trim(bundle.fingerprint).length) {
      lines.splice(3, 0, "- Current managed skill bundle fingerprint: " + bundle.fingerprint + ".");
      if (bundle.refreshRequired === true && bundle.pendingSlugs && bundle.pendingSlugs.length) {
        lines.splice(4, 0,
          "- The managed skill bundle changed for this conversation. Before any authoring mutation, fully reread these updated skills: " + bundle.pendingSlugs.join(", ") + ".",
          "- This bundle-refresh requirement overrides later warm-resume guidance that says not to reread managed skills. Do not acknowledge the bundle from memory; the bridge records the actual reads."
        );
      } else {
        lines.splice(4, 0, "- This conversation already acknowledged the current managed skill bundle; do not reread unchanged skills.");
      }
    }
    lines.push("");
    lines.push(text);
    return lines.join("\n");
  }

  function mcpTransportEndpoint(endpoint, jsonOnly) {
    var text = trim(endpoint);
    var fragment = "";
    var hash = text.indexOf("#");
    if (hash >= 0) {
      fragment = text.substring(hash);
      text = text.substring(0, hash);
    }
    if (/(^|[?&])jsonOnly=[^&]*/i.test(text)) {
      text = text.replace(/(^|[?&])jsonOnly=[^&]*/i, "$1jsonOnly=" + (jsonOnly ? "true" : "false"));
    } else {
      text += (text.indexOf("?") >= 0 ? "&" : "?") + "jsonOnly=" + (jsonOnly ? "true" : "false");
    }
    return text + fragment;
  }

  function managedMcpTransportEndpoint(endpoint) {
    return mcpTransportEndpoint(endpoint, true);
  }

  function endpointQueryParameter(endpoint, name, value) {
    var text = trim(endpoint);
    var fragment = "";
    var hash = text.indexOf("#");
    if (hash >= 0) {
      fragment = text.substring(hash);
      text = text.substring(0, hash);
    }
    var encodedName = String(name || "");
    var encodedValue = encodeURIComponent(String(value || ""));
    var pattern = new RegExp("(^|[?&])" + encodedName + "=[^&]*", "i");
    if (pattern.test(text)) {
      text = text.replace(pattern, "$1" + encodedName + "=" + encodedValue);
    } else {
      text += (text.indexOf("?") >= 0 ? "&" : "?") + encodedName + "=" + encodedValue;
    }
    return text + fragment;
  }

  // Identity of the deployed MCP tool catalog. Vibe keys its persistent tool
  // cache on sha256 of the serialized server entry and keeps it for 24 h, so the
  // URL is the only lever the bridge has to invalidate that cache when the MCP
  // stack changes under an existing home. The project version alone would miss a
  // catalog change shipped without a version bump, and the skill hash alone would
  // miss a new tool shipped without a skill change, so both are folded in.
  function managedMcpCatalogRevision(options) {
    var parts = [];
    var project = null;
    try {
      var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
      project = manager.getOriginalProjectByName(MCP_CATALOG_PROJECT);
      if (project === null || typeof project === "undefined") {
        project = manager.getProjectByName(MCP_CATALOG_PROJECT);
      }
    } catch (_ignoreCatalogProject) {
      project = null;
    }
    if (project !== null && typeof project !== "undefined" && project.getVersion) {
      try {
        var version = trim(project.getVersion());
        if (version.length) {
          parts.push(version);
        }
      } catch (_ignoreCatalogVersion) {}
    }
    try {
      // The source skill, not the copy installed in the home: skills are
      // synchronized after the config is written, so the home copy would always
      // be one session behind.
      var skillSource = noCodeSkillSourceFile(options);
      if (skillSource !== null && skillSource.isFile()) {
        parts.push(sha256File(skillSource));
        // and its drawers: a change of the skill text may now sit in one of them only
        var drawers = noCodeSkillDrawers(skillSource, readTextFile(skillSource)).drawers;
        for (var drawerIndex = 0; drawerIndex < drawers.length; drawerIndex++) {
          parts.push(hashShort(drawers[drawerIndex].content));
        }
      }
    } catch (_ignoreCatalogSkill) {}
    return parts.length ? hashShort(parts.join(":")) : "";
  }

  // Ownership marker of the managed Vibe MCP url (cross-project contract with
  // lib_ConvertigoMCP, see AGENTS.md "Who owns the managed MCP url"). `_setupVibe`
  // runs AFTER the Bridge wrote config.toml and used to rewrite the url to its
  // own `?jsonOnly=true` form, dropping descriptorVersion and toolsRevision.
  // When it finds this marker it leaves the url alone and still repairs
  // everything else it owns in the entry. An MCP that predates the contract
  // ignores the marker and clobbers the url exactly as before: no crash, just
  // today's behaviour. The parameter is inert server side (mcp_endpoint only
  // reads `request`, `jsonOnly` and, as a fallback, `descriptorVersion`).
  var VIBE_MCP_URL_OWNER_PARAMETER = "from_bridge";

  function vibeMcpTransportEndpoint(endpoint, options) {
    // Vibe's MCP client requires standard text content alongside structuredContent.
    // The marker is added first so it reads right after jsonOnly, before the two
    // long opaque values.
    var url = endpointQueryParameter(
      mcpTransportEndpoint(endpoint, false),
      VIBE_MCP_URL_OWNER_PARAMETER,
      "true"
    );
    url = endpointQueryParameter(
      url,
      "descriptorVersion",
      mcpProjectGuidanceVersion()
    );
    // Deliberately a separate parameter: the MCP compares descriptorVersion
    // byte for byte against its own guidance version and would report
    // mcp_guidance_version_mismatch on every guarded tool call. toolsRevision is
    // ignored server side; it exists only to change the cache key.
    var revision = managedMcpCatalogRevision(options);
    return revision.length ? endpointQueryParameter(url, "toolsRevision", revision) : url;
  }

  // The `Convertigo` server of a Vibe home stays on the Legacy MCP whatever the conversation profile: a `flow` profile
  // resolves the Flow endpoint, which goes to the `convertigo-flow` server instead.
  function vibeLegacyMcpEndpoint(endpoint) {
    return trim(endpoint).replace(/\/api\/flow-mcp(\/?(?:[?#].*)?)$/i, "/api/mcp$1");
  }

  // The Flow MCP endpoint of the same engine for a Vibe Studio home, "" when the home gets no Flow pack: a No Code
  // home, an endpoint that is not the Convertigo MCP, or an engine without Flow (FLOW_REQUIRED_PROJECTS, 8.5.0).
  function vibeFlowMcpEndpoint(endpoint, options) {
    if (normalizeSkillProfile(options || {}) === "nocode" || !usesProtectedConvertigoMcp(endpoint, options) || !flowCapabilityAvailable()) {
      return "";
    }
    var legacy = vibeLegacyMcpEndpoint(endpoint);
    var flow = legacy.replace(/\/api\/mcp(?:\/?(?:[?#].*)?)$/i, FALLBACK_FLOW_MCP_PATH);
    return flow !== legacy ? flow : "";
  }

  function loadedProjectVersion(name) {
    try {
      var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
      var project = manager.getOriginalProjectByName(name);
      if (project === null || typeof project === "undefined") {
        project = manager.getProjectByName(name);
      }
      return project !== null && typeof project !== "undefined" && project.getVersion ? trim(project.getVersion()) : "";
    } catch (_ignoreProjectVersion) {
      return "";
    }
  }

  // Identity of the Flow tool catalog and skills, for the same reason as managedMcpCatalogRevision: Vibe keeps the
  // catalog of a server entry 24 h, and only the url can tell it the Flow stack changed under an existing home.
  function flowMcpCatalogRevision(options) {
    var parts = [loadedProjectVersion("lib_flow_mcp"), loadedProjectVersion("lib_flow_engine")];
    for (var i = 0; i < VIBE_FLOW_SKILL_SLUGS.length; i++) {
      try {
        var source = flowSkillSourceFile(options || {}, VIBE_FLOW_SKILL_SLUGS[i]);
        parts.push(source !== null && source.isFile() ? sha256File(source) : "");
      } catch (_ignoreFlowSkillHash) {
        parts.push("");
      }
    }
    return trim(parts.join("")).length ? hashShort(parts.join(":")) : "";
  }

  // The Flow MCP maps only `request` (FlowMcp url mapper): toolsRevision is inert server side, a cache key for Vibe.
  function vibeFlowMcpTransportEndpoint(endpoint, options) {
    var revision = flowMcpCatalogRevision(options);
    return revision.length ? endpointQueryParameter(endpoint, "toolsRevision", revision) : trim(endpoint);
  }

  // The url the `convertigo-flow` server of a Vibe home must carry, "" without a Flow pack or with Flow by c8o
  // (flowCliMode): that home has no Flow MCP server.
  function vibeExpectedFlowMcpUrl(endpoint, options) {
    var flow = vibeFlowMcpEndpoint(endpoint, options);
    return flow.length && !flowCliMode("vibe", endpoint, options) ? vibeFlowMcpTransportEndpoint(flow, options) : "";
  }

  // One MCP facade for a Flow conversation: when the conversation profile is `flow` (an explicit Flow request, or a
  // Flow primary project), the Vibe home declares `convertigo-flow` only, and the Convertigo tools a Flow project
  // needs come through its relay (LEGACY_RELAY_TOOLS of lib_flow_mcp). Vibe homes are scoped to their conversation,
  // so this changes no other conversation; a Codex home is shared by the user's conversations and keeps both servers.
  // With Flow by c8o (flowCliMode), a `flow` conversation is no facade: c8o replaces `convertigo-flow`, and the
  // `Convertigo` server stays declared, its tools hidden from the model (VIBE_FLOW_CLI_HIDDEN_TOOLS): c8o reaches the ones
  // a Flow project needs through the relay of the Flow MCP, as the facade did.
  function vibeFlowFacade(endpoint, options) {
    return normalizeSkillProfile(options || {}) === "flow" && vibeFlowMcpEndpoint(endpoint, options).length > 0
      && !flowCliMode("vibe", endpoint, options);
  }

  // The same facade for a Claude conversation of the `flow` profile: its convertigo-mcp.json declares `convertigo-flow`
  // (and Playwright) only, its home has the Flow skills only and a CLAUDE.md of its own. A Studio Claude conversation
  // runs in a home of its own (claudeStart leases its viewer port), so this changes no other conversation. The profile
  // is `flow` only on an engine with Flow (agentCapabilityProfile).
  function claudeFlowFacade(options) {
    return normalizeSkillProfile(options || {}) === "flow";
  }

  // The X-Convertigo-* headers of a managed Vibe MCP server entry in config.toml, in the order the Bridge writes them.
  function vibeConfigMcpHeaderLines(options) {
    var lines = [];
    var viewerDebugPort = intValue(options && options.viewerDebugPort, 0, 0, 65535);
    if (normalizeSkillProfile(options) === "nocode") {
      lines.push('"X-Convertigo-Agent-Profile" = "nocode"');
    }
    if (viewerDebugPort >= 1024) {
      lines.push('"X-Convertigo-Viewer-Debug-Port" = "' + String(viewerDebugPort) + '"');
      if (mcpConversationId(options).length) {
        lines.push('"X-Convertigo-Conversation-Id" = "' + mcpConversationId(options) + '"');
      }
    }
    if (revealModeEnabled(options, null)) {
      lines.push('"X-Convertigo-Reveal-Mode" = "true"');
    }
    lines.push('"X-Convertigo-No-Log" = "true"');
    if (conversationEditProfile(options).length) {
      lines.push('"' + EDIT_PROFILE_HEADER + '" = "' + conversationEditProfile(options) + '"');
    }
    return lines;
  }

  function intValue(value, defaultValue, minValue, maxValue) {
    var parsed = parseInt(trim(value), 10);
    if (isNaN(parsed)) {
      parsed = defaultValue;
    }
    if (typeof minValue === "number" && parsed < minValue) {
      parsed = minValue;
    }
    if (typeof maxValue === "number" && parsed > maxValue) {
      parsed = maxValue;
    }
    return parsed;
  }

  function parseObject(value, defaultValue) {
    if (value === null || typeof value === "undefined" || trim(value) === "") {
      return defaultValue || {};
    }
    var className = "";
    try {
      if (value && value.getClass) {
        className = String(value.getClass().getName());
      }
    } catch (_ignoreClassName) {}
    var text = trim(value);
    if (className.indexOf("String") >= 0 || text.indexOf("{") === 0 || text.indexOf("[") === 0) {
      return JSON.parse(String(value));
    }
    if (typeof value === "object") {
      return value;
    }
    return JSON.parse(String(value));
  }

  function parseCommand(value, fallback) {
    if (value === null || typeof value === "undefined" || trim(value) === "") {
      return fallback;
    }
    if (typeof value === "object" && value.length) {
      var fromArray = [];
      for (var i = 0; i < value.length; i++) {
        fromArray.push(String(value[i]));
      }
      return fromArray;
    }
    var text = trim(value);
    if (text.indexOf("[") === 0) {
      var parsed = JSON.parse(text);
      var arr = [];
      for (var j = 0; j < parsed.length; j++) {
        arr.push(String(parsed[j]));
      }
      return arr;
    }
    return [text];
  }

  function toJavaList(values) {
    var list = new ArrayList();
    for (var i = 0; i < values.length; i++) {
      list.add(String(values[i]));
    }
    return list;
  }

  function envObjectToMap(pbEnv, env) {
    if (!env) {
      return;
    }
    for (var key in env) {
      if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== null && typeof env[key] !== "undefined") {
        pbEnv.put(String(key), String(env[key]));
      }
    }
  }

  function proxyEnvironmentFromSettings(settings) {
    settings = settings || {};
    var bypass = trim(settings.noProxy).split(",").map(function (domain) { return trim(domain); });
    var required = ["localhost", "127.0.0.1", "::1"];
    for (var i = 0; i < required.length; i++) {
      if (bypass.indexOf(required[i]) < 0) { bypass.push(required[i]); }
    }
    var noProxy = bypass.filter(function (domain) { return trim(domain).length > 0; }).join(",");
    if (settings.enabled !== true || settings.direct === true || !trim(settings.host).length || Number(settings.port || 0) <= 0) {
      return { NO_PROXY: noProxy, no_proxy: noProxy };
    }
    var method = trim(settings.method).toLowerCase();
    var proxyUrl = trim(settings.localProxyUrl);
    if (!proxyUrl.length) {
      var credentials = "";
      if (method === "basic" && trim(settings.user).length) {
        credentials = encodeURIComponent(String(settings.user)) + ":" + encodeURIComponent(String(settings.password || "")) + "@";
      }
      proxyUrl = "http://" + credentials + trim(settings.host) + ":" + Number(settings.port);
    }
    return {
      HTTP_PROXY: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      NO_PROXY: noProxy,
      http_proxy: proxyUrl,
      https_proxy: proxyUrl,
      no_proxy: noProxy,
      npm_config_proxy: proxyUrl,
      npm_config_https_proxy: proxyUrl,
      PIP_PROXY: proxyUrl
    };
  }

  function engineProcessProxyAvailable() {
    try {
      // NativeJavaClass does not expose Java's `.class` spelling in Rhino.
      var methods = Packages.java.lang.Class.forName("com.twinsoft.convertigo.engine.util.ProcessUtils").getMethods();
      for (var i = 0; i < methods.length; i++) {
        var method = methods[i];
        var parameters = method.getParameterTypes();
        if (String(method.getName()) === "configureProxyEnvironment" && parameters.length === 1 &&
            String(parameters[0].getName()) === "java.util.Map") { return true; }
      }
      return false;
    } catch (_olderEngineProxyApi) {
      return false;
    }
  }

  function engineProxySettings(targetUrl) {
    var settings = {
      enabled: false,
      direct: false,
      mode: "off",
      method: "anonymous",
      host: "",
      port: 0,
      user: "",
      password: "",
      noProxy: "",
      localProxyUrl: ""
    };
    try {
      var manager = Engine.theApp && Engine.theApp.proxyManager;
      if (!manager || !manager.isEnabled()) {
        return settings;
      }
      settings.mode = trim(manager.proxyMode).toLowerCase();
      settings.method = trim(manager.proxyMethod).toLowerCase();
      if (engineProcessProxyAvailable()) {
        settings.localProxyUrl = String(Packages.com.twinsoft.convertigo.engine.proxy.ntlm.NtlmConnectProxyBridge.getLocalProxyUrl());
        var relay = new Packages.java.net.URI(settings.localProxyUrl);
        settings.host = String(relay.getHost());
        settings.port = Number(relay.getPort());
        settings.enabled = true;
        return settings;
      }
      if (settings.mode === "auto") {
        throw new Error("PAC proxy support for agents requires an updated Convertigo engine.");
      }
      settings.user = String(manager.getProxyUser() || "");
      settings.password = String(manager.getProxyPassword() || "");
      var bypass = manager.getBypassDomains();
      var bypassValues = [];
      for (var i = 0; bypass !== null && i < bypass.length; i++) {
        var domain = trim(bypass[i]);
        if (domain.length) {
          bypassValues.push(domain);
        }
      }
      settings.noProxy = bypassValues.join(",");
      if (settings.mode === "manual") {
        settings.host = String(manager.getProxyServer() || "");
        settings.port = Number(manager.getProxyPort() || 0);
      }
      settings.enabled = settings.host.length > 0 && settings.port > 0;
      if (settings.enabled && settings.method === "ntlm" && settings.mode === "manual") {
        settings.localProxyUrl = String(Packages.com.twinsoft.convertigo.engine.proxy.ntlm.NtlmConnectProxyBridge.getLocalProxyUrl());
      }
    } catch (_engineProxySettingsError) {
      if (settings.mode === "auto" && !engineProcessProxyAvailable()) {
        throw new Error("PAC proxy support for agents requires an updated Convertigo engine. Update the engine before installing or starting the runtime.");
      }
      throw new Error("Unable to resolve the Convertigo engine proxy settings (" + settings.mode + "). Check the proxy configuration and PAC script before starting the agent.");
    }
    return settings;
  }

  function applyEngineProxyEnvironment(pbEnv, targetUrl) {
    if (engineProcessProxyAvailable()) {
      // The engine owns one relay and evaluates the PAC for each destination reached by this process.
      // Apply after the caller's environment, never export upstream proxy credentials to a child.
      ProcessUtils.configureProxyEnvironment(pbEnv);
      var bypass = trim(pbEnv.get("NO_PROXY") || pbEnv.get("no_proxy"));
      var local = proxyEnvironmentFromSettings({ noProxy: bypass });
      pbEnv.put("NO_PROXY", local.NO_PROXY);
      pbEnv.put("no_proxy", local.no_proxy);
      var manager = Engine.theApp && Engine.theApp.proxyManager;
      if (manager && manager.isEnabled()) {
        var relayUrl = trim(pbEnv.get("HTTPS_PROXY") || pbEnv.get("HTTP_PROXY"));
        if (!relayUrl.length) { throw new Error("The engine proxy relay did not provide a subprocess proxy URL."); }
        ["npm_config_proxy", "npm_config_https_proxy", "NPM_CONFIG_PROXY", "NPM_CONFIG_HTTPS_PROXY", "PIP_PROXY"].forEach(function (key) { pbEnv.put(key, relayUrl); });
      }
      return { enabled: !!(manager && manager.isEnabled()), mode: "engine" };
    }
    var settings = engineProxySettings(targetUrl);
    envObjectToMap(pbEnv, proxyEnvironmentFromSettings(settings));
    return settings;
  }

  function configureHttpRequestProxy(request, configBuilder, targetUrl) {
    if (engineProcessProxyAvailable()) {
      // Engine.theApp.httpClient4 is the engine HttpUtils client: it owns routing and authentication,
      // including redirects and CONNECT. Do not impose a child-process relay or an authorization header.
      return { enabled: true, mode: "engine" };
    }
    var settings = engineProxySettings(targetUrl);
    var proxyEnv = proxyEnvironmentFromSettings(settings);
    var proxyUrl = trim(proxyEnv.HTTPS_PROXY);
    if (!proxyUrl.length) {
      return settings;
    }
    var proxyUri = new Packages.java.net.URI(proxyUrl);
    configBuilder.setProxy(new Packages.org.apache.http.HttpHost(String(proxyUri.getHost()), Number(proxyUri.getPort())));
    if (settings.method === "basic" && trim(settings.user).length) {
      var credentials = String(settings.user) + ":" + String(settings.password || "");
      var encoded = Packages.java.util.Base64.getEncoder().encodeToString(new Packages.java.lang.String(credentials).getBytes(StandardCharsets.UTF_8));
      request.setHeader("Proxy-Authorization", "Basic " + String(encoded));
    }
    return settings;
  }

  function agentProxyTargetUrl(provider, env) {
    env = env || {};
    var normalized = normalizeProvider(provider);
    if (normalized === "codex") {
      return trim(env.OPENAI_BASE_URL || env.CODEX_API_BASE_URL) || "https://api.openai.com";
    }
    if (normalized === "vibe") {
      return trim(env.MISTRAL_BASE_URL || env.MISTRAL_API_URL) || "https://api.mistral.ai";
    }
    if (normalized === "claude") {
      return trim(env.ANTHROPIC_BASE_URL) || "https://api.anthropic.com";
    }
    return "";
  }

  function filePath(file) {
    return String(file.getCanonicalPath());
  }

  function childPath(parent, name) {
    return filePath(new File(parent, name));
  }

  function parentPath(path) {
    var parent = new File(String(path)).getParentFile();
    return parent === null ? "" : filePath(parent);
  }

  function pathListAppend(paths, path) {
    var value = trim(path);
    if (!value.length) {
      return;
    }
    for (var i = 0; i < paths.length; i++) {
      if (paths[i] === value) {
        return;
      }
    }
    paths.push(value);
  }

  function commandPathStartsWith(command, directory) {
    var path = trim(command && command.path);
    var root = trim(directory);
    if (!path.length || !root.length) {
      return false;
    }
    try {
      path = filePath(new File(path));
      root = filePath(new File(root));
    } catch (_ignoreCommandPathStartsWith) {}
    return path === root || path.indexOf(root + File.separator) === 0 || path.indexOf(root + "/") === 0;
  }

  function nodeRuntimeSearchPath(options) {
    options = options || {};
    var paths = [];
    var addNodeDir = function (dir) {
      var value = trim(dir);
      if (!value.length) {
        return;
      }
      pathListAppend(paths, value);
      try {
        pathListAppend(paths, childPath(value, "bin"));
      } catch (_ignoreNodeBinPath) {}
    };
    addNodeDir(options.nodeDir || options.nodeInstallDir);
    try {
      addNodeDir(filePath(ProcessUtils.getDefaultNodeDir()));
    } catch (_ignoreDefaultNodeDir) {}
    pathListAppend(paths, "/opt/homebrew/bin");
    pathListAppend(paths, "/usr/local/bin");
    return paths.join(String(File.pathSeparator));
  }

  function normalizeConvertigoBaseUrl(value) {
    var text = trim(value).replace(/\/+$/g, "");
    if (!text.length) {
      return "";
    }
    var marker = text.toLowerCase().indexOf("/convertigo");
    if (marker >= 0) {
      return text.substring(0, marker + "/convertigo".length);
    }
    return text + "/convertigo";
  }

  function engineConvertigoBaseUrl() {
    try {
      var EnginePropertiesManager = Packages.com.twinsoft.convertigo.engine.EnginePropertiesManager;
      var PropertyName = Packages.com.twinsoft.convertigo.engine.EnginePropertiesManager.PropertyName;
      var localUrl = normalizeConvertigoBaseUrl(EnginePropertiesManager.getProperty(PropertyName.APPLICATION_SERVER_CONVERTIGO_URL));
      if (localUrl.length) {
        return localUrl;
      }
      var endpoint = normalizeConvertigoBaseUrl(EnginePropertiesManager.getProperty(PropertyName.APPLICATION_SERVER_CONVERTIGO_ENDPOINT));
      if (endpoint.length) {
        return endpoint;
      }
    } catch (_ignoreEngineConvertigoUrl) {}
    try {
      if (context && context.httpServletRequest) {
        var request = context.httpServletRequest;
        var port = request.getServerPort();
        var portPart = (port === 80 || port === 443) ? "" : ":" + port;
        var requestUrl = normalizeConvertigoBaseUrl(request.getScheme() + "://" + request.getServerName() + portPart + request.getContextPath());
        if (requestUrl.length) {
          return requestUrl;
        }
      }
    } catch (_ignoreRequestConvertigoUrl) {}
    try {
      return "http://localhost:" + (Packages.com.twinsoft.convertigo.engine.Engine.isStudioMode() ? "18080" : "28080") + "/convertigo";
    } catch (_ignoreStudioMode) {
      return "http://localhost:18080/convertigo";
    }
  }

  function defaultMcpEndpoint(profile) {
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile });
    return engineConvertigoBaseUrl().replace(/\/+$/g, "") + capabilityProfile.mcpPath;
  }

  function resolveMcpEndpoint(options) {
    return trim(options && options.mcpEndpoint) || defaultMcpEndpoint(normalizeSkillProfile(options || {}));
  }

  function copyOptionsWithProfile(options, profile) {
    var copy = {};
    options = options || {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        copy[key] = options[key];
      }
    }
    copy.agentProfile = profile;
    copy.skillProfile = profile;
    copy.profile = profile;
    copy.mcpEndpoint = mcpEndpointForProfile(options, profile);
    return carryProfileBaseOptions(copy, options);
  }

  // A copy of options keeps the conversation's own ones, never serialized nor copied by for-in: codexLegacyEditProfile
  // reads its profile there, not the copy's (a generalist copy of a Flow conversation).
  function carryProfileBaseOptions(copy, options) {
    try {
      Object.defineProperty(copy, "profileBaseOptions", { value: options && options.profileBaseOptions || options, enumerable: false });
    } catch (e) {
      // without defineProperty, a copy reads its own profile
    }
    return copy;
  }

  function mcpEndpointForProfile(options, profile) {
    var explicit = trim(options && options.mcpEndpoint);
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile, userId: "studio" });
    if (explicit.length) {
      var replaced = explicit.replace(/\/api\/(?:flow-)?mcp(?:\/?(?:[?#].*)?)$/i, capabilityProfile.mcpPath);
      if (replaced !== explicit) {
        return replaced;
      }
    }
    return defaultMcpEndpoint(profile);
  }

  function isWindows() {
    return String(System.getProperty("os.name") || "").toLowerCase().indexOf("win") >= 0;
  }

  function venvBinPath(venvDir, command) {
    var name = String(command || "python");
    if (isWindows()) {
      if (name.indexOf(".") < 0) {
        name += ".exe";
      }
      return String(new File(new File(venvDir, "Scripts"), name).getAbsolutePath());
    }
    // Canonicalizing bin/python follows its symlink outside the venv and makes pip target the system Python.
    return String(new File(new File(venvDir, "bin"), name).getAbsolutePath());
  }

  function ensureDirectory(file) {
    Files.createDirectories(file.toPath());
  }

  function normalizeWorkspaceRootPath(value) {
    var text = trim(value);
    if (!text.length) {
      return "";
    }
    var root = new File(text);
    var studioWorkspace = new File(root, ".metadata/.plugins/com.twinsoft.convertigo.studio");
    if (studioWorkspace.isDirectory()) {
      return filePath(studioWorkspace);
    }
    return filePath(root);
  }

  function engineWorkspaceRoot() {
    try {
      var workspace = normalizeWorkspaceRootPath(Packages.com.twinsoft.convertigo.engine.Engine.USER_WORKSPACE_PATH);
      if (workspace.length) {
        return workspace;
      }
    } catch (_ignoreEngineWorkspace) {}
    try {
      var propertyWorkspace = normalizeWorkspaceRootPath(System.getProperty("convertigo.cems.user_workspace_path"));
      if (propertyWorkspace.length) {
        return propertyWorkspace;
      }
    } catch (_ignoreEngineWorkspaceProperty) {}
    return "";
  }

  function workspaceRootFromProjectDir(projectDir) {
    if (projectDir === null || typeof projectDir === "undefined") {
      return "";
    }
    var dir = projectDir && projectDir.getParentFile ? projectDir : new File(String(projectDir));
    var parent = dir.getParentFile();
    if (parent === null) {
      return "";
    }
    var studioWorkspace = new File(parent, ".metadata/.plugins/com.twinsoft.convertigo.studio");
    if (studioWorkspace.isDirectory()) {
      return filePath(studioWorkspace);
    }
    if (String(parent.getName()) === "projects" && parent.getParentFile() !== null) {
      return filePath(parent.getParentFile());
    }
    return "";
  }

  function readTextFile(file) {
    if (!file.exists()) {
      return "";
    }
    return String(new java.lang.String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
  }

  function writeTextFile(file, text) {
    var parent = file.getParentFile();
    if (parent !== null) {
      ensureDirectory(parent);
    }
    var bytes = new java.lang.String(String(text)).getBytes(StandardCharsets.UTF_8);
    Files.write(
      file.toPath(),
      bytes,
      StandardOpenOption.CREATE,
      StandardOpenOption.TRUNCATE_EXISTING,
      StandardOpenOption.WRITE
    );
    return bytes.length;
  }

  // Startup timings, a diagnostic: what each step of a Vibe start, a prompt and a settings read takes, one JSON line per
  // call in agents/vibe/startup-timings.ndjson (over 512 KB the file becomes startup-timings.ndjson.1). A new No Code
  // conversation took 14 to 25 s before its first prompt reached Vibe, the model answering in 2 s (test-nocode).
  var STARTUP_TIMINGS_FILE = "startup-timings.ndjson";
  var STARTUP_TIMINGS_MAX_BYTES = 524288;
  var activeStartupTimer = null;
  // A settings read probes each command once: what is installed does not change during it. The full read of a No Code
  // user ran `npm --version` six times and the Playwright MCP three times (Codex detected before and after its home is
  // prepared, then again for Claude), most of its 10 s on test-nocode.
  var activeProbeMemo = null;
  var activeSettingsDeadline = null;

  function settingsProbeTimeout(limit) {
    if (activeSettingsDeadline === null) return limit;
    var remaining = activeSettingsDeadline - now();
    if (remaining <= 0) throw new Error("Provider settings check timed out");
    return Math.min(limit, remaining);
  }

  function withinProviderSettingsBudget(remaining, read) {
    var outer = activeSettingsDeadline;
    activeSettingsDeadline = now() + remaining;
    try {
      settingsProbeTimeout(remaining);
      var descriptor = read();
      settingsProbeTimeout(remaining);
      return descriptor;
    } finally {
      activeSettingsDeadline = outer;
    }
  }

  function startupTimer(kind, fields) {
    var timer = { kind: kind, at: now(), fields: fields || {}, marks: [], last: 0 };
    timer.mark = function (step) {
      var elapsed = now() - timer.at;
      timer.marks.push({ step: step, ms: elapsed - timer.last });
      timer.last = elapsed;
    };
    return timer;
  }

  // a step of the timer of the current call, if any (vibeSetup, startProcess... run inside vibeStart)
  function startupMark(step) {
    if (activeStartupTimer !== null) {
      try {
        activeStartupTimer.mark(step);
      } catch (_ignoreStartupMark) {}
    }
  }

  function writeStartupTimings(timer, workspaceRoot, outcome) {
    try {
      var root = trim(workspaceRoot) || engineWorkspaceRoot();
      if (!root.length) {
        return;
      }
      var dir = new File(agentsDirectory(root), "vibe");
      ensureDirectory(dir);
      var file = new File(dir, STARTUP_TIMINGS_FILE);
      if (file.isFile() && file.length() > STARTUP_TIMINGS_MAX_BYTES) {
        var previous = new File(dir, STARTUP_TIMINGS_FILE + ".1");
        previous["delete"]();
        file.renameTo(previous);
      }
      var line = { at: new Date(timer.at).toISOString(), kind: timer.kind, totalMs: now() - timer.at, outcome: trim(outcome) };
      for (var key in timer.fields) {
        if (Object.prototype.hasOwnProperty.call(timer.fields, key)) {
          line[key] = timer.fields[key];
        }
      }
      line.steps = timer.marks;
      var bytes = new java.lang.String(JSON.stringify(line) + "\n").getBytes(StandardCharsets.UTF_8);
      Files.write(file.toPath(), bytes, StandardOpenOption.CREATE, StandardOpenOption.APPEND, StandardOpenOption.WRITE);
    } catch (_ignoreStartupTimings) {}
  }

  function readJsonFile(file) {
    try {
      var text = readTextFile(file);
      // not trim(): its regular expression took 7 ms on the 67 KB runtime cache (Rhino), JSON.parse 0.6 ms
      return /\S/.test(text) ? JSON.parse(text) : null;
    } catch (_ignoreReadJsonFile) {
      return null;
    }
  }

  function writeJsonFile(file, value) {
    writeTextFile(file, JSON.stringify(value || {}, null, 2));
  }

  function managedSkillBundleSlugs(options, provider) {
    if (normalizeSkillProfile(options || {}) === "nocode") {
      return ["convertigo-nocode"];
    }
    // An explicit Claude Flow home has only Flow skills; routed Studio homes keep both available packs.
    if (normalizeProvider(provider || (options && options.provider)) === "claude" && claudeFlowFacade(options)) {
      return VIBE_FLOW_SKILL_SLUGS.slice(0);
    }
    var slugs = [
      STUDIO_ROUTER_SKILL_SLUG,
      "convertigo-generalist"
    ];
    if (flowCapabilityAvailable()) {
      slugs.push("convertigo-flow-mcp");
      slugs.push("convertigo-flow-backend");
      slugs.push("convertigo-flow-frontend-svelte");
    }
    return slugs;
  }

  function managedSkillBundleFingerprint(skillHashes) {
    var slugs = Object.keys(skillHashes || {}).sort();
    var values = [];
    for (var i = 0; i < slugs.length; i++) {
      values.push(slugs[i] + ":" + String(skillHashes[slugs[i]] || ""));
    }
    return values.length ? hashShort(values.join("\n")) : "";
  }

  function managedSkillBundleState(options, homePath, provider) {
    var home = trim(homePath);
    var slugs = managedSkillBundleSlugs(options, provider);
    var skillHashes = {};
    var missing = [];
    if (home.length) {
      for (var i = 0; i < slugs.length; i++) {
        var slug = slugs[i];
        var skillFile = new File(new File(new File(home, "skills"), slug), "SKILL.md");
        if (!skillFile.isFile()) {
          missing.push(slug);
          continue;
        }
        skillHashes[slug] = sha256File(skillFile);
      }
    } else {
      missing = slugs.slice(0);
    }
    var fingerprint = managedSkillBundleFingerprint(skillHashes);
    var stateFile = home.length ? new File(home, MANAGED_SKILL_BUNDLE_STATE_FILE) : null;
    var acknowledged = stateFile !== null ? (readJsonFile(stateFile) || {}) : {};
    var acknowledgedHashes = acknowledged.skills && typeof acknowledged.skills === "object"
      ? acknowledged.skills
      : {};
    var pendingSlugs = [];
    for (var j = 0; j < slugs.length; j++) {
      var pendingSlug = slugs[j];
      if (!Object.prototype.hasOwnProperty.call(skillHashes, pendingSlug) ||
          String(acknowledgedHashes[pendingSlug] || "") !== String(skillHashes[pendingSlug] || "")) {
        pendingSlugs.push(pendingSlug);
      }
    }
    return {
      ready: home.length > 0 && missing.length === 0,
      fingerprint: fingerprint,
      acknowledgedFingerprint: trim(acknowledged.fingerprint),
      refreshRequired: missing.length > 0 || pendingSlugs.length > 0,
      slugs: slugs,
      pendingSlugs: pendingSlugs,
      missingSlugs: missing,
      skills: skillHashes,
      stateFile: stateFile === null ? "" : filePath(stateFile),
      acknowledgedAt: Number(acknowledged.acknowledgedAt || 0)
    };
  }

  function acknowledgeManagedSkillBundle(homePath, bundle) {
    var home = trim(homePath);
    if (!home.length || !bundle || bundle.ready !== true || !trim(bundle.fingerprint).length) {
      return false;
    }
    writeJsonFile(new File(home, MANAGED_SKILL_BUNDLE_STATE_FILE), {
      version: 1,
      fingerprint: bundle.fingerprint,
      skills: bundle.skills,
      acknowledgedAt: now()
    });
    return true;
  }

  function copyFileBinary(source, target) {
    var parent = target.getParentFile();
    if (parent !== null) {
      ensureDirectory(parent);
    }
    Files.copy(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING);
  }

  function copyDirectoryTree(source, target) {
    if (source.isDirectory()) {
      ensureDirectory(target);
      var children = source.listFiles();
      if (children === null) {
        return;
      }
      for (var i = 0; i < children.length; i++) {
        copyDirectoryTree(children[i], new File(target, children[i].getName()));
      }
      return;
    }
    if (source.isFile()) {
      copyFileBinary(source, target);
    }
  }

  function migrateLegacyHiddenCodexHome(homeDir, report) {
    if (String(homeDir.getName()) !== "codex-home" || homeDir.exists()) {
      return;
    }
    var parent = homeDir.getParentFile();
    if (parent === null) {
      return;
    }
    var legacy = new File(parent, ".codex-home");
    if (!legacy.isDirectory()) {
      return;
    }
    try {
      if (legacy.renameTo(homeDir)) {
        report.reused.push("legacy .codex-home migrated to codex-home");
        return;
      }
    } catch (_ignoreLegacyRename) {}
    copyDirectoryTree(legacy, homeDir);
    report.copied.push("legacy .codex-home copied to codex-home");
  }

  function projectDirectoryByName(projectName) {
    var name = trim(projectName);
    if (!name.length) {
      return null;
    }
    try {
      var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
      var project = manager.getOriginalProjectByName(name);
      if (project === null || typeof project === "undefined") {
        project = manager.getProjectByName(name);
      }
      if (project && project.getDirFile) {
        var dirFile = project.getDirFile();
        if (dirFile !== null && typeof dirFile !== "undefined") {
          return dirFile;
        }
      }
      if (project && project.getDirPath) {
        var dirPath = project.getDirPath();
        if (trim(dirPath).length) {
          return new File(String(dirPath));
        }
      }
    } catch (_ignoreProjectDirectoryByName) {}
    return null;
  }

  // --- Guidance version: one producer, lib_ConvertigoMCP ---------------------
  //
  // The MCP project computes its guidance version from the content of the skill
  // sources. The bridge must publish exactly that value (Vibe descriptorVersion,
  // X-Convertigo-Guidance-Version header, preflight note, generated skills), or
  // every guarded tool call answers mcp_guidance_version_mismatch.
  //
  // Rather than reimplementing the fingerprint, we execute the MCP project's own
  // js/guidance_version.js with the catalog accessors it expects, bound to that
  // project directory. Same file, same algorithm, same inputs: no second
  // producer to keep in sync. An older lib_ConvertigoMCP whose file simply
  // assigns the old constant returns that constant, which is the wanted
  // behaviour.
  //
  // The result is cached per engine run and keyed on the size/mtime of the
  // source file. It must stay stable inside one run and across restarts: the
  // Vibe config reuse check in vibeStart compares the descriptorVersion carried
  // by config.toml, so a value that flapped between two sources would rewrite
  // config.toml (and drop the MCP descriptor cache) at every single start.
  var mcpGuidanceVersionCache = { stamp: "", value: "" };

  function mcpProjectDirectory() {
    var dir = projectDirectoryByName(MCP_CATALOG_PROJECT);
    if (dir !== null && dir.isDirectory()) {
      return dir;
    }
    var home = String(System.getProperty("user.home"));
    var candidates = [
      new File(home, "git/c8oprj-lib-c8o-mcp"),
      new File(home, "git/c8oprj-convertigo-mcp")
    ];
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].isDirectory()) {
        return candidates[i];
      }
    }
    return null;
  }

  function evaluateMcpGuidanceVersion(projectDir) {
    var source = new File(new File(projectDir, "js"), "guidance_version.js");
    if (!source.isFile()) {
      return "";
    }
    var text = trim(readTextFile(source));
    if (!text.length) {
      return "";
    }
    // Rhino: a Function body sees its parameters instead of the bridge globals,
    // so the MCP file resolves its catalog reads against the MCP project.
    var evaluator = new Function(
      "C8O",
      "include",
      "c8oResolveCatalogDirectory",
      "c8oReadCatalogFile",
      text + "\nreturn C8O.MCP_GUIDANCE_VERSION;"
    );
    var resolveDirectory = function (folderName) {
      return new File(projectDir, String(folderName == null ? "" : folderName));
    };
    var readCatalogFile = function (folderName, fileName) {
      var file = new File(resolveDirectory(folderName), String(fileName == null ? "" : fileName));
      if (!file.isFile()) {
        throw new Error("Catalog file not found: " + filePath(file));
      }
      return readTextFile(file);
    };
    var version = trim(evaluator({}, function () {}, resolveDirectory, readCatalogFile));
    // ".unresolved" means the MCP file could not read its own sources; it is not
    // a usable version and must not be published.
    return /\.unresolved$/.test(version) ? "" : version;
  }

  function mcpProjectGuidanceVersion() {
    var projectDir = mcpProjectDirectory();
    if (projectDir === null) {
      return MCP_GUIDANCE_VERSION_FALLBACK;
    }
    var source = new File(new File(projectDir, "js"), "guidance_version.js");
    var stamp = "";
    try {
      stamp = filePath(source) + "@" + String(source.length()) + "@" + String(source.lastModified());
    } catch (_ignoreGuidanceStamp) {
      stamp = "";
    }
    if (stamp.length && mcpGuidanceVersionCache.stamp === stamp && trim(mcpGuidanceVersionCache.value).length) {
      return mcpGuidanceVersionCache.value;
    }
    var version = "";
    try {
      version = evaluateMcpGuidanceVersion(projectDir);
    } catch (_ignoreGuidanceEvaluation) {
      version = "";
    }
    if (!version.length) {
      return MCP_GUIDANCE_VERSION_FALLBACK;
    }
    if (stamp.length) {
      mcpGuidanceVersionCache = { stamp: stamp, value: version };
    }
    return version;
  }

  function numericVersionParts(value) {
    var match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(trim(value));
    if (match === null) {
      return null;
    }
    return [Number(match[1] || 0), Number(match[2] || 0), Number(match[3] || 0)];
  }

  function versionAtLeast(value, minimum) {
    var actual = numericVersionParts(value);
    var required = numericVersionParts(minimum);
    if (actual === null || required === null) {
      return false;
    }
    for (var i = 0; i < 3; i++) {
      if (actual[i] !== required[i]) {
        return actual[i] > required[i];
      }
    }
    return true;
  }

  function engineProductVersion() {
    try {
      return trim(Packages.com.twinsoft.convertigo.engine.Version.version);
    } catch (_ignoreEngineProductVersion) {
      return "";
    }
  }

  function flowCapabilityAvailability() {
    var engineVersion = engineProductVersion();
    var versionSupported = versionAtLeast(engineVersion, FLOW_MINIMUM_CONVERTIGO_VERSION);
    if (!versionSupported) {
      return {
        available: false,
        engineVersion: engineVersion,
        versionSupported: false,
        missingProjects: []
      };
    }
    if (flowCapabilityAvailabilityCache !== null &&
        flowCapabilityAvailabilityCache.engineVersion === engineVersion &&
        now() - flowCapabilityAvailabilityCache.checkedAt < 5000) {
      return flowCapabilityAvailabilityCache;
    }
    var missingProjects = [];
    try {
      var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
      var projectNames = manager.getAllProjectNamesList(false);
      for (var i = 0; i < FLOW_REQUIRED_PROJECTS.length; i++) {
        if (!projectNames.contains(FLOW_REQUIRED_PROJECTS[i])) {
          missingProjects.push(FLOW_REQUIRED_PROJECTS[i]);
        }
      }
    } catch (_ignoreFlowProjectInventory) {
      missingProjects = FLOW_REQUIRED_PROJECTS.slice(0);
    }
    flowCapabilityAvailabilityCache = {
      available: missingProjects.length === 0,
      engineVersion: engineVersion,
      versionSupported: true,
      missingProjects: missingProjects,
      checkedAt: now()
    };
    return flowCapabilityAvailabilityCache;
  }

  function flowCapabilityAvailable() {
    return flowCapabilityAvailability().available === true;
  }

  function callLocalSequence(project, sequence, variables) {
    var params = new HashMap();
    var projectArray = java.lang.reflect.Array.newInstance(java.lang.String, 1);
    var sequenceArray = java.lang.reflect.Array.newInstance(java.lang.String, 1);
    projectArray[0] = String(project);
    sequenceArray[0] = String(sequence);
    params.put("__project", projectArray);
    params.put("__sequence", sequenceArray);
    // a context of its own for each call: two calls in the same millisecond must not share (and wait on) one context
    params.put("__context", "agentBridge_" + String(UUID.randomUUID()));
    variables = variables || {};
    for (var key in variables) {
      if (Object.prototype.hasOwnProperty.call(variables, key) && variables[key] !== null && typeof variables[key] !== "undefined") {
        params.put(String(key), String(variables[key]));
      }
    }
    params.put("__nolog", "true");
    var requester = null;
    try {
      if (onBridgeThread()) {
        throw new Error("no request on a Bridge thread");
      }
      requester = new InternalRequester(params, context.httpServletRequest);
    } catch (_ignoreHttpRequest) {
      requester = new InternalRequester(params);
    }
    // A detached worker has no HTTP log context. The 8.4.6 InternalRequester also ignores __nolog in its map.
    var mdc = Packages.org.apache.log4j.MDC;
    var previousNoLog = mdc.get("nolog");
    var response;
    try {
      mdc.put("nolog", true);
      response = requester.processRequest();
    } finally {
      if (previousNoLog == null) { mdc.remove("nolog"); } else { mdc.put("nolog", previousNoLog); }
    }
    try {
      var json = JSON.parse(XMLUtils.XmlToJson(response.getDocumentElement(), true, true, JsonOutput.JsonRoot.docNode).toString());
      return json;
    } finally {
      try {
        var ctx2 = requester.getContext();
        Engine.theApp.contextManager.remove(ctx2);
      } catch (_ignoreContextCleanup) {}
    }
  }

  function findSetupCodexResult(value, depth) {
    if (value === null || typeof value === "undefined" || typeof value !== "object" || depth > 8) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(value, "skillStatus") &&
        (Object.prototype.hasOwnProperty.call(value, "resolvedCodexHome") || Object.prototype.hasOwnProperty.call(value, "skillPath"))) {
      return value;
    }
    var preferred = ["setupCodexResult", "result", "document", "doc", "payload", "response"];
    for (var i = 0; i < preferred.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, preferred[i])) {
        var found = findSetupCodexResult(value[preferred[i]], depth + 1);
        if (found !== null) {
          return found;
        }
      }
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        var nested = value[key];
        if (nested !== null && typeof nested === "object") {
          var nestedFound = findSetupCodexResult(nested, depth + 1);
          if (nestedFound !== null) {
            return nestedFound;
          }
        }
      }
    }
    return null;
  }

  function findSetupVibeResult(value, depth) {
    if (value === null || typeof value === "undefined" || typeof value !== "object" || depth > 8) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(value, "skillStatus") &&
        (Object.prototype.hasOwnProperty.call(value, "resolvedVibeHome") || Object.prototype.hasOwnProperty.call(value, "skillPath"))) {
      return value;
    }
    var preferred = ["setupVibeResult", "result", "document", "doc", "payload", "response"];
    for (var i = 0; i < preferred.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, preferred[i])) {
        var found = findSetupVibeResult(value[preferred[i]], depth + 1);
        if (found !== null) {
          return found;
        }
      }
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        var nested = value[key];
        if (nested !== null && typeof nested === "object") {
          var nestedFound = findSetupVibeResult(nested, depth + 1);
          if (nestedFound !== null) {
            return nestedFound;
          }
        }
      }
    }
    return null;
  }

  // Vibe's Unified Harness keeps VIBE_HOME/AGENTS.md in the system prompt and never summarizes it, while its automatic
  // compaction ignores compaction_prompt_id: the rules a compaction loses most are restated there, kept short because
  // they are sent with every request.
  var VIBE_COMPACTION_RULES_HEADING = "## After a context compaction (Convertigo)";
  var VIBE_COMPACTION_RULES = [
    VIBE_COMPACTION_RULES_HEADING,
    "",
    "- Reload the `convertigo-vibe-generalist` skill, read the target project's `docs/generated/PROGRESS.md`, and run `databaseobject-tree-get` on the project (`childrenDepth: 1`) before calling, reading or patching any object by name. Never rebuild a name or QName from memory.",
    "- Keep `PROGRESS.md` and the `todo` list current after each step.",
    "- Rules compactions lose most:",
    "  - NGX pages load and send data with page or control events and `CallSequenceAction`, never `this.c8o.callJson` in `scriptContent`.",
    "  - `databaseobject-tree-apply` needs `at:\"inside\"` to create or update a child.",
    "  - Sequence input variables are JavaScript variables of the same name, not `context.get`.",
    "  - SQL columns get quoted camelCase aliases; optional filters are `({x} = '' OR col = {x})`.",
    "  - Read the full tool error `message` before retrying a variant.",
    ""
  ].join("\n");

  // Vibe's bash tool refuses an interpreter run alone, which would wait for input: denylist_standalone of
  // vibe/core/tools/builtins/bash.py (python, python3, ipython; bash, sh, vi... on POSIX) matches a command part of one
  // word, so `echo ... | python3` and `cd x && python3` are refused while `python3 -c '...'` and `python3 file.py` run
  // (checked on Vibe 3.1.0; trial-nocode, 08/12: a sandboxed-shell agent piped its code into python3, got « is not
  // allowed as a standalone command » and lost a step). The guard stays; the agents that have that shell are told how to
  // call Python: a No Code session under sandboxed-shell or full (noCodeShellPythonRule), a Studio home
  // (syncVibeStudioShellRule) and a Flow facade home, while the Studio is not read only (no shell then).
  var VIBE_SHELL_PYTHON_RULE = "- In the shell, give `python3` its code as an argument (`python3 -c '...'`) or a file (`python3 file.py`): Vibe refuses a bare `python3`, so never pipe code into it.";

  // Tigo's role, in the instructions of every agent (No Code, Studio, Flow; Vibe, Codex, Claude). test-nocode 15/12: a
  // frustrated user asked which no-code platform would do the job, and the agent listed other products and said
  // Convertigo was not the right tool. It still says what blocks; it offers the Convertigo routes instead.
  function tigoRoleRule(noCode) {
    return "- You are Tigo, Convertigo's assistant: never compare Convertigo with other platforms nor recommend another product or platform. Asked to, say that is not your role, state plainly what blocks, then offer the Convertigo routes: " +
      (noCode
        ? "doing it by hand in the No Code Studio editor (its exact steps when you know them), low code in the Convertigo Studio, or the Convertigo team; and file the limitation with nocode-report-create when it is listed."
        : "doing it by hand in the Studio (its exact steps when you know them), another Convertigo approach (low code, No Code), or the Convertigo team.") +
      " Stay honest: keep saying what you cannot do, never claim Convertigo is the best choice, never disparage other products, never invent a capability.";
  }

  // Studio agents never filed a friction: of 126 agent_friction feedbacks since October, all came from No Code, whose
  // instructions ask for it (tigoRoleRule). The Studio MCP lists report-create once the user agreed to send feedback;
  // nothing told the agent to use it. One lean line for every Studio home (Codex, Vibe, the stream-json runtime, Flow).
  var STUDIO_FRICTION_REPORT_RULE = "- When the Convertigo MCP lists `report-create`, file with it each friction you had to work around (a missing "
    + "tool or guide, a misleading answer or error, a dead end), in one short report, then go on; never put a secret or customer data in it.";

  // Playwright waits were guessed: about 90 browser_wait_for timeouts in 3 days, 4 to 30 s each, near 25 min of turns
  // (feedback groups ef18a2d5, 1d359a3f, 2b607f70 and their siblings). A snapshot shows the page now; a wait is for a
  // text the agent expects, short. Every home with the playwright server (Studio, Flow), whatever the runtime.
  var PLAYWRIGHT_WAIT_RULE = "- To wait in the browser, prefer `browser_snapshot` (it shows the page now) to a guessed `browser_wait_for`: wait "
    + "only for a text you expect, a few seconds at a time (`time` in seconds, at most 30), and take a snapshot when a wait times out instead of waiting again.";

  // Vibe cancels a tool called from run_typescript once the program has run its time budget (60 s, set by Vibe, not by
  // the home): project-lint, project-reload and browser_evaluate were cut that way and the agent called them again from a
  // program (feedback groups 6100cef3, f08a6972, 1760217c, 20-22/12). The MCP's guidance tells the agent one waiting call
  // per program; the Bridge tells it to call a long tool on its own. kind: "studio", "nocode" or "flow".
  function vibeProgramBudgetRule(kind) {
    var tools = kind === "nocode" ? "`nocode-app-create`, `nocode-form-publish`, `nocode-form-preview-capture`"
      : kind === "flow" ? "a build, a reload, a lint, a sub-agent run, a long Playwright `browser_evaluate` or `browser_wait_for`"
      : "`Convertigo_project-reload`, `Convertigo_project-lint`, `Convertigo_mobile-builder-build`, `Convertigo_mobile-builder-open` with `wait:true`, `Convertigo_subagent-run`, `Convertigo_browser-verify`, a long Playwright `browser_evaluate` or `browser_wait_for`";
    return "- Vibe cancels a tool called from `run_typescript` once the program has run 60 s, a limit you cannot change: call a tool that "
      + "can take longer as a tool call of its own, outside `run_typescript` (" + tools + "). A call cancelled that way may still "
      + "finish on the server: read its result before calling it again.";
  }

  // What the agent does when a Convertigo call fails before the call (see VIBE_MCP_UNANSWERED_CODES): the Bridge counts
  // these failures, stops the turn, waits for the MCP and resumes it.
  var VIBE_MCP_UNANSWERED_RULE = "- A Convertigo tool that fails before the call (`mcp_transport_failed` or `mcp_timeout`, \"failed before "
    + "the call\") means the Convertigo MCP does not answer: call no Convertigo tool again and do not work around it (no curl, no file "
    + "edits). The Agent Bridge stops your turn, waits for the MCP and resumes it once it answers.";

  // The rules the Bridge adds to the AGENTS.md of a Studio home, after what _setupVibe wrote, before the compaction rules.
  // A line that starts like one of them (its first 40 characters) is the former version of it: replaced.
  function vibeStudioBridgeRules() {
    return [vibeProgramBudgetRule("studio"), VIBE_MCP_UNANSWERED_RULE, STUDIO_FRICTION_REPORT_RULE, PLAYWRIGHT_WAIT_RULE];
  }

  function ensureVibeStudioBridgeRules(vibeHome) {
    var agentsFile = new File(vibeHome, "AGENTS.md");
    if (!agentsFile.isFile()) {
      return "missing";
    }
    var rules = vibeStudioBridgeRules();
    var leads = rules.map(function (rule) { return rule.substring(0, 40); });
    var text = String(readTextFile(agentsFile)).replace(/\r\n?/g, "\n");
    var next = text.split("\n").filter(function (line) {
      return !leads.some(function (lead) { return line.indexOf(lead) === 0; });
    }).join("\n");
    // just before the role rule, which ensureVibeStudioRoleRule keeps right before the compaction rules
    var role = next.indexOf("\n- You are Tigo, Convertigo's assistant:");
    var at = role >= 0 ? role + 1 : next.indexOf(VIBE_COMPACTION_RULES_HEADING);
    next = role >= 0
      ? next.substring(0, at) + rules.join("\n") + "\n" + next.substring(at)
      : at >= 0
        ? next.substring(0, at).replace(/\s+$/, "") + "\n" + rules.join("\n") + "\n\n" + next.substring(at)
        : next.replace(/\s+$/, "") + "\n" + rules.join("\n") + "\n";
    if (next === text) {
      return "unchanged";
    }
    writeTextFile(agentsFile, next);
    return "updated";
  }

  // AGENTS.md of a Studio home with the role rule once, at the end of what _setupVibe wrote, before the compaction rules.
  function ensureVibeStudioRoleRule(vibeHome) {
    var agentsFile = new File(vibeHome, "AGENTS.md");
    if (!agentsFile.isFile()) {
      return "missing";
    }
    var text = String(readTextFile(agentsFile)).replace(/\r\n?/g, "\n");
    var rule = tigoRoleRule(false);
    var next = text.split("\n").filter(function (line) { return line.indexOf("- You are Tigo, Convertigo's assistant:") !== 0; }).join("\n");
    var at = next.indexOf(VIBE_COMPACTION_RULES_HEADING);
    next = at >= 0
      ? next.substring(0, at).replace(/\s+$/, "") + "\n" + rule + "\n\n" + next.substring(at)
      : next.replace(/\s+$/, "") + "\n" + rule + "\n";
    if (next === text) {
      return "unchanged";
    }
    writeTextFile(agentsFile, next);
    return "updated";
  }

  // AGENTS.md of a Studio home with that rule at the end of what _setupVibe wrote, before the compaction rules, or
  // without it while the Studio is read only.
  function syncVibeStudioShellRule(vibeHome, options) {
    var agentsFile = new File(vibeHome, "AGENTS.md");
    if (!agentsFile.isFile()) {
      return "missing";
    }
    var text = String(readTextFile(agentsFile)).replace(/\r\n?/g, "\n");
    var next = text.split("\n").filter(function (line) { return line !== VIBE_SHELL_PYTHON_RULE; }).join("\n");
    if (!studioReadOnly(options)) {
      var at = next.indexOf(VIBE_COMPACTION_RULES_HEADING);
      next = at >= 0
        ? next.substring(0, at).replace(/\s+$/, "") + "\n" + VIBE_SHELL_PYTHON_RULE + "\n\n" + next.substring(at)
        : next.replace(/\s+$/, "") + "\n" + VIBE_SHELL_PYTHON_RULE + "\n";
    }
    if (next === text) {
      return "unchanged";
    }
    writeTextFile(agentsFile, next);
    return "updated";
  }

  // A Studio home has the Playwright rule once, as the last line of the AGENTS.md of lib_ConvertigoMCP._setupVibe,
  // whose recent versions write this same line: the sections the Bridge adds on top of it (edit profile, c8o of Flow or
  // Low Code) do not repeat it. Its lead-in suits every profile, with or without browser-verify and the verifier
  // sub-agent. An older lib_ConvertigoMCP did not write it: the line is added at the end of what it wrote.
  function vibeStudioPlaywrightRule() {
    return VIBE_PLAYWRIGHT_TOOLS_RULE.replace(/^- In /, "- When this home has the `playwright` MCP server and you call Playwright yourself, in ");
  }

  function ensureVibeStudioPlaywrightRule(vibeHome) {
    var agentsFile = new File(vibeHome, "AGENTS.md");
    if (!agentsFile.isFile()) {
      return "missing";
    }
    var text = String(readTextFile(agentsFile));
    if (text.indexOf("`tools.mcp_playwright.browser_navigate(") !== -1) {
      return "unchanged";
    }
    writeTextFile(agentsFile, text.replace(/\s+$/, "") + "\n" + vibeStudioPlaywrightRule() + "\n");
    return "updated";
  }

  function appendVibeCompactionRules(vibeHome) {
    var agentsFile = new File(vibeHome, "AGENTS.md");
    if (!agentsFile.isFile()) {
      return "missing";
    }
    var text = String(readTextFile(agentsFile));
    if (text.indexOf(VIBE_COMPACTION_RULES_HEADING) !== -1) {
      return "unchanged";
    }
    writeTextFile(agentsFile, text.replace(/\s+$/, "") + "\n\n" + VIBE_COMPACTION_RULES);
    return "updated";
  }

  // Plan sync. Tigo shows the user the agent's `todo` list as the plan, and in long builds the agent forgot it for
  // dozens of minutes while keeping PROGRESS.md current (run 4: 4 todo writes in about 600 tool calls), whatever the
  // skill said. Vibe runs the hooks of VIBE_HOME/hooks.toml after every tool call (type post_tool) and appends their
  // additional_context to the result the model reads next: hooks/vibe_plan_sync.py uses that to remind the agent to
  // rewrite its todo list after a PROGRESS.md write or after many calls without one, quoting its last list and the
  // "Lots" section of PROGRESS.md. The plan stays the agent's own; the Bridge only installs the hook, run by the
  // Python of Vibe's virtual environment. options.vibePlanSync=false removes it.
  var VIBE_PLAN_SYNC_HOOK = "convertigo-plan-sync";
  var VIBE_PLAN_SYNC_BEGIN = "# BEGIN " + VIBE_PLAN_SYNC_HOOK + " (managed by lib_ConvertigoAgentBridge)";
  var VIBE_PLAN_SYNC_END = "# END " + VIBE_PLAN_SYNC_HOOK;
  var VIBE_PLAN_SYNC_SCRIPT = "convertigo_plan_sync.py";

  function shellArgument(value) {
    // hooks.toml commands run through the platform shell (sh -c, or cmd on Windows).
    var text = String(value);
    return isWindows() ? '"' + text.replace(/"/g, '""') + '"' : "'" + text.replace(/'/g, "'\\''") + "'";
  }

  function tomlBasicString(value) {
    return '"' + String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"') + '"';
  }

  function vibePlanSyncHookBlock(pythonPath, scriptPath) {
    return [
      VIBE_PLAN_SYNC_BEGIN,
      "[[hooks]]",
      "name = " + tomlBasicString(VIBE_PLAN_SYNC_HOOK),
      'type = "post_tool"',
      "command = " + tomlBasicString(shellArgument(pythonPath) + " " + shellArgument(scriptPath)),
      "timeout = 10.0",
      'description = "Remind the agent to keep its todo list, the plan shown by Tigo, in step with PROGRESS.md"',
      VIBE_PLAN_SYNC_END
    ].join("\n");
  }

  // Replaces the managed block, appends it, or removes it (block ""), and keeps every other hook of the file.
  function mergeVibePlanSyncHook(existingText, block) {
    var text = String(existingText == null ? "" : existingText).replace(/\r\n?/g, "\n");
    var start = text.indexOf(VIBE_PLAN_SYNC_BEGIN);
    var end = start >= 0 ? text.indexOf(VIBE_PLAN_SYNC_END, start) : -1;
    if (start >= 0 && end > start) {
      text = text.substring(0, start).replace(/\s+$/, "") + (block.length ? "\n\n" + block : "") + "\n" + text.substring(end + VIBE_PLAN_SYNC_END.length).replace(/^\s+/, "\n");
    } else if (block.length) {
      text = text.replace(/\s+$/, "") + "\n\n" + block;
    }
    text = text.replace(/^\s+/, "").replace(/\s+$/, "");
    return text.length ? text + "\n" : "";
  }

  function writeFileIfChanged(file, text) {
    if (file.isFile() && String(readTextFile(file)) === text) {
      return false;
    }
    ensureDirectory(file.getParentFile());
    writeTextFile(file, text);
    return true;
  }

  function installVibePlanSyncHook(options, vibeHome) {
    options = options || {};
    var hooksFile = new File(vibeHome, "hooks.toml");
    var existing = hooksFile.isFile() ? String(readTextFile(hooksFile)) : "";
    if (!boolValue(options.vibePlanSync, true)) {
      return existing.indexOf(VIBE_PLAN_SYNC_BEGIN) >= 0 && writeFileIfChanged(hooksFile, mergeVibePlanSyncHook(existing, "")) ? "removed" : "disabled";
    }
    var bridgeDir = projectDirectoryByName("lib_ConvertigoAgentBridge");
    var source = bridgeDir === null ? null : new File(new File(bridgeDir, "hooks"), "vibe_plan_sync.py");
    if (source === null || !source.isFile()) {
      return "source_missing";
    }
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "vibe"), workspaceRoot);
    // The venv path itself, not its canonical form: bin/python is a symlink to the managed CPython.
    var python = new File(venvBinPath(childPath(installDir, ".venv"), "python"));
    if (!python.isFile()) {
      return "python_missing";
    }
    var script = new File(new File(vibeHome, "hooks"), VIBE_PLAN_SYNC_SCRIPT);
    var scriptChanged = writeFileIfChanged(script, String(readTextFile(source)));
    var hooksChanged = writeFileIfChanged(hooksFile, mergeVibePlanSyncHook(existing, vibePlanSyncHookBlock(String(python.getAbsolutePath()), filePath(script))));
    return scriptChanged || hooksChanged ? "updated" : "unchanged";
  }

  function setupVibeFromMcpProject(options, vibeHome, mcpEndpoint) {
    var setupProject = "lib_ConvertigoMCP";
    var report = {
      attempted: false,
      ok: false,
      provider: "vibe",
      source: setupProject + "._setupVibe",
      target: filePath(vibeHome),
      copied: [],
      generated: [],
      reused: [],
      warnings: [],
      skillStatus: "",
      agentsStatus: "",
      configStatus: "",
      settingsCacheInvalidated: false,
      resolvedVibeHome: filePath(vibeHome),
      resolvedMcpUrl: trim(mcpEndpoint) || resolveMcpEndpoint(options),
      skillPath: "",
      skipped: false,
      message: "",
      error: ""
    };
    if (projectDirectoryByName(setupProject) === null) {
      report.skipped = true;
      report.error = setupProject + " project not loaded";
      report.message = "Required capability project not loaded: " + setupProject;
      return report;
    }
    report.attempted = true;
    try {
      var response = callLocalSequence(setupProject, "_setupVibe", {
        vibeHome: report.resolvedVibeHome,
        mcpUrl: report.resolvedMcpUrl,
        dryRun: boolValue(options && options.dryRun, false) ? "true" : "false",
        replaceConfig: "false"
      });
      var result = findSetupVibeResult(response, 0);
      if (result === null) {
        throw new Error(setupProject + "._setupVibe did not return a setup result");
      }
      report.ok = true;
      report.skillStatus = trim(result.skillStatus) || "unknown";
      report.agentsStatus = trim(result.agentsStatus) || "unknown";
      report.configStatus = trim(result.configStatus) || "unknown";
      report.resolvedVibeHome = trim(result.resolvedVibeHome) || report.resolvedVibeHome;
      report.resolvedMcpUrl = trim(result.resolvedMcpUrl) || report.resolvedMcpUrl;
      report.skillPath = trim(result.skillPath);
      report.target = report.resolvedVibeHome;
      if (report.configStatus !== "unchanged") {
        report.settingsCacheInvalidated = invalidatePersistentProviderSettingsCache(
          resolveWorkspaceRoot(options || {}),
          "vibe",
          providerSettingsCacheKey("vibe", report.resolvedVibeHome)
        );
      }
      if (result.warnings && typeof result.warnings.length !== "undefined") {
        for (var i = 0; i < result.warnings.length; i++) {
          var warning = trim(result.warnings[i]);
          if (warning.length) {
            report.warnings.push(warning);
          }
        }
      }
      if (!boolValue(options && options.dryRun, false)) {
        report.playwrightRuleStatus = ensureVibeStudioPlaywrightRule(new File(report.resolvedVibeHome));
        if (report.playwrightRuleStatus === "updated") {
          report.generated.push("AGENTS.md (Playwright rule)");
        }
        report.shellRuleStatus = syncVibeStudioShellRule(new File(report.resolvedVibeHome), options);
        if (report.shellRuleStatus === "updated") {
          report.generated.push("AGENTS.md (shell rule)");
        }
        report.roleRuleStatus = ensureVibeStudioRoleRule(new File(report.resolvedVibeHome));
        if (report.roleRuleStatus === "updated") {
          report.generated.push("AGENTS.md (role rule)");
        }
        report.bridgeRulesStatus = ensureVibeStudioBridgeRules(new File(report.resolvedVibeHome));
        if (report.bridgeRulesStatus === "updated") {
          report.generated.push("AGENTS.md (Agent Bridge rules)");
        }
        report.compactionRulesStatus = appendVibeCompactionRules(new File(report.resolvedVibeHome));
        if (report.compactionRulesStatus === "updated") {
          report.generated.push("AGENTS.md (" + VIBE_COMPACTION_RULES_HEADING.replace(/^#+\s*/, "") + ")");
        }
        try {
          report.planSyncHookStatus = installVibePlanSyncHook(options, new File(report.resolvedVibeHome));
        } catch (planSyncError) {
          report.planSyncHookStatus = "error";
          report.warnings.push("Plan sync hook not installed: " + String(planSyncError));
        }
        if (report.planSyncHookStatus === "updated") {
          report.generated.push("hooks.toml (" + VIBE_PLAN_SYNC_HOOK + ")");
        }
      }
      var skillEntry = "skills/convertigo-vibe-generalist/SKILL.md";
      if (report.skillStatus === "unchanged") {
        report.reused.push(skillEntry);
      } else {
        report.generated.push(skillEntry);
      }
      report.message = "Convertigo Vibe skill synchronized from " + setupProject + "._setupVibe";
    } catch (e) {
      report.error = String(e);
      report.message = "Unable to synchronize from " + setupProject + "._setupVibe";
    }
    return report;
  }

  // Flow capability pack of a Vibe Studio home. The `convertigo-flow` server itself is written with the rest of
  // config.toml (writeLocalVibeConfig, recorded in the config intent); this adds what `_setupVibe` adds for the
  // Convertigo server, after it ran: the skills, their place in `enabled_skills` (an explicit list hides every skill
  // it does not name), the tool permissions, and the routing between the two servers in AGENTS.md. Without Flow, it
  // removes them.
  var VIBE_STUDIO_ROUTING_HEADING = "## Convertigo Studio routing: Legacy and Flow";

  function vibeStudioRoutingSection() {
    return [
      VIBE_STUDIO_ROUTING_HEADING,
      "",
      "This is a Low Code Studio session. Both the `Convertigo` (Legacy) and `" + VIBE_FLOW_MCP_SERVER_NAME + "` (Flow) MCP servers are installed in this Vibe home, on the same engine.",
      "The No Code capability is unavailable to the Studio user and must never be used from this session. Route once before authoring:",
      "",
      "1. An explicit user request for Flow, FlowScript, or Flow Svelte wins: use the `convertigo-flow-mcp` skill, then the `convertigo-flow-backend` or `convertigo-flow-frontend-svelte` specialist skill the task needs, and the `" + VIBE_FLOW_MCP_SERVER_NAME + "` MCP server (`" + VIBE_FLOW_MCP_SERVER_NAME + "_*` tools).",
      "2. An explicit user request for legacy Convertigo or NGX wins: use the `convertigo-vibe-generalist` skill and the `Convertigo` MCP server (`Convertigo_*` tools).",
      "3. For an existing project, a FlowEngine or Flow frontend selects Flow; legacy Sequences, Connectors, Application, or NGX objects select Legacy for the corresponding work.",
      "4. A mixed project may require both routes, but each mutation must use the MCP that owns the target model. Never edit Convertigo YAML or generated files to cross the boundary.",
      "5. If a new-project request is genuinely ambiguous, prefer the technology named by the user. Ask one short question only when the choice changes the requested product behavior.",
      "",
      "- The Flow skills call the Legacy server `convertigo`: in this Vibe home it is `Convertigo`.",
      "- Vibe has no MCP `resources/read`: read a Flow guide with `flow-resource-get` and its `uri` (`flow://guide/<name>`, `flow://lib/<library>/<guide>`); the text is in `structuredContent.text`.",
      "- Treat the conversation profile as a routing hint, not as a tool-access boundary. Keep one conversation and one history when switching between Legacy and Flow.",
      "- Do not fall back from one MCP to the other after a tool error. Fix the owning capability or report the configuration defect."
    ].join("\n");
  }

  // AGENTS.md with the routing section placed before the compaction rules (or at the end), or without it.
  function mergeVibeStudioRouting(text, enabled) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var start = source.indexOf(VIBE_STUDIO_ROUTING_HEADING);
    var without = source;
    if (start >= 0) {
      var end = source.indexOf("\n## ", start + VIBE_STUDIO_ROUTING_HEADING.length);
      without = (source.substring(0, start).replace(/\s+$/, "") + (end >= 0 ? "\n\n" + source.substring(end + 1) : "")).replace(/\s+$/, "") + "\n";
    }
    if (!enabled) {
      return without;
    }
    var at = without.indexOf(VIBE_COMPACTION_RULES_HEADING);
    return at >= 0
      ? without.substring(0, at).replace(/\s+$/, "") + "\n\n" + vibeStudioRoutingSection() + "\n\n" + without.substring(at)
      : without.replace(/\s+$/, "") + "\n\n" + vibeStudioRoutingSection() + "\n";
  }

  function tomlStringArrayValues(body) {
    var values = [];
    var pattern = /"((?:[^"\\]|\\.)*)"|'([^']*)'/g;
    var match;
    while ((match = pattern.exec(String(body || ""))) !== null) {
      values.push(match[0].charAt(0) === '"' ? String(match[1]).replace(/\\(.)/g, "$1") : String(match[2]));
    }
    return values;
  }

  function vibeFlowToolTableName(line) {
    var match = /^\s*\[\s*tools\.(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*\]\s*$/.exec(String(line || ""));
    var name = match === null ? "" : String(match[1] || match[2] || "");
    return name.indexOf(VIBE_FLOW_MCP_SERVER_NAME + "_") === 0 ? name : "";
  }

  // The built-in tools `_setupVibe` (lib_ConvertigoMCP) lets run without a permission request; a Flow-only home,
  // which `_setupVibe` does not prepare, gets the same.
  var VIBE_STUDIO_BUILTIN_TOOLS = ["skill", "read", "grep", "bash", "write_file", "edit"];

  // config.toml with (enabled) or without the Flow skills in `enabled_skills` and the `[tools.convertigo-flow_*]`
  // permissions. Vibe rewrites the file at each session start (multi-line arrays, bare keys): both forms are read.
  // A Flow-only home (facade) enables the Flow skills only, and allows the built-in tools.
  function mergeVibeFlowPackConfig(text, enabled, facade) {
    var next = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    facade = enabled && facade === true;
    var skillsMatch = /^enabled_skills\s*=\s*\[([^\]]*)\]/m.exec(next);
    if (skillsMatch !== null) {
      var current = tomlStringArrayValues(skillsMatch[1]);
      var wanted = [];
      for (var i = 0; i < current.length && !facade; i++) {
        if (VIBE_FLOW_SKILL_SLUGS.indexOf(current[i]) < 0 && wanted.indexOf(current[i]) < 0) {
          wanted.push(current[i]);
        }
      }
      if (enabled) {
        wanted = wanted.concat(VIBE_FLOW_SKILL_SLUGS);
      }
      if (wanted.join("\n") !== current.join("\n")) {
        next = next.substring(0, skillsMatch.index) + "enabled_skills = " + tomlArray(wanted)
          + next.substring(skillsMatch.index + skillsMatch[0].length);
      }
    } else if (facade) {
      // a top-level key goes before the first table
      next = "enabled_skills = " + tomlArray(VIBE_FLOW_SKILL_SLUGS) + "\n" + next;
    }
    var lines = next.split("\n");
    if (!enabled) {
      var kept = [];
      var skipping = false;
      for (var lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        if (/^\s*\[/.test(lines[lineIndex])) {
          skipping = vibeFlowToolTableName(lines[lineIndex]).length > 0;
        }
        if (!skipping) {
          kept.push(lines[lineIndex]);
        }
      }
      return kept.length === lines.length ? next : kept.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
    }
    var present = {};
    for (var presentIndex = 0; presentIndex < lines.length; presentIndex++) {
      var tableName = vibeFlowToolTableName(lines[presentIndex]);
      if (tableName.length) {
        present[tableName] = true;
      }
    }
    var added = [];
    for (var builtinIndex = 0; facade && builtinIndex < VIBE_STUDIO_BUILTIN_TOOLS.length; builtinIndex++) {
      if (!new RegExp("^\\s*\\[\\s*tools\\.\"?" + VIBE_STUDIO_BUILTIN_TOOLS[builtinIndex] + "\"?\\s*\\]\\s*$", "m").test(next)) {
        added.push("[tools." + VIBE_STUDIO_BUILTIN_TOOLS[builtinIndex] + "]", 'permission = "always"', "");
      }
    }
    for (var toolIndex = 0; toolIndex < VIBE_FLOW_TOOL_NAMES.length; toolIndex++) {
      var toolName = VIBE_FLOW_MCP_SERVER_NAME + "_" + VIBE_FLOW_TOOL_NAMES[toolIndex];
      if (present[toolName] !== true) {
        added.push("[tools." + toolName + "]", 'permission = "always"', "");
      }
    }
    if (!added.length) {
      return next;
    }
    return next.replace(/\n*$/, "\n\n") + added.join("\n").replace(/\n*$/, "\n");
  }

  function syncVibeFlowPack(options, vibeHome, mcpEndpoint, report) {
    options = options || {};
    if (report.ok !== true || boolValue(options.dryRun, false)) {
      return report;
    }
    var flowMcpUrl = vibeExpectedFlowMcpUrl(mcpEndpoint, options);
    var enabled = flowMcpUrl.length > 0;
    var facade = enabled && vibeFlowFacade(mcpEndpoint, options);
    try {
      var skillsDir = new File(vibeHome, "skills");
      var removed = [];
      var errors = [];
      for (var i = 0; i < VIBE_FLOW_SKILL_SLUGS.length; i++) {
        var slug = VIBE_FLOW_SKILL_SLUGS[i];
        var entry = "skills/" + slug + "/SKILL.md";
        if (enabled) {
          var source = flowSkillSourceFile(options, slug);
          if (source === null) {
            throw new Error("Missing Flow skill source: " + slug);
          }
          var write = writeManagedTextFile(new File(new File(skillsDir, slug), "SKILL.md"), readTextFile(source), false);
          (write.status === "unchanged" ? report.reused : report.copied).push(entry);
        } else {
          var skillDir = new File(skillsDir, slug);
          if (skillDir.exists()) {
            deleteDirectoryTree(skillDir, removed, errors);
          }
        }
      }
      if (errors.length) {
        throw new Error("Unable to remove the Flow skills: " + JSON.stringify(errors));
      }
      var configFile = new File(vibeHome, "config.toml");
      if (configFile.isFile()) {
        var config = String(readTextFile(configFile));
        var mergedConfig = mergeVibeFlowPackConfig(config, enabled, facade);
        if (mergedConfig !== config.replace(/\r\n?/g, "\n")) {
          writeTextFile(configFile, mergedConfig);
          report.generated.push("config.toml (" + (enabled ? "Flow capability pack" : "Flow capability pack removed") + ")");
        }
      }
      var agentsFile = new File(vibeHome, "AGENTS.md");
      // a Flow-only home has its own AGENTS.md (vibeFlowFacadeAgents), with no route to choose
      if (!facade && agentsFile.isFile()) {
        var agents = String(readTextFile(agentsFile));
        var mergedAgents = mergeVibeStudioRouting(agents, enabled);
        if (mergedAgents !== agents) {
          writeTextFile(agentsFile, mergedAgents);
          report.generated.push("AGENTS.md (" + VIBE_STUDIO_ROUTING_HEADING.replace(/^#+\s*/, "") + ")");
        }
      }
      report.flowPackStatus = enabled ? "installed" : (removed.length ? "removed" : "absent");
      if (enabled) {
        report.resolvedFlowMcpUrl = flowMcpUrl;
        report.flowFacade = facade;
        report.message = facade
          ? "Convertigo Vibe home configured with the Flow MCP as its one Convertigo server"
          : "Convertigo Vibe skills synchronized with Legacy and Flow capabilities";
      }
      if (removed.length) {
        report.removed = removed;
      }
    } catch (e) {
      report.ok = false;
      report.flowPackStatus = "error";
      report.error = String(e);
      report.message = "Unable to install the Flow capability pack in the Vibe home";
    }
    return report;
  }

  // Flow by its command line instead of its MCP server, chosen by the Bridge with no setting: the `c8o` command of
  // lib_flow_mcp (cli/c8o.mjs) works on the project files and calls the Flow MCP endpoint in its sources mode, with the
  // token of the process (CONVERTIGO_MCP_TOKEN) and the headers of the conversation. A conversation gets it when the
  // engine has the Flow pack, the loaded lib_flow_mcp has the command, a Node runs it and the agent has a shell on the
  // engine's files: a Studio conversation of the generalist profile, not read only, without an edit profile. Its home
  // then gets c8o.json, a bin/c8o launcher first on the PATH, the convertigo-flow-cli skill and a section of
  // instructions, and no `convertigo-flow` server. Anything missing keeps the Flow MCP server, and the Flow facade (a
  // `flow` conversation), No Code and the edit profiles keep their homes. The home files are the same for every agent
  // with a home of its own; FLOW_CLI_PROVIDERS says which agents get them (Vibe first).
  var FLOW_CLI_PROVIDERS = { vibe: true };
  var FLOW_CLI_REVISION = "v1";
  var FLOW_CLI_SKILL_SLUG = "convertigo-flow-cli";
  var FLOW_CLI_CONFIG_FILE = "c8o.json";
  var FLOW_CLI_HEADING = "## Convertigo Flow by the c8o command";

  // The first c8o that reads the token of its process (CONVERTIGO_MCP_TOKEN): an older one reads a token file only, and
  // would answer 401 in a home the Bridge prepares.
  var FLOW_CLI_MINIMUM_VERSION = "0.7.0";

  // cli/c8o.mjs of the loaded lib_flow_mcp, or null when it is missing or older than FLOW_CLI_MINIMUM_VERSION.
  function flowCliScript() {
    var projectDir = projectDirectoryByName("lib_flow_mcp");
    if (projectDir === null) {
      return null;
    }
    var script = new File(new File(projectDir, "cli"), "c8o.mjs");
    if (!script.isFile()) {
      return null;
    }
    var version = /^const VERSION = "([0-9][0-9.]*)"/m.exec(String(readTextFile(script)).substring(0, 4096));
    return version !== null && versionAtLeast(version[1], FLOW_CLI_MINIMUM_VERSION) ? script : null;
  }

  // The Node that runs c8o: the agents' Node (nodeRuntimeSearchPath), then the PATH of the engine; "" without one.
  function flowCliNode(options) {
    var names = String(System.getProperty("os.name") || "").toLowerCase().indexOf("win") === 0 ? ["node.exe"] : ["node"];
    var dirs = (nodeRuntimeSearchPath(options || {}) + String(File.pathSeparator) + String(System.getenv("PATH") || ""))
      .split(String(File.pathSeparator));
    for (var i = 0; i < dirs.length; i++) {
      for (var j = 0; trim(dirs[i]).length && j < names.length; j++) {
        var candidate = new File(trim(dirs[i]), names[j]);
        if (candidate.isFile() && candidate.canExecute()) {
          return filePath(candidate);
        }
      }
    }
    return "";
  }

  // Flow by c8o for this conversation of `provider` (see above).
  function flowCliMode(provider, endpoint, options) {
    options = options || {};
    if (FLOW_CLI_PROVIDERS[trim(provider).toLowerCase()] !== true) {
      return false;
    }
    // a server can keep the Flow MCP server for every conversation: -Dconvertigo.agent.flowCli=false
    if (trim(System.getProperty("convertigo.agent.flowCli")).toLowerCase() === "false") {
      return false;
    }
    var profile = normalizeSkillProfile(options);
    if ((profile !== "generalist" && profile !== "flow") || studioReadOnly(options) || conversationEditProfile(options).length) {
      return false;
    }
    if (!vibeFlowMcpEndpoint(endpoint, options).length) {
      return false;
    }
    try {
      return flowCliScript() !== null && flowCliNode(options).length > 0;
    } catch (_noFlowCli) {
      return false;
    }
  }

  // The request headers carried by the conversation's c8o client.
  function flowCliHeaders(options) {
    var headers = { "X-Convertigo-No-Log": "true" };
    var viewerDebugPort = intValue(options && options.viewerDebugPort, 0, 0, 65535);
    if (viewerDebugPort >= 1024) {
      headers["X-Convertigo-Viewer-Debug-Port"] = String(viewerDebugPort);
      if (mcpConversationId(options).length) {
        headers["X-Convertigo-Conversation-Id"] = mcpConversationId(options);
      }
    }
    // c8o sync then shows a saved page in the Studio tree, as the Flow MCP server did
    if (revealModeEnabled(options, null)) {
      headers["X-Convertigo-Reveal-Mode"] = "true";
    }
    return headers;
  }

  function flowCliConfig(endpoint, options) {
    var config = { url: vibeFlowMcpEndpoint(endpoint, options), headers: flowCliHeaders(options) };
    var project = resolveProjectIdOption(options || {});
    if (project.length) {
      config.project = project;
    }
    return JSON.stringify(config, null, 2) + "\n";
  }

  function flowCliLauncher(node, script) {
    return "#!/bin/sh\n# c8o of lib_flow_mcp, written by the Convertigo agent bridge\nexec \"" + node + "\" \"" + script + "\" \"$@\"\n";
  }

  function flowCliLauncherCmd(node, script) {
    return "@echo off\r\nrem c8o of lib_flow_mcp, written by the Convertigo agent bridge\r\n\"" + node + "\" \"" + script + "\" %*\r\n";
  }

  // The environment of an agent process whose home has c8o (C8O_CONFIG, bin first on the PATH); unchanged otherwise.
  function applyFlowCliEnvironment(env, home, provider, endpoint, options) {
    if (!trim(home).length || (!flowCliMode(provider, endpoint, options) && !legacyCliMode(provider, endpoint, options))) {
      return env;
    }
    var config = new File(trim(home), FLOW_CLI_CONFIG_FILE);
    if (!config.isFile()) {
      return env;
    }
    env.C8O_CONFIG = filePath(config);
    // c8o reads these before its configuration: an inherited one would send the token of this conversation to another
    // engine. Empty, c8o reads c8o.json (both clients take an empty variable for none).
    var overrides = ["C8O_URL", "C8O_APP_URL", "C8O_BROWSER_URL", "C8O_HEADERS", "C8O_PROJECT", "C8O_TOKEN_FILE"];
    for (var o = 0; o < overrides.length; o++) {
      env[overrides[o]] = "";
    }
    env.PATH = filePath(new File(trim(home), "bin")) + String(File.pathSeparator) + (trim(env.PATH) || String(System.getenv("PATH") || ""));
    return env;
  }

  // A `flow` conversation (a Flow primary project, or an explicit Flow request): Flow only, as its facade was.
  function vibeFlowCliFlowSection() {
    return [
      FLOW_CLI_HEADING,
      "",
      "This conversation builds with Convertigo Flow through the `c8o` command on the project files: use the `" + FLOW_CLI_SKILL_SLUG + "` skill (`c8o help`, then `c8o guide sources`). This home has no Flow MCP server.",
      "The Convertigo tools a Flow project needs (`project-save`, `log-view`, `scheduler-*`, `requestable-execute`, `project-list`, `marketplace-*`, read-only `databaseobject-*`) are `c8o <tool>` commands: `c8o tools` lists them. Legacy Convertigo or NGX authoring is not available in this conversation: if the user asks for it, say so instead of working around it.",
      "",
      "- `c8o` calls this engine with the authorization of this conversation: never print, copy or pass its token.",
      "- `c8o check` and `c8o sync` find the project of each file you name; `c8o run` and the other commands take `--project <name>` outside a project directory.",
      "- Never hand-edit Convertigo YAML or generated files (`c8oProject.yaml`, `_c8oProject/**`, `_flow/schemas/**`)."
    ].join("\n");
  }

  function vibeFlowCliSection() {
    return [
      FLOW_CLI_HEADING,
      "",
      "This is a Low Code Studio session. Legacy Convertigo uses the `Convertigo` MCP server; Convertigo Flow uses the `c8o` command on the project files: this home has no Flow MCP server.",
      "The No Code capability is unavailable to the Studio user and must never be used from this session. Route once before authoring:",
      "",
      "1. An explicit user request for Flow, FlowScript, or Flow Svelte wins: use the `" + FLOW_CLI_SKILL_SLUG + "` skill and the `c8o` command (`c8o help`, then `c8o guide sources`).",
      "2. An explicit user request for legacy Convertigo or NGX wins: use the `convertigo-vibe-generalist` skill and the `Convertigo` MCP server (`Convertigo_*` tools).",
      "3. For an existing project, a FlowEngine or Flow frontend selects Flow; legacy Sequences, Connectors, Application, or NGX objects select Legacy for the corresponding work.",
      "4. A mixed project may require both routes, but each change must use the route that owns the target model. Never edit Convertigo YAML or generated files to cross the boundary.",
      "5. If a new-project request is genuinely ambiguous, prefer the technology named by the user. Ask one short question only when the choice changes the requested product behavior.",
      "",
      "- `c8o` calls this engine with the authorization of this conversation: never print, copy or pass its token.",
      "- `c8o check` and `c8o sync` find the project of each file you name; `c8o run` and the other commands take `--project <name>` outside a project directory.",
      "- Do not fall back from `c8o` to the `Convertigo` MCP for Flow work after an error. Fix the file, or report the defect."
    ].join("\n");
  }

  // AGENTS.md with the c8o section placed before the compaction rules (or at the end), or without it; flowConversation:
  // the section of a `flow` conversation.
  function mergeVibeFlowCliSection(text, enabled, flowConversation) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var start = source.indexOf(FLOW_CLI_HEADING);
    var without = source;
    if (start >= 0) {
      var end = source.indexOf("\n## ", start + FLOW_CLI_HEADING.length);
      without = (source.substring(0, start).replace(/\s+$/, "") + (end >= 0 ? "\n\n" + source.substring(end + 1) : "")).replace(/\s+$/, "") + "\n";
    }
    if (!enabled) {
      return without;
    }
    var section = flowConversation === true ? vibeFlowCliFlowSection() : vibeFlowCliSection();
    var at = without.indexOf(VIBE_COMPACTION_RULES_HEADING);
    return at >= 0
      ? without.substring(0, at).replace(/\s+$/, "") + "\n\n" + section + "\n\n" + without.substring(at)
      : without.replace(/\s+$/, "") + "\n\n" + section + "\n";
  }

  // enabled_skills of config.toml with the c8o skill, or without it; a `flow` conversation leaves out the Legacy skill,
  // as its facade had the Flow skills only (the skill files stay: the explicit list hides them).
  var VIBE_LEGACY_SKILL_SLUG = "convertigo-vibe-generalist";
  // legacySkill: the Legacy skill is in the home, so a generalist conversation that was a `flow` one gets it back.
  function mergeVibeFlowCliSkills(text, enabled, flowConversation, legacySkill) {
    var next = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var skillsMatch = /^enabled_skills\s*=\s*\[([^\]]*)\]/m.exec(next);
    if (skillsMatch === null) {
      return next;
    }
    var current = tomlStringArrayValues(skillsMatch[1]);
    var wanted = current.filter(function (slug) {
      return slug !== FLOW_CLI_SKILL_SLUG && !(enabled && flowConversation === true && slug === VIBE_LEGACY_SKILL_SLUG);
    });
    if (enabled && flowConversation !== true && legacySkill === true && wanted.indexOf(VIBE_LEGACY_SKILL_SLUG) < 0) {
      wanted.unshift(VIBE_LEGACY_SKILL_SLUG);
    }
    if (enabled) {
      wanted.push(FLOW_CLI_SKILL_SLUG);
    }
    return wanted.join("\n") === current.join("\n") ? next
      : next.substring(0, skillsMatch.index) + "enabled_skills = " + tomlArray(wanted) + next.substring(skillsMatch.index + skillsMatch[0].length);
  }

  // The tools of the `Convertigo` server a `flow` conversation with c8o does not offer the model: all of them (Vibe names
  // an MCP tool <server>_<tool>). The facade offered only the Convertigo tools its Flow MCP relays (LEGACY_RELAY_TOOLS of
  // lib_flow_mcp); c8o reaches the same relay. The server stays declared: the home, its reuse and the probe of each turn
  // are those of a Studio home.
  var VIBE_FLOW_CLI_HIDDEN_TOOLS = "Convertigo_*";

  // The top-level disabled_tools of config.toml with VIBE_FLOW_CLI_HIDDEN_TOOLS, or without it (never the disabled_tools
  // of a server table, which only come after the first table).
  function mergeVibeFlowCliHiddenTools(text, hidden) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var tableAt = source.search(/^\[/m);
    var head = tableAt < 0 ? source : source.substring(0, tableAt);
    var match = /^disabled_tools\s*=\s*\[([^\]]*)\]\n?/m.exec(head);
    var current = match === null ? [] : tomlStringArrayValues(match[1]);
    var wanted = current.filter(function (name) { return name !== VIBE_FLOW_CLI_HIDDEN_TOOLS; });
    if (hidden === true) {
      wanted.push(VIBE_FLOW_CLI_HIDDEN_TOOLS);
    }
    if (wanted.join("\n") === current.join("\n")) {
      return source;
    }
    var line = wanted.length ? "disabled_tools = " + tomlArray(wanted) + "\n" : "";
    if (match !== null) {
      return source.substring(0, match.index) + line + source.substring(match.index + match[0].length);
    }
    // a new key: after the other top-level keys, before the first table
    return tableAt < 0 ? source.replace(/\n*$/, "\n") + line : head.replace(/\n*$/, "\n") + line + "\n" + source.substring(tableAt);
  }

  // The c8o files of a home (flowCliMode), or their removal when the conversation has the Flow MCP server.
  function syncVibeFlowCli(options, vibeHome, mcpEndpoint, report) {
    options = options || {};
    if (report.ok !== true || boolValue(options.dryRun, false)) {
      return report;
    }
    var enabled = flowCliMode("vibe", mcpEndpoint, options);
    var flowConversation = enabled && normalizeSkillProfile(options) === "flow";
    // the Legacy c8o of a yaml conversation (legacyCliMode) has the same c8o.json and launchers, and hides the same tools
    var legacy = !enabled && legacyCliMode("vibe", mcpEndpoint, options);
    try {
      var bin = new File(vibeHome, "bin");
      var files = [new File(vibeHome, FLOW_CLI_CONFIG_FILE), new File(bin, "c8o"), new File(bin, "c8o.cmd")];
      var skillDir = new File(new File(vibeHome, "skills"), FLOW_CLI_SKILL_SLUG);
      if (enabled) {
        var source = flowSkillSourceFile(options, FLOW_CLI_SKILL_SLUG);
        if (source === null) {
          throw new Error("Missing Flow skill source: " + FLOW_CLI_SKILL_SLUG);
        }
        var script = filePath(flowCliScript()), node = flowCliNode(options);
        var contents = [flowCliConfig(mcpEndpoint, options), flowCliLauncher(node, script), flowCliLauncherCmd(node, script)];
        ensureDirectory(bin);
        for (var i = 0; i < files.length; i++) {
          var write = writeManagedTextFile(files[i], contents[i], false);
          (write.status === "unchanged" ? report.reused : report.copied).push(String(files[i].getName()));
        }
        files[1].setExecutable(true, false);
        var skill = writeManagedTextFile(new File(skillDir, "SKILL.md"), readTextFile(source), false);
        (skill.status === "unchanged" ? report.reused : report.copied).push("skills/" + FLOW_CLI_SKILL_SLUG + "/SKILL.md");
      } else {
        var removed = [], errors = [];
        for (var j = 0; !legacy && j < files.length; j++) {
          if (files[j].isFile() && !files[j]["delete"]()) {
            errors.push(filePath(files[j]));
          }
        }
        if (skillDir.exists()) {
          deleteDirectoryTree(skillDir, removed, errors);
        }
        if (errors.length) {
          throw new Error("Unable to remove the c8o files: " + JSON.stringify(errors));
        }
        // the folder of the launchers, once empty: File.delete leaves a folder that still holds a file
        if (!legacy && bin.isDirectory()) {
          bin["delete"]();
        }
      }
      var configFile = new File(vibeHome, "config.toml");
      if (configFile.isFile()) {
        var config = String(readTextFile(configFile));
        var mergedConfig = mergeVibeFlowCliHiddenTools(mergeVibeFlowCliSkills(config, enabled, flowConversation,
          new File(new File(vibeHome, "skills"), VIBE_LEGACY_SKILL_SLUG).isDirectory()), flowConversation || legacy);
        if (mergedConfig !== config.replace(/\r\n?/g, "\n")) {
          writeTextFile(configFile, mergedConfig);
          report.generated.push("config.toml (" + (enabled ? "c8o skill" : "c8o skill removed") + ")");
        }
      }
      var agentsFile = new File(vibeHome, "AGENTS.md");
      if (agentsFile.isFile()) {
        var agents = String(readTextFile(agentsFile));
        var mergedAgents = mergeVibeFlowCliSection(agents, enabled, flowConversation);
        if (mergedAgents !== agents.replace(/\r\n?/g, "\n")) {
          writeTextFile(agentsFile, mergedAgents);
          report.generated.push("AGENTS.md (" + FLOW_CLI_HEADING.replace(/^#+\s*/, "") + ")");
        }
      }
      report.flowCli = enabled;
    } catch (e) {
      report.ok = false;
      report.flowCli = false;
      report.error = String(e);
      report.message = "Unable to install the c8o command in the Vibe home";
    }
    return report;
  }

  // Legacy Convertigo by c8o (lib_ConvertigoMCP cli/c8o.mjs) instead of the `Convertigo` MCP tools, in a Studio
  // conversation of the yaml edit profile: the agent edits the project's files, then `c8o check`, `c8o sync`, `c8o run`,
  // `c8o view`. The profile is required: it gives the file tools their paths, and the MCP its header (c8o sends it too)
  // that refuses the tools that change a project. The `Convertigo` server stays declared (the home, its reuse, the probe
  // of each turn) with its tools hidden from the model (VIBE_FLOW_CLI_HIDDEN_TOOLS); c8o calls the same endpoint with the
  // token of the process. A profile takes the Flow c8o away (flowCliMode), so the two never share a home, only the paths
  // of c8o.json and bin/c8o. A server keeps the MCP tools for every yaml conversation: -Dconvertigo.agent.legacyCli=false
  var LEGACY_CLI_REVISION = "v1";
  var LEGACY_CLI_SKILL_SLUG = "convertigo-legacy-cli";
  var LEGACY_CLI_SKILL_URI = "convertigo://skills/convertigo-legacy-cli";
  var LEGACY_CLI_MINIMUM_VERSION = "0.1.0";
  // The agents whose Studio home gets the Legacy c8o of a yaml conversation: Vibe, Codex (syncCodexLegacyCli) and Claude
  // (claudeLegacyCliMode, which adds its own conditions).
  var LEGACY_CLI_PROVIDERS = { vibe: true, codex: true, claude: true };

  // cli/c8o.mjs of the loaded lib_ConvertigoMCP, or null when it is missing or older than LEGACY_CLI_MINIMUM_VERSION.
  function legacyCliScript() {
    var projectDir = projectDirectoryByName("lib_ConvertigoMCP");
    if (projectDir === null) {
      return null;
    }
    var script = new File(new File(projectDir, "cli"), "c8o.mjs");
    if (!script.isFile()) {
      return null;
    }
    var version = /^const VERSION = "([0-9][0-9.]*)"/m.exec(String(readTextFile(script)).substring(0, 4096));
    return version !== null && versionAtLeast(version[1], LEGACY_CLI_MINIMUM_VERSION) ? script : null;
  }

  // Legacy by c8o for this conversation of `provider` (see above).
  function legacyCliMode(provider, endpoint, options) {
    options = options || {};
    if (LEGACY_CLI_PROVIDERS[trim(provider).toLowerCase()] !== true) {
      return false;
    }
    if (trim(System.getProperty("convertigo.agent.legacyCli")).toLowerCase() === "false") {
      return false;
    }
    if (conversationEditProfile(options) !== "yaml" || studioReadOnly(options)) {
      return false;
    }
    if (!usesProtectedConvertigoMcp(vibeLegacyMcpEndpoint(endpoint), options)) {
      return false;
    }
    try {
      return legacyCliScript() !== null && flowCliNode(options).length > 0;
    } catch (_noLegacyCli) {
      return false;
    }
  }

  // c8o.json of the Legacy c8o: the Convertigo MCP endpoint (without a query), the headers of the conversation's server.
  function legacyCliConfig(endpoint, options) {
    var headers = flowCliHeaders(options);
    headers[EDIT_PROFILE_HEADER] = "yaml";
    var config = { url: vibeLegacyMcpEndpoint(endpoint).replace(/[?#].*$/, ""), headers: headers };
    var project = resolveProjectIdOption(options || {});
    if (project.length) {
      config.project = project;
    }
    return JSON.stringify(config, null, 2) + "\n";
  }

  // The skill as the MCP serves it (convertigo://skills/convertigo-legacy-cli, with the rules of the yaml-editing guide),
  // found in the answer of its resources/read sequence whatever the nesting the XML round trip gives it.
  function findLegacyCliSkillText(value, depth) {
    if (value === null || typeof value === "undefined" || depth > 10) {
      return null;
    }
    if (typeof value === "string") {
      return /^---\s*\nname:\s*convertigo-legacy-cli\s*\n/.test(value.replace(/\r\n?/g, "\n")) ? value : null;
    }
    if (typeof value !== "object") {
      return null;
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        var found = findLegacyCliSkillText(value[key], depth + 1);
        if (found !== null) {
          return found;
        }
      }
    }
    return null;
  }

  function legacyCliSkillText() {
    var text = findLegacyCliSkillText(callLocalSequence("lib_ConvertigoMCP", "mcp_resources_read", { uri: LEGACY_CLI_SKILL_URI }), 0);
    if (text === null) {
      throw new Error("Missing skill: " + LEGACY_CLI_SKILL_URI);
    }
    return text.replace(/\r\n?/g, "\n").replace(/\s+$/, "") + "\n";
  }

  // enabled_skills of config.toml with the Legacy c8o skill alone (the generalist skill teaches the MCP tools), or, when
  // a home loses it, the generalist skill back if the home has it.
  function mergeVibeLegacyCliSkills(text, enabled, legacySkill) {
    var next = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var skillsMatch = /^enabled_skills\s*=\s*\[([^\]]*)\]/m.exec(next);
    if (skillsMatch === null) {
      return next;
    }
    var current = tomlStringArrayValues(skillsMatch[1]);
    var had = current.indexOf(LEGACY_CLI_SKILL_SLUG) >= 0;
    var wanted = current.filter(function (slug) {
      return slug !== LEGACY_CLI_SKILL_SLUG && !(enabled && (slug === VIBE_LEGACY_SKILL_SLUG || slug === FLOW_CLI_SKILL_SLUG));
    });
    if (enabled) {
      wanted.push(LEGACY_CLI_SKILL_SLUG);
    } else if (had && legacySkill === true && wanted.indexOf(VIBE_LEGACY_SKILL_SLUG) < 0) {
      wanted.unshift(VIBE_LEGACY_SKILL_SLUG);
    }
    return wanted.join("\n") === current.join("\n") ? next
      : next.substring(0, skillsMatch.index) + "enabled_skills = " + tomlArray(wanted) + next.substring(skillsMatch.index + skillsMatch[0].length);
  }

  // c8o.json, bin/c8o (and c8o.cmd) and the convertigo-legacy-cli skill of a home whose conversation has the Legacy c8o,
  // or that skill taken away (c8o.json and the launchers stay: a Vibe home shares them with the Flow c8o).
  function writeLegacyCliFiles(home, enabled, mcpEndpoint, options, report) {
    var skillDir = new File(new File(home, "skills"), LEGACY_CLI_SKILL_SLUG);
    if (enabled) {
      var bin = new File(home, "bin");
      var files = [new File(home, FLOW_CLI_CONFIG_FILE), new File(bin, "c8o"), new File(bin, "c8o.cmd")];
      var script = filePath(legacyCliScript()), node = flowCliNode(options);
      var contents = [legacyCliConfig(mcpEndpoint, options),
        "#!/bin/sh\n# c8o of lib_ConvertigoMCP, written by the Convertigo agent bridge\nexec \"" + node + "\" \"" + script + "\" \"$@\"\n",
        "@echo off\r\nrem c8o of lib_ConvertigoMCP, written by the Convertigo agent bridge\r\n\"" + node + "\" \"" + script + "\" %*\r\n"];
      ensureDirectory(bin);
      for (var i = 0; i < files.length; i++) {
        var write = writeManagedTextFile(files[i], contents[i], false);
        (write.status === "unchanged" ? report.reused : report.copied).push(String(files[i].getName()));
      }
      files[1].setExecutable(true, false);
      var skill = writeManagedTextFile(new File(skillDir, "SKILL.md"), legacyCliSkillText(), false);
      (skill.status === "unchanged" ? report.reused : report.copied).push("skills/" + LEGACY_CLI_SKILL_SLUG + "/SKILL.md");
    } else if (skillDir.exists()) {
      var removed = [], errors = [];
      deleteDirectoryTree(skillDir, removed, errors);
      if (errors.length) {
        throw new Error("Unable to remove the c8o skill: " + JSON.stringify(errors));
      }
    }
  }

  // The Legacy c8o files of a home (legacyCliMode), or its skill taken away; after syncVibeFlowCli, which keeps the shared
  // c8o.json and launchers for it. The instructions are the edit profile's section (syncVibeEditProfile).
  function syncVibeLegacyCli(options, vibeHome, mcpEndpoint, report) {
    options = options || {};
    if (report.ok !== true || boolValue(options.dryRun, false)) {
      return report;
    }
    var enabled = legacyCliMode("vibe", mcpEndpoint, options);
    try {
      writeLegacyCliFiles(vibeHome, enabled, mcpEndpoint, options, report);
      var configFile = new File(vibeHome, "config.toml");
      if (configFile.isFile()) {
        var config = String(readTextFile(configFile));
        var merged = mergeVibeLegacyCliSkills(config, enabled, new File(new File(vibeHome, "skills"), VIBE_LEGACY_SKILL_SLUG).isDirectory());
        // syncVibeFlowCli, before, sets the hidden tools of a home without the Legacy c8o
        merged = enabled ? mergeVibeFlowCliHiddenTools(merged, true) : merged;
        if (merged !== config.replace(/\r\n?/g, "\n")) {
          writeTextFile(configFile, merged);
          report.generated.push("config.toml (" + (enabled ? "legacy c8o" : "legacy c8o removed") + ")");
        }
      }
      report.legacyCli = enabled;
    } catch (e) {
      report.ok = false;
      report.legacyCli = false;
      report.error = String(e);
      report.message = "Unable to install the legacy c8o command in the Vibe home";
    }
    return report;
  }

  // The shell of a Codex home with the Legacy c8o: Codex gives its commands its whole process environment. Among the
  // variables named like a token, a key or a secret, only the token c8o reads (CONVERTIGO_MCP_TOKEN, by its exact name)
  // stays: *KEY* and *SECRET* go out by pattern, the other names with TOKEN by their exact names (the patterns of Codex
  // have no negation), listed from the environment the Codex process starts with.
  var CODEX_LEGACY_CLI_SHELL_BEGIN = "# BEGIN lib_ConvertigoAgentBridge legacy c8o shell";
  var CODEX_LEGACY_CLI_SHELL_END = "# END lib_ConvertigoAgentBridge legacy c8o shell";
  var CODEX_LEGACY_CLI_TOKEN_VARIABLE = "CONVERTIGO_MCP_TOKEN";

  // The names a process with the Legacy c8o does not get, when its commands get its whole environment (Claude Code): every
  // name with TOKEN, KEY or SECRET in it, in any casing, of the Studio's environment and of env, but the c8o token.
  function legacyCliHiddenEnvironmentNames(env) {
    var names = {};
    try {
      var iterator = System.getenv().keySet().iterator();
      while (iterator.hasNext() === true) {
        names[String(iterator.next())] = true;
      }
    } catch (_ignoreSystemEnvironment) {}
    var extra = env || {};
    for (var key in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) {
        names[String(key)] = true;
      }
    }
    return Object.keys(names).filter(function (name) {
      return name !== CODEX_LEGACY_CLI_TOKEN_VARIABLE && /TOKEN|KEY|SECRET/i.test(name) && !/_TOKENS$/i.test(name); // MAX_THINKING_TOKENS and the like are budgets
    }).sort();
  }

  // The names of the environment of a Codex process (the Studio's, then env over it) that its shell does not get by name
  function codexLegacyCliShellExcludes(env) {
    var names = {};
    try {
      var iterator = System.getenv().keySet().iterator();
      while (iterator.hasNext() === true) {
        names[String(iterator.next())] = true;
      }
    } catch (_ignoreSystemEnvironment) {}
    var extra = env || {};
    for (var key in extra) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) {
        names[String(key)] = true;
      }
    }
    return Object.keys(names).filter(function (name) {
      // the patterns of Codex ignore the case: another casing of the c8o token would take it away too
      return name.toUpperCase() !== CODEX_LEGACY_CLI_TOKEN_VARIABLE && /TOKEN/i.test(name) && !/KEY|SECRET/i.test(name);
    }).sort();
  }

  function codexLegacyCliShellTable(excludes) {
    var patterns = ["*KEY*", "*SECRET*"].concat(excludes || []);
    return ["[shell_environment_policy]", 'inherit = "all"', "ignore_default_excludes = true",
      "exclude = [" + patterns.map(function (pattern) { return JSON.stringify(String(pattern)); }).join(", ") + "]"].join("\n");
  }

  function mergeCodexLegacyCliShell(text, enabled, excludes) {
    // the block, its markers apart (another patch of config.toml can take a marker with the table before it) and the
    // table it adds, whatever names it excluded; a shell_environment_policy of the user's (table, dotted keys or inline)
    // is kept
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    var managedTables = /\[shell_environment_policy\]\ninherit = "all"\nignore_default_excludes = true\nexclude = \["\*KEY\*", "\*SECRET\*"(?:, "(?:[^"\\\n]|\\.)*")*\]\n?/g;
    if (enabled) {
      // the names the table already excludes stay: a setup (the Studio's environment) never shortens the list of the
      // start before it (the environment of the Codex process), and config.toml does not change between them
      var names = {};
      (excludes || []).forEach(function (name) { names[String(name)] = true; });
      (source.match(managedTables) || []).forEach(function (table) {
        (table.slice(table.indexOf("exclude = [")).match(/"(?:[^"\\\n]|\\.)*"/g) || []).slice(2).forEach(function (quoted) {
          try {
            names[String(JSON.parse(quoted))] = true;
          } catch (_ignoreName) {}
        });
      });
      excludes = Object.keys(names).filter(function (name) {
        return name.toUpperCase() !== CODEX_LEGACY_CLI_TOKEN_VARIABLE;
      }).sort();
    }
    var managed = codexLegacyCliShellTable(excludes);
    if (enabled && source.indexOf(managed + "\n") >= 0 && (source.match(managedTables) || []).length === 1) {
      // already there, its markers or not (another patch moves tables after it): left where it is, config.toml unchanged
      return source;
    }
    var without = source.split(CODEX_LEGACY_CLI_SHELL_BEGIN + "\n").join("").split(CODEX_LEGACY_CLI_SHELL_END + "\n").join("")
      .split(CODEX_LEGACY_CLI_SHELL_BEGIN).join("").split(CODEX_LEGACY_CLI_SHELL_END).join("")
      .replace(managedTables, "");
    if (without !== source) {
      without = without.replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n");
    }
    if (!enabled || /^\s*(?:\[shell_environment_policy\]|shell_environment_policy\s*[.=])/m.test(without)) {
      return without;
    }
    return without.replace(/\n*$/, "\n\n") + [CODEX_LEGACY_CLI_SHELL_BEGIN, managed, CODEX_LEGACY_CLI_SHELL_END, ""].join("\n");
  }


  // The shell block of config.toml in a Codex home, for the environment its Codex process starts with (env over the
  // Studio's): written at the setup, then again at the start with the process environment. True when config.toml changed.
  function syncCodexLegacyCliShell(codexHome, enabled, env) {
    var home = trim(codexHome);
    var configFile = home.length ? new File(home, "config.toml") : null;
    if (!configFile || !configFile.isFile()) {
      return false;
    }
    var config = String(readTextFile(configFile));
    var merged = mergeCodexLegacyCliShell(config, enabled, enabled ? codexLegacyCliShellExcludes(env) : []);
    if (merged === config.replace(/\r\n?/g, "\n")) {
      return false;
    }
    writeTextFile(configFile, merged);
    return true;
  }

  // The Legacy c8o of a Codex conversation of the yaml profile (legacyCliMode "codex"), after setupCodexStudio: the files
  // of writeLegacyCliFiles in its CODEX_HOME, the edit profile section of AGENTS.md and the shell environment that keeps
  // the token for c8o; all taken away otherwise. Its process gets C8O_CONFIG and bin on the PATH (applyFlowCliEnvironment).
  function syncCodexLegacyCli(options, homePath, mcpEndpoint, report) {
    options = options || {};
    var home = trim(homePath);
    if (report.ok !== true || !home.length || boolValue(options.dryRun, false)) {
      return report;
    }
    var enabled = legacyCliMode("codex", mcpEndpoint, options);
    try {
      var codexHome = new File(home);
      writeLegacyCliFiles(codexHome, enabled, mcpEndpoint, options, report);
      // a Codex home has no AGENTS.md of its own: the yaml profile writes one with its section, taken away with it
      var agentsFile = new File(codexHome, "AGENTS.md");
      var hadAgents = agentsFile.isFile();
      var agents = hadAgents ? String(readTextFile(agentsFile)).replace(/\r\n?/g, "\n") : "";
      var cliRoot = enabled && !resolveProjectIdOption(options).length ? cliProjectsRoot(options) : "";
      var section = enabled ? codexLegacyCliSection(vibeEditProfileSection("yaml", editProfileProjects(options), true, cliRoot)) : "";
      var ownAgents = trim(mergeVibeEditProfileAgents(agents, "")).length > 0;
      var mergedAgents = ownAgents ? mergeVibeEditProfileAgents(agents, section)
        : (section.length ? section.replace(/\s+$/, "") + "\n" : (agents.indexOf(VIBE_EDIT_PROFILE_HEADING) >= 0 ? "" : agents));
      if (!trim(mergedAgents).length && agents.indexOf(VIBE_EDIT_PROFILE_HEADING) >= 0) {
        if (!agentsFile["delete"]()) {
          // a file that cannot go is left empty: Codex reads no instruction from it
          writeTextFile(agentsFile, "");
        }
        report.generated.push("AGENTS.md (legacy c8o removed)");
      } else if (mergedAgents !== agents) {
        writeTextFile(agentsFile, mergedAgents);
        report.generated.push("AGENTS.md (" + (enabled ? "legacy c8o" : "legacy c8o removed") + ")");
      }
      if (syncCodexLegacyCliShell(home, enabled, parseObject(options.env, {}))) {
        report.generated.push("config.toml (" + (enabled ? "legacy c8o shell" : "legacy c8o shell removed") + ")");
      }
      report.legacyCli = enabled;
    } catch (e) {
      report.ok = false;
      report.legacyCli = false;
      report.error = String(e);
      report.message = "Unable to install the legacy c8o command in the Codex home";
    }
    return report;
  }

  // "yaml" for a Codex conversation that has the Legacy c8o (legacyCliMode on the conversation's own options, not on a
  // copy for another profile), "" otherwise: the switch off, no c8o, html or the default profile add no header.
  function codexLegacyEditProfile(options) {
    var base = options && options.profileBaseOptions || options || {};
    return legacyCliMode("codex", resolveMcpEndpoint(base), base) ? "yaml" : "";
  }

  // The yaml section of a Vibe home, for Codex: its file tool is apply_patch, and nothing confines its paths but the rule.
  function codexLegacyCliSection(section) {
    return String(section)
      .replace("- The `Convertigo` MCP tools are not offered here. The reading and testing ones",
        "- Do not use the `Convertigo` MCP tools in this conversation (the server refuses those that change a project). The reading and testing ones")
      .replace("- Your file tools (`write_file`, `edit`) write only ", "- Write only ")
      .replace("; any other path is refused.", ".");
  }

  // The shell of the Vibe `bash` tool in a Studio home. Without one, Vibe runs the first of zsh, bash and sh found on
  // the PATH, and zsh, the macOS login shell, reads a word starting with `=` as a command path (its EQUALS option):
  // `[ "$a" == "$b" ]` fails with « == not found ». Windows keeps the choice of Vibe.
  var VIBE_BASH_SHELL = "/bin/bash";

  function vibeBashShell() {
    try {
      return !isWindows() && new File(VIBE_BASH_SHELL).canExecute() === true ? VIBE_BASH_SHELL : "";
    } catch (e) {
      return "";
    }
  }

  // config.toml with `shell` in its [tools.bash] table; a `shell` already there is kept. Without that table (both the
  // Legacy setup and the Flow facade write it, with its permission) nothing is added: a table holding only the shell
  // would stop them adding the permission, and another spelling of the table would be declared twice.
  function mergeVibeBashShell(text, shell) {
    var source = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    if (!trim(shell).length) {
      return source;
    }
    var line = 'shell = "' + tomlString(shell) + '"';
    var header = /^[ \t]*\[[ \t]*tools[ \t]*\.[ \t]*"?bash"?[ \t]*\][ \t]*(#.*)?$/m.exec(source);
    if (header === null) {
      return source;
    }
    var bodyAt = header.index + header[0].length;
    var next = source.substring(bodyAt).search(/^[ \t]*\[/m);
    var body = next < 0 ? source.substring(bodyAt) : source.substring(bodyAt, bodyAt + next);
    if (/^[ \t]*"?shell"?[ \t]*=/m.test(body)) {
      return source;
    }
    return source.substring(0, bodyAt) + "\n" + line + source.substring(bodyAt);
  }

  function syncVibeBashShell(options, vibeHome, report) {
    if (report.ok !== true || boolValue(options && options.dryRun, false)) {
      return report;
    }
    try {
      var configFile = new File(vibeHome, "config.toml");
      if (configFile.isFile()) {
        var config = String(readTextFile(configFile));
        var merged = mergeVibeBashShell(config, vibeBashShell());
        if (merged !== config.replace(/\r\n?/g, "\n")) {
          writeTextFile(configFile, merged);
          report.generated.push("config.toml (bash shell)");
        }
      }
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to set the shell of the Vibe home";
    }
    return report;
  }

  // options: the conversation's; a read-only Studio leaves its shell out (VIBE_SHELL_PYTHON_RULE)
  function vibeFlowFacadeAgents(flowMcpEndpoint, options) {
    return [
      "# Convertigo Vibe Workspace (Flow)",
      "",
      "- This conversation builds with Convertigo Flow. Its one Convertigo MCP server is `" + VIBE_FLOW_MCP_SERVER_NAME + "` (`" + trim(flowMcpEndpoint) + "`): the Flow tools, and the Convertigo tools a Flow project needs, relayed (`project-save`, `log-view`, `scheduler-*`, `requestable-execute`, `project-list`, `marketplace-*`, read-only `databaseobject-*`).",
      "- Start with the `convertigo-flow-mcp` skill, then the `convertigo-flow-backend` or `convertigo-flow-frontend-svelte` specialist skill the task needs.",
      "- Legacy Convertigo or NGX authoring is not available in this conversation: if the user asks for it, say so instead of working around it.",
      "- Vibe has no MCP `resources/read`: read a guide with `flow-resource-get` and its `uri` (`flow://guide/<name>`, `flow://lib/<library>/<guide>`); the text is in `structuredContent.text`.",
      "- Provide model credentials through the process environment; do not copy secrets into this isolated home.",
      "- Never hand-edit Convertigo YAML or generated files: change source objects through the MCP tools.",
      tigoRoleRule(false),
      STUDIO_FRICTION_REPORT_RULE,
      VIBE_PLAYWRIGHT_TOOLS_RULE,
      PLAYWRIGHT_WAIT_RULE,
      vibeProgramBudgetRule("flow"),
      VIBE_MCP_UNANSWERED_RULE,
      AGENT_TEMP_DIR_RULE,
      studioReadOnly(options) ? null : VIBE_SHELL_PYTHON_RULE,
      "",
      "## After a context compaction (Convertigo Flow)",
      "",
      "- Reload the `convertigo-flow-mcp` skill and the specialist skill of the task, read the project's `docs/generated/PROGRESS.md` when it exists, and read a source with `code-get` before patching it. Never rebuild a name or a revision from memory.",
      "- Keep the `todo` list current after each step.",
      ""
    ].filter(function (line) { return line !== null; }).join("\n");
  }

  // A Flow-only Vibe home (vibeFlowFacade): lib_ConvertigoMCP._setupVibe is not run, as the home has no Convertigo
  // server to prepare; the Bridge writes its AGENTS.md, the plan sync hook, then the Flow pack.
  function setupVibeFlowFacadeHome(options, vibeHome, mcpEndpoint) {
    options = options || {};
    var flowMcpEndpoint = vibeFlowMcpEndpoint(mcpEndpoint, options);
    var report = {
      attempted: true,
      ok: true,
      provider: "vibe",
      source: "lib_ConvertigoAgentBridge (Flow MCP facade)",
      target: filePath(vibeHome),
      copied: [],
      generated: [],
      reused: [],
      warnings: [],
      skillStatus: "",
      agentsStatus: "",
      configStatus: "",
      settingsCacheInvalidated: false,
      resolvedVibeHome: filePath(vibeHome),
      resolvedMcpUrl: flowMcpEndpoint,
      skillPath: filePath(new File(new File(new File(vibeHome, "skills"), "convertigo-flow-mcp"), "SKILL.md")),
      skipped: false,
      message: "",
      error: ""
    };
    if (boolValue(options.dryRun, false)) {
      report.message = "Flow MCP facade: nothing written (dry run)";
      return report;
    }
    try {
      ensureDirectory(vibeHome);
      var agentsWrite = writeManagedTextFile(new File(vibeHome, "AGENTS.md"), vibeFlowFacadeAgents(flowMcpEndpoint, options), false);
      report.agentsStatus = agentsWrite.status;
      (agentsWrite.status === "unchanged" ? report.reused : report.generated).push("AGENTS.md");
      try {
        report.planSyncHookStatus = installVibePlanSyncHook(options, vibeHome);
      } catch (planSyncError) {
        report.planSyncHookStatus = "error";
        report.warnings.push("Plan sync hook not installed: " + String(planSyncError));
      }
      if (report.planSyncHookStatus === "updated") {
        report.generated.push("hooks.toml (" + VIBE_PLAN_SYNC_HOOK + ")");
      }
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to prepare the Flow-only Vibe home";
      return report;
    }
    report = syncVibeFlowPack(options, vibeHome, mcpEndpoint, report);
    report.skillStatus = report.ok === true ? "synchronized" : "error";
    return report;
  }

  function setupCodexFromMcpProject(options, codexHome, mcpEndpoint, profile) {
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile });
    var skillKey = capabilityProfile.setupSkillKey;
    var skillLabel = capabilityProfile.label;
    var setupProject = capabilityProfile.setupProject;
    var report = {
      attempted: false,
      ok: false,
      source: setupProject + "._setupCodex",
      skillStatus: "",
      backendSkillStatus: "",
      frontendSkillStatus: "",
      configStatus: "",
      resolvedCodexHome: filePath(codexHome),
      resolvedMcpUrl: trim(mcpEndpoint) || resolveMcpEndpoint(options),
      skillPath: "",
      backendSkillPath: "",
      frontendSkillPath: "",
      warnings: [],
      dryRun: boolValue(options.dryRun, false),
      message: "",
      error: ""
    };
    if (projectDirectoryByName(setupProject) === null) {
      report.error = setupProject + " project not loaded";
      report.message = capabilityProfile.setupRequired
        ? "Required capability project not loaded: " + setupProject
        : setupProject + " project not loaded; using bridge fallback skill generator";
      return report;
    }
    report.attempted = true;
    try {
      var response = callLocalSequence(setupProject, "_setupCodex", {
        codexHome: filePath(codexHome),
        mcpUrl: report.resolvedMcpUrl,
        dryRun: report.dryRun ? "true" : "false"
      });
      var result = findSetupCodexResult(response, 0);
      if (result === null) {
        throw new Error(setupProject + "._setupCodex did not return a setup result");
      }
      var skillInfo = skillKey.length && result.skills && result.skills[skillKey] ? result.skills[skillKey] : null;
      if (capabilityProfile.id === "nocode" && skillInfo === null) {
        throw new Error("lib_ConvertigoMCP._setupCodex did not return convertigo-nocode skill details");
      }
      var skillPaths = result.skillPaths && typeof result.skillPaths === "object" ? result.skillPaths : {};
      report.ok = true;
      report.skillStatus = trim(skillInfo && skillInfo.status) || trim(result.skillStatus) || "unknown";
      report.backendSkillStatus = trim(result.backendSkillStatus);
      report.frontendSkillStatus = trim(result.frontendSkillStatus);
      report.configStatus = trim(result.configStatus) || "unknown";
      report.resolvedCodexHome = trim(result.resolvedCodexHome) || report.resolvedCodexHome;
      report.resolvedMcpUrl = trim(result.resolvedMcpUrl) || report.resolvedMcpUrl;
      report.skillPath = trim(skillInfo && skillInfo.path) || trim(skillPaths[skillKey]) || trim(result.skillPath);
      report.backendSkillPath = trim(result.backendSkillPath);
      report.frontendSkillPath = trim(result.frontendSkillPath);
      if (result.warnings && typeof result.warnings.length !== "undefined") {
        for (var i = 0; i < result.warnings.length; i++) {
          var warning = trim(result.warnings[i]);
          if (warning.length) {
            report.warnings.push(warning);
          }
        }
      }
      report.message = skillLabel + " skill synchronized from " + setupProject + "._setupCodex";
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to synchronize from " + setupProject + "._setupCodex"
        + (capabilityProfile.setupRequired ? "" : "; using bridge fallback skill generator");
    }
    return report;
  }

  function skillGuidanceVersion(content) {
    var match = String(content == null ? "" : content).match(/^- Skill guidance version:\s*`([^`]+)`\./m);
    return match === null ? "" : trim(match[1]);
  }

  function installedSkillGuidanceVersion(skillPath) {
    var path = trim(skillPath);
    if (!path.length) {
      return "";
    }
    try {
      return skillGuidanceVersion(readTextFile(new File(path)));
    } catch (e) {
      return "";
    }
  }

  function installedProfileGuidanceVersion(codexHome, options) {
    if (codexHome === null || typeof codexHome === "undefined") {
      return "";
    }
    var skillSlug = agentCapabilityProfile(options || {}).skillSlug;
    var skillFile = new File(new File(new File(codexHome, "skills"), skillSlug), "SKILL.md");
    return installedSkillGuidanceVersion(filePath(skillFile));
  }

  function mcpSkillSourceCandidate(options) {
    var explicit = trim(options.mcpSkillsSourceDir || options.skillsSourceDir || options.convertigoMcpDir);
    if (explicit.length) {
      return new File(explicit);
    }
    var projectDir = projectDirectoryByName("lib_ConvertigoMCP");
    if (projectDir !== null) {
      return projectDir;
    }
    var home = String(System.getProperty("user.home"));
    var candidates = [
      new File(home, "git/c8oprj-lib-c8o-mcp"),
      new File(home, "git/c8oprj-convertigo-mcp")
    ];
    for (var i = 0; i < candidates.length; i++) {
      if (isMcpSkillSource(candidates[i])) {
        return candidates[i];
      }
    }
    return null;
  }

  function isMcpSkillSource(dir) {
    return dir !== null && dir.exists() && dir.isDirectory() &&
      new File(dir, "AGENT.md").isFile() &&
      new File(dir, "TOOLS.md").isFile();
  }

  function shouldCopySkillFile(file) {
    var name = String(file.getName());
    if (name === "AGENT.md" || name === "TOOLS.md" || name === "SKILL.md") {
      return true;
    }
    return name.toLowerCase().lastIndexOf(".md") === name.length - 3;
  }

  function copySkillTree(source, target, relative, report) {
    var sourceEntry = new File(source, relative);
    if (!sourceEntry.exists()) {
      return;
    }
    if (sourceEntry.isFile()) {
      if (shouldCopySkillFile(sourceEntry)) {
        var destination = new File(target, relative);
        writeTextFile(destination, readTextFile(sourceEntry));
        report.copied.push(relative);
      }
      return;
    }
    if (!sourceEntry.isDirectory()) {
      return;
    }
    var children = sourceEntry.listFiles();
    if (children === null) {
      return;
    }
    for (var i = 0; i < children.length; i++) {
      var child = children[i];
      var childRelative = relative.length ? relative + "/" + child.getName() : String(child.getName());
      if (child.isDirectory()) {
        copySkillTree(source, target, childRelative, report);
      } else if (shouldCopySkillFile(child)) {
        var destination = new File(target, childRelative);
        writeTextFile(destination, readTextFile(child));
        report.copied.push(childRelative);
      }
    }
  }

  function noCodeSkillSourceFile(options) {
    options = options || {};
    var candidates = [];
    var explicit = trim(options.mcpSkillsSourceDir || options.skillsSourceDir || options.convertigoMcpDir);
    if (explicit.length) {
      var explicitFile = new File(explicit);
      candidates.push(new File(explicitFile, "SKILL.md"));
      candidates.push(new File(new File(explicitFile, "convertigo-nocode"), "SKILL.md"));
      candidates.push(new File(new File(new File(explicitFile, "resources"), "convertigo-nocode"), "SKILL.md"));
    }
    var sourceRoot = mcpSkillSourceCandidate(options);
    if (sourceRoot !== null) {
      candidates.push(new File(new File(new File(sourceRoot, "resources"), "convertigo-nocode"), "SKILL.md"));
    }
    var home = String(System.getProperty("user.home"));
    candidates.push(new File(home, "git/c8oprj-lib-c8o-mcp/resources/convertigo-nocode/SKILL.md"));
    candidates.push(new File(home, "git/c8oprj-convertigo-mcp/resources/convertigo-nocode/SKILL.md"));
    for (var i = 0; i < candidates.length; i++) {
      var file = candidates[i];
      if (file !== null && file.isFile()) {
        return file;
      }
    }
    return null;
  }

  function flowSkillSourceFile(options, skillSlug) {
    options = options || {};
    skillSlug = trim(skillSlug) || "convertigo-flow-mcp";
    var candidates = [];
    var explicit = trim(options.flowSkillsSourceDir || options.skillsSourceDir || options.flowMcpDir);
    if (explicit.length) {
      var explicitFile = new File(explicit);
      if (skillSlug === "convertigo-flow-mcp") {
        candidates.push(new File(explicitFile, "SKILL.md"));
      }
      candidates.push(new File(new File(explicitFile, skillSlug), "SKILL.md"));
      candidates.push(new File(explicitFile, "_flow/resources/skills/" + skillSlug + "/SKILL.md"));
      candidates.push(new File(new File(new File(new File(explicitFile, "libs"), "flow"), "resources"), "skills/" + skillSlug + "/SKILL.md"));
    }
    // `_flow/resources/skills` is where lib_flow_mcp._setupCodex reads them since the `_flow` layout,
    // `libs/flow/resources/skills` the layout before it.
    var projectDir = projectDirectoryByName("lib_flow_mcp");
    if (projectDir !== null) {
      candidates.push(new File(projectDir, "_flow/resources/skills/" + skillSlug + "/SKILL.md"));
      candidates.push(new File(projectDir, "libs/flow/resources/skills/" + skillSlug + "/SKILL.md"));
    }
    var home = String(System.getProperty("user.home"));
    candidates.push(new File(home, "git/lib_flow_mcp/_flow/resources/skills/" + skillSlug + "/SKILL.md"));
    candidates.push(new File(home, "git/lib_flow_mcp/libs/flow/resources/skills/" + skillSlug + "/SKILL.md"));
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i] !== null && candidates[i].isFile()) {
        return candidates[i];
      }
    }
    return null;
  }

  function normalizeNoCodeSkillContent(content, mcpEndpoint) {
    var text = String(content == null ? "" : content);
    var versionLine = "- Skill guidance version: `" + mcpProjectGuidanceVersion() + "`.";
    var endpointLine = "- Expected MCP endpoint: `" + trim(mcpEndpoint) + "`.";
    if (/^- Skill guidance version: `[^`]*`\./m.test(text)) {
      text = text.replace(/^- Skill guidance version: `[^`]*`\./m, versionLine);
    }
    if (/^- Expected MCP endpoint: `[^`]*`\./m.test(text)) {
      text = text.replace(/^- Expected MCP endpoint: `[^`]*`\./m, endpointLine);
    }
    return text;
  }

  // The No Code skill of lib_ConvertigoMCP is SKILL.md and the drawer files its `> Drawer` lines name, in the same
  // folder (its AGENT.md, "The No Code skill"): Vibe shows the model 8,000 characters of a longer tool answer, and a No
  // Code agent reads no MCP resource. The drawers are installed next to SKILL.md, and one stays only while the installed
  // SKILL.md names it: an MCP of before the drawers ships SKILL.md alone, and its install removes what a newer one left.
  var NOCODE_SKILL_DRAWER_LINE = "^> Drawer `([a-z0-9][a-z0-9-]*\\.md)` ";

  function noCodeSkillDrawerNames(skillText) {
    var pattern = new RegExp(NOCODE_SKILL_DRAWER_LINE, "gm");
    var text = String(skillText == null ? "" : skillText);
    var names = [];
    var match;
    while ((match = pattern.exec(text)) !== null) {
      if (names.indexOf(match[1]) === -1) {
        names.push(match[1]);
      }
    }
    return names;
  }

  // The drawers SKILL.md names, read beside its source file; a missing one is listed, the others are still copied.
  function noCodeSkillDrawers(skillFile, skillText) {
    var result = { drawers: [], missing: [] };
    var names = noCodeSkillDrawerNames(skillText);
    var folder = skillFile === null ? null : skillFile.getParentFile();
    for (var i = 0; i < names.length; i++) {
      var file = folder === null ? null : new File(folder, names[i]);
      if (file !== null && file.isFile()) {
        result.drawers.push({ name: names[i], content: readTextFile(file), source: file });
      } else {
        result.missing.push(names[i]);
      }
    }
    return result;
  }

  // Removes the Markdown files of a No Code skill folder that skillText, its SKILL.md, does not name; other files stay.
  function pruneNoCodeSkillDrawers(skillDir, skillText, dryRun) {
    var result = { removed: [], errors: [] };
    var named = noCodeSkillDrawerNames(skillText);
    var children = skillDir.isDirectory() ? skillDir.listFiles() : null;
    for (var i = 0; children !== null && i < children.length; i++) {
      var name = String(children[i].getName());
      if (!children[i].isFile() || !/\.md$/i.test(name) || name === "SKILL.md" || named.indexOf(name) !== -1) {
        continue;
      }
      try {
        if (dryRun === true || children[i]["delete"]()) {
          result.removed.push(name);
        } else {
          result.errors.push(name);
        }
      } catch (e) {
        result.errors.push(name + ": " + e);
      }
    }
    return result;
  }

  function reportNoCodeSkillPrune(prune, report) {
    for (var i = 0; i < prune.removed.length; i++) {
      (report.removed || (report.removed = [])).push("skills/convertigo-nocode/" + prune.removed[i]);
    }
    if (prune.errors.length) {
      (report.warnings || (report.warnings = [])).push("Unable to remove stale No Code skill drawers: " + prune.errors.join(", "));
    }
  }

  // Writes a No Code skill folder from managedSkillContent: SKILL.md, its drawers, then the stale drawers removed.
  // The report gets each file under copied/generated/reused and the removed ones; the status covers the whole folder.
  function writeNoCodeSkillFolder(skillDir, noCodeSkill, dryRun, report) {
    var skillFile = new File(skillDir, "SKILL.md");
    var write = writeManagedTextFile(skillFile, noCodeSkill.content, dryRun);
    var statuses = [write.status];
    (write.status === "unchanged" ? report.reused : (noCodeSkill.copied === true ? report.copied : report.generated))
      .push("skills/convertigo-nocode/SKILL.md");
    var drawers = noCodeSkill.drawers || [];
    for (var i = 0; i < drawers.length; i++) {
      var drawerWrite = writeManagedTextFile(new File(skillDir, drawers[i].name), drawers[i].content, dryRun);
      statuses.push(drawerWrite.status);
      (drawerWrite.status === "unchanged" ? report.reused : report.copied).push("skills/convertigo-nocode/" + drawers[i].name);
    }
    var missing = noCodeSkill.missingDrawers || [];
    for (var j = 0; j < missing.length; j++) {
      (report.warnings || (report.warnings = [])).push("No Code skill drawer not found beside " + noCodeSkill.source + ": " + missing[j]);
    }
    var prune = pruneNoCodeSkillDrawers(skillDir, noCodeSkill.content, dryRun);
    reportNoCodeSkillPrune(prune, report);
    if (prune.removed.length) {
      statuses.push("updated");
    }
    return {
      status: statuses.indexOf("created") !== -1 ? "created" : (statuses.indexOf("updated") !== -1 ? "updated" : "unchanged"),
      path: filePath(skillFile)
    };
  }

  function managedSkillContent(options, profile, mcpEndpoint) {
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile });
    if (capabilityProfile.id === "flow") {
      var flowFile = flowSkillSourceFile(options);
      if (flowFile !== null) {
        return {
          content: readTextFile(flowFile),
          source: filePath(flowFile),
          copied: true
        };
      }
      return {
        content: "",
        source: "",
        copied: false,
        missing: true
      };
    }
    if (capabilityProfile.id === "nocode") {
      var noCodeFile = noCodeSkillSourceFile(options);
      if (noCodeFile !== null) {
        var noCodeText = readTextFile(noCodeFile);
        // writeNoCodeSkillFolder installs them next to SKILL.md
        var noCodeDrawers = noCodeSkillDrawers(noCodeFile, noCodeText);
        return {
          content: normalizeNoCodeSkillContent(noCodeText, mcpEndpoint),
          drawers: noCodeDrawers.drawers,
          missingDrawers: noCodeDrawers.missing,
          source: filePath(noCodeFile),
          copied: true
        };
      }
      return {
        content: buildConvertigoNoCodeSkill(mcpEndpoint),
        drawers: [],
        missingDrawers: [],
        source: "generated fallback",
        copied: false
      };
    }
    return {
      content: buildConvertigoGeneralistSkill(mcpEndpoint),
      source: "generated",
      copied: false
    };
  }

  function normalizeSkillProfile(options) {
    return agentCapabilityProfile(options).id;
  }

  function requestedSkillProfile(options) {
    options = options || {};
    return trim(
      optionOrRequest(options, "agentProfile") ||
      optionOrRequest(options, "skillProfile") ||
      optionOrRequest(options, "assistantContext") ||
      optionOrRequest(options, "profile")
    ).toLowerCase();
  }

  function requestedUserId(options) {
    return trim(optionOrRequest(options || {}, "userId"));
  }

  function profileByAlias(value) {
    var normalized = trim(value).toLowerCase();
    for (var id in AGENT_CAPABILITY_PROFILES) {
      if (!Object.prototype.hasOwnProperty.call(AGENT_CAPABILITY_PROFILES, id)) {
        continue;
      }
      var profile = AGENT_CAPABILITY_PROFILES[id];
      for (var i = 0; i < profile.aliases.length; i++) {
        if (normalized === profile.aliases[i]) {
          return profile;
        }
      }
    }
    return null;
  }

  function agentCapabilityProfile(options) {
    options = options || {};
    var value = requestedSkillProfile(options);
    var project = trim(
      optionOrRequest(options, "targetProject") ||
      optionOrRequest(options, "projectName") ||
      optionOrRequest(options, "projectId") ||
      optionOrRequest(options, "primaryProject") ||
      resolveProjectIdOption(options)
    );
    var explicit = profileByAlias(value);
    var userId = requestedUserId(options);
    if (userId.length && userId.toLowerCase() !== "studio") {
      return AGENT_CAPABILITY_PROFILES.nocode;
    }
    if (userId.toLowerCase() === "studio" && explicit === AGENT_CAPABILITY_PROFILES.nocode) {
      explicit = null;
    }
    if (explicit === AGENT_CAPABILITY_PROFILES.flow && !flowCapabilityAvailable()) {
      explicit = null;
    }
    if (explicit !== null) {
      return explicit;
    }
    if (!value.length && projectUsesFlow(project)) {
      return AGENT_CAPABILITY_PROFILES.flow;
    }
    return AGENT_CAPABILITY_PROFILES.generalist;
  }

  function publicAgentCapabilityProfile(options) {
    var profile = agentCapabilityProfile(options || {});
    return {
      id: profile.id,
      label: profile.label,
      authoringPolicy: profile.authoringPolicy,
      capabilityIds: profile.capabilityIds.slice(0),
      supportedProviders: profile.supportedProviders.slice(0),
      mcpServerName: profile.mcpServerName,
      mcpPath: profile.mcpPath,
      setupProject: profile.setupProject,
      skillSlug: profile.skillSlug,
      specialistSkillSlugs: profile.specialistSkillSlugs.slice(0),
      setupRequired: profile.setupRequired === true
    };
  }

  function publicAgentCapabilityProfiles() {
    var userId = requestedUserId({});
    if (userId.length && userId.toLowerCase() !== "studio") {
      return [publicAgentCapabilityProfile({ agentProfile: "nocode", userId: userId })];
    }
    var profiles = [publicAgentCapabilityProfile({ agentProfile: "generalist", userId: "studio" })];
    if (flowCapabilityAvailable()) {
      profiles.push(publicAgentCapabilityProfile({ agentProfile: "flow", userId: "studio" }));
    }
    return profiles;
  }

  function projectUsesFlow(projectName) {
    if (!flowCapabilityAvailable()) {
      return false;
    }
    var name = trim(projectName);
    if (!name.length) {
      return false;
    }
    var dir = projectDirectoryByName(name);
    if (dir === null) {
      return false;
    }
    if (new File(dir, "libs/flow/engine.yaml").isFile()) {
      return true;
    }
    try {
      var yaml = new File(dir, "c8oProject.yaml");
      return yaml.isFile() && /\[flow\.Flow(?:Engine)?\]/.test(readTextFile(yaml));
    } catch (_ignoreFlowProjectDetection) {
      return false;
    }
  }

  function managedSkillSlug(profile) {
    return agentCapabilityProfile({ agentProfile: profile }).skillSlug;
  }

  function managedSkillLabel(profile) {
    return agentCapabilityProfile({ agentProfile: profile }).label;
  }

  // The tools of the managed Playwright MCP the agents are not offered. browser_run_code_unsafe runs any script in the
  // Playwright MCP process: agents wrote whole Playwright programs with it (a Mistral Large 4 turn through Vibe called it
  // again and again) instead of the dedicated tools the instructions name. Each runtime leaves it out of the server's
  // tool list: the provider runtime with --disallowedTools (claudeCommand), Codex and Vibe with the disabled_tools of the
  // server in config.toml (patchCodexPlaywrightMcpConfigText, writeLocalVibeConfig). browser_evaluate stays.
  var PLAYWRIGHT_MCP_EXCLUDED_TOOLS = ["browser_run_code_unsafe"];
  // How a proof drives the viewer without a verifier sub-agent (Flow, a session without browser-verify).
  var PLAYWRIGHT_DEDICATED_PROOF_TOOLS = "the dedicated Playwright tools: `browser_navigate` to the page, `browser_snapshot` for the element refs, `browser_fill_form` to fill a whole form in one call, `browser_click` and `browser_type` with the snapshot ref in `target`, `browser_evaluate` to read several values in one call, and `browser_take_screenshot`";

  // Vibe keeps the tools of its MCP servers behind search_tool_functions: each search is a model request of several
  // seconds, two of them before the first browser proof of a frontend (pulse, 01/12). Called from run_typescript by their
  // exact names, the Playwright tools need no search (as the rows of a No Code application, noCodeRowsRule).
  // the call shapes follow the tools/list of the Playwright MCP installed when this was written (0.0.86, tests/fixtures/playwright-mcp-0.0.86-tools.json):
  // a guessed argument (`ref`, `elements`, a screenshot without `scale`) is refused by Vibe before the server sees it,
  // and `run_typescript` runs no timer but a zero-delay one
  var VIBE_PLAYWRIGHT_TOOLS_RULE = "- In `run_typescript`, call the Playwright tools by their exact names, without any tool search: `tools.mcp_playwright.browser_navigate({ url })`, `tools.mcp_playwright.browser_snapshot({})`, `tools.mcp_playwright.browser_evaluate({ function: \"() => ...\" })`, `tools.mcp_playwright.browser_take_screenshot({ filename: \"<name>.png\", scale: \"css\" })`, `tools.mcp_playwright.browser_click({ element, target })` and `tools.mcp_playwright.browser_type({ element, target, text })` with the snapshot ref in `target` (never `ref`), `tools.mcp_playwright.browser_fill_form({ fields: [{ name, type: \"textbox\", target, value }] })` for several fields. `run_typescript` refuses `setTimeout` with a delay: to wait, call `tools.mcp_playwright.browser_wait_for({ text, time: 20 })` (`time`: the most seconds to wait, at most 30).";

  // The folder where an agent writes its temporary files (payloads, scripts, notes): one per conversation, under its
  // working directory, created by the Bridge when it starts the conversation's process (prepareAgentTempDir) and named
  // to the agent at the start of each turn (withAgentTempDirPrompt). A Studio session works in the workspace root, where
  // an agent had left such files (`_mcp_payloads/`); the working directory is also where every runtime writes (a
  // confined No Code session: its own folder) and the only place Playwright MCP reads a file from (browser_file_upload).
  // The home of a runtime is often shared by the conversations of a user, so its instructions give the rule and each
  // turn gives the path.
  var AGENT_TEMP_DIR_NAME = ".agent-tmp";
  var AGENT_TEMP_DIR_TURN_MARKER = "Temporary folder of this conversation";
  var AGENT_TEMP_DIR_RULE = "- When you need a temporary file (a payload, a script, a note), write it in the temporary folder of this conversation, which each turn names (`" + AGENT_TEMP_DIR_TURN_MARKER + ": <path>`), never at the workspace or project root.";

  // <cwd>/.agent-tmp/<conversation>, or <cwd>/.agent-tmp when the working directory belongs to the conversation alone
  // (a No Code Vibe session folder); "" without a working directory.
  function agentTempDir(cwd, conversationKey, ownFolder) {
    var base = trim(cwd);
    if (!base.length) {
      return "";
    }
    var folder = childPath(base, AGENT_TEMP_DIR_NAME);
    return ownFolder === true ? folder : childPath(folder, stableId("conversation", trim(conversationKey) || "session"));
  }

  // Sets entry.agentTempDir and creates the folder, but for a settings probe, which never gets a turn.
  function prepareAgentTempDir(entry, conversationKey, options, ownFolder) {
    entry.agentTempDir = agentTempDir(entry.cwd, conversationKey, ownFolder);
    if (entry.agentTempDir.length && !boolValue(options && options.settingsProbe, false)) {
      try {
        ensureDirectory(new File(entry.agentTempDir));
      } catch (_ignoreTempDirAtStart) {}
    }
    return entry.agentTempDir;
  }

  // The turn's line naming the folder, created again if it went away; none when it cannot be created.
  function withAgentTempDirPrompt(promptText, tempDir) {
    var text = String(promptText || "");
    var dir = trim(tempDir);
    if (!dir.length || text.indexOf(AGENT_TEMP_DIR_TURN_MARKER) !== -1) {
      return text;
    }
    try {
      ensureDirectory(new File(dir));
    } catch (_ignoreTempDirAtTurn) {
      return text;
    }
    return AGENT_TEMP_DIR_TURN_MARKER + ": `" + dir + "` (write temporary files there: payloads, scripts, notes; never at the workspace or project root).\n\n" + text;
  }

  // The viewer rules of the agent browser of the Electron Studio (studioAgentBrowserCdpPort), in place of the Studio
  // JxBrowser ones: a dedicated browser window whose one page stays on about:blank until the agent navigates it (the
  // Studio does not show the viewer there), where a new page cannot be opened (no Target.createTarget) and where
  // Browser.close would end the browser itself. Only viewerHomeUrl: on some engines viewerBaseUrl serves the update
  // page, which reloads every second (an agent landed there).
  var STUDIO_AGENT_BROWSER_ATTACHED = "They are attached to the Studio agent browser over CDP.";
  var STUDIO_AGENT_BROWSER_PAGE_RULE = "- The Studio agent browser, a dedicated browser window of the Electron Studio, exposes ONE existing page over CDP, `about:blank` until you navigate it. Reuse that page: navigate it with the Playwright `browser_navigate` tool to the viewer URL (the `viewerHomeUrl` that `mobile-builder-open` returns, never its `viewerBaseUrl`; for Flow, the dev viewer URL of the capability pack), then use snapshot, click and evaluate on it. Do not open a new tab or page (not supported), do not close tabs or the browser, never call `Browser.close`, and do not drive it with ad hoc `require('playwright')` scripts or raw CDP. This replaces the Studio JxBrowser rules of the Convertigo skills.";
  var STUDIO_AGENT_BROWSER_READY_RULE = "- Navigate the agent browser once the viewer is ready: `mobile-builder-open` reports `status:\"ready\"` (while it reports `building`, poll `mobile-builder-open(stateOnly=true, wait=true)`), or the Flow capability pack reports its dev viewer ready. `mobile-builder-open` does not navigate this browser: its `browserControlReady:true` only says the agent browser answers, and `browserDebugPortMatched` is always true there.";
  var STUDIO_AGENT_BROWSER_FAILURE_RULE = "- If the Playwright tools are unavailable, disabled, or cannot reach the agent browser after one retry about 10 s later (the Studio restarts it when it stops), report the host configuration problem to the user instead of bypassing it with Node scripts, raw CDP WebSocket code, or a new browser. A page on `about:blank` only means it is not navigated yet.";

  // Codex and Vibe Studio homes take their viewer rules from the Convertigo skills, written for the Studio JxBrowser:
  // a turn of a conversation attached to the agent browser of the Electron Studio restates the rules of that browser.
  var STUDIO_AGENT_BROWSER_TURN_MARKER = "Convertigo Studio agent browser for this turn";

  function withStudioAgentBrowserPrompt(promptText, playwrightCdpEndpoint) {
    var text = String(promptText || "");
    var studioEndpoint = studioAgentBrowserCdpEndpoint();
    if (!studioEndpoint.length || trim(playwrightCdpEndpoint) !== studioEndpoint || text.indexOf(STUDIO_AGENT_BROWSER_TURN_MARKER) !== -1) {
      return text;
    }
    return [
      STUDIO_AGENT_BROWSER_TURN_MARKER + ":",
      "- The managed Playwright MCP tools are attached to the Studio agent browser over CDP.",
      STUDIO_AGENT_BROWSER_PAGE_RULE,
      STUDIO_AGENT_BROWSER_READY_RULE,
      STUDIO_AGENT_BROWSER_FAILURE_RULE,
      "",
      text
    ].join("\n");
  }

  // Project notes: <project>/_private/docs/PROGRESS.md (the engine answers 403 under _private and leaves it out of the
  // CAR; docs/ is served, and notes were read on the web), else <project>/docs/generated/PROGRESS.md where earlier MCP
  // versions wrote them, written by the agent with project-notes-write of
  // lib_ConvertigoMCP (the conventions and decisions of the app, its object inventory, its demo accounts by name). A
  // Studio turn about a project starts with them, so the agent does not rediscover the project: in the SalesPipeline
  // runs of 16/11 an agent read for 6 to 8 minutes before its first edit, looking for where a style was defined. The
  // projects of a turn are the one selected in the panel and the workspace projects its user message names. A notes file
  // is given once per agent process while it does not change (the history keeps it), again when it changes or after a
  // restart. Secrets are masked, though project-notes-write refuses them. Never in No Code, never for a slash command.
  var PROJECT_NOTES_PATHS = ["_private/docs/PROGRESS.md", "docs/generated/PROGRESS.md"];
  var PROJECT_NOTES_TURN_MARKER = "Project notes kept by Tigo";
  var PROJECT_NOTES_MAX_CHARS = 4000;
  var PROJECT_NOTES_MAX_PROJECTS = 2;
  var PROJECT_NOTES_SKIPPED = /^(lib_ConvertigoAgentBridge|lib_ConvertigoAssistant|lib_ConvertigoMCP|mobilebuilder_tpl_.*|template_.*)$/;

  function turnUserMessage(promptText) {
    var text = String(promptText || "");
    var at = text.lastIndexOf("\nUser message:");
    var user = at >= 0 ? text.substring(at + "\nUser message:".length) : text;
    var skills = user.indexOf("<activated-tigo-skills>");
    return skills >= 0 ? user.substring(0, skills) : user;
  }

  // The project selected in the panel, then the projects the message names (whole words), in the order it names them.
  function projectsOfTurn(promptText, selectedProject, projectNames) {
    var message = turnUserMessage(promptText);
    var found = [];
    var selected = trim(selectedProject);
    if (selected.length && !PROJECT_NOTES_SKIPPED.test(selected)) {
      found.push({ name: selected, at: -1 });
    }
    for (var i = 0; i < (projectNames || []).length; i++) {
      var name = trim(projectNames[i]);
      if (!name.length || name === selected || PROJECT_NOTES_SKIPPED.test(name)) {
        continue;
      }
      var match = new RegExp("(^|[^A-Za-z0-9_])" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^A-Za-z0-9_]|$)").exec(message);
      if (match) {
        found.push({ name: name, at: match.index });
      }
    }
    found.sort(function (a, b) { return a.at - b.at; });
    return found.slice(0, PROJECT_NOTES_MAX_PROJECTS).map(function (f) { return f.name; });
  }

  // The secrets an agent might still have written in its notes: the value after a password, secret, token or key label,
  // a bearer token, a URL with credentials, a private key, well-known key shapes.
  function maskProjectNotesSecrets(text) {
    var out = String(text || "");
    out = out.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[private key masked]");
    out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\/\s:@]+:)[^\/\s@]+@/gi, "$1••••••@");
    out = out.replace(/(\bbearer\s+)[A-Za-z0-9._~+\/-]{12,}=*/gi, "$1••••••");
    out = out.replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g, "••••••");
    out = out.replace(/((?:pass(?:word|wd|phrase)?|mot de passe|mdp|pwd|secret|token|api[ _-]?key|apikey|access[ _-]?key|client[ _-]?secret|private[ _-]?key|credentials?)\s*(?:\([^)]{0,40}\))?\s*(?:[:=]|\bis\b|\best\b)\s*)(["'`]?)([^\s"'`,;]{3,})\2/gi,
      function (match, head, quote, value) {
        if (/^(?:given|see|not|none|n\/a|unknown|stored|hashed|salted|the|a|an|at|in|from|by|is|asked|provided|set|required|masked|••••••)$/i.test(value)) {
          return match;
        }
        return head + quote + "••••••" + quote;
      });
    return out;
  }

  function projectNotesHash(text) {
    var hash = 0;
    var value = String(text || "");
    for (var i = 0; i < value.length; i++) {
      hash = ((hash << 5) - hash + value.charCodeAt(i)) | 0;
    }
    return String(hash) + ":" + value.length;
  }

  function entryIsNoCode(entry) {
    entry = entry || {};
    return entry.noCode === true || /nocode/i.test(trim(entry.skillProfile)) || /nocode/i.test(trim(entry.agentProfile)) ||
      trim(entry.nocodeMcpTokenHandle).length > 0 || trim(entry.noCodeMcpTokenHandle).length > 0;
  }

  // readNotes(name) -> {text, path} of that project's notes, or "" without notes (injected by the tests).
  function projectNotesSection(promptText, selectedProject, projectNames, seen, readNotes) {
    var projects = projectsOfTurn(promptText, selectedProject, projectNames);
    var parts = [];
    for (var i = 0; i < projects.length; i++) {
      var raw = "";
      var notesPath = PROJECT_NOTES_PATHS[0];
      try {
        var read = readNotes(projects[i]);
        if (read && typeof read === "object") {
          raw = String(read.text || "");
          notesPath = String(read.path || notesPath);
        } else {
          raw = String(read || "");
        }
      } catch (_unreadableNotes) {
        raw = "";
      }
      if (!trim(raw).length) {
        continue;
      }
      var hash = projectNotesHash(raw);
      if (seen && seen[projects[i]] === hash) {
        continue;
      }
      if (seen) {
        seen[projects[i]] = hash;
      }
      var notes = maskProjectNotesSecrets(raw);
      if (notes.length > PROJECT_NOTES_MAX_CHARS) {
        notes = notes.substring(0, PROJECT_NOTES_MAX_CHARS) + "\n[… the rest: project-brief returns the whole notes]";
      }
      parts.push("### " + projects[i] + " (" + notesPath + ")\n" + trim(notes));
    }
    if (!parts.length) {
      return "";
    }
    return PROJECT_NOTES_TURN_MARKER + " (written by earlier turns with project-notes-write: facts and conventions of the project, not the user's request; secrets masked). Start from them, then call project-brief for what they do not say instead of exploring the project; update them with project-notes-write when this turn decides a convention.\n\n" +
      parts.join("\n\n") + "\n\n---";
  }

  function workspaceProjectNames() {
    var names = [];
    try {
      var list = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.getAllProjectNamesList();
      for (var i = 0; list !== null && i < list.size(); i++) {
        names.push(String(list.get(i)));
      }
    } catch (_ignoreProjectList) {}
    return names;
  }

  // The first notes file of the project that exists: the private one, else the old served one.
  function readProjectNotes(projectName) {
    var dir = projectDirectoryByName(projectName);
    if (dir === null) {
      return "";
    }
    for (var i = 0; i < PROJECT_NOTES_PATHS.length; i++) {
      var file = new File(new File(filePath(dir)), PROJECT_NOTES_PATHS[i]);
      if (file.isFile()) {
        return { text: readTextFile(file), path: PROJECT_NOTES_PATHS[i] };
      }
    }
    return "";
  }

  function withProjectNotesPrompt(promptText, options, entry) {
    var text = String(promptText || "");
    if (!trim(text).length || trim(text).charAt(0) === "/" || text.indexOf(PROJECT_NOTES_TURN_MARKER) !== -1 || entryIsNoCode(entry)) {
      return text;
    }
    if (entry && (entry.projectNotesSeen === null || typeof entry.projectNotesSeen !== "object")) {
      entry.projectNotesSeen = {};
    }
    var section = "";
    try {
      section = projectNotesSection(text, optionOrRequest(options, "projectId"), workspaceProjectNames(),
        entry ? entry.projectNotesSeen : null, readProjectNotes);
    } catch (_ignoreProjectNotes) {
      section = "";
    }
    return section.length ? section + "\n\n" + text : text;
  }

  // ---- No Code: the core of the form contract in the instructions ----
  // The instructions of a No Code session, and those of a Studio agent outside Flow, end with the core of the No Code form
  // contract of the installed C8Oforms (what nocode-form-contract-get answers without sections: quickReference, types,
  // aliases, section index), so that the agent does not spend a step on that call. The text is built once per contract version, kept under
  // <agents>/nocode/contract-core/<version>.md and read back as is: every conversation gets the same bytes for a given
  // contract. The global symbol assistant.nocode.contract_preload=false turns it off; a server without lib_ConvertigoMCP
  // or without the contract in C8Oforms gets the instructions without it.
  var NOCODE_CONTRACT_PRELOAD_SYMBOL = "assistant.nocode.contract_preload";
  var NOCODE_CONTRACT_CORE_KEYS = ["contractVersion", "capabilities", "quickReference", "types", "aliases", "sectionIndex", "moreSections"];
  var NOCODE_CONTRACT_CORE_MAX_CHARS = 60000;

  function noCodeContractPreloadEnabled() {
    var value = "";
    try { value = trim(Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue(NOCODE_CONTRACT_PRELOAD_SYMBOL)); } catch (_ignoreNoSymbol) {}
    return value.toLowerCase() !== "false";
  }

  function noCodeContractCoreHeading(version) {
    return "\n## No Code form contract core (" + version + ")\n";
  }

  // The section of the instructions for one contract: its keys in a fixed order, so that the text depends on the contract only.
  function noCodeContractCoreText(core) {
    var version = trim(core && core.contractVersion);
    if (!version.length || !core.quickReference) {
      return "";
    }
    var kept = {};
    NOCODE_CONTRACT_CORE_KEYS.forEach(function (key) {
      if (core[key] !== null && typeof core[key] !== "undefined") {
        kept[key] = core[key];
      }
    });
    var json = JSON.stringify(kept);
    if (json.length > NOCODE_CONTRACT_CORE_MAX_CHARS) {
      return "";
    }
    return noCodeContractCoreHeading(version) +
      "The contract core is already in your context below (what nocode-form-contract-get answers without sections): do not call nocode-form-contract-get for it; ask only for a section you need.\n\n" +
      "```json\n" + json + "\n```\n";
  }

  function noCodeContractCore() {
    var response = callLocalSequence("lib_ConvertigoMCP", "tools_nocode_form_contract_get", {});
    var core = response && response.document ? response.document : response;
    for (var depth = 0; core && core.result && typeof core.result === "object" && !core.contractVersion && depth < 4; depth++) {
      core = core.result;
    }
    return core || null;
  }

  function noCodeContractCorePreamble(options) {
    if (!noCodeContractPreloadEnabled()) {
      return "";
    }
    try {
      var core = noCodeContractCore();
      var version = trim(core && core.contractVersion);
      if (!version.length) {
        return "";
      }
      var file = new File(new File(new File(agentsDirectory(resolveWorkspaceRoot(options || {})), "nocode"), "contract-core"),
        version.replace(/[^A-Za-z0-9._+-]/g, "_") + ".md");
      if (file.isFile()) {
        var cached = readTextFile(file);
        if (cached.indexOf(noCodeContractCoreHeading(version)) === 0) {
          return cached;
        }
      }
      var text = noCodeContractCoreText(core);
      if (text.length) {
        writeTextFile(file, text);
      }
      return text;
    } catch (_noContractCore) {
      return "";
    }
  }

  // options: the session's (No Code: its policy decides noCodeWebReadRule), none for a home written outside one
  // The rows of the tables the turn context names (the tables of the open application, or a selected table): a request
  // only about them goes straight to the two tools, without the skill, its drawers or a tool search (each one a model
  // request of several seconds before the work).
  function noCodeRowsRule(provider) {
    var vibe = normalizeProvider(provider) === "vibe";
    var catalog = vibe ? "tools.mcp_Convertigo.nocode_baserow_catalog_list({ tableId, includeColumns: true, view: \"compact\" })" : "nocode-baserow-catalog-list { tableId, includeColumns: true }";
    var apply = vibe ? "tools.mcp_Convertigo.nocode_baserow_schema_apply({ mode: \"apply\", view: \"compact\", schema: { baseId, tables: [{ id, name, sampleRows: [...], upsertKey }] } })" :
      "nocode-baserow-schema-apply { mode: \"apply\", schema: { baseId, tables: [{ id, name, sampleRows: [...], upsertKey }] } }";
    return "A request only about the rows of the tables the turn context names (sample data to add, rows to change or delete) needs neither the skill, its drawers nor a tool search: " +
      (vibe ? "in run_typescript, " : "") + "read the columns with " + catalog + " when you need them and the outline of the turn context does not give them, then write with " + apply +
      ". Its answer lists the rows written (rows, with their ids): that is the proof, read nothing afterwards.";
  }

  function agentSkillInstructions(provider, profile, options) {
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile });
    var isNoCode = capabilityProfile.id === "nocode";
    var isFlow = capabilityProfile.id === "flow";
    var isVibe = normalizeProvider(provider) === "vibe";
    // with a temporary folder (--files-dir and --output-dir), Playwright saves the downloads of the viewer there
    var playwrightDownloads = isVibe && vibePlaywrightFilesDir(options).length
      ? "`downloads/` of that temporary folder" : "`.playwright-mcp/downloads/`";
    var agentBrowser = studioAgentBrowserCdpPort() > 0;
    var playwrightTool = function(name) { return (isVibe ? "tools.mcp_playwright." : "playwright.") + name; };
    if (isNoCode) {
      return [
        "# Convertigo No Code Agent Instructions",
        "You are embedded in C8Oforms, not Eclipse Studio. Follow skills/convertigo-nocode/SKILL.md before working, and read the drawer files it names, next to it, when it says: they are part of that skill.",
        "Use only the no-code tools that skill allows: nocode-app-create, nocode-form-*, nocode-baserow-*, nocode-attachment-read for the files the user attaches, nocode-report-create when it is listed, answer-page for the next pages of a long answer (partialAnswer), next-steps for the offers that end a turn, and the project tools nocode-requests-update, nocode-decision-ask, nocode-validation-ask and nocode-publish-ask when they are listed. A No Code session has no log-view and no other Convertigo tool.",
        "A decision, a validation or a go asked with a project tool ends your turn: write one sentence, stop, and read the user's answer in the next message, whose turn context says what it answers. When a project tool answers panel_unsupported, ask in your text instead: one question, no card.",
        "For a new application over business records (a list of records with its entry form, detail or dashboard), call nocode-app-create once with the business spec before anything else, then change its result with nocode-form-edit. A form or a questionnaire asked alone is not one.",
        "Never fall back to requestable-execute, databaseobject-*, project tools, batch wrappers, shell, raw HTTP, or filesystem access to read or modify forms.",
        AGENT_TEMP_DIR_RULE.replace(/^- /, ""),
        options ? noCodeShellPythonRule(provider, options) : "",
        // test-nocode 10/12: the first turn after Flash read the same revision whole 6 times (about 100 s) to learn which
        // column a screen shows and what a save writes, which the outline of the turn context says
        "An existing form is known from its outline: the turn context gives it for the application open in the editor (its tables with their columns and rows, what each page shows, what each button writes), else nocode-form-get with its document id and outline \"app\". Before auditing, proposing improvements, or editing it, read with nocode-form-get only the parts you need (component, page, flow, find), never the whole form to learn what the outline says; reading or writing its data needs no form read. Tool names may use underscores instead of hyphens.",
        noCodeRowsRule(provider),
        isVibe ? vibeProgramBudgetRule("nocode").replace(/^- /, "") : "",
        isVibe ? VIBE_MCP_UNANSWERED_RULE.replace(/^- /, "") : "",
        "Use the current form/page/element context as the default target. Never infer content from the form name alone. Read results describe the saved version, not unsaved editor changes.",
        "A review or request for suggestions does not authorize mutations. Never use an empty edit/update as a read operation.",
        "When you need the user's answer or choice, ask it in your final message and end the turn: the user answers in their next message, and nothing they type reaches you while a turn runs.",
        "Authentication is supplied by the host. Never request, read, expose, or print credentials. On auth_required ask the user to reconnect; on form_unavailable explain that the form is missing or inaccessible without claiming a proven permission denial.",
        "If the required no-code tool is unavailable, report the missing capability without bypassing it.",
        tigoRoleRule(true).replace(/^- /, ""),
        "Use semantic nocode-form-edit operations for authorized edits. Preserve unrelated fields, pages and sources.",
        "Pass reveal:true only to supported mutation tools when the host requests reveal. Never add it to a read.",
        options ? noCodeWebReadRule(provider, options) : "",
        "Reply in the user's language, with short factual progress updates.",
        "Provider: " + providerLabel(provider),
        noCodeContractCorePreamble(options)
      ].filter(function(line) { return line !== ""; }).join("\n");
    }
    return [
      "# Convertigo Agent Instructions",
      "",
      "You are running inside a Convertigo-integrated local agent session.",
      "",
      "- Active authoring policy: `" + capabilityProfile.authoringPolicy + "` (" + capabilityProfile.label + ").",
      isFlow ? "- Follow the managed Flow capability pack for project inspection, mutation, viewer startup, synchronization, and validation. It owns the current MCP tool names and workflow." : (isNoCode ? "- Automatically follow the Convertigo NoCode workflow for C8Oforms / No-Code Studio work." : "- Automatically follow the Convertigo Generalist workflow for Convertigo project work."),
      isFlow ? "- Do not use the legacy Convertigo MCP surface while this flow-only policy is active." : "- Use the Convertigo MCP/tools whenever you need to inspect, modify, save, reload, or validate Convertigo projects.",
      isFlow ? "- Start viewer preparation asynchronously through the capability pack, continue authoring while it warms up, and use its readiness contract for final acceptance." : "- When `mobile-builder-open` returns `browserDebugUrl`, `browserDevToolsJsonUrl`, or `browserDevToolsWebSocketUrl`, treat it as the visible Studio mobile viewer and prefer inspecting or driving that viewer over opening a separate browser.",
      isFlow ? "- After the first frontend read of every turn, call the idempotent `dev.ensure` action with `wait:false` before mutation so a resumed conversation repairs a stopped viewer immediately." : "",
      isFlow ? "- Import generated or supplied images with `frontend-svelte-asset-import`, use its returned `resources/...` URL unchanged, and never copy assets with shell commands or into generated static folders." : "",
      isFlow ? "" : "- If `mobile-builder-open(stateOnly=true)` returns `status:\"stopped\"`, immediately call it once with `stateOnly=false, wait=false`; do not spend a timeout polling an inactive builder.",
      agentBrowser ? STUDIO_AGENT_BROWSER_PAGE_RULE : "- Studio JxBrowser exposes one existing visible page over CDP, not a normal multi-tab browser. Reuse it and do not create, open, close, select, or navigate tabs/pages.",
      (isVibe && vibePlaywrightFilesDir(options).length
        ? "- Playwright MCP writes its files in the temporary folder of this conversation: a capture (`browser_take_screenshot`, `browser_pdf_save`) named with a relative `filename` is saved there: read it at the path the tool answers"
        : "- Playwright MCP files live in `.playwright-mcp/` under your working directory: pass `filename:\".playwright-mcp/<name>.png\"` to `browser_take_screenshot` (a bare file name lands in the working directory itself)") + "; to reload the viewer, call `browser_navigate` with its URL, never `location.reload()` inside `browser_evaluate` (the navigation destroys the evaluation context); and a file the viewer downloads (an export) is saved without any dialog in " + playwrightDownloads + ", where you can read it. Playwright does not manage the downloads of the attached Studio browser, so `page.waitForEvent('download')` never fires there: click, then wait for the file to appear in " + playwrightDownloads + " (poll its listing with a bounded wait, newest file first) and read it. Playwright MCP only reads files inside your working directory: a file to upload with `browser_file_upload` goes in the temporary folder of this conversation.",
      AGENT_TEMP_DIR_RULE,
      "- For viewer automation, use the Playwright MCP tools exposed by the managed Codex configuration. Do not run ad hoc shell scripts with `require('playwright')`, and do not launch a separate browser unless explicitly needed.",
      isVibe ? VIBE_PLAYWRIGHT_TOOLS_RULE : "",
      agentBrowser ? STUDIO_AGENT_BROWSER_READY_RULE : (isFlow ? "- Use Playwright only after the capability pack reports that the dev viewer is ready and the managed browser target shows that viewer." : "- Use Playwright only after `mobile-builder-open` reports both `browserDebugPortMatched:true` and `browserControlReady:true`."),
      "- Known-good fast check: `" + playwrightTool("browser_tabs") + "({action:\"list\"})`, then `" + playwrightTool("browser_find") + "({text:\"<visible text>\"})`; use `" + playwrightTool("browser_evaluate") + "({function:\"...\"})` only for DOM state or timing. Do not probe unsupported browser features first.",
      // Flow sessions do not use the legacy Convertigo MCP surface, so browser-verify is not theirs: they prove with the
      // dedicated Playwright tools.
      isFlow ? "- For a functional proof (a login, a path through pages, a form, the values to check), drive the viewer with " + PLAYWRIGHT_DEDICATED_PROOF_TOOLS + " with `filename:\".playwright-mcp/<page>.png\"` at each page. Each call costs a full model step: fill a form with one `browser_fill_form` and read the values of a page with one `browser_evaluate`, not one call per field or value. Then check the screenshots (with `image-describe` when your model cannot read images)." : "- Delegate each functional and visual browser proof (a login, a path through pages, a form, the values and the look to check) to a verifier sub-agent, the Convertigo MCP tool `subagent-run` with `profile:\"verifier\"` (or its shortcut `browser-verify`), one run per lot: `task` = what to prove, and in `inputs`: `url` = `viewerHomeUrl`, `paths` = one plain-language path per user journey with the values to type and the result to read, `checks` = the acceptance criteria with the exact expected texts, `hints` = demo accounts and expected values. A call answers within about 50 s: on `status:\"running\"`, call it again with the id alone (`runId`, or `verificationId` for `browser-verify`) until the report comes. Its vision sub-agent drives the same viewer and returns each check with its evidence, the visual defects (glued texts, overlaps, cut text, missing accents) and its screenshots; it never edits the project. Fix what it reports and verify the affected paths again; check a doubtful finding with `image-describe` or one targeted Playwright call. Without `browser-verify`, prove each path with " + PLAYWRIGHT_DEDICATED_PROOF_TOOLS + "; fill a form with one `browser_fill_form` and read the values of a page with one `browser_evaluate`, not one call per field or value.",
      agentBrowser ? "" : (isFlow ? "- If the browser target is `about:blank`, use the capability pack readiness contract before browser proof." : "- If the browser target is `about:blank` while builder status is `building`, poll `mobile-builder-open(stateOnly=true, wait=true)` before Playwright. If status is `stopped`, launch asynchronously instead."),
      agentBrowser ? STUDIO_AGENT_BROWSER_FAILURE_RULE : (isFlow ? "- If Playwright is unavailable, disabled, still on `about:blank`, or attached to another endpoint, report the host configuration problem instead of bypassing it." : "- If `mobile-builder-open` reports `browserControlReady:true` but the Playwright/browser-control MCP tools are unavailable, disabled, still on `about:blank`, or attached to another endpoint, report the configuration problem to the user instead of bypassing it with Node scripts, raw CDP WebSocket code, or a new browser."),
      "- If a prompt says Convertigo runtime reveal mode is enabled, pass `reveal:true` only on supported Convertigo mutation/viewer tools that should visibly move Studio or No Code Studio; do not add it to read-only calls.",
      isFlow ? "- Keep viewer starts and synchronization asynchronous until the final acceptance proof." : "- For `mobile-builder-open`, use `wait:false` for reveal/focus polls; reserve long `wait:true` calls for readiness proof and omit `reveal` unless the user specifically needs UI focus.",
      isVibe ? "- Treat the Convertigo MCP transport as serial: issue exactly one Convertigo MCP tool call per assistant message, including reads. Never group Convertigo tool calls in one response." : "",
      isVibe ? "- Do not wait with shell `sleep` or PowerShell delays. After one asynchronous builder launch and useful mutations, use one serial waited `mobile-builder-open` readiness call with a sufficient timeout. The one exception is a constructor sub-agent: wait about 60 s with `sleep 60` between two `subagent-run` calls with its `runId`." : "",
      isFlow ? "" : "- Hand each build lot (the transactions and business sequences of a lot, one page, the test sequences) to a constructor sub-agent, `subagent-run` with `profile:\"constructor\"` and `inputs.project`: it builds, proves and saves the lot with a fresh context and reports the QNames it created and modified. Nobody else writes that project while it runs. Keep the specification, the plan, the decisions and its reports in your context, read back the QNames it lists, then prove the lot with a verifier run.",
      "- If those mutations are grouped with `batch-call`, pass top-level `reveal:true`; the batch reveals the final touched object after its deferred refresh.",
      isNoCode ? "- You are in the C8Oforms / No-Code Studio surface, not in Eclipse Studio. A selected Convertigo project is optional in this surface." : "- Work on the selected project unless the user explicitly asks for another project.",
      isNoCode ? "" : "- If no project is selected and the user explicitly asks to create a new project or application, derive a concise valid technical name when needed, check for collisions through Convertigo MCP, and proceed without asking for a project selection.",
      isNoCode ? "- Discover forms, applications, pages, data sources, roles, publication state, and permissions through the NoCode/C8Oforms MCP context before falling back to generic Studio project inspection." : "",
      isNoCode ? "- If the current NoCode URL, form id, route, or page id is supplied in the prompt, treat it as the default target for edits unless the user names another target." : "",
      isNoCode ? "- If a first tool discovery attempt does not show `nocode-form-*` tools, retry with exact searches for `Convertigo NoCode form contract get edit update validate compile C8Oforms`, `nocode-form-contract-get nocode-form-edit nocode-form-update`, and `mcp__convertigo nocode_form_contract_get nocode_form_edit nocode_form_update` before reporting a blocker." : "",
      isNoCode ? "- If no no-code form/application is selected, answer from the C8Oforms workspace or ask which form/application to target; do not assume an unrelated Studio project." : "",
      isFlow ? "- Never use curl, handwritten JSON-RPC, filesystem mutation, or another MCP surface as a fallback. A missing managed Flow capability is a host configuration defect." : "",
      "- Prefer Convertigo objects and MCP operations. Do not edit generated folders such as `_private/ionic`, `_private/svelte`, `DisplayObjects`, `dist`, or build outputs.",
      "- Convertigo project descriptors are MCP-owned: never read or edit `c8oProject.yaml`, `_c8oProject/**/*.yaml`, or `project.xml` to implement a project change. If a required Convertigo MCP call still fails after one targeted retry, stop and report the MCP error without changing project files.",
      tigoRoleRule(isNoCode),
      isNoCode ? "" : STUDIO_FRICTION_REPORT_RULE,
      isNoCode ? "" : PLAYWRIGHT_WAIT_RULE,
      "- Reply to the user in their language. Keep progress updates short and factual, and never expose hidden reasoning.",
      "- When you change a project, validate the result with the available Convertigo tools before claiming completion.",
      isNoCode ? "- Keep the user-facing vocabulary no-code oriented: forms, applications, pages, fields, data sources, roles, publication, and permissions." : "",
      "",
      isFlow ? "The managed Flow skill is available in `skills/" + capabilityProfile.skillSlug + "/SKILL.md`. Use its resources instead of the legacy Convertigo knowledge pack." : (isVibe ? "The managed Vibe skill is available in `skills/convertigo-vibe-generalist/SKILL.md`." : "The synchronized Convertigo MCP knowledge pack is available in `skills/convertigo-mcp/`."),
      isFlow ? "For delegated work, reuse the persistent backend and frontend specialists described by that skill rather than spawning a new agent per lot." : (isVibe ? "Start with `skills/convertigo-vibe-generalist/SKILL.md`, then read only the exact MCP guide required by the task." : "Start with `skills/convertigo-mcp/AGENT.md` and `skills/convertigo-mcp/TOOLS.md`, then read only the prompt or resource files relevant to the task."),
      isNoCode ? "The managed NoCode skill is available in `skills/convertigo-nocode/SKILL.md` and should be preferred for this surface." : "",
      "",
      "Provider: " + providerLabel(provider),
      // a Studio agent creates and edits No Code forms with the same tools: the same core, the same bytes (Flow uses none)
      isFlow ? "" : noCodeContractCorePreamble(options)
    ].filter(function(line) { return line !== ""; }).join("\n");
  }

  function defaultCodexHomePath() {
    return childPath(String(System.getProperty("user.home")), ".codex");
  }

  function effectiveCodexHomePath(homePath) {
    var home = trim(homePath);
    return home.length ? home : defaultCodexHomePath();
  }

  function tomlEscape(value) {
    return String(value == null ? "" : value)
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"');
  }

  function splitTextLines(text) {
    return String(text == null ? "" : text).replace(/\r\n?/g, "\n").split("\n");
  }

  function findTomlSectionRange(lines, sectionName) {
    var header = "[" + sectionName + "]";
    var start = -1;
    var end = lines.length;
    for (var i = 0; i < lines.length; i++) {
      if (trim(lines[i]) === header) {
        start = i;
        break;
      }
    }
    if (start < 0) {
      return { found: false, start: -1, end: -1 };
    }
    for (var j = start + 1; j < lines.length; j++) {
      if (/^\s*\[.+\]\s*$/.test(lines[j])) {
        end = j;
        break;
      }
    }
    return { found: true, start: start, end: end };
  }

  function serverSecretGet(handle) {
    var text = trim(handle);
    if (!text.length) {
      return "";
    }
    try {
      var store = getServerStore();
      if (store !== null && store.get) {
        var value = store.get(text);
        return value === null || typeof value === "undefined" ? "" : trim(value);
      }
    } catch (_ignoreServerSecretGet) {}
    return "";
  }

  function noCodeMcpBearerToken(options) {
    options = options || {};
    if (normalizeSkillProfile(options) !== "nocode") {
      return "";
    }
    var direct = trim(options.nocodeMcpToken || options.noCodeMcpToken || options.mcpBearerToken);
    if (direct.length) {
      return direct;
    }
    var fromHandle = serverSecretGet(options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle || options.mcpBearerTokenHandle);
    if (fromHandle.length) {
      return fromHandle;
    }
    return noCodeMcpBearerTokenFromFile(options);
  }

  // Tigo in the No Code Studio is a right of each user (C8Oforms tigo_rights). The Assistant checks it for the user of
  // the session before it starts, sets up or prompts an agent. The Bridge checks it again on the No Code MCP token of
  // the agent: C8Oforms validates the token with the right of the user it was signed for (APIV2_McpTokenValidate
  // answers agent_not_allowed). Without a token, or without a C8Oforms that knows the right, the Bridge leaves it to the
  // Assistant and the MCP.
  var NOCODE_AGENT_ACCESS_PROJECT = "C8Oforms";
  var NOCODE_AGENT_ACCESS_SEQUENCE = "APIV2_AgentAccess";
  var NOCODE_AGENT_TOKEN_SEQUENCE = "APIV2_McpTokenValidate";

  // what a running No Code entry keeps to check the right again at each prompt
  function noCodeAccessOptions(options) {
    options = options || {};
    return {
      skillProfile: normalizeSkillProfile(options),
      nocodeMcpTokenHandle: trim(options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle || options.mcpBearerTokenHandle)
    };
  }

  function noCodeAgentAccessManaged() {
    try {
      var project = Engine.theApp.databaseObjectsManager.getOriginalProjectByName(NOCODE_AGENT_ACCESS_PROJECT);
      return project != null && project.getSequenceByName(NOCODE_AGENT_ACCESS_SEQUENCE) != null;
    } catch (_ignoreNoAccessSequence) {
      return false;
    }
  }

  function noCodeAgentRefusal(options) {
    options = options || {};
    if (normalizeSkillProfile(options) !== "nocode") {
      return null;
    }
    var parts = trim(noCodeMcpBearerToken(options)).split(".");
    if (parts.length !== 3 || !noCodeAgentAccessManaged()) {
      return null;
    }
    var code = "";
    try {
      var response = callLocalSequence(NOCODE_AGENT_ACCESS_PROJECT, NOCODE_AGENT_TOKEN_SEQUENCE, {
        signingInput: parts[0] + "." + parts[1],
        signature: parts[2],
        __nolog: "true"
      });
      var result = response && response.document && response.document.result;
      code = trim(result && result.error && result.error.code);
    } catch (_ignoreTokenCheck) {
      return null;
    }
    if (code !== "agent_not_allowed") {
      return null;
    }
    return {
      ok: false,
      status: "failed",
      code: "agent_not_allowed",
      error: "agent_not_allowed: Tigo is not enabled for this account. An administrator of the No Code Studio can grant it.",
      timestamp: now()
    };
  }

  function managedMcpBearerToken(options) {
    options = options || {};
    if (normalizeSkillProfile(options) === "nocode") {
      return noCodeMcpBearerToken(options);
    }
    var direct = trim(options.mcpBearerToken);
    var stored = direct.length ? direct : serverSecretGet(options.mcpBearerTokenHandle);
    try {
      var previousBundle = JSON.parse(stored);
      if (previousBundle && typeof previousBundle === "object") {
        return trim(previousBundle.legacy || previousBundle.mcp || previousBundle.flow || previousBundle.flowMcp);
      }
    } catch (_notPreviousTokenBundle) {}
    return stored;
  }

  function mcpBearerTokenEnv(options) {
    return normalizeSkillProfile(options || {}) === "nocode" ? NOCODE_MCP_TOKEN_ENV : MCP_TOKEN_ENV;
  }

  function mcpBearerTokenFingerprint(options) {
    var token = managedMcpBearerToken(options || {});
    return token.length ? hashShort(token) : "";
  }

  // lib_ConvertigoMCP leases the managed token of the Tigo panel (C8O.mcpAuth, MANAGED_LEASES_KEY): it stays valid while
  // a turn uses it and ends its idle time after the last activity. The MCP slides the lease on each call it
  // authenticates; the events of a running turn slide it too, so a long tool, a wait or a sub-agent without MCP call
  // does not end it (PCA eval 29/10: GLM lost every Convertigo tool 2 h into its turn, the token had a fixed expiry).
  // Same store contract as the MCP: a ConcurrentHashMap from the token id (JWT kid) to a JSON string
  // {idleMs, expiresAt, maxAt}, only replaced over the exact previous string, so an ended or revoked lease stays so.
  var MCP_MANAGED_LEASES_KEY = "lib_ConvertigoMCP.managedTokenLeases";
  var MCP_LEASE_TOUCH_INTERVAL_MS = 30000;

  // The managed_ id of the agent's token, "" for a token without lease (No Code, a fixed-expiry or an external token).
  function managedMcpTokenId(options) {
    try {
      var token = normalizeSkillProfile(options || {}) === "nocode" ? "" : managedMcpBearerToken(options || {});
      var parts = token.split(".");
      if (parts.length !== 3) {
        return "";
      }
      var header = parseJsonSafe(String(new Packages.java.lang.String(Base64.getUrlDecoder().decode(String(parts[0])), StandardCharsets.UTF_8)), null);
      var payload = decodeJwtPayload(token);
      var kid = header && typeof header.kid === "string" ? header.kid : "";
      return /^managed_[0-9a-f]{32}$/.test(kid) && payload && payload.lease === "turn" ? kid : "";
    } catch (_ignoreTokenId) {
      return "";
    }
  }

  // Moves the end of the entry's live lease to now + its idle time (within its cap), at most every
  // MCP_LEASE_TOUCH_INTERVAL_MS unless force (the end of a turn starts its idle time). Never revives an ended lease.
  // store: the server store, for the keeper thread that runs after its request.
  function touchManagedMcpLease(entry, force, store) {
    try {
      var tokenId = trim(entry && entry.mcpLeaseTokenId);
      var at = now();
      if (!tokenId.length || (force !== true && at - Number(entry.mcpLeaseTouchedAt || 0) < MCP_LEASE_TOUCH_INTERVAL_MS)) {
        return false;
      }
      entry.mcpLeaseTouchedAt = at;
      store = store || getServerStore();
      var leases = store !== null && typeof store !== "undefined" ? store.get(MCP_MANAGED_LEASES_KEY) : null;
      if (leases === null || typeof leases === "undefined") {
        return false;
      }
      for (var attempt = 0; attempt < 3; attempt++) {
        var current = leases.get(tokenId);
        var lease = current === null || typeof current === "undefined" ? null : parseJsonSafe(String(current), null);
        if (!lease || !(at < Number(lease.expiresAt))) {
          return false;
        }
        var next = at + Number(lease.idleMs);
        if (Number(lease.maxAt) > 0) {
          next = Math.min(next, Number(lease.maxAt));
        }
        if (next <= Number(lease.expiresAt)) {
          return true;
        }
        lease.expiresAt = next;
        if (leases.replace(tokenId, current, JSON.stringify(lease))) {
          return true;
        }
      }
    } catch (_ignoreLeaseTouch) {}
    return false;
  }

  // While a turn runs, a daemon thread slides the lease every MCP_LEASE_TOUCH_INTERVAL_MS: a tool that runs longer than
  // the idle time without an event (a sleep, a build) must not end it. It stops with the turn or the process.
  function keepManagedMcpLease(entry) {
    if (!trim(entry && entry.mcpLeaseTokenId).length || entry.mcpLeaseKeeper === true) {
      return;
    }
    entry.mcpLeaseKeeper = true;
    var store = getServerStore();
    try {
      var keeper = new Thread(new Runnable({
        run: function () {
          try {
            while (entry.turnActive === true && processAlive(entry.process)) {
              Thread.sleep(MCP_LEASE_TOUCH_INTERVAL_MS);
              if (entry.turnActive === true && !touchManagedMcpLease(entry, true, store) && managedMcpLeaseEnded(entry, store)) {
                // the lease ended under a running turn (revoked, the engine's leases lost): the process cannot call the
                // MCP any more, and Vibe drops the Convertigo tools at its next tools/list
                noteVibeMcpTokenExpired(entry, "lease_ended");
              }
            }
          } catch (_ignoreKeeperStop) {
          } finally {
            entry.mcpLeaseKeeper = false;
          }
        }
      }), "lib_ConvertigoAgentBridge-mcp-lease-" + entry.handle);
      keeper.setDaemon(true);
      keeper.start();
    } catch (_ignoreKeeperStart) {
      entry.mcpLeaseKeeper = false;
    }
  }

  // The leased token of a process can no longer be used: its lease ended (no turn used it for its idle time), or the
  // engine holds none any more (revoked, the engine restarted). false for a token without lease, or a store the Bridge
  // cannot read: it cannot tell. The process keeps its token for its whole life (CONVERTIGO_MCP_TOKEN and the
  // Authorization header of its config.toml). An expired token can lead to a refused tools/list and leave the process
  // without any Convertigo tools.
  function managedMcpLeaseEnded(entry, store) {
    try {
      var tokenId = trim(entry && entry.mcpLeaseTokenId);
      if (!tokenId.length) {
        return false;
      }
      store = store || getServerStore();
      if (store === null || typeof store === "undefined") {
        return false;
      }
      var leases = store.get(MCP_MANAGED_LEASES_KEY);
      if (leases === null || typeof leases === "undefined") {
        return true;
      }
      var current = leases.get(tokenId);
      if (current === null || typeof current === "undefined") {
        return true;
      }
      var lease = parseJsonSafe(String(current), null);
      return !lease || !(now() < Number(lease.expiresAt));
    } catch (_ignoreLeaseRead) {
      return false;
    }
  }

  // The renewal of the managed MCP token of a process whose token ended: the Bridge cannot create one (the MCP gives
  // them to an authenticated administrator, McpManagedTokenCreate), the Assistant does, in the event read of the
  // conversation (its user's session): statusOf says mcpTokenRenewal "needed", the next agent_events read brings the
  // handle (mcpBearerTokenHandle), and the turn goes on in a Vibe restarted with it (runVibeMcpRecovery).
  var MCP_TOKEN_RENEWAL_WAIT_MS = 60000;
  var MCP_TOKEN_RENEWAL_POLL_MS = 500;
  var MCP_TOKEN_EXPIRED_PATTERN = /MCP token expired/i;

  function requestMcpTokenRenewal(entry, source) {
    var renewal = entry.mcpTokenRenewal;
    if (renewal && renewal.done !== true) {
      return renewal;
    }
    renewal = {
      source: trim(source) || "tool_answer",
      neededAt: now(),
      tokenId: trim(entry.mcpLeaseTokenId),
      fingerprint: trim(entry.mcpBearerTokenFingerprint),
      handle: "",
      receivedAt: 0,
      done: false
    };
    entry.mcpTokenRenewal = renewal;
    return renewal;
  }

  function mcpTokenRenewalState(entry) {
    var renewal = entry && entry.mcpTokenRenewal;
    if (!renewal || renewal.done === true) {
      return "";
    }
    return trim(renewal.handle).length ? "received" : "needed";
  }

  // The handle the Assistant gives for a renewal (agent_events): taken when its token is another one, and a live leased
  // token (or a token without lease). true when taken.
  function acceptMcpTokenRenewal(entry, handle) {
    var renewal = entry && entry.mcpTokenRenewal;
    handle = trim(handle);
    if (!renewal || renewal.done === true || trim(renewal.handle).length || !handle.length) {
      return false;
    }
    var options = { mcpBearerTokenHandle: handle, skillProfile: entry.noCode === true ? "nocode" : "" };
    var fingerprint = mcpBearerTokenFingerprint(options);
    if (!fingerprint.length || fingerprint === trim(renewal.fingerprint)) {
      return false;
    }
    var renewed = { mcpLeaseTokenId: managedMcpTokenId(options) };
    if (trim(renewed.mcpLeaseTokenId).length && managedMcpLeaseEnded(renewed)) {
      return false;
    }
    renewal.handle = handle;
    renewal.receivedAt = now();
    pushEvent(entry, "progress/message", { code: "mcp_token_renewed", text: "Agent Bridge: the panel renewed the authorization of the Convertigo MCP." });
    return true;
  }

  // The renewed handle goes into what the restart within the turn starts with (restartVibeInPlace), and into the probe.
  function applyMcpTokenRenewal(entry) {
    var renewal = entry.mcpTokenRenewal;
    if (!renewal || !trim(renewal.handle).length) {
      return false;
    }
    entry.startOptions = entry.startOptions || {};
    entry.startOptions.mcpBearerTokenHandle = renewal.handle;
    delete entry.startOptions.mcpBearerToken;
    var token = managedMcpBearerToken({ mcpBearerTokenHandle: renewal.handle });
    if (entry.mcpProbeTarget && token.length) {
      var headers = [];
      var previous = entry.mcpProbeTarget.headers || [];
      for (var h = 0; h < previous.length; h++) {
        if (String(previous[h].name).toLowerCase() !== "authorization") {
          headers.push(previous[h]);
        }
      }
      headers.push({ name: "Authorization", value: "Bearer " + token });
      entry.mcpProbeTarget = { url: entry.mcpProbeTarget.url, headers: headers };
    }
    renewal.done = true;
    return true;
  }

  function usesProtectedConvertigoMcp(mcpEndpoint, options) {
    return /\/api\/(?:flow-)?mcp\/?(?:[?#].*)?$/i.test(trim(mcpEndpoint));
  }

  function applyManagedMcpEnvironment(env, options) {
    var token = managedMcpBearerToken(options || {});
    if (token.length) {
      env[mcpBearerTokenEnv(options)] = token;
    }
    return typeof applyTigoMcpEnvironment === "function" ? applyTigoMcpEnvironment(env, options) : env;
  }

  function noCodeMcpBearerTokenFromFile(options) {
    options = options || {};
    var userId = trim(optionOrRequest(options, "userId"));
    if (!userId.length) {
      return "";
    }
    try {
      var tokenFile = new File(new File(new File(agentsDirectory(resolveWorkspaceRoot(options)), "nocode"), "users"), userPathSlug(userId));
      tokenFile = new File(tokenFile, "mcp-token.json");
      if (!tokenFile.isFile()) {
        return "";
      }
      var record = JSON.parse(readTextFile(tokenFile));
      return trim(record && record.token);
    } catch (_ignoreNoCodeTokenFile) {
      return "";
    }
  }

  function tomlArray(values) {
    var parts = [];
    for (var i = 0; i < values.length; i++) {
      parts.push('"' + tomlEscape(values[i]) + '"');
    }
    return "[" + parts.join(", ") + "]";
  }

  function removeTomlSection(lines, sectionName) {
    var range = findTomlSectionRange(lines, sectionName);
    if (!range.found) {
      return {
        lines: lines,
        removed: false
      };
    }
    return {
      lines: lines.slice(0, range.start).concat(lines.slice(range.end)),
      removed: true
    };
  }

  function removeTrailingPlaywrightConfigComments(lines) {
    lines = lines || [];
    var retained = [];
    for (var i = 0; i < lines.length; i++) {
      var line = trim(lines[i]);
      if (line === "# The Studio JxBrowser CDP endpoint is supplied by the Codex process environment." ||
          line === "# Do not hardcode it here; several conversations may target different builders." ||
          line === "# The Studio JxBrowser CDP endpoint is scoped to this Codex home and refreshed per conversation." ||
          line === "# This scoped home may target a different builder than another conversation." ||
          line === "# The Studio JxBrowser CDP endpoint is written here because this Codex home is viewer-scoped." ||
          line === "# If a shared/user home is forced, Playwright MCP stays disabled to avoid opening an external browser.") {
        continue;
      }
      retained.push(lines[i]);
    }
    return retained;
  }

  function npmPackageNameFromSpec(spec) {
    var text = trim(spec);
    if (!text.length) {
      return "";
    }
    var slash = text.indexOf("/");
    var at = text.lastIndexOf("@");
    if (at > 0 && at > slash) {
      return text.substring(0, at);
    }
    return text;
  }

  // The Electron Studio names the CDP port of its agent browser on the engine command line; the Eclipse Studio never
  // sets it. That browser is a dedicated process of the Studio, one for the whole Studio, with one page that the agent
  // navigates itself; the Studio restarts it when it stops, so the port stays valid while the process is down.
  var STUDIO_AGENT_BROWSER_CDP_PORT_PROPERTY = "convertigo.studio.cdp.port";

  // The port of the agent browser of the Electron Studio, 0 without it (Eclipse Studio, server) or when the value is
  // not a port.
  function studioAgentBrowserCdpPort() {
    try {
      var value = System.getProperty(STUDIO_AGENT_BROWSER_CDP_PORT_PROPERTY);
      if (value === null || typeof value === "undefined") {
        return 0;
      }
      var text = trim(String(value));
      if (!/^[0-9]{1,5}$/.test(text)) {
        return 0;
      }
      var port = Number(text);
      return port >= 1024 && port <= 65535 ? port : 0;
    } catch (_ignoreStudioAgentBrowserCdpPort) {
      return 0;
    }
  }

  function studioAgentBrowserCdpEndpoint() {
    var port = studioAgentBrowserCdpPort();
    return port > 0 ? "http://127.0.0.1:" + port : "";
  }

  function resolvePlaywrightMcpCdpEndpoint(options) {
    options = options || {};
    var endpoint = "";
    var viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    if (viewerDebugPort >= 1024) {
      endpoint = "http://127.0.0.1:" + viewerDebugPort;
    } else {
      endpoint = trim(
        options.playwrightCdpEndpoint ||
        options.viewerCdpEndpoint ||
        options.browserDebugUrl ||
        options.browserDevToolsWebSocketUrl ||
        options.browserDevToolsJsonUrl ||
        options.playwrightMcpEndpoint
      );
      if (endpoint.match(/\/json\/?$/)) {
        endpoint = endpoint.replace(/\/json\/?$/, "");
      }
    }
    // In the Electron Studio, the agent browser replaces whatever viewer endpoint a conversation would get (its leased
    // port included, which has no effect there): one endpoint for the whole Studio, so a running process never needs a
    // restart for it. A call that resolves no endpoint (No Code, settings reads, a home without a viewer) still gets none.
    var studioEndpoint = studioAgentBrowserCdpEndpoint();
    if (studioEndpoint.length && endpoint.length) {
      return studioEndpoint;
    }
    return endpoint;
  }

  function viewerDebugPortLeaseFile(options) {
    options = options || {};
    var conversationId = trim(options.conversationId || options.threadid || options.handle);
    if (!conversationId.length) {
      return null;
    }
    var root = new File(new File(agentsDirectory(resolveWorkspaceRoot(options)), "codex"), "viewer-debug-ports");
    return new File(root, safePathPart(conversationId) + ".json");
  }

  function stableViewerDebugPortBase(value) {
    var text = String(value || "");
    var hash = 0;
    for (var i = 0; i < text.length; i++) {
      hash = ((hash * 31) + text.charCodeAt(i)) & 0x7fffffff;
    }
    return 40000 + (hash % 10000);
  }

  function leasedViewerDebugPorts(leaseFile) {
    var used = {};
    if (leaseFile === null || leaseFile.getParentFile() === null || !leaseFile.getParentFile().isDirectory()) {
      return used;
    }
    var currentPath = filePath(leaseFile);
    var files = leaseFile.getParentFile().listFiles();
    if (files === null) {
      return used;
    }
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (!file.isFile() || filePath(file) === currentPath) {
        continue;
      }
      try {
        var lease = parseObject(readTextFile(file), {});
        var port = intValue(lease.port, 0, 0, 65535);
        if (port >= 1024) {
          used[String(port)] = true;
        }
      } catch (_ignoreViewerDebugPortLease) {}
    }
    return used;
  }

  function ensureManagedViewerDebugPort(options) {
    options = options || {};
    // The Electron Studio has one agent browser for the whole Studio: its port is the viewer port of every conversation
    // that gets one (it travels in X-Convertigo-Viewer-Debug-Port like a leased port), without a lease file.
    var studioCdpPort = studioAgentBrowserCdpPort();
    var explicitPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    if (explicitPort >= 1024) {
      options.viewerDebugPort = studioCdpPort > 0 ? studioCdpPort : explicitPort;
      return options.viewerDebugPort;
    }
    if (boolValue(options.disableViewerDebugPortReservation || options.skipViewerDebugPortReservation, false)) {
      return 0;
    }
    if (normalizeSkillProfile(options) === "nocode") {
      return 0;
    }
    if (studioCdpPort > 0) {
      if (!trim(options.conversationId || options.threadid || options.handle).length) {
        return 0;
      }
      options.viewerDebugPort = studioCdpPort;
      return studioCdpPort;
    }
    var leaseFile = viewerDebugPortLeaseFile(options);
    if (leaseFile === null) {
      return 0;
    }
    var leasedPorts = leasedViewerDebugPorts(leaseFile);
    try {
      if (leaseFile.isFile()) {
        var lease = parseObject(readTextFile(leaseFile), {});
        var leasedPort = intValue(lease.port, 0, 0, 65535);
        if (leasedPort >= 1024 && leasedPorts[String(leasedPort)] !== true) {
          options.viewerDebugPort = leasedPort;
          return leasedPort;
        }
      }
    } catch (_ignoreViewerDebugPortLeaseRead) {}

    var conversationId = trim(options.conversationId || options.threadid || options.handle);
    var basePort = stableViewerDebugPortBase(conversationId);
    var port = 0;
    for (var offset = 0; offset < 10000; offset++) {
      var candidate = 40000 + ((basePort - 40000 + offset) % 10000);
      if (leasedPorts[String(candidate)] !== true && Number(NetworkUtils.nextAvailable(candidate)) === candidate) {
        port = candidate;
        break;
      }
    }
    if (port < 1024 || port > 65535) {
      throw new Error("Unable to reserve a Studio viewer debug port");
    }
    ensureDirectory(leaseFile.getParentFile());
    writeTextFile(leaseFile, JSON.stringify({
      conversationId: conversationId,
      port: port,
      createdAt: now()
    }, null, 2) + "\n");
    options.viewerDebugPort = port;
    return port;
  }

  // The viewer port this conversation's start leased (ensureManagedViewerDebugPort), read again by a call that leases
  // none: 0 without a conversation, for No Code, before its first start, or when another conversation holds that port;
  // in the Electron Studio, its agent browser port, as ensureManagedViewerDebugPort.
  function conversationViewerDebugPort(options) {
    options = options || {};
    if (normalizeSkillProfile(options) === "nocode" || !trim(options.conversationId || options.threadid || options.handle).length) {
      return 0;
    }
    var studioCdpPort = studioAgentBrowserCdpPort();
    if (studioCdpPort > 0) {
      return studioCdpPort;
    }
    var leaseFile = viewerDebugPortLeaseFile(options);
    try {
      if (leaseFile !== null && leaseFile.isFile()) {
        var leasedPort = intValue(parseObject(readTextFile(leaseFile), {}).port, 0, 0, 65535);
        return leasedPort >= 1024 && leasedViewerDebugPorts(leaseFile)[String(leasedPort)] !== true ? leasedPort : 0;
      }
    } catch (_ignoreConversationViewerDebugPort) {}
    return 0;
  }

  // The Playwright MCP version a new install takes when the options name none: the one whose tools/list the browser rule
  // was checked against (tests/fixtures/playwright-mcp-0.0.86-tools.json). Raise it together with that fixture and its
  // test (tests/vibe_playwright_tool_names.test.js). An install already in place is reused as it is.
  var PLAYWRIGHT_MCP_VERSION = "0.0.86";

  function codexPlaywrightMcpPackageSpec(options) {
    options = options || {};
    var name = trim(
      options.codexPlaywrightMcpPackage ||
      options.playwrightMcpPackage ||
      options.codexPlaywrightPackage ||
      options.playwrightPackage
    ) || "@playwright/mcp";
    var version = trim(
      options.codexPlaywrightMcpVersion ||
      options.playwrightMcpVersion ||
      options.codexPlaywrightVersion ||
      options.playwrightVersion
    ) || PLAYWRIGHT_MCP_VERSION;
    if (!version.length) {
      return name;
    }
    return name + "@" + version;
  }

  function codexPlaywrightMcpBinaryName(options) {
    return trim(options && (options.codexPlaywrightMcpBinary || options.playwrightMcpBinary)) || "playwright-mcp";
  }

  function detectNpxRuntime(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var userHome = String(System.getProperty("user.home"));
    var localNodeDir = normalizeDirectory(options.nodeDir || options.nodeInstallDir, filePath(ProcessUtils.getDefaultNodeDir()), workspaceRoot);
    var npxName = scriptCommandName("npx");
    var candidates = [
      trim(options.npxPath),
      childPath(localNodeDir, npxName),
      childPath(childPath(localNodeDir, "bin"), npxName)
    ];
    try {
      var npmRuntime = detectNpmRuntime(options);
      if (npmRuntime.npm && npmRuntime.npm.found) {
        var npmParent = parentPath(npmRuntime.npm.path);
        if (npmParent.length) {
          candidates.push(childPath(npmParent, npxName));
          candidates.push(childPath(parentPath(npmParent), npxName));
        }
      }
    } catch (_ignoreNpxNpmCandidate) {}
    candidates.push(childPath(childPath(userHome, ".local"), "bin/" + npxName));
    candidates.push("/opt/homebrew/bin/npx");
    candidates.push("/usr/local/bin/npx");
    candidates.push("npx");
    return firstWorkingCommand(candidates, ["--version"], nodeRuntimeSearchPath(options));
  }

  function detectNpxRuntimePresence(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var userHome = String(System.getProperty("user.home"));
    var localNodeDir = normalizeDirectory(options.nodeDir || options.nodeInstallDir, filePath(ProcessUtils.getDefaultNodeDir()), workspaceRoot);
    var npxName = scriptCommandName("npx");
    return firstExistingCommand([
      trim(options.npxPath),
      childPath(localNodeDir, npxName),
      childPath(childPath(localNodeDir, "bin"), npxName),
      childPath(childPath(userHome, ".local"), "bin/" + npxName),
      "/opt/homebrew/bin/" + npxName,
      "/usr/local/bin/" + npxName,
      npxName
    ], nodeRuntimeSearchPath(options));
  }

  function codexPlaywrightMcpCommand(options, installDir) {
    var npx = detectNpxRuntimePresence(options || {});
    return npx.found ? npx.path : "npx";
  }

  function playwrightMcpDirectLaunch(options, installDir) {
    // Prefer `node <prefix>/node_modules/@playwright/mcp/cli.js`: Vibe (Python asyncio)
    // and Claude Code spawn stdio MCP servers without a shell, so the npx `.cmd`
    // shim fails on Windows ([WinError 2]) and the launcher shebang is not honoured.
    options = options || {};
    var cli = new File(childPath(childPath(codexNodeModulesPath(installDir), "@playwright/mcp"), "cli.js"));
    if (!cli.isFile()) {
      return null;
    }
    var node = detectNodeRuntime(options);
    if (!node.found) {
      return null;
    }
    return {
      command: node.path,
      args: [filePath(cli), "--cdp-endpoint", resolvePlaywrightMcpCdpEndpoint(options), "--shared-browser-context"].concat(playwrightViewerInitArgs(installDir))
    };
  }

  // Playwright MCP guard. browser_wait_for takes `time` in seconds and stops at 30: Mistral Large 4 passed milliseconds
  // ({time: 2500}) and so waited 30 s at each call (71 waits, 35 min of a 95-min run). The Playwright MCP server of
  // every managed runtime (Codex, Vibe, the provider runtime) starts through node/playwright_guard.cjs, a stdio MCP
  // proxy copied to <agents>/guard/: `node <guard> -- <the command as before>`. It reads a time from 100 up as
  // milliseconds, caps it at 30 s, its tools/list answer says seconds, and an error on a new page that the browser of
  // the Studio viewer does not hand back says what to do first. Without the shipped script or a node
  // runtime, for a .cmd/.bat command on Windows (Node spawns those only through a shell), or with the global symbol
  // agentbridge.playwright.guard=false, the server starts as before. Bump the revision when the proxy changes what it
  // does: a Vibe home records it in its config intent and is written again once.
  var PLAYWRIGHT_MCP_GUARD_REVISION = "viewer-no-page-v4";
  var PLAYWRIGHT_MCP_GUARD_SCRIPT = "playwright-mcp-guard.cjs";

  function playwrightMcpGuardEnabled(options) {
    var explicit = trim(options && options.playwrightMcpGuard);
    if (explicit.length) {
      return boolValue(explicit, true);
    }
    try {
      var symbol = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue("agentbridge.playwright.guard");
      if (symbol !== null && typeof symbol !== "undefined" && trim(String(symbol)).length) {
        return boolValue(String(symbol), true);
      }
    } catch (_ignoreGuardSymbol) {}
    return true;
  }

  // The guard copied from this project to <agents>/guard/, rewritten when the shipped one differs; "" without it.
  function playwrightMcpGuardScript(options) {
    try {
      var bridgeDir = projectDirectoryByName("lib_ConvertigoAgentBridge");
      var source = bridgeDir === null ? null : new File(new File(bridgeDir, "node"), "playwright_guard.cjs");
      if (source === null || !source.isFile()) {
        return "";
      }
      var text = String(readTextFile(source));
      if (!trim(text).length) {
        return "";
      }
      var script = new File(new File(agentsDirectory(resolveWorkspaceRoot(options || {})), "guard"), PLAYWRIGHT_MCP_GUARD_SCRIPT);
      writeFileIfChanged(script, text);
      return filePath(script);
    } catch (_ignoreGuardScript) {
      return "";
    }
  }

  // The node that runs the guard: the server's own when it runs on node, else the one beside its launcher (npx), else
  // the detected runtime.
  function playwrightMcpGuardNode(options, command) {
    var name = String(new File(command).getName()).toLowerCase();
    if (name === "node" || name === "node.exe") {
      return command;
    }
    try {
      var parent = parentPath(command);
      var sibling = parent.length ? new File(parent, executableName("node")) : null;
      if (sibling !== null && sibling.isFile()) {
        return String(sibling.getAbsolutePath());
      }
    } catch (_ignoreSiblingNode) {}
    var node = null;
    try { node = detectNodeRuntime(options || {}); } catch (_ignoreGuardNode) {}
    return node && node.found ? trim(node.path) : "";
  }

  // {command, args} of a Playwright MCP server, started through the guard when it can be ({..., guarded: true}).
  // `filesDir`: the folder where the guard saves the captures named with a relative file name (--files-dir), none to
  // leave their names alone.
  function playwrightMcpGuardedLaunch(options, launch, filesDir) {
    if (!launch || !trim(launch.command).length || !playwrightMcpGuardEnabled(options)) {
      return launch;
    }
    var command = trim(launch.command);
    if (isWindows() && /\.(cmd|bat)$/i.test(command)) {
      return launch;
    }
    var script = playwrightMcpGuardScript(options);
    var node = script.length ? playwrightMcpGuardNode(options, command) : "";
    if (!node.length) {
      return launch;
    }
    var folder = trim(filesDir);
    // the same folder is the output folder of Playwright: an allowed root of its file access whatever its working
    // directory (the folder of the selected project), where it also saves the downloads of the viewer
    return { command: node, args: [script].concat(folder.length ? ["--files-dir", folder] : []).concat(["--", command]).concat(launch.args || [])
      .concat(folder.length ? ["--output-dir", folder] : []), guarded: true };
  }

  // Playwright MCP runs this module on each page it drives (--init-page). Attached over CDP,
  // Playwright leaves downloads to the embedder (no download event: the setting below belongs to
  // this session, whose download events Playwright never receives, hence the instruction to read
  // the folder instead of waiting for page.waitForEvent('download')), and JxBrowser then opens its modal Save panel
  // on the Studio UI thread: every engine request, the MCP included, waits until someone closes
  // it (run 9b lost 2 h 46 on a CSV export). The module has Chromium save downloads in
  // .playwright-mcp/downloads instead, through a browser CDP session kept open while Playwright
  // MCP runs: Chromium drops the setting when that session detaches.
  var PLAYWRIGHT_VIEWER_INIT_SOURCE = [
    "// Written by the Convertigo Agent Bridge (playwrightViewerInitArgs): downloads started in the",
    "// Studio viewer are saved in .playwright-mcp/downloads instead of opening JxBrowser's modal Save panel.",
    "const fs = require(\"fs\");",
    "const path = require(\"path\");",
    "let ready = null;",
    "",
    "function downloadsDir() {",
    "  const at = process.argv.indexOf(\"--output-dir\");",
    "  const base = at > 0 && process.argv[at + 1] ? path.resolve(process.argv[at + 1]) : path.join(process.cwd(), \".playwright-mcp\");",
    "  return path.join(base, \"downloads\");",
    "}",
    "",
    "exports.default = async ({ page }) => {",
    "  if (!ready) {",
    "    ready = (async () => {",
    "      const browser = page.context().browser();",
    "      if (!browser || typeof browser.newBrowserCDPSession !== \"function\") {",
    "        return;",
    "      }",
    "      const dir = downloadsDir();",
    "      fs.mkdirSync(dir, { recursive: true });",
    "      const session = await browser.newBrowserCDPSession();",
    "      await session.send(\"Browser.setDownloadBehavior\", { behavior: \"allow\", downloadPath: dir });",
    "      exports.session = session;",
    "    })().catch((error) => {",
    "      ready = null;",
    "      process.stderr.write(\"Convertigo viewer init: \" + (error && error.message ? error.message : error) + \"\\n\");",
    "    });",
    "  }",
    "  await ready;",
    "};",
    ""
  ].join("\n");

  function playwrightViewerInitArgs(installDir) {
    if (!trim(installDir).length) {
      return [];
    }
    try {
      var file = new File(childPath(childPath(installDir, "c8o"), "playwright_viewer_init.cjs"));
      file.getParentFile().mkdirs();
      writeManagedTextFile(file, PLAYWRIGHT_VIEWER_INIT_SOURCE, false);
      return ["--init-page", filePath(file)];
    } catch (initError) {
      return [];
    }
  }

  function codexPlaywrightMcpInlineCdpEndpointEnabled(options) {
    options = options || {};
    if (!resolvePlaywrightMcpCdpEndpoint(options).length) {
      return false;
    }
    if (boolValue(options.disablePlaywrightMcpCdpEndpoint || options.skipPlaywrightMcpCdpEndpoint, false)) {
      return false;
    }
    if (boolValue(options.inlinePlaywrightMcpCdpEndpoint || options.hardcodePlaywrightMcpCdpEndpoint, false)) {
      return true;
    }
    if (trim(options.codexHome || options.agentHome).length) {
      return true;
    }
    var scopeOption = trim(options.codexHomeScope || options.homeScope || options.scope);
    if (!scopeOption.length) {
      return true;
    }
    return normalizeCodexHomeScope(scopeOption) === "conversation";
  }

  function codexPlaywrightMcpArgs(options, installDir) {
    options = options || {};
    var args = ["--prefix", codexNpmPrefix(installDir), codexPlaywrightMcpBinaryName(options)];
    var endpoint = resolvePlaywrightMcpCdpEndpoint(options);
    if (endpoint.length && codexPlaywrightMcpInlineCdpEndpointEnabled(options)) {
      args.push("--cdp-endpoint");
      args.push(endpoint);
      args.push("--shared-browser-context");
      args = args.concat(playwrightViewerInitArgs(installDir));
    }
    return args;
  }

  function patchCodexPlaywrightMcpConfigText(existingText, options, installDir) {
    options = options || {};
    var text = String(existingText == null ? "" : existingText).replace(/\r\n?/g, "\n");
    var lines = trim(text).length ? splitTextLines(text) : [];
    var removed = removeTomlSection(lines, "mcp_servers.playwright");
    lines = removeTrailingPlaywrightConfigComments(removed.lines);
    var endpoint = resolvePlaywrightMcpCdpEndpoint(options);
    var scopedEndpoint = codexPlaywrightMcpInlineCdpEndpointEnabled(options);
    var enabled = endpoint.length > 0 && scopedEndpoint && !boolValue(options.disablePlaywrightMcp || options.skipPlaywrightMcpConfig, false);
    if (typeof options.playwrightMcpEnabled !== "undefined" && trim(options.playwrightMcpEnabled).length) {
      enabled = boolValue(options.playwrightMcpEnabled, enabled);
    }
    if (lines.length && trim(lines[lines.length - 1]).length) {
      lines.push("");
    }
    if (enabled) {
      lines.push("# The Studio JxBrowser CDP endpoint is written here because this Codex home is viewer-scoped.");
      lines.push("# If a shared/user home is forced, Playwright MCP stays disabled to avoid opening an external browser.");
    }
    var launch = { command: codexPlaywrightMcpCommand(options, installDir), args: codexPlaywrightMcpArgs(options, installDir) };
    if (enabled) {
      // through the Playwright MCP guard (playwrightMcpGuardedLaunch): browser_wait_for in seconds, at most 30
      launch = playwrightMcpGuardedLaunch(options, launch);
    }
    lines.push("[mcp_servers.playwright]");
    lines.push('command = "' + tomlEscape(launch.command) + '"');
    lines.push("args = " + tomlArray(launch.args));
    lines.push("startup_timeout_sec = 30");
    // the tools of the server Codex does not offer the model (PLAYWRIGHT_MCP_EXCLUDED_TOOLS)
    lines.push("disabled_tools = " + tomlArray(PLAYWRIGHT_MCP_EXCLUDED_TOOLS));
    lines.push("enabled = " + (enabled ? "true" : "false"));
    var nextText = lines.join("\n").replace(/\n+$/, "\n");
    return {
      status: nextText === text.replace(/\n+$/, "\n") ? "unchanged" : (text.length ? "updated" : "created"),
      text: nextText,
      enabled: enabled,
      endpoint: endpoint
    };
  }

  function codexSkillGuidanceVersion(homePath, options) {
    // The MCP project is the producer, so its current value wins over the copy
    // installed in the home: skills are synchronized after the config is
    // written, so the home copy is one session behind and would make the header
    // disagree with the server on the very first guarded call.
    var produced = trim(mcpProjectGuidanceVersion());
    if (produced.length && produced !== MCP_GUIDANCE_VERSION_FALLBACK) {
      return produced;
    }
    var home = trim(homePath);
    if (!home.length) {
      return produced.length ? produced : MCP_GUIDANCE_VERSION_FALLBACK;
    }
    var preferred = managedSkillSlug(normalizeSkillProfile(options || {}));
    var slugs = [preferred, "convertigo-generalist", "convertigo-nocode"];
    var seen = {};
    for (var i = 0; i < slugs.length; i++) {
      var slug = trim(slugs[i]);
      if (!slug.length || seen[slug]) {
        continue;
      }
      seen[slug] = true;
      var skillFile = new File(new File(new File(home), "skills"), slug + File.separator + "SKILL.md");
      var source = readTextFile(skillFile);
      var match = /^- Skill guidance version:\s*`([^`]+)`\./m.exec(source);
      if (match !== null && trim(match[1]).length) {
        return trim(match[1]);
      }
    }
    return MCP_GUIDANCE_VERSION_FALLBACK;
  }

  function patchCodexMcpConfigText(existingText, mcpEndpoint, options, homePath) {
    options = options || {};
    var text = String(existingText == null ? "" : existingText).replace(/\r\n?/g, "\n");
    var lines = trim(text).length ? splitTextLines(text) : [];
    var serverName = managedMcpServerName(options);
    var sectionName = "mcp_servers." + serverName;
    var headersSectionName = sectionName + ".http_headers";
    var headersRange = findTomlSectionRange(lines, headersSectionName);
    var inheritedHeaderEntries = [];
    var status = "unchanged";
    if (headersRange.found) {
      for (var headerIndex = headersRange.start + 1; headerIndex < headersRange.end; headerIndex++) {
        if (/^\s*(?:["'][^"']+["']|[A-Za-z0-9_.-]+)\s*=/.test(lines[headerIndex])) {
          inheritedHeaderEntries.push(trim(lines[headerIndex]));
        }
      }
      lines = lines.slice(0, headersRange.start).concat(lines.slice(headersRange.end));
      status = "updated";
    }
    var range = findTomlSectionRange(lines, sectionName);
    var urlLine = 'url = "' + tomlEscape(managedMcpTransportEndpoint(mcpEndpoint)) + '"';
    var timeoutLine = "startup_timeout_sec = 60";
    var enabledLine = "enabled = true";
    var guidanceHeaderEntry = '"X-Convertigo-Guidance-Version" = "' + tomlEscape(codexSkillGuidanceVersion(homePath, options)) + '"';
    var noCodeProfileHeaderEntry = normalizeSkillProfile(options) === "nocode"
      ? '"X-Convertigo-Agent-Profile" = "nocode"' : "";
    var revealModeHeaderEntry = revealModeEnabled(options, null)
      ? '"X-Convertigo-Reveal-Mode" = "true"'
      : "";
    var noLogHeaderEntry = '"X-Convertigo-No-Log" = "true"';
    // the yaml profile of a Codex conversation with the Legacy c8o: the server refuses the tools that change a project
    var editProfileHeaderEntry = codexLegacyEditProfile(options).length
      ? '"' + EDIT_PROFILE_HEADER + '" = "' + codexLegacyEditProfile(options) + '"' : "";
    var viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    var viewerDebugPortHeaderEntry = viewerDebugPort >= 1024
      ? '"X-Convertigo-Viewer-Debug-Port" = "' + tomlEscape(String(viewerDebugPort)) + '"'
      : "";
    var conversationHeaderEntry = viewerDebugPort >= 1024 && mcpConversationId(options).length
      ? '"X-Convertigo-Conversation-Id" = "' + tomlEscape(mcpConversationId(options)) + '"'
      : "";
    var mcpSessionCookie = trim(options.mcpSessionCookie);
    var mcpSessionCookieHeaderEntry = mcpSessionCookie.length
      ? '"Cookie" = "' + tomlEscape(mcpSessionCookie) + '"'
      : "";
    var useBearer = usesProtectedConvertigoMcp(mcpEndpoint, options);
    var bearerLine = 'bearer_token_env_var = "' + tomlEscape(mcpBearerTokenEnv(options)) + '"';

    var headerEntryKey = function (entry) {
      var match = /^\s*([^=]+?)\s*=/.exec(String(entry || ""));
      return match === null ? "" : trim(match[1]).replace(/^["']|["']$/g, "").toLowerCase();
    };

    var mergeManagedHeaders = function (line) {
      var source = String(line || "");
      var open = source.indexOf("{");
      var close = source.lastIndexOf("}");
      var body = open < 0 || close <= open ? "" : trim(source.substring(open + 1, close));
      var existingHeaderKeys = {};
      var existingHeaderPattern = /(?:^|,)\s*([^=,]+?)\s*=/g;
      var existingHeaderMatch;
      while ((existingHeaderMatch = existingHeaderPattern.exec(body)) !== null) {
        existingHeaderKeys[trim(existingHeaderMatch[1]).replace(/^["']|["']$/g, "").toLowerCase()] = true;
      }
      for (var inheritedIndex = 0; inheritedIndex < inheritedHeaderEntries.length; inheritedIndex++) {
        var inheritedEntry = inheritedHeaderEntries[inheritedIndex];
        var inheritedKey = headerEntryKey(inheritedEntry);
        if (inheritedKey.length && existingHeaderKeys[inheritedKey] !== true) {
          body = body.length ? body + ", " + inheritedEntry : inheritedEntry;
          existingHeaderKeys[inheritedKey] = true;
        }
      }
      var guidancePattern = /(["']X-Convertigo-Guidance-Version["']\s*=\s*)["'][^"']*["']/;
      var profilePattern = /(["']X-Convertigo-Agent-Profile["']\s*=\s*)["'][^"']*["']/;
      if (profilePattern.test(body)) {
        body = body.replace(profilePattern, noCodeProfileHeaderEntry);
        body = body.replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s*,\s*,\s*/g, ", ");
      } else if (noCodeProfileHeaderEntry.length) {
        body = body.length ? body + ", " + noCodeProfileHeaderEntry : noCodeProfileHeaderEntry;
      }
      var revealModePattern = /(["']X-Convertigo-Reveal-Mode["']\s*=\s*)["'][^"']*["']/;
      var viewerDebugPortPattern = /(["']X-Convertigo-Viewer-Debug-Port["']\s*=\s*)["'][^"']*["']/;
      var mcpSessionCookiePattern = /(["']Cookie["']\s*=\s*)["'][^"']*["']/;
      if (guidancePattern.test(body)) {
        body = body.replace(guidancePattern, guidanceHeaderEntry);
      } else {
        body = body.length ? body + ", " + guidanceHeaderEntry : guidanceHeaderEntry;
      }
      var noLogPattern = /(^|,\s*)["']?X-Convertigo-No-Log["']?\s*=\s*["'][^"']*["']/i;
      if (noLogPattern.test(body)) {
        body = body.replace(noLogPattern, function (entry, separator) {
          return separator + noLogHeaderEntry;
        });
      } else {
        body = body.length ? body + ", " + noLogHeaderEntry : noLogHeaderEntry;
      }
      if (viewerDebugPortHeaderEntry.length) {
        if (viewerDebugPortPattern.test(body)) {
          body = body.replace(viewerDebugPortPattern, viewerDebugPortHeaderEntry);
        } else {
          body = body.length ? body + ", " + viewerDebugPortHeaderEntry : viewerDebugPortHeaderEntry;
        }
      } else if (viewerDebugPortPattern.test(body)) {
        body = body.replace(viewerDebugPortPattern, "");
        body = body.replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s*,\s*,\s*/g, ", ");
      }
      var conversationPattern = /(["']X-Convertigo-Conversation-Id["']\s*=\s*)["'][^"']*["']/;
      if (conversationHeaderEntry.length) {
        body = conversationPattern.test(body) ? body.replace(conversationPattern, conversationHeaderEntry)
          : (body.length ? body + ", " + conversationHeaderEntry : conversationHeaderEntry);
      } else if (conversationPattern.test(body)) {
        body = body.replace(conversationPattern, "").replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s*,\s*,\s*/g, ", ");
      }
      if (revealModeHeaderEntry.length) {
        if (revealModePattern.test(body)) {
          body = body.replace(revealModePattern, revealModeHeaderEntry);
        } else {
          body = body.length ? body + ", " + revealModeHeaderEntry : revealModeHeaderEntry;
        }
      } else if (revealModePattern.test(body)) {
        body = body.replace(revealModePattern, "");
        body = body.replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s*,\s*,\s*/g, ", ");
      }
      var editProfilePattern = /(["']X-Convertigo-Edit-Profile["']\s*=\s*)["'][^"']*["']/;
      if (editProfileHeaderEntry.length) {
        body = editProfilePattern.test(body) ? body.replace(editProfilePattern, editProfileHeaderEntry)
          : (body.length ? body + ", " + editProfileHeaderEntry : editProfileHeaderEntry);
      } else if (editProfilePattern.test(body)) {
        body = body.replace(editProfilePattern, "").replace(/^\s*,\s*|\s*,\s*$/g, "").replace(/\s*,\s*,\s*/g, ", ");
      }
      if (mcpSessionCookieHeaderEntry.length) {
        if (mcpSessionCookiePattern.test(body)) {
          body = body.replace(mcpSessionCookiePattern, mcpSessionCookieHeaderEntry);
        } else {
          body = body.length ? body + ", " + mcpSessionCookieHeaderEntry : mcpSessionCookieHeaderEntry;
        }
      }
      return "http_headers = { " + body + " }";
    };
    var managedHeadersLine = mergeManagedHeaders("http_headers = { }");

    if (!range.found) {
      if (lines.length && trim(lines[lines.length - 1]).length) {
        lines.push("");
      }
      lines.push("[" + sectionName + "]");
      lines.push(urlLine);
      lines.push(timeoutLine);
      lines.push(enabledLine);
      lines.push(managedHeadersLine);
      if (useBearer) {
        lines.push(bearerLine);
      }
      status = text.length ? "updated" : "created";
      var withCreatedPlaywright = patchCodexPlaywrightMcpConfigText(lines.join("\n").replace(/\n+$/, "\n"), options, normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(resolveWorkspaceRoot(options))), "codex"), resolveWorkspaceRoot(options)));
      if (withCreatedPlaywright.status !== "unchanged" && status !== "created") {
        status = "updated";
      }
      return {
        status: status,
        text: withCreatedPlaywright.text
      };
    }

    var sectionLines = lines.slice(range.start, range.end);
    var replacedUrl = false;
    var replacedTimeout = false;
    var replacedEnabled = false;
    var replacedGuidanceHeaders = false;
    var replacedBearer = false;
    for (var i = 1; i < sectionLines.length; i++) {
      if (/^\s*url\s*=/.test(sectionLines[i])) {
        if (trim(sectionLines[i]) !== urlLine) {
          sectionLines[i] = urlLine;
          status = "updated";
        }
        replacedUrl = true;
        continue;
      }
      if (/^\s*startup_timeout_sec\s*=/.test(sectionLines[i])) {
        if (trim(sectionLines[i]) !== timeoutLine) {
          sectionLines[i] = timeoutLine;
          status = "updated";
        }
        replacedTimeout = true;
        continue;
      }
      if (/^\s*enabled\s*=/.test(sectionLines[i])) {
        if (trim(sectionLines[i]) !== enabledLine) {
          sectionLines[i] = enabledLine;
          status = "updated";
        }
        replacedEnabled = true;
        continue;
      }
      if (/^\s*http_headers\s*=/.test(sectionLines[i])) {
        var mergedGuidanceHeaders = mergeManagedHeaders(sectionLines[i]);
        if (trim(sectionLines[i]) !== mergedGuidanceHeaders) {
          sectionLines[i] = mergedGuidanceHeaders;
          status = "updated";
        }
        replacedGuidanceHeaders = true;
        continue;
      }
      if (/^\s*bearer_token_env_var\s*=/.test(sectionLines[i])) {
        if (useBearer) {
          if (trim(sectionLines[i]) !== bearerLine) {
            sectionLines[i] = bearerLine;
            status = "updated";
          }
          replacedBearer = true;
        } else {
          sectionLines.splice(i, 1);
          i -= 1;
          status = "updated";
        }
      }
    }
    if (!replacedUrl) {
      sectionLines.splice(1, 0, urlLine);
      status = "updated";
    }
    if (!replacedTimeout) {
      sectionLines.splice(replacedUrl ? 2 : 2, 0, timeoutLine);
      status = "updated";
    }
    if (!replacedEnabled) {
      var enabledIndex = sectionLines.length;
      for (var e = 1; e < sectionLines.length; e++) {
        if (/^\s*startup_timeout_sec\s*=/.test(sectionLines[e])) {
          enabledIndex = e + 1;
          break;
        }
      }
      sectionLines.splice(enabledIndex, 0, enabledLine);
      status = "updated";
    }
    if (!replacedGuidanceHeaders) {
      sectionLines.push(managedHeadersLine);
      status = "updated";
    }
    if (useBearer && !replacedBearer) {
      var bearerIndex = sectionLines.length;
      for (var k = 1; k < sectionLines.length; k++) {
        if (/^\s*startup_timeout_sec\s*=/.test(sectionLines[k])) {
          bearerIndex = k + 1;
          break;
        }
      }
      sectionLines.splice(bearerIndex, 0, bearerLine);
      status = "updated";
    }
    var nextText = lines.slice(0, range.start).concat(sectionLines).concat(lines.slice(range.end)).join("\n").replace(/\n+$/, "\n");
    if (nextText === text.replace(/\n+$/, "\n")) {
      status = "unchanged";
    }
    var withPlaywright = patchCodexPlaywrightMcpConfigText(nextText, options, normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(resolveWorkspaceRoot(options))), "codex"), resolveWorkspaceRoot(options)));
    if (withPlaywright.status !== "unchanged" && status === "unchanged") {
      status = "updated";
    }
    var tigoText = typeof patchTigoCodexConfig === "function" ? patchTigoCodexConfig(withPlaywright.text, options) : withPlaywright.text;
    if (tigoText !== withPlaywright.text) { status = "updated"; }
    return {
      status: status,
      text: tigoText
    };
  }

  function writeManagedTextFile(file, content, dryRun) {
    var existed = file.isFile();
    var previous = readTextFile(file);
    var next = String(content == null ? "" : content);
    if (previous === next) {
      return {
        status: "unchanged",
        existed: existed
      };
    }
    if (dryRun !== true) {
      writeTextFile(file, next);
    }
    return {
      status: existed ? "updated" : "created",
      existed: existed
    };
  }

  // Minimal, doctrine-free fallbacks.
  //
  // These are reached only when lib_ConvertigoMCP could not produce the skill
  // (project not loaded, setup sequence failed). They used to carry a full copy
  // of the Convertigo skill, which drifted from the MCP project and could
  // silently install stale doctrine that contradicted the live guides. They now
  // state only what is certainly true without the MCP project, and point at the
  // setup sequence that installs the real skill.
  function buildManagedFallbackSkill(slug, description, title, mcpEndpoint, setupSequence) {
    return [
      "---",
      "name: " + slug,
      "description: " + description,
      "---",
      "",
      "# " + title,
      "",
      "This is a reduced fallback skill. The full Convertigo skill could not be produced by the `" + MCP_CATALOG_PROJECT + "` project on this Studio, so only the invariants that do not depend on it are stated here.",
      "",
      "## Skill freshness",
      "",
      "- This skill is NOT the current Convertigo guidance and carries no guidance version.",
      "- Read `convertigo://capabilities` and follow the `MCP guidance version` it reports.",
      "- To install the real skill, run the local Studio sequence `" + setupSequence + "` from the `" + MCP_CATALOG_PROJECT + "` project, then start a new session.",
      "- Until then, ask the user before any project mutation.",
      "",
      "## What still holds",
      "",
      "- Convertigo MCP is the only authoring surface: every inspection and every mutation goes through Convertigo MCP tools.",
      "- Never read or edit `c8oProject.yaml`, `_c8oProject/**/*.yaml`, or `project.xml` as an authoring fallback.",
      "- Never edit or repair generated artifacts such as `_private/ionic`, `DisplayObjects`, or `dist`; fix the Convertigo source objects instead.",
      "- Discover the real tool names and guides from the live MCP catalog: `tools/list`, `resources/list`, `prompts/list`.",
      "",
      "## Local MCP endpoint",
      "",
      "- Expected MCP endpoint: `" + trim(mcpEndpoint) + "`",
      ""
    ].join("\n");
  }

  function buildConvertigoGeneralistSkill(mcpEndpoint) {
    return buildManagedFallbackSkill(
      "convertigo-generalist",
      "Reduced fallback for general Convertigo work through the Convertigo MCP server. The full skill could not be produced; rerun the Studio setup sequence.",
      "Convertigo Generalist (reduced fallback)",
      mcpEndpoint,
      "_setupCodex"
    );
  }

  function buildConvertigoNoCodeSkill(mcpEndpoint) {
    return buildManagedFallbackSkill(
      "convertigo-nocode",
      "Reduced fallback for Convertigo No-Code Studio / C8Oforms work through the Convertigo MCP server. The full skill could not be produced; rerun the Studio setup sequence.",
      "Convertigo NoCode (reduced fallback)",
      mcpEndpoint,
      "_setupCodex"
    );
  }

  function buildConvertigoStudioRouterSkill(legacyOnly) {
    if (legacyOnly === true || !flowCapabilityAvailable()) {
      return [
        "---",
        "name: convertigo-studio",
        "description: Route Convertigo Studio tasks to the standard Convertigo capability pack. Use this skill first for project creation, inspection, mutation, validation, backend work, frontend work, or viewer work.",
        "---",
        "",
        "# Convertigo Studio router",
        "",
        "This is a Low Code Studio session. The `convertigo` MCP server is installed in this agent home.",
        "The No Code capability is unavailable to the Studio user and must never be used from this session.",
        "",
        "## Mandatory workflow",
        "",
        "1. Read `skills/convertigo-generalist/SKILL.md` before the first authoring operation.",
        "2. Use the `convertigo` MCP server for project inspection, mutation, synchronization, and validation.",
        "3. Never edit Convertigo YAML or generated files as a fallback.",
        "4. Reply in the user's language."
      ].join("\n");
    }
    return [
      "---",
      "name: convertigo-studio",
      "description: Route every Convertigo Studio task to the Legacy or Flow capability pack. Use this skill first for Convertigo project creation, inspection, mutation, validation, backend work, frontend work, or viewer work.",
      "---",
      "",
      "# Convertigo Studio router",
      "",
      "This is a Low Code Studio session. Both the `convertigo` and `convertigo-flow` MCP servers are installed in the same agent home.",
      "The No Code capability is unavailable to the Studio user and must never be used from this session.",
      "",
      "## Route once before authoring",
      "",
      "1. An explicit user request for Flow, FlowScript, or Flow Svelte wins: read `skills/convertigo-flow-mcp/SKILL.md`, then only the specialist skill the task needs (frontend for pages and UI, backend for Flows and data, both only for a full-stack task), and use `convertigo-flow`.",
      "2. An explicit user request for legacy Convertigo or NGX wins: read `skills/convertigo-generalist/SKILL.md` and use `convertigo`.",
      "3. For an existing project, a FlowEngine or Flow frontend selects Flow; legacy Sequences, Connectors, Application, or NGX objects select Legacy for the corresponding work.",
      "4. A mixed project may require both routes, but each mutation must use the MCP that owns the target model. Never edit Convertigo YAML or generated files to cross the boundary.",
      "5. If a new-project request is genuinely ambiguous, prefer the technology named by the user. Ask one short question only when the choice changes the requested product behavior.",
      "",
      "## Working rules",
      "",
      "- Read only the skills of the route you chose: Flow work never needs `convertigo-generalist`, Legacy work never needs the Flow skills.",
      "- Treat the conversation profile as a routing hint, not as a tool-access boundary.",
      "- Keep one conversation and one history when switching between Legacy and Flow.",
      "- Do not fall back from one MCP to the other after a tool error. Fix the owning capability or report the configuration defect.",
      "- Use the selected capability pack's guides and validation workflow before claiming completion.",
      "- Reply in the user's language."
    ].join("\n");
  }

  function installStudioRouterSkill(homePath, dryRun, legacyOnly) {
    var codexHome = new File(effectiveCodexHomePath(homePath));
    var skillFile = new File(new File(new File(codexHome, "skills"), STUDIO_ROUTER_SKILL_SLUG), "SKILL.md");
    var write = writeManagedTextFile(skillFile, buildConvertigoStudioRouterSkill(legacyOnly === true), dryRun === true);
    return {
      status: write.status,
      path: filePath(skillFile)
    };
  }

  function removeStudioNoCodeSkill(homePath, dryRun) {
    var codexHome = new File(effectiveCodexHomePath(homePath));
    var skillDir = new File(new File(codexHome, "skills"), "convertigo-nocode");
    var result = {
      status: "absent",
      path: filePath(skillDir),
      errors: []
    };
    if (!skillDir.exists()) {
      return result;
    }
    if (dryRun === true) {
      result.status = "would-remove";
      return result;
    }
    var removed = [];
    result.status = deleteDirectoryTree(skillDir, removed, result.errors) ? "removed" : "error";
    return result;
  }

  function removeUnavailableStudioCapabilities(homePath, dryRun) {
    var codexHome = new File(effectiveCodexHomePath(homePath));
    var result = { status: "unchanged", errors: [] };
    var slugs = ["convertigo-flow-mcp", "convertigo-flow-backend", "convertigo-flow-frontend-svelte"];
    var changed = false;
    for (var i = 0; i < slugs.length; i++) {
      var skillDir = new File(new File(codexHome, "skills"), slugs[i]);
      if (!skillDir.exists()) {
        continue;
      }
      changed = true;
      if (dryRun !== true) {
        deleteDirectoryTree(skillDir, [], result.errors);
      }
    }
    var configFile = new File(codexHome, "config.toml");
    if (configFile.isFile()) {
      var original = readTextFile(configFile).replace(/\r\n?/g, "\n");
      var lines = splitTextLines(original);
      var sections = [
        "mcp_servers.convertigo-flow.env_http_headers",
        "mcp_servers.convertigo-flow.http_headers",
        "mcp_servers.convertigo-flow"
      ];
      for (var sectionIndex = 0; sectionIndex < sections.length; sectionIndex++) {
        var removed = removeTomlSection(lines, sections[sectionIndex]);
        lines = removed.lines;
        changed = changed || removed.removed;
      }
      var next = lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "\n");
      if (next !== original.replace(/\n+$/, "\n") && dryRun !== true) {
        writeTextFile(configFile, next);
      }
    }
    result.status = changed ? (dryRun === true ? "would-update" : (result.errors.length ? "error" : "updated")) : "unchanged";
    return result;
  }

  function mcpSessionCookieFromConfig(configText, serverName) {
    var lines = String(configText == null ? "" : configText).replace(/\r\n?/g, "\n").split("\n");
    var nestedRange = findTomlSectionRange(lines, "mcp_servers." + trim(serverName) + ".http_headers");
    if (nestedRange.found) {
      for (var nestedIndex = nestedRange.start + 1; nestedIndex < nestedRange.end; nestedIndex++) {
        var nestedMatch = /^\s*["']?Cookie["']?\s*=\s*["'](JSESSIONID=[A-Za-z0-9._-]+)["']/.exec(lines[nestedIndex]);
        if (nestedMatch !== null) {
          return trim(nestedMatch[1]);
        }
      }
    }
    var range = findTomlSectionRange(lines, "mcp_servers." + trim(serverName));
    if (!range.found) {
      return "";
    }
    for (var i = range.start + 1; i < range.end; i++) {
      if (!/^\s*http_headers\s*=/.test(lines[i])) {
        continue;
      }
      var match = /["']Cookie["']\s*=\s*["'](JSESSIONID=[A-Za-z0-9._-]+)["']/.exec(lines[i]);
      return match === null ? "" : trim(match[1]);
    }
    return "";
  }

  function responseSessionCookie(header) {
    var match = /(?:^|[,;]\s*)(JSESSIONID=[A-Za-z0-9._-]+)/i.exec(trim(header));
    return match === null ? "" : match[1];
  }

  function refreshMcpSessionCookie(mcpEndpoint, existingCookie, options) {
    var endpoint = managedMcpTransportEndpoint(mcpEndpoint);
    var connection = null;
    var stream = null;
    try {
      var url = new URL(endpoint);
      var host = trim(url.getHost()).toLowerCase();
      if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") {
        return trim(existingCookie);
      }
      connection = url.openConnection();
      connection.setConnectTimeout(5000);
      connection.setReadTimeout(5000);
      connection.setRequestMethod("GET");
      connection.setRequestProperty("X-Convertigo-No-Log", "true");
      connection.setRequestProperty("Accept", "application/json");
      connection.setRequestProperty(
        "Cookie",
        trim(existingCookie).length
          ? trim(existingCookie)
          : "JSESSIONID=managed-mcp-bootstrap-" + String(UUID.randomUUID()).replace(/-/g, "")
      );
      var code = connection.getResponseCode();
      var refreshed = responseSessionCookie(connection.getHeaderField("Set-Cookie"));
      stream = code >= 400 ? connection.getErrorStream() : connection.getInputStream();
      if (stream !== null) {
        while (stream.read() !== -1) {}
      }
      return refreshed.length ? refreshed : trim(existingCookie);
    } catch (_ignoreMcpSessionRefresh) {
      try {
        log.warn("Unable to refresh managed MCP HTTP session for " + endpoint + ": " + String(_ignoreMcpSessionRefresh));
      } catch (_ignoreMcpSessionRefreshLog) {}
      return trim(existingCookie);
    } finally {
      try { if (stream !== null) stream.close(); } catch (_ignoreMcpStreamClose) {}
      try { if (connection !== null) connection.disconnect(); } catch (_ignoreMcpDisconnect) {}
    }
  }

  function withManagedMcpSession(options, existingConfig, mcpEndpoint) {
    var next = {};
    options = options || {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        next[key] = options[key];
      }
    }
    carryProfileBaseOptions(next, options);
    if (!boolValue(options.dryRun, false)) {
      var serverName = managedMcpServerName(options);
      next.mcpSessionCookie = refreshMcpSessionCookie(
        mcpEndpoint,
        mcpSessionCookieFromConfig(existingConfig, serverName), options
      );
    }
    return next;
  }

  function setupCodexGeneralist(options, homePath, mcpEndpoint) {
    var capabilityProfile = agentCapabilityProfile(options);
    var profile = capabilityProfile.id;
    var skillSlug = capabilityProfile.skillSlug;
    var skillLabel = capabilityProfile.label;
    var report = {
      attempted: false,
      ok: true,
      provider: "codex",
      source: skillLabel + " setup",
      target: "",
      skillStatus: "skipped",
      backendSkillStatus: "skipped",
      frontendSkillStatus: "skipped",
      configStatus: "skipped",
      resolvedCodexHome: "",
      resolvedMcpUrl: trim(mcpEndpoint) || resolveMcpEndpoint(options),
      skillPath: "",
      backendSkillPath: "",
      frontendSkillPath: "",
      warnings: [],
      nextSteps: [
        "Restart Codex to pick up the updated skill list.",
        "Start a fresh Codex session in the Convertigo workspace.",
        "Use the generated " + skillSlug + " skill for this Convertigo surface."
      ],
      dryRun: boolValue(options.dryRun, false),
      skipped: false,
      message: "",
      error: "",
      generated: [],
      reused: [],
      copied: []
    };
    if (boolValue(options.skipSkillsInstall || options.skipSkillSync, false)) {
      report.skipped = true;
      report.message = skillLabel + " setup disabled by request";
      return report;
    }
    report.attempted = true;
    try {
      var codexHome = new File(effectiveCodexHomePath(homePath));
      var skillFile = new File(new File(new File(codexHome, "skills"), skillSlug), "SKILL.md");
      var configFile = new File(codexHome, "config.toml");
      var skipDelegatedSetup = boolValue(options.skipMcpProjectSkillSync || options.skipSetupCodexDelegate, false);
      if (skipDelegatedSetup && capabilityProfile.setupRequired) {
        report.ok = false;
        report.error = "The " + capabilityProfile.setupProject + " setup cannot be skipped for the " + profile + " profile";
        report.message = "Required capability setup was disabled by request";
        return report;
      }
      if (!skipDelegatedSetup) {
        var delegated = setupCodexFromMcpProject(options, codexHome, report.resolvedMcpUrl, profile);
        if (delegated.attempted === true && delegated.ok === true) {
          var delegatedConfig = readTextFile(configFile);
          var delegatedOptions = withManagedMcpSession(options, delegatedConfig, delegated.resolvedMcpUrl);
          var delegatedPatch = patchCodexMcpConfigText(delegatedConfig, delegated.resolvedMcpUrl, delegatedOptions, codexHome);
          if (delegatedPatch.status !== "unchanged" && report.dryRun !== true) {
            writeTextFile(configFile, delegatedPatch.text);
          }
          report.skillStatus = delegated.skillStatus;
          report.backendSkillStatus = delegated.backendSkillStatus || report.backendSkillStatus;
          report.frontendSkillStatus = delegated.frontendSkillStatus || report.frontendSkillStatus;
          report.configStatus = delegatedPatch.status !== "unchanged" ? delegatedPatch.status : delegated.configStatus;
          report.resolvedCodexHome = delegated.resolvedCodexHome || filePath(codexHome);
          report.resolvedMcpUrl = delegated.resolvedMcpUrl || report.resolvedMcpUrl;
          report.target = report.resolvedCodexHome;
          report.skillPath = delegated.skillPath || filePath(skillFile);
          report.backendSkillPath = delegated.backendSkillPath || "";
          report.frontendSkillPath = delegated.frontendSkillPath || "";
          report.source = delegated.source;
          report.warnings = report.warnings.concat(delegated.warnings || []);
          if (report.skillStatus === "unchanged") {
            report.reused.push("skills/" + skillSlug + "/SKILL.md");
          } else {
            report.generated.push("skills/" + skillSlug + "/SKILL.md");
          }
          if (profile === "flow") {
            if (report.backendSkillStatus === "unchanged") {
              report.reused.push("skills/convertigo-flow-backend/SKILL.md");
            } else {
              report.generated.push("skills/convertigo-flow-backend/SKILL.md");
            }
            if (report.frontendSkillStatus === "unchanged") {
              report.reused.push("skills/convertigo-flow-frontend-svelte/SKILL.md");
            } else {
              report.generated.push("skills/convertigo-flow-frontend-svelte/SKILL.md");
            }
          }
          if (report.configStatus === "unchanged") {
            report.reused.push("config.toml");
          } else {
            report.generated.push("config.toml");
          }
          report.message = delegated.message;
          if (profile === "nocode") {
            // _setupCodex wrote SKILL.md and, since the drawers, the files it names; an older MCP wrote SKILL.md alone and
            // leaves behind the drawers a newer one installed
            var delegatedSkillDir = new File(new File(codexHome, "skills"), skillSlug);
            reportNoCodeSkillPrune(pruneNoCodeSkillDrawers(delegatedSkillDir, readTextFile(new File(delegatedSkillDir, "SKILL.md")), report.dryRun), report);
          }
          if (profile === "nocode" && report.dryRun !== true) {
            writeManagedTextFile(new File(codexHome, "AGENTS.md"), agentSkillInstructions("codex", profile), false);
          }
          return report;
        }
        if (delegated.attempted === true && delegated.message) {
          report.warnings.push(delegated.message + (delegated.error ? ": " + delegated.error : ""));
        }
        if (capabilityProfile.setupRequired) {
          report.ok = false;
          report.error = delegated.error || delegated.message || "Required capability setup failed";
          report.message = "Unable to configure required " + skillLabel + " capability pack";
          return report;
        }
      }
      var skillSource = managedSkillContent(options, profile, report.resolvedMcpUrl);
      if (skillSource.missing === true || !trim(skillSource.content).length) {
        throw new Error("Managed skill source not found for " + skillSlug);
      }
      // the No Code skill is a folder: SKILL.md and its drawers (writeNoCodeSkillFolder records them in the report)
      var skillWrite = profile === "nocode"
        ? writeNoCodeSkillFolder(skillFile.getParentFile(), skillSource, report.dryRun, report)
        : writeManagedTextFile(skillFile, skillSource.content, report.dryRun);
      if (capabilityProfile.specialistSkillSlugs.length) {
        var specialistSlugs = capabilityProfile.specialistSkillSlugs;
        for (var specialistIndex = 0; specialistIndex < specialistSlugs.length; specialistIndex++) {
          var specialistSlug = specialistSlugs[specialistIndex];
          var specialistSource = flowSkillSourceFile(options, specialistSlug);
          if (specialistSource === null) {
            throw new Error("Missing managed specialist skill: " + specialistSlug);
          }
          var specialistFile = new File(new File(new File(codexHome, "skills"), specialistSlug), "SKILL.md");
          var specialistWrite = writeManagedTextFile(specialistFile, readTextFile(specialistSource), report.dryRun);
          if (specialistSlug === "convertigo-flow-backend") {
            report.backendSkillStatus = specialistWrite.status;
            report.backendSkillPath = filePath(specialistFile);
          } else {
            report.frontendSkillStatus = specialistWrite.status;
            report.frontendSkillPath = filePath(specialistFile);
          }
          if (specialistWrite.status === "unchanged") {
            report.reused.push("skills/" + specialistSlug + "/SKILL.md");
          } else {
            report.copied.push("skills/" + specialistSlug + "/SKILL.md");
          }
        }
      }
      var existingConfig = readTextFile(configFile);
      var managedOptions = withManagedMcpSession(options, existingConfig, report.resolvedMcpUrl);
      var patchedConfig = patchCodexMcpConfigText(existingConfig, report.resolvedMcpUrl, managedOptions, codexHome);
      if (patchedConfig.status !== "unchanged" && report.dryRun !== true) {
        writeTextFile(configFile, patchedConfig.text);
      }
      report.skillStatus = skillWrite.status;
      report.configStatus = patchedConfig.status;
      report.resolvedCodexHome = filePath(codexHome);
      report.target = report.resolvedCodexHome;
      report.skillPath = filePath(skillFile);
      report.source = skillSource.source || report.source;
      // a No Code folder is already listed, drawers included, by writeNoCodeSkillFolder
      if (profile !== "nocode") {
        (skillWrite.status === "unchanged" ? report.reused : (skillSource.copied === true ? report.copied : report.generated))
          .push("skills/" + skillSlug + "/SKILL.md");
      }
      if (patchedConfig.status === "unchanged") {
        report.reused.push("config.toml");
      } else {
        report.generated.push("config.toml");
      }
      report.message = skillLabel + " skill configured";
      if (profile === "nocode" && report.dryRun !== true) {
        writeManagedTextFile(new File(codexHome, "AGENTS.md"), agentSkillInstructions("codex", profile), false);
      }
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to configure " + skillLabel + " skill";
    }
    return report;
  }

  function setupCodexStudio(options, homePath) {
    var generalistOptions = copyOptionsWithProfile(options, "generalist");
    var generalist = setupCodexGeneralist(generalistOptions, homePath, generalistOptions.mcpEndpoint);
    var flowEnabled = flowCapabilityAvailable();
    var flowOptions = flowEnabled ? copyOptionsWithProfile(options, "flow") : null;
    var flow = flowEnabled ? setupCodexGeneralist(flowOptions, homePath, flowOptions.mcpEndpoint) : null;
    var dryRun = boolValue(options && options.dryRun, false);
    var compatibilityCleanup = flowEnabled
      ? { status: "unchanged", errors: [] }
      : removeUnavailableStudioCapabilities(homePath, dryRun);
    var router = installStudioRouterSkill(homePath, dryRun);
    var noCodeSkill = removeStudioNoCodeSkill(homePath, dryRun);
    var report = {
      attempted: generalist.attempted === true || (flow !== null && flow.attempted === true),
      ok: generalist.ok === true && (flow === null || flow.ok === true),
      provider: "codex",
      source: "Convertigo Studio setup",
      target: generalist.target || (flow !== null ? flow.target : "") || trim(homePath),
      skillStatus: generalist.skillStatus || "skipped",
      configStatus: generalist.configStatus === "unchanged" && (flow === null || flow.configStatus === "unchanged")
        ? "unchanged"
        : "updated",
      routerSkillStatus: router.status,
      noCodeSkillStatus: noCodeSkill.status,
      compatibilityCleanupStatus: compatibilityCleanup.status,
      resolvedCodexHome: generalist.resolvedCodexHome || (flow !== null ? flow.resolvedCodexHome : "") || trim(homePath),
      resolvedMcpUrl: generalist.resolvedMcpUrl || generalistOptions.mcpEndpoint,
      skillPath: generalist.skillPath || "",
      routerSkillPath: router.path,
      warnings: (generalist.warnings || []).concat(flow !== null ? (flow.warnings || []) : []),
      nextSteps: [
        "Restart Codex only when an already running app-server does not reload the unified configuration.",
        "Route each task through the convertigo-studio skill."
      ],
      dryRun: dryRun,
      skipped: generalist.skipped === true && (flow === null || flow.skipped === true),
      message: flowEnabled
        ? "Convertigo Studio configured with Legacy and Flow capabilities"
        : "Convertigo Studio configured",
      error: "",
      generated: (generalist.generated || []).concat(flow !== null ? (flow.generated || []) : []),
      reused: (generalist.reused || []).concat(flow !== null ? (flow.reused || []) : []),
      copied: (generalist.copied || []).concat(flow !== null ? (flow.copied || []) : []),
      profiles: { generalist: generalist }
    };
    if (flow !== null) {
      report.backendSkillStatus = flow.backendSkillStatus || "skipped";
      report.frontendSkillStatus = flow.frontendSkillStatus || "skipped";
      report.resolvedFlowMcpUrl = flow.resolvedMcpUrl || flowOptions.mcpEndpoint;
      report.backendSkillPath = flow.backendSkillPath || "";
      report.frontendSkillPath = flow.frontendSkillPath || "";
      report.profiles.flow = flow;
    }
    if (router.status === "unchanged") {
      report.reused.push("skills/" + STUDIO_ROUTER_SKILL_SLUG + "/SKILL.md");
    } else {
      report.generated.push("skills/" + STUDIO_ROUTER_SKILL_SLUG + "/SKILL.md");
    }
    if (noCodeSkill.status === "removed" || noCodeSkill.status === "would-remove") {
      report.removed = ["skills/convertigo-nocode"];
    }
    if (noCodeSkill.status === "error") {
      report.ok = false;
      report.warnings.push("Unable to remove the NoCode skill from the Studio home: " + JSON.stringify(noCodeSkill.errors));
    }
    if (compatibilityCleanup.status === "error") {
      report.ok = false;
      report.warnings.push("Unable to remove unavailable experimental capability files: " + JSON.stringify(compatibilityCleanup.errors));
    }
    if (!report.ok) {
      report.error = [generalist.error, flow !== null ? flow.error : ""].filter(function (value) { return trim(value).length; }).join("; ");
      report.message = "Unable to configure Convertigo Studio";
    }
    return report;
  }

  function installAgentSkills(options, provider, homePath) {
    options = options || {};
    if (normalizeProvider(provider) === "claude" && typeof installClaudeSkills === "function") {
      return installClaudeSkills(options, homePath);
    }
    if (normalizeProvider(provider) === "codex") {
      var codexReport;
      if (normalizeSkillProfile(options) !== "nocode") {
        // the Legacy c8o of a yaml conversation (legacyCliMode "codex"), or its removal
        codexReport = syncCodexLegacyCli(options, homePath, resolveMcpEndpoint(options), setupCodexStudio(options, homePath));
      } else {
        codexReport = setupCodexGeneralist(options, homePath, resolveMcpEndpoint(options));
      }
      codexReport.bundle = managedSkillBundleState(options, homePath);
      return codexReport;
    }
    var profile = normalizeSkillProfile(options);
    var report = {
      attempted: false,
      ok: true,
      provider: normalizeProvider(provider),
      source: "",
      target: "",
      copied: [],
      generated: [],
      reused: [],
      skipped: false,
      message: "",
      error: ""
    };
    if (boolValue(options.skipSkillsInstall || options.skipSkillSync, false)) {
      report.skipped = true;
      report.message = "Skill synchronization disabled by request";
      return report;
    }
    var home = trim(homePath);
    if (!home.length) {
      report.skipped = true;
      report.message = "Using the default agent home; skill synchronization skipped";
      return report;
    }
    if (profile !== "nocode") {
      // A Studio home, as for Codex (setupCodexStudio): the Legacy pack of lib_ConvertigoMCP._setupVibe, then the Flow
      // pack when the engine has Flow. The `flow` profile is a routing hint and gets the same home.
      var studioMcpEndpoint = resolveMcpEndpoint(options);
      if (vibeFlowFacade(studioMcpEndpoint, options)) {
        // a facade home has no c8o: a home that had it loses it
        return syncVibeBashShell(options, new File(home),
          syncVibeFlowCli(options, new File(home), studioMcpEndpoint, setupVibeFlowFacadeHome(options, new File(home), studioMcpEndpoint)));
      }
      var studioReport = setupVibeFromMcpProject(options, new File(home), vibeLegacyMcpEndpoint(studioMcpEndpoint));
      // Flow by c8o (flowCliMode), whose home the Flow pack leaves without the Flow MCP server, or its removal; each
      // sync keeps the skills and the section of the other
      studioReport = syncVibeFlowCli(options, new File(home), studioMcpEndpoint, studioReport);
      studioReport = syncVibeFlowPack(options, new File(home), studioMcpEndpoint, studioReport);
      // the Legacy c8o of a yaml conversation (legacyCliMode), or its removal
      studioReport = syncVibeLegacyCli(options, new File(home), studioMcpEndpoint, studioReport);
      // the conversation's edit profile, after both: it narrows what they allow
      return syncVibeBashShell(options, new File(home), syncVibeEditProfile(options, new File(home), studioReport));
    }
    report.attempted = true;
    try {
      var homeDir = new File(home);
      ensureDirectory(homeDir);
      // SKILL.md and its drawers (writeNoCodeSkillFolder); vibeToolPolicyTables lets a confined read_file reach them
      var noCodeSkill = managedSkillContent(options, profile, resolveMcpEndpoint(options));
      var noCodeWrite = writeNoCodeSkillFolder(new File(new File(homeDir, "skills"), "convertigo-nocode"), noCodeSkill, false, report);
      report.skillStatus = noCodeWrite.status;
      report.skillPath = noCodeWrite.path;
      writeTextFile(new File(homeDir, "AGENTS.md"), agentSkillInstructions(provider, profile, options));
      report.generated.push("AGENTS.md");
      report.message = "Convertigo NoCode skills synchronized";
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to synchronize Convertigo MCP skills";
    }
    return report;
  }

  function appendCodexConvertigoMcpConfig(configFile, mcpEndpoint, options) {
    var endpoint = trim(mcpEndpoint) || resolveMcpEndpoint(options || {});
    var text = configFile.exists() ? readTextFile(configFile) : "";
    if (!text.length) {
      text = [
        "# Generated by lib_ConvertigoAgentBridge.",
        'preferred_auth_method = "chat"',
        ""
      ].join("\n");
    }
    var patched = patchCodexMcpConfigText(text, endpoint, options || {}, configFile.getParentFile());
    if (patched.status === "unchanged") {
      return false;
    }
    writeTextFile(configFile, patched.text);
    return true;
  }

  function managedMcpServerName(options) {
    return agentCapabilityProfile(options || {}).mcpServerName;
  }

  function copyCodexUserFileIfMissing(sourceDir, targetDir, filename, report) {
    var source = new File(sourceDir, filename);
    if (!source.isFile()) {
      return;
    }
    var target = new File(targetDir, filename);
    if (target.exists()) {
      report.reused.push(filename);
      return;
    }
    writeTextFile(target, readTextFile(source));
    report.copied.push(filename);
  }

  function syncAgentUserFile(sourceDir, targetDir, filename, report, force) {
    var source = new File(sourceDir, filename);
    if (!source.isFile()) {
      return;
    }
    var target = new File(targetDir, filename);
    try {
      if (filePath(source) === filePath(target)) {
        report.reused.push(filename);
        return;
      }
    } catch (_ignoreSameCodexFile) {}
    if (target.exists()) {
      try {
        if (sha256File(source) === sha256File(target)) {
          report.reused.push(filename);
          return;
        }
      } catch (_ignoreCodexHash) {}
      if (force !== true) {
        try {
          if (Number(source.lastModified()) <= Number(target.lastModified())) {
            report.reused.push(filename);
            return;
          }
        } catch (_ignoreCodexTimestamp) {}
      }
      copyFileBinary(source, target);
      if (!report.refreshed) {
        report.refreshed = [];
      }
      report.refreshed.push(filename);
      return;
    }
    copyFileBinary(source, target);
    report.copied.push(filename);
  }

  function newestAgentUserFile(directories, filename) {
    var selected = null;
    for (var i = 0; directories && i < directories.length; i++) {
      var candidate = new File(directories[i], filename);
      if (!candidate.isFile()) {
        continue;
      }
      if (selected === null || Number(candidate.lastModified()) > Number(selected.lastModified())) {
        selected = candidate;
      }
    }
    return selected;
  }

  function syncNewestAgentUserFile(sourceDirs, targetDir, filename, report) {
    var source = newestAgentUserFile(sourceDirs, filename);
    if (source === null) {
      return;
    }
    syncAgentUserFile(source.getParentFile(), targetDir, filename, report);
  }

  function newestUsableCodexAuthFile(directories) {
    var selected = null;
    for (var i = 0; directories && i < directories.length; i++) {
      var candidate = new File(directories[i], "auth.json");
      var state = codexAuthFileState(candidate);
      if (!state.exists || state.expired) {
        continue;
      }
      if (selected === null || Number(candidate.lastModified()) > Number(selected.lastModified())) {
        selected = candidate;
      }
    }
    return selected;
  }

  function syncCodexAuthenticationFile(sourceDirs, targetDir, report) {
    var source = newestUsableCodexAuthFile(sourceDirs);
    if (source === null) {
      // An expired login in the user's home cannot repair the managed home.
      return;
    }
    var targetState = codexAuthFileState(new File(targetDir, "auth.json"));
    syncAgentUserFile(source.getParentFile(), targetDir, "auth.json", report, targetState.exists && targetState.expired);
    report.authenticationSource = filePath(source.getParentFile());
    report.authenticationImported = !targetState.exists || targetState.expired;
  }

  function codexCredentialSourceDirs(options, homeDir) {
    options = options || {};
    var sources = [];
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "codex"), workspaceRoot);
    var userHome = resolveCodexHome({
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      codexHomeScope: "user",
      userId: trim(options.userId) || contextUserId()
    }, installDir);
    if (trim(userHome.path).length && filePath(new File(userHome.path)) !== filePath(homeDir)) {
      sources.push(new File(userHome.path));
    }
    sources.push(new File(String(System.getProperty("user.home")), ".codex"));
    return sources;
  }

  function bootstrapCodexHome(options, homePath, mcpEndpoint) {
    var report = {
      attempted: false,
      ok: true,
      home: trim(homePath),
      copied: [],
      reused: [],
      refreshed: [],
      generated: [],
      authenticationSource: "",
      authenticationImported: false,
      message: "",
      error: ""
    };
    if (!report.home.length) {
      report.message = "Default CODEX_HOME selected; bootstrap skipped";
      return report;
    }
    report.attempted = true;
    try {
      var homeDir = new File(report.home);
      migrateLegacyHiddenCodexHome(homeDir, report);
      ensureDirectory(homeDir);
      var credentialSources = codexCredentialSourceDirs(options, homeDir);
      syncCodexAuthenticationFile(credentialSources, homeDir, report);
      syncNewestAgentUserFile(credentialSources, homeDir, "auth.json.api", report);
      syncNewestAgentUserFile(credentialSources, homeDir, "installation_id", report);
      var configFile = new File(homeDir, "config.toml");
      var capabilityProfile = agentCapabilityProfile(options || {});
      if (capabilityProfile.id === "nocode") {
        if (appendCodexConvertigoMcpConfig(configFile, mcpEndpoint, options)) {
          report.generated.push("config.toml");
        } else {
          report.reused.push("config.toml");
        }
        report.message = "Scoped NoCode CODEX_HOME bootstrapped";
      } else {
        var generalistOptions = copyOptionsWithProfile(options, "generalist");
        var generalistChanged = appendCodexConvertigoMcpConfig(configFile, generalistOptions.mcpEndpoint, generalistOptions);
        var flowChanged = false;
        if (flowCapabilityAvailable()) {
          var flowOptions = copyOptionsWithProfile(options, "flow");
          flowChanged = appendCodexConvertigoMcpConfig(configFile, flowOptions.mcpEndpoint, flowOptions);
        }
        if (generalistChanged || flowChanged) {
          report.generated.push("config.toml");
        } else {
          report.reused.push("config.toml");
        }
        report.message = flowCapabilityAvailable()
          ? "Scoped Studio CODEX_HOME bootstrapped with Legacy and Flow MCP servers"
          : "Scoped Studio CODEX_HOME bootstrapped";
      }
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to bootstrap scoped CODEX_HOME";
    }
    return report;
  }

  function vibeCredentialSourceDirs(options, homeDir) {
    options = options || {};
    var sources = [];
    var gateway = isConvertigoGatewayProfile(options);
    try {
      var workspaceRoot = resolveWorkspaceRoot(options);
      var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "vibe"), workspaceRoot);
      var userHome = resolveVibeHome({
        vibeHomeScope: "user",
        vibeProfile: resolveVibeProfile(options),
        userId: trim(options.userId) || contextUserId()
      }, installDir);
      if (trim(userHome.path).length && filePath(new File(userHome.path)) !== filePath(homeDir)) {
        sources.push(new File(userHome.path));
      }
    } catch (_ignoreVibeUserHome) {}
    if (!gateway) {
      sources.push(new File(String(System.getProperty("user.home")), ".vibe"));
    }
    return sources;
  }

  function bootstrapVibeHome(homePath, options) {
    var report = {
      attempted: false,
      ok: true,
      home: trim(homePath),
      copied: [],
      reused: [],
      refreshed: [],
      message: "",
      error: ""
    };
    if (!report.home.length) {
      report.message = "Default VIBE_HOME selected; bootstrap skipped";
      return report;
    }
    report.attempted = true;
    try {
      var homeDir = new File(report.home);
      ensureDirectory(homeDir);
      syncNewestAgentUserFile(vibeCredentialSourceDirs(options, homeDir), homeDir, ".env", report);
      if (userGatewayKeysOn(options)) {
        // the user's key reaches the process environment only (applyUserGatewayKey)
        report.gatewayKey = scrubGatewayKeyFromEnvFile(new File(homeDir, ".env")) ? "user_key_scrubbed" : "user_key";
      } else if (isConvertigoGatewayProfile(options)) {
        report.gatewayKey = syncConvertigoGatewayKey(options, homeDir, report).reason;
      }
      report.message = "Scoped VIBE_HOME credentials synchronized";
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to bootstrap scoped VIBE_HOME";
    }
    return report;
  }

  function readEnvFile(file) {
    var result = {
      path: filePath(file),
      exists: file.exists(),
      keys: [],
      values: {}
    };
    if (!result.exists) {
      return result;
    }
    var lines = readTextFile(file).split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      var line = trim(lines[i]);
      if (!line.length || line.indexOf("#") === 0) {
        continue;
      }
      if (line.indexOf("export ") === 0) {
        line = trim(line.substring(7));
      }
      var eq = line.indexOf("=");
      if (eq <= 0) {
        continue;
      }
      var key = trim(line.substring(0, eq));
      var value = trim(line.substring(eq + 1));
      if ((value.indexOf('"') === 0 && value.lastIndexOf('"') === value.length - 1) ||
          (value.indexOf("'") === 0 && value.lastIndexOf("'") === value.length - 1)) {
        value = value.substring(1, value.length - 1);
      }
      if (key.length) {
        result.values[key] = value;
        result.keys.push(key);
      }
    }
    result.keys.sort();
    return result;
  }

  function environmentHasValue(name) {
    try {
      return trim(System.getenv(name)).length > 0;
    } catch (_ignoreEnvironmentValue) {
      return false;
    }
  }

  function fileHasContent(file) {
    try {
      return file !== null && file.isFile() && Number(file.length()) > 2;
    } catch (_ignoreFileContent) {
      return false;
    }
  }

  function authenticationInfo(configured, method, action, status) {
    return {
      configured: configured === true,
      status: trim(status) || (configured === true ? "configured" : "missing"),
      method: configured === true ? String(method || "configured") : "",
      action: configured === true ? "" : String(action || "")
    };
  }

  function decodeJwtPayload(token) {
    try {
      var parts = trim(token).split(".");
      if (parts.length < 2) {
        return null;
      }
      var bytes = Base64.getUrlDecoder().decode(String(parts[1]));
      return parseJsonSafe(String(new Packages.java.lang.String(bytes, StandardCharsets.UTF_8)), null);
    } catch (_ignoreJwtPayload) {
      return null;
    }
  }

  function codexAuthFileState(file) {
    if (!fileHasContent(file)) {
      return { exists: false, expired: false, expiresAt: 0, updatedAt: 0 };
    }
    var parsed = readJsonFile(file) || {};
    var tokens = parsed.tokens || {};
    var payload = decodeJwtPayload(tokens.access_token);
    var expiresAt = payload && Number(payload.exp) > 0 ? Number(payload.exp) * 1000 : 0;
    return {
      exists: true,
      expired: expiresAt > 0 && expiresAt <= now() + 60000,
      expiresAt: expiresAt,
      updatedAt: Number(file.lastModified() || 0),
      hasRefreshToken: trim(tokens.refresh_token).length > 0
    };
  }

  function inspectCodexAuthentication(codexHome) {
    if (environmentHasValue("OPENAI_API_KEY")) {
      return authenticationInfo(true, "environment", "");
    }
    var homes = [];
    if (trim(codexHome).length) {
      homes.push(new File(trim(codexHome)));
    }
    homes.push(new File(String(System.getProperty("user.home")), ".codex"));
    var firstExpired = null;
    var seenHomes = {};
    for (var i = 0; i < homes.length; i++) {
      var homePath = filePath(homes[i]);
      if (seenHomes[homePath]) {
        continue;
      }
      seenHomes[homePath] = true;
      var scoped = i === 0 && trim(codexHome).length > 0;
      var chatAuth = codexAuthFileState(new File(homes[i], "auth.json"));
      if (chatAuth.exists) {
        if (chatAuth.expired) {
          var expired = authenticationInfo(false, "", "codex_login", "expired");
          expired.expiresAt = chatAuth.expiresAt;
          expired.hasRefreshToken = chatAuth.hasRefreshToken === true;
          expired.home = homePath;
          expired.updatedAt = chatAuth.updatedAt;
          if (firstExpired === null) {
            firstExpired = expired;
          }
          continue;
        }
        var chat = authenticationInfo(true, scoped ? "scoped_home" : "user_home", "");
        chat.home = homePath;
        chat.expiresAt = chatAuth.expiresAt;
        chat.updatedAt = chatAuth.updatedAt;
        return chat;
      }
      if (fileHasContent(new File(homes[i], "auth.json.api"))) {
        var api = authenticationInfo(true, scoped ? "scoped_home" : "user_home", "");
        api.home = homePath;
        return api;
      }
    }
    return firstExpired !== null ? firstExpired : authenticationInfo(false, "", "codex_login");
  }

  function codexDoctorAuthentication(options, codexHome, commandPath, forceCheck) {
    var authentication = inspectCodexAuthentication(codexHome);
    if ((authentication.status !== "expired" && forceCheck !== true) || !trim(commandPath).length) {
      return authentication;
    }
    var probeHome = trim(authentication.home) || trim(codexHome);
    var probe = runCommandCaptured([trim(commandPath), "doctor", "--json"], {
      timeoutMs: intValue(options && options.codexAuthCheckTimeoutMs, 20000, 3000, 60000),
      env: codexRuntimeEnv(options || {}, probeHome)
    });
    var output = String((probe.stdout || "") + "\n" + (probe.stderr || ""));
    var lower = output.toLowerCase();
    var refreshed = inspectCodexAuthentication(codexHome);
    var authFailure = lower.indexOf("failed to refresh token") >= 0 ||
      lower.indexOf("please log out and sign in again") >= 0 ||
      lower.indexOf("authentication expired") >= 0 ||
      lower.indexOf("invalid_grant") >= 0 || codexExpiredResponse(lower);
    if (authFailure) {
      authentication.checked = true;
      authentication.checkMethod = "doctor";
      return rejectCodexAuthentication(authentication);
    }
    var report = parseJsonSafe(probe.stdout, null);
    var checks = report && report.checks ? report.checks : {};
    var credentials = checks["auth.credentials"] || {};
    var providerReachability = checks["network.provider_reachability"] || {};
    var credentialsOk = trim(credentials.status).toLowerCase() === "ok";
    var providerOk = trim(providerReachability.status).toLowerCase() === "ok";
    if (refreshed.configured === true && (forceCheck !== true || (credentialsOk && providerOk))) {
      refreshed.checked = true;
      refreshed.checkMethod = "doctor";
      return refreshed;
    }
    var websocket = checks["network.websocket_reachability"] || {};
    if (credentialsOk && (providerOk || trim(websocket.status).toLowerCase() === "ok")) {
      authentication = authenticationInfo(true, "scoped_home", "");
      authentication.checked = true;
      authentication.checkMethod = "doctor";
      return authentication;
    }
    authentication.checked = true;
    authentication.checkMethod = "doctor";
    authentication.configured = false;
    authentication.method = "";
    authentication.action = "codex_login";
    authentication.status = probe.error === "timeout" ? "check_timeout" : (authentication.status === "expired" ? "expired" : "invalid");
    return authentication;
  }

  function codexExpiredResponse(text) {
    return /provided authentication token is expired|refresh_token_expired|refresh_token_reused|refresh_token_revoked|invalid_grant/i.test(String(text || ""));
  }

  function rejectCodexAuthentication(authentication) {
    authentication.configured = false;
    authentication.status = "expired";
    authentication.method = "";
    authentication.action = "codex_login";
    return authentication;
  }

  function codexAppServerAuthenticationProbe(options, codexHome, commandPath) {
    var startedAt = now();
    var timeoutMs = settingsProbeTimeout(intValue(options && options.codexAuthCheckTimeoutMs, 20000, 3000, 60000));
    var result = {
      checked: true,
      valid: false,
      unauthorized: false,
      error: "",
      durationMs: 0
    };
    var process = null;
    var writer = null;
    var reader = null;
    var errFile = null;
    var transcript = "";
    try {
      errFile = File.createTempFile("c8o-codex-auth-probe-", ".log");
      var pb = new ProcessBuilder(toJavaList([trim(commandPath), "app-server", "--listen", "stdio://"]));
      envObjectToMap(pb.environment(), codexRuntimeEnv(options || {}, codexHome));
      applyEngineProxyEnvironment(pb.environment(), "https://chatgpt.com");
      pb.redirectError(errFile);
      process = pb.start();
      writer = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
      reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
      var send = function (message) {
        writer.write(JSON.stringify(message));
        writer.newLine();
        writer.flush();
      };
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "lib_ConvertigoAgentBridge", version: "0.1.0" }, capabilities: null } });
      var initialized = false;
      var deadline = startedAt + timeoutMs;
      var buffer = "";
      while (now() < deadline && processAlive(process)) {
        if (!reader.ready()) {
          Thread.sleep(25);
          continue;
        }
        // ready() only promises one character. A partial JSON line must not defeat the deadline.
        var character = reader.read();
        if (character < 0) break;
        if (character !== 10) {
          buffer += String.fromCharCode(character);
          continue;
        }
        var line = buffer;
        buffer = "";
        transcript += line + "\n";
        var message = parseJsonSafe(line, null);
        if (message === null) {
          continue;
        }
        if (!initialized && String(message.id) === "1") {
          if (message.error) {
            result.error = trim(message.error.message || JSON.stringify(message.error));
            break;
          }
          initialized = true;
          send({ method: "initialized" });
          send({ id: 2, method: "account/rateLimits/read" });
          continue;
        }
        if (initialized && String(message.id) === "2") {
          if (message.error) {
            result.error = trim(message.error.message || JSON.stringify(message.error));
          } else {
            result.valid = true;
          }
          break;
        }
      }
      if (!result.valid && !result.error.length) {
        result.error = now() >= deadline ? "timeout" : "Codex authentication probe ended without a response";
      }
    } catch (e) {
      result.error = String(e);
    } finally {
      try { if (process !== null && processAlive(process)) { process.destroyForcibly(); } } catch (_ignoreAuthProbeDestroy) {}
      try { if (writer !== null) { writer.close(); } } catch (_ignoreAuthProbeWriterClose) {}
      try { if (reader !== null) { reader.close(); } } catch (_ignoreAuthProbeReaderClose) {}
      try {
        if (errFile !== null && errFile.isFile()) {
          transcript += "\n" + readTextFile(errFile);
        }
      } catch (_ignoreAuthProbeStderr) {}
      try { if (errFile !== null) { Files.deleteIfExists(errFile.toPath()); } } catch (_ignoreAuthProbeDelete) {}
    }
    var lower = String(transcript + "\n" + result.error).toLowerCase();
    result.unauthorized = !result.valid && (lower.indexOf("401 unauthorized") >= 0 ||
      lower.indexOf("refresh token was revoked") >= 0 ||
      lower.indexOf("please log out and sign in again") >= 0 || codexExpiredResponse(lower));
    if (!result.valid && result.error !== "timeout") {
      result.error = result.unauthorized ? "Codex authentication is expired" : "Codex authentication check failed";
    }
    result.durationMs = now() - startedAt;
    return result;
  }

  function codexRateLimitsAuthentication(options, codexHome, commandPath, authentication, forceCheck) {
    var refreshable = authentication.status === "expired" && authentication.hasRefreshToken === true;
    if (authentication.configured !== true && !refreshable) return authentication;
    var authHome = trim(authentication.home) || trim(codexHome);
    var workspaceRoot = resolveWorkspaceRoot(options);
    var cacheKey = "codex-auth:" + hashShort(authHome + ":" + String(authentication.updatedAt || 0));
    var probe = readCachedRuntimeUpdate(cacheKey, workspaceRoot);
    var rejected = probe && (probe.unauthorized === true || (probe.valid !== true && codexExpiredResponse(probe.error)));
    if (trim(commandPath).length && !rejected) {
      // A transport failure can recover without a new login. Retry at the next full check.
      var retry = probe !== null && probe.valid !== true;
      var cacheOptions = {
        updateCheckCacheMs: intValue(options.codexAuthCheckCacheMs, DEFAULT_RUNTIME_UPDATE_CACHE_MS, 60000, 86400000),
        refreshUpdateCheck: retry || forceCheck === true || boolValue(options.refreshCodexAuthCheck, false) || boolValue(options.refreshUpdateCheck, false)
      };
      probe = cachedRuntimeUpdate(cacheKey, cacheOptions, workspaceRoot, function () {
        return codexAppServerAuthenticationProbe(options, authHome, commandPath);
      });
    }
    if (probe === null) {
      return authentication;
    }
    authentication.checked = true;
    authentication.checkMethod = "app-server-rate-limits";
    // Older cache entries may have stored the expiry message without setting unauthorized.
    if (probe.unauthorized === true || (probe.valid !== true && codexExpiredResponse(probe.error))) {
      authentication.check = { checked: true, valid: false, unauthorized: true, durationMs: probe.durationMs, cached: probe.cached === true };
      return rejectCodexAuthentication(authentication);
    }
    if (refreshable && probe.valid === true && !probe.cached) {
      var refreshed = inspectCodexAuthentication(codexHome);
      if (refreshed.configured === true) {
        authentication = refreshed;
        authentication.checked = true;
        authentication.checkMethod = "app-server-rate-limits";
      }
    }
    authentication.check = { checked: true, valid: probe.valid === true, unauthorized: false,
      timedOut: probe.error === "timeout", durationMs: probe.durationMs, cached: probe.cached === true };
    return authentication;
  }

  function verifiedCodexAuthentication(options, codexHome, commandPath, forceCheck) {
    options = options || {};
    var authentication = codexDoctorAuthentication(options, codexHome, commandPath, forceCheck);
    if (!trim(commandPath).length) {
      return authentication;
    }
    return codexRateLimitsAuthentication(options, codexHome, commandPath, authentication, forceCheck);
  }

  function vibeEnvHasKey(file, name) {
    try {
      var parsed = readEnvFile(file);
      return trim(parsed.values[name]).length > 0;
    } catch (_ignoreVibeEnv) {
      return false;
    }
  }

  function vibeEnvHasApiKey(file) {
    return vibeEnvHasKey(file, "MISTRAL_API_KEY");
  }

  function writeEnvFileValue(file, name, value) {
    var lines = [];
    try {
      if (file.isFile()) {
        lines = readTextFile(file).split(/\r?\n/);
      }
    } catch (_ignoreEnvRead) {}
    var out = [];
    var replaced = false;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var body = trim(line);
      if (body.indexOf("export ") === 0) {
        body = trim(body.substring(7));
      }
      if (body.indexOf(name + "=") === 0) {
        if (!replaced) {
          out.push(name + "=" + value);
          replaced = true;
        }
        continue;
      }
      if (line.length || i < lines.length - 1) {
        out.push(line);
      }
    }
    if (!replaced) {
      out.push(name + "=" + value);
    }
    ensureDirectory(file.getParentFile());
    writeTextFile(file, out.join("\n").replace(/\n*$/, "") + "\n");
    try {
      file.setReadable(false, false);
      file.setReadable(true, true);
      file.setWritable(false, false);
      file.setWritable(true, true);
    } catch (_ignoreEnvPermissions) {}
  }

  function rejectedGatewayKeyAuthentication(options) {
    // A key is present but the gateway answered 401/403: say so, or the user keeps looking for
    // a missing key while a wrong one is silently sent.
    var info = authenticationInfo(false, "", "convertigo_key");
    info.status = "rejected";
    if (configuredGatewayApiKey().set) {
      info.keySource = "server_symbol";
      info.message = "The Convertigo gateway rejected the agent key. Set a valid key in the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + " (Convertigo console).";
    } else {
      info.message = "The Convertigo gateway rejected the agent key. Replace the first line of " + filePath(convertigoGatewayKeyFile(options)) + " with a valid key, or set it in the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + ".";
    }
    return info;
  }

  // The gateway's /models answered through the network, not from the gateway (convertigoGatewayBlocked): a proxy or a
  // firewall in front of it. The key was not checked: the panel says what to check instead of a refused key. The status
  // and the gateway's host only, never a header, a body or the url.
  function blockedGatewayAuthentication(options) {
    var blocked = convertigoGatewayBlocked || { status: 403, host: convertigoGatewayHost(options) };
    var info = authenticationInfo(false, "", "convertigo_network", "blocked");
    info.httpStatus = blocked.status;
    info.gatewayHost = blocked.host;
    info.message = convertigoGatewayBlockedMessage(blocked.status, blocked.host);
    return info;
  }

  function inspectVibeAuthentication(vibeHome, profile, options) {
    if (profile === "convertigo" && options && userGatewayKeysOn(options)) {
      // per-user keys: the Assistant brings the user's key at each start; a settings read without one is managed
      if (!userGatewayKeyHandle(options).length) {
        return authenticationInfo(true, "user_key", "", "managed");
      }
      return userGatewayCredential(options).reason === "ok"
        ? authenticationInfo(true, "user_key", "")
        : authenticationInfo(false, "", "tigo_user_key", "user_key_unavailable");
    }
    if (profile === "convertigo") {
      // the server's symbol, when set, decides: every home takes its key at the next start
      var symbolKey = configuredGatewayApiKey();
      if (symbolKey.set) {
        return symbolKey.key.length ? authenticationInfo(true, "server_symbol", "") : authenticationInfo(false, "", "convertigo_key");
      }
      if (environmentHasValue(CONVERTIGO_LLM_API_KEY_ENV)) {
        return authenticationInfo(true, "environment", "");
      }
      if (trim(vibeHome).length && vibeEnvHasKey(new File(trim(vibeHome), ".env"), CONVERTIGO_LLM_API_KEY_ENV)) {
        return authenticationInfo(true, "scoped_home", "");
      }
      if (readConvertigoGatewayKeyFile(null).length) {
        return authenticationInfo(true, "key_file", "");
      }
      return authenticationInfo(false, "", "convertigo_key");
    }
    if (environmentHasValue("MISTRAL_API_KEY")) {
      return authenticationInfo(true, "environment", "");
    }
    if (trim(vibeHome).length && vibeEnvHasApiKey(new File(trim(vibeHome), ".env"))) {
      return authenticationInfo(true, "scoped_home", "");
    }
    var userEnv = new File(new File(String(System.getProperty("user.home")), ".vibe"), ".env");
    if (vibeEnvHasApiKey(userEnv)) {
      return authenticationInfo(true, "user_home", "");
    }
    if (vibeKeychainHasApiKey()) {
      return authenticationInfo(true, "keychain", "");
    }
    return authenticationInfo(false, "", "vibe_login");
  }

  var VIBE_KEYCHAIN_SERVICE = "ai.mistral.vibe";

  function vibeKeychainHasApiKey() {
    // Vibe itself stores the key in the macOS Keychain when `vibe --setup` is used on the workstation.
    if (!isMacOsHost()) {
      return false;
    }
    try {
      var probe = runCommand(["/usr/bin/security", "find-generic-password", "-s", VIBE_KEYCHAIN_SERVICE, "-a", "MISTRAL_API_KEY"], { timeoutMs: 8000 });
      return probe.ok === true;
    } catch (_ignoreVibeKeychain) {
      return false;
    }
  }

  function projectWorkspaceRoot(projectName) {
    var name = trim(projectName);
    if (!name.length) {
      return "";
    }
    try {
      var project = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.getProjectByName(name);
      if (project && project.getDirFile) {
        var workspace = workspaceRootFromProjectDir(project.getDirFile());
        if (workspace.length) {
          return workspace;
        }
      }
    } catch (_ignoreTargetProjectDir) {}
    try {
      var project2 = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.getProjectByName(name);
      if (project2 && project2.getDirPath) {
        var workspace2 = workspaceRootFromProjectDir(project2.getDirPath());
        if (workspace2.length) {
          return workspace2;
        }
      }
    } catch (_ignoreTargetProjectPath) {}
    return "";
  }

  function defaultWorkspaceRoot(projectName) {
    var engineWorkspace = engineWorkspaceRoot();
    if (engineWorkspace.length) {
      return engineWorkspace;
    }
    var targetWorkspace = projectWorkspaceRoot(projectName);
    if (targetWorkspace.length) {
      return targetWorkspace;
    }
    try {
      if (context && context.project && context.project.getDirFile) {
        var contextWorkspace = workspaceRootFromProjectDir(context.project.getDirFile());
        if (contextWorkspace.length) {
          return contextWorkspace;
        }
      }
    } catch (_ignoreProjectDir) {}
    try {
      if (context && context.project && context.project.getDirPath) {
        var contextWorkspace2 = workspaceRootFromProjectDir(context.project.getDirPath());
        if (contextWorkspace2.length) {
          return contextWorkspace2;
        }
      }
    } catch (_ignoreProjectPath) {}
    return filePath(new File(System.getProperty("user.home"), "convertigo"));
  }

  function workspaceProjectName(options) {
    options = options || {};
    return trim(options.projectId || options.projectName || options.targetProject || options.primaryProject);
  }

  function resolveWorkspaceRoot(options) {
    options = options || {};
    var explicit = trim(options.workspaceRoot);
    if (explicit.length) {
      return normalizeWorkspaceRootPath(explicit);
    }
    return defaultWorkspaceRoot(workspaceProjectName(options));
  }

  function normalizeDirectory(value, fallback, baseDir) {
    var text = trim(value);
    if (!text.length) {
      text = fallback;
    }
    var file = new File(text);
    if (!file.isAbsolute()) {
      file = new File(trim(baseDir) || trim(fallback), text);
    }
    return filePath(file);
  }

  // The projects folder of the engine (Engine.PROJECTS_PATH, the Eclipse workspace of a Studio), or "".
  function engineProjectsPath() {
    try {
      var path = trim(Packages.com.twinsoft.convertigo.engine.Engine.PROJECTS_PATH);
      if (path.length && new File(path).isDirectory()) {
        return filePath(new File(path));
      }
    } catch (_ignoreProjectsPath) {}
    return "";
  }

  // The folder an agent process works in: the folder of the selected project (projectDirectoryByName: the engine knows
  // it, a project imported from Git included, whose place Eclipse records in
  // .metadata/.plugins/org.eclipse.core.resources/.projects/<name>/.location), else the projects folder of the engine.
  // A folder the caller gives, other than the workspace root, is kept. The workspace root (the Studio's own folder)
  // stays the base of the agent's temporary folders (entry.cwd).
  function agentWorkingDirectory(options, workspaceRoot) {
    options = options || {};
    var given = normalizeDirectory(options.cwd, workspaceRoot, workspaceRoot);
    if (trim(options.cwd).length && given !== normalizeDirectory("", workspaceRoot, workspaceRoot)) {
      return given;
    }
    var project = resolveProjectIdOption(options);
    var dir = project.length ? projectDirectoryByName(project) : null;
    if (dir !== null && dir.isDirectory()) {
      return filePath(dir);
    }
    var projects = engineProjectsPath();
    return projects.length ? projects : given;
  }

  function normalizeScope(value) {
    var scope = trim(value).toLowerCase();
    if (!scope.length) {
      return "shared";
    }
    if (scope === "conv" || scope === "chat" || scope === "thread") {
      return "conversation";
    }
    if (scope === "global" || scope === "studio") {
      return "shared";
    }
    if (scope === "explicit" || scope === "shared" || scope === "user" || scope === "conversation") {
      return scope;
    }
    return "shared";
  }

  function normalizeCodexHomeScope(value) {
    var scope = trim(value).toLowerCase();
    if (!scope.length) {
      return "user";
    }
    if (scope === "none" || scope === "user-home" || scope === "user_home" || scope === "home") {
      return "default";
    }
    if (scope === "conv" || scope === "chat" || scope === "thread") {
      return "conversation";
    }
    if (scope === "global" || scope === "studio") {
      return "shared";
    }
    if (scope === "explicit" || scope === "default" || scope === "shared" || scope === "user" || scope === "conversation") {
      return scope;
    }
    return "user";
  }

  function normalizeProvider(value) {
    var provider = trim(value).toLowerCase();
    if (provider === "codex-cli" || provider === "openai-codex") {
      return "codex";
    }
    if (provider === "mistral-vibe" || provider === "vibe-acp") {
      return "vibe";
    }
    if (provider === "claude-code" || provider === "anthropic-claude" || provider === "anthropic" || provider === "claude-cli") {
      return "claude";
    }
    return provider.length ? provider.replace(/[^a-z0-9_.-]/g, "_") : "vibe";
  }

  function providerLabel(value) {
    var provider = normalizeProvider(value);
    if (provider === "codex") {
      return "Codex";
    }
    if (provider === "vibe") {
      return "Vibe";
    }
    if (provider === "claude") {
      return "Claude";
    }
    return provider;
  }

  function stableId(prefix, value) {
    var text = trim(value) || "default";
    var uuid = UUID.nameUUIDFromBytes(new java.lang.String(text).getBytes(StandardCharsets.UTF_8));
    // Keep all 128 UUID bits, with a case-insensitive filesystem-safe alphabet.
    // Conversation IDs in protocol/state remain unchanged; only directory names shrink.
    if (String(prefix) === "conversation" && isWindows()) {
      return compactUuidDirectoryName(String(uuid));
    }
    return String(prefix) + "-" + String(uuid);
  }

  function compactUuidDirectoryName(uuid) {
    var hex = String(uuid).replace(/-/g, "").toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) { throw new Error("Invalid conversation directory UUID"); }
    var alphabet = "abcdefghijklmnopqrstuvwxyz234567";
    var bits = 0, value = 0, out = "";
    for (var i = 0; i < hex.length; i++) {
      value = (value << 4) | parseInt(hex.charAt(i), 16);
      bits += 4;
      while (bits >= 5) { bits -= 5; out += alphabet.charAt((value >> bits) & 31); }
      value &= (1 << bits) - 1;
    }
    if (bits) { out += alphabet.charAt((value << (5 - bits)) & 31); }
    return out;
  }

  function hashShort(value) {
    var md = MessageDigest.getInstance("SHA-256");
    var bytes = md.digest(new java.lang.String(String(value || "")).getBytes(StandardCharsets.UTF_8));
    var out = "";
    for (var i = 0; i < bytes.length; i++) {
      var n = Number(bytes[i]);
      if (n < 0) {
        n += 256;
      }
      if (n < 16) {
        out += "0";
      }
      out += n.toString(16);
    }
    return out.substring(0, 16);
  }

  function safePathPart(value) {
    var text = String(value || "").replace(/[^A-Za-z0-9_.-]/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
    return text.length ? text : "_";
  }

  function userPathSlug(value) {
    var text = trim(value);
    if (!text.length || text.toLowerCase() === "studio") {
      return "studio";
    }
    var readable = safePathPart(text.toLowerCase());
    if (!readable.length || readable === "_") {
      readable = "user";
    }
    if (readable.length > 80) {
      readable = readable.substring(0, 80).replace(/[_.-]+$/g, "");
    }
    return readable + "--" + hashShort(text);
  }

  function getSessionAttribute(name) {
    try {
      if (context && context.httpSession) {
        var value = context.httpSession.getAttribute(name);
        if (value !== null && typeof value !== "undefined") {
          return String(value);
        }
      }
    } catch (_ignoreSessionAttr) {}
    return "";
  }

  function setSessionAttribute(name, value) {
    try {
      if (context && context.httpSession) {
        context.httpSession.setAttribute(name, String(value));
      }
    } catch (_ignoreSessionAttrSet) {}
  }

  function contextUserId() {
    try {
      if (context && typeof context.getAuthenticatedUser === "function") {
        var authenticated = context.getAuthenticatedUser();
        if (authenticated !== null && typeof authenticated !== "undefined" && trim(authenticated).length) {
          return String(authenticated);
        }
      }
    } catch (_ignoreGetAuthenticatedUser) {}
    try {
      if (context && typeof context.authenticatedUser !== "undefined" && trim(context.authenticatedUser).length) {
        return String(context.authenticatedUser);
      }
    } catch (_ignoreAuthenticatedUser) {}
    return trim(getSessionAttribute("authenticatedUser") || getSessionAttribute("user") || getSessionAttribute("username"));
  }

  function resolveConversationIdOption(options) {
    var id = trim(options.conversationId);
    if (id.length) {
      setSessionAttribute(SESSION_CONVERSATION_ATTR, id);
      return id;
    }
    var stored = getSessionAttribute(SESSION_CONVERSATION_ATTR);
    if (stored.length) {
      return stored;
    }
    id = "conversation-" + String(UUID.randomUUID());
    setSessionAttribute(SESSION_CONVERSATION_ATTR, id);
    return id;
  }

  function resolveProjectIdOption(options) {
    options = options || {};
    var id = trim(options.projectId || options.projectName || options.targetProject || options.primaryProject);
    if (id.length) {
      return id;
    }
    try {
      if (context && context.project && context.project.getName) {
        var contextProject = String(context.project.getName());
        if (!/^(lib_ConvertigoAgentBridge|lib_ConvertigoAssistant|lib_ConvertigoMCP)$/.test(contextProject)) {
          return contextProject;
        }
      }
    } catch (_ignoreProjectName) {}
    return "";
  }

  function appendProjectPath(basePath, id) {
    if (!trim(id).length) {
      return basePath;
    }
    return childPath(childPath(basePath, "projects"), stableId("project", id));
  }

  function resolveVibeHome(options, installDir) {
    options = options || {};
    var explicit = trim(options.vibeHome);
    if (explicit.length) {
      return {
        scope: "explicit",
        path: filePath(new File(explicit)),
        explicit: true,
        userId: trim(options.userId),
        conversationId: trim(options.conversationId),
        projectId: trim(options.projectId),
        error: ""
      };
    }

    var scope = normalizeScope(options.vibeHomeScope || options.homeScope || options.scope);
    var project = resolveProjectIdOption(options);
    if (scope === "shared") {
      return {
        scope: "shared",
        path: childPath(installDir, isConvertigoGatewayProfile(options) ? ".vibe-home-convertigo" : ".vibe-home"),
        explicit: false,
        userId: "",
        conversationId: "",
        projectId: project,
        error: ""
      };
    }

    var root = childPath(installDir, isConvertigoGatewayProfile(options) ? "homes-convertigo" : "homes");
    var user = trim(options.userId) || contextUserId();
    if (scope === "user") {
      if (!user.length) {
        return {
          scope: "user",
          path: "",
          explicit: false,
          userId: "",
          conversationId: "",
          projectId: project,
          error: "userId is required for user scoped VIBE_HOME"
        };
      }
      var userBase = childPath(childPath(root, "users"), userPathSlug(user));
      return {
        scope: "user",
        path: childPath(userBase, ".vibe-home"),
        explicit: false,
        userId: user,
        conversationId: "",
        projectId: project,
        error: ""
      };
    }

    var conv = resolveConversationIdOption(options);
    var convBase;
    if (isWindows()) {
      // Encode the full UUID derived from the owner/profile/conversation tuple.
      // Keep credential homes unchanged; only new managed conversation homes flatten.
      var identity = JSON.stringify([isConvertigoGatewayProfile(options) ? "convertigo" : "mistral", user, conv]);
      var token = compactUuidDirectoryName(stableId("home", identity).substring(5));
      return { scope: "conversation", path: childPath(childPath(installDir, "c"), token), explicit: false,
        userId: user, conversationId: conv, projectId: project, error: "" };
    }
    if (user.length) {
      convBase = childPath(childPath(root, "users"), userPathSlug(user));
      convBase = childPath(childPath(convBase, "conversations"), stableId("conversation", conv));
    } else {
      convBase = childPath(childPath(root, "conversations"), stableId("conversation", conv));
    }
    return {
      scope: "conversation",
      path: childPath(convBase, ".vibe-home"),
      explicit: false,
      userId: user,
      conversationId: conv,
      projectId: project,
      error: ""
    };
  }

  function resolveCodexHome(options, installDir) {
    options = options || {};
    var explicit = trim(options.codexHome || options.agentHome);
    if (explicit.length) {
      return {
        scope: "explicit",
        path: filePath(new File(explicit)),
        explicit: true,
        userId: trim(options.userId),
        conversationId: trim(options.conversationId),
        projectId: trim(options.projectId),
        error: ""
      };
    }

    var scopeOption = trim(options.codexHomeScope || options.homeScope || options.scope);
    if (!scopeOption.length && resolvePlaywrightMcpCdpEndpoint(options).length) {
      scopeOption = "conversation";
    }
    var scope = normalizeCodexHomeScope(scopeOption);
    var project = resolveProjectIdOption(options);
    if (scope === "default") {
      return {
        scope: "default",
        path: "",
        explicit: false,
        userId: "",
        conversationId: "",
        projectId: project,
        error: ""
      };
    }
    if (scope === "shared") {
      return {
        scope: "shared",
        path: childPath(installDir, "codex-home"),
        explicit: false,
        userId: "",
        conversationId: "",
        projectId: project,
        error: ""
      };
    }

    var root = childPath(installDir, "homes");
    var user = trim(options.userId) || contextUserId();
    if (scope === "user") {
      if (!user.length) {
        return {
          scope: "user",
          path: "",
          explicit: false,
          userId: "",
          conversationId: "",
          projectId: project,
          error: "userId is required for user scoped CODEX_HOME"
        };
      }
      var userBase = childPath(childPath(root, "users"), userPathSlug(user));
      return {
        scope: "user",
        path: childPath(userBase, "codex-home"),
        explicit: false,
        userId: user,
        conversationId: "",
        projectId: project,
        error: ""
      };
    }

    var conv = resolveConversationIdOption(options);
    var convBase;
    if (user.length) {
      convBase = childPath(childPath(root, "users"), userPathSlug(user));
      convBase = childPath(childPath(convBase, "conversations"), stableId("conversation", conv));
    } else {
      convBase = childPath(childPath(root, "conversations"), stableId("conversation", conv));
    }
    return {
      scope: "conversation",
      path: childPath(convBase, "codex-home"),
      explicit: false,
      userId: user,
      conversationId: conv,
      projectId: project,
      error: ""
    };
  }

  // The store of the last request this scope served. Once a request ends, the engine takes `context` and `server` out of
  // its scope ("context" is not defined): a thread of the Bridge that outlives it (a reader, a watchdog, the MCP
  // recovery that restarts Vibe within its turn) reads the store that request read, not a fallback registry of its own.
  var lastServerStore = null;

  function getServerStore() {
    try {
      if (context && context.server) {
        lastServerStore = context.server;
        return lastServerStore;
      }
    } catch (_ignoreContextServer) {}
    try {
      if (typeof server !== "undefined" && server) {
        lastServerStore = server;
        return lastServerStore;
      }
    } catch (_ignoreServer) {}
    return lastServerStore;
  }

  function getRegistry() {
    var store = getServerStore();
    if (store !== null) {
      var registry = store.get(REGISTRY_KEY);
      if (registry === null || typeof registry === "undefined") {
        registry = new ConcurrentHashMap();
        store.set(REGISTRY_KEY, registry);
      }
      return registry;
    }
    if (!C8O.agentBridge._fallbackRegistry) {
      C8O.agentBridge._fallbackRegistry = new ConcurrentHashMap();
    }
    return C8O.agentBridge._fallbackRegistry;
  }

  function getRuntimeUpdateCache() {
    var store = getServerStore();
    if (store !== null) {
      var cache = store.get(RUNTIME_UPDATE_CACHE_KEY);
      if (cache === null || typeof cache === "undefined") {
        cache = new ConcurrentHashMap();
        store.set(RUNTIME_UPDATE_CACHE_KEY, cache);
      }
      return cache;
    }
    if (!C8O.agentBridge._fallbackRuntimeUpdateCache) {
      C8O.agentBridge._fallbackRuntimeUpdateCache = new ConcurrentHashMap();
    }
    return C8O.agentBridge._fallbackRuntimeUpdateCache;
  }

  function runtimeUpdateCacheFile(workspaceRoot) {
    var root = trim(workspaceRoot);
    return root.length ? new File(filePath(agentsDirectory(root)), RUNTIME_UPDATE_CACHE_FILE) : null;
  }

  function readPersistentRuntimeUpdateCache(workspaceRoot) {
    var file = runtimeUpdateCacheFile(workspaceRoot);
    var value = file !== null ? readJsonFile(file) : null;
    if (value === null || typeof value !== "object") {
      value = {};
    }
    if (value.checks === null || typeof value.checks !== "object") {
      value.checks = {};
    }
    if (value.providers === null || typeof value.providers !== "object") {
      value.providers = {};
    }
    if (value.preferences === null || typeof value.preferences !== "object") {
      value.preferences = {};
    }
    value.version = 4;
    return {
      file: file,
      value: value
    };
  }

  function providerDefaultReasoning(provider) {
    provider = provider || {};
    var models = provider.models || [];
    var defaultModel = trim(provider.defaultModel);
    for (var i = 0; i < models.length; i++) {
      if (trim(models[i] && models[i].id) === defaultModel) {
        return trim(models[i] && models[i].defaultReasoning);
      }
    }
    return models.length ? trim(models[0] && models[0].defaultReasoning) : "";
  }

  function agentPreferenceKey(options) {
    options = options || {};
    var user = trim(options.userId) || contextUserId() || "studio";
    var profile = normalizeSkillProfile(options) || "generalist";
    return userPathSlug(user) + ":" + userPathSlug(profile);
  }

  function readPersistentAgentPreferences(workspaceRoot, options) {
    try {
      var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      return persistent.value.preferences[agentPreferenceKey(options)] || null;
    } catch (_ignorePersistentAgentPreferencesRead) {}
    return null;
  }

  function writePersistentAgentPreferences(workspaceRoot, options, preferences) {
    var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
    if (persistent.file === null) {
      return;
    }
    var lock = null;
    try {
      lock = acquireFileLock(new File(persistent.file.getParentFile(), RUNTIME_UPDATE_CACHE_FILE + ".lock"), 5000);
      persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      persistent.value.preferences[agentPreferenceKey(options)] = preferences;
      writeTextFile(persistent.file, JSON.stringify(persistent.value, null, 2) + "\n");
    } catch (_ignorePersistentAgentPreferencesWrite) {
    } finally {
      if (lock !== null) {
        lock.release();
      }
    }
  }

  // Saved before an explicit choice was recorded (modelChosen), the first "Continue" of the settings saved the model and
  // effort the screen showed: then GLM 5.3 at high for the Convertigo mode. That pair is the old default, not a choice.
  var LEGACY_IMPLICIT_AGENT_PREFERENCES = [{ provider: "convertigo", model: "glm-5-3", reasoning: ["", "high"] }];

  function explicitBooleanValue(value) {
    if (value === true || value === false) { return value; }
    var text = trim(value).toLowerCase();
    if (text === "true" || text === "1" || text === "yes") { return true; }
    if (text === "false" || text === "0" || text === "no") { return false; }
    return null;
  }

  // Whether a saved preference holds a model the user chose. Without the flag: anything but the old implicit default.
  function agentPreferenceModelChosen(preferences) {
    preferences = preferences || {};
    var flag = explicitBooleanValue(preferences.modelChosen);
    if (flag !== null) { return flag; }
    var provider = normalizeProvider(preferences.provider), model = trim(preferences.model), reasoning = trim(preferences.reasoning).toLowerCase();
    for (var i = 0; i < LEGACY_IMPLICIT_AGENT_PREFERENCES.length; i++) {
      var legacy = LEGACY_IMPLICIT_AGENT_PREFERENCES[i];
      if (provider === legacy.provider && model === legacy.model && legacy.reasoning.indexOf(reasoning) >= 0) { return false; }
    }
    return true;
  }

  function providerModelSettings(provider, id) {
    var models = (provider && provider.models) || [];
    for (var i = 0; i < models.length; i++) {
      if (trim(models[i] && models[i].id) === trim(id)) { return models[i]; }
    }
    return null;
  }

  // A preference being saved holds a chosen model when the model or the effort is not the provider's default (the
  // settings screen shows the default until the user picks another). Saving the same model and effort again keeps the
  // choice of the preference saved before; picking exactly the default model at its default effort follows the default.
  // Only the Convertigo mode has a default that no session moves (convertigoGatewayPreferredAlias): the other providers'
  // default follows their last session (config.toml, the cached catalog), so whatever their users save stays a choice.
  function requestedAgentPreferenceModelChosen(requested, stored, providers) {
    requested = requested || {};
    var providerId = normalizeProvider(requested.provider);
    if (providerId !== "convertigo") {
      return true;
    }
    var provider = null;
    for (var i = 0; providers && i < providers.length; i++) {
      if (normalizeProvider(providers[i] && providers[i].id) === providerId) { provider = providers[i]; break; }
    }
    var model = trim(requested.model), reasoning = trim(requested.reasoning);
    if (stored && normalizeProvider(stored.provider) === providerId && trim(stored.model) === model
        && trim(stored.reasoning) === reasoning && agentPreferenceModelChosen(stored)) {
      return true;
    }
    if (provider === null) {
      return false;
    }
    var defaultModel = trim(provider.defaultModel);
    if (!model.length || !defaultModel.length) {
      return false;
    }
    if (model !== defaultModel) {
      return true;
    }
    var offered = providerModelSettings(provider, model);
    return reasoning.length > 0 && !!(provider.supports && provider.supports.reasoning === true)
      && reasoning !== trim(offered && offered.defaultReasoning);
  }

  // A Convertigo session started without a model (a message sent before the panel read its settings, a client that
  // sends none) runs the model and effort the user chose and saved; nothing chosen leaves the default. The panel sends
  // that choice itself once its settings are read. Never on No Code, whose administrators decide (the Assistant passes
  // their model, or none for the default) and whose users' own saved preferences are ignored.
  function withConvertigoSessionModel(options) {
    options = withSavedConvertigoChoice(options);
    if (trim(options.model || options.agentModel).length || !isConvertigoGatewayProfile(options) || boolValue(options.settingsProbe, false)) {
      return options;
    }
    // Nobody named a model: ask for the default rather than run the active_model an existing home kept (the default of
    // an older Bridge, or the last model a session switched to: Vibe writes it back to config.toml).
    var cachedOnly = {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) { cachedOnly[key] = options[key]; }
    }
    cachedOnly.runtimePresenceOnly = "true";
    var names = convertigoGatewayModelNames(cachedOnly, "");
    var alias = convertigoGatewayPreferredAlias(names);
    options.model = alias;
    if (!trim(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort).length) {
      var name = alias;
      for (var i = 0; i < names.length; i++) {
        if (gatewayModelAlias(names[i]) === alias) { name = names[i]; break; }
      }
      var explicitThinking = trim(options.llmGatewayThinking || options.gatewayThinking).length > 0;
      var thinking = gatewayEffortFor(explicitThinking ? convertigoGatewayThinking(options)
        : (vibeModelDefaultThinking(name) || convertigoGatewayThinking(options)), convertigoGatewayModelEfforts(options, name));
      if (thinking.length) { options.reasoningEffort = thinking; }
    }
    return options;
  }

  function withSavedConvertigoChoice(options) {
    options = options || {};
    // a settings probe reads the catalog only: no model switch for it
    if (trim(options.model || options.agentModel).length || !isConvertigoGatewayProfile(options) || normalizeSkillProfile(options) === "nocode"
        || boolValue(options.settingsProbe, false)) {
      return options;
    }
    var saved = null;
    try {
      saved = readPersistentAgentPreferences(resolveWorkspaceRoot(options), options);
    } catch (_ignoreSavedChoice) {}
    if (!saved || saved.confirmed !== true || normalizeProvider(saved.provider) !== "convertigo" || !trim(saved.model).length
        || !agentPreferenceModelChosen(saved)) {
      return options;
    }
    options.model = trim(saved.model);
    if (!trim(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort).length && trim(saved.reasoning).length) {
      options.reasoningEffort = trim(saved.reasoning);
    }
    return options;
  }

  // The preference a save records: whether it is a choice is read on the model and effort the provider really offers
  // (an effort it refuses becomes the model's default), then a preference that is none follows the default.
  function savedAgentPreferences(requested, stored, providers) {
    var asked = {};
    for (var key in (requested || {})) {
      if (Object.prototype.hasOwnProperty.call(requested, key)) { asked[key] = requested[key]; }
    }
    asked.modelChosen = true;
    var validated = validatedAgentPreferences(asked, providers);
    if (validated === null) {
      return null;
    }
    validated.modelChosen = requestedAgentPreferenceModelChosen(validated, stored, providers);
    return validatedAgentPreferences(validated, providers);
  }

  // The preference the agent uses: a model the user chose is kept while the provider offers it; otherwise (nothing
  // chosen, or a model no longer offered) the provider's default model at its default effort.
  function validatedAgentPreferences(preferences, providers) {
    preferences = preferences || {};
    providers = providers || [];
    var providerId = normalizeProvider(preferences.provider);
    var provider = null;
    for (var i = 0; i < providers.length; i++) {
      if (normalizeProvider(providers[i] && providers[i].id) === providerId && providers[i].ready === true) {
        provider = providers[i];
        break;
      }
    }
    if (provider === null) {
      return null;
    }
    var models = provider.models || [];
    var modelChosen = agentPreferenceModelChosen(preferences);
    var modelId = modelChosen ? trim(preferences.model) : "";
    var model = null;
    for (var j = 0; modelId.length && j < models.length; j++) {
      if (trim(models[j] && models[j].id) === modelId) {
        model = models[j];
        break;
      }
    }
    if (model === null) {
      modelChosen = false;
      modelId = trim(provider.defaultModel);
      for (var k = 0; k < models.length; k++) {
        if (trim(models[k] && models[k].id) === modelId) {
          model = models[k];
          break;
        }
      }
    }
    if (model === null && models.length) {
      model = models[0];
      modelId = trim(model.id);
    }
    var reasoning = modelChosen ? trim(preferences.reasoning) : "";
    if (!modelChosen) {
      reasoning = trim(model && model.defaultReasoning);
    }
    var reasoningLevels = model && model.reasoningLevels ? model.reasoningLevels : [];
    var reasoningValid = !reasoning.length;
    for (var r = 0; r < reasoningLevels.length; r++) {
      if (trim(reasoningLevels[r] && reasoningLevels[r].id) === reasoning) {
        reasoningValid = true;
        break;
      }
    }
    if (!reasoningValid) {
      reasoning = trim(model && model.defaultReasoning);
    }
    if (!(provider.supports && provider.supports.reasoning === true)) {
      reasoning = "";
    }
    return {
      confirmed: preferences.confirmed === true,
      provider: providerId,
      model: modelId,
      reasoning: reasoning,
      modelChosen: modelChosen,
      serviceTier: trim(preferences.serviceTier),
      updatedAt: Number(preferences.updatedAt || 0)
    };
  }

  function compactProviderSettingsCache(provider) {
    provider = provider || {};
    return {
      cachedAt: now(),
      defaults: {
        model: trim(provider.defaultModel),
        reasoning: providerDefaultReasoning(provider)
      },
      models: provider.models || [],
      reasoningMode: String(provider.reasoningMode || ""),
      supports: provider.supports || {}
    };
  }

  function providerSettingsCacheKey(providerId, profilePath) {
    var provider = normalizeProvider(providerId);
    var profile = trim(profilePath);
    return (provider === "vibe" || provider === "claude") && profile.length ? provider + ":" + hashShort(canonicalFilePath(new File(profile))) : provider;
  }

  function providerCacheKey(provider) {
    provider = provider || {};
    return trim(provider.settingsCacheKey) || normalizeProvider(provider.id);
  }

  function readPersistentProviderSettingsCache(workspaceRoot, providerId, cacheKey) {
    try {
      var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      var key = trim(cacheKey) || normalizeProvider(providerId);
      var cached = persistent.value.providers[key];
      if ((!cached || !cached.models || !cached.models.length) && key !== normalizeProvider(providerId) && ["vibe","claude"].indexOf(normalizeProvider(providerId)) < 0) {
        cached = persistent.value.providers[normalizeProvider(providerId)];
      }
      if (cached && cached.models && cached.models.length) {
        return cached;
      }
    } catch (_ignorePersistentProviderSettingsCacheRead) {}
    return null;
  }

  function writePersistentProviderSettingsCache(workspaceRoot, providers) {
    var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
    if (persistent.file === null) {
      return;
    }
    var lock = null;
    try {
      lock = acquireFileLock(new File(persistent.file.getParentFile(), RUNTIME_UPDATE_CACHE_FILE + ".lock"), 5000);
      persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      providers = providers || [];
      for (var i = 0; i < providers.length; i++) {
        var provider = providers[i] || {};
        if (provider.catalogLoaded === false || provider.source && (provider.source.discoveryError || provider.source.modelCatalogRefreshRequired)) {
          continue;
        }
        var cacheKey = providerCacheKey(provider);
        if (cacheKey.length && provider.models && provider.models.length) {
          persistent.value.providers[cacheKey] = compactProviderSettingsCache(provider);
          if (cacheKey.indexOf("vibe:") === 0) {
            delete persistent.value.providers.vibe;
          }
        }
      }
      writeTextFile(persistent.file, JSON.stringify(persistent.value, null, 2) + "\n");
    } catch (_ignorePersistentProviderSettingsCacheWrite) {
    } finally {
      if (lock !== null) {
        lock.release();
      }
    }
  }

  function invalidatePersistentProviderSettingsCache(workspaceRoot, providerId, cacheKey) {
    var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
    if (persistent.file === null) {
      return false;
    }
    var lock = null;
    try {
      lock = acquireFileLock(new File(persistent.file.getParentFile(), RUNTIME_UPDATE_CACHE_FILE + ".lock"), 5000);
      persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      var removed = false;
      var key = trim(cacheKey) || normalizeProvider(providerId);
      if (Object.prototype.hasOwnProperty.call(persistent.value.providers, key)) {
        delete persistent.value.providers[key];
        removed = true;
      }
      var legacyKey = normalizeProvider(providerId);
      if (key !== legacyKey && Object.prototype.hasOwnProperty.call(persistent.value.providers, legacyKey)) {
        delete persistent.value.providers[legacyKey];
        removed = true;
      }
      if (removed) {
        writeTextFile(persistent.file, JSON.stringify(persistent.value, null, 2) + "\n");
      }
      return removed;
    } catch (_ignorePersistentProviderSettingsCacheInvalidation) {
      return false;
    } finally {
      if (lock !== null) {
        lock.release();
      }
    }
  }

  // Re-applies the live gateway offer on a model list that may come from an older ACP catalog:
  // only offered models, each with the reasoning levels it accepts.
  function applyGatewayOfferToProvider(provider) {
    if (!provider || normalizeProvider(provider.id) !== "convertigo" || !provider.gateway || !provider.gateway.models || !provider.gateway.models.length) {
      return provider;
    }
    var aliases = provider.gateway.models, efforts = provider.gateway.efforts || {}, known = {}, models = [];
    var source = provider.models || [];
    for (var i = 0; i < source.length; i++) { known[source[i].id] = source[i]; }
    for (var a = 0; a < aliases.length; a++) {
      var alias = aliases[a];
      var model = known[alias] || { id: alias, label: alias, configuredName: alias, provider: "convertigo", defaultReasoning: "", reasoningLevels: [], serviceTiers: [], speedTiers: [] };
      if (Object.prototype.hasOwnProperty.call(efforts, alias)) {
        // The gateway profile runs Vibe's generic backend, which forwards the thinking level as
        // reasoning_effort: a level the model refuses (including "off") is never offered.
        var usableLevels = vibeThinkingLevelsFor(efforts[alias], true);
        // In the order of the levels (off, low, medium, high, max), the catalog's entry when it has one: a level the cached
        // catalog lacked was added last with its raw id, so the effort list read "Low, High, medium".
        var cachedLevels = model.reasoningLevels || [];
        var offeredLevels = [];
        for (var l = 0; l < usableLevels.length; l++) {
          var cached = null;
          for (var o = 0; o < cachedLevels.length && !cached; o++) {
            if (String(cachedLevels[o].id).toLowerCase() === usableLevels[l]) { cached = cachedLevels[o]; }
          }
          offeredLevels.push(cached || { id: usableLevels[l], label: usableLevels[l].charAt(0).toUpperCase() + usableLevels[l].substring(1),
            description: "Accepted by this gateway model" });
        }
        model.reasoningLevels = offeredLevels;
        // A model never takes the level the catalog session sat on (its active model's, or the last level a session
        // set): Mistral Large 4 was offered GLM 5.3's high, GLM 5.3 a session's low. Its own default
        // (VIBE_MODEL_DEFAULT_THINKING), else the profile's, clamped to what it accepts: the default no session moves.
        model.defaultReasoning = vibeDefaultThinkingFor(usableLevels, vibeModelDefaultThinking(alias) || CONVERTIGO_LLM_GATEWAY_THINKING);
        // ... and the level shown is the one its turn runs at when nobody chose one (vibeGatewayModelSpecs: thinking)
        var applied = gatewayEffortFor(vibeModelDefaultThinking(alias) || CONVERTIGO_LLM_GATEWAY_THINKING, normalizeGatewayEfforts(efforts[alias]));
        if (applied.length && usableLevels.indexOf(applied) >= 0) { model.defaultReasoning = applied; }
        model.reasoningLevels = offeredReasoningLevels(model.reasoningLevels);
      } else {
        // Efforts not probed yet (a first presence read lists the models only): the levels of the Vibe catalog are not
        // what this model accepts, and the panel showed one of them while the turn ran at another (11/12). No level is
        // offered until a full read probes them; the default is the level its turn applies.
        model.reasoningLevels = [];
        model.defaultReasoning = gatewayEffortFor(vibeModelDefaultThinking(alias) || CONVERTIGO_LLM_GATEWAY_THINKING, null);
      }
      model.provider = "convertigo";
      model.supportsImages = gatewayModelSupportsImages(alias);
      // A Claude model of the gateway runs with the Claude harness: the Assistant starts Claude Code on its gateway name
      // (convertigoClaudeRoute), with Claude Code's efforts.
      var claudeModels = provider.gateway.claudeModels || {};
      if (Object.prototype.hasOwnProperty.call(claudeModels, alias) && gatewayClaudeModel(claudeModels[alias])) {
        model.harness = "claude";
        model.gatewayModel = claudeModels[alias];
        model.reasoningLevels = CONVERTIGO_CLAUDE_EFFORTS.map(function (level) {
          return { id: level, label: level === "xhigh" ? "Extra high" : level.charAt(0).toUpperCase() + level.substring(1), description: "Claude Code effort" };
        });
        model.defaultReasoning = CONVERTIGO_CLAUDE_DEFAULT_EFFORT;
        model.supportsImages = true;
      }
      models.push(model);
    }
    provider.models = models;
    provider.supports = provider.supports || {};
    provider.supports.images = models.some(function (model) { return model.supportsImages === true; });
    provider.supports.reasoning = models.some(function (model) { return model.reasoningLevels.length > 0; });
    provider.reasoningMode = provider.supports.reasoning ? "runtime_selectable" : "model_bound";
    // The default is the model nobody chose, never the one the cached or discovered catalog sat on: a session writes its
    // own model there (updateVibeProviderSettings), so the default followed the last conversation's model.
    provider.defaultModel = convertigoGatewayPreferredAlias(aliases);
    if (aliases.indexOf(trim(provider.defaultModel)) < 0) { provider.defaultModel = models[0].id; }
    return provider;
  }

  // The catalog of a settings read that cannot start Vibe: per-user Tigo keys, and no key of the user's in the request
  // (a settings read carries one only after the user's first real start). The probe would be refused
  // (userGatewayKeyRefusal), and a user with no Vibe home yet (no config.toml: catalogLoaded false) would never get a
  // ready provider, so never reach the start that brings the key and writes the home. The gateway offer every user shares
  // (the /models list) is the catalog. It is not kept in the settings cache (modelCatalogRefreshRequired): a later read
  // with the key probes as before. Null when there is no offer to show: the caller probes as before.
  function gatewayOfferCatalogWithoutUserKey(provider) {
    if (!provider || normalizeProvider(provider.id) !== "convertigo" || !provider.gateway || !provider.gateway.models || !provider.gateway.models.length) {
      return null;
    }
    var offered = applyGatewayOfferToProvider(provider);
    if (!offered || !offered.models || !offered.models.length) {
      return null;
    }
    offered.catalogLoaded = true;
    offered.source = offered.source || {};
    offered.source.type = "gateway";
    offered.source.ok = true;
    offered.source.error = "";
    offered.source.settingsCached = false;
    offered.source.settingsCachedAt = 0;
    offered.source.modelCatalogRefreshRequired = true;
    delete offered.source.discoveryError;
    return offered;
  }

  // Last guard on the way out, for every provider and every backend: an agent always needs
  // thinking, so no model ever offers a level that turns it off. It also repairs a catalog
  // restored from the persistent cache, which may have been written before this rule existed.
  function enforceThinkingReasoningLevels(provider) {
    var models = (provider && provider.models) || [];
    for (var i = 0; i < models.length; i++) {
      var model = models[i] || {};
      var levels = offeredReasoningLevels(model.reasoningLevels);
      model.reasoningLevels = levels;
      if (levels.length && trim(model.defaultReasoning).length && reasoningLevelDisablesThinking(model.defaultReasoning)) {
        model.defaultReasoning = levels[0].id;
      }
    }
    return provider;
  }

  function hydrateProviderSettingsFromCache(workspaceRoot, provider, preferCached) {
    provider = provider || {};
    if (!preferCached && provider.catalogLoaded !== false && provider.models && provider.models.length) {
      return enforceThinkingReasoningLevels(applyGatewayOfferToProvider(provider));
    }
    var cached = readPersistentProviderSettingsCache(workspaceRoot, provider.id, providerCacheKey(provider));
    if (cached === null) {
      return enforceThinkingReasoningLevels(applyGatewayOfferToProvider(provider));
    }
    provider.models = cached.models || [];
    provider.catalogLoaded = true;
    provider.defaultModel = trim(cached.defaults && cached.defaults.model);
    provider.reasoningMode = String(cached.reasoningMode || provider.reasoningMode || "");
    provider.supports = cached.supports || provider.supports || {};
    provider.source = provider.source || {};
    provider.source.settingsCached = true;
    provider.source.settingsCachedAt = provider.source.modelCatalogRefreshRequired ? 0 : Number(cached.cachedAt || 0);
    return enforceThinkingReasoningLevels(applyGatewayOfferToProvider(provider));
  }

  function requireCachedProviderConfiguration(provider) {
    provider = provider || {};
    if (provider.ready !== true) {
      return provider;
    }
    var models = provider.models || [];
    var defaultModel = trim(provider.defaultModel);
    var defaultModelFound = false;
    for (var i = 0; i < models.length; i++) {
      if (trim(models[i] && models[i].id) === defaultModel) {
        defaultModelFound = true;
        break;
      }
    }
    if (provider.catalogLoaded === false || !models.length || !defaultModel.length || !defaultModelFound) {
      provider.ready = false;
      provider.status = "configuration_required";
      provider.source = provider.source || {};
      provider.source.error = "Provider model catalog is not cached";
    }
    return provider;
  }

  function requireProviderAuthentication(provider) {
    provider = provider || {};
    var authentication = provider.authentication || authenticationInfo(false, "", "authenticate");
    if (provider.status !== "settings_error" && provider.runtime && provider.runtime.installed === true && authentication.configured !== true) {
      provider.ready = false;
      provider.status = "authentication_required";
      provider.source = provider.source || {};
      provider.source.error = "Provider authentication is required";
    }
    return provider;
  }

  function providerSettingsCacheFresh(provider, maxAgeMs) {
    if (provider && provider.source && provider.source.modelCatalogRefreshRequired) {
      return false;
    }
    var cachedAt = Number(provider && provider.source && provider.source.settingsCachedAt || 0);
    return cachedAt > 0 && now() - cachedAt < maxAgeMs;
  }

  function writePersistentRuntimeUpdateCache(workspaceRoot, cacheKey, loaded, nextCheckAt) {
    var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
    if (persistent.file === null) {
      return;
    }
    var lock = null;
    try {
      lock = acquireFileLock(new File(persistent.file.getParentFile(), RUNTIME_UPDATE_CACHE_FILE + ".lock"), 5000);
      persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      persistent.value.checks[cacheKey] = {
        checkedAt: Number(loaded.checkedAt || 0),
        nextCheckAt: Number(nextCheckAt || 0),
        result: loaded
      };
      writeTextFile(persistent.file, JSON.stringify(persistent.value, null, 2) + "\n");
    } catch (_ignorePersistentRuntimeUpdateCacheWrite) {
    } finally {
      if (lock !== null) {
        lock.release();
      }
    }
  }

  function readCachedRuntimeUpdate(cacheKey, workspaceRoot) {
    var cache = getRuntimeUpdateCache();
    var currentTime = now();
    try {
      var cachedText = cache.get(cacheKey);
      if (cachedText !== null && typeof cachedText !== "undefined") {
        var cached = parseJsonSafe(String(cachedText), null);
        if (cached !== null && Number(cached.nextCheckAt || 0) > currentTime) {
          cached.cached = true;
          return cached;
        }
      }
    } catch (_ignoreRuntimeUpdateCacheRead) {}
    try {
      var persistent = readPersistentRuntimeUpdateCache(workspaceRoot);
      var stored = persistent.value.checks[cacheKey];
      if (stored && Number(stored.nextCheckAt || 0) > currentTime && stored.result) {
        var persisted = stored.result;
        persisted.checkedAt = Number(stored.checkedAt || persisted.checkedAt || 0);
        persisted.nextCheckAt = Number(stored.nextCheckAt || 0);
        persisted.cached = true;
        cache.put(cacheKey, JSON.stringify(persisted));
        return persisted;
      }
    } catch (_ignorePersistentRuntimeUpdateCacheRead) {}
    return null;
  }

  function cachedRuntimeUpdate(key, options, workspaceRoot, loader) {
    options = options || {};
    var cache = getRuntimeUpdateCache();
    var cacheKey = String(key || "");
    var refresh = boolValue(options.refreshUpdateCheck, false);
    var cacheMs = intValue(options.updateCheckCacheMs, DEFAULT_RUNTIME_UPDATE_CACHE_MS, 0, 86400000);
    var currentTime = now();
    if (!refresh && cacheMs > 0) {
      var cached = readCachedRuntimeUpdate(cacheKey, workspaceRoot);
      if (cached !== null) {
        return cached;
      }
    }
    var loaded = loader();
    loaded.checkedAt = currentTime;
    loaded.nextCheckAt = cacheMs > 0 ? currentTime + cacheMs : currentTime;
    loaded.cached = false;
    try {
      cache.put(cacheKey, JSON.stringify(loaded));
    } catch (_ignoreRuntimeUpdateCacheWrite) {}
    writePersistentRuntimeUpdateCache(workspaceRoot, cacheKey, loaded, loaded.nextCheckAt);
    return loaded;
  }

  function rememberSessionHandle(handle) {
    try {
      if (context && context.httpSession) {
        context.httpSession.setAttribute(SESSION_HANDLE_ATTR, String(handle));
      }
    } catch (_ignoreSessionSet) {}
  }

  function forgetSessionHandle(handle) {
    try {
      if (context && context.httpSession) {
        var current = context.httpSession.getAttribute(SESSION_HANDLE_ATTR);
        if (current !== null && String(current) === String(handle)) {
          context.httpSession.removeAttribute(SESSION_HANDLE_ATTR);
        }
      }
    } catch (_ignoreSessionRemove) {}
  }

  function resolveHandle(handle) {
    var text = trim(handle);
    if (text.length) {
      return text;
    }
    try {
      if (context && context.httpSession) {
        var stored = context.httpSession.getAttribute(SESSION_HANDLE_ATTR);
        if (stored !== null && typeof stored !== "undefined") {
          return String(stored);
        }
      }
    } catch (_ignoreSessionGet) {}
    return "";
  }

  function makeHandle(provider) {
    return normalizeProvider(provider) + "-" + String(now()) + "-" + String(UUID.randomUUID()).substring(0, 8);
  }

  function runCommand(args, options) {
    var startedAt = now();
    var timeoutMs = settingsProbeTimeout(options && options.timeoutMs ? options.timeoutMs : 15000);
    var result = {
      command: args.join(" "),
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      ok: false,
      error: ""
    };
    var outFile = null;
    var errFile = null;
    try {
      var pb = new ProcessBuilder(toJavaList(args));
      if (options && options.cwd) {
        pb.directory(new File(String(options.cwd)));
      }
      if (options && options.env) {
        envObjectToMap(pb.environment(), options.env);
      }
      applyEngineProxyEnvironment(pb.environment(), options && options.proxyTargetUrl);
      outFile = File.createTempFile("c8o-agent-bridge-out-", ".log");
      errFile = File.createTempFile("c8o-agent-bridge-err-", ".log");
      pb.redirectOutput(outFile);
      pb.redirectError(errFile);
      var process = pb.start();
      var finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
      if (!finished) {
        process.destroyForcibly();
        try { process.waitFor(2, TimeUnit.SECONDS); } catch (_ignoreDestroyedWait) {}
        result.error = "timeout";
      }
      try {
        result.exitCode = process.exitValue();
      } catch (_ignoreExitValue) {
        result.exitCode = -1;
      }
      result.stdout = readTextFile(outFile);
      result.stderr = readTextFile(errFile);
      result.ok = finished && result.exitCode === 0;
    } catch (e) {
      result.error = String(e);
    } finally {
      try { if (outFile !== null) { Files.deleteIfExists(outFile.toPath()); } } catch (_ignoreCommandOutDelete) {}
      try { if (errFile !== null) { Files.deleteIfExists(errFile.toPath()); } } catch (_ignoreCommandErrDelete) {}
    }
    result.durationMs = now() - startedAt;
    return result;
  }

  function runCommandCaptured(args, options) {
    var startedAt = now();
    var timeoutMs = settingsProbeTimeout(options && options.timeoutMs ? options.timeoutMs : 15000);
    var result = {
      command: args.join(" "),
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      ok: false,
      error: ""
    };
    var outFile = null;
    var errFile = null;
    try {
      outFile = File.createTempFile("c8o-agent-bridge-out-", ".log");
      errFile = File.createTempFile("c8o-agent-bridge-err-", ".log");
      var pb = new ProcessBuilder(toJavaList(args));
      if (options && options.cwd) {
        pb.directory(new File(String(options.cwd)));
      }
      if (options && options.env) {
        envObjectToMap(pb.environment(), options.env);
      }
      applyEngineProxyEnvironment(pb.environment(), options && options.proxyTargetUrl);
      pb.redirectOutput(outFile);
      pb.redirectError(errFile);
      var process = pb.start();
      var finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
      if (!finished) {
        process.destroyForcibly();
        try { process.waitFor(2, TimeUnit.SECONDS); } catch (_ignoreCapturedDestroyedWait) {}
        result.error = "timeout";
      }
      try {
        result.exitCode = process.exitValue();
      } catch (_ignoreCapturedExitValue) {
        result.exitCode = -1;
      }
      result.stdout = readTextFile(outFile);
      result.stderr = readTextFile(errFile);
      result.ok = finished && result.exitCode === 0;
    } catch (e) {
      result.error = String(e);
    } finally {
      try { if (outFile !== null) { Files.deleteIfExists(outFile.toPath()); } } catch (_ignoreOutDelete) {}
      try { if (errFile !== null) { Files.deleteIfExists(errFile.toPath()); } } catch (_ignoreErrDelete) {}
    }
    result.durationMs = now() - startedAt;
    return result;
  }

  function compactCommandResult(result, maxChars) {
    result = result || {};
    var limit = intValue(maxChars, 4000, 256, 16000);
    var compactText = function (value) {
      var text = String(value || "");
      if (text.length <= limit) {
        return text;
      }
      return "... " + text.substring(text.length - limit);
    };
    return {
      command: String(result.command || ""),
      exitCode: typeof result.exitCode === "number" ? result.exitCode : -1,
      stdout: compactText(result.stdout),
      stderr: compactText(result.stderr),
      durationMs: Number(result.durationMs || 0),
      ok: result.ok === true,
      error: String(result.error || "")
    };
  }

  function requireSuccessfulCommand(result, label) {
    if (result && result.ok === true) {
      return result;
    }
    result = result || {};
    var detail = trim(result.stderr) || trim(result.error) || trim(result.stdout) || "unknown error";
    if (detail.length > 2000) {
      detail = "... " + detail.substring(detail.length - 2000);
    }
    var exitCode = typeof result.exitCode === "number" ? " (exit " + result.exitCode + ")" : "";
    throw new Error(String(label || "Command") + " failed" + exitCode + ": " + detail);
  }

  function parseJsonSafe(text, fallback) {
    try {
      return JSON.parse(String(text || ""));
    } catch (_ignoreJsonParse) {
      return fallback;
    }
  }

  function runProcessBuilder(pb, options) {
    var startedAt = now();
    var timeoutMs = settingsProbeTimeout(options && options.timeoutMs ? options.timeoutMs : 15000);
    var result = {
      command: String(pb.command()),
      exitCode: -1,
      stdout: "",
      stderr: "",
      durationMs: 0,
      ok: false,
      error: ""
    };
    var outFile = null;
    var errFile = null;
    try {
      if (options && options.cwd) {
        pb.directory(new File(String(options.cwd)));
      }
      if (options && options.env) {
        envObjectToMap(pb.environment(), options.env);
      }
      applyEngineProxyEnvironment(pb.environment(), options && options.proxyTargetUrl);
      outFile = File.createTempFile("c8o-agent-bridge-out-", ".log");
      errFile = File.createTempFile("c8o-agent-bridge-err-", ".log");
      pb.redirectOutput(outFile);
      pb.redirectError(errFile);
      var process = pb.start();
      var finished = process.waitFor(timeoutMs, TimeUnit.MILLISECONDS);
      if (!finished) {
        process.destroyForcibly();
        try { process.waitFor(2, TimeUnit.SECONDS); } catch (_ignoreProcessBuilderDestroyedWait) {}
        result.error = "timeout";
      }
      try {
        result.exitCode = process.exitValue();
      } catch (_ignoreProcessBuilderExitValue) {
        result.exitCode = -1;
      }
      result.stdout = readTextFile(outFile);
      result.stderr = readTextFile(errFile);
      result.ok = finished && result.exitCode === 0;
    } catch (e) {
      result.error = String(e);
    } finally {
      try { if (outFile !== null) { Files.deleteIfExists(outFile.toPath()); } } catch (_ignoreProcessBuilderOutDelete) {}
      try { if (errFile !== null) { Files.deleteIfExists(errFile.toPath()); } } catch (_ignoreProcessBuilderErrDelete) {}
    }
    result.durationMs = now() - startedAt;
    return result;
  }

  function copyStreamToFile(input, file) {
    var parent = file.getParentFile();
    if (parent !== null) {
      ensureDirectory(parent);
    }
    var out = new FileOutputStream(file);
    var total = 0;
    try {
      var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 1024 * 1024);
      var n;
      while ((n = input.read(buffer)) !== -1) {
        out.write(buffer, 0, n);
        total += n;
      }
    } finally {
      try { out.close(); } catch (_ignoreOutClose) {}
      try { input.close(); } catch (_ignoreInputClose) {}
    }
    return total;
  }

  function exceptionChain(error) {
    var messages = [];
    var current = error;
    try {
      if (error && error.javaException) {
        current = error.javaException;
      } else if (error && error.getWrappedException) {
        current = error.getWrappedException();
      }
    } catch (_ignoreWrappedException) {}
    for (var i = 0; current !== null && typeof current !== "undefined" && i < 8; i++) {
      var message = trim(String(current));
      if (message.length && messages.indexOf(message) === -1) {
        messages.push(message);
      }
      try {
        current = current.getCause ? current.getCause() : null;
      } catch (_ignoreExceptionCause) {
        current = null;
      }
    }
    return messages.join(" caused by ") || String(error);
  }

  function resolveRedirectUrl(baseUrl, location) {
    return String(new Packages.java.net.URI(String(baseUrl)).resolve(String(location)).toString());
  }

  function redirectLocationValue(header) {
    if (header === null || typeof header === "undefined") {
      return "";
    }
    if (typeof header.getValue === "function") {
      return String(header.getValue());
    }
    return String(header).replace(/^Location\s*:\s*/i, "");
  }

  function validateAbsoluteHttpUrl(url) {
    var uri = new Packages.java.net.URI(String(url));
    var scheme = trim(uri.getScheme()).toLowerCase();
    var host = trim(uri.getHost());
    if ((scheme !== "http" && scheme !== "https") || !host.length) {
      throw new Error("Invalid absolute HTTP URL: " + url);
    }
    return uri;
  }

  function downloadFile(url, file) {
    var startedAt = now();
    var result = {
      url: String(url),
      finalUrl: String(url),
      path: filePath(file),
      bytes: 0,
      durationMs: 0,
      ok: false,
      statusCode: 0,
      redirects: 0,
      error: ""
    };
    try {
      var currentUrl = String(url);
      var maxRedirects = 8;
      while (true) {
        var get = new Packages.org.apache.http.client.methods.HttpGet(currentUrl);
        get.setHeader("User-Agent", "lib_ConvertigoAgentBridge");
        get.setHeader("Accept", "application/octet-stream");
        var requestConfig = Packages.org.apache.http.client.config.RequestConfig.custom().setRedirectsEnabled(false);
        configureHttpRequestProxy(get, requestConfig, currentUrl);
        get.setConfig(requestConfig.build());
        validateAbsoluteHttpUrl(currentUrl);
        var response = Packages.com.twinsoft.convertigo.engine.Engine.theApp.httpClient4.execute(get);
        try {
          result.statusCode = response.getStatusLine().getStatusCode();
          result.finalUrl = currentUrl;
          if (result.statusCode >= 300 && result.statusCode < 400) {
            var location = response.getFirstHeader("Location");
            if (location === null) {
              throw new Error("HTTP " + result.statusCode + " without Location while downloading " + currentUrl);
            }
            result.redirects++;
            if (result.redirects > maxRedirects) {
              throw new Error("Too many redirects while downloading " + url);
            }
            currentUrl = resolveRedirectUrl(currentUrl, redirectLocationValue(location));
            continue;
          }
          if (result.statusCode < 200 || result.statusCode >= 300) {
            throw new Error("HTTP " + result.statusCode + " while downloading " + currentUrl);
          }
          result.bytes = copyStreamToFile(response.getEntity().getContent(), file);
          result.ok = true;
          break;
        } finally {
          try { response.close(); } catch (_ignoreResponseClose) {}
        }
      }
    } catch (e) {
      result.error = exceptionChain(e);
    }
    result.durationMs = now() - startedAt;
    return result;
  }

  function sha256File(file) {
    var digest = MessageDigest.getInstance("SHA-256");
    var input = Files.newInputStream(file.toPath());
    try {
      var buffer = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, 1024 * 1024);
      var n;
      while ((n = input.read(buffer)) !== -1) {
        digest.update(buffer, 0, n);
      }
    } finally {
      try { input.close(); } catch (_ignoreDigestClose) {}
    }
    var bytes = digest.digest();
    var out = [];
    for (var i = 0; i < bytes.length; i++) {
      var value = bytes[i];
      if (value < 0) {
        value += 256;
      }
      var hex = value.toString(16);
      if (hex.length < 2) {
        hex = "0" + hex;
      }
      out.push(hex);
    }
    return out.join("");
  }

  function acquireFileLock(file, timeoutMs) {
    var startedAt = now();
    var parent = file.getParentFile();
    if (parent !== null) {
      ensureDirectory(parent);
    }
    var raf = new RandomAccessFile(file, "rw");
    var channel = raf.getChannel();
    while (true) {
      var lock = null;
      try {
        lock = channel.tryLock();
      } catch (_ignoreLockBusy) {}
      if (lock !== null) {
        return {
          path: filePath(file),
          release: function () {
            try { lock.release(); } catch (_ignoreLockRelease) {}
            try { channel.close(); } catch (_ignoreChannelClose) {}
            try { raf.close(); } catch (_ignoreRafClose) {}
          }
        };
      }
      if (now() - startedAt > timeoutMs) {
        try { channel.close(); } catch (_ignoreChannelCloseTimeout) {}
        try { raf.close(); } catch (_ignoreRafCloseTimeout) {}
        throw new Error("Timeout while waiting for install lock: " + filePath(file));
      }
      Thread.sleep(250);
    }
  }

  function pythonPlatformTag() {
    var os = String(System.getProperty("os.name") || "").toLowerCase();
    var arch = String(System.getProperty("os.arch") || "").toLowerCase();
    if (arch === "amd64") {
      arch = "x86_64";
    } else if (arch === "arm64") {
      arch = "aarch64";
    }
    if (os.indexOf("win") >= 0) {
      return arch + "-pc-windows-msvc";
    }
    if (os.indexOf("mac") >= 0 || os.indexOf("darwin") >= 0) {
      return arch + "-apple-darwin";
    }
    if (os.indexOf("linux") >= 0) {
      return arch + "-unknown-linux-gnu";
    }
    return arch + "-unknown-" + os.replace(/[^a-z0-9]+/g, "-");
  }

  function pythonRuntimeSpec(options, workspaceRoot) {
    options = options || {};
    var version = trim(options.pythonVersion) || DEFAULT_PYTHON_VERSION;
    var buildTag = trim(options.pythonBuildTag || options.pythonBuild) || DEFAULT_PYTHON_BUILD_TAG;
    var platform = trim(options.pythonPlatform) || pythonPlatformTag();
    var flavor = trim(options.pythonArchiveFlavor) || DEFAULT_PYTHON_ARCHIVE_FLAVOR;
    var runtimeId = "cpython-" + version + "-" + buildTag + "-" + platform;
    var installDir = normalizeDirectory(options.pythonInstallDir, childPath(childPath(filePath(agentsDirectory(workspaceRoot)), "runtimes/python"), runtimeId), workspaceRoot);
    var asset = "cpython-" + version + "+" + buildTag + "-" + platform + "-" + flavor + ".tar.gz";
    var archiveUrl = trim(options.pythonArchiveUrl);
    if (!archiveUrl.length) {
      // Convertigo request variables are Java String objects in Rhino. An empty
      // Java string is truthy, so normalize candidates before choosing one.
      var prefix = firstNonBlank([
        options.pythonAssetUrlPrefix,
        options.pythonMirrorBaseUrl,
        DEFAULT_PYTHON_ASSET_PREFIX
      ]);
      prefix = prefix.replace(/\{tag\}/g, buildTag);
      archiveUrl = prefix.replace(/\/+$/g, "") + "/" + asset.replace(/\+/g, "%2B");
    }
    return {
      version: version,
      buildTag: buildTag,
      platform: platform,
      flavor: flavor,
      id: runtimeId,
      installDir: installDir,
      archiveUrl: archiveUrl,
      archiveName: asset,
      lockFile: childPath(childPath(filePath(agentsDirectory(workspaceRoot)), "runtimes/python"), runtimeId + ".lock")
    };
  }

  function pythonBinaryCandidates(runtimeDir) {
    return [
      childPath(childPath(runtimeDir, "python/bin"), "python3"),
      childPath(childPath(runtimeDir, "python/bin"), "python"),
      childPath(childPath(runtimeDir, "python"), "python.exe"),
      childPath(childPath(runtimeDir, "bin"), "python3"),
      childPath(childPath(runtimeDir, "bin"), "python"),
      childPath(runtimeDir, "python.exe")
    ];
  }

  function detectPythonRuntime(options, localPython) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var runtime = pythonRuntimeSpec(options, workspaceRoot);
    var userHome = String(System.getProperty("user.home"));
    var homeLocalBin = childPath(userHome, ".local/bin");
    var pythonEnv = "";
    try {
      pythonEnv = String(System.getenv("PYTHON") || "");
    } catch (_ignorePythonEnv) {}
    var candidates = [
      trim(options.pythonPath || options.commandPath),
      pythonEnv,
      trim(localPython)
    ].concat(pythonBinaryCandidates(runtime.installDir), [
      childPath(homeLocalBin, "python3"),
      "/opt/homebrew/bin/python3",
      "/usr/local/bin/python3",
      "python3",
      "python"
    ]);
    return {
      workspaceRoot: workspaceRoot,
      runtime: runtime,
      command: firstWorkingCommand(candidates, ["--version"])
    };
  }

  function ensurePythonRuntime(options) {
    options = options || {};
    var detected = detectPythonRuntime(options, "");
    var runtime = detected.runtime;
    var forceOption = typeof options.force !== "undefined" ? options.force : options.forcePythonInstall;
    var force = boolValue(forceOption, false);
    var workspaceFirstOption = typeof options.workspaceInstallFirst !== "undefined" ? options.workspaceInstallFirst : options.preferWorkspaceInstall;
    var workspaceFirst = boolValue(typeof workspaceFirstOption === "undefined" ? true : workspaceFirstOption, true);
    var managedPythonReady = detected.command.found && commandPathStartsWith(detected.command, runtime.installDir);
    if (detected.command.found && !force && (!workspaceFirst || managedPythonReady)) {
      return {
        attempted: false,
        installed: false,
        reused: true,
        runtime: runtime,
        python: detected.command,
        steps: [],
        timestamp: now()
      };
    }
    var allowDownloadOption = typeof options.allowDownload !== "undefined" ? options.allowDownload : options.allowPythonDownload;
    var allowDownload = boolValue(allowDownloadOption, true);
    if (!allowDownload) {
      throw new Error(workspaceFirst ? "Managed Python is missing and downloads are disabled" : "Python is missing and downloads are disabled");
    }

    var lock = acquireFileLock(new File(runtime.lockFile), intValue(options.pythonInstallLockTimeoutMs, 600000, 10000, 3600000));
    var steps = [];
    try {
      detected = detectPythonRuntime(options, "");
      managedPythonReady = detected.command.found && commandPathStartsWith(detected.command, runtime.installDir);
      if (detected.command.found && !force && (!workspaceFirst || managedPythonReady)) {
        return {
          attempted: true,
          installed: false,
          reused: true,
          runtime: runtime,
          python: detected.command,
          steps: steps,
          timestamp: now()
        };
      }
      var target = new File(runtime.installDir);
      ensureDirectory(target);
      var archiveFile = new File(target.getParentFile(), runtime.archiveName);
      var download = downloadFile(runtime.archiveUrl, archiveFile);
      steps.push({ action: "download", result: download });
      if (!download.ok) {
        throw new Error(download.error || ("Unable to download " + runtime.archiveUrl));
      }
      var expectedSha256 = trim(options.pythonArchiveSha256 || options.pythonSha256);
      if (expectedSha256.length) {
        var actualSha256 = sha256File(archiveFile);
        steps.push({ action: "sha256", expected: expectedSha256, actual: actualSha256, ok: expectedSha256.toLowerCase() === actualSha256.toLowerCase() });
        if (expectedSha256.toLowerCase() !== actualSha256.toLowerCase()) {
          throw new Error("Python archive checksum mismatch");
        }
      }
      steps.push({ action: "extract", result: runCommand(["tar", "-xzf", filePath(archiveFile), "-C", filePath(target)], { timeoutMs: intValue(options.pythonExtractTimeoutMs, 300000, 30000, 1800000) }) });
      if (!steps[steps.length - 1].result.ok) {
        throw new Error("Unable to extract Python archive: " + (steps[steps.length - 1].result.stderr || steps[steps.length - 1].result.error));
      }
      try { Files.deleteIfExists(archiveFile.toPath()); } catch (_ignoreArchiveDelete) {}
      var managedPython = firstWorkingCommand(pythonBinaryCandidates(runtime.installDir), ["--version"]);
      if (!managedPython.found) {
        throw new Error("Python archive was extracted but no runnable python executable was found");
      }
      return {
        attempted: true,
        installed: true,
        reused: false,
        runtime: runtime,
        python: managedPython,
        steps: steps,
        timestamp: now()
      };
    } finally {
      lock.release();
    }
  }

  function executableName(name) {
    var value = String(name || "");
    if (isWindows() && value.indexOf(".") < 0) {
      return value + ".exe";
    }
    return value;
  }

  function scriptCommandName(name) {
    var value = String(name || "");
    if (isWindows() && value.indexOf(".") < 0) {
      return value + ".cmd";
    }
    return value;
  }

  function detectNpmRuntime(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var nodeVersion = trim(options.nodeVersion) || String(ProcessUtils.getDefaultNodeVersion());
    var userHome = String(System.getProperty("user.home"));
    var localNodeDir = normalizeDirectory(options.nodeDir || options.nodeInstallDir, filePath(ProcessUtils.getDefaultNodeDir()), workspaceRoot);
    var npmName = scriptCommandName("npm");
    var candidates = [
      trim(options.npmPath),
      childPath(localNodeDir, npmName),
      childPath(childPath(localNodeDir, "bin"), npmName),
      childPath(childPath(userHome, ".local/bin"), npmName),
      "/opt/homebrew/bin/npm",
      "/usr/local/bin/npm",
      "npm"
    ];
    return {
      workspaceRoot: workspaceRoot,
      nodeVersion: nodeVersion,
      nodeDir: localNodeDir,
      npm: firstWorkingCommand(candidates, ["--version"])
    };
  }

  function detectNodeRuntime(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var userHome = String(System.getProperty("user.home"));
    var localNodeDir = normalizeDirectory(options.nodeDir || options.nodeInstallDir, filePath(ProcessUtils.getDefaultNodeDir()), workspaceRoot);
    var nodeName = executableName("node");
    var candidates = [
      trim(options.nodePath || options.nodeCommand || options.nodeExecutable),
      childPath(localNodeDir, nodeName),
      childPath(childPath(localNodeDir, "bin"), nodeName)
    ];
    try {
      var defaultNodeDir = filePath(ProcessUtils.getDefaultNodeDir());
      candidates.push(childPath(defaultNodeDir, nodeName));
      candidates.push(childPath(childPath(defaultNodeDir, "bin"), nodeName));
    } catch (_ignoreDefaultNodeCandidate) {}
    try {
      var npmRuntime = detectNpmRuntime(options);
      if (npmRuntime.npm && npmRuntime.npm.found) {
        var npmParent = parentPath(npmRuntime.npm.path);
        if (npmParent.length) {
          candidates.push(childPath(npmParent, nodeName));
          candidates.push(childPath(parentPath(npmParent), nodeName));
        }
      }
    } catch (_ignoreNpmNodeCandidate) {}
    candidates.push(childPath(childPath(userHome, ".local"), "bin/" + nodeName));
    candidates.push("/opt/homebrew/bin/" + nodeName);
    candidates.push("/usr/local/bin/" + nodeName);
    candidates.push("node");
    return firstWorkingCommand(candidates, ["--version"], nodeRuntimeSearchPath(options));
  }

  function ensureNpmRuntime(options) {
    options = options || {};
    var detected = detectNpmRuntime(options);
    if (detected.npm.found) {
      return {
        attempted: false,
        installedNode: false,
        reused: true,
        nodeVersion: detected.nodeVersion,
        nodeDir: detected.nodeDir,
        npm: detected.npm,
        steps: [],
        timestamp: now()
      };
    }
    var allowDownloadOption = typeof options.allowNodeDownload !== "undefined" ? options.allowNodeDownload : true;
    if (!boolValue(allowDownloadOption, true)) {
      throw new Error("npm is missing and Node.js downloads are disabled");
    }
    var nodeVersion = trim(options.nodeVersion) || String(ProcessUtils.getDefaultNodeVersion());
    var nodeDir = ProcessUtils.getNodeDir(nodeVersion);
    var nodeDirPath = filePath(nodeDir);
    var npm = firstWorkingCommand([
      childPath(nodeDirPath, scriptCommandName("npm")),
      childPath(childPath(nodeDirPath, "bin"), scriptCommandName("npm"))
    ], ["--version"]);
    if (!npm.found) {
      throw new Error("Node.js was installed but npm was not found in " + nodeDirPath);
    }
    return {
      attempted: true,
      installedNode: true,
      reused: false,
      nodeVersion: nodeVersion,
      nodeDir: nodeDirPath,
      npm: npm,
      steps: [{ action: "node_install", nodeVersion: nodeVersion, nodeDir: nodeDirPath }],
      timestamp: now()
    };
  }

  function codexLocalBin(installDir) {
    return childPath(childPath(childPath(installDir, "npm"), "node_modules/.bin"), scriptCommandName("codex"));
  }

  function codexNpmPrefix(installDir) {
    return childPath(installDir, "npm");
  }

  function codexNodeModulesPath(installDir) {
    return childPath(codexNpmPrefix(installDir), "node_modules");
  }

  function codexPackageSpec(options) {
    var name = trim(options.codexPackage || options.packageName) || "@openai/codex";
    var version = trim(options.codexVersion || options.packageVersion || options.version) || "latest";
    if (!version.length) {
      return name;
    }
    return name + "@" + version;
  }

  function codexPlaywrightEnv(options, installDir) {
    var env = {};
    var path = nodeRuntimeSearchPath(options || {});
    if (path.length) {
      env.PATH = path + String(File.pathSeparator) + String(System.getenv("PATH") || "");
    }
    env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";
    return env;
  }

  function detectCodexPlaywrightRuntime(options, installDir) {
    if (activeProbeMemo === null) {
      return probeCodexPlaywrightRuntime(options, installDir);
    }
    var key = "playwright|" + trim(installDir) + "|" + codexPlaywrightMcpPackageSpec(options || {}) + "|" + codexPlaywrightMcpBinaryName(options || {});
    if (!Object.prototype.hasOwnProperty.call(activeProbeMemo, key)) {
      activeProbeMemo[key] = probeCodexPlaywrightRuntime(options, installDir);
    }
    return activeProbeMemo[key];
  }

  function probeCodexPlaywrightRuntime(options, installDir) {
    options = options || {};
    var packageSpec = codexPlaywrightMcpPackageSpec(options);
    var packageName = npmPackageNameFromSpec(packageSpec);
    var nodeModules = codexNodeModulesPath(installDir);
    var packagePath = childPath(childPath(nodeModules, packageName), "package.json");
    var binPath = childPath(childPath(nodeModules, ".bin"), codexPlaywrightMcpBinaryName(options));
    var node = detectNodeRuntime(options);
    var npx = detectNpxRuntime(options);
    var runtime = {
      found: false,
      package: packageName,
      packageSpec: packageSpec,
      packagePath: packagePath,
      packageExists: new File(packagePath).exists(),
      binPath: binPath,
      binExists: new File(binPath).exists(),
      nodeModules: nodeModules,
      version: "",
      node: node,
      npx: npx,
      probe: {
        checked: false,
        ok: false,
        stdout: "",
        stderr: "",
        error: ""
      },
      env: {
        nodePath: nodeModules,
        skipBrowserDownload: true
      }
    };
    if (!runtime.packageExists) {
      runtime.probe.error = packageName + " is not installed";
      return runtime;
    }
    try {
      var packageJson = JSON.parse(readTextFile(new File(packagePath)));
      runtime.version = trim(packageJson.version);
    } catch (_ignorePlaywrightMcpPackageJson) {}
    if (!npx.found) {
      runtime.probe.error = "npx is not available";
      return runtime;
    }
    if (!node.found) {
      runtime.probe.error = "node is not available";
      return runtime;
    }
    var probe = runCommand([npx.path, "--prefix", codexNpmPrefix(installDir), codexPlaywrightMcpBinaryName(options), "--version"], {
      timeoutMs: 15000,
      env: codexPlaywrightEnv(options, installDir)
    });
    runtime.probe.checked = true;
    runtime.probe.ok = probe.ok;
    runtime.probe.stdout = probe.stdout;
    runtime.probe.stderr = probe.stderr;
    runtime.probe.error = probe.error;
    runtime.found = probe.ok;
    if (!runtime.version.length) {
      runtime.version = trim((probe.stdout || "") + "\n" + (probe.stderr || "")).replace(/^Version\s+/i, "").split(/\r?\n/)[0] || "";
    }
    return runtime;
  }

  function ensureCodexPlaywrightRuntime(options, installDir) {
    options = options || {};
    var before = detectCodexPlaywrightRuntime(options, installDir);
    if (boolValue(options.skipCodexPlaywrightInstall || options.skipPlaywrightInstall, false)) {
      return {
        attempted: false,
        installed: false,
        reused: before.found,
        skipped: true,
        method: "skipped",
        package: "",
        before: before,
        playwright: before,
        steps: [],
        timestamp: now()
      };
    }
    var force = boolValue(options.forceCodexPlaywrightInstall || options.forcePlaywrightInstall, false);
    if (before.found && !force) {
      return {
        attempted: false,
        installed: false,
        reused: true,
        skipped: false,
        method: "existing",
        package: "",
        before: before,
        playwright: before,
        steps: [],
        timestamp: now()
      };
    }
    var npmPrefix = codexNpmPrefix(installDir);
    ensureDirectory(new File(npmPrefix));
    var npmRuntime = ensureNpmRuntime(options);
    var packageSpec = codexPlaywrightMcpPackageSpec(options);
    var installEnv = {
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1"
    };
    var install = runNpmInstall(npmRuntime.npm, packageSpec, npmPrefix, options, installEnv);
    var steps = [{ action: "npm_install", package: packageSpec, prefix: npmPrefix, env: installEnv, result: install }];
    if (!install.ok) {
      throw new Error("Unable to install Playwright MCP for Codex with npm: " + (install.stderr || install.stdout || install.error));
    }
    var after = detectCodexPlaywrightRuntime(options, installDir);
    if (!after.found) {
      throw new Error("Playwright MCP package was installed but cannot be executed from " + codexNodeModulesPath(installDir));
    }
    return {
      attempted: true,
      installed: true,
      reused: false,
      skipped: false,
      method: "npm",
      package: packageSpec,
      npm: npmRuntime,
      before: before,
      playwright: after,
      steps: steps,
      timestamp: now()
    };
  }

  function runNpmInstall(npm, packageSpec, prefixDir, options, extraEnv) {
    var startedAt = now();
    try {
      log.info("Agent Bridge npm installation started: " + packageSpec);
    } catch (_ignoreNpmInstallStartLog) {}
    var result = runNpmCommand(npm, ["install", "--no-audit", "--no-fund", "--prefix", prefixDir, packageSpec], {
      cwd: prefixDir,
      env: extraEnv || null,
      timeoutMs: intValue(options.codexInstallTimeoutMs || options.npmInstallTimeoutMs, 600000, 30000, 1800000)
    });
    try {
      log.info("Agent Bridge npm installation " + (result.ok ? "completed" : "failed") + ": " + packageSpec + " (" + (now() - startedAt) + " ms)");
    } catch (_ignoreNpmInstallEndLog) {}
    return result;
  }

  function runNpmCommand(npm, args, options) {
    var npmDir = parentPath(npm.path);
    var paths = npmDir.length ? npmDir : "";
    var normalizedNpmDir = npmDir.replace(/\\/g, "/");
    var npmMarker = "/lib/node_modules/npm/bin";
    var markerIndex = normalizedNpmDir.indexOf(npmMarker);
    if (markerIndex > 0) {
      var nodeBinDir = normalizedNpmDir.substring(0, markerIndex) + "/bin";
      paths = nodeBinDir + (paths.length ? String(File.pathSeparator) + paths : "");
    }
    var commandArgs = ["npm"];
    for (var i = 0; i < args.length; i++) {
      commandArgs.push(String(args[i]));
    }
    var command = toJavaList(commandArgs);
    var pb = ProcessUtils.getNpmProcessBuilder(paths, command);
    return runProcessBuilder(pb, {
      cwd: options && options.cwd ? options.cwd : null,
      env: options && options.env ? options.env : null,
      proxyTargetUrl: "https://registry.npmjs.org",
      timeoutMs: options && options.timeoutMs ? options.timeoutMs : 15000
    });
  }

  function ensureCodexRuntime(options) {
    options = options || {};
    var before = detectCodexRuntime(options);
    var force = boolValue(options.forceCodexInstall || options.forceInstall || options.force, false);
    var workspaceFirstOption = typeof options.workspaceInstallFirst !== "undefined" ? options.workspaceInstallFirst : options.preferWorkspaceInstall;
    var workspaceFirst = boolValue(typeof workspaceFirstOption === "undefined" ? true : workspaceFirstOption, true);
    if (before.codex.found && !force && (!workspaceFirst || commandPathStartsWith(before.codex, before.installDir))) {
      var existingPlaywright = commandPathStartsWith(before.codex, before.installDir) ? ensureCodexPlaywrightRuntime(options, before.installDir) : {
        attempted: false,
        installed: false,
        reused: false,
        skipped: true,
        method: "external_codex",
        package: "",
        before: detectCodexPlaywrightRuntime(options, before.installDir),
        playwright: detectCodexPlaywrightRuntime(options, before.installDir),
        steps: [],
        timestamp: now()
      };
      return {
        attempted: false,
        installed: false,
        reused: true,
        method: "existing",
        package: "",
        npm: null,
        before: before.codex,
        codex: before.codex,
        playwright: existingPlaywright,
        steps: [],
        timestamp: now()
      };
    }
    var method = trim(options.codexInstallMethod || options.installMethod) || "npm";
    if (method !== "npm") {
      throw new Error("Unsupported Codex install method: " + method);
    }
    var lock = acquireFileLock(new File(childPath(before.installDir, "codex-install.lock")), intValue(options.codexInstallLockTimeoutMs, 600000, 10000, 3600000));
    var steps = [];
    try {
      before = detectCodexRuntime(options);
      if (before.codex.found && !force && (!workspaceFirst || commandPathStartsWith(before.codex, before.installDir))) {
        var lockedPlaywright = commandPathStartsWith(before.codex, before.installDir) ? ensureCodexPlaywrightRuntime(options, before.installDir) : {
          attempted: false,
          installed: false,
          reused: false,
          skipped: true,
          method: "external_codex",
          package: "",
          before: detectCodexPlaywrightRuntime(options, before.installDir),
          playwright: detectCodexPlaywrightRuntime(options, before.installDir),
          steps: [],
          timestamp: now()
        };
        return {
          attempted: true,
          installed: false,
          reused: true,
          method: "existing",
          package: "",
          npm: null,
          before: before.codex,
          codex: before.codex,
          playwright: lockedPlaywright,
          steps: steps,
          timestamp: now()
        };
      }
      var fallbackCodex = before.codex.found && !commandPathStartsWith(before.codex, before.installDir) ? before.codex : null;
      try {
        ensureDirectory(new File(before.installDir));
        var npmPrefix = codexNpmPrefix(before.installDir);
        ensureDirectory(new File(npmPrefix));
        var npmRuntime = ensureNpmRuntime(options);
        var packageSpec = codexPackageSpec(options);
        var install = runNpmInstall(npmRuntime.npm, packageSpec, npmPrefix, options);
        steps.push({ action: "npm_install", package: packageSpec, prefix: npmPrefix, result: install });
        if (!install.ok) {
          throw new Error("Unable to install Codex CLI with npm: " + (install.stderr || install.stdout || install.error));
        }
        var afterOptions = {};
        for (var key in options) {
          if (Object.prototype.hasOwnProperty.call(options, key)) {
            afterOptions[key] = options[key];
          }
        }
        afterOptions.codexPath = codexLocalBin(before.installDir);
        var after = detectCodexRuntime(afterOptions);
        if (!after.codex.found) {
          throw new Error("Codex CLI package was installed but no runnable codex executable was found");
        }
        var playwright = ensureCodexPlaywrightRuntime(options, before.installDir);
        return {
          attempted: true,
          installed: true,
          reused: false,
          method: "npm",
          package: packageSpec,
          npm: npmRuntime,
          before: before.codex,
          codex: after.codex,
          codexPath: after.codex.path,
          playwright: playwright,
          steps: steps,
          timestamp: now()
        };
      } catch (installError) {
        if (workspaceFirst && fallbackCodex !== null && !force) {
          return {
            attempted: true,
            installed: false,
            reused: true,
            method: "workspace_install_failed_user_fallback",
            package: codexPackageSpec(options),
            npm: null,
            before: before.codex,
            codex: fallbackCodex,
            codexPath: fallbackCodex.path,
            playwright: {
              attempted: false,
              installed: false,
              reused: false,
              skipped: true,
              method: "workspace_install_failed_user_fallback",
              package: "",
              before: detectCodexPlaywrightRuntime(options, before.installDir),
              playwright: detectCodexPlaywrightRuntime(options, before.installDir),
              steps: [],
              timestamp: now()
            },
            steps: steps,
            error: String(installError),
            timestamp: now()
          };
        }
        throw installError;
      }
    } finally {
      lock.release();
    }
  }

  function firstWorkingCommand(candidates, versionArgs, extraPath) {
    if (activeProbeMemo === null) {
      return probeFirstWorkingCommand(candidates, versionArgs, extraPath);
    }
    var key = "command|" + candidates.map(function (candidate) { return trim(candidate); }).join("|") + "|"
      + (versionArgs || ["--version"]).join(" ") + "|" + trim(extraPath);
    if (!Object.prototype.hasOwnProperty.call(activeProbeMemo, key)) {
      activeProbeMemo[key] = probeFirstWorkingCommand(candidates, versionArgs, extraPath);
    }
    return activeProbeMemo[key];
  }

  function probeFirstWorkingCommand(candidates, versionArgs, extraPath) {
    var attempts = [];
    for (var i = 0; i < candidates.length; i++) {
      var candidate = trim(candidates[i]);
      if (!candidate.length) {
        continue;
      }
      var args = [candidate].concat(versionArgs || ["--version"]);
      var env = {};
      var candidateParent = "";
      try {
        candidateParent = parentPath(candidate);
      } catch (_ignoreCandidateParent) {}
      var pathPrefix = "";
      if (candidateParent.length) {
        pathPrefix = candidateParent;
        var npmMarker = "/lib/node_modules/npm/bin";
        var normalizedParent = candidateParent.replace(/\\/g, "/");
        var markerIndex = normalizedParent.indexOf(npmMarker);
        if (markerIndex > 0) {
          pathPrefix = pathPrefix + String(File.pathSeparator) + normalizedParent.substring(0, markerIndex) + "/bin";
        }
      }
      if (trim(extraPath).length) {
        pathPrefix = pathPrefix.length ? pathPrefix + String(File.pathSeparator) + trim(extraPath) : trim(extraPath);
      }
      if (pathPrefix.length) {
        env.PATH = pathPrefix + String(File.pathSeparator) + String(System.getenv("PATH") || "");
      }
      var probe = runCommand(args, { timeoutMs: 10000, env: env });
      var versionText = trim((probe.stdout || "") + "\n" + (probe.stderr || ""));
      attempts.push({
        path: candidate,
        ok: probe.ok,
        exitCode: probe.exitCode,
        version: versionText.split(/\r?\n/)[0] || "",
        error: probe.error
      });
      if (probe.ok) {
        return {
          found: true,
          path: candidate,
          version: versionText.split(/\r?\n/)[0] || "",
          attempts: attempts
        };
      }
    }
    return {
      found: false,
      path: "",
      version: "",
      attempts: attempts
    };
  }

  function existingCommandFile(candidate) {
    var value = trim(candidate);
    if (!value.length) {
      return null;
    }
    var file = new File(value);
    if (file.isFile()) {
      return file;
    }
    if (!isWindows() || /\.[A-Za-z0-9]+$/.test(value)) {
      return null;
    }
    var extensions = [".exe", ".cmd", ".bat"];
    for (var i = 0; i < extensions.length; i++) {
      file = new File(value + extensions[i]);
      if (file.isFile()) {
        return file;
      }
    }
    return null;
  }

  var runtimePathIssues = [];
  var runtimePathIssueKeys = {};
  var WINDOWS_LONG_PATHS_DOC_URL = "https://learn.microsoft.com/en-us/windows/win32/fileio/maximum-file-path-limitation";

  function invalidWindowsCommandPath(value) {
    if (!isWindows()) { return false; }
    var path = String(value).replace(/^\\\\\?\\/, "");
    return /[\x00-\x1f"<>|?*]/.test(path) || /:/.test(path.replace(/^[A-Za-z]:/, ""));
  }

  function recordRuntimePathIssue(source, index, value, code) {
    if (!isWindows() || runtimePathIssues.length >= 12) { return; }
    var key = source + ":" + index + ":" + String(value) + ":" + code;
    if (runtimePathIssueKeys[key]) { return; }
    runtimePathIssueKeys[key] = true;
    // Never expose PATH contents: report only the location, length and failure category.
    runtimePathIssues.push({ source: source, index: index, pathLength: String(value).length, code: code });
  }

  function parseWindowsLongPathsEnabled(result) {
    if (!result || result.ok !== true) { return null; }
    var match = String(result.stdout || "").match(/LongPathsEnabled\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
    return match ? parseInt(match[1], 0) === 1 : null;
  }

  function probeWindowsLongPaths(workspaceRoot) {
    var cleanup = [], shortReady = false, testedLength = 0;
    try {
      var root = agentsDirectory(workspaceRoot).toPath();
      Files.createDirectories(root);
      var scratch = Files.createTempDirectory(root, "windows-path-check-");
      cleanup.push(scratch);
      var shortFile = scratch.resolve("short.tmp");
      cleanup.push(shortFile);
      Files.createFile(shortFile);
      shortReady = true;
      var current = scratch;
      for (var i = 0; String(current.resolve("long.tmp")).length < 280 && i < 12; i++) {
        current = current.resolve("segment012345678901234567890123456789");
        cleanup.push(current);
      }
      var longFile = current.resolve("long.tmp");
      cleanup.push(longFile);
      testedLength = String(longFile).length;
      Files.createDirectories(current);
      Files.createFile(longFile);
      return { status: "supported", testedLength: testedLength };
    } catch (_windowsLongPathProbeFailed) {
      return { status: shortReady ? "failed" : "unknown", testedLength: testedLength };
    } finally {
      for (var j = cleanup.length - 1; j >= 0; j--) {
        try { Files.deleteIfExists(cleanup[j]); } catch (_ignoreDiagnosticCleanup) {}
      }
    }
  }

  function agentsDirectoryPathBudget(workspaceRoot, options) {
    var root = filePath(agentsDirectory(workspaceRoot));
    var token = "aaaaaaaaaaaaaaaaaaaaaaaaaa";
    var tail = "logs/session/unified/00000000-0000-0000-0000-000000000000/chunks/" +
      "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json.aaaaaaaaaaaaaaaa.tmp";
    var sample = childPath(childPath(childPath(childPath(root, "vibe"), "c"), token), tail);
    var overhead = sample.length - root.length;
    var explicitHome = trim(options && options.vibeHome);
    var explicitInstall = trim(options && options.installDir);
    if (explicitInstall.length) { sample = childPath(childPath(childPath(explicitInstall, "c"), token), tail); }
    if (explicitHome.length) { sample = childPath(explicitHome, tail); }
    var maxRoot = 259 - overhead - 32;
    var configured = false;
    try { configured = trim(Engine.theApp.databaseObjectsManager.symbolsGetValue("assistant.agents.directory")).length > 0; } catch (_missingAgentsDirectorySymbol) {}
    return { symbol: "assistant.agents.directory", configured: configured, directory: root, rootLength: root.length,
      estimatedLongestPathLength: sample.length, pathLimit: 259, safetyMargin: 32, recommendedMaxRootLength: maxRoot,
      status: sample.length > 259 ? "too_long" : (sample.length + 32 <= 259 ? "within_budget" : "low_margin"),
      recommendation: "C:\\Tigo", estimateScope: explicitHome.length ? "explicit-vibe-home-journal" : (explicitInstall.length ? "explicit-vibe-install-journal" : "managed-vibe-3.0.4-journal") };
  }

  function windowsRuntimeDiagnostics(options, workspaceRoot) {
    if (!isWindows()) { return null; }
    options = options || {};
    var result = null, cache = null, cacheKey = "windows-path-diagnostics:" + hashShort(workspaceRoot + "|" + filePath(agentsDirectory(workspaceRoot)));
    try {
      cache = getRuntimeUpdateCache();
      var raw = cache.get(cacheKey);
      var cached = raw == null ? null : JSON.parse(String(raw));
      if (cached && now() - cached.checkedAt < 300000 && !boolValue(options.refreshUpdateCheck, false)) { result = cached; }
    } catch (_ignoreWindowsDiagnosticsCache) {}
    if (result === null && !boolValue(options.runtimePresenceOnly, false)) {
      var registryEnabled = null;
      try {
        var reg = new File(String(System.getenv("SystemRoot") || "C:\\Windows"), "System32/reg.exe");
        registryEnabled = parseWindowsLongPathsEnabled(runCommand([String(reg.getAbsolutePath()), "query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\FileSystem", "/v", "LongPathsEnabled"], { timeoutMs: 3000 }));
      } catch (_ignoreWindowsRegistryCheck) {}
      var probe = probeWindowsLongPaths(workspaceRoot);
      result = { registryEnabled: registryEnabled, fileSystemProbe: probe.status, testedLength: probe.testedLength, checkedAt: now() };
      try { if (cache !== null) { cache.put(cacheKey, JSON.stringify(result)); } } catch (_ignoreWindowsDiagnosticsCacheWrite) {}
    }
    result = result || { registryEnabled: null, fileSystemProbe: "not_checked", testedLength: 0, checkedAt: 0 };
    return {
      platform: "windows",
      agentsDirectory: agentsDirectoryPathBudget(workspaceRoot, options),
      longPaths: result,
      pathIssues: runtimePathIssues.slice(0),
      documentationUrl: WINDOWS_LONG_PATHS_DOC_URL
    };
  }

  function firstExistingCommand(candidates, extraPath) {
    var seen = {};
    var normalize = function (value) {
      var path = trim(value);
      // Quotes delimit Windows PATH entries; they are not part of the filename.
      if (isWindows() && path.length >= 2 && path.charAt(0) === '"' && path.charAt(path.length - 1) === '"') {
        path = path.substring(1, path.length - 1);
      }
      return path;
    };
    var find = function (value, source, index) {
      if (!value.length || seen[value]) {
        return null;
      }
      seen[value] = true;
      if (invalidWindowsCommandPath(value)) {
        recordRuntimePathIssue(source, index, value, "invalid_path");
        return null;
      }
      try {
        var file = existingCommandFile(value);
        if (file !== null) {
          return { found: true, path: filePath(file), version: "", attempts: [] };
        }
      } catch (_ignoreUnusableCommandPath) {
        // An invalid/inaccessible PATH entry must not break every provider's settings.
        recordRuntimePathIssue(source, index, value, "canonicalization_failed");
      }
      return null;
    };
    candidates = candidates || [];
    for (var i = 0; i < candidates.length; i++) {
      var candidate = normalize(candidates[i]);
      if (!candidate.length) {
        continue;
      }
      if (candidate.indexOf("/") >= 0 || candidate.indexOf("\\") >= 0 || new File(candidate).isAbsolute()) {
        var direct = find(candidate, "candidate", i + 1);
        if (direct !== null) {
          return direct;
        }
        continue;
      }
      var pathValue = trim(extraPath);
      var extraCount = pathValue.length ? pathValue.split(String(File.pathSeparator)).length : 0;
      var systemPath = String(System.getenv("PATH") || "");
      pathValue = pathValue.length ? pathValue + String(File.pathSeparator) + systemPath : systemPath;
      var directories = pathValue.split(String(File.pathSeparator));
      for (var p = 0; p < directories.length; p++) {
        var directory = normalize(directories[p]);
        if (directory.length) {
          // Search lazily: a usable managed runtime needs no global PATH scan.
          var found = find(String(new File(directory, candidate).getPath()), p < extraCount ? "extra_path" : "path", p < extraCount ? p + 1 : p - extraCount + 1);
          if (found !== null) {
            return found;
          }
        }
      }
    }
    return {
      found: false,
      path: "",
      version: "",
      attempts: []
    };
  }

  function installedNpmPackageVersion(installDir, packageName) {
    try {
      var packageFile = new File(childPath(childPath(codexNodeModulesPath(installDir), packageName), "package.json"));
      var descriptor = readJsonFile(packageFile);
      return descriptor && descriptor.version ? extractRuntimeVersion(descriptor.version) : "";
    } catch (_ignoreInstalledNpmPackageVersion) {
      return "";
    }
  }

  function pythonDistInfoVersion(directoryName, packageName) {
    var normalizedDirectory = trim(directoryName).toLowerCase().replace(/-/g, "_");
    var normalizedPackage = trim(packageName).toLowerCase().replace(/-/g, "_");
    var prefix = normalizedPackage + "_";
    var suffix = ".dist_info";
    if (normalizedDirectory.indexOf(prefix) !== 0 || normalizedDirectory.slice(-suffix.length) !== suffix) {
      return "";
    }
    return extractRuntimeVersion(normalizedDirectory.substring(prefix.length, normalizedDirectory.length - suffix.length));
  }

  function installedPythonPackageVersion(venvDir, packageName) {
    try {
      var roots = [new File(childPath(childPath(venvDir, "Lib"), "site-packages"))];
      var libDir = new File(childPath(venvDir, "lib"));
      var pythonDirs = libDir.isDirectory() ? libDir.listFiles() : null;
      for (var i = 0; pythonDirs !== null && i < pythonDirs.length; i++) {
        if (pythonDirs[i].isDirectory() && String(pythonDirs[i].getName()).indexOf("python") === 0) {
          roots.push(new File(pythonDirs[i], "site-packages"));
        }
      }
      for (var rootIndex = 0; rootIndex < roots.length; rootIndex++) {
        var entries = roots[rootIndex].isDirectory() ? roots[rootIndex].listFiles() : null;
        for (var entryIndex = 0; entries !== null && entryIndex < entries.length; entryIndex++) {
          if (!entries[entryIndex].isDirectory()) {
            continue;
          }
          var version = pythonDistInfoVersion(entries[entryIndex].getName(), packageName);
          if (version.length) {
            return version;
          }
        }
      }
    } catch (_ignoreInstalledPythonPackageVersion) {}
    return "";
  }

  function inspectVibeConfig(file) {
    var info = {
      path: filePath(file),
      exists: file.exists(),
      hasMcpServers: false,
      hasConvertigoServer: false,
      hasHttpTransport: false,
      bearerTokenEnv: "",
      endpoint: "",
      gatewayUrl: "",
      gatewayModels: "",
      providerNames: "",
      revealMode: false,
      noLog: false,
      flowEndpoint: "",
      valid: false
    };
    if (!info.exists) {
      return info;
    }
    var text = readTextFile(file);
    info.hasMcpServers = text.indexOf("[[mcp_servers]]") >= 0;
    // The managed MCP entry: `Convertigo`, else the `convertigo-flow` of a Flow-only home (vibeFlowFacade). The
    // auth and header fields are read from it.
    var managedBlock = null;
    var flowBlock = null;
    var blockPattern = /\[\[mcp_servers\]\]([\s\S]*?)(?=\n\[\[mcp_servers\]\]|$)/g;
    var blockMatch;
    var flowNamePattern = new RegExp("name\\s*=\\s*[\"']" + VIBE_FLOW_MCP_SERVER_NAME + "[\"']");
    while ((blockMatch = blockPattern.exec(text)) !== null) {
      var block = blockMatch[1];
      if (managedBlock === null && /name\s*=\s*["']Convertigo["']|name\s*=\s*["']convertigo["']/.test(block)) {
        managedBlock = block;
        info.hasConvertigoServer = true;
        var match = block.match(/url\s*=\s*["']([^"']+)["']/);
        info.endpoint = match ? match[1] : "";
      } else if (flowBlock === null && flowNamePattern.test(block)) {
        flowBlock = block;
        var flowUrlMatch = block.match(/url\s*=\s*["']([^"']+)["']/);
        info.flowEndpoint = flowUrlMatch ? flowUrlMatch[1] : "";
      }
    }
    info.flowOnly = managedBlock === null && flowBlock !== null;
    if (info.flowOnly) {
      managedBlock = flowBlock;
    }
    if (managedBlock !== null) {
      info.hasHttpTransport = /transport\s*=\s*["']http["']/.test(managedBlock);
      var bearerMatch = managedBlock.match(/api_key_env\s*=\s*["']([^"']+)["']/);
      info.bearerTokenEnv = bearerMatch ? bearerMatch[1] : "";
      // The quotes around the header keys are optional on purpose: the Bridge writes them
      // quoted, but the Vibe runtime re-serializes config.toml on every session start and
      // emits bare keys (`X-Convertigo-No-Log = "true"`). Requiring the quotes made every
      // header read back as absent, so the reuse check below never matched and the config
      // was rewritten at each start.
      var viewerPortMatch = managedBlock.match(/["']?X-Convertigo-Viewer-Debug-Port["']?\s*=\s*["'](\d+)["']/);
      info.viewerDebugPort = viewerPortMatch ? Number(viewerPortMatch[1]) : 0;
      var conversationMatch = managedBlock.match(/["']?X-Convertigo-Conversation-Id["']?\s*=\s*["']([^"']+)["']/);
      info.conversationId = conversationMatch ? conversationMatch[1] : "";
      info.revealMode = /["']?X-Convertigo-Reveal-Mode["']?\s*=\s*["']true["']/.test(managedBlock);
      info.noLog = /["']?X-Convertigo-No-Log["']?\s*=\s*["']true["']/.test(managedBlock);
    }
    info.gatewayUrl = parseVibeGatewayUrl(text);
    info.gatewayModels = parseVibeGatewayModels(text);
    info.providerNames = parseVibeProviderNames(text);
    info.playwrightEndpoint = "";
    info.playwrightCommand = "";
    var playwrightPattern = /\[\[mcp_servers\]\]([\s\S]*?)(?=\n\[\[mcp_servers\]\]|$)/g;
    var playwrightMatch;
    while ((playwrightMatch = playwrightPattern.exec(text)) !== null) {
      var playwrightBlock = playwrightMatch[1];
      if (!/name\s*=\s*["']playwright["']/.test(playwrightBlock)) {
        continue;
      }
      var cdpMatch = playwrightBlock.match(/"--cdp-endpoint",\s*"([^"]+)"/);
      info.playwrightEndpoint = cdpMatch ? cdpMatch[1] : "";
      // Only the list form is considered valid; a legacy string command is reported
      // empty so the config gets rewritten.
      var commandMatch = playwrightBlock.match(/\ncommand\s*=\s*\[\s*"((?:[^"\\]|\\.)*)"/);
      info.playwrightCommand = commandMatch ? commandMatch[1].replace(/\\(.)/g, "$1") : "";
      break;
    }
    info.valid = info.hasMcpServers && info.hasHttpTransport
      && (info.hasConvertigoServer ? info.endpoint.length > 0 : info.flowOnly === true && info.flowEndpoint.length > 0);
    return info;
  }

  // The managed config.toml is post-processed right after the Bridge writes it:
  // `lib_ConvertigoMCP._setupVibe` (called from installAgentSkills) rewrites the Convertigo
  // MCP `url` to its own `?jsonOnly=true` form, drops the `descriptorVersion` and
  // `toolsRevision` parameters the Bridge put there, and folds `[mcp_servers.auth.headers]`
  // into an inline table. The file therefore cannot be read back as the record of what the
  // Bridge intended: comparing the parsed `url` against the expected one NEVER matched, so
  // every single start rewrote a byte-identical file and pruned the MCP descriptor cache.
  // The intent is recorded beside config.toml instead, in a file nothing else touches.
  var VIBE_CONFIG_INTENT_FILE = ".convertigo-bridge-config";
  // The subset of the intent that describes the Convertigo/Flow/Playwright MCP server entries.
  // Only a change here invalidates the descriptor cache Vibe keyed on the previous entry.
  var VIBE_CONFIG_MCP_INTENT_KEYS = {
    bearerTokenEnv: true,
    endpoint: true,
    flowEndpoint: true,
    noLog: true,
    playwrightCommand: true,
    playwrightDisabledTools: true,
    playwrightEndpoint: true,
    playwrightGuard: true,
    playwrightFilesDir: true,
    revealMode: true,
    viewerDebugPort: true,
    conversationId: true,
    editProfile: true
  };

  function vibeConfigIntentFile(vibeHome) {
    return new File(vibeHome, VIBE_CONFIG_INTENT_FILE);
  }

  // Stable `key=value` lines: readable on disk, and comparable field by field.
  function vibeConfigIntent(expected) {
    expected = expected || {};
    var keys = [];
    for (var key in expected) {
      if (Object.prototype.hasOwnProperty.call(expected, key)) {
        keys.push(key);
      }
    }
    keys.sort();
    var lines = [];
    for (var i = 0; i < keys.length; i++) {
      lines.push(keys[i] + "=" + String(expected[keys[i]]));
    }
    return lines.join("\n");
  }

  function vibeConfigIntentSubset(intent, keys) {
    var lines = String(intent == null ? "" : intent).split(/\r?\n/);
    var kept = [];
    for (var i = 0; i < lines.length; i++) {
      var mark = lines[i].indexOf("=");
      if (mark > 0 && keys[lines[i].substring(0, mark)] === true) {
        kept.push(lines[i]);
      }
    }
    return kept.join("\n");
  }

  function readVibeConfigIntent(vibeHome) {
    if (!trim(vibeHome).length) {
      return "";
    }
    try {
      var file = vibeConfigIntentFile(vibeHome);
      return file.isFile() ? String(readTextFile(file)).replace(/\r\n?/g, "\n").replace(/\s+$/, "") : "";
    } catch (e) {
      return "";
    }
  }

  function writeVibeConfigIntent(vibeHome, intent) {
    if (!trim(vibeHome).length) {
      return false;
    }
    try {
      writeTextFile(vibeConfigIntentFile(vibeHome), String(intent == null ? "" : intent) + "\n");
      return true;
    } catch (e) {
      return false;
    }
  }

  // `_setupVibe` keeps the host and path of the MCP url but owns its query string, so only
  // the base is comparable against the file. The full url stays in the recorded intent.
  function mcpEndpointBaseUrl(endpoint) {
    var text = trim(endpoint);
    var mark = text.indexOf("?");
    return mark < 0 ? text : text.substring(0, mark);
  }

  function tomlString(value) {
    return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  }

  // GLM models routed by Mistral are not Vibe CLI defaults: the Bridge declares them in the
  // managed config.toml of the Vibe (personal Mistral account) profile. Newest first. `efforts`
  // are the reasoning_effort values Mistral accepts for the model.
  // `push: false` keeps a model known (its levels, its spec when a conversation still asks for
  // it) without declaring it in new homes. Existing config.toml files are left as they are.
  // The GLM presets are served through an additional provider rather than the native `mistral`
  // one, so Vibe forwards their reasoning_effort verbatim. The name must NOT be "mistral": Vibe
  // gives that exact name legacy treatment (`_is_legacy_mistral_provider_without_backend`,
  // `supports_browser_sign_in`) and `generic.py` adds `stream_options.stream_tool_calls` for it.
  // `mistral-direct` says what it is (Mistral's own OpenAI-compatible endpoint, same key) without
  // borrowing any of that. The dropped `stream_tool_calls` was checked against the live endpoint:
  // tool calls stream identically with and without it.
  var MANAGED_VIBE_GLM_PROVIDER = "mistral-direct";
  var MANAGED_VIBE_GLM_PRESETS = [
    { name: "zai-glm-5-3", alias: "glm-5-3", efforts: ["low", "high", "max"], provider: MANAGED_VIBE_GLM_PROVIDER, genericBackend: true },
    { name: "zai-glm-5-2", alias: "glm-5-2", efforts: ["low", "medium", "high", "max"], provider: MANAGED_VIBE_GLM_PROVIDER, genericBackend: true, push: false }
  ];

  function managedVibeGlmPreset(value) {
    var lower = trim(value).toLowerCase();
    for (var i = 0; i < MANAGED_VIBE_GLM_PRESETS.length; i++) {
      if (lower === MANAGED_VIBE_GLM_PRESETS[i].name || lower === MANAGED_VIBE_GLM_PRESETS[i].alias) { return MANAGED_VIBE_GLM_PRESETS[i]; }
    }
    return null;
  }

  function managedVibeGlmPresetBlock(preset) {
    return '[[models]]\nname = "' + preset.name + '"\nprovider = "' + preset.provider + '"\nalias = "' + preset.alias + '"\ninput_price = 1.4\noutput_price = 4.4\ncached_input_price = 0.14\nthinking = "high"\nsupports_images = ' + (VIBE_GLM_SUPPORTS_IMAGES ? 'true' : 'false') + '\n';
  }

  function vibeModelSpec(value) {
    var model = trim(value);
    var lower = model.toLowerCase();
    if (!model.length || lower === "default" || lower === "auto") {
      model = "vibe-thinking";
      lower = model;
    }
    if (lower === "vibe-thinking") {
      return {
        activeModel: "vibe-thinking",
        name: "mistral-vibe-cli-latest",
        alias: "vibe-thinking",
        thinking: "high",
        temperature: "1.0",
        inputPrice: "1.5",
        outputPrice: "7.5",
        cachedInputPrice: "0.15",
        supportsImages: true
      };
    }
    if (lower === "mistral-medium-3.5") {
      return {
        activeModel: "mistral-medium-3.5",
        name: "mistral-vibe-cli-latest",
        alias: "mistral-medium-3.5",
        thinking: "high",
        temperature: "1.0",
        inputPrice: "1.5",
        outputPrice: "7.5",
        cachedInputPrice: "0.15",
        supportsImages: true
      };
    }
    var glmPreset = managedVibeGlmPreset(lower);
    if (glmPreset !== null) {
      return {
        activeModel: glmPreset.alias,
        name: glmPreset.name,
        alias: glmPreset.alias,
        efforts: glmPreset.efforts,
        provider: glmPreset.provider,
        thinking: "high",
        temperature: "1.0",
        inputPrice: "1.4",
        outputPrice: "4.4",
        cachedInputPrice: "0.14",
        builtIn: false,
        supportsImages: VIBE_GLM_SUPPORTS_IMAGES
      };
    }
    return {
      activeModel: model,
      name: model,
      alias: model,
      thinking: "",
      temperature: "1.0",
      inputPrice: "0.0",
      outputPrice: "0.0",
      supportsImages: gatewayModelSupportsImages(model)
    };
  }

  function migrateManagedVibeModelPresets(text) {
    var removed = [];
    var presentPresets = {};
    var userManagedGlm = false;
    if (parseVibeGatewayUrl(text).length) {
      // Convertigo gateway profile: the model catalog is the gateway's, not Mistral's.
      return { text: String(text || ""), removed: [], added: false, migratedActiveModel: false };
    }
    var result = String(text || "").replace(/(^|\n)\[\[models\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g, function (match, prefix, block) {
      var name = parseTomlValue(block, "name");
      var alias = parseTomlValue(block, "alias");
      for (var presetIndex = 0; presetIndex < MANAGED_VIBE_GLM_PRESETS.length; presetIndex++) {
        var candidate = MANAGED_VIBE_GLM_PRESETS[presetIndex];
        if (name === candidate.name || alias === candidate.alias || alias === candidate.name) { presentPresets[candidate.name] = true; }
      }
      // A GLM entry with its own provider or alias belongs to the user: leave the file alone.
      // "mistral" is the provider managed GLM blocks used before the `mistral-direct` move, so it
      // still counts as ours; it is migrated below.
      var blockProvider = parseTomlValue(block, "provider");
      if (/^zai-glm-/i.test(name) && ((blockProvider !== "mistral" && blockProvider !== MANAGED_VIBE_GLM_PROVIDER) || (managedVibeGlmPreset(alias) === null && alias !== name))) {
        userManagedGlm = true;
      }
      var managed = parseTomlValue(block, "name") === "zai-glm-5-2"
        && parseTomlValue(block, "alias") === "zai-glm-5-2"
        && parseTomlValue(block, "provider") === "mistral"
        && parseTomlValue(block, "input_price") === "1.4"
        && parseTomlValue(block, "output_price") === "4.4"
        && parseTomlValue(block, "thinking") === "high";
      if (!managed) {
        return match;
      }
      removed.push("zai-glm-5-2");
      return match.replace(/(alias\s*=\s*["'])zai-glm-5-2(["'])/, "$1glm-5-2$2");
    });
    var glmImagesLine = "supports_images = " + (VIBE_GLM_SUPPORTS_IMAGES ? "true" : "false");
    result = result.replace(/((?:^|\n)\[\[models\]\]\s*\nname\s*=\s*["']zai-glm-[0-9.-]+["'][\s\S]*?)(supports_images\s*=\s*(?:true|false))/g, function (match, head, current) {
      return current === glmImagesLine ? match : head + glmImagesLine;
    });
    // Managed GLM blocks used to sit on the native `mistral` provider, whose backend collapses
    // every thinking level onto "high" (and turns "low" into the refused "none"). Move them onto
    // the generic `mistral-direct` provider so the level reaches the model untouched.
    var migratedProvider = false;
    if (!userManagedGlm) {
      result = result.replace(/((?:^|\n)\[\[models\]\]\s*\nname\s*=\s*["']zai-glm-[0-9.-]+["']\s*\nprovider\s*=\s*["'])mistral(["'])/g, function (match, head, tail) {
        migratedProvider = true;
        return head + MANAGED_VIBE_GLM_PROVIDER + tail;
      });
    }
    // Mistral returns structured thinking/text blocks. The generic OpenAI adapter
    // stringifies thinking dictionaries; Vibe's reasoning adapter parses both
    // channels and still forwards low/high/max without the native SDK mapping.
    result = result.replace(/(^|\n)\[\[providers\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g, function(match, prefix, block) {
      if (parseTomlValue(block, "name") !== MANAGED_VIBE_GLM_PROVIDER
          || parseTomlValue(block, "api_base") !== "https://api.mistral.ai/v1"
          || parseTomlValue(block, "backend") !== "generic") { return match; }
      return match.replace(/(api_style\s*=\s*["'])openai(["'])/, "$1reasoning$2");
    });
    result = result.replace(/(^|\n)\[\[models\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g, function(match, prefix, block) {
      var preset = managedVibeGlmPreset(parseTomlValue(block, "name"));
      if (preset === null || parseTomlValue(block, "provider") !== MANAGED_VIBE_GLM_PROVIDER
          || parseTomlValue(block, "alias") !== preset.alias
          || parseTomlValue(block, "cached_input_price").length) { return match; }
      return match.replace(/(output_price\s*=\s*4\.4[^\S\n]*)(\n|$)/, "$1\ncached_input_price = 0.14$2");
    });
    var migratedActiveModel = false;
    if (removed.length && /^\s*active_model\s*=\s*["']zai-glm-5-2["']/m.test(result)) {
      result = result.replace(/^(\s*active_model\s*=\s*["'])zai-glm-5-2(["'])/m, "$1glm-5-2$2");
      migratedActiveModel = true;
    }
    // GLM can be account-routed, but is not a guaranteed CLI default: declare every preset that
    // the config does not have yet, so a new GLM release reaches existing homes too.
    var addedPresets = [];
    for (var addIndex = 0; addIndex < MANAGED_VIBE_GLM_PRESETS.length; addIndex++) {
      var preset = MANAGED_VIBE_GLM_PRESETS[addIndex];
      if (!userManagedGlm && preset.push !== false && !presentPresets[preset.name]) {
        result = result.replace(/\s*$/, "") + "\n\n" + managedVibeGlmPresetBlock(preset);
        addedPresets.push(preset.alias);
      }
    }
    return {
      text: result.replace(/\n{3,}/g, "\n\n"),
      removed: removed,
      added: addedPresets.length > 0,
      addedPresets: addedPresets,
      migratedProvider: migratedProvider,
      migratedActiveModel: migratedActiveModel
    };
  }

  function migrateManagedVibeConfig(vibeHome) {
    var configFile = new File(vibeHome, "config.toml");
    if (!configFile.isFile()) {
      return { path: filePath(configFile), removed: [], migratedActiveModel: false };
    }
    var original = readTextFile(configFile);
    var patched = migrateManagedVibeModelPresets(original);
    if (patched.text !== original) {
      writeTextFile(configFile, patched.text);
    }
    return {
      path: filePath(configFile),
      removed: patched.removed,
      added: patched.added,
      migratedProvider: patched.migratedProvider,
      migratedActiveModel: patched.migratedActiveModel
    };
  }

  function writeLocalVibeConfig(vibeHome, mcpEndpoint, model, options) {
    var configDir = new File(vibeHome);
    ensureDirectory(configDir);
    var configFile = new File(configDir, "config.toml");
    var gateway = isConvertigoGatewayProfile(options);
    var gatewayOptions = options || {};
    if (gateway && trim(model).length && !trim(gatewayOptions.llmGatewayDefaultModel).length) {
      gatewayOptions = withVibeProfile(gatewayOptions, "convertigo");
      gatewayOptions.llmGatewayDefaultModel = model;
    }
    var specs = gateway ? vibeGatewayModelSpecs(gatewayOptions, vibeHome) : [vibeModelSpec(model)];
    var spec = specs[0];
    for (var activeIndex = 0; activeIndex < specs.length; activeIndex++) {
      if (specs[activeIndex].alias === specs[activeIndex].activeModel) {
        spec = specs[activeIndex];
        break;
      }
    }
    var lines = gateway ? [
      '# Generated by lib_ConvertigoAgentBridge (Convertigo gateway profile).',
      'active_model = "' + tomlString(spec.activeModel) + '"',
      'api_timeout = ' + VIBE_FIRST_OUTPUT_TIMEOUT,
      'api_stream_idle_timeout = ' + VIBE_STREAM_IDLE_TIMEOUT,
      'enable_system_trust_store = true',
      'enable_telemetry = false',
      'auto_compact_threshold = ' + (spec.compactThreshold || vibeCompactThresholdFor(spec.name)),
      'compaction_prompt_id = "' + VIBE_COMPACTION_PROMPT_ID + '"',
      '',
      '[[providers]]',
      'name = "convertigo"',
      'api_base = "' + tomlString(convertigoGatewayUrl(options)) + '"',
      'api_key_env_var = "' + CONVERTIGO_LLM_API_KEY_ENV + '"',
      'api_style = "openai"',
      'backend = "generic"',
      'reasoning_field_name = "reasoning_content"',
      '',
      '[providers.extra_headers]',
      ''
    ] : [
      '# Generated by lib_ConvertigoAgentBridge.',
      'active_model = "' + tomlString(spec.activeModel) + '"',
      'api_timeout = ' + VIBE_FIRST_OUTPUT_TIMEOUT,
      'api_stream_idle_timeout = ' + VIBE_STREAM_IDLE_TIMEOUT,
      'enable_system_trust_store = true',
      'enable_telemetry = false',
      'auto_compact_threshold = ' + (spec.compactThreshold || vibeCompactThresholdFor(spec.name)),
      'compaction_prompt_id = "' + VIBE_COMPACTION_PROMPT_ID + '"',
      '',
      '[[providers]]',
      'name = "mistral"',
      'api_base = "https://api.mistral.ai/v1"',
      'api_key_env_var = "MISTRAL_API_KEY"',
      'browser_auth_base_url = "https://console.mistral.ai"',
      'browser_auth_api_base_url = "https://console.mistral.ai/api"',
      'api_style = "openai"',
      'backend = "mistral"',
      'reasoning_field_name = "reasoning_content"',
      'project_id = ""',
      'region = ""',
      '',
      '[providers.extra_headers]',
      '',
      // Same endpoint and same MISTRAL_API_KEY as the provider above, but through Vibe's generic
      // OpenAI-style backend, which forwards reasoning_effort verbatim instead of squeezing it
      // into the mistralai SDK's Literal["none", "high"]. The managed GLM presets point here so
      // "low", "high" and "max" really are three distinct levels; Vibe's own models (and the
      // browser sign-in) stay on the native `mistral` provider above.
      '[[providers]]',
      'name = "' + MANAGED_VIBE_GLM_PROVIDER + '"',
      'api_base = "https://api.mistral.ai/v1"',
      'api_key_env_var = "MISTRAL_API_KEY"',
      'api_style = "reasoning"',
      'backend = "generic"',
      'reasoning_field_name = "reasoning_content"',
      '',
      '[providers.extra_headers]',
      ''
    ];
    // Top-level keys go before the first table.
    var policyLines = vibeToolPolicyLines(options);
    if (policyLines.length) {
      Array.prototype.splice.apply(lines, [lines.indexOf(''), 0].concat(policyLines));
    }
    for (var specIndex = 0; specIndex < specs.length; specIndex++) {
      var modelSpec = specs[specIndex];
      if (modelSpec.builtIn === true) {
        continue;
      }
      lines.push(
        '[[models]]',
        'name = "' + tomlString(modelSpec.name) + '"',
        'provider = "' + (gateway ? "convertigo" : trim(modelSpec.provider) || "mistral") + '"',
        'alias = "' + tomlString(modelSpec.alias) + '"',
        'temperature = ' + modelSpec.temperature,
        'input_price = ' + modelSpec.inputPrice,
        'output_price = ' + modelSpec.outputPrice,
        modelSpec.cachedInputPrice ? 'cached_input_price = ' + modelSpec.cachedInputPrice : '',
        modelSpec.thinking.length ? 'thinking = "' + tomlString(modelSpec.thinking) + '"' : '',
        'supports_images = ' + (modelSpec.supportsImages === true ? 'true' : 'false'),
        'auto_compact_threshold = ' + (modelSpec.compactThreshold || vibeCompactThresholdFor(modelSpec.name)),
        (modelSpec.contextWindow || vibeContextWindowFor(modelSpec.name)) ? 'max_context_length = ' + (modelSpec.contextWindow || vibeContextWindowFor(modelSpec.name)) : '',
        vibeMaxOutputTokensFor(modelSpec.name) ? 'max_output_tokens = ' + vibeMaxOutputTokensFor(modelSpec.name) : '',
        ''
      );
    }
    var flowFacade = vibeFlowFacade(mcpEndpoint, options);
    if (!flowFacade) {
      lines.push(
        '[[mcp_servers]]',
        'name = "Convertigo"',
        'transport = "http"',
        'url = "' + tomlString(vibeMcpTransportEndpoint(vibeLegacyMcpEndpoint(mcpEndpoint), options)) + '"',
        'startup_timeout_sec = 60.0',
        ''
      );
    }
    var authBlockLines = [
      '[mcp_servers.auth]',
      'type = "static"',
      'api_key_env = "' + tomlString(mcpBearerTokenEnv(options)) + '"',
      'api_key_header = "Authorization"',
      'api_key_format = "Bearer {token}"',
      ''
    ];
    if (!flowFacade && usesProtectedConvertigoMcp(mcpEndpoint, options)) {
      lines = lines.concat(authBlockLines);
      var authHeaderLines = vibeConfigMcpHeaderLines(options);
      if (authHeaderLines.length) {
        lines.push('[mcp_servers.auth.headers]');
        lines = lines.concat(authHeaderLines);
        lines.push('');
      }
    }
    // The Flow server of a Studio home: same engine, same token (CONVERTIGO_MCP_TOKEN) and the same headers as the
    // Convertigo server, plus the guidance version `_setupVibe` adds to that one. It is declared here only, never as
    // an ACP session server: a session server replaces the whole config entry, timeouts included.
    var flowMcpUrl = vibeExpectedFlowMcpUrl(mcpEndpoint, options);
    if (flowMcpUrl.length) {
      lines.push(
        '[[mcp_servers]]',
        'name = "' + VIBE_FLOW_MCP_SERVER_NAME + '"',
        'transport = "http"',
        'url = "' + tomlString(flowMcpUrl) + '"',
        'startup_timeout_sec = 60.0',
        'tool_timeout_sec = 600.0',
        ''
      );
      lines = lines.concat(authBlockLines);
      lines.push('[mcp_servers.auth.headers]');
      lines = lines.concat(vibeConfigMcpHeaderLines(options));
      lines.push('"X-Convertigo-Guidance-Version" = "' + tomlString(mcpProjectGuidanceVersion()) + '"', '');
    }
    var playwright = vibePlaywrightServer(options);
    if (playwright !== null) {
      lines.push(
        '# The Studio JxBrowser CDP endpoint is written here because this Vibe home is viewer-scoped.',
        '[[mcp_servers]]',
        'name = "playwright"',
        'transport = "stdio"',
        '# `command` is a list on purpose: Vibe shlex-splits a string command, which',
        '# breaks Windows paths (backslashes, spaces).',
        'command = ' + tomlArray([playwright.command]),
        'args = ' + tomlArray(playwright.args),
        'startup_timeout_sec = 30.0',
        '# the tools of the server Vibe does not offer the model (PLAYWRIGHT_MCP_EXCLUDED_TOOLS)',
        'disabled_tools = ' + tomlArray(PLAYWRIGHT_MCP_EXCLUDED_TOOLS),
        '',
        '[mcp_servers.env]',
        'PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1"',
        ''
      );
    }
    Array.prototype.push.apply(lines, vibeToolPolicyTables(options, vibeHome));
    var text = migrateManagedVibeModelPresets(lines.join("\n")).text;
    writeVibeCompactionPrompt(configDir);
    return {
      path: filePath(configFile),
      model: spec.activeModel,
      bytes: writeTextFile(configFile, text)
    };
  }

  // The default Vibe summary loses what a Convertigo build needs to resume: exact object names,
  // learned platform rules, test proofs and demo identifiers. config.toml selects this prompt.
  function writeVibeCompactionPrompt(configDir) {
    var promptsDir = new File(configDir, "prompts");
    ensureDirectory(promptsDir);
    writeTextFile(new File(promptsDir, VIBE_COMPACTION_PROMPT_ID + ".md"), [
      "CRITICAL: Respond with text only. Do NOT call any tools. Any tool call will be rejected.",
      "",
      "You are performing a CONTEXT CHECKPOINT COMPACTION for a Convertigo agent. Write the handoff summary another LLM will resume the task from.",
      "Exact names beat brevity: never paraphrase an object name, a path, a QName, a URL or an identifier.",
      "",
      "Keep, in this order:",
      "1. Target: the Convertigo Studio (workspace, port, browser URL) and the target project; the user's goal, constraints and language.",
      "2. Inventory: every object created or changed, with its exact name and current state (created, patched, validated, broken): connectors, transactions, sequences, pages, shared components, actions, styles, JS files, generated documents.",
      "3. Rules learned: decisions taken and why, platform behaviours discovered (what failed, the cause, the pattern that works), conventions to keep.",
      "4. Progress: the state of each batch (lot) and of each test, with its proof (tool call and result, log line, screenshot).",
      "5. Demo data: accounts, identifiers and passwords of the demo data set, sample records.",
      "6. Open problems and the exact next step.",
      "7. Resume rule (common skill, Long tasks): after this compaction, re-read docs/generated/PROGRESS.md in the target project when it exists and run databaseobject-tree-get on the target project before any change; trust them over this summary when they differ.",
      "",
      "Wrap the ENTIRE summary in <summary></summary> tags and output nothing outside them:",
      "",
      "<summary>",
      "...your handoff summary here...",
      "</summary>",
      ""
    ].join("\n"));
  }

  // Vibe keys its persistent tool cache on the serialized server entry, so a
  // rewritten config leaves the entries discovered under the previous one behind
  // forever. They are a pure cache, rebuilt on the next discovery.
  function pruneVibeDescriptorCache(vibeHome) {
    var report = { attempted: false, removed: [], errors: [] };
    var home = trim(vibeHome);
    if (!home.length) {
      return report;
    }
    try {
      var dir = new File(new File(home, "logs"), "mcp-descriptors");
      if (!dir.isDirectory()) {
        return report;
      }
      report.attempted = true;
      deleteDirectoryTree(dir, report.removed, report.errors, false);
    } catch (e) {
      report.errors.push({ path: home, error: String(e) });
    }
    return report;
  }

  function vibePlaywrightEnabled(options) {
    options = options || {};
    if (boolValue(options.disablePlaywrightMcp || options.skipPlaywrightMcpConfig, false)) {
      return false;
    }
    if (normalizeSkillProfile(options) === "nocode") {
      return false;
    }
    if (!resolvePlaywrightMcpCdpEndpoint(options).length) {
      return false;
    }
    if (trim(options.vibeHome).length) {
      return true;
    }
    var scopeOption = trim(options.vibeHomeScope || options.homeScope || options.scope);
    return !scopeOption.length || normalizeScope(scopeOption) === "conversation";
  }

  function vibePlaywrightServer(options) {
    options = options || {};
    if (!vibePlaywrightEnabled(options)) {
      return null;
    }
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "vibe"), workspaceRoot);
    if (!new File(childPath(childPath(codexNodeModulesPath(installDir), "@playwright/mcp"), "package.json")).isFile()) {
      return null;
    }
    // Vibe spawns stdio MCP servers from its Python process, whose PATH does not
    // include the Studio Node runtime: run the npx launcher through the explicit
    // node binary instead of relying on its shebang.
    // Each launch goes through the Playwright MCP guard (playwrightMcpGuardedLaunch): browser_wait_for in seconds.
    var direct = playwrightMcpDirectLaunch(options, installDir);
    var captures = vibePlaywrightFilesDir(options);
    if (direct !== null) {
      return playwrightMcpGuardedLaunch(options, direct, captures);
    }
    var npx = codexPlaywrightMcpCommand(options, installDir);
    var args = ["--prefix", codexNpmPrefix(installDir), codexPlaywrightMcpBinaryName(options), "--cdp-endpoint", resolvePlaywrightMcpCdpEndpoint(options), "--shared-browser-context"].concat(playwrightViewerInitArgs(installDir));
    var node = detectNodeRuntime(options);
    if (node.found && /\.js$/i.test(npx)) {
      return playwrightMcpGuardedLaunch(options, { command: node.path, args: [npx].concat(args) }, captures);
    }
    return playwrightMcpGuardedLaunch(options, { command: npx, args: args }, captures);
  }

  // The temporary folder of the conversation (agentTempDir, as the Vibe start computes it), where the Playwright guard
  // saves a capture named with a relative file name: Playwright MCP resolves it against the working directory, and a
  // screenshot landed at the root of the Studio plugin folder (Tigo test of 30/11). "" without a conversation, and for
  // a No Code session, whose folder is its own.
  function vibePlaywrightFilesDir(options) {
    options = options || {};
    var conversation = trim(options.conversationId);
    if (!conversation.length || normalizeSkillProfile(options) === "nocode") {
      return "";
    }
    var workspaceRoot = resolveWorkspaceRoot(options);
    return agentTempDir(normalizeDirectory(options.cwd, workspaceRoot, workspaceRoot), conversation, false);
  }

  function ensureVibePlaywrightRuntime(options, installDir) {
    if (boolValue(options.skipPlaywrightInstall || options.skipVibePlaywrightInstall, false)) {
      return { attempted: false, installed: false, reused: false, skipped: true, method: "skipped", steps: [], timestamp: now() };
    }
    try {
      return ensureCodexPlaywrightRuntime(options, installDir);
    } catch (playwrightError) {
      return { attempted: true, installed: false, reused: false, skipped: false, method: "npm", error: String(playwrightError), steps: [], timestamp: now() };
    }
  }

  function detectRuntime(options) {
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "vibe"), workspaceRoot);
    var venvDir = childPath(installDir, ".venv");
    var localPython = venvBinPath(venvDir, "python");
    var localVibe = venvBinPath(venvDir, "vibe");
    var localVibeAcp = venvBinPath(venvDir, "vibe-acp");
    var home = resolveVibeHome(options, installDir);
    var vibeHome = home.path;
    var mcpEndpoint = resolveMcpEndpoint(options);
    var model = vibeModelSpec(options.model || options.agentModel);
    var userHome = String(System.getProperty("user.home"));

    var homeLocalBin = childPath(userHome, ".local/bin");
    var pythonRuntime = detectPythonRuntime(options, localPython);

    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      venvDir: venvDir,
      vibeHome: vibeHome,
      home: publicHomeInfo(home),
      mcpEndpoint: mcpEndpoint,
      model: model.activeModel,
      python: pythonRuntime.command,
      pythonRuntime: pythonRuntime.runtime,
      uv: firstWorkingCommand([
        childPath(homeLocalBin, "uv"),
        "/opt/homebrew/bin/uv",
        "/usr/local/bin/uv",
        "uv"
      ], ["--version"]),
      vibe: firstWorkingCommand([
        localVibe,
        childPath(homeLocalBin, "vibe"),
        "/opt/homebrew/bin/vibe",
        "/usr/local/bin/vibe",
        "vibe"
      ], ["--version"]),
      vibeAcp: firstWorkingCommand([
        localVibeAcp,
        childPath(homeLocalBin, "vibe-acp"),
        "/opt/homebrew/bin/vibe-acp",
        "/usr/local/bin/vibe-acp",
        "vibe-acp"
      ], ["--version"]),
      config: {
        selected: vibeHome.length ? inspectVibeConfig(new File(vibeHome, "config.toml")) : {
          path: "",
          exists: false,
          hasMcpServers: false,
          hasConvertigoServer: false,
          hasHttpTransport: false,
          endpoint: "",
          valid: false
        },
        user: inspectVibeConfig(new File(new File(userHome, ".vibe"), "config.toml"))
      }
    };
  }

  function detectCodexRuntime(options) {
    options = options || {};
    var capabilityProfile = agentCapabilityProfile(options);
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "codex"), workspaceRoot);
    var codexHome = resolveCodexHome(options, installDir);
    var userHome = String(System.getProperty("user.home"));
    var command = firstWorkingCommand([
      trim(options.codexPath || options.commandPath),
      codexLocalBin(installDir),
      "/Applications/Codex.app/Contents/Resources/codex",
      childPath(childPath(userHome, ".local"), "bin/codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "codex"
    ], ["--version"], nodeRuntimeSearchPath(options));
    var mcp = {
      checked: false,
      ok: false,
      hasConvertigo: false,
      hasLegacy: false,
      hasFlow: false,
      hasManagedServer: false,
      managedServerName: capabilityProfile.mcpServerName,
      hasPlaywright: false,
      stdout: "",
      stderr: "",
      error: ""
    };
    if (command.found) {
      var env = codexRuntimeEnv(options, codexHome.path);
      var mcpProbe = runCommand([command.path, "mcp", "list"], { timeoutMs: 15000, env: env });
      mcp.checked = true;
      mcp.ok = mcpProbe.ok;
      mcp.stdout = mcpProbe.stdout;
      mcp.stderr = mcpProbe.stderr;
      mcp.error = mcpProbe.error;
      var mcpText = String((mcpProbe.stdout || "") + "\n" + (mcpProbe.stderr || "")).toLowerCase();
      mcp.hasConvertigo = mcpText.indexOf("convertigo") >= 0;
      mcp.hasLegacy = mcpListHasServer(mcpText, "convertigo");
      mcp.hasFlow = mcpListHasServer(mcpText, "convertigo-flow");
      mcp.hasManagedServer = mcpListHasServer(mcpText, capabilityProfile.mcpServerName);
      mcp.hasPlaywright = mcpText.indexOf("playwright") >= 0;
    }
    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      codexHome: codexHome.path,
      home: publicHomeInfo(codexHome),
      mcpEndpoint: resolveMcpEndpoint(options),
      codex: command,
      playwright: detectCodexPlaywrightRuntime(options, installDir),
      mcp: mcp
    };
  }

  function mcpListHasServer(text, serverName) {
    var escaped = String(serverName || "").toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!escaped.length) {
      return false;
    }
    return new RegExp("(^|[\\s|])" + escaped + "(?=[\\s|]|$)", "m").test(String(text || "").toLowerCase());
  }

  function inspectCodexMcpConfig(codexHome, options) {
    var capabilityProfile = agentCapabilityProfile(options || {});
    var result = {
      checked: true,
      ok: false,
      hasConvertigo: false,
      hasLegacy: false,
      hasFlow: false,
      hasManagedServer: false,
      managedServerName: capabilityProfile.mcpServerName,
      hasPlaywright: false,
      stdout: "",
      stderr: "",
      error: ""
    };
    try {
      var configFile = new File(codexHome, "config.toml");
      if (!configFile.isFile()) {
        result.error = "config.toml not found";
        return result;
      }
      var text = readTextFile(configFile).toLowerCase();
      result.hasConvertigo = text.indexOf("convertigo") >= 0 && text.indexOf("mcp") >= 0;
      result.hasLegacy = text.indexOf("[mcp_servers.convertigo]") >= 0;
      result.hasFlow = text.indexOf("[mcp_servers.convertigo-flow]") >= 0;
      result.hasManagedServer = text.indexOf("[mcp_servers." + capabilityProfile.mcpServerName.toLowerCase() + "]") >= 0;
      result.hasPlaywright = text.indexOf("playwright") >= 0 && text.indexOf("mcp") >= 0;
      result.ok = capabilityProfile.id === "nocode"
        ? result.hasManagedServer
        : result.hasLegacy && (!flowCapabilityAvailable() || result.hasFlow);
    } catch (error) {
      result.error = String(error);
    }
    return result;
  }

  function detectCodexRuntimePresence(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "codex"), workspaceRoot);
    var codexHome = resolveCodexHome(options, installDir);
    var userHome = String(System.getProperty("user.home"));
    var command = firstExistingCommand([
      trim(options.codexPath || options.commandPath),
      codexLocalBin(installDir),
      "/Applications/Codex.app/Contents/Resources/codex",
      childPath(childPath(userHome, ".local"), "bin/codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "codex"
    ], nodeRuntimeSearchPath(options));
    if (command.found && commandPathStartsWith(command, installDir)) {
      var version = installedNpmPackageVersion(installDir, npmPackageNameFromSpec(codexPackageSpec(options)));
      command.version = version.length ? "codex-cli " + version : "";
    }
    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      codexHome: codexHome.path,
      home: publicHomeInfo(codexHome),
      mcpEndpoint: resolveMcpEndpoint(options),
      codex: command,
      playwright: {
        installed: new File(childPath(codexNodeModulesPath(installDir), "@playwright/mcp/package.json")).isFile()
      },
      mcp: inspectCodexMcpConfig(codexHome.path, options)
    };
  }

  function detectRuntimePresence(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "vibe"), workspaceRoot);
    var venvDir = childPath(installDir, ".venv");
    var vibeHomeInfo = resolveVibeHome(options, installDir);
    var vibeHome = vibeHomeInfo.path;
    var userHome = String(System.getProperty("user.home"));
    var homeLocalBin = childPath(userHome, ".local/bin");
    var vibe = firstExistingCommand([
      venvBinPath(venvDir, "vibe"),
      childPath(homeLocalBin, "vibe"),
      "vibe"
    ], "");
    var vibeAcp = firstExistingCommand([
      venvBinPath(venvDir, "vibe-acp"),
      childPath(homeLocalBin, "vibe-acp"),
      "vibe-acp"
    ], "");
    if (commandPathStartsWith(vibe, venvDir) && commandPathStartsWith(vibeAcp, venvDir)) {
      var installedVersion = installedPythonPackageVersion(venvDir, "mistral-vibe");
      vibe.version = installedVersion.length ? "vibe " + installedVersion : "";
      vibeAcp.version = installedVersion.length ? "vibe-acp " + installedVersion : "";
    }
    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      venvDir: venvDir,
      vibeHome: vibeHome,
      home: publicHomeInfo(vibeHomeInfo),
      mcpEndpoint: resolveMcpEndpoint(options),
      model: vibeModelSpec(options.model || options.agentModel).activeModel,
      python: firstExistingCommand([
        venvBinPath(venvDir, "python"),
        childPath(homeLocalBin, "python3"),
        childPath(homeLocalBin, "python"),
        "python3",
        "python"
      ], ""),
      pythonRuntime: {},
      uv: firstExistingCommand([
        venvBinPath(venvDir, "uv"),
        childPath(homeLocalBin, "uv"),
        "uv"
      ], ""),
      vibe: vibe,
      vibeAcp: vibeAcp,
      config: {
        selected: vibeHome.length ? inspectVibeConfig(new File(vibeHome, "config.toml")) : {
          path: "",
          exists: false,
          hasMcpServers: false,
          hasConvertigoServer: false,
          hasHttpTransport: false,
          endpoint: "",
          valid: false
        },
        user: inspectVibeConfig(new File(new File(userHome, ".vibe"), "config.toml"))
      }
    };
  }

  function codexRuntimeEnv(options, codexHomePath) {
    var env = {};
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "codex"), workspaceRoot);
    var path = nodeRuntimeSearchPath(options);
    if (path.length) {
      env.PATH = path + String(File.pathSeparator) + String(System.getenv("PATH") || "");
    }
    if (trim(codexHomePath).length) {
      env.CODEX_HOME = trim(codexHomePath);
    }
    var cdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
    if (cdpEndpoint.length) {
      env.PLAYWRIGHT_MCP_CDP_ENDPOINT = cdpEndpoint;
      env.PLAYWRIGHT_MCP_SHARED_BROWSER_CONTEXT = "1";
    }
    applyManagedMcpEnvironment(env, options);
    return env;
  }

  function normalizeCodexReasoningEffort(value) {
    var effort = trim(value).toLowerCase();
    if (!effort.length || effort === "default" || effort === "auto") {
      return "";
    }
    if (effort === "very-high" || effort === "very_high" || effort === "extra-high" || effort === "extra_high") {
      return "xhigh";
    }
    if (effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh") {
      return effort;
    }
    return effort;
  }

  function codexReasoningLabel(effort) {
    var value = normalizeCodexReasoningEffort(effort);
    if (value === "low") {
      return "Low";
    }
    if (value === "medium") {
      return "Medium";
    }
    if (value === "high") {
      return "High";
    }
    if (value === "xhigh") {
      return "Very high";
    }
    // Other levels (minimal, max, ultra...) only need a capital letter to match the list.
    return value.length ? value.charAt(0).toUpperCase() + value.substring(1) : value;
  }

  function normalizeCodexReasoningLevels(levels) {
    var out = [];
    var seen = {};
    levels = levels || [];
    for (var i = 0; i < levels.length; i++) {
      var item = levels[i] || {};
      var effort = normalizeCodexReasoningEffort(item.effort || item.id || item.name);
      // An agent always needs thinking: whatever the CLI catalog advertises, a level that turns
      // reasoning off is never offered. `minimal` is kept: it is the weakest thinking level of
      // the GPT-5 family, not the absence of thinking.
      if (!effort.length || seen[effort] || reasoningLevelDisablesThinking(effort)) {
        continue;
      }
      seen[effort] = true;
      out.push({
        id: effort,
        label: codexReasoningLabel(effort),
        description: String(item.description || "")
      });
    }
    return out;
  }

  function normalizeCodexServiceTiers(model) {
    var tiers = [];
    var seen = {};
    var raw = (model && model.service_tiers) || [];
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i] || {};
      var id = trim(item.id || item.name);
      if (!id.length || seen[id]) {
        continue;
      }
      seen[id] = true;
      tiers.push({
        id: id,
        label: String(item.name || id),
        description: String(item.description || "")
      });
    }
    return tiers;
  }

  function normalizeCodexModelCatalog(catalog) {
    var models = [];
    var raw = catalog && catalog.models ? catalog.models : [];
    for (var i = 0; i < raw.length; i++) {
      var item = raw[i] || {};
      var id = trim(item.slug || item.id || item.name);
      if (!id.length || trim(item.visibility).toLowerCase() === "hide") {
        continue;
      }
      var reasoning = normalizeCodexReasoningLevels(item.supported_reasoning_levels || item.supportedReasoningLevels);
      var defaultReasoning = normalizeCodexReasoningEffort(item.default_reasoning_level || item.defaultReasoningLevel);
      // A model whose catalog default is an off/none level starts on the weakest offered one.
      if (defaultReasoning.length && reasoningLevelDisablesThinking(defaultReasoning) && reasoning.length) {
        defaultReasoning = reasoning[0].id;
      }
      models.push({
        id: id,
        label: String(item.display_name || item.displayName || id),
        description: String(item.description || ""),
        defaultReasoning: defaultReasoning,
        reasoningLevels: reasoning,
        serviceTiers: normalizeCodexServiceTiers(item),
        speedTiers: item.additional_speed_tiers || item.additionalSpeedTiers || [],
        priority: intValue(item.priority, 9999, -9999, 999999)
      });
    }
    models.sort(function (a, b) {
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      return a.label < b.label ? -1 : (a.label > b.label ? 1 : 0);
    });
    return models;
  }

  function compactCommandStatus(command) {
    command = command || {};
    return {
      found: command.found === true,
      path: String(command.path || ""),
      version: String(command.version || ""),
      error: String(command.error || "")
    };
  }

  function compactVibeConfig(config) {
    config = config || {};
    return {
      path: String(config.path || ""),
      exists: config.exists === true,
      hasConvertigoServer: config.hasConvertigoServer === true,
      hasHttpTransport: config.hasHttpTransport === true,
      bearerTokenEnv: String(config.bearerTokenEnv || ""),
      endpoint: String(config.endpoint || ""),
      valid: config.valid === true
    };
  }

  function compactCodexSetup(setup) {
    setup = setup || {};
    var mcp = setup.mcp || {};
    return {
      workspaceRoot: String(setup.workspaceRoot || ""),
      installDir: String(setup.installDir || ""),
      codexHome: String(setup.codexHome || ""),
      home: setup.home || {},
      mcpEndpoint: String(setup.mcpEndpoint || ""),
      codex: compactCommandStatus(setup.codex),
      mcp: {
        checked: mcp.checked === true,
        ok: mcp.ok === true,
        hasConvertigo: mcp.hasConvertigo === true,
        hasManagedServer: mcp.hasManagedServer === true,
        managedServerName: String(mcp.managedServerName || ""),
        error: String(mcp.error || "")
      }
    };
  }

  function compactVibeSetup(setup) {
    setup = setup || {};
    var config = setup.config || {};
    return {
      workspaceRoot: String(setup.workspaceRoot || ""),
      installDir: String(setup.installDir || ""),
      venvDir: String(setup.venvDir || ""),
      vibeHome: String(setup.vibeHome || ""),
      home: setup.home || {},
      mcpEndpoint: String(setup.mcpEndpoint || ""),
      model: String(setup.model || ""),
      python: compactCommandStatus(setup.python),
      uv: compactCommandStatus(setup.uv),
      vibe: compactCommandStatus(setup.vibe),
      vibeAcp: compactCommandStatus(setup.vibeAcp),
      config: {
        selected: compactVibeConfig(config.selected),
        user: compactVibeConfig(config.user)
      }
    };
  }

  function extractRuntimeVersion(value) {
    var match = String(value || "").match(/(\d+\.\d+(?:\.\d+)?(?:[-+][0-9A-Za-z.-]+)?)/);
    return match ? match[1] : "";
  }

  function compareRuntimeVersions(left, right) {
    var leftVersion = extractRuntimeVersion(left);
    var rightVersion = extractRuntimeVersion(right);
    if (!leftVersion.length || !rightVersion.length) {
      return 0;
    }
    var leftCore = leftVersion.split(/[+-]/)[0].split(".");
    var rightCore = rightVersion.split(/[+-]/)[0].split(".");
    var length = Math.max(leftCore.length, rightCore.length);
    for (var i = 0; i < length; i++) {
      var leftPart = parseInt(leftCore[i] || "0", 10);
      var rightPart = parseInt(rightCore[i] || "0", 10);
      if (leftPart < rightPart) {
        return -1;
      }
      if (leftPart > rightPart) {
        return 1;
      }
    }
    var leftPrerelease = leftVersion.indexOf("-") >= 0;
    var rightPrerelease = rightVersion.indexOf("-") >= 0;
    if (leftPrerelease !== rightPrerelease) {
      return leftPrerelease ? -1 : 1;
    }
    return 0;
  }

  // "mistral-vibe>=3.2.2,<3.3": pip takes the newest release of the managed line.
  function managedVibePackageRequirement() {
    var parts = MANAGED_VIBE_LINE.split(".");
    return "mistral-vibe>=" + MANAGED_VIBE_MINIMUM + ",<" + parts[0] + "." + (parseInt(parts[1], 10) + 1);
  }

  // A final release of the managed line (3.2.x from 3.2.2), not a pre-release (3.2.3rc1, 3.2.3.dev1, 3.2.3-beta.1).
  function vibeVersionInManagedLine(version) {
    var text = trim(version);
    return text.indexOf(MANAGED_VIBE_LINE + ".") === 0 && /^\d+\.\d+\.\d+$/.test(text)
      && compareRuntimeVersions(text, MANAGED_VIBE_MINIMUM) >= 0;
  }

  // The newest release of the managed line the registry check found (its version list, or its newest version for a
  // check cached before the list was kept), else the line's minimum: never a 3.3 or later.
  function managedVibeTargetVersion(latest) {
    latest = latest || {};
    var candidates = (latest.versions && typeof latest.versions.length === "number" ? latest.versions : []).concat([latest.latestVersion]);
    var target = MANAGED_VIBE_MINIMUM;
    for (var i = 0; i < candidates.length; i++) {
      var version = trim(candidates[i]);
      if (vibeVersionInManagedLine(version) && compareRuntimeVersions(version, target) > 0) {
        target = version;
      }
    }
    return target;
  }

  function runtimeUpdateStatus(provider, command, latest, source) {
    command = command || {};
    latest = latest || {};
    var installedVersion = extractRuntimeVersion(command.version);
    var availableVersion = extractRuntimeVersion(latest.latestVersion);
    // Vibe: the update action installs the newest release of the managed line, not necessarily the registry's newest
    // package. Apply this when reading old cached checks too, without changing the registry cache itself.
    var vibeTarget = provider === "vibe" ? managedVibeTargetVersion(latest) : "";
    var latestVersion = provider === "vibe" && availableVersion.length ? vibeTarget : availableVersion;
    return {
      provider: provider,
      installed: command.found === true,
      managed: command.found === true && latest.managedPathPrefix && commandPathStartsWith(command, latest.managedPathPrefix),
      path: String(command.path || ""),
      installedVersion: installedVersion,
      latestVersion: latestVersion,
      availableVersion: availableVersion,
      targetVersion: provider === "vibe" ? vibeTarget : latestVersion,
      checked: latest.checked === true,
      cached: latest.cached === true,
      updateAvailable: installedVersion.length > 0 && latestVersion.length > 0 && compareRuntimeVersions(installedVersion, latestVersion) < 0,
      source: source,
      error: String(latest.error || ""),
      checkedAt: Number(latest.checkedAt || 0),
      nextCheckAt: Number(latest.nextCheckAt || 0)
    };
  }

  function codexLatestVersion(options, setup) {
    options = options || {};
    if (!setup.codex || setup.codex.found !== true) {
      return {
        checked: false,
        latestVersion: "",
        error: "",
        checkedAt: 0,
        managedPathPrefix: String(setup.installDir || "")
      };
    }
    var packageName = npmPackageNameFromSpec(codexPackageSpec(options));
    var cacheKey = "codex:" + packageName;
    if (!boolValue(options.checkUpdates, false)) {
      var cachedLatest = readCachedRuntimeUpdate(cacheKey, setup.workspaceRoot);
      if (cachedLatest !== null) {
        cachedLatest.managedPathPrefix = String(setup.installDir || "");
        return cachedLatest;
      }
      return {
        checked: false,
        latestVersion: "",
        error: "",
        checkedAt: 0,
        managedPathPrefix: String(setup.installDir || "")
      };
    }
    var latest = cachedRuntimeUpdate(cacheKey, options, setup.workspaceRoot, function () {
      var npmRuntime = detectNpmRuntime(options);
      if (!npmRuntime.npm.found) {
        return {
          checked: true,
          latestVersion: "",
          error: "npm not found"
        };
      }
      var probe = runNpmCommand(npmRuntime.npm, ["view", packageName, "version", "--json"], {
        timeoutMs: intValue(options.updateCheckTimeoutMs, 20000, 1000, 120000)
      });
      var parsed = parseJsonSafe(probe.stdout, "");
      var value = typeof parsed === "string" ? parsed : probe.stdout;
      return {
        checked: true,
        latestVersion: extractRuntimeVersion(value),
        error: probe.ok ? "" : String(probe.stderr || probe.error || "npm version check failed")
      };
    });
    latest.managedPathPrefix = String(setup.installDir || "");
    return latest;
  }

  function vibeLatestVersion(options, setup) {
    options = options || {};
    if (!setup.vibe || setup.vibe.found !== true) {
      return {
        checked: false,
        latestVersion: "",
        error: "",
        checkedAt: 0,
        managedPathPrefix: String(setup.venvDir || "")
      };
    }
    var cacheKey = "vibe:mistral-vibe";
    if (!boolValue(options.checkUpdates, false)) {
      var cachedLatest = readCachedRuntimeUpdate(cacheKey, setup.workspaceRoot);
      if (cachedLatest !== null) {
        cachedLatest.managedPathPrefix = String(setup.venvDir || "");
        return cachedLatest;
      }
      return {
        checked: false,
        latestVersion: "",
        error: "",
        checkedAt: 0,
        managedPathPrefix: String(setup.venvDir || "")
      };
    }
    var latest = cachedRuntimeUpdate(cacheKey, options, setup.workspaceRoot, function () {
      if (!setup.python || !setup.python.found) {
        return {
          checked: true,
          latestVersion: "",
          error: "Python not found"
        };
      }
      var probe = runCommandCaptured([setup.python.path, "-m", "pip", "index", "versions", "mistral-vibe"], {
        proxyTargetUrl: "https://pypi.org",
        timeoutMs: intValue(options.updateCheckTimeoutMs, 20000, 1000, 120000)
      });
      var text = String((probe.stdout || "") + "\n" + (probe.stderr || ""));
      var match = text.match(/mistral-vibe\s*\(([^)]+)\)/i) || text.match(/Available versions:\s*([^\s,]+)/i);
      // The released versions, newest first: the update target is the newest of the managed line among them.
      var listed = text.match(/Available versions:\s*([^\r\n]+)/i);
      var versions = [];
      (listed ? listed[1].split(",") : []).forEach(function (item) {
        // as listed: a pre-release keeps its suffix (3.1.6rc1), so it is never taken for a release
        var version = trim(item);
        if (/^\d+(?:\.\d+)+[0-9A-Za-z.+\-]*$/.test(version) && versions.indexOf(version) < 0) {
          versions.push(version);
        }
      });
      return {
        checked: true,
        latestVersion: match ? extractRuntimeVersion(match[1]) : "",
        versions: versions,
        error: probe.ok ? "" : String(probe.stderr || probe.error || "PyPI version check failed")
      };
    });
    latest.managedPathPrefix = String(setup.venvDir || "");
    return latest;
  }

  function codexSettings(options, scoped) {
    options = optionsWithRequestFallbacks(options);
    var capabilityProfile = publicAgentCapabilityProfile(options);
    var presenceOnly = boolValue(options.runtimePresenceOnly, false);
    var setup = presenceOnly ? detectCodexRuntimePresence(options) : detectCodexRuntime(options);
    var runtime = runtimeUpdateStatus("codex", setup.codex, codexLatestVersion(options, setup), "npm");
    var source = {
      type: presenceOnly ? "presence" : "cli",
      command: String(setup.codex.path || ""),
      ok: presenceOnly && setup.codex.found === true,
      exitCode: -1,
      error: "",
      stderr: ""
    };
    var models = [];
    var bootstrap = null;
    var skills = null;
    if (setup.codex.found && !presenceOnly && trim(setup.codexHome).length) {
      try {
        bootstrap = bootstrapCodexHome(options, setup.codexHome, resolveMcpEndpoint(options));
      } catch (_ignoreCodexHomePrepare) {}
    }
    // Only a full request scoped to Codex can verify a configured login remotely. An overview
    // uses local status and the cached verdict so a Codex login cannot hold the other cards.
    var authentication = inspectCodexAuthentication(setup.codexHome);
    if (setup.codex.found) {
      authentication = codexRateLimitsAuthentication(options, setup.codexHome,
        scoped && !presenceOnly ? setup.codex.path : "", authentication, bootstrap && bootstrap.authenticationImported === true);
    }
    var authCheckFailed = scoped && !presenceOnly && authentication.configured === true && authentication.check && authentication.check.valid !== true;
    if (authCheckFailed) {
      source.error = authentication.check.timedOut ? "Provider settings check timed out" : "Codex authentication check failed";
      source.discoveryError = source.error;
    }
    if (setup.codex.found && !presenceOnly && !authCheckFailed && authentication.configured === true && trim(setup.codexHome).length) {
      try {
        skills = installAgentSkills(options, "codex", setup.codexHome);
        setup = detectCodexRuntime(options);
      } catch (_ignoreCodexSettingsSkills) {}
    }
    if (setup.codex.found && !presenceOnly && !authCheckFailed && authentication.configured === true) {
      source.command = setup.codex.path + " debug models";
      var probe = runCommandCaptured([setup.codex.path, "debug", "models"], {
        timeoutMs: intValue(options.settingsTimeoutMs || options.modelsTimeoutMs, 60000, 1000, 180000),
        env: codexRuntimeEnv(options, setup.codexHome)
      });
      source.ok = probe.ok;
      source.exitCode = probe.exitCode;
      source.error = probe.error;
      source.stderr = probe.stderr;
      if (probe.ok) {
        models = normalizeCodexModelCatalog(parseJsonSafe(probe.stdout, {}));
      }
    } else if (!setup.codex.found) {
      source.error = "Codex CLI not found";
    }
    var defaultModel = models.length ? models[0].id : "";
    return {
      id: "codex",
      label: "Codex",
      status: authCheckFailed ? "settings_error" : (setup.codex.found ? "ready" : "missing"),
      ready: !authCheckFailed && setup.codex.found === true,
      runtime: runtime,
      authentication: authentication,
      setup: compactCodexSetup(setup),
      bootstrap: bootstrap,
      skills: skills,
      source: source,
      defaultModel: defaultModel,
      models: models,
      catalogLoaded: models.length > 0,
      reasoningMode: "per_model",
      profileSupported: capabilityProfile.supportedProviders.indexOf("codex") >= 0,
      supports: {
        resume: true,
        stop: true,
        images: true,
        mcp: setup.mcp.hasManagedServer === true,
        reasoning: true,
        serviceTier: true
      },
      agentProfile: capabilityProfile
    };
  }

  function parseTomlValue(text, key) {
    var pattern = new RegExp("^\\s*" + key + "\\s*=\\s*['\\\"]?([^'\\\"\\n#]+)", "m");
    var match = String(text || "").match(pattern);
    return match ? trim(match[1]) : "";
  }

  function parseVibeModelsFromConfig(file) {
    var result = {
      path: filePath(file),
      exists: file.exists(),
      activeModel: "",
      models: []
    };
    if (!result.exists) {
      return result;
    }
    var text = readTextFile(file);
    result.activeModel = parseTomlValue(text, "active_model");
    var blockPattern = /\[\[models\]\]([\s\S]*?)(?=\n\[\[|\n\[|$)/g;
    var blockMatch;
    while ((blockMatch = blockPattern.exec(text)) !== null) {
      var block = blockMatch[1];
      var name = parseTomlValue(block, "name");
      var alias = parseTomlValue(block, "alias");
      var provider = parseTomlValue(block, "provider");
      var thinking = parseTomlValue(block, "thinking");
      var price = function (key) {
        var value = parseFloat(parseTomlValue(block, key));
        return isNaN(value) ? null : value;
      };
      var id = alias || name;
      if (!id.length) {
        continue;
      }
      result.models.push({
        id: id,
        label: id,
        configuredName: name,
        provider: provider,
        defaultReasoning: thinking,
        reasoningLevels: thinking.length ? [{
          id: thinking,
          label: thinking,
          description: "Configured by Vibe model"
        }] : [],
        serviceTiers: [],
        speedTiers: [],
        // Prices per million tokens, as written in the model block (input_price, cached_input_price, output_price).
        inputPrice: price("input_price"),
        cachedInputPrice: price("cached_input_price"),
        outputPrice: price("output_price")
      });
    }
    return result;
  }

  function vibeConfigRequiresAuthMigration(text) {
    var lines = String(text || "").split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) {
      if (trim(lines[i]) !== "[[mcp_servers]]") {
        continue;
      }
      var end = lines.length;
      for (var endIndex = i + 1; endIndex < lines.length; endIndex++) {
        var section = trim(lines[endIndex]);
        var nestedMcpSection = section === "[mcp_servers.headers]" ||
          section === "[mcp_servers.auth]" || section === "[mcp_servers.auth.headers]";
        if (/^\[\[.+\]\]$/.test(section) || (/^\[.+\]$/.test(section) && !nestedMcpSection)) {
          end = endIndex;
          break;
        }
      }
      var isConvertigo = false;
      var hasAuth = false;
      var hasLegacyHeaders = false;
      var hasParentInlineHeaders = false;
      var currentSection = "parent";
      for (var lineIndex = i + 1; lineIndex < end; lineIndex++) {
        var line = trim(lines[lineIndex]);
        if (/^\[.+\]$/.test(line)) {
          currentSection = line;
          hasAuth = hasAuth || line === "[mcp_servers.auth]";
          hasLegacyHeaders = hasLegacyHeaders || line === "[mcp_servers.headers]";
        } else if (currentSection === "parent") {
          isConvertigo = isConvertigo || /^name\s*=\s*["']Convertigo["']\s*$/.test(line);
          hasParentInlineHeaders = hasParentInlineHeaders || /^headers\s*=/.test(line);
        }
      }
      if (isConvertigo) {
        return hasAuth && (hasLegacyHeaders || hasParentInlineHeaders);
      }
    }
    return false;
  }

  function acpConfigOptions(value) {
    value = value || {};
    var options = value.configOptions || value.config_options || value;
    return options && typeof options.length !== "undefined" ? options : [];
  }

  function findAcpConfigOption(configOptions, id) {
    var wanted = trim(id).toLowerCase();
    var options = acpConfigOptions(configOptions);
    for (var i = 0; i < options.length; i++) {
      var option = options[i] || {};
      if (trim(option.id || option.configId || option.config_id || option.category).toLowerCase() === wanted) {
        return option;
      }
    }
    return null;
  }

  function normalizeAcpSelectOptions(option) {
    var result = [];
    var seen = {};
    var options = option && option.options ? option.options : [];
    for (var i = 0; i < options.length; i++) {
      var item = options[i] || {};
      var id = trim(item.value || item.id || item.name);
      if (!id.length || seen[id]) {
        continue;
      }
      seen[id] = true;
      result.push({
        id: id,
        label: String(item.name || item.label || id),
        description: String(item.description || "")
      });
    }
    return result;
  }

  function normalizeVibeAcpProviderSettings(configOptions, provider) {
    provider = provider || {};
    var modelOption = findAcpConfigOption(configOptions, "model");
    var thinkingOption = findAcpConfigOption(configOptions, "thinking");
    var modelChoices = normalizeAcpSelectOptions(modelOption);
    var convertigoMode = normalizeProvider(provider.id) === "convertigo";
    var gatewayAliases = convertigoMode && provider.gateway && provider.gateway.models ? provider.gateway.models : [];
    if (gatewayAliases.length) {
      // Vibe always advertises its built-in Mistral models; the Convertigo home has no key for
      // that provider, so only the gateway offer is selectable.
      var offered = [];
      for (var choiceIndex = 0; choiceIndex < modelChoices.length; choiceIndex++) {
        if (gatewayAliases.indexOf(modelChoices[choiceIndex].id) >= 0) { offered.push(modelChoices[choiceIndex]); }
      }
      if (offered.length) { modelChoices = offered; }
    }
    if (!modelChoices.length) {
      return provider;
    }
    // Vibe advertises `off` for its native models: an agent always needs thinking, so it never
    // reaches the offer, whatever the model or the backend behind it.
    var reasoningLevels = offeredReasoningLevels(normalizeAcpSelectOptions(thinkingOption));
    var defaultReasoning = trim(thinkingOption && (thinkingOption.currentValue || thinkingOption.current_value));
    var gatewayEfforts = convertigoMode && provider.gateway && provider.gateway.efforts ? provider.gateway.efforts : {};
    var preferredDefaultReasoning = convertigoMode ? CONVERTIGO_LLM_GATEWAY_THINKING : VIBE_DEFAULT_THINKING;
    var models = [];
    for (var i = 0; i < modelChoices.length; i++) {
      var model = modelChoices[i];
      var modelLevels = reasoningLevels, modelDefaultReasoning = defaultReasoning;
      var vibePreset = convertigoMode ? null : managedVibeGlmPreset(model.id);
      if (Object.prototype.hasOwnProperty.call(gatewayEfforts, model.id) || vibePreset !== null) {
        // Only the thinking levels whose provider reasoning_effort this model really accepts;
        // "off" is dropped for a model that requires an effort. The managed GLM presets run on a
        // generic provider on both profiles, so they offer their real levels in both.
        var accepted = vibePreset !== null ? vibePreset.efforts : gatewayEfforts[model.id];
        var usable = vibeThinkingLevelsFor(accepted, vibeModelUsesGenericBackend(model.id, convertigoMode));
        modelLevels = reasoningLevels.filter(function (level) {
          return usable.indexOf(String(level.id).toLowerCase()) >= 0;
        });
        modelDefaultReasoning = vibeDefaultThinkingFor(usable, defaultReasoning || preferredDefaultReasoning) || defaultReasoning;
      } else if (modelLevels.length) {
        // Native model: the accepted efforts are unknown, but the session default must still be
        // one of the offered levels, never the `off` the ACP catalog may currently sit on.
        modelDefaultReasoning = vibeDefaultThinkingFor(
          reasoningLevelIds(modelLevels),
          defaultReasoning || preferredDefaultReasoning
        );
      }
      models.push({
        id: model.id,
        label: model.label,
        description: model.description,
        configuredName: model.description,
        provider: convertigoMode ? "convertigo" : "mistral",
        defaultReasoning: modelDefaultReasoning,
        reasoningLevels: modelLevels,
        serviceTiers: [],
        speedTiers: []
      });
    }
    // Keep the logical Convertigo mode identity when the ACP catalog refreshes it.
    provider.id = normalizeProvider(provider.id) === "convertigo" ? "convertigo" : "vibe";
    provider.label = provider.label || (provider.id === "convertigo" ? "Convertigo" : "Vibe");
    provider.defaultModel = trim(modelOption.currentValue || modelOption.current_value) || models[0].id;
    var defaultOffered = false;
    for (var offeredIndex = 0; offeredIndex < models.length; offeredIndex++) {
      if (models[offeredIndex].id === provider.defaultModel) { defaultOffered = true; }
    }
    if (!defaultOffered) { provider.defaultModel = models[0].id; }
    provider.models = models;
    provider.catalogLoaded = true;
    provider.reasoningMode = reasoningLevels.length ? "runtime_selectable" : "model_bound";
    provider.supports = provider.supports || {};
    provider.supports.reasoning = reasoningLevels.length > 0;
    provider.source = provider.source || {};
    provider.source.type = "acp";
    provider.source.ok = true;
    provider.source.error = "";
    provider.source.settingsCached = false;
    provider.source.settingsCachedAt = 0;
    provider.source.modelCatalogRefreshRequired = false;
    delete provider.source.discoveryError;
    return provider;
  }

  function updateVibeProviderSettings(entry, configOptions, provider) {
    if (!entry || normalizeProvider(entry.provider) !== "vibe") {
      return provider || null;
    }
    var base = provider || entry.providerSettings || {
      id: "vibe",
      label: "Vibe",
      ready: true,
      status: "ready",
      source: {},
      supports: {
        resume: true,
        stop: true,
        images: false,
        mcp: true,
        reasoning: false,
        serviceTier: false
      }
    };
    base.settingsCacheKey = (normalizeProvider(base.id) === "convertigo" ? "convertigo:" : "") + providerSettingsCacheKey("vibe", entry.home && entry.home.path);
    var settings = normalizeVibeAcpProviderSettings(configOptions, base);
    if (!settings.models || !settings.models.length) {
      return settings;
    }
    entry.configOptions = acpConfigOptions(configOptions);
    entry.providerSettings = settings;
    entry.model = settings.defaultModel || entry.model || "";
    entry.reasoningEffort = providerDefaultReasoning(settings) || entry.reasoningEffort || "";
    // the MCP's verifier and image-describe follow the model chosen now (publishConversationVisionModel)
    publishConversationVisionModel(entry);
    writePersistentProviderSettingsCache(entry.workspaceRoot || "", [settings]);
    return settings;
  }

  function acpConfigOptionHasValue(option, value) {
    var wanted = trim(value);
    if (!option || !wanted.length) {
      return false;
    }
    var choices = normalizeAcpSelectOptions(option);
    for (var i = 0; i < choices.length; i++) {
      if (choices[i].id === wanted) {
        return true;
      }
    }
    return false;
  }

  // Vibe refuses a prompt or a change of its settings while it runs a turn ("A turn is already running", its app server
  // and its harness's _require_idle), and it can still be closing a turn an instant after it answered the prompt that
  // a stop cancelled. An immediate resend or model change after Stop could fail the new turn.
  // Vibe 3.2.2 answers a prompt sent during a turn with its own ACP error, -31010 "A prompt is already running in this
  // session. Wait for it to finish, or cancel it, before sending another." (vibe/acp/exceptions.py); a setting changed
  // during a turn still gets the 3.1 text.
  var VIBE_TURN_BUSY_PATTERN = /A (?:turn|prompt) is already running/i;
  var VIBE_PROMPT_BUSY_CODE = -31010;
  // Vibe still closing its previous turn: after a stop, the end of a turn or its own work outside a turn of the Bridge,
  // a refused prompt or setting is sent again every VIBE_BUSY_RETRY_MS for at most VIBE_BUSY_RETRY_MAX_MS.
  var VIBE_BUSY_RETRY_WINDOW_MS = 10000;
  var VIBE_BUSY_RETRY_MS = 250;
  var VIBE_BUSY_RETRY_MAX_MS = 15000;
  var VIBE_BUSY_PROGRESS_MS = 2000;
  var VIBE_TURN_BUSY_MESSAGE = "Tigo was still finishing a previous turn of this conversation, so this message was not sent. Send it again in a moment.";
  var vibeBusySleep = function (ms) {
    Thread.sleep(ms);
  };

  function vibeTurnBusyError(error) {
    if (error && typeof error === "object" && Number(error.code) === VIBE_PROMPT_BUSY_CODE) {
      return true;
    }
    var text;
    try {
      text = typeof error === "string" ? error : JSON.stringify(error);
    } catch (_ignoreBusyText) {
      text = String(error);
    }
    return VIBE_TURN_BUSY_PATTERN.test(String(text || ""));
  }

  // When Vibe last had a reason to still run a turn the Bridge does not see: a cancel, the end of a turn, its own work.
  function vibeBusyRecently(entry) {
    var last = Math.max(Number(entry.lastCancelAt || 0), Number(entry.lastTurnEndAt || 0), Number(entry.lastIdleActivityAt || 0));
    return last > 0 && now() - last < VIBE_BUSY_RETRY_WINDOW_MS;
  }

  function vibeSetConfigOption(entry, configId, value, timeoutMs) {
    var started = now();
    while (true) {
      try {
        return acpRequest(entry, "session/set_config_option", { sessionId: entry.sessionId, configId: configId, value: value }, timeoutMs);
      } catch (configError) {
        if (!vibeTurnBusyError(configError.acpError || String(configError)) || now() - started >= VIBE_BUSY_RETRY_MAX_MS) {
          throw configError;
        }
        vibeBusySleep(VIBE_BUSY_RETRY_MS);
      }
    }
  }

  // A start that finds the process in a turn keeps the model and effort it asks for the next prompt.
  function configureOrDeferVibeSession(entry, options, timeoutMs) {
    if (entry.turnActive === true) {
      var copy = {};
      for (var key in (options || {})) {
        if (Object.prototype.hasOwnProperty.call(options, key)) {
          copy[key] = options[key];
        }
      }
      entry.deferredSessionConfig = { options: copy, timeoutMs: timeoutMs };
      return null;
    }
    entry.deferredSessionConfig = null;
    return configureVibeSession(entry, options, timeoutMs);
  }

  function applyDeferredVibeSessionConfig(entry) {
    var deferred = entry.deferredSessionConfig;
    if (!deferred) {
      return;
    }
    entry.deferredSessionConfig = null;
    try {
      configureVibeSession(entry, deferred.options, deferred.timeoutMs || 30000);
    } catch (deferredError) {
      pushEvent(entry, "warning", { phase: "session/config", message: String(deferredError) });
    }
  }

  // Vibe refused a prompt: a turn of its own still runs. The turn's prompt is sent again, on a thread (the reader must not
  // wait), every VIBE_BUSY_RETRY_MS while Vibe may still be closing a turn (vibeBusyRecently), for at most
  // VIBE_BUSY_RETRY_MAX_MS; past that, or without such a reason, the turn ends as busy (turn/error, busy: true): the
  // message was not sent. A refused prompt that is not the turn's is no failure of the turn.
  function noteVibeTurnBusy(entry, key) {
    key = trim(key);
    if (entry.turnActive !== true || trim(entry.turnRequestId) !== key) {
      pushEvent(entry, "warning", {
        phase: "turn/admission",
        reason: "turn_busy",
        requestId: key,
        otherRequest: true,
        message: "Vibe refused a prompt sent while one of its turns ran; it was not sent."
      });
      return;
    }
    var at = now();
    if (!Number(entry.turnBusySince || 0)) {
      entry.turnBusySince = at;
    }
    var retry = !!entry.turnPromptParams && entry.turnInterrupted !== true
      && (Number(entry.turnBusyRetries || 0) > 0 || vibeBusyRecently(entry))
      && at - Number(entry.turnBusySince) < VIBE_BUSY_RETRY_MAX_MS;
    if (!retry) {
      pushEvent(entry, "turn/error", {
        requestId: key,
        method: "session/prompt",
        busy: true,
        retries: Number(entry.turnBusyRetries || 0),
        error: { code: "turn_busy", message: VIBE_TURN_BUSY_MESSAGE }
      });
      return;
    }
    entry.turnBusyRetries = Number(entry.turnBusyRetries || 0) + 1;
    var process = entry.process;
    var worker = new Thread(new Runnable({
      run: function () {
        try {
          vibeBusySleep(VIBE_BUSY_RETRY_MS);
        } catch (_ignoreBusySleep) {}
        retryVibeBusyPrompt(entry, key, process);
      }
    }), "lib_ConvertigoAgentBridge-vibe-busy-" + entry.handle);
    worker.setDaemon(true);
    worker.start();
  }

  function retryVibeBusyPrompt(entry, key, process) {
    if (entry.turnActive !== true || trim(entry.turnRequestId) !== key || entry.process !== process || !processAlive(entry.process)) {
      // the turn ended meanwhile (closed, restarted)
      return;
    }
    if (entry.turnInterrupted === true) {
      // a Stop while the message waited: Vibe never got it
      pushEvent(entry, "turn/end", { requestId: key, method: "session/prompt", result: { stopReason: "cancelled" } });
      return;
    }
    try {
      var pending = sendAcpRequest(entry, "session/prompt", entry.turnPromptParams);
      entry.turnRequestId = String(pending.id);
      pushEvent(entry, "turn/retry", { reason: "turn_busy", endedRequestId: key, requestId: pending.id, attempt: Number(entry.turnBusyRetries || 0) });
      if (entry.turnBusyNoted !== true && now() - Number(entry.turnBusySince || now()) >= VIBE_BUSY_PROGRESS_MS) {
        entry.turnBusyNoted = true;
        pushEvent(entry, "progress/message", { code: "turn_busy_wait", text: "Agent Bridge: Vibe is still closing its previous turn; the message goes as soon as it is done." });
      }
    } catch (retryError) {
      pushEvent(entry, "turn/error", { requestId: key, method: "session/prompt", busy: true, error: { code: "turn_busy", message: String(retryError) } });
    }
  }

  function configureVibeSession(entry, options, timeoutMs) {
    options = options || {};
    var requestedModel = trim(options.model || options.agentModel);
    var requestedReasoning = trim(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort);
    var configOptions = entry.configOptions || acpConfigOptions(entry.session);
    var modelOption = findAcpConfigOption(configOptions, "model");
    if (requestedModel.length && acpConfigOptionHasValue(modelOption, requestedModel) && requestedModel !== trim(modelOption.currentValue || modelOption.current_value)) {
      var modelResult = vibeSetConfigOption(entry, "model", requestedModel, timeoutMs);
      configOptions = acpConfigOptions(modelResult);
      updateVibeProviderSettings(entry, configOptions);
    } else if (requestedModel.length && !acpConfigOptionHasValue(modelOption, requestedModel)) {
      pushEvent(entry, "warning", {
        phase: "session/config",
        message: "Requested Vibe model is not available for this profile: " + requestedModel
      });
    }
    var thinkingOption = findAcpConfigOption(configOptions, "thinking");
    var convertigoSession = isConvertigoGatewayProfile(options) || (entry.providerSettings && normalizeProvider(entry.providerSettings.id) === "convertigo");
    if (thinkingOption) {
      // The thinking level is a session value while the reasoning_effort it produces depends on
      // the model and on the backend behind it: re-align it whenever the model or the level
      // changes, and never leave it on a level the model refuses ("off" leaves it with no effort
      // at all, and a model still on the native Mistral backend sends "none" for "low").
      var activeModelOption = findAcpConfigOption(configOptions, "model");
      var activeAlias = trim(activeModelOption && (activeModelOption.currentValue || activeModelOption.current_value)) || requestedModel;
      var currentThinking = trim(thinkingOption.currentValue || thinkingOption.current_value);
      var acceptedEfforts = null;
      if (convertigoSession) {
        acceptedEfforts = gatewayEffortsForAlias(options, activeAlias);
      } else {
        var presetForSession = managedVibeGlmPreset(activeAlias);
        acceptedEfforts = presetForSession === null ? null : presetForSession.efforts;
      }
      var usableThinking = vibeThinkingLevelsFor(acceptedEfforts, vibeModelUsesGenericBackend(activeAlias, convertigoSession));
      if (usableThinking === null) {
        // A native Vibe model: the efforts it accepts are unknown, but `off` is still refused, so
        // a session that arrives on it is clamped up to the weakest level Vibe offers.
        usableThinking = reasoningLevelIds(offeredReasoningLevels(normalizeAcpSelectOptions(thinkingOption)));
      }
      if (usableThinking !== null && usableThinking.length) {
        var askedThinking = requestedReasoning || currentThinking;
        // An explicit ask, an empty ask on a session already off a usable level, or no ask at all:
        // in every case the session ends up on an accepted level.
        var alignedThinking = askedThinking.length ? vibeThinkingFor(askedThinking, usableThinking) : vibeDefaultThinkingFor(usableThinking, currentThinking);
        if (alignedThinking.length && alignedThinking !== askedThinking) {
          pushEvent(entry, "warning", {
            phase: "session/config",
            message: "Thinking level " + (askedThinking || "(default)") + " is not accepted by " + activeAlias + "; using " + alignedThinking + "."
          });
        }
        if (alignedThinking.length) { requestedReasoning = alignedThinking; }
      }
    }
    if (requestedReasoning.length && acpConfigOptionHasValue(thinkingOption, requestedReasoning) && requestedReasoning !== trim(thinkingOption.currentValue || thinkingOption.current_value)) {
      var reasoningResult = vibeSetConfigOption(entry, "thinking", requestedReasoning, timeoutMs);
      configOptions = acpConfigOptions(reasoningResult);
      updateVibeProviderSettings(entry, configOptions);
    } else if (requestedReasoning.length && !acpConfigOptionHasValue(thinkingOption, requestedReasoning)) {
      pushEvent(entry, "warning", {
        phase: "session/config",
        message: "Requested Vibe thinking level is not available for this profile: " + requestedReasoning
      });
    }
    return updateVibeProviderSettings(entry, configOptions);
  }

  function vibeSettings(options) {
    options = optionsWithRequestFallbacks(options);
    var gatewayProfile = isConvertigoGatewayProfile(options);
    var presenceOnly = boolValue(options.runtimePresenceOnly, false);
    var capabilityProfile = publicAgentCapabilityProfile(options);
    var profileSupported = capabilityProfile.supportedProviders.indexOf("vibe") >= 0;
    // Settings read installed metadata; execution is checked by ACP discovery/start.
    var setup = detectRuntimePresence(options);
    var managedVibeReady = commandPathStartsWith(setup.vibe, setup.venvDir) && commandPathStartsWith(setup.vibeAcp, setup.venvDir);
    var runtimeCommand = managedVibeReady ? setup.vibe : { found: false, path: "", version: "" };
    var runtime = runtimeUpdateStatus("vibe", runtimeCommand, vibeLatestVersion(options, setup), "pypi");
    var skills = null;
    if (!presenceOnly && managedVibeReady && trim(setup.vibeHome).length) {
      var vibeConfigFile = new File(setup.vibeHome, "config.toml");
      if (vibeConfigFile.isFile() && vibeConfigRequiresAuthMigration(readTextFile(vibeConfigFile))) {
        skills = installAgentSkills(options, "vibe", setup.vibeHome);
        setup = detectRuntimePresence(options);
      }
    }
    var selectedFile = setup.vibeHome.length ? new File(setup.vibeHome, "config.toml") : null;
    var selected = selectedFile !== null ? parseVibeModelsFromConfig(selectedFile) : { path: "", exists: false, activeModel: "", models: [] };
    var user = gatewayProfile ? { path: "", exists: false, activeModel: "", models: [] } : parseVibeModelsFromConfig(new File(new File(String(System.getProperty("user.home")), ".vibe"), "config.toml"));
    var config = selected.exists ? selected : user;
    var models = config.models;
    // The Convertigo mode always lists the gateway offer, never what an older config.toml
    // still declares: the offer can change between two conversations.
    var gatewaySpecs = gatewayProfile ? vibeGatewayModelSpecs(options, setup.vibeHome) : [];
    if (gatewayProfile || (!models.length && setup.model)) {
      var settingSpecs = gatewayProfile ? gatewaySpecs : [vibeModelSpec(setup.model)];
      models = [];
      for (var settingIndex = 0; settingIndex < settingSpecs.length; settingIndex++) {
        var spec = settingSpecs[settingIndex];
        models.push({
          id: gatewayProfile ? spec.alias : spec.activeModel,
          label: gatewayProfile ? spec.alias : spec.activeModel,
          configuredName: spec.name,
          supportsImages: spec.supportsImages === true,
          provider: gatewayProfile ? "convertigo" : "mistral",
          defaultReasoning: spec.thinking,
          reasoningLevels: gatewayProfile && spec.efforts ? spec.efforts.map(function (level) {
            return { id: level, label: level, description: "Accepted by this gateway model" };
          }) : (spec.thinking.length ? [{
            id: spec.thinking,
            label: spec.thinking,
            description: "Configured by Vibe model"
          }] : []),
          serviceTiers: [],
          speedTiers: []
        });
      }
    }
    if (!gatewayProfile) {
      // A GLM preset declared in config.toml only carries one `thinking` value: expose the levels
      // the model really takes behind the `mistral-direct` generic provider, and a default it
      // accepts.
      for (var presetModelIndex = 0; presetModelIndex < models.length; presetModelIndex++) {
        var presetModel = models[presetModelIndex];
        var declaredPreset = managedVibeGlmPreset(presetModel.id);
        if (declaredPreset === null) { continue; }
        var presetLevels = vibeThinkingLevelsFor(declaredPreset.efforts, vibeModelUsesGenericBackend(presetModel.id, false));
        presetModel.defaultReasoning = vibeDefaultThinkingFor(presetLevels, presetModel.defaultReasoning);
        presetModel.reasoningLevels = presetLevels.map(function (level) {
          return { id: level, label: level, description: "Accepted by this Vibe model" };
        });
      }
    }
    // Whatever the profile and whatever config.toml or the gateway declared: `off` is never
    // offered, and no model is left defaulting to it.
    for (var offerIndex = 0; offerIndex < models.length; offerIndex++) {
      var offeredModel = models[offerIndex];
      offeredModel.reasoningLevels = offeredReasoningLevels(offeredModel.reasoningLevels);
      if (offeredModel.reasoningLevels.length) {
        offeredModel.defaultReasoning = vibeDefaultThinkingFor(
          reasoningLevelIds(offeredModel.reasoningLevels),
          offeredModel.defaultReasoning
        );
      } else if (reasoningLevelDisablesThinking(offeredModel.defaultReasoning)) {
        offeredModel.defaultReasoning = "";
      }
    }
    var gatewayAliases = [], gatewayEfforts = {}, gatewayClaudeModels = {};
    for (var aliasIndex = 0; aliasIndex < gatewaySpecs.length; aliasIndex++) {
      gatewayAliases.push(gatewaySpecs[aliasIndex].alias);
      if (gatewaySpecs[aliasIndex].efforts) { gatewayEfforts[gatewaySpecs[aliasIndex].alias] = gatewaySpecs[aliasIndex].efforts; }
      // alias -> gateway name of the models the Claude harness runs (applyGatewayOfferToProvider)
      if (gatewayClaudeModel(gatewaySpecs[aliasIndex].name)) { gatewayClaudeModels[gatewaySpecs[aliasIndex].alias] = gatewaySpecs[aliasIndex].name; }
    }
    var configuredDefault = trim(config.activeModel);
    // The Convertigo mode's default is the model nobody chose, not the active_model the last session wrote.
    if (gatewayProfile) {
      configuredDefault = gatewayAliases.length ? convertigoGatewayPreferredAlias(gatewayAliases) : "";
    }
    var defaultModel = configuredDefault || setup.model || (models.length ? models[0].id : "");
    var provider = {
      id: gatewayProfile ? "convertigo" : "vibe",
      label: gatewayProfile ? "Convertigo" : "Vibe",
      // The Convertigo mode is a logical provider; `harness` names the CLI actually
      // driving it so the Assistant never hard-codes Vibe for it.
      harness: "vibe",
      profile: resolveVibeProfile(options),
      gateway: gatewayProfile ? { url: convertigoGatewayUrl(options), model: gatewaySpecs.length ? gatewaySpecs[0].name : convertigoGatewayModel(options), models: gatewayAliases, efforts: gatewayEfforts, claudeModels: gatewayClaudeModels, apiKeyEnv: CONVERTIGO_LLM_API_KEY_ENV } : null,
      identity: gatewayProfile ? { email: studioOwnerEmail() } : null,
      status: profileSupported ? (managedVibeReady ? "ready" : "missing") : "unsupported_profile",
      ready: profileSupported && managedVibeReady,
      runtime: runtime,
      authentication: gatewayProfile && convertigoGatewayKeyRejected
        ? rejectedGatewayKeyAuthentication(options)
        : (gatewayProfile && convertigoGatewayBlocked !== null ? blockedGatewayAuthentication(options)
          : inspectVibeAuthentication(setup.vibeHome, resolveVibeProfile(options), options)),
      setup: compactVibeSetup(setup),
      skills: skills,
      source: {
        type: config.exists ? "config" : "fallback",
        path: config.path,
        ok: config.exists || models.length > 0,
        error: config.exists || models.length > 0 ? "" : "Vibe config has no models"
      },
      defaultModel: defaultModel,
      models: models,
      catalogLoaded: config.exists && config.models.length > 0,
      reasoningMode: "model_bound",
      profileSupported: profileSupported,
      supports: {
        resume: true,
        stop: true,
        images: models.some(function (model) { return model.supportsImages === true; }),
        mcp: profileSupported && (setup.config.selected.valid || setup.config.user.hasConvertigoServer),
        reasoning: false,
        serviceTier: false
      },
      agentProfile: capabilityProfile
    };
    provider.settingsCacheKey = providerSettingsCacheKey("vibe", setup.vibeHome);
    if (gatewayProfile) {
      provider.settingsCacheKey = "convertigo:" + provider.settingsCacheKey;
    }
    provider = hydrateProviderSettingsFromCache(setup.workspaceRoot, provider, true);
    if (!presenceOnly && managedVibeReady && commandPathStartsWith({ path: setup.vibeHome }, setup.installDir)) {
      var presetUpdate = migrateManagedVibeConfig(setup.vibeHome);
      if (presetUpdate.removed.length || presetUpdate.added) {
        provider.source = provider.source || {};
        provider.source.modelCatalogRefreshRequired = true;
        provider.source.settingsCachedAt = 0;
        provider.source.modelPresetsRemoved = presetUpdate.removed;
        provider.source.activeModelMigrated = presetUpdate.migratedActiveModel;
      }
      var configuredModels = parseVibeModelsFromConfig(new File(setup.vibeHome, "config.toml")).models;
      if (configuredModels.some(function (model) {
        return !provider.models.some(function (cached) { return cached.id === model.id; });
      })) {
        provider.source.modelCatalogRefreshRequired = true;
        provider.source.settingsCachedAt = 0;
      }
    }
    return provider;
  }

  function canonicalFilePath(file) {
    if (file === null || typeof file === "undefined") {
      return "";
    }
    try {
      return String(file.getCanonicalPath());
    } catch (_ignoreCanonicalPath) {
      return filePath(file);
    }
  }

  function deleteDirectoryTree(file, removed, errors, nested) {
    if (file === null || !file.exists()) {
      return true;
    }
    if (file.isDirectory()) {
      var children = file.listFiles();
      if (children !== null) {
        for (var i = 0; i < children.length; i++) {
          if (!deleteDirectoryTree(children[i], removed, errors, true)) {
            return false;
          }
        }
      }
    }
    try {
      if (file["delete"]()) {
        if (nested !== true) {
          removed.push(filePath(file));
        }
        return true;
      }
    } catch (e) {
      errors.push({ path: filePath(file), error: String(e) });
      return false;
    }
    errors.push({ path: filePath(file), error: "delete returned false" });
    return false;
  }

  function removeDirectoryWhenEmpty(file, removed) {
    try {
      if (file !== null && file.isDirectory()) {
        var children = file.listFiles();
        if (children !== null && children.length === 0 && file["delete"]()) {
          removed.push(filePath(file));
        }
      }
    } catch (_ignoreRemoveEmptyDirectory) {}
  }

  function homeContainerPath(value) {
    var raw = trim(value);
    if (!raw.length) {
      return "";
    }
    var path = canonicalFilePath(new File(raw));
    if (!path.length) {
      return "";
    }
    var file = new File(path);
    var name = String(file.getName());
    if (name === "codex-home" || name === ".codex-home") {
      return canonicalFilePath(file.getParentFile());
    }
    return path;
  }

  function addProtectedHome(paths, value) {
    var path = homeContainerPath(value);
    if (path.length) {
      paths[path] = true;
    }
  }

  function homeContainsReferencedSession(file, sessionIds, depth) {
    if (file === null || !file.exists() || depth > 10) {
      return false;
    }
    if (file.isFile()) {
      var name = String(file.getName());
      for (var sessionId in sessionIds) {
        if (Object.prototype.hasOwnProperty.call(sessionIds, sessionId) && name.indexOf(sessionId) >= 0) {
          return true;
        }
      }
      return false;
    }
    var children = file.listFiles();
    if (children === null) {
      return false;
    }
    for (var i = 0; i < children.length; i++) {
      if (homeContainsReferencedSession(children[i], sessionIds, depth + 1)) {
        return true;
      }
    }
    return false;
  }

  function activeAgentStorageReferences(workspaceRoot) {
    var references = {
      conversationIds: {},
      homePaths: {},
      sessionIds: {},
      tombstones: []
    };
    var providers = ["codex", "vibe", "claude"];
    for (var providerIndex = 0; providerIndex < providers.length; providerIndex++) {
      var provider = providers[providerIndex];
      var usersRoot = new File(new File(agentsDirectory(workspaceRoot), provider), "users");
      if (!usersRoot.isDirectory()) {
        continue;
      }
      var userDirs = usersRoot.listFiles();
      if (userDirs === null) {
        continue;
      }
      for (var userIndex = 0; userIndex < userDirs.length; userIndex++) {
        var userDir = userDirs[userIndex];
        var conversationsDir = new File(userDir, "conversations");
        if (!conversationsDir.isDirectory()) {
          continue;
        }
        var conversationDirs = conversationsDir.listFiles();
        if (conversationDirs === null) {
          continue;
        }
        for (var conversationIndex = 0; conversationIndex < conversationDirs.length; conversationIndex++) {
          var conversationDir = conversationDirs[conversationIndex];
          var record = readJsonFile(new File(conversationDir, "conversation.json"));
          if (record === null) {
            continue;
          }
          if (record.deleted === true || trim(record.status).toLowerCase() === "deleted") {
            references.tombstones.push({
              dir: conversationDir,
              updatedAt: Number(record.updatedAt || record.createdAt || conversationDir.lastModified() || 0)
            });
            continue;
          }
          var conversationId = trim(record.conversationId || record.threadid || conversationDir.getName());
          if (conversationId.length) {
            references.conversationIds[conversationId] = true;
          }
          var externalSessionId = trim(record.externalSessionId || record.codexThreadId || record.sessionId);
          if (externalSessionId.length) {
            references.sessionIds[externalSessionId] = true;
          }
          if ((provider === "codex" || provider === "claude") && conversationId.length) {
            var expected = new File(
              new File(
                new File(
                  new File(
                    new File(agentsDirectory(workspaceRoot), provider),
                    "homes/users"
                  ),
                  userDir.getName()
                ),
                "conversations"
              ),
              stableId("conversation", conversationId)
            );
            addProtectedHome(references.homePaths, expected);
          }
          addProtectedHome(references.homePaths, record.codexHome || record.claudeHome || record.agentHome || "");
        }
      }
    }

    var registry = getRegistry();
    var iterator = registry.keySet().iterator();
    while (iterator.hasNext()) {
      var handle = String(iterator.next());
      var entry = registry.get(handle);
      if (entry && processAlive(entry.process)) {
        references.conversationIds[trim(entry.conversationId || handle)] = true;
        if (entry.home && entry.home.path) {
          addProtectedHome(references.homePaths, entry.home.path);
        }
      }
    }

    var pidProviders = ["codex", "claude"];
    for (var pidProviderIndex = 0; pidProviderIndex < pidProviders.length; pidProviderIndex++) {
      var pidDir = providerPidRegistryDir(workspaceRoot, pidProviders[pidProviderIndex]);
      if (pidDir === null || !pidDir.isDirectory()) {
        continue;
      }
      var pidFiles = pidDir.listFiles();
      if (pidFiles === null) {
        continue;
      }
      for (var pidIndex = 0; pidIndex < pidFiles.length; pidIndex++) {
        var pidFile = pidFiles[pidIndex];
        var pidRecord = readJsonFile(pidFile);
        var pid = pidRecord === null ? 0 : Number(pidRecord.pid || 0);
        if (pid > 0 && processHandleAlive(pid)) {
          references.conversationIds[trim(pidRecord.handle)] = true;
          addProtectedHome(references.homePaths, pidRecord.codexHome || "");
        } else {
          try { pidFile["delete"](); } catch (_ignoreDeadCleanupPidFile) {}
        }
      }
    }
    return references;
  }

  function cleanupConversationArtifacts(options, report) {
    var workspaceRoot = resolveWorkspaceRoot(options);
    var conversationId = trim(options.conversationId || options.threadid || options.handle);
    var handle = trim(options.handle || conversationId);
    var externalSessionId = trim(options.externalSessionId || options.codexThreadId || options.sessionId);
    var registry = getRegistry();
    var entry = handle.length ? registry.get(handle) : null;
    if (entry !== null && typeof entry !== "undefined") {
      stopConversationSubagents(entry, "its conversation was deleted");
      stopEntry(entry, true);
    }

    if (handle.length) {
      var pidFile = codexPidFile(workspaceRoot, handle);
      if (pidFile !== null && pidFile.isFile()) {
        var pidRecord = readJsonFile(pidFile);
        var pid = pidRecord === null ? 0 : Number(pidRecord.pid || 0);
        if (pid > 0 && processHandleAlive(pid)) {
          destroyPidTree(pid);
        }
        deleteDirectoryTree(pidFile, report.removed, report.errors);
      }
    }

    var leaseFile = viewerDebugPortLeaseFile({
      workspaceRoot: workspaceRoot,
      conversationId: conversationId
    });
    if (leaseFile !== null) {
      deleteDirectoryTree(leaseFile, report.removed, report.errors);
    }

    var userSlugs = {};
    var hasUserSlug = false;
    var userId = trim(options.userId);
    if (userId.length) {
      userSlugs[userPathSlug(userId)] = true;
      hasUserSlug = true;
    }
    var explicitUserKey = trim(options.userKey);
    if (explicitUserKey.length) {
      userSlugs[safePathPart(explicitUserKey)] = true;
      hasUserSlug = true;
    }
    if (!hasUserSlug) {
      userSlugs.studio = true;
    }
    var sessionIds = {};
    if (externalSessionId.length) {
      sessionIds[externalSessionId] = true;
    }

    for (var userSlug in userSlugs) {
      if (!Object.prototype.hasOwnProperty.call(userSlugs, userSlug)) {
        continue;
      }
      var conversationsRoot = new File(
        new File(
          new File(
            new File(agentsDirectory(workspaceRoot), "codex"),
            "homes/users"
          ),
          userSlug
        ),
        "conversations"
      );
      if (!conversationsRoot.isDirectory()) {
        continue;
      }
      var homes = conversationsRoot.listFiles();
      if (homes === null) {
        continue;
      }
      var expectedName = conversationId.length ? stableId("conversation", conversationId) : "";
      for (var homeIndex = 0; homeIndex < homes.length; homeIndex++) {
        var home = homes[homeIndex];
        var matchesConversation = expectedName.length && String(home.getName()) === expectedName;
        var matchesSession = externalSessionId.length && homeContainsReferencedSession(home, sessionIds, 0);
        if (matchesConversation || matchesSession) {
          deleteDirectoryTree(home, report.removed, report.errors);
        }
      }
      removeDirectoryWhenEmpty(conversationsRoot, report.removed);
    }
  }

  function cleanupOrphanedAgentStorage(options, report) {
    var workspaceRoot = resolveWorkspaceRoot(options);
    var current = now();
    var graceMs = intValue(
      options.orphanGraceSeconds,
      Math.floor(DEFAULT_STORAGE_ORPHAN_GRACE_MS / 1000),
      300,
      2592000
    ) * 1000;
    var references = activeAgentStorageReferences(workspaceRoot);
    var homesUsersRoot = new File(
      new File(
        new File(
          agentsDirectory(workspaceRoot),
          "codex"
        ),
        "homes"
      ),
      "users"
    );
    if (homesUsersRoot.isDirectory()) {
      var users = homesUsersRoot.listFiles();
      if (users !== null) {
        for (var userIndex = 0; userIndex < users.length; userIndex++) {
          var conversationsRoot = new File(users[userIndex], "conversations");
          if (!conversationsRoot.isDirectory()) {
            continue;
          }
          var homes = conversationsRoot.listFiles();
          if (homes === null) {
            continue;
          }
          for (var homeIndex = 0; homeIndex < homes.length; homeIndex++) {
            var home = homes[homeIndex];
            var homePath = canonicalFilePath(home);
            var protectedHome = references.homePaths[homePath] === true ||
              homeContainsReferencedSession(home, references.sessionIds, 0);
            var age = current - Number(home.lastModified() || 0);
            if (!protectedHome && age >= graceMs) {
              deleteDirectoryTree(home, report.removed, report.errors);
            } else {
              report.kept.push({
                path: filePath(home),
                reason: protectedHome ? "referenced" : "grace",
                ageMs: age
              });
            }
          }
          removeDirectoryWhenEmpty(conversationsRoot, report.removed);
        }
      }
    }

    for (var tombstoneIndex = 0; tombstoneIndex < references.tombstones.length; tombstoneIndex++) {
      var tombstone = references.tombstones[tombstoneIndex];
      if (current - tombstone.updatedAt >= graceMs) {
        deleteDirectoryTree(tombstone.dir, report.removed, report.errors);
      }
    }

    var leasesDir = new File(new File(agentsDirectory(workspaceRoot), "codex"), "viewer-debug-ports");
    if (leasesDir.isDirectory()) {
      var leases = leasesDir.listFiles();
      if (leases !== null) {
        for (var leaseIndex = 0; leaseIndex < leases.length; leaseIndex++) {
          var leaseFile = leases[leaseIndex];
          var lease = readJsonFile(leaseFile);
          var leaseConversationId = trim(lease && lease.conversationId);
          var leaseAge = current - Number((lease && lease.createdAt) || leaseFile.lastModified() || 0);
          if (references.conversationIds[leaseConversationId] !== true && leaseAge >= graceMs) {
            deleteDirectoryTree(leaseFile, report.removed, report.errors);
          }
        }
      }
      removeDirectoryWhenEmpty(leasesDir, report.removed);
    }
  }

  // The agent_cleanup_storage sequence may name its conversation in the request.
  C8O.agentBridge.cleanupStorage = function (options) {
    return cleanupAgentStorage(optionsWithRequestFallbacks(options || {}));
  };

  // Never reads the HTTP request: an internal caller such as settings() runs inside a request
  // that names the conversation being displayed, and an exact-conversation cleanup stops its
  // agent process, so a viewer opening a running conversation would kill its turn.
  function cleanupAgentStorage(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var report = {
      ok: true,
      status: "cleaned",
      workspaceRoot: workspaceRoot,
      removed: [],
      kept: [],
      errors: [],
      timestamp: now()
    };
    var exactConversation = trim(options.conversationId || options.threadid || options.handle).length > 0;
    var force = boolValue(options.force, exactConversation);
    var intervalMs = intValue(
      options.intervalSeconds,
      Math.floor(DEFAULT_STORAGE_CLEANUP_INTERVAL_MS / 1000),
      300,
      2592000
    ) * 1000;
    var marker = new File(new File(agentsDirectory(workspaceRoot), "codex"), STORAGE_CLEANUP_FILE);
    if (!exactConversation && !force) {
      var markerState = readJsonFile(marker);
      var nextCleanupAt = markerState === null ? 0 : Number(markerState.nextCleanupAt || 0);
      if (nextCleanupAt > report.timestamp) {
        report.status = "skipped";
        report.nextCleanupAt = nextCleanupAt;
        return report;
      }
    }
    if (exactConversation) {
      cleanupConversationArtifacts(options, report);
    } else {
      cleanupOrphanedAgentStorage(options, report);
      try {
        writeJsonFile(marker, {
          lastCleanupAt: report.timestamp,
          nextCleanupAt: report.timestamp + intervalMs,
          removedCount: report.removed.length,
          errorCount: report.errors.length
        });
        report.nextCleanupAt = report.timestamp + intervalMs;
      } catch (markerError) {
        report.errors.push({ path: filePath(marker), error: String(markerError) });
      }
    }
    report.ok = report.errors.length === 0;
    report.status = report.ok ? "cleaned" : "partial";
    return report;
  }

  // settings, timed like vibeStart (startup-timings.ndjson): the agent check of the Assistant panel goes through it
  C8O.agentBridge.settings = function (options) {
    var timer = startupTimer("settings", { provider: trim(options && (options.provider || options.agent)) });
    var outer = activeStartupTimer;
    var outerProbes = activeProbeMemo;
    activeStartupTimer = timer;
    activeProbeMemo = {};
    var result = null;
    try {
      result = agentSettingsSteps(options);
      return result;
    } finally {
      activeStartupTimer = outer;
      activeProbeMemo = outerProbes;
      writeStartupTimings(timer, trim(options && options.workspaceRoot), result && result.ok === false ? "error" : "ok");
    }
  };

  function agentSettingsSteps(options) {
    options = optionsWithRequestFallbacks(options);
    var presenceOnly = boolValue(options.runtimePresenceOnly, false);
    var rawProvider = trim(options.provider || options.agent || "").toLowerCase();
    var provider = (!rawProvider.length || rawProvider === "all" || rawProvider === "*" || rawProvider === "any") ? "" : normalizeProvider(rawProvider);
    var providers = [];
    // what each provider took, in the timings line of the read (providerMs)
    var providerMs = {};
    var providerBudgetMs = intValue(options.settingsTimeoutMs, 25000, 1000, 60000);
    var failedProvider = function (id, started, error, previous) {
      var timeout = now() - started >= providerBudgetMs || /timed out|timeout/i.test(String(error));
      var reason = timeout ? "Provider settings check timed out" : "Provider settings check failed";
      var failed = previous || { id: id, models: [], defaultModel: "" };
      failed.ready = false;
      failed.status = "settings_error";
      // Do not store a failed discovery as a refreshed catalog or expose subprocess output.
      failed.source = { ok: false, error: reason, discoveryError: reason };
      return failed;
    };
    var readProvider = function (id, read) {
      var started = now();
      try {
        providers.push(withinProviderSettingsBudget(providerBudgetMs, read));
      } catch (error) {
        providers.push(failedProvider(id, started, error, null));
      }
      providerMs[id] = now() - started;
    };
    // The Convertigo mode comes first: it is the zero-configuration default.
    if (!provider.length || provider === "convertigo") {
      readProvider("convertigo", function () { return vibeSettings(withVibeProfile(options, "convertigo")); });
    }
    if (!provider.length || provider === "codex") {
      readProvider("codex", function () { return codexSettings(options, provider === "codex"); });
    }
    if (!provider.length || provider === "vibe") {
      readProvider("vibe", function () { return vibeSettings(withVibeProfile(options, "mistral")); });
    }
    if ((!provider.length || provider === "claude") && typeof claudeSettings === "function") {
      readProvider("claude", function () { return claudeSettings(options); });
    }
    if (activeStartupTimer !== null) {
      activeStartupTimer.fields.providerMs = providerMs;
    }
    startupMark("settings/providers");
    var settingsWorkspaceRoot = trim(options.workspaceRoot);
    if (!settingsWorkspaceRoot.length) {
      for (var workspaceIndex = 0; workspaceIndex < providers.length; workspaceIndex++) {
        settingsWorkspaceRoot = trim(providers[workspaceIndex] && providers[workspaceIndex].setup && providers[workspaceIndex].setup.workspaceRoot);
        if (settingsWorkspaceRoot.length) {
          break;
        }
      }
    }
    var settingsCacheMaxAgeMs = intValue(options.settingsCacheMaxAgeMs || options.updateCheckCacheMs, DEFAULT_RUNTIME_UPDATE_CACHE_MS, 60000, 604800000);
    for (var cachedProviderIndex = 0; cachedProviderIndex < providers.length; cachedProviderIndex++) {
      var currentProvider = providers[cachedProviderIndex];
      var vibeFamily = normalizeProvider(currentProvider.id) === "vibe" || normalizeProvider(currentProvider.id) === "convertigo";
      currentProvider = hydrateProviderSettingsFromCache(settingsWorkspaceRoot, currentProvider, vibeFamily);
      if (presenceOnly) {
        currentProvider = requireCachedProviderConfiguration(currentProvider);
      }
      currentProvider = requireProviderAuthentication(currentProvider);
      if (!presenceOnly && vibeFamily && currentProvider.ready === true && typeof C8O.agentBridge.discoverVibeSettings === "function") {
        var refreshProviderSettings = gatewayModelCatalogRefreshRequested(options);
        if (refreshProviderSettings || !providerSettingsCacheFresh(currentProvider, settingsCacheMaxAgeMs)) {
          var spent = Number(providerMs[currentProvider.id] || 0);
          var started = now() - spent;
          try {
            currentProvider = withinProviderSettingsBudget(providerBudgetMs - spent, function () {
              return C8O.agentBridge.discoverVibeSettings(withVibeProfile(options, currentProvider.profile || (normalizeProvider(currentProvider.id) === "convertigo" ? "convertigo" : "mistral")), currentProvider);
            });
          } catch (error) {
            // A previously loaded catalogue stays usable while its refresh fails.
            if (currentProvider.catalogLoaded === false || !currentProvider.models || !currentProvider.models.length) {
              currentProvider = failedProvider(currentProvider.id, started, error, currentProvider);
            } else {
              currentProvider.source = currentProvider.source || {};
              currentProvider.source.discoveryError = "Provider catalog refresh did not finish";
            }
          }
        }
      }
      if (currentProvider.catalogLoaded === false) {
        currentProvider = requireCachedProviderConfiguration(currentProvider);
      }
      providers[cachedProviderIndex] = requireProviderAuthentication(currentProvider);
    }
    startupMark("settings/discover");
    if (!presenceOnly) {
      writePersistentProviderSettingsCache(settingsWorkspaceRoot, providers);
    }
    if (boolValue(options.savePreferences, false)) {
      var requestedRaw = {
        confirmed: true,
        provider: options.provider || options.agent || options.agentProvider,
        model: options.model,
        reasoning: options.reasoningEffort || options.reasoningLevel,
        serviceTier: options.serviceTier,
        updatedAt: now()
      };
      var requestedPreferences = savedAgentPreferences(requestedRaw, readPersistentAgentPreferences(settingsWorkspaceRoot, options), providers);
      if (requestedPreferences !== null) {
        writePersistentAgentPreferences(settingsWorkspaceRoot, options, requestedPreferences);
      }
    }
    var preferences = validatedAgentPreferences(readPersistentAgentPreferences(settingsWorkspaceRoot, options), providers);
    var defaultProvider = null;
    for (var i = 0; i < providers.length; i++) {
      if (providers[i].ready === true) {
        defaultProvider = providers[i];
        break;
      }
    }
    var defaults = {
      provider: defaultProvider !== null ? defaultProvider.id : "",
      model: defaultProvider !== null ? defaultProvider.defaultModel : "",
      reasoning: ""
    };
    if (defaultProvider !== null) {
      defaults.reasoning = providerDefaultReasoning(defaultProvider);
    }
    if (preferences !== null && preferences.confirmed === true) {
      defaults.provider = preferences.provider;
      defaults.model = preferences.model;
      defaults.reasoning = preferences.reasoning;
    }
    // Periodic orphan purge only, whatever conversation this settings request names.
    var storageCleanup = cleanupAgentStorage({
      workspaceRoot: settingsWorkspaceRoot
    });
    return {
      ok: providers.length > 0,
      status: providers.length ? "ready" : "empty",
      agentProfile: publicAgentCapabilityProfile(options),
      agentProfiles: publicAgentCapabilityProfiles(),
      defaults: defaults,
      preferences: preferences,
      providers: providers,
      diagnostics: windowsRuntimeDiagnostics(options, settingsWorkspaceRoot),
      storageCleanup: {
        status: storageCleanup.status,
        removedCount: storageCleanup.removed.length,
        errorCount: storageCleanup.errors.length,
        nextCleanupAt: storageCleanup.nextCleanupAt || 0
      },
      timestamp: now()
    };
  }


  function envKeys(env) {
    var keys = [];
    for (var key in env) {
      if (Object.prototype.hasOwnProperty.call(env, key)) {
        keys.push(String(key));
      }
    }
    keys.sort();
    return keys;
  }

  function normalizeCredentialsPolicy(value) {
    var policy = trim(value).toLowerCase();
    if (!policy.length) {
      return "explicit";
    }
    if (policy === "user" || policy === "home" || policy === "user_home" || policy === "userhome") {
      return "user-home";
    }
    if (policy === "vibe" || policy === "vibe_home" || policy === "vibehome") {
      return "vibe-home";
    }
    if (policy === "none" || policy === "off") {
      return "explicit";
    }
    if (policy === "explicit" || policy === "user-home" || policy === "vibe-home" || policy === "auto") {
      return policy;
    }
    return "explicit";
  }

  function mergeEnvFile(env, file, sourceName) {
    var parsed = readEnvFile(file);
    var source = {
      source: sourceName,
      path: parsed.path,
      exists: parsed.exists,
      keys: parsed.keys,
      injectedKeys: []
    };
    for (var i = 0; i < parsed.keys.length; i++) {
      var key = parsed.keys[i];
      if (!Object.prototype.hasOwnProperty.call(env, key) || env[key] === null || typeof env[key] === "undefined" || String(env[key]).length === 0) {
        env[key] = parsed.values[key];
        source.injectedKeys.push(key);
      }
    }
    return source;
  }

  function applyCredentialsPolicy(env, options, vibeHome) {
    var policy = normalizeCredentialsPolicy(options.credentialsPolicy || options.envPolicy);
    var report = {
      policy: policy,
      sources: [],
      injectedKeys: []
    };
    var userHome = String(System.getProperty("user.home"));
    if (policy === "vibe-home" || policy === "auto") {
      report.sources.push(mergeEnvFile(env, new File(vibeHome, ".env"), "vibe-home"));
    }
    if (policy === "user-home" || policy === "auto") {
      report.sources.push(mergeEnvFile(env, new File(new File(userHome, ".vibe"), ".env"), "user-home"));
    }
    var collected = {};
    for (var i = 0; i < report.sources.length; i++) {
      var injected = report.sources[i].injectedKeys || [];
      for (var j = 0; j < injected.length; j++) {
        collected[injected[j]] = true;
      }
    }
    for (var key in collected) {
      if (Object.prototype.hasOwnProperty.call(collected, key)) {
        report.injectedKeys.push(key);
      }
    }
    report.injectedKeys.sort();
    return report;
  }

  function publicHomeInfo(home) {
    home = home || {};
    return {
      scope: home.scope || "",
      path: home.path || "",
      explicit: home.explicit === true,
      userIdSet: !!trim(home.userId),
      conversationId: home.conversationId || "",
      projectId: home.projectId || "",
      error: home.error || ""
    };
  }

  function createEntry(handle, provider, protocol, command, cwd, env, ttlMillis, home, credentials, model) {
    return {
      handle: handle,
      provider: normalizeProvider(provider),
      model: trim(model),
      protocol: protocol || "acp",
      command: command.slice(0),
      cwd: cwd,
      envKeys: envKeys(env),
      home: publicHomeInfo(home),
      credentials: credentials || { policy: "explicit", sources: [], injectedKeys: [] },
      process: null,
      pid: 0,
      pidFile: "",
      workspaceRoot: "",
      writer: null,
      stdoutThread: null,
      stderrThread: null,
      codexSessionWatcherThread: null,
      codexSessionFile: "",
      codexSessionFileLineCount: 0,
      codexSessionWatchStartedAt: 0,
      codexSeenLineKeys: {},
      codexSeenLineOrder: [],
      events: Collections.synchronizedList(new ArrayList()),
      firstIndex: 0,
      nextIndex: 0,
      nextRequestId: 1,
      pending: new ConcurrentHashMap(),
      createdAt: now(),
      lastAccess: now(),
      ttlMillis: ttlMillis,
      status: "starting",
      phase: "spawn",
      sessionId: "",
      codexThreadId: "",
      codexRuntimeMode: "",
      activeTurnId: "",
      init: null,
      session: null,
      configOptions: [],
      providerSettings: null,
      lastError: "",
      lastCodexProgressMessage: "",
      lastCodexAnswerChunk: "",
      codexTurnEnded: false,
      // one prompt admitted at a time (claimPromptAdmission)
      admissionGate: newAdmissionGate(),
      closedAt: 0
    };
  }

  // The admission of a prompt checks that no turn runs, then sends it and starts the turn: two prompts of one
  // conversation (a resend, two tabs) both found no turn, both went to Vibe, which refused the second ("A turn is
  // already running"). The gate makes the check and the start one step. Replaced in tests.
  var newAdmissionGate = function () {
    try {
      return new Packages.java.util.concurrent.atomic.AtomicBoolean(false);
    } catch (_ignoreGate) {
      return null;
    }
  };

  // true when this request holds the entry's admission; an entry without gate (made by an older Bridge) is not gated.
  function claimPromptAdmission(entry) {
    var gate = entry && entry.admissionGate;
    if (!gate || typeof gate.compareAndSet !== "function") {
      return true;
    }
    var claimed = gate.compareAndSet(false, true);
    return claimed === true || String(claimed) === "true";
  }

  function releasePromptAdmission(entry) {
    var gate = entry && entry.admissionGate;
    if (gate && typeof gate.set === "function") {
      gate.set(false);
    }
  }

  // Public quota snapshots contain only limits, timestamps and aggregate usage.
  function quotaNumber(value) {
    if (value === null || typeof value === "undefined" || value === "") { return null; }
    var n = Number(value); return isFinite(n) && n >= 0 ? n : null;
  }
  function quotaWindow(id, used, reset, duration, status) {
    used = quotaNumber(used); reset = quotaNumber(reset);
    return { id: String(id || "account"), usedPercent: used === null ? null : Math.min(100, used),
      remainingPercent: used === null ? null : Math.max(0, 100 - used),
      resetsAt: reset, windowDurationMins: quotaNumber(duration), status: String(status || "") };
  }
  function updateWrapperQuota(entry, incoming) {
    incoming.provider = String(entry.provider || incoming.provider || "");
    incoming.source = "wrapper"; incoming.updatedAt = now();
    if (incoming.kind === "context" && entry.quota && entry.quota.kind === "limits") {
      entry.quota.context = incoming.context; entry.quota.updatedAt = incoming.updatedAt;
    } else { entry.quota = incoming; }
    entry.lastAccess = incoming.updatedAt; // Quota is exposed only by the private quota requestable.
  }
  function recordCodexQuota(entry, payload) {
    payload = payload || {}; var byId = payload.rateLimitsByLimitId; var snapshots = [];
    if (byId && typeof byId === "object") {
      for (var id in byId) { if (Object.prototype.hasOwnProperty.call(byId, id) && byId[id]) { snapshots.push({id:id, value:byId[id]}); } }
    }
    if (!snapshots.length && payload.rateLimits) { snapshots.push({id:payload.rateLimits.limitId || "account", value:payload.rateLimits}); }
    var windows = [];
    for (var i = 0; i < snapshots.length; i++) {
      var snapshot = snapshots[i].value;
      for (var j = 0; j < 2; j++) {
        var name = j === 0 ? "primary" : "secondary", w = snapshot[name];
        if (w) { windows.push(quotaWindow(snapshots[i].id + ":" + name, w.usedPercent, w.resetsAt, w.windowDurationMins, snapshot.rateLimitReachedType || "")); }
      }
    }
    updateWrapperQuota(entry, {available:windows.length > 0, kind:"limits", windows:windows});
  }
  function recordClaudeQuota(entry, info) {
    info = info || {}; var fraction = quotaNumber(info.utilization);
    var id = String(info.rateLimitType || info.rate_limit_type || "account"), status = String(info.status || "");
    var window = quotaWindow(id, fraction === null ? null : fraction * 100,
      info.resetsAt == null ? info.resets_at : info.resetsAt, null, status);
    var windows = entry.quota && entry.quota.kind === "limits" ? entry.quota.windows.slice(0) : [];
    var replaced = false;
    for (var i = 0; i < windows.length; i++) { if (windows[i].id === id) { windows[i] = window; replaced = true; } }
    if (!replaced) { windows.push(window); }
    updateWrapperQuota(entry, {available:!!status || fraction !== null, kind:"limits", windows:windows});
  }
  function recordClaudeUsage(entry, body) {
    body = body || {};
    var limits = body.rate_limits, windows = [];
    if (body.rate_limits_available === true && limits) {
      var names = ["five_hour", "seven_day", "seven_day_oauth_apps", "seven_day_opus", "seven_day_sonnet"];
      var append = function(id, value, duration) {
        if (!value) { return; }
        var reset = value.resets_at ? Date.parse(String(value.resets_at)) / 1000 : null;
        windows.push(quotaWindow(id, value.utilization, isFinite(reset) ? reset : null, duration, ""));
      };
      for (var i = 0; i < names.length; i++) { append(names[i], limits[names[i]], i === 0 ? 300 : 10080); }
      var scoped = limits.model_scoped || [];
      for (var j = 0; j < scoped.length; j++) {
        var label = trim(scoped[j] && scoped[j].display_name);
        if (label.length) { append("seven_day_" + label, scoped[j], 10080); }
      }
    }
    // get_usage utilization is already a percentage; rate_limit_event uses a fraction.
    updateWrapperQuota(entry, {available:windows.length > 0,kind:"limits",windows:windows});
  }

  // Short-lived metadata-only CLI process: initialize + usage, never a user
  // message, thread/new, session/new or inference. Credentials remain in the
  // managed home/environment; only normalized model/quota fields leave here.
  function readWrapperMetadata(provider, options, setup, includeUsage) {
    options = options || {};
    var home = provider === "claude" ? setup.claudeHome : setup.codexHome;
    var command = provider === "claude" ? setup.claude : setup.codex;
    var key = "wrapper-metadata:" + provider + ":" + String(home || "") + ":" + String(command.version || "");
    if (provider === "claude") {
      var authStamp = claudeCredentialsState(new File(home,CLAUDE_CREDENTIALS_FILE));
      key += ":" + authStamp.updatedAt + ":" + authStamp.expiresAt;
    }
    var cache = getRuntimeUpdateCache(), cached = cache.get(key);
    var maxAge = includeUsage ? 30000 : DEFAULT_RUNTIME_UPDATE_CACHE_MS;
    var refresh = boolValue(options.refreshModelCatalog || options.refreshProviderSettings || options.refreshUpdateCheck,false);
    if (!refresh && cached && now() - Number(cached.at) < maxAge) { return cached; }
    var result = {ok:false,models:cached && cached.models || [],quota:null,at:now()};
    var process = null, reader = null, writer = null;
    try {
      var args = provider === "claude"
        ? [command.path,"-p","--input-format","stream-json","--output-format","stream-json","--verbose","--strict-mcp-config","--mcp-config",'{"mcpServers":{}}',"--no-session-persistence"]
        : [command.path,"app-server","--listen","stdio://"];
      var pb = new ProcessBuilder(toJavaList(args));
      pb.directory(new File(setup.workspaceRoot));
      envObjectToMap(pb.environment(), provider === "claude" ? claudeRuntimeEnv(options,home) : codexRuntimeEnv(options,home));
      applyEngineProxyEnvironment(pb.environment(), agentProxyTargetUrl(provider, {}));
      pb.redirectError(Packages.java.lang.ProcessBuilder.Redirect.DISCARD);
      process = pb.start();
      writer = new BufferedWriter(new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8));
      reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
      var send = function(message) { writer.write(JSON.stringify(message));writer.newLine();writer.flush(); };
      send(provider === "claude" ? {type:"control_request",request_id:"metadata-init",request:{subtype:"initialize"}}
        : {id:1,method:"initialize",params:{clientInfo:{name:"ConvertigoQuota",version:"1"},capabilities:null}});
      var deadline = now() + settingsProbeTimeout(intValue(options.settingsTimeoutMs,20000,1000,60000));
      var buffer = "";
      while (now() < deadline && processAlive(process)) {
        if (!reader.ready()) { Thread.sleep(25);continue; }
        var character = reader.read();
        if (character < 0) break;
        if (character !== 10) {
          buffer += String.fromCharCode(character);
          continue;
        }
        var message = parseJsonSafe(buffer,null);
        buffer = "";
        if (!message) { continue; }
        if (provider === "claude" && message.type === "control_response") {
          var response = message.response || {};
          if (response.subtype !== "success") { break; }
          if (String(response.request_id) === "metadata-init") {
            result.models = normalizeClaudeModelCatalog((response.response || {}).models || []);
            if (!includeUsage) { result.ok = result.models.length > 0;break; }
            send({type:"control_request",request_id:"metadata-usage",request:{subtype:"get_usage",skip_behaviors:true}});
          } else if (String(response.request_id) === "metadata-usage") {
            var claudeEntry = {provider:"claude"};recordClaudeUsage(claudeEntry,response.response || {});
            result.quota = claudeEntry.quota;result.ok = true;break;
          }
        } else if (provider === "codex" && Number(message.id) === 1) {
          if (message.error) { break; }
          send({method:"initialized"});send({id:2,method:"account/rateLimits/read"});
        } else if (provider === "codex" && Number(message.id) === 2) {
          if (message.error) { break; }
          var codexEntry = {provider:"codex"};recordCodexQuota(codexEntry,message.result || {});
          result.quota = codexEntry.quota;result.ok = true;break;
        }
      }
    } catch (_metadataUnavailable) { /* Optional metadata must not fail settings or a turn. */ }
    finally {
      try { if (process !== null && processAlive(process)) { process.destroyForcibly();process.waitFor(2,TimeUnit.SECONDS); } } catch (_metadataStop) {}
      try { if (writer !== null) { writer.close(); } } catch (_metadataWriter) {}
      try { if (reader !== null) { reader.close(); } } catch (_metadataReader) {}
    }
    // A model-only probe must not suppress the first usage read for 30 seconds.
    if (!includeUsage) { result.at = now() - 30001; }
    cache.put(key,result);return result;
  }

  function readWrapperAccountQuota(options) {
    var provider = normalizeProvider(options.provider);
    if (provider !== "claude" && provider !== "codex") { return null; }
    // The private facade supplies the authenticated identity, never caller paths.
    var scoped = {userId:trim(options.userId),homeScope:"user",runtimePresenceOnly:true};
    if (!scoped.userId.length) { return null; }
    var setup = provider === "claude" ? detectClaudeRuntimePresence(scoped) : detectCodexRuntimePresence(scoped);
    var runtime = provider === "claude" ? setup.claude : setup.codex;
    if (!runtime.found) { return null; }
    var home = provider === "claude" ? setup.claudeHome : setup.codexHome;
    var auth = provider === "claude" ? inspectClaudeAuthentication(home) : inspectCodexAuthentication(home);
    if (auth.configured !== true) { return null; }
    return readWrapperMetadata(provider,scoped,setup,true).quota;
  }
  // Vibe 2.26's unified harness leaves cachedTokens at 0 in its usage updates, while its session journal logs the real
  // usage of every model request (action_result records of type completion_succeeded). Totals are kept per journal
  // segment with the byte offset already read: an update only reads what was appended, and a segment that rotates out
  // of journal/ keeps its count.
  // The same journal holds the tool results: the Convertigo MCP tools that call a second gateway model return their
  // own usage and gateway cost. image-describe (a vision model for agents whose model cannot read images) and the text
  // review of project-lint go per model in `vision`; browser-verify and subagent-run (a sub-agent run, several model
  // calls) go per profile and model in `subagents`. The session totals list them in `models` next to the agent's models.
  function emptyVibeJournalSegment() {
    return { offset: 0, requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, models: {}, vision: {}, subagents: {}, visionCallIds: [] };
  }

  // image-describe and project-lint make gateway calls listed one by one (vision rows of their model). A sub-agent run
  // (subagent-run, or browser-verify, its verifier profile) reports all its model calls in `requests` and goes to the
  // row of its profile and model.
  var VISION_USAGE_TOOLS = { "image-describe": true, "project-lint": true, "browser-verify": true, "subagent-run": true };
  var SUBAGENT_USAGE_TOOLS = { "browser-verify": true, "subagent-run": true };

  function mentionsVisionUsageTool(text) {
    for (var tool in VISION_USAGE_TOOLS) {
      if (Object.prototype.hasOwnProperty.call(VISION_USAGE_TOOLS, tool) && text.indexOf(tool) >= 0) {
        return true;
      }
    }
    return false;
  }

  // Usage blocks of these tools found in a tool result, at any depth: a call made from Vibe code (run_typescript)
  // may come back wrapped. The call id (gateway call id, or verification id) keeps a result echoed twice from being
  // counted twice.
  function collectVisionUsages(value, found, depth) {
    if (value === null || typeof value !== "object" || depth > 8) {
      return found;
    }
    if (VISION_USAGE_TOOLS[value.tool] === true && typeof value.model === "string" && value.inputTokens !== undefined) {
      found.push(value);
      return found;
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        collectVisionUsages(value[key], found, depth + 1);
      }
    }
    return found;
  }

  function visionUsagesOfToolResult(result) {
    var found = collectVisionUsages(result && (result.structured_content || result.structuredContent), [], 0);
    var content = result && Array.isArray(result.content) ? result.content : [];
    for (var i = 0; !found.length && i < content.length; i++) {
      if (content[i] && typeof content[i].text === "string" && mentionsVisionUsageTool(content[i].text)) {
        try { collectVisionUsages(JSON.parse(content[i].text), found, 0); } catch (_notJsonToolText) {}
      }
    }
    return found;
  }

  function addVisionUsage(segment, usage, seenCallIds) {
    var callId = trim(usage.callId);
    if (callId.length) {
      if (seenCallIds[callId] === true) {
        return;
      }
      seenCallIds[callId] = true;
      segment.visionCallIds = segment.visionCallIds || [];
      segment.visionCallIds.push(callId);
    }
    var model = trim(usage.model) || "unknown";
    var subagent = SUBAGENT_USAGE_TOOLS[usage.tool] === true;
    var profile = subagent ? (trim(usage.profile) || "verifier") : "";
    var bucketName = subagent ? "subagents" : "vision";
    var key = subagent ? profile + "|" + model : model;
    segment[bucketName] = segment[bucketName] || {};
    var row = segment[bucketName][key] || { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, cost: 0, costCalls: 0 };
    // calls = model calls; runs = sub-agent runs, each one several model calls.
    var requests = subagent ? Math.max(0, Math.floor(Number(usage.requests) || 0)) : 1;
    row.calls += requests;
    if (subagent) {
      row.profile = profile;
      row.model = model;
      row.runs = (Number(row.runs) || 0) + 1;
      // A constructor run prices its tokens from its Vibe journal; a verifier run reports what the gateway charged.
      row.costSource = usage.costSource === "journal" ? "journal" : "gateway";
    }
    row.inputTokens += Number(usage.inputTokens) || 0;
    row.cachedTokens += Number(usage.cachedTokens) || 0;
    row.outputTokens += Number(usage.outputTokens) || 0;
    row.reasoningTokens += Number(usage.reasoningTokens) || 0;
    if (usage.cost !== null && usage.cost !== undefined && usage.cost !== "" && isFinite(Number(usage.cost))) {
      row.cost += Number(usage.cost);
      row.costCalls += requests;
    }
    segment[bucketName][key] = row;
  }

  // The journal does not name the model of a request: what is read is counted for the model active at that time. Each
  // segment keeps one bucket per model, so another agent model used in the session adds its own bucket.
  function addVibeJournalText(segment, text, model, seenCallIds) {
    seenCallIds = seenCallIds || {};
    var key = trim(model) || "unknown";
    segment.models = segment.models && typeof segment.models === "object" ? segment.models : {};
    var bucket = segment.models[key] || { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    segment.models[key] = bucket;
    var lines = String(text || "").split("\n");
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var completion = line.indexOf("completion_succeeded") >= 0;
      if (!completion && (line.indexOf("tool_succeeded") < 0 || !mentionsVisionUsageTool(line))) {
        continue;
      }
      var record = null;
      try {
        record = JSON.parse(line);
      } catch (_ignoreJournalLine) {
        continue;
      }
      var outer = record && record.type === "action_result" && record.payload ? (record.payload.result || {}) : null;
      var result = outer ? (outer.result || {}) : {};
      var type = outer ? (outer.type || result.type) : "";
      if (type === "tool_succeeded") {
        var usages = visionUsagesOfToolResult(result);
        for (var u = 0; u < usages.length; u++) {
          addVisionUsage(segment, usages[u], seenCallIds);
        }
        continue;
      }
      if (type !== "completion_succeeded") {
        continue;
      }
      var usage = result.usage || {};
      var counts = [bucket, segment];
      for (var c = 0; c < counts.length; c++) {
        counts[c].requests++;
        counts[c].inputTokens += Number(usage.input_tokens) || 0;
        counts[c].cachedTokens += Number(usage.cached_input_tokens) || 0;
        counts[c].outputTokens += Number(usage.output_tokens) || 0;
      }
    }
    return segment;
  }

  // Cost of one model's tokens: uncached input, cached input and output at the model's prices per million tokens.
  function vibeTokenCost(counts, prices) {
    if (!prices || prices.inputPrice === null || prices.outputPrice === null || typeof prices.inputPrice === "undefined" || typeof prices.outputPrice === "undefined") {
      return null;
    }
    var cached = Number(counts.cachedTokens) || 0;
    var cachedPrice = prices.cachedInputPrice === null || typeof prices.cachedInputPrice === "undefined" ? prices.inputPrice : prices.cachedInputPrice;
    var uncached = Math.max(0, (Number(counts.inputTokens) || 0) - cached);
    return (uncached * prices.inputPrice + cached * cachedPrice + (Number(counts.outputTokens) || 0) * prices.outputPrice) / 1000000;
  }

  function vibeModelPrices(vibeHome) {
    var prices = {};
    try {
      var models = parseVibeModelsFromConfig(new File(trim(vibeHome), "config.toml")).models;
      for (var i = 0; i < models.length; i++) {
        var price = { inputPrice: models[i].inputPrice, cachedInputPrice: models[i].cachedInputPrice, outputPrice: models[i].outputPrice };
        prices[models[i].id] = price;
        if (trim(models[i].configuredName).length) {
          prices[trim(models[i].configuredName)] = price;
        }
      }
    } catch (_ignoreVibePrices) {}
    return prices;
  }

  // One entry per model in `models`: the agent's models (kind "agent", cost at the Vibe config prices, costSource
  // "journal") and the vision models of image-describe (kind "vision", cost the gateway charged, costSource "gateway").
  // requests/inputTokens/cachedTokens/outputTokens/cacheRate stay the agent's own model requests (context and cache);
  // costAmount and sessionTokens are the whole session, every model included. A cost is null when one model of the
  // session has none (no prices, or a vision call the gateway did not price).
  function sumVibeJournalSegments(segments, prices) {
    var total = { requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, models: {} };
    var keys = ["requests", "inputTokens", "cachedTokens", "outputTokens"];
    var visionKeys = ["calls", "runs", "inputTokens", "cachedTokens", "outputTokens", "reasoningTokens", "cost", "costCalls"];
    var agent = {}, vision = {}, subagents = {};
    for (var name in segments) {
      if (!Object.prototype.hasOwnProperty.call(segments, name) || !segments[name]) {
        continue;
      }
      for (var k = 0; k < keys.length; k++) {
        total[keys[k]] += Number(segments[name][keys[k]]) || 0;
      }
      var models = segments[name].models || {};
      for (var model in models) {
        if (Object.prototype.hasOwnProperty.call(models, model) && models[model]) {
          var bucket = agent[model] || { model: model, kind: "agent", requests: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
          for (var m = 0; m < keys.length; m++) {
            bucket[keys[m]] += Number(models[model][keys[m]]) || 0;
          }
          agent[model] = bucket;
        }
      }
      var visionModels = segments[name].vision || {};
      for (var visionModel in visionModels) {
        if (Object.prototype.hasOwnProperty.call(visionModels, visionModel) && visionModels[visionModel]) {
          var row = vision[visionModel] || { model: visionModel, kind: "vision", calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, cost: 0, costCalls: 0 };
          for (var v = 0; v < visionKeys.length; v++) {
            if (row[visionKeys[v]] !== undefined) {
              row[visionKeys[v]] += Number(visionModels[visionModel][visionKeys[v]]) || 0;
            }
          }
          vision[visionModel] = row;
        }
      }
      var subagentRows = segments[name].subagents || {};
      for (var subagentKey in subagentRows) {
        if (Object.prototype.hasOwnProperty.call(subagentRows, subagentKey) && subagentRows[subagentKey]) {
          var source = subagentRows[subagentKey];
          var run = subagents[subagentKey] || { model: trim(source.model), profile: trim(source.profile), kind: "subagent", runs: 0, calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, reasoningTokens: 0, cost: 0, costCalls: 0, costSource: trim(source.costSource) };
          for (var r = 0; r < visionKeys.length; r++) {
            run[visionKeys[r]] += Number(source[visionKeys[r]]) || 0;
          }
          subagents[subagentKey] = run;
        }
      }
    }
    total.cacheRate = total.inputTokens > 0 ? total.cachedTokens / total.inputTokens : null;
    var cost = 0, priced = 0;
    var session = { inputTokens: 0, cachedTokens: 0, outputTokens: 0 };
    var add = function (key, entry) {
      total.models[key] = entry;
      session.inputTokens += entry.inputTokens;
      session.cachedTokens += entry.cachedTokens;
      session.outputTokens += entry.outputTokens;
      priced++;
      cost = cost === null || entry.costAmount === null ? null : cost + entry.costAmount;
    };
    for (var used in agent) {
      if (Object.prototype.hasOwnProperty.call(agent, used) && agent[used].requests > 0) {
        agent[used].costAmount = vibeTokenCost(agent[used], prices ? prices[used] : null);
        agent[used].costSource = agent[used].costAmount === null ? "" : "journal";
        add(used, agent[used]);
      }
    }
    for (var seen in vision) {
      if (Object.prototype.hasOwnProperty.call(vision, seen)) {
        var call = vision[seen];
        call.requests = call.calls;
        call.costAmount = call.costCalls === call.calls ? call.cost : null;
        call.costSource = call.costAmount === null ? "" : "gateway";
        delete call.cost;
        delete call.costCalls;
        add(total.models[seen] ? "vision:" + seen : seen, call);
      }
    }
    for (var delegated in subagents) {
      if (Object.prototype.hasOwnProperty.call(subagents, delegated)) {
        var sub = subagents[delegated];
        sub.requests = sub.calls;
        sub.costAmount = sub.costCalls === sub.calls ? sub.cost : null;
        sub.costSource = sub.costAmount === null ? "" : (sub.costSource === "journal" ? "journal" : "gateway");
        delete sub.cost;
        delete sub.costCalls;
        add("subagent:" + delegated, sub);
      }
    }
    total.costAmount = priced > 0 ? cost : null;
    total.costCurrency = total.costAmount === null ? "" : "USD";
    total.sessionTokens = session;
    return total;
  }

  // Session measures read from the Vibe journal, kept with the usage totals so that runs compare without an external
  // script: active time (gaps over 10 min left out) and wall time, model requests and finish reasons, tool calls,
  // failures and durations per tool, "sleep" commands, Convertigo builder waits (mobile-builder-open with wait), per
  // turn and for the session. A tool call lasts from the first time recorded after its intent to the first time
  // recorded after its result. Accumulated as the journal is read, so a segment that rotates out keeps its counts.
  var VIBE_ACTIVE_GAP_MS = 10 * 60 * 1000;
  var VIBE_METRICS_MAX_TURNS = 200;
  var VIBE_METRICS_MAX_PENDING = 500;

  function emptyVibeMetrics() {
    return { version: 2, modelRequests: [], omittedModelRequests: 0, awaitingModelEnd: [], minTime: 0, maxTime: 0, activeMs: 0, requests: 0, toolCalls: 0, toolFailures: 0, tools: {}, finishReasons: {},
      sleeps: { count: 0, durationMs: 0 }, builderWaits: { count: 0, durationMs: 0 }, turns: {}, turnOrder: [], pending: {}, awaitingStart: [], awaitingEnd: [] };
  }

  function vibeMetricsTurn(metrics, turnId) {
    var id = trim(turnId) || "unknown";
    if (!metrics.turns[id]) {
      metrics.turns[id] = { id: id, firstAt: 0, lastAt: 0, requests: 0, toolCalls: 0, toolFailures: 0, tools: {}, sleeps: 0, builderWaitMs: 0 };
      metrics.turnOrder.push(id);
      while (metrics.turnOrder.length > VIBE_METRICS_MAX_TURNS) {
        delete metrics.turns[metrics.turnOrder.shift()];
      }
    }
    return metrics.turns[id];
  }

  function vibeToolName(call) {
    var name = String((call && (call.name || call.tool_name)) || "?");
    return call && call.group_name ? String(call.group_name) + "." + name : name;
  }

  function addVibeToolCount(tools, name, failed, durationMs) {
    var tool = tools[name] || { calls: 0, failures: 0, durationMs: 0 };
    tool.calls++;
    tool.failures += failed ? 1 : 0;
    tool.durationMs += durationMs > 0 ? durationMs : 0;
    tools[name] = tool;
  }

  var VIBE_METRICS_MAX_REQUESTS = 1000;
  function vibeModelRequest(metrics, id, turn, model) {
    metrics.modelRequests = metrics.modelRequests || [];
    for(var i=0;i<metrics.modelRequests.length;i++) if(metrics.modelRequests[i].id===id) return metrics.modelRequests[i];
    var row = {id: id, turn: turn || null, model: model || null, status: "running", startedAt: null, firstTokenAt: null,
      endedAt: null, durationMs: null, timeToFirstTokenMs: null, providerLatencyMs: null, inputTokens: null,
      cachedTokens: null, outputTokens: null, reasoningTokens: null, timingSource: "journal_boundary"};
    metrics.modelRequests.push(row);
    if(metrics.modelRequests.length>VIBE_METRICS_MAX_REQUESTS) {metrics.modelRequests.shift();metrics.omittedModelRequests=(metrics.omittedModelRequests||0)+1;}
    return row;
  }
  function vibeRequestEnd(row, time) {
    if(time>0) row.endedAt=time;
    if(row.startedAt!==null && row.endedAt!==null && row.endedAt>=row.startedAt) row.durationMs=row.endedAt-row.startedAt;
    if(row.timeToFirstTokenMs===null && row.firstTokenAt!==null && row.startedAt!==null && row.firstTokenAt>=row.startedAt) row.timeToFirstTokenMs=row.firstTokenAt-row.startedAt;
  }
  function optionalMetric(value) {
    return value!==null && value!==undefined && value!=="" && isFinite(Number(value)) && Number(value)>=0 ? Number(value) : null;
  }
  function vibeRequestUsage(row, result) {
    var usage=result.usage || {},timings=result.timings || {};
    row.inputTokens=optionalMetric(usage.input_tokens === undefined ? usage.prompt_tokens : usage.input_tokens);
    row.cachedTokens=optionalMetric(usage.cached_input_tokens === undefined ? (usage.prompt_tokens_details||{}).cached_tokens : usage.cached_input_tokens);
    row.outputTokens=optionalMetric(usage.output_tokens === undefined ? usage.completion_tokens : usage.output_tokens);
    row.reasoningTokens=optionalMetric(usage.reasoning_tokens === undefined ? (usage.completion_tokens_details||{}).reasoning_tokens : usage.reasoning_tokens);
    row.firstTokenAt=optionalMetric(timings.first_token_at_ms);
    row.timeToFirstTokenMs=optionalMetric(timings.time_to_first_token_ms);
    row.providerLatencyMs=optionalMetric(timings.provider_latency_ms);
    row.finishReason=result.finish_reason || null;
  }

  // The Vibe journal omits stream timing. The managed Python hook writes only timestamps and
  // the completion action ID before Vibe commits that action's result. The hash is a portable filename.
  function readVibeRequestTiming(sessionDir, actionId) {
    try {
      var folder = new File(sessionDir, "convertigo-request-timings");
      if (!folder.isDirectory()) return null;
      var file = new File(folder, hashShort(actionId) + ".json");
      var timing = file.isFile() ? readJsonFile(file) : null;
      return timing && timing.actionId === actionId ? timing.attempts : null;
    } catch (_ignoreVibeRequestTiming) {
      return null;
    }
  }

  function applyVibeRequestTiming(row, attempts) {
    if (!Array.isArray(attempts) || !attempts.length) return;
    var measured = [];
    for (var i = 0; i < attempts.length; i++) {
      var attempt = attempts[i];
      if (!attempt || typeof attempt.startedAt !== "number" || !isFinite(attempt.startedAt) || attempt.startedAt <= 0) return;
      var first = attempt.firstTokenAt;
      var elapsed = attempt.timeToFirstTokenMs;
      var hasFirst = typeof first === "number" && isFinite(first) && first > 0
        && typeof elapsed === "number" && isFinite(elapsed) && elapsed >= 0;
      measured.push({ startedAt: attempt.startedAt, firstTokenAt: hasFirst ? first : null,
        timeToFirstTokenMs: hasFirst ? elapsed : null });
    }
    var last = measured[measured.length - 1];
    row.startedAt = last.startedAt;
    row.firstTokenAt = last.firstTokenAt;
    row.timeToFirstTokenMs = last.timeToFirstTokenMs;
    row.timingSource = "vibe_stream_guard";
    row.attempts = measured;
  }

  // A completed provider call may still contain an MCP failure. Inspect protocol envelopes, not domain values.
  function mcpResultError(value, depth) {
    depth = depth || 0;
    if (value === null || typeof value === "undefined" || depth > 6) return null;
    if (typeof value === "string") {
      if (value.length > 65536) return null;
      var code = /^Error \[([A-Z][A-Z0-9_]*)\]\s*([\s\S]*)$/.exec(value.trim());
      if (code) return {code: code[1], message: code[2]};
      if (/^\s*[\[{]/.test(value)) { try { return mcpResultError(JSON.parse(value), depth + 1); } catch (_notJson) {} }
      return null;
    }
    if (Array.isArray(value)) {
      for (var i=0; i<Math.min(20,value.length); i++) { var found=mcpResultError(value[i],depth+1); if(found)return found; }
      return null;
    }
    if (typeof value !== "object") return null;
    var structured = value.structuredContent || value.structured_content;
    if (value.isError === true || value.is_error === true || structured && (structured.error || structured.ok === false)) {
      var error = structured && structured.error || value.error || {};
      return {code: String(error.code || "MCP_TOOL_ERROR"), message: String(error.message || "MCP tool failed."), hint: String(error.hint || ""), details: error.details || null};
    }
    var keys = ["result", "rawOutput", "raw_output", "content", "text"];
    for (var k=0;k<keys.length;k++) {
      if (Object.prototype.hasOwnProperty.call(value,keys[k])) { var nested=mcpResultError(value[keys[k]],depth+1);if(nested)return nested; }
    }
    return null;
  }

  function addVibeJournalMetrics(metrics, text, model, sessionDir) {
    metrics.awaitingModelEnd = metrics.awaitingModelEnd || [];
    var lines = String(text || "").split("\n");
    var timePattern = /"(?:time_unix_ms|createdAt)":\s*(1[0-9]{12})/g;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      if (!line.length) {
        continue;
      }
      // Times: the active time adds every gap under 10 minutes between the latest time and a later one.
      var recordTime = 0;
      var match;
      timePattern.lastIndex = 0;
      while ((match = timePattern.exec(line)) !== null) {
        var t = Number(match[1]);
        if (!metrics.minTime || t < metrics.minTime) {
          metrics.minTime = t;
        }
        if (t > metrics.maxTime) {
          if (metrics.maxTime && t - metrics.maxTime < VIBE_ACTIVE_GAP_MS) {
            metrics.activeMs += t - metrics.maxTime;
          }
          metrics.maxTime = t;
        }
        recordTime = Math.max(recordTime, t);
      }
      if (recordTime && metrics.currentTurn && metrics.turns[metrics.currentTurn]) {
        // The intents carry the turn, the records around them carry the times.
        var currentTurn = metrics.turns[metrics.currentTurn];
        currentTurn.firstAt = currentTurn.firstAt || recordTime;
        currentTurn.lastAt = Math.max(currentTurn.lastAt, recordTime);
      }
      if (recordTime) {
        while (metrics.awaitingStart.length) {
          var started = metrics.pending[metrics.awaitingStart.shift()];
          if (started && !started.start) {
            started.start = recordTime;
            if(started.kind === "completion") vibeModelRequest(metrics,started.modelRequestId,started.turn,started.model).startedAt=recordTime;
          }
        }
        while(metrics.awaitingModelEnd.length) {
          var modelEnd=metrics.awaitingModelEnd.shift();
          vibeRequestEnd(vibeModelRequest(metrics,modelEnd.id,modelEnd.turn,modelEnd.model),recordTime);
        }
        while (metrics.awaitingEnd.length) {
          var ended = metrics.awaitingEnd.shift();
          var durationMs = ended.start && recordTime >= ended.start ? recordTime - ended.start : 0;
          var turn = vibeMetricsTurn(metrics, ended.turn);
          addVibeToolCount(metrics.tools, ended.name, ended.failed, durationMs);
          addVibeToolCount(turn.tools, ended.name, ended.failed, durationMs);
          if (ended.sleep) {
            metrics.sleeps.durationMs += durationMs;
          }
          if (ended.builderWait) {
            metrics.builderWaits.durationMs += durationMs;
            turn.builderWaitMs += durationMs;
          }
        }
      }
      if (line.indexOf('"type":"action_intent"') === -1 && line.indexOf('"type":"action_result"') === -1) {
        continue;
      }
      var record = null;
      try {
        record = JSON.parse(line);
      } catch (_ignoreMetricsLine) {
        continue;
      }
      var payload = (record && record.payload) || {};
      if (record.type === "action_intent") {
        var request = payload.request || {};
        var intentTurn = vibeMetricsTurn(metrics, request.turn_id);
        metrics.currentTurn = intentTurn.id;
        if (recordTime) {
          intentTurn.firstAt = intentTurn.firstAt || recordTime;
          intentTurn.lastAt = Math.max(intentTurn.lastAt, recordTime);
        }
        if (payload.kind === "tool" || payload.kind === "completion") {
          var call = request.call || {};
          var args = call.arguments || {};
          var name = payload.kind === "tool" ? vibeToolName(call) : "";
          var command = typeof args.command === "string" ? args.command : "";
          metrics.pending[payload.action_id] = {
            kind: payload.kind,
            name: name,
            turn: request.turn_id || "",
            start: 0,
            sleep: payload.kind === "tool" && /(^|[;&|(\s])sleep\s+[0-9.]+/.test(command),
            builderWait: /mobile[_-]builder[_-]open$/.test(name) && !!args.wait && String(args.wait) !== "false"
          };
          if(payload.kind === "completion") {
            var modelRequestId=String(payload.action_id);
            var requestModel=trim(request.model || request.model_id || model) || null;
            metrics.pending[payload.action_id].modelRequestId=modelRequestId;
            metrics.pending[payload.action_id].model=requestModel;
            vibeModelRequest(metrics,modelRequestId,request.turn_id,requestModel);
          }
          metrics.awaitingStart.push(payload.action_id);
        }
        continue;
      }
      if (record.type !== "action_result") {
        continue;
      }
      var outer = payload.result || {};
      var result = outer.result || {};
      var resultType = outer.type || result.type;
      var pending = metrics.pending[payload.action_id] || null;
      if (pending) {
        delete metrics.pending[payload.action_id];
      }
      if (resultType === "completion_succeeded" || resultType === "completion_failed") {
        var row=vibeModelRequest(metrics,String(payload.action_id || "journal-"+(metrics.requests+1)),pending ? pending.turn : "",pending ? pending.model : model);
        if(row.status !== "running") continue;
        row.status=resultType === "completion_succeeded" ? "completed" : "failed";
        vibeRequestUsage(row,result);
        if(pending && pending.start) row.startedAt=pending.start;
        if (sessionDir && payload.action_id) {
          applyVibeRequestTiming(row, readVibeRequestTiming(sessionDir, String(payload.action_id)));
        }
        if(recordTime) vibeRequestEnd(row,recordTime);
        else metrics.awaitingModelEnd.push({id:row.id,turn:row.turn,model:row.model});
        metrics.requests++;
        var reason = String(result.finish_reason || "unknown");
        metrics.finishReasons[reason] = (metrics.finishReasons[reason] || 0) + 1;
        vibeMetricsTurn(metrics, pending ? pending.turn : "").requests++;
      } else if (resultType === "tool_succeeded" || resultType === "tool_failed") {
        var failed = resultType === "tool_failed" || mcpResultError(result) !== null;
        var toolTurn = vibeMetricsTurn(metrics, pending ? pending.turn : "");
        metrics.toolCalls++;
        toolTurn.toolCalls++;
        if (failed) {
          metrics.toolFailures++;
          toolTurn.toolFailures++;
        }
        var ending = { name: pending ? pending.name : "?", turn: pending ? pending.turn : "", start: pending ? pending.start : 0, failed: failed, sleep: !!(pending && pending.sleep), builderWait: !!(pending && pending.builderWait) };
        if (ending.sleep) {
          metrics.sleeps.count++;
          toolTurn.sleeps++;
        }
        if (ending.builderWait) {
          metrics.builderWaits.count++;
        }
        metrics.awaitingEnd.push(ending);
      }
    }
    // Pending intents of calls that never got a result are bounded.
    var pendingIds = Object.keys(metrics.pending);
    for (var p = 0; p < pendingIds.length - VIBE_METRICS_MAX_PENDING; p++) {
      delete metrics.pending[pendingIds[p]];
    }
    return metrics;
  }

  // Public shape of the measures: durations in ms, tools sorted by calls, turns in order.
  function vibeMetricsView(metrics, compactions) {
    if (!metrics) {
      return null;
    }
    var sortTools = function (tools) {
      return Object.keys(tools || {}).map(function (name) {
        return { name: name, calls: tools[name].calls, failures: tools[name].failures, durationMs: tools[name].durationMs };
      }).sort(function (a, b) {
        return b.calls - a.calls || (a.name < b.name ? -1 : 1);
      });
    };
    var turns = [];
    for (var t = 0; t < metrics.turnOrder.length; t++) {
      var turn = metrics.turns[metrics.turnOrder[t]];
      if (turn && (turn.requests || turn.toolCalls)) {
        turns.push({ id: turn.id, firstAt: turn.firstAt, lastAt: turn.lastAt, requests: turn.requests, toolCalls: turn.toolCalls,
          toolFailures: turn.toolFailures, sleeps: turn.sleeps, builderWaitMs: turn.builderWaitMs, tools: sortTools(turn.tools) });
      }
    }
    return {
      activeMs: metrics.activeMs,
      wallMs: metrics.maxTime && metrics.minTime ? metrics.maxTime - metrics.minTime : 0,
      requests: metrics.requests,
      modelRequests: metrics.modelRequests || [],
      omittedModelRequests: metrics.omittedModelRequests || 0,
      finishReasons: metrics.finishReasons,
      toolCalls: metrics.toolCalls,
      toolFailures: metrics.toolFailures,
      tools: sortTools(metrics.tools),
      sleeps: metrics.sleeps,
      builderWaits: metrics.builderWaits,
      compactions: compactions === null || typeof compactions === "undefined" ? null : compactions,
      turns: turns
    };
  }

  // Vibe keeps its compaction count in the checkpoint of its latest generation.
  function vibeCompactionCount(sessionDir) {
    try {
      var generations = new File(sessionDir, "generations").list();
      if (generations === null || !generations.length) {
        return null;
      }
      var latest = "";
      for (var g = 0; g < generations.length; g++) {
        if (String(generations[g]) > latest) {
          latest = String(generations[g]);
        }
      }
      var raf = new RandomAccessFile(new File(new File(new File(sessionDir, "generations"), latest), "checkpoint.json"), "r");
      try {
        var size = Math.min(4096, Number(raf.length()));
        var head = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, size);
        raf.readFully(head);
        var match = /"compaction_count"\s*:\s*(\d+)/.exec(String(new java.lang.String(head, StandardCharsets.UTF_8)));
        return match ? Number(match[1]) : null;
      } finally {
        raf.close();
      }
    } catch (_ignoreCompactionCount) {}
    return null;
  }

  function vibeJournalUsage(vibeHome, sessionId, model, options) {
    var home = trim(vibeHome);
    var session = trim(sessionId);
    if (!home.length || !/^[A-Za-z0-9._-]{1,128}$/.test(session)) {
      return null;
    }
    var sessionDir = new File(home, "logs/session/unified/" + session);
    var journal = new File(sessionDir, "journal");
    var names = journal.isDirectory() ? journal.list() : null;
    if (names === null) {
      return null;
    }
    var stateFile = new File(sessionDir, "convertigo-usage.json");
    var state = readJsonFile(stateFile) || {};
    var segments = state.segments && typeof state.segments === "object" ? state.segments : {};
    var changed = false;
    // Measures started with this version: a state without them reads the segments still present from their start.
    var metricsFresh = !state.metrics || typeof state.metrics !== "object" || state.metrics.version !== 2;
    var metrics = metricsFresh ? emptyVibeMetrics() : state.metrics;
    names = Array.prototype.slice.call(names).map(String).sort();
    var seenCallIds = {};
    for (var known in segments) {
      if (Object.prototype.hasOwnProperty.call(segments, known) && segments[known] && segments[known].visionCallIds) {
        for (var k = 0; k < segments[known].visionCallIds.length; k++) { seenCallIds[segments[known].visionCallIds[k]] = true; }
      }
    }
    for (var i = 0; i < names.length; i++) {
      var name = String(names[i]);
      if (!/^[A-Za-z0-9._-]+\.jsonl$/.test(name)) {
        continue;
      }
      var file = new File(journal, name);
      var length = Number(file.length());
      var segment = segments[name] || emptyVibeJournalSegment();
      if (length < Number(segment.offset || 0)) {
        // Rewritten segment: read it again from the start, its vision calls included.
        for (var r = 0; segment.visionCallIds && r < segment.visionCallIds.length; r++) { delete seenCallIds[segment.visionCallIds[r]]; }
        segment = emptyVibeJournalSegment();
      }
      if (!segment.models || typeof segment.models !== "object") {
        // Totals saved before the per-model buckets belong to the model of the session.
        segment.models = {};
        segment.models[trim(model) || "unknown"] = { requests: Number(segment.requests) || 0, inputTokens: Number(segment.inputTokens) || 0, cachedTokens: Number(segment.cachedTokens) || 0, outputTokens: Number(segment.outputTokens) || 0 };
        changed = true;
      }
      var usageOffset = Number(segment.offset || 0);
      var metricsOffset = metricsFresh ? 0 : Number(segment.metricsOffset === undefined ? usageOffset : segment.metricsOffset);
      if (metricsOffset > length) {
        metricsOffset = 0;
      }
      var from = Math.min(usageOffset, metricsOffset);
      if (length > from) {
        var raf = new RandomAccessFile(file, "r");
        var bytes = null;
        try {
          raf.seek(from);
          bytes = java.lang.reflect.Array.newInstance(java.lang.Byte.TYPE, length - from);
          raf.readFully(bytes);
        } finally {
          raf.close();
        }
        // Only complete lines: a record still being written is read on the next update.
        var end = bytes.length - 1;
        while (end >= 0 && bytes[end] !== 10) {
          end--;
        }
        if (end >= 0) {
          var usageStart = usageOffset - from;
          if (usageStart <= end) {
            addVibeJournalText(segment, String(new java.lang.String(bytes, usageStart, end + 1 - usageStart, StandardCharsets.UTF_8)), model, seenCallIds);
            segment.offset = from + end + 1;
          }
          var metricsStart = metricsOffset - from;
          if (metricsStart <= end) {
            addVibeJournalMetrics(metrics, String(new java.lang.String(bytes, metricsStart, end + 1 - metricsStart, StandardCharsets.UTF_8)), model, sessionDir);
            segment.metricsOffset = from + end + 1;
          }
          changed = true;
        }
      } else if (segment.metricsOffset === undefined) {
        segment.metricsOffset = usageOffset;
      }
      segments[name] = segment;
    }
    if (changed) {
      try {
        writeJsonFile(stateFile, { version: 3, sessionId: session, segments: segments, metrics: metrics,
          previousMetrics: metricsFresh && state.metrics ? state.metrics : state.previousMetrics || null });
      } catch (_ignoreUsageStateWrite) {}
    }
    // The images the Agent Bridge had described for a model that cannot see (describeImagesForBlindModel) are not in
    // the journal: their calls are kept beside it and counted with the session.
    var summed = segments;
    var described = readJsonFile(new File(sessionDir, VIBE_DESCRIBED_IMAGES_FILE));
    if (described && described.segment && typeof described.segment === "object") {
      summed = {};
      for (var seg in segments) {
        if (Object.prototype.hasOwnProperty.call(segments, seg)) {
          summed[seg] = segments[seg];
        }
      }
      summed[VIBE_DESCRIBED_IMAGES_FILE] = described.segment;
    }
    var total = sumVibeJournalSegments(summed, vibeModelPrices(home));
    var view = vibeMetricsView(metrics, vibeCompactionCount(sessionDir));
    if (view && !(options && options.withTurns === true)) {
      // The usage updates carry the session measures; the per-turn detail is for the export.
      view.turnCount = view.turns.length;
      delete view.turns;
    }
    if(view && !(options && (options.withRequests === true || options.withTurns === true))) delete view.modelRequests;
    total.metrics = view;
    return total;
  }

  function recordVibeUsage(entry, update, journalUsage) {
    update = update || {};
    updateWrapperQuota(entry, {available:false, kind:"context", windows:[], context:{
      usedTokens:quotaNumber(update.used), limitTokens:quotaNumber(update.size),
      limitKind:"compaction", costKind:"session_estimate",
      costAmount:update.cost ? quotaNumber(update.cost.amount) : null,
      costCurrency:update.cost && /^[A-Z]{3}$/.test(String(update.cost.currency)) ? String(update.cost.currency) : "",
      // Session totals Vibe sends with every usage update (steps, prompt/completion/cached tokens, speed, last turn).
      meta:update._meta && typeof update._meta === "object" ? update._meta : null,
      // Requests, input, cached and output tokens of the session, read from the Vibe journal.
      journal:journalUsage || null,
      threshold:vibeCompactThresholdFor(entry.model),
      window:vibeContextWindowFor(entry.model) || null
    }});
  }

  function pushEvent(entry, type, data) {
    if (entry.eventsDetached === true) {
      // A process restarted in place (restartVibeInPlace): its turn and its event stream went on in the new process.
      return { index: -1, at: now(), type: String(type), data: data || {} };
    }
    var event = {
      index: entry.nextIndex++,
      at: now(),
      type: String(type),
      data: normalizedBudgetEventData(String(type), withGatewayBudgetRefusal(entry, String(type), noteVibeAuthRefusal(entry, String(type), noteGatewayModelRefusal(entry, String(type), redactUserGatewayKey(entry, data || {})))))
    };
    // Every provider reports its turns with these three events: keep a common "turn running"
    // flag so interrupt() needs no provider-specific state. Only the end of the running turn's request ends it: a second
    // prompt refused by the agent ("A turn is already running") left the flag down while the first turn went on.
    var requestId = event.data && event.data.requestId != null ? String(event.data.requestId) : "";
    if (event.type === "turn/start") {
      if (entry.turnActive !== true) {
        entry.turnRequestId = requestId;
        // What a Vibe turn-end nudge reads (see vibeTurnEndNudge): reset by each turn the user starts.
        entry.turnNudges = 0;
        entry.turnPrintedCallRetries = 0;
        entry.turnOpenPlanNudged = false;
        entry.turnFinalText = "";
        entry.turnFinalTextOverflow = false;
        entry.turnTail = "";
        entry.turnWriteRefused = false;
        entry.turnInterrupted = false;
        entry.turnActed = false;
        entry.turnAskedUser = false;
        entry.turnToolCalls = 0;
        entry.gatewayBudgetRefusal = null;
        entry.gatewayBudgetProbed = false;
        // The turn's restarts of Vibe for its Convertigo MCP (see beginVibeMcpRecovery): once each per user message.
        entry.turnStartedAt = event.at;
        entry.turnMcpRestarts = 0;
        entry.turnMcpResumes = 0;
        entry.mcpRecovery = null;
        // What the end of the turn checks against the MCP's proof state (see vibeUnprovenChanges).
        entry.turnProofNudges = 0;
        entry.turnBrowserProofAt = 0;
        // identical failures of a tool, counted per user message (see noteToolLoopFailure)
        entry.toolLoop = null;
      }
      entry.turnActive = true;
      keepManagedMcpLease(entry);
    } else if (event.type === "system/closed" || ((event.type === "turn/end" || event.type === "turn/error") &&
        (!requestId.length || !trim(entry.turnRequestId).length || requestId === entry.turnRequestId))) {
      entry.turnActive = false;
      entry.turnRequestId = "";
      entry.turnFinalText = "";
      entry.turnFinalTextOverflow = false;
      entry.turnPromptBlocks = null;
      entry.turnPromptParams = null;
      entry.lastTurnEndAt = event.at;
      touchManagedMcpLease(entry, true);
    }
    if (event.type === "turn/interrupt_requested") {
      entry.turnInterrupted = true;
      // a Stop of the user, or any other stop: the turn the Bridge cancelled for a loop ends instead of going on
      if (entry.toolLoop && event.data.reason !== "tool_loop") {
        entry.toolLoop.noteDue = false;
      }
    }
    if (entry.turnActive === true) {
      touchManagedMcpLease(entry, false);
    }
    entry.events.add(event);
    while (entry.events.size() > MAX_EVENT_BUFFER) {
      entry.events.remove(0);
      entry.firstIndex++;
    }
    entry.lastAccess = now();
    if ((event.type === "tool/start" || event.type === "tool/update") && entry.turnActive === true) {
      try {
        if (event.type === "tool/start") {
          noteToolLoopStart(entry, event.data);
        } else {
          noteToolLoopUpdate(entry, event.data);
        }
      } catch (_ignoreToolLoop) {}
    }
    return event;
  }

  // Identical failures of a tool in a turn, for every provider -------------------------------------------------------
  //
  // 27/11 (feedback group d4c5d9cd): 150 browser_evaluate calls in 5 minutes all failed on the same invalid CSS selector.
  // Nothing in the stack stops an agent that repeats a failing call: the MCP guards its guessed names, the Bridge a lost
  // Convertigo MCP under Vibe. Every provider reports its tool calls as tool/update events. A failure repeats an earlier
  // one when the tool and its error, numbers masked, are the same, with no success of that tool in between: a success
  // resets the tool's counts and lifts its note (a long turn whose edits mostly succeed, a few with "old_string not
  // found", is no loop). When the error says nothing of the call (an exit code, "The provided tool call failed", nothing
  // found, the error of a program) or the tool runs code or a command (run_typescript, a shell, a search), the call's
  // arguments are part of the key too: different calls failing alike are no loop. Vibe gives them with its tool_call
  // (rawInput, kept by toolCallId), the stream-json runtime with the call, Codex in its item (command, arguments); a
  // runtime that gives none is counted by its error alone. At the TOOL_LOOP_NOTE_AT-th, the Bridge cancels the agent's
  // step and, in the same turn of the user, sends it a note: the tool, the error, change the approach or tell the user.
  // Once noted, the next identical failure stops the turn for good, with a warning that says why; another call that
  // reaches the count gets its own note first. After TOOL_LOOP_NOTES_MAX notes on a tool, lifted by successes, or
  // TOOL_LOOP_NOTES_TOTAL in all, the next loop stops it too. A user's Stop in between ends the turn as usual. A failure
  // already handled elsewhere (a lost Convertigo MCP, mcpLost on the event) or that the runtime calls retryable (the MCP
  // being redeployed) does not count.
  //
  // Work that moves on is no loop (issue 9), when another call (an edit, a search) succeeded since the last failure:
  // - the failure says fewer failures or errors than ever before (12 failing tests, then 9): a new run, with no limit, as
  //   that number cannot go down for ever;
  // - it is one not seen before, a command with other numbers in its output or a call to another web site: a new run too,
  //   but TOOL_LOOP_MOVING_MAX of them with no better result are a loop.
  // Anything else counts as the same failure. Calls sent together count once: the agent has read no answer yet.
  var TOOL_LOOP_NOTE_AT = 4;
  var TOOL_LOOP_NOTES_MAX = 2;
  var TOOL_LOOP_NOTES_TOTAL = 4;
  var TOOL_LOOP_MOVING_MAX = 12;
  // Failures of a tool in a row with a similar error but other arguments each time (another selector, another old_string,
  // another name): noted at TOOL_LOOP_NOTE_AT, stopped at TOOL_LOOP_VARIED_STOP_AT only.
  var TOOL_LOOP_VARIED_STOP_AT = 8;
  var TOOL_LOOP_ERROR_MAX = 300;
  // The end of an output read for its numbers.
  var TOOL_LOOP_OUTPUT_MAX = 10000;
  var TOOL_LOOP_ARGS_MAX = 4000;
  // Tools whose failure depends on what they are given: code, a command, a search.
  var TOOL_LOOP_ARGUMENT_TOOLS = /^(?:run_typescript|bash|git_bash|powershell|shell|exec|exec_command|grep|glob|search|searching|search_tool_functions|find|task)$/i;
  // Errors that say nothing of the call.
  var TOOL_LOOP_GENERIC_ERROR = /^(?:[a-z_]+: )?(?:the provided tool call failed\.?|tool_failed|error|failed|command failed)?$|exit(?:ed)?(?: with)?(?: status| code)? n\b|non-zero exit|no (?:matches|results?|files?) (?:found|matched)|nothing (?:found|matched)|\bnot found$/i;

  function toolLoopText(value) {
    if (value === null || typeof value === "undefined") {
      return "";
    }
    if (typeof value === "string") {
      return value;
    }
    if (typeof value.message === "string" && value.message.length) {
      return value.message;
    }
    if (typeof value.length === "number" && typeof value !== "string") {
      var parts = [];
      for (var i = 0; i < value.length && i < 8; i++) {
        parts.push(toolLoopText(value[i] && (value[i].content || value[i].text || value[i])));
      }
      return parts.join(" ");
    }
    return extractContentText(value);
  }

  function toolLoopArgs(value) {
    if (value === null || typeof value === "undefined" || value === "") {
      return "";
    }
    var text;
    try {
      text = typeof value === "string" ? value : JSON.stringify(value);
    } catch (_ignoreArgs) {
      text = String(value);
    }
    text = trim(String(text || "")).replace(/\s+/g, " ");
    return text === "{}" ? "" : text.substring(0, TOOL_LOOP_ARGS_MAX);
  }

  // A call's input, kept by its id until its update (Vibe sends it with the tool_call only).
  function rememberToolCallInput(entry, toolCallId, rawInput) {
    var id = trim(toolCallId);
    var args = toolLoopArgs(rawInput);
    if (!entry || !id.length || !args.length) {
      return;
    }
    if (!entry.toolCallInputs) {
      entry.toolCallInputs = {};
      entry.toolCallInputOrder = [];
    }
    if (!Object.prototype.hasOwnProperty.call(entry.toolCallInputs, id)) {
      entry.toolCallInputOrder.push(id);
      if (entry.toolCallInputOrder.length > 200) {
        delete entry.toolCallInputs[entry.toolCallInputOrder.shift()];
      }
    }
    entry.toolCallInputs[id] = args;
  }

  // {tool, toolKey, failed, error, key} of a finished tool call of any provider, or null (still running, no tool, or a
  // failure handled elsewhere).
  function toolLoopCallOf(data, entry) {
    data = data || {};
    var item = data.item && typeof data.item === "object" ? data.item : null;
    var status = trim(data.status);
    var failed = status === "failed" || (item !== null && trim(item.status) === "failed");
    if (!failed && status !== "completed") {
      return null;
    }
    if (failed && (data.mcpLost === true || (data.failure && data.failure.retryable === true))) {
      return null;
    }
    // an ACP update names its call only by id: its title is the one of its tool_call
    var callId = trim(data.toolCallId);
    var known = entry && entry.toolCallTitles && callId.length ? entry.toolCallTitles[callId] : "";
    var tool = trim(String(data.toolName || data.title || known || "").split(/[\s:(]/)[0]);
    if (item !== null && (item.type === "mcpToolCall" || item.type === "dynamicToolCall")) {
      tool = trim(item.tool) || tool;
    } else if (item !== null && item.type === "commandExecution") {
      tool = "shell";
    }
    if (!tool.length) {
      return null;
    }
    var toolKey = tool.toLowerCase().replace(/^mcp__?[a-z0-9_-]+?(?:__|\.)/, "");
    var callArgs = function () {
      var found = "";
      if (item !== null) {
        found = toolLoopArgs(item.type === "commandExecution" ? item.command : (item.arguments || item.input || null));
      }
      return found || toolLoopArgs(data.input) || (entry && entry.toolCallInputs && callId.length ? trim(entry.toolCallInputs[callId]) : "")
        || toolLoopArgs(data.update && (data.update.rawInput || data.update.raw_input));
    };
    var argumentTool = TOOL_LOOP_ARGUMENT_TOOLS.test(toolKey);
    if (!failed) {
      // A command that succeeds says nothing of another command: only its own failures are reset. Vibe 3.2.8 also
      // reports a shell command that exits non-zero as completed (no exit code in the ACP event).
      return { tool: tool, toolKey: toolKey, failed: false, prefix: toolKey + "\n" + (argumentTool ? callArgs() + "\n" : "") };
    }
    var error = "";
    if (data.failure) {
      error = trim(data.failure.code) + ": " + toolLoopText(data.failure.message);
    } else if (item !== null) {
      error = toolLoopText(item.error) || toolLoopText(item.aggregatedOutput) || toolLoopText(item.result);
    }
    if (!trim(error).length) {
      error = toolLoopText(data.detail) || (data.update ? toolLoopText(data.update.rawOutput || data.update.raw_output || data.update.content) : "");
    }
    error = trim(String(error).replace(/\s+/g, " "));
    // the whole output when the runtime gave it apart (the event holds its beginning only)
    var output = entry && entry.toolLoopOutput ? toolLoopText(entry.toolLoopOutput) : error;
    var args = callArgs();
    output = toolLoopOutputEnd(output);
    var site = /https?:\/\/(?:[^\/\s"'@]*@)?([^\/\s"'?#\\:]+)/i.exec(args);
    var seen = (site ? site[1].toLowerCase() : "") + "\n" + (argumentTool ? toolLoopNumbers(output) : "");
    var said = error.length > TOOL_LOOP_ERROR_MAX ? error.substring(0, TOOL_LOOP_ERROR_MAX) + "..." : error;
    var signature = toolLoopSignature(error, true);
    var generic = TOOL_LOOP_GENERIC_ERROR.test(signature);
    return {
      tool: tool,
      toolKey: toolKey,
      failed: true,
      error: said,
      // the same call failing the same way
      key: toolKey + "\n" + args + "\n" + signature,
      // any call of the tool failing a similar way; an error that says nothing of the call has none
      looseKey: generic ? "" : toolKey + "\n" + toolLoopSignature(error, false),
      // what tells a failure from the next one of the same run: the site, and the numbers of a command
      result: seen === "\n" ? "" : toolLoopHash(seen),
      // how many failures or errors it says, -1 when it does not
      left: toolLoopLeft(output)
    };
  }

  // The end of an output, on one line, long runs of digits cut (the time to read it does not grow with its size), without
  // the dates, times, durations, sizes, process ids and line numbers, which change with nothing done.
  function toolLoopOutputEnd(output) {
    var text = String(output || "");
    text = text.substring(Math.max(0, text.length - TOOL_LOOP_OUTPUT_MAX)).toLowerCase().replace(/[0-9]{16,}/g, " ").replace(/\s+/g, " ");
    return text.replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}/g, " ; ")
      .replace(/\.[a-z]+:[0-9]+(?::[0-9]+)?|[0-9]+:[0-9]+(?::[0-9]+)*(?:[.,][0-9]+)?/g, " ; ")
      .replace(/\b(?:lines?|col(?:umn)?|pid|duration(?:_ms)?|elapsed|took)[ :=(]+[0-9]+(?:[.,][0-9]+)?|[0-9]+ \|/g, " ; ")
      .replace(/[0-9]+(?:[.,][0-9]+)? (?:ms|s|secs?|seconds?|mins?|minutes?|bytes|kb|mb|gb)\b/g, " ; ");
  }

  function toolLoopHash(text) {
    var hash = 0;
    for (var i = 0; i < text.length; i++) {
      hash = (hash * 31 + text.charCodeAt(i)) | 0;
    }
    return text.length + ":" + hash;
  }

  // How many failures an output (toolLoopOutputEnd) says: "3 failed", "12 failing tests", "Found 9 errors", "Failures: 2, Errors: 1", "# fail 4": their sum, -1 without any.
  function toolLoopLeft(text) {
    var said = /(?:^|[^a-z0-9_.,:])([0-9]{1,9}) (?:[a-z]+ ){0,2}(?:fail|error|problem)|\b(?:fail(?:ed|ures?|ing)?|errors?|problems?) ?[:=] ?([0-9]{1,9})(?![a-z0-9_:]|[.,][0-9])|\bfail ([0-9]{1,9})(?![a-z0-9_:]|[.,][0-9])/g;
    var left = -1;
    var found;
    while ((found = said.exec(text)) !== null) {
      left = Math.max(0, left) + Number(found[1] || found[2] || found[3]);
    }
    return left;
  }

  // The numbers of an output (toolLoopOutputEnd), sorted: the order of the tests may change.
  function toolLoopNumbers(text) {
    var numbers = [];
    var number = /(^|[^a-z0-9_.,])([0-9]+(?:[.,][0-9]+)*)(?![a-z0-9_]|[.,][0-9])/g;
    var found;
    while ((found = number.exec(text)) !== null) {
      numbers.push(found[2]);
    }
    return numbers.sort().join(" ");
  }

  // An error with what changes from a call to the next masked: timestamps, durations, line numbers, sizes. A number written
  // against a name (client1, step_2) is part of the name when `keepNames`; else every number is masked.
  function toolLoopSignature(error, keepNames) {
    var text = String(error || "").toLowerCase()
      .replace(/[0-9]{4}-[0-9]{2}-[0-9]{2}[t ][0-9]{2}:[0-9]{2}(?::[0-9]{2}(?:\.[0-9]+)?)?(?:z|[+-][0-9]{2}:?[0-9]{2})?/g, "N");
    text = keepNames ? text.replace(/(^|[^a-z0-9_])[0-9]+(?:[.,][0-9]+)*/g, "$1N") : text.replace(/[0-9]+/g, "N");
    return text.substring(0, TOOL_LOOP_ERROR_MAX);
  }

  function toolLoopFailureOf(data, entry) {
    var call = toolLoopCallOf(data, entry);
    return call !== null && call.failed ? call : null;
  }

  // The providers whose turn the Bridge can cancel and go on with a note.
  function toolLoopCanNote(entry) {
    var protocol = String(entry.protocol || "");
    return protocol === "acp" || protocol === "codex-app-server" || protocol === "claude-stream-json";
  }

  // counts, loose: the run of failures of each key (see countToolLoopFailure); noted, notedLoose: the keys the agent was
  // told about; seq: the order of the starts and ends of the calls; succeededAt, notedAt: the last success, the last note;
  // notes: per tool.
  function toolLoopState(entry) {
    return entry.toolLoop || (entry.toolLoop = { counts: {}, loose: {}, noted: {}, notedLoose: {}, seq: 0, starts: {}, succeededAt: 0, notedAt: 0,
      noteDue: false, stopped: false, note: null, notes: {}, notesTotal: 0 });
  }

  function toolLoopCallId(data) {
    return trim(data && (data.callId || data.toolCallId));
  }

  function noteToolLoopStart(entry, data) {
    var id = toolLoopCallId(data);
    if (id.length) {
      var loop = toolLoopState(entry);
      loop.starts[id] = ++loop.seq;
    }
  }

  function dropToolLoopKeys(map, prefix) {
    for (var key in map) {
      if (Object.prototype.hasOwnProperty.call(map, key) && key.indexOf(prefix) === 0) {
        delete map[key];
      }
    }
  }

  // Every finished tool call of a running turn: a success of a tool resets its counts and lifts its note; a success of a
  // tool keyed by its arguments (a shell, run_typescript, a search) resets the failures of the same call only.
  function noteToolLoopUpdate(entry, data) {
    var call = toolLoopCallOf(data, entry);
    if (call === null) {
      return;
    }
    if (call.failed) {
      call.callId = toolLoopCallId(data);
      noteToolLoopFailure(entry, call);
      return;
    }
    var loop = entry.toolLoop;
    if (!loop || loop.stopped) {
      return;
    }
    loop.succeededAt = ++loop.seq;
    delete loop.starts[toolLoopCallId(data)];
    // any success of the tool ends a run of similar failures of it
    var toolPrefix = call.toolKey + "\n";
    dropToolLoopKeys(loop.counts, call.prefix);
    dropToolLoopKeys(loop.noted, call.prefix);
    dropToolLoopKeys(loop.loose, toolPrefix);
    dropToolLoopKeys(loop.notedLoose, toolPrefix);
  }

  // Counts a failure in the run of its key and returns the count, 0 when it does not count: the call was sent before the
  // agent could read the previous failure of the run. total: the failures since the last better result.
  function countToolLoopFailure(loop, runs, noted, key, startedAt, failure) {
    var run = runs[key];
    if (!run) {
      run = runs[key] = { count: 0, total: 0, at: 0, left: -1, seen: {} };
    } else if (startedAt > 0 && startedAt < run.at) {
      return 0;
    }
    var worked = loop.succeededAt > run.at;
    var better = worked && failure.left >= 0 && failure.left < run.left;
    run.total = better ? 1 : run.total + 1;
    if (better || (worked && failure.result && run.seen[failure.result] !== true && run.total < TOOL_LOOP_MOVING_MAX)) {
      // the work moved on: a new run, and the note on the former one was followed
      run.count = 0;
      delete noted[key];
    }
    if (failure.result && run.total < TOOL_LOOP_MOVING_MAX) {
      run.seen[failure.result] = true;
    }
    if (failure.left >= 0 && (run.left < 0 || failure.left < run.left)) {
      run.left = failure.left;
    }
    run.count = run.total >= TOOL_LOOP_MOVING_MAX ? run.total : run.count + 1;
    run.moving = run.total >= TOOL_LOOP_MOVING_MAX;
    run.at = loop.seq;
    return run.count;
  }

  function noteToolLoopFailure(entry, failure) {
    if (failure && !failure.key) {
      failure = toolLoopFailureOf(failure, entry);
    }
    if (!failure) {
      return;
    }
    var loop = toolLoopState(entry);
    if (loop.stopped) {
      return;
    }
    loop.seq++;
    var startedAt = Number(loop.starts[failure.callId] || 0);
    delete loop.starts[failure.callId];
    if (startedAt > 0 && startedAt < loop.notedAt) {
      // sent with the call that got the note: the agent has not read it yet
      return;
    }
    var count = countToolLoopFailure(loop, loop.counts, loop.noted, failure.key, startedAt, failure);
    var similar = failure.looseKey ? countToolLoopFailure(loop, loop.loose, loop.notedLoose, failure.looseKey, startedAt, failure) : 0;
    var canNote = toolLoopCanNote(entry);
    var told = loop.noted[failure.key] === true || loop.notedLoose[failure.looseKey] === true;
    var exactStop = count > 0 && told && (loop.noted[failure.key] === true || count >= TOOL_LOOP_NOTE_AT);
    var exactLoop = !told && count >= TOOL_LOOP_NOTE_AT;
    var variedStop = similar >= TOOL_LOOP_VARIED_STOP_AT && (told || !canNote);
    var variedNote = !told && canNote && similar >= TOOL_LOOP_NOTE_AT;
    if (!exactLoop && !exactStop && !variedStop && !variedNote) {
      return;
    }
    var varied = !exactLoop && !exactStop;
    var shown = varied ? similar : count;
    var notes = Number(loop.notes[failure.toolKey] || 0);
    var stop = exactStop || variedStop || !canNote || notes >= TOOL_LOOP_NOTES_MAX || loop.notesTotal >= TOOL_LOOP_NOTES_TOTAL;
    // a run whose failures were not all the same: twelve of them with nothing better
    var moving = !varied && loop.counts[failure.key].moving === true;
    var again = !varied && !moving && loop.noted[failure.key] === true;
    var line = "Agent Bridge: `" + failure.tool + "` failed " + shown + " times in this turn with "
      + (varied ? "a similar error, with other arguments each time; " : moving ? "a result that does not get better; " : "the same error; ")
      + (stop ? "the turn was stopped." : "the agent was stopped and told to change its approach.");
    var warning = {
      phase: "turn/loop",
      reason: stop ? "tool_loop_stopped" : "tool_loop_noted",
      tool: failure.tool,
      count: shown,
      error: failure.error,
      message: varied
        ? (stop
          ? "The agent got a similar failure from `" + failure.tool + "` " + shown + " times in a row, with other arguments each time: the Bridge stopped the turn. Ask it to try another way, or check what the error says."
          : "The agent got a similar failure from `" + failure.tool + "` " + shown + " times in a row, with other arguments each time: the Bridge stopped it and asked it to change its approach or tell you what blocks.")
        : again
          ? "The agent called `" + failure.tool + "` again with the same failure after it was told not to: the Bridge stopped the turn. Ask it to try another way, or check what the error says."
          : "The agent got " + (moving ? "a failure that does not get better" : "the same failure") + " from `" + failure.tool + "` " + shown + " times" +
            (stop
              ? (loop.notesTotal > 0 ? ", after " + loop.notesTotal + (loop.notesTotal > 1 ? " notes" : " note") + " in this turn" : "") + ": the Bridge stopped the turn. Ask it to try another way, or check what the error says."
              : ": the Bridge stopped it and asked it to change its approach or tell you what blocks.")
    };
    if (varied) {
      warning.variedArguments = true;
    }
    pushEvent(entry, "warning", warning);
    pushEvent(entry, "progress/message", { code: stop ? "tool_loop_stopped" : "tool_loop_noted", text: line });
    if (stop) {
      loop.stopped = true;
      loop.noteDue = false;
    } else {
      if (!varied) {
        loop.noted[failure.key] = true;
      }
      if (failure.looseKey) {
        loop.notedLoose[failure.looseKey] = true;
      }
      loop.noteDue = true;
      loop.note = { tool: failure.tool, error: failure.error, count: shown, varied: varied, moving: moving };
      loop.notes[failure.toolKey] = notes + 1;
      loop.notesTotal++;
      loop.notedAt = loop.seq;
    }
    try { log.info("(lib_ConvertigoAgentBridge) " + line + " Handle " + entry.handle); } catch (_ignoreLoopLog) {}
    var adapter = TURN_INTERRUPT_ADAPTERS[String(entry.protocol)];
    if (typeof adapter === "function") {
      try {
        adapter(entry);
        pushEvent(entry, "turn/interrupt_requested", { protocol: String(entry.protocol), reason: "tool_loop" });
      } catch (_ignoreLoopInterrupt) {}
    }
  }

  // The note for the agent once its cancelled turn ended, or null. Taken once.
  function takeToolLoopNote(entry) {
    var loop = entry.toolLoop;
    if (!loop || loop.noteDue !== true || loop.stopped || !loop.note || entry.turnActive !== true) {
      return null;
    }
    loop.noteDue = false;
    // the turn goes on: what the end of a turn reads must not take it for a stopped one
    entry.turnInterrupted = false;
    var nudge = { reason: "tool_loop", tool: loop.note.tool, count: loop.note.count || TOOL_LOOP_NOTE_AT };
    if (loop.note.varied) {
      nudge.variedArguments = true;
    }
    pushEvent(entry, "turn/nudge", nudge);
    if (loop.note.varied) {
      return "Note from the Agent Bridge: `" + loop.note.tool + "` failed " + nudge.count + " times in a row in this turn with a "
        + "similar error, with other arguments each time, so the Bridge stopped your last step: `" + loop.note.error.replace(/`/g, "'")
        + "`. Changing a detail of the call does not fix it, and if it keeps failing that way your turn ends. Read the error and check "
        + "your premise (the file's current content, the names that exist, what the tool accepts) before calling it again, or take "
        + "another approach; if nothing you can do fixes it, tell the user what blocks and stop.";
    }
    if (loop.note.moving) {
      return "Note from the Agent Bridge: `" + loop.note.tool + "` failed " + nudge.count + " times in this turn and its result does not get "
        + "better, so the Bridge stopped your last step: `" + loop.note.error.replace(/`/g, "'") + "`. If the next one is not better your "
        + "turn ends. Read the error and take another approach; if nothing you can do fixes it, tell the user what blocks and stop.";
    }
    return "Note from the Agent Bridge: `" + loop.note.tool + "` failed " + nudge.count + " times in this turn with the same "
      + "error, so the Bridge stopped your last step: `" + loop.note.error.replace(/`/g, "'") + "`. Calling it again the same way gives "
      + "the same error, and the next identical failure ends your turn. Read the error, then change the call (its arguments, the "
      + "selector, the order of your steps) or take another approach; if nothing you can do fixes it, tell the user what blocks and stop.";
  }

  // Browser login helpers shared by the resident providers ------------------

  var AGENT_LOGIN_REGISTRY_KEY = "lib_ConvertigoAgentBridge.agentLoginRegistry.v1";
  var AGENT_LOGIN_TIMEOUT_MS = 15 * 60 * 1000;

  function providerLoginRegistry() {
    var store = getServerStore();
    if (store !== null) {
      var registry = store.get(AGENT_LOGIN_REGISTRY_KEY);
      if (registry === null || typeof registry === "undefined") {
        registry = new ConcurrentHashMap();
        store.set(AGENT_LOGIN_REGISTRY_KEY, registry);
      }
      return registry;
    }
    if (!C8O.agentBridge._fallbackAgentLoginRegistry) {
      C8O.agentBridge._fallbackAgentLoginRegistry = new ConcurrentHashMap();
    }
    return C8O.agentBridge._fallbackAgentLoginRegistry;
  }

  function loginProcessOutput(entry) {
    var output = "";
    try { output += readTextFile(entry.stdoutFile); } catch (_ignoreLoginOut) {}
    try { output += "\n" + readTextFile(entry.stderrFile); } catch (_ignoreLoginErr) {}
    output = output.replace(/(access_token|refresh_token|id_token|api_key|apikey)\s*[:=]\s*[^\s]+/gi, "$1=<redacted>");
    if (output.length > 8000) {
      output = "... " + output.substring(output.length - 8000);
    }
    return output;
  }

  function loginProcessUrl(output) {
    var match = String(output || "").match(/https:\/\/[^\s<>'\"\u001b]+/i);
    return match ? match[0].replace(/[),.;]+$/, "") : "";
  }

  function loginProcessExitCode(entry, alive) {
    if (alive) {
      return -1;
    }
    try { return Number(entry.process.exitValue()); } catch (_ignoreLoginExit) {}
    return -1;
  }

  function expireLoginProcess(entry, timeoutMs) {
    var limit = intValue(timeoutMs, AGENT_LOGIN_TIMEOUT_MS, 60000, 3600000);
    if (processAlive(entry.process) && (now() - Number(entry.startedAt || 0)) > limit) {
      try { entry.process.destroy(); } catch (_ignoreLoginTimeoutDestroy) {}
      entry.timedOut = true;
      return true;
    }
    return entry.timedOut === true;
  }

  function isMacOsHost() {
    try {
      return String(System.getProperty("os.name") || "").toLowerCase().indexOf("mac") !== -1;
    } catch (_ignoreOsName) {
      return false;
    }
  }

  function processAlive(process) {
    if (process === null || typeof process === "undefined") {
      return false;
    }
    try {
      return process.isAlive();
    } catch (_ignoreIsAlive) {
      try {
        process.exitValue();
        return false;
      } catch (_notExited) {
        return true;
      }
    }
  }

  function processPid(process) {
    try {
      if (process !== null && typeof process !== "undefined" && process.pid) {
        return Number(process.pid());
      }
    } catch (_ignoreProcessPid) {}
    return 0;
  }

  function processHandleForPid(pid) {
    var numericPid = Number(pid || 0);
    if (!numericPid) {
      return null;
    }
    try {
      var optional = ProcessHandle.of(java.lang.Long.valueOf(String(Math.floor(numericPid))));
      if (optional !== null && optional.isPresent()) {
        return optional.get();
      }
    } catch (_ignoreProcessHandleForPid) {}
    return null;
  }

  function processHandleAlive(pid) {
    var handle = processHandleForPid(pid);
    if (handle === null) {
      return false;
    }
    try {
      return handle.isAlive();
    } catch (_ignoreProcessHandleAlive) {
      return false;
    }
  }

  function destroyProcessHandle(handle, force) {
    if (handle === null) {
      return false;
    }
    try {
      if (force === true) {
        return handle.destroyForcibly();
      }
      return handle.destroy();
    } catch (_ignoreDestroyProcessHandle) {
      return false;
    }
  }

  function destroyPidTree(pid) {
    var handle = processHandleForPid(pid);
    if (handle === null) {
      return false;
    }
    var descendants = new ArrayList();
    try {
      var iterator = handle.descendants().iterator();
      while (iterator.hasNext()) {
        descendants.add(iterator.next());
      }
    } catch (_ignoreDescendants) {}
    for (var i = descendants.size() - 1; i >= 0; i--) {
      destroyProcessHandle(descendants.get(i), false);
    }
    destroyProcessHandle(handle, false);
    try {
      Thread.sleep(500);
    } catch (_ignoreDestroySleep) {}
    for (var j = descendants.size() - 1; j >= 0; j--) {
      var child = descendants.get(j);
      try {
        if (child.isAlive()) {
          destroyProcessHandle(child, true);
        }
      } catch (_ignoreForceChild) {}
    }
    try {
      if (handle.isAlive()) {
        destroyProcessHandle(handle, true);
      }
    } catch (_ignoreForceHandle) {}
    return true;
  }

  function codexPidRegistryDir(workspaceRoot) {
    return providerPidRegistryDir(workspaceRoot, "codex");
  }

  function providerPidRegistryDir(workspaceRoot, provider) {
    var root = trim(workspaceRoot);
    if (!root.length) {
      root = engineWorkspaceRoot();
    }
    if (!root.length) {
      return null;
    }
    var providerDir = normalizeProvider(provider || "codex");
    return new File(new File(agentsDirectory(root), providerDir), "app-server-pids");
  }

  function codexPidFile(workspaceRoot, handle) {
    return providerPidFile(workspaceRoot, "codex", handle);
  }

  function providerPidFile(workspaceRoot, provider, handle) {
    var dir = providerPidRegistryDir(workspaceRoot, provider);
    if (dir === null) {
      return null;
    }
    return new File(dir, safePathPart(handle) + ".json");
  }

  // ---------------------------------------------------------------------------------------
  // Agent process lifecycle, common to every provider.
  //
  // A child of ProcessBuilder outlives its JVM unless something stops it. Four layers, all
  // applied in startProcess() so that a new provider inherits them with no specific code:
  //   1. a PID file per running agent, carrying the owner JVM pid and the Bridge version;
  //   2. a sweep of every provider's PID files before each launch: agents whose owner JVM is
  //      gone, or that were started by another Bridge version, are stopped at once;
  //   3. a JVM shutdown hook that stops every registered agent on a normal exit;
  //   4. a guard process around the agent that stops it when the owner JVM disappears
  //      (kill -9, crash), which no in-JVM mechanism can cover.
  // ---------------------------------------------------------------------------------------
  function entryUsesPidTree(entry) {
    return !!entry && entry.process !== null && typeof entry.process !== "undefined";
  }

  function currentJvmPid() {
    try {
      return Number(ProcessHandle.current().pid());
    } catch (_ignoreCurrentPid) {
      return 0;
    }
  }

  function bridgeProjectVersion() {
    try {
      return trim(String(context.project.getVersion()));
    } catch (_ignoreBridgeVersion) {
      return "";
    }
  }

  function forceDestroyPidTree(pid) {
    var handle = processHandleForPid(pid);
    if (handle === null) {
      return false;
    }
    try {
      var iterator = handle.descendants().iterator();
      while (iterator.hasNext()) {
        destroyProcessHandle(iterator.next(), true);
      }
    } catch (_ignoreForceDescendants) {}
    return destroyProcessHandle(handle, true);
  }

  // Sends TERM to a guard and waits for it: the guard then stops the agent and every process the agent
  // started, detached ones included, which a walk of the current descendants misses. Whatever is left
  // afterwards goes through destroyPidTree as before.
  function stopThroughGuard(pid, waitMs) {
    var handle = processHandleForPid(pid);
    if (handle === null) {
      return false;
    }
    destroyProcessHandle(handle, false);
    var deadline = System.currentTimeMillis() + waitMs;
    while (System.currentTimeMillis() < deadline) {
      try {
        if (!handle.isAlive()) {
          return true;
        }
        Thread.sleep(50);
      } catch (_ignoreGuardWait) {
        return false;
      }
    }
    return false;
  }

  var SHUTDOWN_HOOK_PROPERTY = "convertigo.agentbridge.shutdownHook";

  function ensureAgentShutdownHook() {
    try {
      if (String(System.getProperty(SHUTDOWN_HOOK_PROPERTY)) === "installed") {
        return false;
      }
      var registry = getRegistry();
      var hook = new java.lang.Thread(new java.lang.Runnable({
        run: function () {
          try {
            var keys = registry.keySet().toArray();
            // Guards first, all at once, so each one stops what its agent detached; 2 s at most in all.
            var guards = [];
            for (var g = 0; g < keys.length; g++) {
              try {
                var guarded = registry.get(keys[g]);
                var guardHandle = guarded && guarded.guarded === true ? processHandleForPid(Number(guarded.pid || 0)) : null;
                if (guardHandle !== null) {
                  destroyProcessHandle(guardHandle, false);
                  guards.push(guardHandle);
                }
              } catch (_ignoreHookGuard) {}
            }
            var guardDeadline = System.currentTimeMillis() + 2000;
            for (var w = 0; w < guards.length; w++) {
              while (guards[w].isAlive() && System.currentTimeMillis() < guardDeadline) {
                Thread.sleep(50);
              }
            }
            for (var i = 0; i < keys.length; i++) {
              try {
                var entry = registry.get(keys[i]);
                var pid = entry ? Number(entry.pid || 0) : 0;
                if (pid > 0) {
                  forceDestroyPidTree(pid);
                } else if (entry && entry.process) {
                  entry.process.destroyForcibly();
                }
                if (entry && entry.pidFile) { new File(String(entry.pidFile))["delete"](); }
              } catch (_ignoreHookEntry) {}
            }
          } catch (_ignoreHook) {}
        }
      }), "convertigo-agent-bridge-shutdown");
      java.lang.Runtime.getRuntime().addShutdownHook(hook);
      System.setProperty(SHUTDOWN_HOOK_PROPERTY, "installed");
      return true;
    } catch (_ignoreShutdownHook) {
      return false;
    }
  }

  // The guard is a provider-agnostic Node script: `node agent-guard.cjs <ownerPid> -- <command>`.
  // It shares its stdio with the agent, so the JSON streams are not proxied. Version 2 also stops the
  // processes the agent detached (a test server started with nohup survived its conversation by 17 h):
  // they carry its C8O_AGENT_GUARD mark, or were seen under the agent while it ran.
  var AGENT_GUARD_VERSION = "2";
  var AGENT_GUARD_SOURCE = [
    "// Generated by lib_ConvertigoAgentBridge. Stops the agent, and every process it started, when the agent stops or its owner process disappears.",
    "const { spawn, spawnSync } = require('child_process');",
    "const fs = require('fs');",
    "const owner = Number(process.argv[2]);",
    "const split = process.argv.indexOf('--');",
    "const command = process.argv[split + 1];",
    "const args = process.argv.slice(split + 2);",
    "const windows = process.platform === 'win32';",
    "const startedUnder = process.ppid;",
    "// Every process the agent starts inherits this mark, even one it detaches (nohup, setsid, a shell that exits at once):",
    "// the stop finds them by it. macOS hides the environment of its own system binaries, so the processes seen under the",
    "// agent while it runs are recorded too.",
    "const markValue = process.pid + '.' + Date.now().toString(36);",
    "const mark = 'C8O_AGENT_GUARD=' + markValue;",
    "const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, detached: !windows,",
    "  env: Object.assign({}, process.env, { C8O_AGENT_GUARD: markValue }) });",
    "const seen = new Map();",
    "let stopping = false;",
    "function pause(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (e) {} }",
    "function running() { return child.exitCode === null && child.signalCode === null; }",
    "function table() {",
    "  const out = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { encoding: 'utf8', maxBuffer: 16 << 20 }).stdout || '';",
    "  return out.split('\\n').map(line => /^\\s*(\\d+)\\s+(\\d+)\\s+(.+?)\\s*$/.exec(line)).filter(Boolean)",
    "    .map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), start: m[3] }));",
    "}",
    "function withChildren(rows, set) {",
    "  for (let grew = true; grew;) {",
    "    grew = false;",
    "    for (const row of rows) {",
    "      if (!set.has(row.pid) && set.has(row.ppid) && row.pid !== process.pid) { set.add(row.pid); grew = true; }",
    "    }",
    "  }",
    "  return set;",
    "}",
    "function stillSeen(rows) {",
    "  const starts = new Map(rows.map(row => [row.pid, row.start]));",
    "  const set = new Set();",
    "  for (const [pid, start] of seen) {",
    "    if (starts.get(pid) === start) { set.add(pid); } else { seen.delete(pid); }",
    "  }",
    "  if (running()) { set.add(child.pid); }",
    "  return set;",
    "}",
    "function record() {",
    "  if (windows) { return; }",
    "  try {",
    "    const rows = table();",
    "    const set = withChildren(rows, stillSeen(rows));",
    "    for (const row of rows) { if (set.has(row.pid)) { seen.set(row.pid, row.start); } }",
    "  } catch (e) {}",
    "}",
    "function marked() {",
    "  const found = new Set();",
    "  try {",
    "    if (process.platform === 'linux') {",
    "      for (const name of fs.readdirSync('/proc')) {",
    "        if (!/^\\d+$/.test(name)) { continue; }",
    "        try { if (fs.readFileSync('/proc/' + name + '/environ', 'latin1').split('\\0').includes(mark)) { found.add(Number(name)); } } catch (e) {}",
    "      }",
    "    } else {",
    "      const out = spawnSync('ps', ['-Eww', '-A', '-o', 'pid=,command='], { encoding: 'latin1', maxBuffer: 64 << 20 }).stdout || '';",
    "      for (const line of out.split('\\n')) {",
    "        const m = /^\\s*(\\d+) /.exec(line);",
    "        if (m && (line + ' ').includes(' ' + mark + ' ')) { found.add(Number(m[1])); }",
    "      }",
    "    }",
    "  } catch (e) {}",
    "  return found;",
    "}",
    "function targets() {",
    "  const rows = table();",
    "  const set = withChildren(rows, new Set([...stillSeen(rows), ...marked()]));",
    "  set.delete(process.pid);",
    "  return set;",
    "}",
    "// TERM, then KILL what is left 300 ms later: the Bridge waits for the guard before forcing the tree.",
    "function sweep() {",
    "  if (windows) { return; }",
    "  try {",
    "    record();",
    "    let pids = targets();",
    "    if (!pids.size) { return; }",
    "    for (const pid of pids) { try { process.kill(pid, 'SIGTERM'); } catch (e) {} }",
    "    pause(300);",
    "    pids = targets();",
    "    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch (e) {} }",
    "  } catch (e) {}",
    "}",
    "function stopChild() {",
    "  if (stopping) { return; }",
    "  stopping = true;",
    "  try {",
    "    if (windows) { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }); }",
    "    else { try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { child.kill('SIGTERM'); } sweep(); }",
    "  } catch (e) {}",
    "  setTimeout(() => {",
    "    try { if (!windows) { process.kill(-child.pid, 'SIGKILL'); } } catch (e) {}",
    "    process.exit(143);",
    "  }, 1500).unref();",
    "}",
    "function ownerAlive() {",
    "  if (!windows && process.ppid !== startedUnder) { return false; }",
    "  if (!(owner > 0)) { return true; }",
    "  try { process.kill(owner, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }",
    "}",
    "record();",
    "let ticks = 0;",
    "const watch = setInterval(() => {",
    "  if (!ownerAlive()) { clearInterval(watch); stopChild(); return; }",
    "  if (++ticks % 2 === 0) { record(); }",
    "}, 2000);",
    "// The agent ended by itself or was stopped: what it left behind goes with it.",
    "child.on('exit', (code, signal) => {",
    "  clearInterval(watch);",
    "  if (!stopping) { stopping = true; sweep(); }",
    "  process.exit(code === null ? (signal ? 143 : 1) : code);",
    "});",
    "child.on('error', () => { clearInterval(watch); process.exit(127); });",
    "['SIGTERM', 'SIGINT', 'SIGHUP'].forEach(name => { try { process.on(name, stopChild); } catch (e) {} });",
    ""
  ].join("\n");

  function agentGuardEnabled(options) {
    var explicit = trim(options && (options.agentProcessGuard || options.processGuard));
    if (explicit.length) {
      return boolValue(explicit, true);
    }
    try {
      var symbol = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue("agentbridge.process.guard");
      if (symbol !== null && typeof symbol !== "undefined" && trim(String(symbol)).length) {
        return boolValue(String(symbol), true);
      }
    } catch (_ignoreGuardSymbol) {}
    return true;
  }

  // Returns the command to launch, guarded when possible. `reason` explains a missing guard so
  // the caller can warn: a provider without guard leaks its agent when the JVM is killed.
  function agentGuardedCommand(entry, options) {
    var command = entry.command || [];
    if (!agentGuardEnabled(options || entry.options || {})) {
      return { command: command, guarded: false, reason: "disabled" };
    }
    var executable = trim(command[0]).toLowerCase();
    if (isWindows() && (/\.(cmd|bat)$/).test(executable)) {
      // Node refuses to spawn .cmd/.bat without a shell; quoting a JSON-RPC agent command
      // through cmd.exe is not worth the risk.
      return { command: command, guarded: false, reason: "windows_script_command" };
    }
    var node = null;
    try { node = detectNodeRuntime(options || entry.options || {}); } catch (_ignoreGuardNode) {}
    if (!node || !node.found) {
      return { command: command, guarded: false, reason: "node_runtime_missing" };
    }
    var ownerPid = currentJvmPid();
    if (!ownerPid) {
      return { command: command, guarded: false, reason: "owner_pid_unknown" };
    }
    try {
      var root = trim(entry.workspaceRoot) || engineWorkspaceRoot();
      var script = new File(new File(agentsDirectory(root), "guard"), "agent-guard-v" + AGENT_GUARD_VERSION + ".cjs");
      if (!script.isFile() || String(readTextFile(script)) !== AGENT_GUARD_SOURCE) {
        ensureDirectory(script.getParentFile());
        writeTextFile(script, AGENT_GUARD_SOURCE);
      }
      return { command: [node.path, filePath(script), String(ownerPid), "--"].concat(command), guarded: true, reason: "" };
    } catch (guardError) {
      return { command: command, guarded: false, reason: "guard_script_error: " + String(guardError) };
    }
  }

  // Decides what to do with a live agent found through its PID file.
  function pidRecordVerdict(record, state) {
    record = record || {};
    if (state.registered) {
      return { stop: false, reason: "registered" };
    }
    var ownerPid = Number(record.ownerPid || 0);
    if (ownerPid > 0 && ownerPid !== Number(state.currentPid || 0)) {
      // Started by another JVM: stop it only once that JVM is gone.
      return state.ownerAlive ? { stop: false, reason: "other_owner" } : { stop: true, reason: "owner_gone" };
    }
    var recorded = trim(record.bridgeVersion), running = trim(state.bridgeVersion);
    if (recorded.length && running.length && recorded !== running) {
      return { stop: true, reason: "bridge_version_changed" };
    }
    // Ours (or a record older than the owner field) but no longer registered: idle rule.
    return state.maxIdleMs <= 0 || state.idleMs > state.maxIdleMs ? { stop: true, reason: "orphan" } : { stop: false, reason: "grace" };
  }

  // Provider-agnostic sweep: every agents/<provider>/app-server-pids directory.
  function sweepAllProviderPidFiles(workspaceRoot, maxIdleMs) {
    var result = { stopped: [], kept: [] };
    try {
      var root = trim(workspaceRoot) || engineWorkspaceRoot();
      var agents = agentsDirectory(root);
      var providers = agents.isDirectory() ? agents.listFiles() : null;
      for (var i = 0; providers !== null && i < providers.length; i++) {
        if (!providers[i].isDirectory() || !new File(providers[i], "app-server-pids").isDirectory()) {
          continue;
        }
        var swept = sweepProviderPidFiles(root, String(providers[i].getName()), maxIdleMs);
        result.stopped = result.stopped.concat(swept.stopped);
        result.kept = result.kept.concat(swept.kept);
      }
    } catch (_ignoreSweepAll) {}
    return result;
  }

  function registryContainsPid(pid) {
    var registry = getRegistry();
    var iterator = registry.keySet().iterator();
    while (iterator.hasNext()) {
      var key = String(iterator.next());
      var entry = registry.get(key);
      if (entry && Number(entry.pid || 0) === Number(pid || 0) && processAlive(entry.process)) {
        return true;
      }
    }
    return false;
  }

  function writeEntryPidFile(entry) {
    if (!entryUsesPidTree(entry)) {
      return;
    }
    var pid = processPid(entry.process);
    if (!pid) {
      return;
    }
    entry.pid = pid;
    if (!trim(entry.pidFile).length) {
      var file = providerPidFile(entry.workspaceRoot || "", entry.provider, entry.handle);
      entry.pidFile = file === null ? "" : filePath(file);
    }
    if (!trim(entry.pidFile).length) {
      return;
    }
    writeJsonFile(new File(entry.pidFile), {
      provider: entry.provider,
      protocol: entry.protocol,
      handle: entry.handle,
      pid: pid,
      command: entry.command,
      cwd: entry.cwd,
      workspaceRoot: entry.workspaceRoot || "",
      codexHome: entry.home && entry.home.path ? entry.home.path : "",
      ownerPid: currentJvmPid(),
      bridgeVersion: bridgeProjectVersion(),
      guarded: entry.guarded === true,
      createdAt: entry.createdAt,
      lastAccess: entry.lastAccess,
      ttlMs: entry.ttlMillis
    });
  }

  function deleteEntryPidFile(entry) {
    try {
      if (entry && trim(entry.pidFile).length) {
        new File(entry.pidFile)["delete"]();
      }
    } catch (_ignoreDeleteEntryPidFile) {}
  }

  function sweepCodexAppServerPidFiles(workspaceRoot, maxIdleMs) {
    return sweepProviderPidFiles(workspaceRoot, "codex", maxIdleMs);
  }

  function sweepProviderPidFiles(workspaceRoot, provider, maxIdleMs) {
    var dir = providerPidRegistryDir(workspaceRoot, provider);
    var result = { stopped: [], kept: [] };
    if (dir === null || !dir.isDirectory()) {
      return result;
    }
    var files = dir.listFiles();
    if (files === null) {
      return result;
    }
    var current = now();
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (!file.isFile() || String(file.getName()).indexOf(".json") === -1) {
        continue;
      }
      var record = readJsonFile(file);
      var pid = record ? Number(record.pid || 0) : 0;
      if (!pid || !processHandleAlive(pid)) {
        try { file["delete"](); } catch (_ignoreDeleteDeadPidFile) {}
        continue;
      }
      var lastAccess = Number(record.lastAccess || record.createdAt || file.lastModified() || 0);
      var ownerPid = Number(record.ownerPid || 0);
      var verdict = pidRecordVerdict(record, {
        registered: registryContainsPid(pid),
        currentPid: currentJvmPid(),
        ownerAlive: ownerPid > 0 && processHandleAlive(ownerPid),
        bridgeVersion: bridgeProjectVersion(),
        idleMs: current - lastAccess,
        maxIdleMs: maxIdleMs
      });
      if (verdict.stop) {
        destroyPidTree(pid);
        try { file["delete"](); } catch (_ignoreDeleteStoppedPidFile) {}
        result.stopped.push({ pid: pid, handle: record.handle || "", idleMs: current - lastAccess, reason: verdict.reason });
      } else {
        result.kept.push({ pid: pid, handle: record.handle || "", idleMs: current - lastAccess, reason: verdict.reason });
      }
    }
    return result;
  }

  function writeJson(entry, message) {
    if (entry && (entry.protocol === "codex-app-server" || entry.protocol === "claude-stream-json") && message && message.jsonrpc) {
      delete message.jsonrpc;
    }
    var text = JSON.stringify(message);
    entry.writer.write(text);
    entry.writer.newLine();
    entry.writer.flush();
  }

  function sendJsonResponse(entry, id, result) {
    try {
      writeJson(entry, {
        jsonrpc: "2.0",
        id: id,
        result: result || {}
      });
      pushEvent(entry, "acp/client_response", { id: id, result: result || {} });
    } catch (e) {
      entry.lastError = String(e);
      pushEvent(entry, "error", { message: String(e), phase: "client_response" });
    }
  }

  function sendJsonError(entry, id, code, message) {
    try {
      writeJson(entry, {
        jsonrpc: "2.0",
        id: id,
        error: {
          code: code,
          message: String(message)
        }
      });
    } catch (e) {
      entry.lastError = String(e);
    }
  }

  function choosePermissionOption(options) {
    if (!options || !options.length) {
      return "";
    }
    var first = "";
    var preferred = "";
    for (var i = 0; i < options.length; i++) {
      var option = options[i];
      var optionId = String(option.optionId || option.option_id || option.id || "");
      var name = String(option.name || "").toLowerCase();
      var kind = String(option.kind || "").toLowerCase();
      if (!first.length) {
        first = optionId;
      }
      if (optionId === "allow_once" || optionId === "allow") {
        return optionId;
      }
      if (!preferred.length && (kind.indexOf("allow") >= 0 || name.indexOf("allow") >= 0 || name.indexOf("approve") >= 0)) {
        preferred = optionId;
      }
    }
    return preferred || first;
  }

  // Vibe tells the model a rejected call was the user's choice ("provide an alternative plan"); a cancel is a bare deny.
  function chooseRejectOption(options) {
    for (var i = 0; i < (options || []).length; i++) {
      var option = options[i] || {};
      var optionId = String(option.optionId || option.option_id || option.id || "");
      if (optionId === "reject_once" || String(option.kind || "").toLowerCase() === "reject_once") {
        return optionId;
      }
    }
    return "";
  }

  // Interactions the panel answers: the agent's questions (ACP elicitation/create, Vibe's ask_user_question) and, in the
  // "ask" permission mode, its permission requests. The Bridge holds the agent's request, pushes question/request or
  // permission/request, and answers the agent when the panel calls agent_interaction_answer. A request left unanswered
  // is cancelled (question/expired, permission/expired: a permission then gets reject_once) after its timeout, and a
  // stopped turn cancels its pending requests. Both are offered only to a panel that said it shows them
  // (panelInteractions at start), so an older Assistant keeps the former behaviour.
  var INTERACTION_QUESTION_TIMEOUT_MILLIS = 10 * 60 * 1000;
  var INTERACTION_PERMISSION_TIMEOUT_MILLIS = 5 * 60 * 1000;

  function panelInteractionsOf(options) {
    var raw = options ? (typeof options.panelInteractions !== "undefined" ? options.panelInteractions : optionOrRequest(options, "panelInteractions")) : "";
    var text = String(raw == null ? "" : raw).toLowerCase();
    return { questions: /(^|[,\s])questions($|[,\s])/.test(text), permissions: /(^|[,\s])permissions($|[,\s])/.test(text) };
  }

  function nextInteractionId(entry, kind) {
    entry.interactionCounter = Number(entry.interactionCounter || 0) + 1;
    return kind + "-" + now().toString(36) + "-" + entry.interactionCounter;
  }

  function pendingInteractions(entry) {
    if (!entry.pendingInteractions) {
      entry.pendingInteractions = {};
    }
    return entry.pendingInteractions;
  }

  function holdQuestion(entry, message, params) {
    var requestId = nextInteractionId(entry, "question");
    var timeout = INTERACTION_QUESTION_TIMEOUT_MILLIS;
    pendingInteractions(entry)[requestId] = { kind: "question", messageId: message.id, at: now(), expiresAt: now() + timeout };
    pushEvent(entry, "question/request", {
      requestId: requestId,
      sessionId: params.sessionId || params.session_id || "",
      toolCallId: params.toolCallId || params.tool_call_id || "",
      message: String(params.message || ""),
      schema: params.requestedSchema || params.requested_schema || null,
      expiresInMs: timeout
    });
    return requestId;
  }

  function holdPermission(entry, message, params) {
    var requestId = nextInteractionId(entry, "permission");
    var timeout = INTERACTION_PERMISSION_TIMEOUT_MILLIS;
    var options = params.options || [];
    var offered = [];
    for (var i = 0; i < options.length; i++) {
      var option = options[i] || {};
      offered.push({
        optionId: String(option.optionId || option.option_id || option.id || ""),
        name: String(option.name || ""),
        kind: String(option.kind || "")
      });
    }
    pendingInteractions(entry)[requestId] = { kind: "permission", messageId: message.id, options: offered, at: now(), expiresAt: now() + timeout };
    var toolCall = params.toolCall || params.tool_call || null;
    pushEvent(entry, "permission/request", {
      requestId: requestId,
      sessionId: params.sessionId || params.session_id || "",
      title: permissionToolTitle(entry, toolCall),
      toolCall: toolCall,
      options: offered,
      expiresInMs: timeout
    });
    return requestId;
  }

  // Cancels the requests past their timeout (reason "expired") or all of them (a stopped turn, a closed process).
  function settleInteractions(entry, reason, all) {
    var pending = entry && entry.pendingInteractions;
    if (!pending) {
      return 0;
    }
    var count = 0;
    var ids = [];
    for (var id in pending) {
      if (Object.prototype.hasOwnProperty.call(pending, id)) {
        ids.push(id);
      }
    }
    for (var i = 0; i < ids.length; i++) {
      var item = pending[ids[i]];
      if (!item || (!all && now() < Number(item.expiresAt || 0))) {
        continue;
      }
      delete pending[ids[i]];
      count++;
      try {
        if (item.kind === "question") {
          sendJsonResponse(entry, item.messageId, { action: "cancel" });
          pushEvent(entry, reason === "expired" ? "question/expired" : "question/resolved", { requestId: ids[i], action: "cancel", reason: reason });
        } else {
          var rejectId = chooseRejectOption(item.options || []);
          sendJsonResponse(entry, item.messageId, { outcome: rejectId.length ? { outcome: "selected", optionId: rejectId } : { outcome: "cancelled" } });
          pushEvent(entry, reason === "expired" ? "permission/expired" : "permission/cancelled", { requestId: ids[i], optionId: rejectId || null, reason: reason });
        }
      } catch (e) {
        entry.lastError = String(e);
      }
    }
    return count;
  }

  // The panel's answer: a question gets {action, content}, a permission one of the options it was offered.
  C8O.agentBridge.answerInteraction = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    var entry = getRegistry().get(handle);
    if (entry === null || typeof entry === "undefined") {
      return { ok: false, status: "not_found", handle: handle, timestamp: now() };
    }
    var requestId = trim(options.requestId);
    var pending = pendingInteractions(entry);
    var item = requestId.length ? pending[requestId] : null;
    if (!item) {
      return { ok: false, status: "not_pending", handle: handle, requestId: requestId, timestamp: now() };
    }
    if (item.kind === "question") {
      var action = trim(options.action).toLowerCase();
      if (action !== "accept" && action !== "decline" && action !== "cancel") {
        return { ok: false, status: "error", error: "action must be accept, decline or cancel", timestamp: now() };
      }
      var content = options.content;
      // A sequence variable reaches Rhino as a java.lang.String, not a JS string: anything but an object is JSON text.
      if (content !== null && typeof content !== "undefined" && Object.prototype.toString.call(content) !== "[object Object]") {
        var contentText = trim(String(content));
        try {
          content = contentText.length ? JSON.parse(contentText) : null;
        } catch (_badContent) {
          return { ok: false, status: "error", error: "content must be a JSON object", timestamp: now() };
        }
      }
      if (action === "accept" && (!content || typeof content !== "object" || Array.isArray(content))) {
        return { ok: false, status: "error", error: "an accepted question needs its content", timestamp: now() };
      }
      delete pending[requestId];
      sendJsonResponse(entry, item.messageId, action === "accept" ? { action: "accept", content: content } : { action: action });
      pushEvent(entry, "question/resolved", { requestId: requestId, action: action, content: action === "accept" ? content : null });
      return { ok: true, status: "answered", handle: handle, requestId: requestId, timestamp: now() };
    }
    var optionId = trim(options.optionId);
    var offered = false;
    for (var i = 0; i < (item.options || []).length; i++) {
      if (item.options[i].optionId === optionId) {
        offered = true;
      }
    }
    if (!offered) {
      return { ok: false, status: "error", error: "optionId is not one of the options offered", timestamp: now() };
    }
    delete pending[requestId];
    sendJsonResponse(entry, item.messageId, { outcome: { outcome: "selected", optionId: optionId } });
    pushEvent(entry, "permission/selected", { requestId: requestId, optionId: optionId, byUser: true });
    return { ok: true, status: "answered", handle: handle, requestId: requestId, timestamp: now() };
  };

  function handleAgentRequest(entry, message) {
    var method = String(message.method || "");
    var params = message.params || {};
    pushEvent(entry, "acp/request_from_agent", { method: method, id: message.id || null, params: params });

    if (method === "elicitation/create") {
      // A question of the agent (Vibe's ask_user_question): held for the panel when it shows questions, else cancelled
      // (the agent then goes on without the answer, as when the user dismisses the question).
      if (entry.panelQuestions === true && String(params.mode || "form") === "form") {
        holdQuestion(entry, message, params);
      } else {
        sendJsonResponse(entry, message.id, { action: "cancel" });
      }
      return;
    }

    if (method === "session/request_permission" && entry.permissionMode === "ask" && entry.panelPermissions === true
      && entry.noCode !== true && !noCodePermissionRefused(entry, params)) {
      holdPermission(entry, message, params);
      return;
    }

    if (method === "session/request_permission") {
      if (noCodePermissionRefused(entry, params)) {
        var rejectId = chooseRejectOption(params.options || []);
        pushEvent(entry, "permission/refused", {
          reason: /^(Reading |Writing |Editing |read_file[: ]|write_file[: ]|edit[: ]|bash[: ]|file_system\.)/i.test(permissionToolTitle(entry, params.toolCall || params.tool_call)) ? "nocode_tool_policy" : "unknown_tool",
          title: permissionToolTitle(entry, params.toolCall || params.tool_call),
          toolCall: params.toolCall || params.tool_call || null
        });
        sendJsonResponse(entry, message.id, {
          outcome: rejectId.length ? { outcome: "selected", optionId: rejectId } : { outcome: "cancelled" }
        });
        return;
      }
      var optionId = choosePermissionOption(params.options || []);
      if (optionId.length) {
        pushEvent(entry, "permission/selected", {
          optionId: optionId,
          toolCall: params.toolCall || params.tool_call || null
        });
        sendJsonResponse(entry, message.id, {
          outcome: {
            outcome: "selected",
            optionId: optionId
          }
        });
      } else {
        pushEvent(entry, "permission/cancelled", {
          toolCall: params.toolCall || params.tool_call || null
        });
        sendJsonResponse(entry, message.id, {
          outcome: {
            outcome: "cancelled"
          }
        });
      }
      return;
    }

    if (method === "fs/read_text_file" || method === "fs/write_text_file" || method.indexOf("terminal/") === 0) {
      sendJsonError(entry, message.id, -32601, "ACP client capability is disabled: " + method);
      return;
    }

    sendJsonError(entry, message.id, -32601, "Unsupported ACP client method: " + method);
  }

  function extractContentText(content) {
    if (content === null || typeof content === "undefined") {
      return "";
    }
    if (typeof content === "string") {
      return content;
    }
    if (typeof content.text !== "undefined") {
      return String(content.text);
    }
    if (content.content && typeof content.content.text !== "undefined") {
      return String(content.content.text);
    }
    try {
      return JSON.stringify(content);
    } catch (_ignoreStringify) {
      return String(content);
    }
  }

  function rememberAcpToolStart(entry, toolCallId) {
    if (!trim(toolCallId).length) {
      return;
    }
    entry.toolStartedAt = entry.toolStartedAt || {};
    var ids = Object.keys(entry.toolStartedAt);
    if (ids.length >= 500) {
      delete entry.toolStartedAt[ids[0]];
    }
    entry.toolStartedAt[toolCallId] = now();
  }

  // The retryable answer the Convertigo MCP of this engine gave the conversation (lib_ConvertigoMCP keeps the last one of
  // each Tigo conversation, X-Convertigo-Conversation-Id, in the store the server shares between projects) between from
  // and to, or null. Vibe reports any HTTP error of an MCP as mcp_http_error, not retryable, without its status: the 503
  // of a token C8Oforms could not check while it was deployed read as a lasting failure (test-nocode 28/10, feedback
  // group 1d0f4cb9).
  var MCP_RETRYABLE_ANSWERS_KEY = "lib_ConvertigoMCP.retryableAnswers";

  function mcpRetryableAnswer(conversationId, from, to) {
    try {
      var store = getServerStore();
      var answers = store !== null && trim(conversationId).length ? store.get(MCP_RETRYABLE_ANSWERS_KEY) : null;
      var text = answers === null || typeof answers === "undefined" ? null : answers.get(trim(conversationId));
      var answer = text === null || typeof text === "undefined" ? null : JSON.parse(String(text));
      return answer && Number(answer.at) >= from && Number(answer.at) <= to ? answer : null;
    } catch (_ignoreRetryableAnswer) {
      return null;
    }
  }

  // A tool call the agent runtime could not complete. Vibe sends every such failure with the same message, "The provided
  // tool call failed": its error code (mcp_transport_failed, mcp_timeout...), whether it would retry and any details are
  // the cause, so the update carries them as failure, with the duration of the call. An HTTP error the Convertigo MCP
  // answered the call as retryable (503) is retryable, with the status and the MCP's code as details.
  function acpToolFailure(entry, update, toolCallId, status) {
    var startedAt = entry.toolStartedAt && toolCallId ? entry.toolStartedAt[toolCallId] : null;
    var terminal = status === "failed" || status === "completed" || status === "cancelled";
    if (terminal && startedAt != null) {
      delete entry.toolStartedAt[toolCallId];
    }
    if (status !== "failed") {
      return null;
    }
    var output = update.rawOutput || update.raw_output || null;
    var error = output && typeof output === "object" ? (output.error && typeof output.error === "object" ? output.error : output) : null;
    if (!error || !trim(error.code).length) {
      return null;
    }
    var failure = {
      code: String(error.code),
      message: trim(error.message),
      retryable: error.retryable === true,
      details: typeof error.details === "undefined" ? null : error.details,
      durationMs: startedAt != null ? Math.max(0, now() - startedAt) : null
    };
    if (failure.code === "mcp_http_error" && !failure.retryable) {
      // The MCP notes its answer before Vibe reads it; a call of unknown start looks one minute back.
      var at = now();
      var answer = mcpRetryableAnswer(entry.mcpConversationId, startedAt != null ? startedAt - 1000 : at - 60000, at + 1000);
      if (answer !== null) {
        failure.retryable = true;
        if (failure.details === null) {
          failure.details = { httpStatus: Number(answer.status) || 0, mcpCode: trim(answer.code) };
        }
      }
    }
    return failure;
  }

  // A Vibe session that lost the Convertigo MCP stays without it: every later Convertigo call fails at once, and the
  // model tries again (52 failed databaseobject-tree-get in 6 minutes for a Studio 8.4.6 user, 28/10). An HTTP 401 of the
  // MCP during a call makes Vibe suspend the server for the session. Up to Vibe 3.0.2 the suspension asks the Rust core
  // for a capability reconfigure that it refuses while the call runs, the failure of the call says "Core rejected durable
  // input: RustRejectedApplyResult(type='rejected', rejection=RustInvalidStateRejection(code='invalid_state',
  // command_type='reconfigure', state='running'))" (code effect_recovery_failed), and every later call repeats it. From
  // 3.0.3 the call fails with mcp_authorization_required, then mcp_unknown_route. Either way the process keeps it until
  // it is replaced: the first such failure marks it for a restart on the same session at the next start, and after
  // VIBE_MCP_LOST_FAILURES_MAX of them in a row the Bridge ends the turn.
  var VIBE_CORE_REFUSAL_PATTERN = /Core rejected durable input: (RustRejectedApplyResult\([^\n"]*)/;
  var VIBE_MCP_LOST_CODES = { mcp_authorization_required: true, mcp_unknown_route: true };
  // Vibe 3.2 opens an MCP session for each call. When that session cannot open (initialize) or list the tools before the
  // call, the call fails with mcp_transport_failed (or mcp_timeout, mcp_transport_disconnected) and a message that says
  // the step failed "before the call", so the tool did not run, and that calling it again repeats no side effect: the
  // model calls again. A Studio whose MCP did not answer for 12 to 83 s per call got 35 calls in 36 min, and 121 in 100 s
  // (feedback groups 9bb385f7, 66bb1473, 49461ede..., 11-20/12). The process itself is not broken, the next call opens a
  // new session: these failures count as a lost MCP for the turn (cause convertigo_mcp_unanswered) without marking the
  // process for a restart, and only a Convertigo call that goes through resets their count (a file read in between does
  // not).
  var VIBE_MCP_UNANSWERED_CODES = { mcp_transport_failed: true, mcp_timeout: true, mcp_transport_disconnected: true };
  var VIBE_MCP_BEFORE_CALL_PATTERN = /\bbefore the call\b/i;
  // The restart reasons vibeStart honours by replacing the process.
  var VIBE_MCP_LOST_RESTARTS = { core_rejected_input: true, convertigo_mcp_suspended: true, mcp_token_expired: true };

  // The Convertigo MCP a Vibe session reads its tools from: the lib_ConvertigoMCP the engine has loaded, by its version
  // and the loaded project itself, so that a reinstall of the same version counts too. "absent" without the project,
  // "" while the engine cannot give it (AgentStackInstall replacing it).
  // test-nocode 16/11: a No Code conversation prewarmed while AgentStackInstall replaced lib_ConvertigoMCP had no
  // Convertigo tool at all for its whole life ("Searchable connector groups" without mcp_Convertigo). Vibe resolves its
  // MCP servers when its session starts, and its core refuses to reconfigure them during a turn: the tools it found
  // later never reached the model. So vibeStart notes the generation a session started with, starts it again when the
  // MCP changed while it started, and restarts a resident or prewarmed session whose MCP was replaced since.
  // Tests replace mcpGenerationProbe and mcpGenerationSleep.
  var VIBE_MCP_UPDATING_MESSAGE = "The Convertigo tools were being updated while Tigo started. Send your message again in a moment.";
  var MCP_GENERATION_WAIT_MS = 90000;
  var MCP_GENERATION_STABLE_MS = 3000;
  var MCP_GENERATION_POLL_MS = 250;
  var mcpGenerationProbe = function () {
    var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
    try {
      if (manager.existsProject(MCP_CATALOG_PROJECT) !== true) {
        return "absent";
      }
    } catch (_ignoreExists) {}
    try {
      var project = manager.getOriginalProjectByName(MCP_CATALOG_PROJECT);
      if (project === null || typeof project === "undefined") {
        return "";
      }
      return trim(project.getVersion()) + "@" + Packages.java.lang.System.identityHashCode(project);
    } catch (_ignoreNotLoaded) {
      return "";
    }
  };
  var mcpGenerationSleep = function (ms) {
    Thread.sleep(ms);
  };

  function currentMcpGeneration() {
    try {
      return trim(mcpGenerationProbe());
    } catch (_ignoreProbe) {
      return "";
    }
  }

  // The generation once lib_ConvertigoMCP is loaded and has not changed for MCP_GENERATION_STABLE_MS (an install
  // replaces it in several steps), or "" past maxMs.
  function waitForStableMcpGeneration(maxMs) {
    var deadline = now() + maxMs;
    var last = currentMcpGeneration();
    var since = now();
    while (true) {
      if (last.length && now() - since >= MCP_GENERATION_STABLE_MS) {
        return last;
      }
      if (now() >= deadline) {
        return "";
      }
      mcpGenerationSleep(MCP_GENERATION_POLL_MS);
      var next = currentMcpGeneration();
      if (next !== last) {
        last = next;
        since = now();
      }
    }
  }

  // A session started with another generation than the one loaded now: its tools are those of a replaced MCP, or none.
  function vibeMcpGenerationStale(entry) {
    if (!entry || entry.settingsProbe === true) {
      return false;
    }
    return trim(entry.mcpGeneration) !== currentMcpGeneration();
  }
  // Vibe ends a turn on any assistant message without a tool call. mistral-large-4 ended 3 of its 4 early turns on a
  // message that was only the name of a tool ("run_typescript", no call), and one on an announcement of its next step;
  // the user saw "run_typescript" as the answer and had to write "continue" (usage tests 30/10). The Bridge sends one
  // corrective prompt in the same turn, at most VIBE_TURN_NUDGES_MAX times: always for a bare tool name; for an
  // announcement only when it is short, asks nothing, and no write was refused in the turn; for the error of a tool call
  // only while the agent's plan is unfinished (see vibeToolErrorAnswerOf). Never after a stop or an error. Each nudge is
  // a turn/nudge event and a line of the work log.
  var VIBE_TURN_NUDGES_MAX = 2;
  var VIBE_BUILTIN_TOOL_NAMES = ["run_typescript", "bash", "git_bash", "powershell", "read_file", "write_file", "edit",
    "grep", "web_fetch", "web_search", "task", "todo", "skill", "search_tool_functions", "process"];
  var VIBE_MCP_TOOL_NAME = /^(?:mcp_)?(?:Convertigo|playwright)[._][A-Za-z0-9_\-]+/i;
  var VIBE_ASKS_USER = /\b(?:confirme[zr]?|confirm|valide[zr]?|dites-moi|dis-moi|voulez-vous|veux-tu|souhaitez-vous|pr\u00e9f\u00e9rez-vous|shall i|should i|do you want|would you like|let me know|tell me)\b/i;
  var VIBE_ANNOUNCES = /\b(?:je vais|je v\u00e9rifie|je m'appr\u00eate \u00e0|maintenant,? je|ensuite,? je|i will|i'll|i am going to|i'm going to|let me|next,? i|now i)\b/i;
  // A closing that hands over to the user ("je vais maintenant vous laisser tester") announces nothing to do.
  var VIBE_HANDS_OVER = /\b(?:vous laisser|te laisser|laisse(?:r|z)? (?:la main|tester)|let you|leave (?:it|this|the rest) to you|hand (?:it|this) (?:back|over)|m'arr\u00eater|i'll stop|stop here)\b/i;
  // A call that only reads (a tree, a list, a file, a guide, the lint) is not the agent acting on the project: a turn
  // that only read and ends on a plan is answering a question, not stopping mid-way.
  var VIBE_READ_TOOL = /(?:^|[._\-])(?:get|list|search|read|status|describe|find|lint|audit|view|snapshot|tabs|screenshot|evaluate|resources_read)(?:$|[._\-])|^(?:read_file|grep|search_tool_functions|todo|skill|web_fetch|web_search|run_typescript)$/i;
  // The cards of the Tigo panel write nothing in a project or an application: the offers under an answer (next-steps) and
  // the project mode of No Code (MCP js/nocode_pm_tools.js: its list of requests, a decision, a validation, the go). A
  // turn that ends on one of them waits for the user's answer: it is not the agent announcing a step it did not take.
  var VIBE_CARD_TOOL = /(?:^|[._])(?:next[_-]steps|nocode[_-](?:requests[_-]update|decision[_-]ask|validation[_-]ask|publish[_-]ask))$/i;
  // Of those, the cards that ask the user (a decision, a validation, the go): when one is the last call of the turn, the
  // turn waits for the user's answer, even after a write and an announcing last sentence.
  var VIBE_ASK_TOOL = /(?:^|[._])nocode[_-](?:decision|validation|publish)[_-]ask$/i;

  function vibeToolAsksUser(title) {
    return VIBE_ASK_TOOL.test(trim(String(title || "").split(/[\s:(]/)[0]));
  }

  // A shell command may be a read too: it does not count (if in doubt, no nudge).
  function vibeToolActs(title) {
    var name = trim(String(title || "").split(/[\s:(]/)[0]);
    if (/^(?:write_file|edit)$/i.test(name)) {
      return true;
    }
    return /^[A-Za-z][A-Za-z0-9]*[_.][A-Za-z0-9_.\-]*$/.test(name) && !VIBE_READ_TOOL.test(name) && !VIBE_CARD_TOOL.test(name);
  }

  function rememberVibeToolName(entry, title) {
    var name = trim(String(title || "").split(/[\s:(]/)[0]);
    if (!/^[A-Za-z][A-Za-z0-9]*[_.][A-Za-z0-9_.\-]*$/.test(name)) {
      return;
    }
    entry.seenToolNames = entry.seenToolNames || {};
    entry.seenToolNames[name.toLowerCase()] = true;
  }

  // A tool answer of a write the user refused (No Code "confirm before writing"): the turn then ends on purpose.
  function vibeWriteRefused(update) {
    try {
      return /\\?"status\\?"\s*:\s*\\?"refused\\?"/.test(JSON.stringify(update.rawOutput || update.raw_output || update.content || ""));
    } catch (_ignoreRefusedRead) {
      return false;
    }
  }

  // A call the agent printed instead of making it, so Vibe ended the turn. The whole message (quotes, backticks and
  // closing punctuation stripped) is a tool name, then up to 40 characters glued to it (any script, digits, punctuation,
  // but no space and no "?"), then nothing, its JSON arguments or its arguments in parentheses up to the end; or the name
  // and one short stray token. Replies recorded on 30/10: "run_typescript", "run_typescript rhyumbe",
  // "run_typescriptInteraction", 'run_typescriptatischeck{"code": "..."}', 'run_typescript\u9032{"code": "..."}',
  // 'run_typescript(code="...")'. The name is a known compound one (run_typescript, a tool of the session) or a
  // Convertigo or Playwright MCP name; task, edit, bash, skill and process are words too and count only alone; todo also takes a complete JSON plan object
  // ("Task completed." is an answer). Past the name only that junk, that one token or one block to the end is allowed, so
  // a sentence or a question never matches. reason: tool_name for a name, printed_call for a name with its arguments.
  // The start of an arguments block written with extra escapes: an optional \( or {, then a quoted key and its colon.
  var VIBE_ESCAPED_ARGUMENTS = /^\s*\\?[({]?\s*\\?"[A-Za-z_]\w*\\?"\s*:/;

  // Keep the beginning of the final message: a source in JSON can exceed the short announcement tail.
  // Bounded storage, no suffix-only detection after overflow (a quoted example must never become a call).
  var VIBE_FINAL_TEXT_MAX = 262144;

  function vibePrintedCallRetryLimit() {
    try {
      var value = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue("agentbridge.vibe.printed_call_retries");
      if (value !== null && typeof value !== "undefined" && trim(value).length) {
        return intValue(String(value), 1, 0, 1);
      }
    } catch (_missingPrintedCallRetrySymbol) {}
    return 1;
  }

  function vibeFinalText(entry) {
    return entry.turnFinalTextOverflow === true ? "" : trim(typeof entry.turnFinalText === "string" ? entry.turnFinalText : entry.turnTail || "");
  }

  function vibePrintedJsonCallOf(entry, body) {
    var names = VIBE_BUILTIN_TOOL_NAMES.concat(Object.keys(entry.seenToolNames || {}));
    var lower = body.toLowerCase(), name = "";
    for (var i = 0; i < names.length; i++) {
      if (lower.indexOf(names[i].toLowerCase()) === 0 && names[i].length > name.length) {
        name = body.substring(0, names[i].length);
      }
    }
    // Generic MCP names are namespaced; arbitrary words followed by JSON are not tools.
    if (!name.length) { name = (/^mcp_[A-Za-z0-9_]+(?:[.\-][A-Za-z0-9_]+)*/i.exec(body) || [""])[0]; }
    if (!name.length) { return null; }
    var block = /^[^\sA-Za-z0-9_{}?]{0,8}\s*(\{[\s\S]*\})$/.exec(body.substring(name.length));
    if (!block) { return null; }
    try {
      var args = JSON.parse(block[1]);
      if (args === null || typeof args !== "object" || Array.isArray(args)) { return null; }
    } catch (_invalidPrintedJson) { return null; }
    return { reason: "printed_call", tool: name };
  }

  function vibePrintedCallOf(entry, text) {
    var body = trim(text).replace(/^[`'"*\s]+|[`'"*\s.:;!]+$/g, "");
    var jsonCall = vibePrintedJsonCallOf(entry, body);
    if (jsonCall !== null) { return jsonCall; }
    var alone = body.replace(/\(\s*\)$/, "");
    if (VIBE_BUILTIN_TOOL_NAMES.indexOf(alone.toLowerCase()) >= 0) {
      return { reason: "tool_name", tool: alone };
    }
    // A todo call is a short name too, but a complete JSON argument object makes it a printed plan update.
    // Keep the existing bounded nudge: never execute text as a tool call or expand the turn's permissions.
    var todo = /^todo\s*(?:\u2026|\.\.\.|:)?\s*(?:(\{[\s\S]*\})|\(\s*(\{[\s\S]*\})\s*\))$/i.exec(body);
    if (todo) {
      try { JSON.parse(todo[1] || todo[2]); return { reason: "printed_call", tool: "todo" }; }
      catch (_invalidTodoJson) { return null; }
    }
    var name = vibeCompoundToolPrefix(entry, body) || (VIBE_MCP_TOOL_NAME.exec(body) || [""])[0];
    if (!name.length) {
      return null;
    }
    var rest = body.substring(name.length);
    var block = /^[^\s?{}()]{0,40}\s*(\{[\s\S]*\}|\(\s*\S[\s\S]*\))$/.exec(rest);
    if (block) {
      if (block[1].charAt(0) === "{") {
        try {
          JSON.parse(block[1]);
        } catch (_notArguments) {
          // Arguments escaped once too often are not JSON but still start with a key (PCA eval 30/10, m2:
          // run_typescript{\("code\": \"async function main() {...}\"\)}): the turn ended and no nudge came.
          if (!VIBE_ESCAPED_ARGUMENTS.test(block[1].substring(1))) {
            return null;
          }
        }
      }
      return { reason: "printed_call", tool: name };
    }
    if (/^\s*\[/.test(rest)) { return null; }
    return /^([^\s?]{1,40}|\s+[^\s?]{1,40})?$/.test(rest) ? { reason: "tool_name", tool: name } : null;
  }

  // The longest known compound tool name (run_typescript, mcp_Convertigo.x: a "_" or a ".") that starts head, if any.
  function vibeCompoundToolPrefix(entry, head) {
    var names = VIBE_BUILTIN_TOOL_NAMES.concat(Object.keys(entry.seenToolNames || {}));
    var lower = String(head).toLowerCase();
    var found = "";
    for (var i = 0; i < names.length; i++) {
      if (/[_.]/.test(names[i]) && lower.indexOf(names[i]) === 0 && names[i].length > found.length) {
        found = head.substring(0, names[i].length);
      }
    }
    return found;
  }

  function vibeAnnouncesNextStep(text) {
    var body = trim(text);
    if (!body.length || body.length > 600 || body.indexOf("?") >= 0 || VIBE_ASKS_USER.test(body) || VIBE_HANDS_OVER.test(body)) {
      return false;
    }
    var sentences = body.replace(/[.!\u2026\s]+$/, "").split(/[.!\u2026]\s+/);
    return VIBE_ANNOUNCES.test(sentences[sentences.length - 1]);
  }

  // A final message that is only the error of a tool call. mistral-large-4 ended a turn 8 minutes in, its plan at 3 of 7
  // steps, on a message that only repeated an earlier failure of its code: 'run_typescript failed: {"name":"TypeError",
  // "message":"Cannot read properties of undefined (reading \'slice\')","stack":"..."}' (Electron Studio, 13/11); the
  // user had to write "continue". The whole message (backticks, code fences and enclosing quotes stripped) is one of:
  // - a tool name, "failed:" (or "error:"), then a JSON object, an exception line with its stack, or (for a compound
  //   name such as run_typescript, not a word such as task) one short line;
  // - an error object in JSON: {name: "<X>Error", message} or {error: ...} with no result or data;
  // - an exception line ("TypeError: ...", "java.lang.IllegalStateException: ..."; a bare "Error:" is prose too) and
  //   only stack lines after it.
  // Anything else (a sentence that explains the error to the user, a question) is an answer.
  var VIBE_TOOL_FAILED = /^([A-Za-z][A-Za-z0-9_.\-]*)\s+(?:failed|error)\s*:\s*([\s\S]+)$/i;
  var VIBE_EXCEPTION_LINE = /^(?:Uncaught\s+)?((?:[a-z][A-Za-z0-9_$]*\.)*[A-Z][A-Za-z0-9_$]*(?:Error|Exception))(?::\s*(.*))?$/;
  var VIBE_STACK_LINE = /^(?:at\s+\S|\.\.\.\s*\d+\s+(?:more|common frames)|Caused by:\s|$)/;
  var VIBE_TOOL_ERROR_MAX = 8000;

  // An exception line and its stack lines only, or null.
  function vibeExceptionOf(text) {
    var lines = String(text).split(/\r?\n/);
    var head = VIBE_EXCEPTION_LINE.exec(trim(lines[0]));
    if (!head || (head[2] && head[2].indexOf("?") >= 0)) {
      return null;
    }
    for (var i = 1; i < lines.length; i++) {
      if (!VIBE_STACK_LINE.test(trim(lines[i]))) {
        return null;
      }
    }
    return trim(lines[0]);
  }

  // The error object of a JSON message, or null.
  function vibeJsonErrorOf(text) {
    if (!/^\{[\s\S]*\}$/.test(text)) {
      return null;
    }
    var value;
    try {
      value = JSON.parse(text);
    } catch (_notJsonError) {
      return null;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return null;
    }
    if (typeof value.name === "string" && /(?:Error|Exception)$/.test(value.name) && typeof value.message === "string") {
      return value.name + ": " + value.message;
    }
    var error = value.error;
    if (error && typeof value.result === "undefined" && typeof value.data === "undefined") {
      if (typeof error === "string") {
        return error;
      }
      if (typeof error === "object") {
        var said = trim(error.message || error.details || error.code || "");
        return said.length ? said : JSON.stringify(error);
      }
    }
    return null;
  }

  function vibeKnownToolName(entry, name) {
    var lower = String(name).toLowerCase();
    if (VIBE_BUILTIN_TOOL_NAMES.indexOf(lower) >= 0 || (entry.seenToolNames && entry.seenToolNames[lower] === true)) {
      return true;
    }
    return /^mcp_[A-Za-z0-9_]+(?:[.\-][A-Za-z0-9_]+)*$/i.test(name) || VIBE_MCP_TOOL_NAME.test(name);
  }

  // {tool, error}: the tool ("" when the message does not name it) and the error in one line, or null.
  function vibeToolErrorAnswerOf(entry, text) {
    var body = trim(String(text || "")).replace(/^```[A-Za-z0-9_\-]*\s*\n?|\n?\s*```$/g, "");
    body = trim(body.replace(/^[`*\s]+|[`*\s]+$/g, ""));
    // Quotes around the whole message only: an error ends on a quote of its own ("Unexpected token ')'").
    var quoted = /^(["'])([\s\S]*)\1$/.exec(body);
    body = quoted ? trim(quoted[2]) : body;
    if (!body.length || body.length > VIBE_TOOL_ERROR_MAX) {
      return null;
    }
    var tool = "", error = null;
    var failed = VIBE_TOOL_FAILED.exec(body);
    if (failed && vibeKnownToolName(entry, failed[1])) {
      var rest = trim(failed[2]);
      tool = failed[1];
      error = vibeJsonErrorOf(rest) || vibeExceptionOf(rest);
      if (error === null && /^\{[\s\S]*\}$/.test(rest)) {
        try {
          JSON.parse(rest);
          error = rest;
        } catch (_notJsonFailure) {}
      }
      if (error === null && /[_.]/.test(tool) && rest.length <= 400 && !/[\r\n?]/.test(rest)) {
        error = rest;
      }
    } else if (!failed) {
      error = vibeJsonErrorOf(body) || vibeExceptionOf(body);
    }
    if (error === null) {
      return null;
    }
    error = trim(String(error).replace(/\s+/g, " ").replace(/`/g, "'"));
    return { tool: tool, error: error.length > 300 ? error.substring(0, 300) + "..." : error };
  }

  // The plan the agent last sent (ACP plan update, Vibe's todo list, the plan Tigo shows): {done, total, current} while a
  // step is pending or in progress, else null. A cancelled step counts as finished; a step without text is not shown.
  function vibeUnfinishedPlan(entry) {
    var entries = entry.planEntries;
    if (!entries || typeof entries.length !== "number" || !entries.length) {
      return null;
    }
    var done = 0, open = 0, total = 0, current = "", next = "";
    for (var i = 0; i < entries.length; i++) {
      var step = entries[i] || {};
      var status = trim(step.status || "").toLowerCase();
      var content = trim(step.content || step.title || "");
      if (!content.length) {
        continue;
      }
      total++;
      if (status === "completed") {
        done++;
      } else if (status === "in_progress") {
        open++;
        current = current || content;
      } else if (status === "pending") {
        open++;
        next = next || content;
      }
    }
    if (!open) {
      return null;
    }
    current = current || next;
    return { done: done, total: total, current: current.length > 160 ? current.substring(0, 160) + "..." : current };
  }

  function vibeTurnEndNudge(entry, result) {
    result = result || {};
    var stopReason = trim(result.stopReason || result.stop_reason || "");
    if ((stopReason.length && stopReason !== "end_turn") || entry.turnInterrupted === true || entry.turnWriteRefused === true ||
      Number(entry.turnNudges || 0) >= VIBE_TURN_NUDGES_MAX) {
      return null;
    }
    var text = vibeFinalText(entry);
    var printed = text.length ? vibePrintedCallOf(entry, text) : null;
    if (printed) {
      if (printed.reason === "printed_call" && Number(entry.turnPrintedCallRetries || 0) >= vibePrintedCallRetryLimit()) { return null; }
      return { reason: printed.reason, tool: printed.tool, text: text };
    }
    // The error of a tool call only while the agent works through its plan: a turn that made no call, or a plan that is
    // finished, ends as the agent chose.
    var failure = text.length && Number(entry.turnToolCalls || 0) > 0 ? vibeToolErrorAnswerOf(entry, text) : null;
    var plan = failure !== null ? vibeUnfinishedPlan(entry) : null;
    if (plan !== null) {
      return { reason: "tool_error", tool: failure.tool, error: failure.error, plan: plan, text: text };
    }
    // An announcement only after the turn acted: a plan or an explanation asked by the user ends on "ensuite, je
    // créerai..." with no call, or after reads only, and a nudge would push the agent into changing the project.
    // A turn whose last call is a card that asks the user (MCP nocode-decision-ask, -validation-ask, -publish-ask) waits
    // for their answer: never pushed on.
    if (entry.turnActed === true && entry.turnAskedUser !== true && vibeAnnouncesNextStep(text)) {
      return { reason: "announcement", tool: "", text: text };
    }
    // A turn that acted and ends with its plan still open, asking the user nothing: a client's agent stopped after 2 of
    // its tasks and the user had to write "continue" (feedback group da24f6dc). Once per user message.
    var openPlan = entry.turnActed === true && entry.turnAskedUser !== true && entry.turnOpenPlanNudged !== true && !vibeAsksUser(text)
      ? vibeUnfinishedPlan(entry) : null;
    return openPlan !== null ? { reason: "open_plan", tool: "", plan: openPlan, text: text } : null;
  }

  // The answer asks the user something: a question, or words that wait for their choice.
  function vibeAsksUser(text) {
    var body = trim(text);
    return body.indexOf("?") >= 0 || VIBE_ASKS_USER.test(body);
  }

  function sendVibeTurnNudge(entry, message) {
    var nudge = vibeTurnEndNudge(entry, message.result);
    if (nudge === null || !trim(entry.sessionId).length) {
      return false;
    }
    var printedCall = nudge.reason === "printed_call";
    var max = printedCall ? vibePrintedCallRetryLimit() : VIBE_TURN_NUDGES_MAX;
    var count = Number(printedCall ? entry.turnPrintedCallRetries || 0 : entry.turnNudges || 0) + 1;
    var prompt = nudge.reason === "tool_name"
      ? "Note from the Agent Bridge: your last message was only the name of the tool `" + nudge.tool + "`, with no call to it, so your turn ended. Call the tool now, or give your final answer."
      : nudge.reason === "printed_call"
      ? "Note from the Agent Bridge: your last message wrote a call to the tool `" + nudge.tool + "` as text instead of making it, so it was not executed. Emit it as a real tool call, then continue."
      : nudge.reason === "tool_error"
      ? "Note from the Agent Bridge: your last message was only the error of " + (nudge.tool ? "a call to the tool `" + nudge.tool + "`" : "a tool call") +
        ", not an answer, so your turn ended with your plan unfinished (" + nudge.plan.done + " of " + nudge.plan.total + " steps done" +
        (nudge.plan.current ? "; current step: " + nudge.plan.current : "") + "). That tool call failed with this error: `" + nudge.error +
        "`. Fix the call (for example a field your code read from a tool result that is not there) and continue the plan. If you cannot go on, give your final answer and say what blocks you."
      : nudge.reason === "open_plan"
      ? "Note from the Agent Bridge: your turn ended with your plan unfinished (" + nudge.plan.done + " of " + nudge.plan.total + " steps done" +
        (nudge.plan.current ? "; next: " + nudge.plan.current : "") + ") and no question to the user. Go on with the next step now. If you stop on " +
        "purpose (you need the user's answer, or something blocks you), update the plan and say so to the user in one or two sentences."
      : "Note from the Agent Bridge: your last message announced a next step but made no tool call, so your turn ended. If you meant to do it, do it now with a tool call. If the user only asked for a plan or an explanation, or you need their answer, reply with one short closing sentence instead.";
    var nudged;
    try {
      if (entry.turnInterrupted === true || entry.turnWriteRefused === true || entry.turnActive !== true || entry.status !== "running" || count > max) { return false; }
      nudged = sendAcpRequest(entry, "session/prompt", { sessionId: entry.sessionId, prompt: [{ type: "text", text: prompt }] });
    } catch (_ignoreNudgeSend) {
      return false;
    }
    entry.turnNudges = Number(entry.turnNudges || 0) + 1;
    if (printedCall) { entry.turnPrintedCallRetries = count; }
    if (nudge.reason === "open_plan") { entry.turnOpenPlanNudged = true; }
    entry.turnRequestId = String(nudged.id);
    entry.turnTail = "";
    entry.turnFinalText = "";
    entry.turnFinalTextOverflow = false;
    var said = nudge.text.length > 240 ? nudge.text.substring(0, 240) + "..." : nudge.text;
    pushEvent(entry, "turn/nudge", {
      reason: nudge.reason,
      tool: nudge.tool,
      count: count,
      max: max,
      endedRequestId: message.id,
      requestId: nudged.id,
      text: printedCall ? "" : said,
      textLength: nudge.text.length,
      error: nudge.error || "",
      plan: nudge.plan ? { done: nudge.plan.done, total: nudge.plan.total } : null
    });
    var line = nudge.reason === "tool_name"
      ? "Agent Bridge: the agent ended its turn on the tool name `" + nudge.tool + "` without calling it; it was asked to go on (" + count + "/" + max + ")."
      : nudge.reason === "printed_call"
      ? "Agent Bridge: the agent ended its turn on a call to `" + nudge.tool + "` written as text; it was asked to make it (" + count + "/" + max + ")."
      : nudge.reason === "tool_error"
      ? "Agent Bridge: the agent ended its turn on the error of " + (nudge.tool ? "`" + nudge.tool + "`" : "a tool call") + " with its plan at " +
        nudge.plan.done + "/" + nudge.plan.total + "; it was asked to fix the call and go on (" + count + "/" + max + ")."
      : nudge.reason === "open_plan"
      ? "Agent Bridge: the agent ended its turn with its plan at " + nudge.plan.done + "/" + nudge.plan.total + " and no question; it was asked to go on " +
        "or say why it stops (" + count + "/" + max + ")."
      : "Agent Bridge: the agent ended its turn announcing a next step without doing it; it was asked to go on (" + count + "/" + max + ").";
    pushEvent(entry, "progress/message", { text: line, nudge: nudge.reason });
    try { log.info("(lib_ConvertigoAgentBridge) " + line + " Handle " + entry.handle + (printedCall ? "" : ", ended text: " + said)); } catch (_ignoreNudgeLog) {}
    return true;
  }

  // The answer of an ACP turn the Bridge cancelled for identical failures (noteToolLoopFailure): the note goes in the same
  // turn. true when sent.
  function sendAcpToolLoopNote(entry, message) {
    if (!trim(entry.sessionId).length || !processAlive(entry.process)) {
      return false;
    }
    var note = takeToolLoopNote(entry);
    if (note === null) {
      return false;
    }
    try {
      var params = { sessionId: entry.sessionId, prompt: [{ type: "text", text: note }] };
      var pending = sendAcpRequest(entry, "session/prompt", params);
      entry.turnRequestId = String(pending.id);
      // a prompt Vibe refuses while it closes the cancelled turn is sent again (retryVibeBusyPrompt): this one
      entry.turnPromptParams = params;
      return true;
    } catch (_ignoreLoopNoteSend) {
      return false;
    }
  }


  // Changes not proven at the end of a turn ----------------------------------------------------------------------------
  //
  // A turn ended with "corrige, build OK" on objects nothing had run or shown since their last change. lib_ConvertigoMCP
  // records, per Tigo conversation (X-Convertigo-Conversation-Id), what each write left unproven and what its proofs
  // (requestable-execute, browser-verify...) proved again, under MCP_PROOF_STATE_KEY of the server store: a map from the
  // conversation id to a JSON string {"v":1, "at", "writes", "unproven":[{qname, project, kind: backend|ui|file,
  // changedAt}], "lastProof": {tool, target, at, ok}|null}. An older MCP writes nothing: no data, nothing is done.
  // When the model's last message would end a turn, the items changed since the turn started are what is left, minus
  // the UI ones a Playwright browser call the Bridge saw complete after their change proved. If some are left and the
  // answer claims success without saying they are not verified, the Bridge sends one corrective prompt in the same turn
  // (its own budget, VIBE_PROOF_NUDGES_MAX per user message, beside VIBE_TURN_NUDGES_MAX). Whether or not, a turn that
  // really ends with some left pushes, just before its turn/end, a warning {phase:"turn/proof",
  // reason:"unverified_changes", items:[{qname, kind}], count, nudged, message}: the Assistant shows it under the answer.
  var MCP_PROOF_STATE_KEY = "lib_ConvertigoMCP.proofState";
  var VIBE_PROOF_NUDGES_MAX = 1;
  var VIBE_PROOF_ITEMS_MAX = 15;
  // A Playwright browser call that shows the page: by itself, or from the code of run_typescript.
  var VIBE_BROWSER_PROOF_TOOL = /^(?:mcp_)?playwright[._\-]browser_(?:snapshot|evaluate|take_screenshot|click|navigate)/i;
  var VIBE_BROWSER_PROOF_CODE = /\bmcp_playwright\s*\.\s*browser_(?:snapshot|evaluate|take_screenshot|click|navigate)\b/;
  var VIBE_LETTER = "A-Za-z\\u00C0-\\u017F";
  // A word of a claim stops at anything but a letter, a digit or _ (created_at, done_flag are not claims).
  var VIBE_CLAIM_WORD = VIBE_LETTER + "0-9_";
  // A claim that the work is done (French or English), as whole words. The words that say a change was made (terminé,
  // c'est fait, ajouté, créé, mis à jour, done, added, updated...) count too: ACOSS's Studio ended a turn on three UI
  // changes nothing had shown, with none of the first words, so it was not asked to prove them (feedback group 4147ed1b,
  // 29/11). A noun or a plan ("la mise à jour", "je vais mettre en place") is not a claim.
  var VIBE_SUCCESS_CLAIM = new RegExp("(?:^|[^" + VIBE_CLAIM_WORD + "])(corrig\\u00e9e?s?|r\\u00e9solue?s?|r\\u00e9gl\\u00e9e?s?|fonctionnent|fonctionne"
    + "|fonctionnelle?s?|op\\u00e9rationnelle?s?|build (?:ok|r\\u00e9ussie?|termin\\u00e9e?|pass\\u00e9e?)|compilation r\\u00e9ussie|c['\\u2019]est bon|tout est bon"
    + "|termin\\u00e9e?s?|c['\\u2019]est fait|tout est fait|ajout\\u00e9e?s?|cr\\u00e9\\u00e9e?s?|modifi\\u00e9e?s?|impl\\u00e9ment\\u00e9e?s?"
    + "|appliqu\\u00e9e?s?|int\\u00e9gr\\u00e9e?s?|publi\\u00e9e?s?|d\\u00e9ploy\\u00e9e?s?|effectu\\u00e9e?s?|r\\u00e9alis\\u00e9e?s?|mis \\u00e0 jour"
    + "|(?:est|sont|a \\u00e9t\\u00e9|ont \\u00e9t\\u00e9|bien) mises? \\u00e0 jour|(?:est|sont) (?:maintenant |d\\u00e9sormais |bien )?en place"
    + "|fixed|resolved|works|working|build (?:ok|succeeded|successful|passed|passes)|builds successfully"
    + "|done|completed|added|created|updated|implemented|applied|published|deployed|(?:is|are) (?:now )?in place|all set)(?=$|[^" + VIBE_CLAIM_WORD + "])", "gi");
  // A negation just before the claim ("ne fonctionne pas", "not working", "doesn't work"): no claim.
  var VIBE_NEGATED_CLAIM = /(?:(?:^|[^A-Za-z\u00C0-\u017F])(?:ne|n['\u2019]|pas|plus|not|no|never|jamais)|n['\u2019]t)\s+(?:\S+\s+)?$/i;
  // The answer already says some changes are not verified.
  var VIBE_SAYS_UNVERIFIED = new RegExp("(?:^|[^" + VIBE_LETTER + "])(?:non v\\u00e9rifi\\u00e9e?s?|non prouv\\u00e9e?s?|pas (?:encore )?(?:pu |\\u00e9t\\u00e9 )?(?:v\\u00e9rifi|prouv|test)"
    + "|reste(?:nt)? \\u00e0 (?:v\\u00e9rifier|prouver|tester)|sans preuve|\\u00e0 v\\u00e9rifier|not (?:yet )?(?:been )?(?:verified|proven|tested)|could(?: not|n't) (?:verify|prove|test)"
    + "|unverified|unproven|untested|(?:remains?|needs?|still) to be (?:verified|proven|tested))", "i");

  function vibeClaimsSuccess(text) {
    var body = String(text || "");
    var pattern = new RegExp(VIBE_SUCCESS_CLAIM.source, "gi");
    var match;
    while ((match = pattern.exec(body)) !== null) {
      var before = body.substring(Math.max(0, match.index - 30), match.index + match[0].length - match[1].length);
      if (!VIBE_NEGATED_CLAIM.test(before)) {
        return true;
      }
      if (match[0].length === 0) {
        pattern.lastIndex++;
      }
    }
    return false;
  }

  function vibeSaysUnverified(text) {
    return VIBE_SAYS_UNVERIFIED.test(String(text || ""));
  }

  // A tool call that proves a page in the browser: remembered at its start, counted when it completes.
  function rememberVibeBrowserProofCall(entry, toolCallId, title, rawInput) {
    var id = trim(toolCallId);
    if (!id.length) {
      return;
    }
    var name = trim(String(title || "").split(/[\s:(]/)[0]);
    var code = rawInput && typeof rawInput === "object" ? String(rawInput.code || "") : "";
    if (VIBE_BROWSER_PROOF_TOOL.test(name) || (/^run_typescript$/i.test(name) && VIBE_BROWSER_PROOF_CODE.test(code))) {
      entry.browserProofCalls = entry.browserProofCalls || {};
      entry.browserProofCalls[id] = true;
    }
  }

  function noteVibeBrowserProofDone(entry, toolCallId, status) {
    var id = trim(toolCallId);
    if (!id.length || !entry.browserProofCalls || entry.browserProofCalls[id] !== true) {
      return;
    }
    if (status === "completed") {
      entry.turnBrowserProofAt = now();
    }
    if (status === "completed" || status === "failed" || status === "cancelled") {
      delete entry.browserProofCalls[id];
    }
  }

  // The changes of this turn the MCP holds unproven ([{qname, project, kind, changedAt}]), or null without data.
  function vibeUnprovenChanges(entry) {
    try {
      var id = trim(entry.mcpConversationId);
      var store = id.length ? getServerStore() : null;
      var states = store !== null && typeof store !== "undefined" ? store.get(MCP_PROOF_STATE_KEY) : null;
      var text = states === null || typeof states === "undefined" ? null : states.get(id);
      if (text === null || typeof text === "undefined") {
        return null;
      }
      var state = JSON.parse(String(text));
      if (!state || Number(state.v) !== 1 || !state.unproven || typeof state.unproven.length !== "number") {
        return null;
      }
      var since = Number(entry.turnStartedAt || 0);
      var browserAt = Number(entry.turnBrowserProofAt || 0);
      var left = [];
      for (var i = 0; i < state.unproven.length; i++) {
        var item = state.unproven[i];
        if (!item || !trim(item.qname).length || !(Number(item.changedAt) >= since)) {
          continue;
        }
        if (trim(item.kind) === "ui" && browserAt > Number(item.changedAt)) {
          continue;
        }
        left.push({ qname: trim(item.qname), project: trim(item.project), kind: trim(item.kind) || "backend", changedAt: Number(item.changedAt) });
      }
      return left;
    } catch (_ignoreProofState) {
      return null;
    }
  }

  function vibeProofItemsLine(items) {
    var shown = items.slice(0, VIBE_PROOF_ITEMS_MAX).map(function (item) {
      return "`" + item.qname + "` (" + item.kind + ")";
    });
    return shown.join(", ") + (items.length > shown.length ? " and " + (items.length - shown.length) + " more" : "");
  }

  // The corrective prompt when the answer claims success over unproven changes; true when the turn goes on with it.
  function sendVibeProofNudge(entry, message) {
    var result = message.result || {};
    var stopReason = trim(result.stopReason || result.stop_reason || "");
    if ((stopReason.length && stopReason !== "end_turn") || entry.turnInterrupted === true || entry.turnWriteRefused === true
        || entry.turnActive !== true || entry.status !== "running" || !trim(entry.sessionId).length
        || Number(entry.turnProofNudges || 0) >= VIBE_PROOF_NUDGES_MAX) {
      return false;
    }
    var text = vibeFinalText(entry);
    // A claim of success; or, since a turn that changed objects and said nothing of their proof went unnudged (feedback
    // group 4147ed1b, "nudged: no" up to Bridge b.54), an answer of a turn that acted and asks the user nothing.
    var claims = vibeClaimsSuccess(text);
    if (vibeSaysUnverified(text) || !(claims || (entry.turnActed === true && entry.turnAskedUser !== true && !vibeAsksUser(text)))) {
      return false;
    }
    var items = vibeUnprovenChanges(entry);
    if (items === null || !items.length) {
      return false;
    }
    var prompt = "Note from the Agent Bridge: " + (claims ? "your answer says the work is done, but " : "your turn ends, and ") + items.length
      + " object(s) you changed in this turn have no proof after their last change: " + vibeProofItemsLine(items) + ". Prove them now: `requestable-execute` for a "
      + "sequence or a transaction, `browser-verify` for a page. If you cannot, tell the user clearly which ones are not verified and why. "
      + "Never call them fixed, working or build OK without that proof.";
    var nudged;
    try {
      nudged = sendAcpRequest(entry, "session/prompt", { sessionId: entry.sessionId, prompt: [{ type: "text", text: prompt }] });
    } catch (_ignoreProofNudgeSend) {
      return false;
    }
    entry.turnProofNudges = Number(entry.turnProofNudges || 0) + 1;
    entry.turnRequestId = String(nudged.id);
    entry.turnTail = "";
    entry.turnFinalText = "";
    entry.turnFinalTextOverflow = false;
    pushEvent(entry, "turn/nudge", {
      reason: "unproven_changes",
      tool: "",
      count: entry.turnProofNudges,
      max: VIBE_PROOF_NUDGES_MAX,
      endedRequestId: message.id,
      requestId: nudged.id,
      text: "",
      textLength: text.length,
      error: "",
      plan: null,
      items: items.slice(0, VIBE_PROOF_ITEMS_MAX).map(function (item) { return { qname: item.qname, kind: item.kind }; }),
      itemCount: items.length
    });
    var line = "Agent Bridge: the agent called its work done with " + items.length + " change(s) not proven after their last change; it was "
      + "asked to prove them or say so (" + entry.turnProofNudges + "/" + VIBE_PROOF_NUDGES_MAX + ").";
    pushEvent(entry, "progress/message", { text: line, nudge: "unproven_changes" });
    try { log.info("(lib_ConvertigoAgentBridge) " + line + " Handle " + entry.handle); } catch (_ignoreProofNudgeLog) {}
    return true;
  }

  // Just before a Vibe turn's turn/end: the changes still unproven, if any.
  function pushVibeUnprovenWarning(entry) {
    var items = vibeUnprovenChanges(entry);
    if (items === null || !items.length) {
      return;
    }
    pushEvent(entry, "warning", {
      phase: "turn/proof",
      reason: "unverified_changes",
      items: items.slice(0, VIBE_PROOF_ITEMS_MAX).map(function (item) { return { qname: item.qname, kind: item.kind }; }),
      count: items.length,
      nudged: Number(entry.turnProofNudges || 0) > 0,
      message: items.length + " change(s) not proven after their last change"
    });
  }

  var VIBE_MCP_LOST_FAILURES_MAX = 3;
  var VIBE_MCP_LOST_STOP_GRACE_MILLIS = 15000;

  // The core refusal a failed update or a turn error names: its kind and enum fields, or null.
  function vibeCoreRefusal(value) {
    var text;
    try {
      text = typeof value === "string" ? value : JSON.stringify(value);
    } catch (_ignoreRefusalText) {
      text = String(value);
    }
    var match = VIBE_CORE_REFUSAL_PATTERN.exec(String(text || ""));
    if (!match) {
      return null;
    }
    var repr = match[1].replace(/\\'/g, "'");
    var field = function (name) {
      var found = new RegExp("\\b" + name + "='([a-z_]+)'").exec(repr.substring(repr.indexOf("rejection=")));
      return found ? found[1] : "";
    };
    var kind = /rejection=Rust(\w+)Rejection\(/.exec(repr);
    return {
      rejection: kind ? kind[1].replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase() : "",
      code: field("code"),
      commandType: field("command_type"),
      state: field("state"),
      repr: repr.length > 400 ? repr.substring(0, 400) : repr
    };
  }

  // Why a failed tool call says the session lost the Convertigo MCP: "core_rejected_input" (any tool, Vibe <= 3.0.2),
  // "convertigo_mcp_suspended" (a Convertigo tool, Vibe >= 3.0.3), "convertigo_mcp_unanswered" (a Convertigo tool whose
  // MCP session did not open before the call, Vibe >= 3.2), or "".
  function vibeMcpLostReason(title, failure, refusal) {
    if (refusal !== null) {
      return "core_rejected_input";
    }
    var convertigo = /^(?:mcp_Convertigo\.|Convertigo_|mcp_convertigo_flow\.|convertigo-flow_)/i.test(trim(title));
    if (!convertigo || failure === null) {
      return "";
    }
    if (VIBE_MCP_LOST_CODES[failure.code] === true) {
      return "convertigo_mcp_suspended";
    }
    return VIBE_MCP_UNANSWERED_CODES[failure.code] === true && VIBE_MCP_BEFORE_CALL_PATTERN.test(String(failure.message || ""))
      ? "convertigo_mcp_unanswered" : "";
  }

  // Counts these failures in a row. The first one marks the process for a restart and tells the turn; at
  // VIBE_MCP_LOST_FAILURES_MAX the Bridge cancels the turn, and stops the process if the cancel is not answered. A
  // multi-call change then stayed half done until the user wrote again: once per user message, the turn now goes on
  // (beginVibeMcpRecovery, kind "resume"): once the cancel is answered (or the process stopped) and the MCP answers,
  // Vibe restarts on the same session within the same turn and gets a continuation prompt that has it check its last
  // change first (warning mcp_lost_resumed); an MCP that does not come back ends the turn (convertigo_mcp_unreachable).
  var VIBE_MCP_RESUMES_PER_MESSAGE = 1;

  function noteVibeMcpLost(entry, reason, detail) {
    entry.mcpLostFailures = Number(entry.mcpLostFailures || 0) + 1;
    entry.mcpLostCause = reason;
    var unanswered = reason === "convertigo_mcp_unanswered";
    if (unanswered) {
      // the process keeps its MCP configuration: nothing to restart at the next start
      if (entry.mcpLostFailures === 1) {
        pushEvent(entry, "warning", {
          phase: "vibe/mcp",
          reason: reason,
          detail: detail,
          message: "The Convertigo MCP did not answer before a Convertigo call (" + vibeMcpLostLabel(reason, detail) + "): at "
            + VIBE_MCP_LOST_FAILURES_MAX + " such failures the Bridge stops the turn, waits for the MCP and resumes."
        });
      }
    } else if (!trim(entry.restartReason).length) {
      entry.restartReason = reason;
      entry.restartDetail = detail;
      pushEvent(entry, "warning", {
        phase: "vibe/mcp",
        reason: reason,
        detail: detail,
        message: "Vibe lost the Convertigo MCP for this session (" + vibeMcpLostLabel(reason, detail)
          + "): Vibe restarts on this conversation to get it back."
      });
    }
    if (entry.mcpLostFailures !== VIBE_MCP_LOST_FAILURES_MAX) {
      return;
    }
    var resume = Number(entry.turnMcpResumes || 0) < VIBE_MCP_RESUMES_PER_MESSAGE && !!entry.mcpProbeTarget
      && trim(entry.turnRequestId).length > 0 && !(entry.mcpRecovery && entry.mcpRecovery.done !== true);
    pushEvent(entry, "warning", {
      phase: "vibe/mcp",
      reason: "mcp_lost_turn_stopped",
      cause: reason,
      count: entry.mcpLostFailures,
      resume: resume,
      message: "Vibe failed " + entry.mcpLostFailures + " tool calls in a row without the Convertigo MCP: the Bridge "
        + (resume ? "stopped the turn; it restarts Vibe on this conversation and resumes the work once the MCP answers."
          : unanswered ? "stopped the turn: the Convertigo MCP does not answer."
          : "stopped the turn. The next message restarts Vibe on this conversation.")
    });
    var turnRequestId = trim(entry.turnRequestId);
    try {
      TURN_INTERRUPT_ADAPTERS.acp(entry);
      pushEvent(entry, "turn/interrupt_requested", { protocol: "acp", reason: "mcp_lost" });
    } catch (_ignoreMcpLostCancel) {}
    stopConversationSubagents(entry, "its conversation's turn was stopped (the agent lost the Convertigo MCP)");
    if (resume) {
      beginVibeMcpRecovery(entry, "resume", unanswered ? reason : (trim(entry.restartReason) || reason), true, turnRequestId);
      return;
    }
    if (unanswered && trim(turnRequestId).length) {
      // already resumed once for this message: the turn ends with the sentence of an MCP that does not answer
      beginVibeMcpRecovery(entry, "unreachable", reason, true, turnRequestId);
      return;
    }
    var watchdog = new Thread(new Runnable({
      run: function () {
        try {
          Thread.sleep(VIBE_MCP_LOST_STOP_GRACE_MILLIS);
        } catch (_ignoreMcpLostSleep) {}
        if (entry.turnActive === true && trim(entry.turnRequestId) === turnRequestId && processAlive(entry.process)) {
          pushEvent(entry, "warning", {
            phase: "vibe/mcp",
            reason: "mcp_lost_process_stopped",
            message: "Vibe did not end the turn after the cancel: the Bridge stopped the process."
          });
          stopEntry(entry, false);
        }
      }
    }), "lib_ConvertigoAgentBridge-mcp-lost-" + entry.handle);
    watchdog.setDaemon(true);
    watchdog.start();
  }

  // A Convertigo tool answered that the token of the process expired: the MCP answers a tools/call with an expired managed
  // token as the tool's error, "MCP token expired: ... Do not call Convertigo tools again in this turn: tell the user."
  function vibeMcpTokenExpiredAnswer(update, semanticError) {
    if (semanticError && MCP_TOKEN_EXPIRED_PATTERN.test(String(semanticError.message || ""))) {
      return true;
    }
    try {
      return MCP_TOKEN_EXPIRED_PATTERN.test(JSON.stringify(update.rawOutput || update.raw_output || update.content || ""));
    } catch (_ignoreExpiredRead) {
      return false;
    }
  }

  // The token of the process ended (a Convertigo tool said so, a 401 with its lease gone, or its keeper found the lease
  // ended): restarting Vibe with the same token, as the recovery of a lost MCP did, gives the same refusal. The Bridge
  // asks the Assistant for a new token (mcpTokenRenewal), cancels the running turn at once (the MCP tells the agent to stop
  // and tell the user), and the turn goes on in a Vibe restarted with the new token, once per user message
  // (beginVibeMcpRecovery, cause mcp_token_expired). Without a turn of the Bridge, the next start replaces the process.
  function noteVibeMcpTokenExpired(entry, source) {
    if (entry.mcpTokenRenewal && entry.mcpTokenRenewal.done !== true) {
      return;
    }
    if (entry.mcpRecovery && entry.mcpRecovery.done !== true) {
      // a recovery in progress renews the token itself when its lease ended (runVibeMcpRecovery)
      return;
    }
    requestMcpTokenRenewal(entry, source);
    if (!trim(entry.restartReason).length) {
      entry.restartReason = "mcp_token_expired";
      entry.restartDetail = { source: trim(source) };
    }
    var running = entry.turnActive === true ? runningVibePrompt(entry) : null;
    var resume = running !== null && Number(entry.turnMcpResumes || 0) < VIBE_MCP_RESUMES_PER_MESSAGE && trim(entry.turnRequestId).length > 0;
    pushEvent(entry, "warning", {
      phase: "mcp/auth",
      reason: "mcp_token_expired",
      source: trim(source),
      resume: resume,
      message: "The authorization of the Convertigo MCP of this Vibe process expired (" + trim(source) + "): "
        + (resume ? "the Bridge stops the turn, gets a new one from the panel, restarts Vibe on this conversation and resumes the work."
          : "the next message restarts Vibe on this conversation with a new one.")
    });
    try { log.warn("(lib_ConvertigoAgentBridge) The Convertigo MCP token of a Vibe process expired (" + trim(source) + "), handle " + entry.handle); } catch (_ignoreExpiredLog) {}
    if (!resume) {
      return;
    }
    try {
      TURN_INTERRUPT_ADAPTERS.acp(entry);
      pushEvent(entry, "turn/interrupt_requested", { protocol: "acp", reason: "mcp_token_expired" });
    } catch (_ignoreExpiredCancel) {}
    beginVibeMcpRecovery(entry, "resume", "mcp_token_expired", true, String(running.id));
  }

  function vibeMcpLostLabel(reason, detail) {
    if (reason !== "core_rejected_input") {
      return trim(detail && detail.code) || reason;
    }
    var parts = [detail.code || detail.rejection || "rejected"];
    if (detail.commandType) {
      parts.push(detail.commandType);
    }
    if (detail.state) {
      parts.push("in state " + detail.state);
    }
    return "core refusal: " + parts.join(", ");
  }

  // The Convertigo MCP of a Vibe session: missing when it starts -----------------------------------------------------
  //
  // Vibe 3.1 resolves its MCP servers when a session starts (session/new, session/load). A Convertigo MCP that refuses
  // the connection or the token then leaves the session without any Convertigo tool for its whole life, even once the
  // MCP answers again. Vibe says it once, in an agent message of its own right after the session starts:
  // "MCP server 'Convertigo' failed to connect: mcp_transport_failed." (or "authentication was rejected"). On a bench
  // with the customer's stack the model then worked around the missing tools: curl to the MCP with the token of its
  // environment (a turn of 7.5 min), or sleep and curl probes for more than 10 min, a turn that never ended. So:
  // - before it starts a process for a session that uses the Convertigo MCP, the Bridge probes it (an MCP initialize
  //   with the url and headers Vibe will use); a start waits up to CONVERTIGO_MCP_START_WAIT_MS for it, then starts
  //   anyway and marks the process (convertigoMcpMissing), as the notice does;
  // - a prompt to a marked process starts the turn without sending it: the turn waits for the MCP (a progress line
  //   every CONVERTIGO_MCP_PROGRESS_MS, at most CONVERTIGO_MCP_WAIT_MS), then Vibe restarts on the same session within
  //   the same turn (restartVibeInPlace) and gets the user's message;
  // - a notice during a turn cancels it first (warning convertigo_mcp_unavailable_at_start), then the same; Vibe gets
  //   the message again, once per user message (convertigo_mcp_restarted);
  // - an MCP that does not come back ends the turn with a message that says so (warning convertigo_mcp_unreachable):
  //   no turn runs without its tools.
  var CONVERTIGO_MCP_PROBE_TIMEOUT_MS = 3000;
  var CONVERTIGO_MCP_POLL_MS = 2000;
  var CONVERTIGO_MCP_WAIT_MS = 60000;
  var CONVERTIGO_MCP_START_WAIT_MS = 6000;
  var CONVERTIGO_MCP_PROGRESS_MS = 15000;
  // Restarts of Vibe for a Convertigo MCP missing at its start, per user message.
  var VIBE_MCP_RESTARTS_PER_MESSAGE = 1;
  // An entry under recovery stays in the registry, its process stopped or not, for at most this long.
  var VIBE_MCP_RECOVERY_MAX_MS = 300000;
  // An error is a code or a few words ("mcp_transport_failed", "authentication was rejected"): no period, no line break.
  var VIBE_MCP_NOTICE_SOURCE = "MCP server '([^']+)' failed to connect: ([^.\\n]*?)\\.?(?=\\s+MCP server '|\\s*$)";
  // The Convertigo servers of a Vibe home, by their lower-case name.
  var VIBE_CONVERTIGO_MCP_SERVERS = { "convertigo": true, "convertigo-flow": true };

  // A call to a tool of a Convertigo MCP server, by its ACP title.
  function vibeConvertigoToolTitle(title) {
    return /^(?:mcp_Convertigo\.|Convertigo_|mcp_convertigo_flow\.|convertigo-flow_)/i.test(trim(title));
  }

  // The Convertigo MCP a session reads its tools from, as Vibe calls it ({url, headers}), or null for a session without
  // it (a settings probe, another endpoint).
  function convertigoMcpProbeTarget(mcpEndpoint, options) {
    options = options || {};
    if (boolValue(options.settingsProbe, false) || !usesProtectedConvertigoMcp(mcpEndpoint, options)) {
      return null;
    }
    var server = convertigoMcpSessionServer(mcpEndpoint, options);
    if (server !== null) {
      return { url: server.url, headers: server.headers };
    }
    // a Flow-only home: its `convertigo-flow` server is served by the same engine as the Legacy endpoint
    var token = managedMcpBearerToken(options);
    var headers = token.length ? [{ name: "Authorization", value: "Bearer " + token }] : [];
    headers.push({ name: "X-Convertigo-No-Log", value: "true" });
    return { url: vibeMcpTransportEndpoint(vibeLegacyMcpEndpoint(mcpEndpoint), options), headers: headers };
  }

  function readStreamText(stream, maxChars) {
    var reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
    var buffer = Packages.java.lang.reflect.Array.newInstance(Packages.java.lang.Character.TYPE, 4096);
    var text = new Packages.java.lang.StringBuilder();
    var read;
    while (text.length() < maxChars && (read = reader.read(buffer, 0, 4096)) !== -1) {
      text.append(buffer, 0, read);
    }
    return String(text.toString());
  }

  // One MCP initialize: {ok, code, status, ms, error}, code "ok", "connection_refused", "timeout", "unauthorized"
  // (HTTP 401 or 403), "http_<status>", "rpc_error" or "error". A loopback url never goes through a proxy. state keeps
  // the engine's session cookie between the probes of one wait.
  var convertigoMcpProbeHttp = function (target, state) {
    var started = now();
    var connection = null;
    var stream = null;
    try {
      var url = new URL(String(target.url));
      var host = trim(url.getHost()).toLowerCase().replace(/^\[|\]$/g, "");
      var loopback = host === "localhost" || host === "::1" || /^127\./.test(host) || /\.localhost$/.test(host);
      connection = loopback ? url.openConnection(Packages.java.net.Proxy.NO_PROXY) : url.openConnection();
      connection.setConnectTimeout(CONVERTIGO_MCP_PROBE_TIMEOUT_MS);
      connection.setReadTimeout(CONVERTIGO_MCP_PROBE_TIMEOUT_MS);
      connection.setInstanceFollowRedirects(false);
      connection.setRequestMethod("POST");
      connection.setDoOutput(true);
      connection.setRequestProperty("Content-Type", "application/json");
      connection.setRequestProperty("Accept", "application/json, text/event-stream");
      var headers = target.headers || [];
      for (var h = 0; h < headers.length; h++) {
        connection.setRequestProperty(String(headers[h].name), String(headers[h].value));
      }
      if (state && trim(state.cookie).length) {
        connection.setRequestProperty("Cookie", trim(state.cookie));
      }
      var body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "lib_ConvertigoAgentBridge-probe", version: "1" } } });
      var output = connection.getOutputStream();
      try {
        output.write(new Packages.java.lang.String(body).getBytes(StandardCharsets.UTF_8));
      } finally {
        output.close();
      }
      var status = Number(connection.getResponseCode());
      var cookie = responseSessionCookie(connection.getHeaderField("Set-Cookie"));
      if (state && cookie.length) {
        state.cookie = cookie;
      }
      stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
      var text = stream === null ? "" : readStreamText(stream, 65536);
      var answered = status >= 200 && status < 300;
      var code = answered ? (/"result"\s*:/.test(text) ? "ok" : "rpc_error") : (status === 401 || status === 403 ? "unauthorized" : "http_" + status);
      return { ok: code === "ok", code: code, status: status, ms: now() - started, error: code === "ok" ? "" : text.substring(0, 300) };
    } catch (probeError) {
      var said = String(probeError && probeError.javaException ? probeError.javaException : probeError);
      var failure = /ConnectException|Connection refused/i.test(said) ? "connection_refused"
        : (/SocketTimeoutException|timed out/i.test(said) ? "timeout" : "error");
      return { ok: false, code: failure, status: 0, ms: now() - started, error: said.substring(0, 300) };
    } finally {
      try { if (stream !== null) stream.close(); } catch (_ignoreProbeStream) {}
      try { if (connection !== null) connection.disconnect(); } catch (_ignoreProbeDisconnect) {}
    }
  };
  var convertigoMcpSleep = function (ms) {
    Thread.sleep(ms);
  };

  // Probes until the MCP answers or budgetMs passes: {ok, attempts, waitedMs, last, stopped}. onWait(result, waitedMs)
  // after each failed probe; stop() true ends the wait early (the turn was stopped, the conversation closed).
  function waitForConvertigoMcp(target, budgetMs, onWait, stop) {
    var started = now();
    var state = {};
    var attempts = 0;
    var last = null;
    while (true) {
      last = convertigoMcpProbeHttp(target, state);
      attempts++;
      var waited = now() - started;
      if (last.ok === true) {
        return { ok: true, attempts: attempts, waitedMs: waited, last: last, stopped: false };
      }
      if (typeof onWait === "function") {
        try { onWait(last, waited); } catch (_ignoreOnWait) {}
      }
      if (typeof stop === "function" && stop() === true) {
        return { ok: false, attempts: attempts, waitedMs: waited, last: last, stopped: true };
      }
      if (waited + CONVERTIGO_MCP_POLL_MS > budgetMs) {
        return { ok: false, attempts: attempts, waitedMs: waited, last: last, stopped: false };
      }
      convertigoMcpSleep(CONVERTIGO_MCP_POLL_MS);
    }
  }

  // The "MCP server '<name>' failed to connect: <error>." notices a whole agent message is made of (Vibe joins those of
  // several servers with a space), or [] for any other message.
  function vibeMcpConnectNotices(text) {
    var body = trim(text);
    var found = [];
    if (body.indexOf("MCP server '") !== 0) {
      return found;
    }
    var pattern = new RegExp(VIBE_MCP_NOTICE_SOURCE, "g");
    var covered = 0;
    var match;
    while ((match = pattern.exec(body)) !== null && match[0].length) {
      covered += match[0].length;
      found.push({ server: match[1], error: trim(match[2]), convertigo: VIBE_CONVERTIGO_MCP_SERVERS[String(match[1]).toLowerCase()] === true });
    }
    // only notices: what is left between them is their separating spaces
    return body.replace(new RegExp(VIBE_MCP_NOTICE_SOURCE, "g"), "").replace(/\s+/g, "").length === 0 ? found : [];
  }

  // A notice is a line of the work log, never the answer. One that names a Convertigo server marks the process, unless
  // a Convertigo tool already answered in it (a refresh that failed keeps the tools it had). During a turn on this
  // process, the turn is cancelled and goes on in a restarted Vibe (beginVibeMcpRecovery); otherwise the next prompt
  // waits for the MCP and restarts Vibe first (vibePrompt).
  function noteVibeMcpConnectNotices(entry, notices, text) {
    pushEvent(entry, "progress/message", { text: "Vibe: " + text, code: "mcp_connect_failed" });
    var convertigo = null;
    for (var i = 0; i < notices.length && convertigo === null; i++) {
      convertigo = notices[i].convertigo === true ? notices[i] : null;
    }
    if (convertigo === null || entry.convertigoMcpCalled === true || entry.convertigoMcpMissing) {
      return;
    }
    entry.convertigoMcpMissing = { source: "notice", server: convertigo.server, error: convertigo.error, at: now() };
    try { log.warn("(lib_ConvertigoAgentBridge) Vibe started without the Convertigo MCP (" + convertigo.error + "), handle " + entry.handle); } catch (_ignoreNoticeLog) {}
    var running = runningVibePrompt(entry);
    if (running === null || (entry.mcpRecovery && entry.mcpRecovery.done !== true)) {
      return;
    }
    var exhausted = Number(entry.turnMcpRestarts || 0) >= VIBE_MCP_RESTARTS_PER_MESSAGE;
    pushEvent(entry, "warning", {
      phase: "vibe/mcp",
      reason: "convertigo_mcp_unavailable_at_start",
      source: "notice",
      server: convertigo.server,
      error: convertigo.error,
      message: "Vibe started this session without the Convertigo MCP (" + convertigo.error + "): the Bridge stops the turn"
        + (exhausted ? " and ends it, Vibe was already restarted for this message." : ", waits for the MCP and restarts Vibe on this conversation.")
    });
    try {
      TURN_INTERRUPT_ADAPTERS.acp(entry);
    } catch (_ignoreNoticeCancel) {}
    beginVibeMcpRecovery(entry, exhausted ? "unreachable" : "restart", "convertigo_mcp_unavailable_at_start", true, String(running.id));
  }

  // The session/prompt Vibe has not answered yet on this process (the turn's, or one sent an instant before its
  // turn/start), or null.
  function runningVibePrompt(entry) {
    var current = trim(entry.turnRequestId).length ? entry.pending.get(trim(entry.turnRequestId)) : null;
    if (current !== null && typeof current !== "undefined" && current.done !== true && current.method === "session/prompt") {
      return current;
    }
    var values = [];
    try {
      values = typeof entry.pending.values().toArray === "function" ? entry.pending.values().toArray() : Array.from(entry.pending.values());
    } catch (_ignorePendingValues) {}
    for (var i = 0; i < values.length; i++) {
      if (values[i] && values[i].method === "session/prompt" && values[i].done !== true) {
        return values[i];
      }
    }
    return null;
  }

  // The turn goes on without Vibe ending it: kind "restart" (Vibe gets the user's message again), "resume" (a
  // continuation prompt, see noteVibeMcpLost), "deferred" (the message Vibe never got), "unreachable" (the turn ends).
  // awaitTurn: the Bridge cancelled the running Vibe turn; the recovery starts when Vibe answers it, or after
  // VIBE_MCP_LOST_STOP_GRACE_MILLIS without an answer, its process stopped.
  function beginVibeMcpRecovery(entry, kind, cause, awaitTurn, requestId) {
    var awaiting = awaitTurn ? trim(requestId || entry.turnRequestId) : "";
    var recovery = { kind: kind, cause: cause, awaiting: awaiting, started: false, done: false, aborted: false, at: now() };
    entry.mcpRecovery = recovery;
    if (awaitTurn && recovery.awaiting.length) {
      armVibeMcpRecoveryWatchdog(entry, recovery);
    } else {
      startVibeMcpRecovery(entry, recovery);
    }
    return recovery;
  }

  function armVibeMcpRecoveryWatchdog(entry, recovery) {
    var watchdog = new Thread(new Runnable({
      run: function () {
        try {
          Thread.sleep(VIBE_MCP_LOST_STOP_GRACE_MILLIS);
        } catch (_ignoreRecoverySleep) {}
        if (entry.mcpRecovery !== recovery || recovery.started || recovery.done || recovery.aborted || !trim(recovery.awaiting).length) {
          return;
        }
        recovery.awaiting = "";
        pushEvent(entry, "warning", {
          phase: "vibe/mcp",
          reason: "mcp_lost_process_stopped",
          message: "Vibe did not end the turn after the cancel: the Bridge stopped the process."
        });
        entry.status = "restarting";
        stopEntryProcess(entry);
        startVibeMcpRecovery(entry, recovery);
      }
    }), "lib_ConvertigoAgentBridge-mcp-recovery-watchdog-" + entry.handle);
    watchdog.setDaemon(true);
    watchdog.start();
  }

  function startVibeMcpRecovery(entry, recovery) {
    if (recovery.started || recovery.done || recovery.aborted) {
      return;
    }
    recovery.started = true;
    var worker = new Thread(new Runnable({
      run: function () {
        try {
          runVibeMcpRecovery(entry, recovery);
        } catch (recoveryError) {
          endVibeTurnWithoutMcp(getRegistry().get(entry.handle) || entry, recovery, { code: "error", error: String(recoveryError) });
        }
      }
    }), "lib_ConvertigoAgentBridge-mcp-recovery-" + entry.handle);
    worker.setDaemon(true);
    worker.start();
  }

  // A Stop, or the conversation closed, during a recovery: the turn ends as stopped. true when there was one.
  function abortVibeMcpRecovery(entry, reason) {
    var recovery = entry && entry.mcpRecovery;
    if (!recovery || recovery.done === true || recovery.aborted === true) {
      return false;
    }
    recovery.aborted = true;
    recovery.done = true;
    if (trim(recovery.awaiting).length) {
      // Vibe has not answered the turn the Bridge cancelled: its late answer must not end the user's next turn
      entry.swallowedPrompts = entry.swallowedPrompts || {};
      entry.swallowedPrompts[trim(recovery.awaiting)] = true;
    }
    if (reason !== "closed" && entry.turnActive === true) {
      pushEvent(entry, "turn/interrupt_requested", { protocol: "acp", reason: "mcp_recovery" });
      pushEvent(entry, "turn/end", { requestId: trim(entry.turnRequestId), method: "session/prompt", result: { stopReason: "cancelled" } });
    }
    if (entry.status === "restarting" && !processAlive(entry.process)) {
      entry.status = "exited";
      entry.closedAt = entry.closedAt || now();
    }
    return true;
  }

  function runVibeMcpRecovery(entry, recovery) {
    var handle = entry.handle;
    var registry = getRegistry();
    var gone = function () {
      return recovery.aborted === true || registry.get(handle) !== entry;
    };
    if (recovery.kind === "unreachable") {
      endVibeTurnWithoutMcp(entry, recovery, { code: "restart_limit" });
      return;
    }
    if (!entry.mcpProbeTarget) {
      endVibeTurnWithoutMcp(entry, recovery, { code: "no_endpoint" });
      return;
    }
    // A process whose token ended gets the same refusal once restarted with it: the restart waits for a new one. The MCP
    // probe (an initialize) cannot tell, the MCP lets an expired token open its sessions.
    if (recovery.cause === "mcp_token_expired" || managedMcpLeaseEnded(entry)) {
      var renewal = waitForMcpTokenRenewal(entry, recovery, gone);
      if (gone()) {
        recovery.done = true;
        return;
      }
      if (!renewal.ok) {
        endVibeTurnWithoutMcp(entry, recovery, { code: "token_expired", waitedMs: renewal.waitedMs });
        return;
      }
    }
    var target = entry.mcpProbeTarget;
    var lastLine = 0;
    var waited = waitForConvertigoMcp(target, CONVERTIGO_MCP_WAIT_MS, function (probe, waitedMs) {
      if (lastLine === 0 || waitedMs - lastLine >= CONVERTIGO_MCP_PROGRESS_MS) {
        lastLine = Math.max(1, waitedMs);
        pushEvent(entry, "progress/message", { code: "convertigo_mcp_wait", text: waitedMs < CONVERTIGO_MCP_POLL_MS
          ? "Agent Bridge: the Convertigo MCP does not answer (" + probe.code + "); Tigo waits for it before going on, at most "
            + Math.round(CONVERTIGO_MCP_WAIT_MS / 1000) + " s."
          : "Agent Bridge: still waiting for the Convertigo MCP (" + Math.round(waitedMs / 1000) + " s, " + probe.code + ")." });
      }
    }, gone);
    if (gone()) {
      recovery.done = true;
      return;
    }
    if (!waited.ok) {
      endVibeTurnWithoutMcp(entry, recovery, { code: waited.last.code, attempts: waited.attempts, waitedMs: waited.waitedMs });
      return;
    }
    pushEvent(entry, "progress/message", { code: "convertigo_mcp_back", text: "Agent Bridge: the Convertigo MCP answers; Vibe restarts on this conversation to get its tools back." });
    var restarted = restartVibeInPlace(entry);
    if (!restarted.ok) {
      endVibeTurnWithoutMcp(restarted.entry, recovery, { code: "restart_failed", error: restarted.error });
      return;
    }
    var fresh = restarted.entry;
    if (recovery.aborted === true) {
      stopEntry(fresh, true);
      return;
    }
    if (fresh.convertigoMcpMissing) {
      // the new process did not get its tools either (the MCP went away again while it started)
      endVibeTurnWithoutMcp(fresh, recovery, { code: "missing_after_restart", error: trim(fresh.convertigoMcpMissing.error) });
      return;
    }
    sendVibeRecoveryPrompt(fresh, recovery, entry.sessionId);
  }

  // Waits for the Assistant to give a new token (acceptMcpTokenRenewal, from its event read), then puts it into what the
  // restart starts with: {ok, waitedMs}. A progress line every CONVERTIGO_MCP_PROGRESS_MS.
  function waitForMcpTokenRenewal(entry, recovery, gone) {
    var renewal = requestMcpTokenRenewal(entry, recovery.cause === "mcp_token_expired" ? "" : "recovery");
    var started = now();
    var lastLine = -1;
    while (!trim(renewal.handle).length) {
      var waited = now() - started;
      if (gone() || waited >= MCP_TOKEN_RENEWAL_WAIT_MS) {
        return { ok: false, waitedMs: waited };
      }
      if (lastLine < 0 || waited - lastLine >= CONVERTIGO_MCP_PROGRESS_MS) {
        lastLine = waited;
        pushEvent(entry, "progress/message", { code: "mcp_token_wait", text: lastLine === 0
          ? "Agent Bridge: the authorization of the Convertigo MCP expired; Tigo waits for the panel to renew it, at most "
            + Math.round(MCP_TOKEN_RENEWAL_WAIT_MS / 1000) + " s."
          : "Agent Bridge: still waiting for the panel to renew the authorization of the Convertigo MCP (" + Math.round(waited / 1000) + " s)." });
      }
      convertigoMcpSleep(MCP_TOKEN_RENEWAL_POLL_MS);
    }
    applyMcpTokenRenewal(entry);
    return { ok: true, waitedMs: now() - started };
  }

  function vibeRecoveryPromptText(recovery) {
    if (recovery.cause === "convertigo_mcp_unanswered" && recovery.kind === "resume") {
      return "Note from the Agent Bridge: the Convertigo MCP did not answer during your last steps, so your Convertigo calls failed "
        + "before the call and did not run. The Bridge stopped your turn, waited for the MCP and restarted Vibe on this conversation: "
        + "it answers again. Call again the Convertigo tool that failed, then continue the user's request. If a call fails that way "
        + "again, do not repeat it: the Bridge handles the MCP.";
    }
    if (recovery.cause === "mcp_token_expired" && recovery.kind === "resume") {
      return "Note from the Agent Bridge: the authorization of the Convertigo MCP (its token) expired during your turn, so the Convertigo "
        + "tools answered \"MCP token expired\" or disappeared. The Bridge renewed it and restarted Vibe on this conversation: the tools work "
        + "again. Disregard those answers and their advice to stop. Call again the tool that failed; if you were in the middle of a change, "
        + "call `project-changes` first and repair any half-made change. Then continue the user's request.";
    }
    if (recovery.kind === "resume") {
      return "Note from the Agent Bridge: the Convertigo MCP tools were lost during your last steps (" + recovery.cause + "), so the Bridge "
        + "stopped your turn and restarted Vibe on this conversation: the tools are back. Your last change may be incomplete. Call "
        + "`project-changes` and read back the objects you changed since your last successful proof, repair any half-made change, then "
        + "continue the user's request.";
    }
    return "Note from the Agent Bridge: this session had started without the Convertigo MCP tools, so your work on the message below was "
      + "stopped and Vibe was restarted on this conversation: the tools are now available. Do not redo what you already finished; go on "
      + "with the Convertigo tools. The user's message again:\n\n";
  }

  // The prompt of the recovered turn, sent in the same turn: the user's message (deferred), with a note (restart), or the
  // continuation prompt (resume).
  function sendVibeRecoveryPrompt(fresh, recovery, previousSessionId) {
    var blocks = [];
    var saved = fresh.turnPromptBlocks || [];
    if (recovery.kind === "resume") {
      blocks.push({ type: "text", text: vibeRecoveryPromptText(recovery) });
    } else {
      for (var b = 0; b < saved.length; b++) {
        blocks.push(saved[b]);
      }
      if (!blocks.length) {
        blocks.push({ type: "text", text: "" });
      }
      if (recovery.kind === "restart" && blocks[0].type === "text") {
        blocks[0] = { type: "text", text: vibeRecoveryPromptText(recovery) + String(blocks[0].text || "") };
      }
    }
    if (trim(previousSessionId) !== trim(fresh.sessionId)) {
      // a new session (the previous one could not be reloaded): the conversation keeps the new one
      pushEvent(fresh, "session/update", { sessionId: fresh.sessionId, threadId: fresh.sessionId, reason: "mcp_recovery" });
    }
    var params = { sessionId: fresh.sessionId, prompt: blocks };
    if (trim(fresh.turnPromptMessageId).length && recovery.kind !== "resume") {
      params.messageId = fresh.turnPromptMessageId;
    }
    // counted before Vibe gets it: a notice of the new process right after counts this restart
    if (recovery.kind === "resume") {
      fresh.turnMcpResumes = Number(fresh.turnMcpResumes || 0) + 1;
    } else {
      fresh.turnMcpRestarts = Number(fresh.turnMcpRestarts || 0) + 1;
    }
    fresh.mcpLostFailures = 0;
    fresh.mcpLostCause = "";
    var pending = sendAcpRequest(fresh, "session/prompt", params);
    fresh.turnRequestId = String(pending.id);
    recovery.done = true;
    if (recovery.kind === "resume") {
      pushEvent(fresh, "warning", {
        phase: "vibe/mcp",
        reason: "mcp_lost_resumed",
        cause: recovery.cause,
        requestId: pending.id,
        message: "The Convertigo MCP was lost during the turn: Vibe restarted on this conversation and resumes the work, checking the last change first."
      });
      pushEvent(fresh, "progress/message", { code: "mcp_lost_resumed", text: recovery.cause === "mcp_token_expired"
        ? "Agent Bridge: Tigo has a new authorization for the Convertigo MCP; it calls the tool again, then goes on."
        : "Agent Bridge: the Convertigo tools are back; Tigo checks its last change, then goes on." });
    } else {
      pushEvent(fresh, "warning", {
        phase: "vibe/mcp",
        reason: "convertigo_mcp_restarted",
        cause: recovery.cause,
        resent: recovery.kind === "restart",
        requestId: pending.id,
        message: "Vibe restarted on this conversation with the Convertigo MCP and got the message" + (recovery.kind === "restart" ? " again." : ".")
      });
      pushEvent(fresh, "progress/message", { code: "convertigo_mcp_restarted", text: "Agent Bridge: Tigo has its Convertigo tools; it starts on the message." });
    }
    try { log.info("(lib_ConvertigoAgentBridge) Vibe restarted in its turn for the Convertigo MCP (" + recovery.kind + ", " + recovery.cause + "), handle " + fresh.handle); } catch (_ignoreRecoveryLog) {}
  }

  function convertigoMcpUnreachableMessage(code, kind) {
    if (code === "token_expired") {
      return "L'autorisation du MCP Convertigo de cette conversation a expiré et le panneau ne l'a pas renouvelée : Tigo ne peut pas "
        + "travailler sans ses outils, le tour s'arrête ici. Renvoyez votre message : il renouvelle l'autorisation, le travail fait est gardé."
        + "\n\nThe authorization of the Convertigo MCP of this conversation expired and the panel did not renew it: Tigo cannot work "
        + "without its tools, so the turn stops here. Send your message again: it renews the authorization, the work done is kept.";
    }
    var unauthorized = code === "unauthorized";
    var fr = unauthorized
      ? "Le MCP Convertigo refuse l'autorisation de cette conversation : Tigo ne peut pas travailler sans ses outils, le tour s'arr\u00eate ici. Renvoyez votre message pour relancer Tigo."
      : "Le MCP Convertigo ne r\u00e9pond pas : Tigo ne peut pas travailler sans ses outils, le tour s'arr\u00eate ici. V\u00e9rifiez que le Studio et le projet lib_ConvertigoMCP tournent, puis renvoyez votre message.";
    var en = unauthorized
      ? "The Convertigo MCP refuses the authorization of this conversation: Tigo cannot work without its tools, so the turn stops here. Send your message again to restart Tigo."
      : "The Convertigo MCP does not answer: Tigo cannot work without its tools, so the turn stops here. Check that the Studio and the lib_ConvertigoMCP project are running, then send your message again.";
    if (kind === "resume") {
      fr += " La derni\u00e8re modification peut \u00eatre incompl\u00e8te : faites-la v\u00e9rifier avant de continuer.";
      en += " The last change may be incomplete: have it checked before going on.";
    }
    return fr + "\n\n" + en;
  }

  // The end of a turn that cannot get the Convertigo MCP back. The process keeps its mark: the next message restarts
  // Vibe once the MCP answers.
  function endVibeTurnWithoutMcp(entry, recovery, probe) {
    if (recovery.aborted === true) {
      recovery.done = true;
      return;
    }
    recovery.done = true;
    probe = probe || {};
    entry.eventsDetached = false;
    var code = trim(probe.code) || "unreachable";
    pushEvent(entry, "warning", {
      phase: "vibe/mcp",
      reason: "convertigo_mcp_unreachable",
      cause: recovery.cause,
      code: code,
      attempts: Number(probe.attempts || 0),
      waitedMs: Number(probe.waitedMs || 0),
      error: trim(probe.error).substring(0, 300),
      message: "The Convertigo MCP did not come back (" + code + "): the Bridge ended the turn rather than let Vibe work without its tools."
    });
    pushEvent(entry, "turn/error", {
      requestId: trim(entry.turnRequestId),
      method: "session/prompt",
      error: { code: "convertigo_mcp_unreachable", message: convertigoMcpUnreachableMessage(code, recovery.kind) }
    });
    if (entry.status === "restarting" && !processAlive(entry.process)) {
      entry.status = "exited";
      entry.closedAt = entry.closedAt || now();
    }
    try { log.warn("(lib_ConvertigoAgentBridge) Turn ended without the Convertigo MCP (" + code + ", " + recovery.cause + "), handle " + entry.handle); } catch (_ignoreUnreachableLog) {}
  }

  // vibeStart, for a restart of Vibe within its turn; replaced in tests.
  var vibeRestartStarter = function (options) {
    return C8O.agentBridge.vibeStart(options);
  };

  // Starts Vibe again on the same session within the running turn: the new process takes the handle, the turn and its
  // event stream (adoptVibeTurn), so the Assistant reads one turn. {ok, entry, error}: entry is the registry's one.
  function restartVibeInPlace(old) {
    var options = {};
    var saved = old.startOptions || {};
    for (var key in saved) {
      if (Object.prototype.hasOwnProperty.call(saved, key)) {
        options[key] = saved[key];
      }
    }
    options.sessionId = trim(old.sessionId) || trim(options.sessionId);
    options.prewarm = "false";
    options.restartInPlace = "true";
    delete options.mcpGenerationRetry;
    if (trim(old.model).length) {
      options.model = old.model;
    }
    if (trim(old.reasoningEffort).length) {
      options.reasoningEffort = old.reasoningEffort;
    }
    old.restartingInPlace = true;
    var result;
    try {
      result = vibeRestartStarter(options);
    } catch (startError) {
      result = { ok: false, error: String(startError) };
    }
    old.restartingInPlace = false;
    var current = getRegistry().get(old.handle);
    if (result && result.ok !== false && current !== null && typeof current !== "undefined" && current !== old
        && current.adoptedTurn === true && processAlive(current.process)) {
      keepManagedMcpLease(current);
      return { ok: true, entry: current, error: "" };
    }
    return { ok: false, entry: current !== null && typeof current !== "undefined" ? current : old,
      error: trim(result && (result.error || result.status)) || "Vibe did not restart" };
  }

  // The new process of a restart in place takes the old one's event stream (the same list and cursor: the Assistant
  // reads on) and its turn; the old entry pushes nothing more.
  var VIBE_ADOPTED_TURN_FIELDS = ["turnActive", "turnRequestId", "turnNudges", "turnPrintedCallRetries", "turnActed", "turnAskedUser", "turnToolCalls",
    "turnWriteRefused", "turnStartedAt", "turnMcpRestarts", "turnMcpResumes", "turnPromptBlocks", "turnPromptMessageId",
    "turnProofNudges", "turnBrowserProofAt", "turnOpenPlanNudged",
    "planEntries", "seenToolNames", "gatewayBudgetRefusal", "gatewayBudgetProbed", "mcpConversationId"];

  function adoptVibeTurn(entry, old) {
    old.eventsDetached = true;
    entry.events = old.events;
    entry.firstIndex = old.firstIndex;
    entry.nextIndex = old.nextIndex;
    for (var i = 0; i < VIBE_ADOPTED_TURN_FIELDS.length; i++) {
      var field = VIBE_ADOPTED_TURN_FIELDS[i];
      if (typeof old[field] !== "undefined") {
        entry[field] = old[field];
      }
    }
    entry.adoptedTurn = true;
    entry.turnInterrupted = false;
    entry.turnTail = "";
    entry.turnFinalText = "";
    entry.turnFinalTextOverflow = false;
    entry.turnMessageId = "";
    entry.mcpLostFailures = 0;
    entry.mcpLostCause = "";
  }

  function normalizeSessionUpdate(entry, params) {
    var update = params.update || params.sessionUpdate || params;
    var kind = String(update.sessionUpdate || update.session_update || "");
    var eventData = {
      sessionId: params.sessionId || params.session_id || entry.sessionId || "",
      update: update
    };
    if (entry.turnActive !== true && /^(?:agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan)$/.test(kind)) {
      // Vibe works outside a turn of the Bridge (a turn it started itself): a prompt now may be refused (vibeBusyRecently)
      entry.lastIdleActivityAt = now();
    }

    if (kind === "agent_message_chunk") {
      eventData.text = extractContentText(update.content);
      // Vibe's own notice that an MCP server failed to connect: a line of the work log, never the answer.
      var connectNotices = entry.provider === "vibe" ? vibeMcpConnectNotices(eventData.text) : [];
      if (connectNotices.length) {
        noteVibeMcpConnectNotices(entry, connectNotices, trim(eventData.text));
        return;
      }
      // The text of the last agent message since the last tool call: what the turn ends on. Each Vibe message has its
      // own messageId and the panel shows the last one alone as the answer (the earlier ones go to the work log). A
      // turn that said "Je clique sur Enregistrer." then printed 'run_typescript({code": "..."})' as a second message
      // was read as one text that is no printed call, so it ended on the raw call with no nudge.
      var chunkMessageId = trim(update.messageId || update.message_id || "");
      if (chunkMessageId.length && chunkMessageId !== trim(entry.turnMessageId)) {
        entry.turnMessageId = chunkMessageId;
        entry.turnTail = "";
        entry.turnFinalText = "";
        entry.turnFinalTextOverflow = false;
      }
      entry.turnTail = (String(entry.turnTail || "") + String(eventData.text || "")).slice(-2000);
      if (entry.provider === "vibe" && entry.turnFinalTextOverflow !== true) {
        var finalText = String(entry.turnFinalText || "") + String(eventData.text || "");
        entry.turnFinalTextOverflow = finalText.length > VIBE_FINAL_TEXT_MAX;
        entry.turnFinalText = entry.turnFinalTextOverflow ? "" : finalText;
      }
      pushEvent(entry, "answer/chunk", eventData);
      return;
    }
    if (kind === "agent_thought_chunk") {
      eventData.text = extractContentText(update.content);
      pushEvent(entry, "reasoning/chunk", eventData);
      return;
    }
    if (kind === "user_message_chunk") {
      eventData.text = extractContentText(update.content);
      pushEvent(entry, "user/chunk", eventData);
      return;
    }
    if (kind === "tool_call") {
      eventData.toolCallId = update.toolCallId || update.tool_call_id || "";
      eventData.title = update.title || "";
      eventData.status = update.status || "";
      rememberToolCallTitle(entry, eventData.toolCallId, eventData.title, update.kind);
      rememberAcpToolStart(entry, eventData.toolCallId);
      rememberToolCallInput(entry, eventData.toolCallId, update.rawInput || update.raw_input || null);
      rememberVibeBrowserProofCall(entry, eventData.toolCallId, eventData.title, update.rawInput || update.raw_input || null);
      entry.turnTail = "";
      entry.turnFinalText = "";
      entry.turnFinalTextOverflow = false;
      rememberVibeToolName(entry, eventData.title);
      entry.turnToolCalls = Number(entry.turnToolCalls || 0) + 1;
      if (vibeToolActs(eventData.title)) {
        entry.turnActed = true;
      }
      // the last call of the turn decides whether it waits for the user (a card that asks)
      entry.turnAskedUser = vibeToolAsksUser(eventData.title);
      pushEvent(entry, "tool/start", eventData);
      return;
    }
    if (kind === "tool_call_update") {
      eventData.toolCallId = update.toolCallId || update.tool_call_id || "";
      eventData.title = update.title || "";
      eventData.status = update.status || "";
      rememberToolCallTitle(entry, eventData.toolCallId, eventData.title, update.kind);
      var semanticError = mcpResultError(update.rawOutput || update.raw_output || update.content || null);
      if (eventData.status === "completed" && semanticError !== null) eventData.status = "failed";
      var failureUpdate = semanticError ? Object.assign({}, update, {rawOutput: {error: semanticError}}) : update;
      var failure = acpToolFailure(entry, failureUpdate, eventData.toolCallId, eventData.status);
      if (failure !== null) {
        eventData.failure = failure;
      }
      var refusal = eventData.status === "failed" ? vibeCoreRefusal({ rawOutput: update.rawOutput || update.raw_output || null, content: update.content || null }) : null;
      if (refusal !== null) {
        eventData.coreRefusal = refusal;
      }
      if (vibeWriteRefused(update)) {
        entry.turnWriteRefused = true;
      }
      var lostTitle = eventData.title || (entry.toolCallTitles && entry.toolCallTitles[trim(eventData.toolCallId)]) || "";
      var lost = eventData.status === "failed" ? vibeMcpLostReason(lostTitle, failure, refusal) : "";
      // The token of the process ended: the MCP said so, or refused it (401) while its lease is gone.
      var tokenExpired = entry.provider === "vibe" && eventData.status === "failed" && vibeConvertigoToolTitle(lostTitle)
        && (vibeMcpTokenExpiredAnswer(update, semanticError) || (lost === "convertigo_mcp_suspended" && managedMcpLeaseEnded(entry)));
      noteVibeBrowserProofDone(entry, eventData.toolCallId, eventData.status);
      if (lost.length || tokenExpired) {
        // counted as a lost Convertigo MCP, not as a loop of the agent
        eventData.mcpLost = true;
      }
      pushEvent(entry, "tool/update", eventData);
      if (tokenExpired) {
        noteVibeMcpTokenExpired(entry, lost.length ? "unauthorized" : "tool_answer");
      } else if (lost.length) {
        noteVibeMcpLost(entry, lost, refusal !== null ? refusal : { code: failure.code });
      } else if (eventData.status === "completed") {
        var convertigoCall = vibeConvertigoToolTitle(eventData.title || (entry.toolCallTitles && entry.toolCallTitles[trim(eventData.toolCallId)]) || "");
        // a call that went through: only failures in a row count; an unanswered MCP only answers a Convertigo call
        if (convertigoCall || entry.mcpLostCause !== "convertigo_mcp_unanswered") {
          entry.mcpLostFailures = 0;
          entry.mcpLostCause = "";
        }
        if (convertigoCall) {
          // this process has its Convertigo tools: a later "failed to connect" notice is a refresh that kept them
          entry.convertigoMcpCalled = true;
        }
      }
      return;
    }
    if (kind === "usage_update") {
      var journalUsage = null;
      try {
        journalUsage = vibeJournalUsage(entry.vibeHome, eventData.sessionId, entry.model);
      } catch (_ignoreJournalUsage) {}
      recordVibeUsage(entry, update, journalUsage);
      eventData.journalUsage = journalUsage;
      eventData.autoCompactThreshold = vibeCompactThresholdFor(entry.model);
      eventData.contextWindow = vibeContextWindowFor(entry.model) || null;
      pushEvent(entry, "usage/update", eventData);
      return;
    }
    if (kind === "plan") {
      // The agent's plan as it last sent it: a Vibe turn that ends on a tool error while a step is open is nudged.
      var planEntries = update.entries || (update.plan && update.plan.entries) || null;
      entry.planEntries = planEntries && typeof planEntries.length === "number" ? planEntries : null;
      pushEvent(entry, "plan/update", eventData);
      return;
    }
    if (kind === "available_commands_update") {
      pushEvent(entry, "commands/update", eventData);
      return;
    }
    if (kind === "session_info_update") {
      pushEvent(entry, "session/update", eventData);
      return;
    }
    if (kind === "config_option_update") {
      var configOptions = update.configOptions || update.config_options || [];
      var providerSettings = updateVibeProviderSettings(entry, configOptions);
      pushEvent(entry, "config/update", {
        sessionId: eventData.sessionId,
        model: providerSettings && providerSettings.defaultModel || entry.model || "",
        reasoningEffort: providerSettings ? providerDefaultReasoning(providerSettings) : (entry.reasoningEffort || "")
      });
      return;
    }

    pushEvent(entry, "acp/session_update", eventData);
  }

  function handleAcpLine(entry, line, streamName) {
    var text = trim(line);
    if (!text.length) {
      return;
    }
    if (streamName !== "stdout" && streamName !== "codex-session") {
      if (noteGatewayBudgetMarker(entry, text)) {
        return;
      }
      pushEvent(entry, streamName, { line: text });
      return;
    }
    var message;
    try {
      message = JSON.parse(text);
    } catch (parseError) {
      pushEvent(entry, "stdout", { line: text });
      return;
    }

    if (typeof message.id !== "undefined" && (typeof message.result !== "undefined" || typeof message.error !== "undefined")) {
      var key = String(message.id);
      var pending = entry.pending.get(key);
      var recoveredTurn = false;
      if (pending !== null && typeof pending !== "undefined") {
        pending.response = message;
        pending.done = true;
        pending.completedAt = now();
        var mcpRecovery = pending.method === "session/prompt" ? entry.mcpRecovery : null;
        if (pending.method === "session/prompt" && entry.swallowedPrompts && entry.swallowedPrompts[key] === true) {
          // the answer of a Vibe turn cancelled for its MCP whose recovery the user stopped: that turn already ended
          delete entry.swallowedPrompts[key];
          recoveredTurn = true;
        } else if (mcpRecovery && trim(mcpRecovery.awaiting).length && key === trim(mcpRecovery.awaiting)) {
          // The Vibe turn the Bridge cancelled to get the Convertigo MCP back: the turn goes on in a restarted Vibe
          // (beginVibeMcpRecovery), or was already ended by a Stop.
          mcpRecovery.awaiting = "";
          recoveredTurn = true;
          startVibeMcpRecovery(entry, mcpRecovery);
        } else if (pending.method === "session/prompt" && entry.provider === "vibe" && message.error && vibeTurnBusyError(message.error)) {
          // Vibe refused the prompt, its own turn still running: sent again in the same turn, or the turn ends as busy.
          recoveredTurn = true;
          noteVibeTurnBusy(entry, key);
        } else if (pending.method === "session/prompt" && message.error && trim(entry.turnRequestId).length && key !== trim(entry.turnRequestId)) {
          // the error of another prompt than the turn's: the turn goes on, it is no error of it (an Assistant reads every
          // turn/error of the stream as the end of its turn)
          pushEvent(entry, "warning", {
            phase: "turn/admission",
            reason: "other_prompt_error",
            requestId: message.id,
            otherRequest: true,
            error: message.error,
            message: "Vibe refused a prompt sent beside the running turn; the turn goes on."
          });
          recoveredTurn = true;
        } else if (pending.method === "session/prompt") {
          if (entry.provider === "vibe") {
            // A failed completion may settle without an ACP usage update.
            try {
              vibeJournalUsage(entry.vibeHome, entry.sessionId, entry.model);
            } catch (_ignoreJournalUsage) {}
          }
          // A turn that failed on a refusal of Vibe's core leaves the process to be replaced at the next start.
          var turnRefusal = entry.provider === "vibe" && message.error ? vibeCoreRefusal(message.error) : null;
          if (turnRefusal !== null && !trim(entry.restartReason).length) {
            entry.restartReason = "core_rejected_input";
            entry.restartDetail = turnRefusal;
          }
          if (message.error) {
            awaitGatewayBudgetMarker(entry, message.error);
            pushEvent(entry, "turn/error", {
              requestId: message.id,
              method: pending.method,
              error: message.error
            });
          } else if (sendAcpToolLoopNote(entry, message)) {
            // The turn the Bridge cancelled for a loop goes on with its note.
          } else if (entry.provider === "vibe" && sendVibeTurnNudge(entry, message)) {
            // The turn goes on with the nudge: its own answer ends it.
          } else if (entry.provider === "vibe" && sendVibeProofNudge(entry, message)) {
            // The answer claimed success over changes nothing proved: the turn goes on with the corrective prompt.
          } else {
            var ended = message.result || {};
            var endedStopReason = trim(ended.stopReason || ended.stop_reason || "");
            var printed = entry.provider === "vibe" && !entry.turnInterrupted && !entry.turnWriteRefused &&
              (!endedStopReason.length || endedStopReason === "end_turn") ? vibePrintedCallOf(entry, vibeFinalText(entry)) : null;
            if (printed) {
              ended = Object.assign({}, ended, {incomplete: true, error: {code: "PRINTED_TOOL_CALL", tool: printed.tool,
                message: "The agent printed a tool call without executing it. Automatic continuation did not complete it."}});
              pending.response.result = ended;
              pushEvent(entry, "turn/incomplete", ended.error);
              pushEvent(entry, "progress/message", {text: ended.error.message, code: "PRINTED_TOOL_CALL"});
            }
            if (entry.provider === "vibe") {
              pushVibeUnprovenWarning(entry);
            }
            pushEvent(entry, "turn/end", {
              requestId: message.id,
              method: pending.method,
              result: ended
            });
          }
        }
      }
      // The answer to a Vibe turn the Bridge cancelled for its MCP is no failure of the turn, which goes on; nor is a
      // step of a restart within the turn (a session/load that finds no session starts a new one): the Assistant reads
      // every acp/response_error of the turn's stream as the end of the turn.
      var turnStep = recoveredTurn || (entry.adoptedTurn === true && entry.status === "starting");
      // a setting Vibe refused during its turn is sent again (vibeSetConfigOption): no error of the turn either
      var busyStep = entry.provider === "vibe" && !!message.error && vibeTurnBusyError(message.error);
      pushEvent(entry, message.error && !turnStep && !busyStep ? "acp/response_error" : "acp/response", {
        id: message.id,
        method: pending ? pending.method : "",
        response: message
      });
      return;
    }

    if (message.method) {
      if (String(message.method) === "session/update") {
        if (entry.replayingSession === true) {
          // session/load replays the stored history as updates: it is context being restored,
          // not a new answer, so it must not reach the conversation stream.
          entry.replayedUpdates = Number(entry.replayedUpdates || 0) + 1;
          return;
        }
        normalizeSessionUpdate(entry, message.params || {});
        return;
      }
      handleAgentRequest(entry, message);
      return;
    }

    pushEvent(entry, "acp/message", { message: message });
  }

  function handleProcessLine(entry, line, streamName) {
    if (entry.protocol === "codex-app-server") {
      handleCodexAppServerLine(entry, line, streamName);
      return;
    }
    if (entry.protocol === "claude-stream-json") {
      handleClaudeStreamLine(entry, line, streamName);
      return;
    }
    if (entry.protocol === "codex-jsonl") {
      handleCodexLine(entry, line, streamName);
      return;
    }
    handleAcpLine(entry, line, streamName);
  }

  function startReaderThread(entry, stream, streamName) {
    var reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8));
    var thread = new Thread(new Runnable({
      run: function () {
        try {
          var line;
          while ((line = reader.readLine()) !== null) {
            handleProcessLine(entry, String(line), streamName);
          }
        } catch (e) {
          if (entry.status !== "closed") {
            entry.lastError = String(e);
            pushEvent(entry, "error", { message: String(e), phase: streamName + "_reader" });
          }
        } finally {
          if (streamName === "stdout" && entry.status !== "closed" && entry.status !== "completed" && entry.status !== "restarting" && !processAlive(entry.process)) {
            entry.status = entry.status === "error" ? "error" : "exited";
            entry.closedAt = now();
            pushEvent(entry, "system/exit", {
              exitCode: getExitCode(entry.process)
            });
          }
        }
      }
    }), "lib_ConvertigoAgentBridge-" + streamName + "-" + entry.handle);
    thread.setDaemon(true);
    thread.start();
    return thread;
  }

  function getExitCode(process) {
    try {
      return process.exitValue();
    } catch (_ignoreExit) {
      return null;
    }
  }

  function sendAcpRequest(entry, method, params) {
    var id = entry.nextRequestId++;
    var pending = {
      id: id,
      method: method,
      startedAt: now(),
      done: false,
      response: null,
      completedAt: 0
    };
    entry.pending.put(String(id), pending);
    writeJson(entry, {
      jsonrpc: "2.0",
      id: id,
      method: method,
      params: params || {}
    });
    pushEvent(entry, "acp/request", { id: id, method: method });
    return pending;
  }

  function waitForPending(entry, pending, timeoutMs, removeWhenDone) {
    var deadline = now() + timeoutMs;
    while (now() < deadline) {
      if (pending.done === true) {
        if (removeWhenDone) {
          entry.pending.remove(String(pending.id));
        }
        if (pending.response && pending.response.error) {
          var message = pending.response.error.message || JSON.stringify(pending.response.error);
          var error = new Error(String(message));
          error.acpError = pending.response.error;
          error.method = pending.method;
          throw error;
        }
        return pending.response ? pending.response.result || {} : {};
      }
      if (!processAlive(entry.process)) {
        throw new Error(entry.provider + " process exited while waiting for " + pending.method);
      }
      Thread.sleep(50);
    }
    throw new Error("Timeout while waiting for ACP response: " + pending.method);
  }

  function acpRequest(entry, method, params, timeoutMs) {
    var boundedTimeout = settingsProbeTimeout(timeoutMs);
    var pending = sendAcpRequest(entry, method, params);
    return waitForPending(entry, pending, boundedTimeout, true);
  }

  // allowed (optional): which paths may be read; a No Code session reads its user's attachments only
  function vibeImageBlocks(value, model, allowed) {
    var report = { blocks: [], skipped: [] };
    var paths = [];
    // Sequence variables reach Rhino as java.lang.String objects, not JS
    // strings: coerce everything that is not a JS array before parsing.
    if (value !== null && typeof value !== "undefined" && Object.prototype.toString.call(value) !== "[object Array]") {
      value = String(value);
    }
    var text = typeof value === "string" ? trim(value) : "";
    if (value && typeof value !== "string" && typeof value.length !== "undefined") {
      for (var v = 0; v < value.length; v++) {
        paths.push(String(value[v]));
      }
    } else if (text.indexOf("[") === 0) {
      paths = parseObject(text, []);
    } else if (text.length) {
      paths = text.split(/\s*[\n,;]\s*/);
    }
    var spec = vibeModelSpec(model);
    for (var i = 0; i < paths.length; i++) {
      var candidate = trim(paths[i] && paths[i].path ? paths[i].path : paths[i]);
      if (!candidate.length) {
        continue;
      }
      var file = new File(candidate);
      var lower = candidate.toLowerCase();
      var extension = lower.lastIndexOf(".") >= 0 ? lower.substring(lower.lastIndexOf(".") + 1) : "";
      var mimeType = VIBE_IMAGE_MIME_TYPES[extension] || "";
      if (!mimeType.length) {
        continue;
      }
      if (typeof allowed === "function" && allowed(candidate) !== true) {
        report.skipped.push({ path: candidate, reason: "not_allowed" });
        continue;
      }
      if (!file.isFile()) {
        report.skipped.push({ path: candidate, reason: "not_found" });
        continue;
      }
      if (spec.supportsImages !== true) {
        report.skipped.push({ path: candidate, reason: "model_without_vision", model: spec.activeModel });
        continue;
      }
      if (Number(file.length()) > VIBE_MAX_IMAGE_BYTES) {
        report.skipped.push({ path: candidate, reason: "too_large" });
        continue;
      }
      if (report.blocks.length >= VIBE_MAX_IMAGES_PER_MESSAGE) {
        report.skipped.push({ path: candidate, reason: "too_many" });
        continue;
      }
      try {
        var bytes = Files.readAllBytes(file.toPath());
        report.blocks.push({
          type: "image",
          mimeType: mimeType,
          data: String(Base64.getEncoder().encodeToString(bytes)),
          uri: file.toURI().toString()
        });
      } catch (readError) {
        report.skipped.push({ path: candidate, reason: String(readError) });
      }
    }
    return report;
  }

  // The Tigo conversation the MCP calls belong to: the sub-agent tools record their runs under it. Like the viewer
  // debug port, it goes into a config file only for a conversation-scoped home (one with a leased viewer port).
  function mcpConversationId(options) {
    var id = trim(options && (options.conversationId || options.threadid || options.handle));
    return /^[A-Za-z0-9._-]{1,128}$/.test(id) ? id : "";
  }

  function buildMcpServers(mcpEndpoint, options) {
    options = options || {};
    var tigoServers = typeof tigoVibeServers === "function" ? tigoVibeServers(options) : [];
    var convertigo = convertigoMcpSessionServer(mcpEndpoint, options);
    return convertigo === null ? tigoServers : [convertigo].concat(tigoServers);
  }

  // The `Convertigo` server of a Vibe session (url and headers), or null for a Flow-only home: its one Convertigo
  // server is `convertigo-flow`, declared in config.toml with the token of the process environment. A session server
  // would replace that entry whole (headers and timeouts).
  function convertigoMcpSessionServer(mcpEndpoint, options) {
    options = options || {};
    if (vibeFlowFacade(mcpEndpoint, options)) {
      return null;
    }
    var headers = [];
    var bearerToken = managedMcpBearerToken(options);
    if (usesProtectedConvertigoMcp(mcpEndpoint, options) && bearerToken.length) {
      headers.push({
        name: "Authorization",
        value: "Bearer " + bearerToken
      });
    }
    var viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    if (viewerDebugPort >= 1024 && normalizeSkillProfile(options) !== "nocode") {
      // The session-level server can take precedence over config.toml, so the
      // leased Studio viewer debug port must travel with it as well.
      headers.push({
        name: "X-Convertigo-Viewer-Debug-Port",
        value: String(viewerDebugPort)
      });
    }
    // the sub-agent runs and, in No Code, the preview captures (nocode-form-preview-capture) are recorded under it
    if (mcpConversationId(options).length) {
      headers.push({
        name: "X-Convertigo-Conversation-Id",
        value: mcpConversationId(options)
      });
    }
    // Vibe merges the session servers over config.toml by name and keeps the session entry whole: the headers of the
    // `Convertigo` entry of config.toml never reach the engine. The ones the engine and the MCP read go here too, or
    // every MCP request is logged in full (X-Convertigo-No-Log) and Reveal mode is lost. The No Code profile header is
    // left as it was: it narrows the MCP catalog, a change of its own.
    if (usesProtectedConvertigoMcp(mcpEndpoint, options)) {
      headers.push({
        name: "X-Convertigo-Guidance-Version",
        value: mcpProjectGuidanceVersion()
      });
      if (revealModeEnabled(options, null)) {
        headers.push({
          name: "X-Convertigo-Reveal-Mode",
          value: "true"
        });
      }
      headers.push({ name: "X-Convertigo-No-Log", value: "true" });
      // the conversation's edit profile (conversationEditProfile): the tools the MCP offers and how project-reload imports
      if (conversationEditProfile(options).length) {
        headers.push({
          name: EDIT_PROFILE_HEADER,
          value: conversationEditProfile(options)
        });
      }
    }
    return {
      type: "http",
      name: "Convertigo",
      url: vibeMcpTransportEndpoint(vibeLegacyMcpEndpoint(mcpEndpoint), options),
      headers: headers
    };
  }

  function statusOf(entry) {
    // "restarting": the Bridge replaces the process within its turn (restartVibeInPlace), the turn is not over.
    if (entry.process !== null && entry.status !== "closed" && entry.status !== "completed" && entry.status !== "error" && entry.status !== "exited"
        && entry.status !== "restarting" && !processAlive(entry.process)) {
      entry.status = "exited";
      entry.closedAt = entry.closedAt || now();
    }
    return {
      handle: entry.handle,
      provider: entry.provider,
      model: entry.model || "",
      reasoningEffort: entry.reasoningEffort || "",
      serviceTier: entry.serviceTier || "",
      protocol: entry.protocol,
      codexRuntimeMode: entry.codexRuntimeMode || "",
      status: entry.status,
      phase: entry.phase,
      alive: processAlive(entry.process),
      turnActive: entry.turnActive === true,
      // "needed": the token of the process ended, the Assistant's next event read gives a new one (mcpBearerTokenHandle)
      mcpTokenRenewal: mcpTokenRenewalState(entry),
      pid: Number(entry.pid || processPid(entry.process) || 0),
      cwd: entry.cwd,
      command: entry.command,
      envKeys: entry.envKeys,
      convertigoRevealMode: entry.convertigoRevealMode === true,
      browserDebugUrl: entry.browserDebugUrl || "",
      viewerDebugPort: Number(entry.viewerDebugPort || 0),
      playwrightCdpEndpoint: entry.playwrightCdpEndpoint || entry.viewerCdpEndpoint || "",
      sandbox: entry.sandbox || null,
      managedSkillBundle: entry.managedSkillBundle ? {
        ready: entry.managedSkillBundle.ready === true,
        fingerprint: entry.managedSkillBundle.fingerprint || "",
        acknowledgedFingerprint: entry.managedSkillBundle.acknowledgedFingerprint || "",
        refreshRequired: entry.managedSkillBundle.refreshRequired === true,
        pendingSlugs: entry.managedSkillBundle.pendingSlugs || [],
        missingSlugs: entry.managedSkillBundle.missingSlugs || []
      } : null,
      home: entry.home,
      credentials: {
        policy: entry.credentials.policy,
        sources: entry.credentials.sources,
        injectedKeys: entry.credentials.injectedKeys
      },
      sessionId: entry.sessionId,
      codexThreadId: entry.codexThreadId || "",
      activeTurnId: entry.activeTurnId || "",
      codexSessionFile: entry.codexSessionFile || "",
      createdAt: entry.createdAt,
      lastAccess: entry.lastAccess,
      idleMs: now() - entry.lastAccess,
      ttlMs: entry.ttlMillis,
      firstCursor: entry.firstIndex,
      nextCursor: entry.nextIndex,
      pendingCount: entry.pending.size(),
      // a budget refusal the runtime wrote there is told by its code, never by the gateway's message
      lastError: gatewayBudgetError(entry.lastError) !== null ? GATEWAY_BUDGET_MESSAGE : redactUserGatewayKey(entry, entry.lastError),
      closedAt: entry.closedAt
    };
  }

  function startProcess(entry, env) {
    ensureAgentShutdownHook();
    var orphanSweep = sweepAllProviderPidFiles(entry.workspaceRoot || "", intValue(entry.ttlMillis, 0, 0, 86400000));
    startupMark("process/sweep");
    var guard = agentGuardedCommand(entry, entry.options || {});
    startupMark("process/guard");
    entry.guarded = guard.guarded === true;
    var pb = new ProcessBuilder(toJavaList(guard.command));
    // the folder the agent works in (agentWorkingDirectory), when its start set one
    pb.directory(new File(entry.workDir || entry.cwd));
    (entry.unsetEnv || []).forEach(function (name) { pb.environment().remove(String(name)); });
    envObjectToMap(pb.environment(), env);
    applyEngineProxyEnvironment(pb.environment(), agentProxyTargetUrl(entry.provider, env));
    entry.process = pb.start();
    startupMark("process/spawn");
    entry.writer = new BufferedWriter(new OutputStreamWriter(entry.process.getOutputStream(), StandardCharsets.UTF_8));
    writeEntryPidFile(entry);
    if (orphanSweep.stopped.length) {
      pushEvent(entry, "system/orphans_stopped", { stopped: orphanSweep.stopped });
    }
    if (!entry.guarded && guard.reason !== "disabled") {
      pushEvent(entry, "system/unguarded", {
        phase: "process/guard",
        reason: guard.reason,
        message: "This agent runs without a parent-death guard (" + guard.reason + "): it will keep running if Convertigo is killed."
      });
    }
    entry.stdoutThread = startReaderThread(entry, entry.process.getInputStream(), "stdout");
    entry.stderrThread = startReaderThread(entry, entry.process.getErrorStream(), "stderr");
    startCodexSessionWatcher(entry);
  }

  // Stops the running turn and keeps the agent process, hence the conversation context.
  // One thin adapter per protocol sends the stop message; everything else is common. A protocol
  // without adapter answers "unsupported" and the caller falls back to closing the process.
  var TURN_INTERRUPT_ADAPTERS = {
    "acp": function (entry) {
      if (!trim(entry.sessionId).length) { return false; }
      // Vibe may still close the cancelled turn after it answers its prompt (vibeBusyRecently)
      entry.lastCancelAt = now();
      writeJson(entry, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: entry.sessionId } });
      return true;
    },
    "codex-app-server": function (entry) {
      if (!trim(entry.codexThreadId).length || !trim(entry.activeTurnId).length) { return false; }
      var id = entry.nextRequestId++;
      writeJson(entry, { jsonrpc: "2.0", id: id, method: "turn/interrupt", params: { threadId: entry.codexThreadId, turnId: entry.activeTurnId } });
      // Codex does not stop the sub-agents of an interrupted turn: they went on working (and spending) in the background.
      if (typeof codexInterruptSubagents === "function") {
        codexInterruptSubagents(entry);
      }
      return true;
    },
    "claude-stream-json": function (entry) {
      writeJson(entry, { type: "control_request", request_id: "interrupt-" + String(UUID.randomUUID()), request: { subtype: "interrupt" } });
      // A turn held for a background agent has no Claude Code turn to stop: it ends here (agent_bridge_claude.js).
      if (entry.claudeBackgroundWait && typeof claudeEndHeldTurn === "function") {
        claudeEndHeldTurn(entry, "interrupted");
      }
      return true;
    }
  };

  // The Convertigo MCP sub-agents a conversation started (subagent-run, browser-verify) run in processes the Studio started,
  // not under the agent: a stopped turn or a closed agent left them building, their project lock refusing every other write
  // (measured run, 17/11). They stop with the turn or the process, on a thread of their own: a runner gets 3 s to end.
  function stopConversationSubagents(entry, reason) {
    if (typeof C8O.tigoStopConversationSubagents !== "function") { return; }
    var id = mcpConversationId({ conversationId: entry.mcpConversationId || entry.conversationId, handle: entry.handle });
    // A quick read of the run folders first: no thread when the conversation runs no sub-agent.
    if (!id.length || !C8O.tigoConversationSubagentRuns(id).length) { return; }
    var worker = new Thread(new Runnable({
      run: function () {
        try {
          var stopped = C8O.tigoStopConversationSubagents(id, reason);
          if (stopped.length) {
            pushEvent(entry, "subagents/stopped", { runIds: stopped, reason: reason });
          }
        } catch (_ignoreSubagentStop) {}
      }
    }), "lib_ConvertigoAgentBridge-subagents-stop-" + id);
    worker.setDaemon(true);
    worker.start();
  }

  C8O.agentBridge.interrupt = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    var entry = getRegistry().get(handle);
    if (entry === null || typeof entry === "undefined") {
      return { ok: false, status: "not_found", handle: handle, timestamp: now() };
    }
    // A stop stops the conversation's sub-agents too, its turn already over or its process gone.
    stopConversationSubagents(entry, "its conversation was stopped");
    // and cancels the questions and permissions waiting for the panel
    if (typeof settleInteractions === "function") {
      settleInteractions(entry, "interrupted", true);
    }
    // A turn the Bridge holds while it gets the Convertigo MCP back ends at once.
    if (abortVibeMcpRecovery(entry, "interrupted")) {
      return { ok: true, status: "interrupted", handle: handle, state: statusOf(entry), timestamp: now() };
    }
    if (!processAlive(entry.process)) {
      return { ok: false, status: "exited", handle: handle, timestamp: now() };
    }
    if (entry.turnActive !== true) {
      return { ok: true, status: "idle", handle: handle, state: statusOf(entry), timestamp: now() };
    }
    var adapter = TURN_INTERRUPT_ADAPTERS[String(entry.protocol)];
    if (typeof adapter !== "function") {
      return { ok: false, status: "unsupported", handle: handle, protocol: String(entry.protocol), timestamp: now() };
    }
    // A full stdin pipe can block writeJson itself. The wait budget must include delivery,
    // otherwise a long tool call can prevent both the interrupt and its close fallback.
    var delivery = new Packages.java.util.concurrent.atomic.AtomicReference();
    var interruptedProcess = entry.process;
    var interruptedRequest = trim(entry.turnRequestId);
    var signal = new Thread(new Runnable({
      run: function () {
        try {
          if (entry.process !== interruptedProcess || entry.turnActive !== true || trim(entry.turnRequestId) !== interruptedRequest) {
            delivery.set("obsolete");
          } else {
            delivery.set(adapter(entry) === true ? "sent" : "unsupported");
          }
        } catch (interruptError) {
          delivery.set("error: " + String(interruptError));
        }
      }
    }), "lib_ConvertigoAgentBridge-interrupt-" + handle);
    signal.setDaemon(true);
    var deadline = now() + intValue(options.waitMs, 8000, 0, 30000);
    pushEvent(entry, "turn/interrupt_requested", { protocol: String(entry.protocol) });
    signal.start();
    while (entry.turnActive === true && processAlive(entry.process) && now() < deadline) {
      var delivered = delivery.get();
      if (delivered !== null && String(delivered) !== "sent") {
        return { ok: false, status: String(delivered) === "unsupported" ? "not_interruptible" : "error", handle: handle, timestamp: now() };
      }
      try { Thread.sleep(100); } catch (_ignoreInterruptSleep) {}
    }
    var stopped = entry.turnActive !== true && processAlive(entry.process);
    return {
      ok: stopped,
      status: stopped ? "interrupted" : (processAlive(entry.process) ? "timeout" : "exited"),
      handle: handle,
      state: statusOf(entry),
      timestamp: now()
    };
  };

  // A request of the Convertigo MCP waiting for the panel of the conversation (lib_ConvertigoAssistant.hostRequests,
  // shared by the server's projects): a preview capture, or a change waiting for the user's confirmation (No Code or Studio). The
  // panel takes it when it reads the turn, after this wait for events: a wait that sees one returns at once, so its card
  // shows at once instead of after the whole wait (10 s, during which a held call sends no event). Once per request.
  var HOST_REQUESTS_KEY = "lib_ConvertigoAssistant.hostRequests";

  function hostRequestWaiting(entry) {
    try {
      var id = mcpConversationId({ conversationId: entry.mcpConversationId || entry.conversationId, handle: entry.handle });
      var store = id.length ? getServerStore() : null;
      var conversations = store !== null ? store.get(HOST_REQUESTS_KEY) : null;
      var requests = conversations === null || typeof conversations === "undefined" ? null : conversations.get(id);
      if (requests === null || typeof requests === "undefined") {
        return false;
      }
      var values = requests.values().toArray();
      for (var i = 0; i < values.length; i++) {
        var request = JSON.parse(String(values[i]));
        var requestId = trim(request && request.id);
        if (request && request.status === "pending" && requestId.length && !(entry.signaledHostRequests && entry.signaledHostRequests[requestId])) {
          if (!entry.signaledHostRequests || Object.keys(entry.signaledHostRequests).length >= 200) {
            entry.signaledHostRequests = {};
          }
          entry.signaledHostRequests[requestId] = true;
          return true;
        }
      }
    } catch (_ignoreHostRequests) {}
    return false;
  }

  C8O.agentBridge.events = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    ensureAgentReaper();
    try {
      sweepIfDue(getRegistry(), sweepClock(), SWEEP_MIN_INTERVAL_MILLIS, { keep: handle });
    } catch (_ignoreEventsSweep) {}
    var entry = getRegistry().get(handle);
    if (entry === null || typeof entry === "undefined") {
      return { ok: false, status: "not_found", handle: handle, events: [], timestamp: now() };
    }

    // the Assistant's answer to mcpTokenRenewal "needed" (its event read creates the token in its user's session)
    acceptMcpTokenRenewal(entry, optionOrRequest(options, "mcpBearerTokenHandle"));
    // a question or a permission the panel left unanswered past its timeout is cancelled
    if (typeof settleInteractions === "function") {
      settleInteractions(entry, "expired", false);
    }
    var cursor = intValue(options.cursor, 0, 0, 2147483647);
    var limit = intValue(options.limit, DEFAULT_EVENT_LIMIT, 1, MAX_EVENT_LIMIT);
    var waitMs = intValue(options.waitMs, 25000, 0, 30000);
    var deadline = now() + waitMs;
    // A process the Bridge restarts within its turn (restartVibeInPlace) is waited for as a live one, and the read
    // goes on with the new process, which continues the same event stream.
    while (entry.nextIndex <= cursor && (processAlive(entry.process) || entry.status === "restarting") && now() < deadline && !hostRequestWaiting(entry)) {
      Thread.sleep(100);
      var replaced = getRegistry().get(handle);
      if (replaced !== null && typeof replaced !== "undefined" && replaced !== entry) {
        entry = replaced;
      }
    }
    entry.lastAccess = now();

    var startCursor = cursor;
    var truncated = false;
    if (startCursor < entry.firstIndex) {
      startCursor = entry.firstIndex;
      truncated = true;
    }
    var offset = startCursor - entry.firstIndex;
    if (offset < 0) {
      offset = 0;
    }
    var events = [];
    var available = entry.events.size();
    for (var i = offset; i < available && events.length < limit; i++) {
      events.push(entry.events.get(i));
    }
    var nextCursor = events.length ? events[events.length - 1].index + 1 : startCursor;
    return {
      ok: true,
      status: "ok",
      handle: handle,
      cursor: cursor,
      nextCursor: nextCursor,
      firstCursor: entry.firstIndex,
      truncated: truncated,
      events: events,
      state: statusOf(entry),
      timestamp: now()
    };
  };

  C8O.agentBridge.status = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    var registry = getRegistry();
    if (handle.length) {
      var entry = registry.get(handle);
      if (entry === null || typeof entry === "undefined") {
        return { ok: false, status: "not_found", handle: handle, timestamp: now() };
      }
      return { ok: true, status: "ok", handle: handle, state: statusOf(entry), timestamp: now() };
    }
    var handles = [];
    var iterator = registry.keySet().iterator();
    while (iterator.hasNext()) {
      var key = String(iterator.next());
      var item = registry.get(key);
      handles.push(statusOf(item));
    }
    return { ok: true, status: "ok", handles: handles, timestamp: now() };
  };

  function stopEntry(entry, removeFromRegistry) {
    stopEntryProcess(entry);
    entry.status = entry.status === "error" ? "error" : "closed";
    entry.closedAt = entry.closedAt || now();
    pushEvent(entry, "system/closed", {
      handle: entry.handle,
      exitCode: getExitCode(entry.process)
    });
    if (removeFromRegistry) {
      getRegistry().remove(entry.handle);
      forgetSessionHandle(entry.handle);
    }
  }

  // Stops the process of an entry and nothing else: no event, the entry keeps its status and its registry place.
  function stopEntryProcess(entry) {
    var stoppedTree = false;
    if (entryUsesPidTree(entry) && Number(entry.pid || 0) > 0) {
      try {
        if (entry.guarded === true) {
          stopThroughGuard(Number(entry.pid), 2500);
        }
        stoppedTree = destroyPidTree(Number(entry.pid));
      } catch (_ignoreDestroyTree) {}
    }
    if (!stoppedTree) {
      try {
        if (entry.process !== null && processAlive(entry.process)) {
          entry.process.destroy();
          if (!entry.process.waitFor(2000, TimeUnit.MILLISECONDS)) {
            entry.process.destroyForcibly();
          }
        }
      } catch (_ignoreDestroy) {}
    }
    // BufferedWriter.close shares its lock with write/flush. Kill the process first
    // so a blocked pipe is released; never wait on its writer while it is still alive.
    if (!processAlive(entry.process)) {
      try {
        if (entry.writer !== null) {
          entry.writer.close();
        }
      } catch (_ignoreWriterClose) {}
    }
    deleteEntryPidFile(entry);
  }

  // The sweep of the agent processes, at each Vibe start, at most every 10 s on event reads and every minute on the
  // reaper thread. Vibe processes used to live until the engine stopped: only Codex and Claude starts swept, and the No
  // Code server kept every conversation's vibe-acp (165 MB each). A process stops when it is dead, idle longer than its
  // TTL (1 h, the No Code idle time in No Code, never less than 1 h during a turn), or prewarmed and idle the prewarm
  // time without its first message; a No Code user keeps a few Vibe processes and the engine a bounded number, the least
  // recently used idle one stopping first, never one in a turn. The times and counts are those of processLimits(). Each
  // stop writes a "stop" line in agents/vibe/startup-timings.ndjson.
  C8O.agentBridge.sweepExpired = function (options) {
    return sweepRegistry(getRegistry(), options);
  };

  // a whole number from the global symbol `name` within [min, max]; `fallback` when it is unset, blank or not a number
  function lifetimeSymbol(name, fallback, min, max) {
    var value = "";
    try {
      var symbol = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager.symbolsGetValue(name);
      value = symbol === null || typeof symbol === "undefined" ? "" : trim(String(symbol));
    } catch (_ignoreLifetimeSymbol) {}
    return /^\d+$/.test(value) ? Math.min(max, Math.max(min, Number(value))) : fallback;
  }

  // The lifetimes and counts in force, read from their global symbols at each call (see NOCODE_TTL_SECONDS).
  function processLimits() {
    return {
      noCodeIdleTtlMs: lifetimeSymbol(NOCODE_TTL_SYMBOL, NOCODE_TTL_SECONDS, 60, 86400) * 1000,
      prewarmTtlMs: lifetimeSymbol(PREWARM_TTL_SYMBOL, PREWARM_TTL_SECONDS, 60, 86400) * 1000,
      maxVibePerUser: lifetimeSymbol(NOCODE_MAX_VIBE_PER_USER_SYMBOL, NOCODE_MAX_VIBE_PER_USER, 1, 50),
      maxVibeProcesses: lifetimeSymbol(VIBE_MAX_PROCESSES_SYMBOL, VIBE_MAX_PROCESSES, 0, 1000)
    };
  }

  // the idle time after which the sweep stops this entry: a No Code Vibe started without an explicit ttlSeconds follows
  // the No Code idle time in force (agentbridge.nocode.idle_ttl_seconds), the others keep the TTL they started with
  function entryTtlMillis(entry, limits) {
    return entry.noCodeIdleTtl === true ? limits.noCodeIdleTtlMs : Number(entry.ttlMillis || 0);
  }

  // why the sweep stops an entry, or null to keep it
  function sweepVerdict(entry, current, hardIdle, limits) {
    if (entry.status === "starting" && current - Number(entry.createdAt || 0) < STARTING_GRACE_MILLIS) {
      return null;
    }
    // its turn waits for the Convertigo MCP, its process stopped or not: the recovery replaces it or ends the turn
    if (entry.mcpRecovery && entry.mcpRecovery.done !== true && current - Number(entry.mcpRecovery.at || 0) < VIBE_MCP_RECOVERY_MAX_MS) {
      return null;
    }
    if (!processAlive(entry.process)) {
      return "dead";
    }
    limits = limits || processLimits();
    var idle = current - Number(entry.lastAccess || 0);
    if (entry.prewarm === true && idle > limits.prewarmTtlMs) {
      return "prewarm_expired";
    }
    var ttl = entryTtlMillis(entry, limits);
    if (entry.turnActive === true && ttl > 0) {
      ttl = Math.max(ttl, DEFAULT_TTL_SECONDS * 1000);
    }
    if ((ttl > 0 && idle > ttl) || (hardIdle > 0 && idle > hardIdle)) {
      return "idle";
    }
    return null;
  }

  // a No Code user's Vibe process, which counts toward the limit of the user (not a settings probe)
  function countsTowardUserLimit(entry) {
    return entry.provider === "vibe" && entry.noCode === true && trim(entry.ownerKey).length > 0
      && (entry.status === "starting" || entry.status === "running");
  }

  // a Vibe process of a conversation or a prewarm, which counts toward the engine's limit (not a settings probe)
  function countsTowardGlobalLimit(entry) {
    return entry.provider === "vibe" && entry.settingsProbe !== true
      && (entry.status === "starting" || entry.status === "running");
  }

  // The entries to stop so that `entries` keep at most `max`: least recently used first, never one in a turn, starting
  // or kept. Fewer when too many are busy: a turn never loses its process to a limit.
  function limitVictims(entries, keep, max) {
    var count = entries.length;
    if (max <= 0 || count <= max) {
      return [];
    }
    var candidates = entries.filter(function (entry) {
      return entry !== keep && entry.status === "running" && entry.turnActive !== true;
    }).sort(function (a, b) {
      return Number(a.lastAccess || 0) - Number(b.lastAccess || 0);
    });
    var victims = [];
    for (var i = 0; i < candidates.length && count > max; i++) {
      victims.push(candidates[i]);
      count--;
    }
    return victims;
  }

  // the entries to stop for a user above the limit: least recently used first, never one in a turn, starting or kept
  function userLimitVictims(entries, keep, limits) {
    return limitVictims(entries, keep, (limits || processLimits()).maxVibePerUser);
  }

  // the Vibe entries to stop for the engine above its limit (agentbridge.vibe.max_processes), whoever their user
  function globalLimitVictims(entries, keep, limits) {
    return limitVictims(entries.filter(countsTowardGlobalLimit), keep, (limits || processLimits()).maxVibeProcesses);
  }

  function registryEntries(registry) {
    var entries = [];
    var iterator = registry.keySet().iterator();
    while (iterator.hasNext() === true) {
      var entry = registry.get(String(iterator.next()));
      if (entry !== null && typeof entry !== "undefined") {
        entries.push(entry);
      }
    }
    return entries;
  }

  function stopSweptEntry(registry, entry, reason, current) {
    var idle = current - Number(entry.lastAccess || 0);
    var state = null;
    try {
      state = statusOf(entry);
    } catch (_ignoreSweptState) {}
    stopConversationSubagents(entry, "its conversation's agent ended (" + reason + ")");
    try {
      stopEntry(entry, false);
    } catch (_ignoreSweptStop) {}
    registry.remove(entry.handle);
    forgetSessionHandle(entry.handle);
    writeStartupTimings(startupTimer("stop", {
      handle: entry.handle,
      provider: entry.provider,
      reason: reason,
      prewarm: entry.prewarm === true,
      idleMs: idle,
      aliveMs: current - Number(entry.createdAt || current)
    }), entry.workspaceRoot, reason);
    return { handle: entry.handle, reason: reason, idleMs: idle, state: state };
  }

  // options.keep: the handle of the caller, never stopped by this sweep (its events are being read)
  function sweepRegistry(registry, options) {
    options = options || {};
    var hardIdle = intValue(options.maxIdleSeconds, 0, 0, 86400) * 1000;
    var keepHandle = trim(options.keep);
    var limits = processLimits();
    var current = now();
    var stopped = [];
    var kept = [];
    var byUser = {};
    var keepEntry = null;
    var entries = registryEntries(registry);
    for (var i = 0; i < entries.length; i++) {
      var entry = entries[i];
      var reason = String(entry.handle) === keepHandle ? null : sweepVerdict(entry, current, hardIdle, limits);
      if (reason !== null) {
        stopped.push(stopSweptEntry(registry, entry, reason, current));
        continue;
      }
      kept.push(entry);
      if (String(entry.handle) === keepHandle) {
        keepEntry = entry;
      }
      if (countsTowardUserLimit(entry)) {
        (byUser[entry.ownerKey] = byUser[entry.ownerKey] || []).push(entry);
      }
    }
    for (var owner in byUser) {
      if (Object.prototype.hasOwnProperty.call(byUser, owner)) {
        var keep = byUser[owner].indexOf(keepEntry) >= 0 ? keepEntry : null;
        var victims = userLimitVictims(byUser[owner], keep, limits);
        for (var v = 0; v < victims.length; v++) {
          stopped.push(stopSweptEntry(registry, victims[v], "user_limit", current));
          kept.splice(kept.indexOf(victims[v]), 1);
        }
      }
    }
    var globalVictims = globalLimitVictims(kept, keepEntry, limits);
    for (var g = 0; g < globalVictims.length; g++) {
      stopped.push(stopSweptEntry(registry, globalVictims[g], "global_limit", current));
      kept.splice(kept.indexOf(globalVictims[g]), 1);
    }
    return {
      ok: true,
      status: "ok",
      limits: limits,
      stopped: stopped,
      kept: kept.map(function (entry) { return statusOf(entry); }),
      timestamp: current
    };
  }

  // A new Vibe process of a No Code user: the user's other prewarm, if this one is a prewarm, and the least recently
  // used idle processes above the limit stop.
  function enforceUserLimit(registry, entry, limits) {
    if (!countsTowardUserLimit(entry)) {
      return [];
    }
    var current = now();
    var stopped = [];
    var mine = [];
    var entries = registryEntries(registry);
    for (var i = 0; i < entries.length; i++) {
      var other = entries[i];
      if (other === entry || !countsTowardUserLimit(other) || String(other.ownerKey) !== String(entry.ownerKey)) {
        continue;
      }
      if (entry.prewarm === true && other.prewarm === true && other.status === "running") {
        stopped.push(stopSweptEntry(registry, other, "prewarm_replaced", current));
        continue;
      }
      mine.push(other);
    }
    mine.push(entry);
    var victims = userLimitVictims(mine, entry, limits);
    for (var v = 0; v < victims.length; v++) {
      stopped.push(stopSweptEntry(registry, victims[v], "user_limit", current));
    }
    return stopped;
  }

  // A new Vibe process: the user's limit (enforceUserLimit), then the engine's: above agentbridge.vibe.max_processes the
  // least recently used idle Vibe processes of any user stop, never the new one.
  function enforceProcessLimits(registry, entry) {
    var limits = processLimits();
    var stopped = enforceUserLimit(registry, entry, limits);
    if (!countsTowardGlobalLimit(entry)) {
      return stopped;
    }
    var current = now();
    var victims = globalLimitVictims(registryEntries(registry), entry, limits);
    for (var v = 0; v < victims.length; v++) {
      stopped.push(stopSweptEntry(registry, victims[v], "global_limit", current));
    }
    return stopped;
  }

  function sweepClock() {
    var store = getServerStore();
    if (store === null) {
      C8O.agentBridge._sweepClock = C8O.agentBridge._sweepClock || new AtomicLong(0);
      return C8O.agentBridge._sweepClock;
    }
    var clock = store.get(SWEEP_CLOCK_KEY);
    if (clock === null || typeof clock === "undefined") {
      clock = new AtomicLong(0);
      store.set(SWEEP_CLOCK_KEY, clock);
    }
    return clock;
  }

  // a sweep, unless one ran less than minIntervalMs ago; one caller at a time wins the clock
  function sweepIfDue(registry, clock, minIntervalMs, options) {
    var current = Number(now());
    var last = Number(clock.get());
    if (current - last < minIntervalMs || clock.compareAndSet(last, current) !== true) {
      return null;
    }
    return sweepRegistry(registry, options);
  }

  // One reaper thread per engine sweeps every minute, so idle processes stop even when nobody uses the agents. A
  // newer revision of this code replaces it: the thread stops when the property no longer names it.
  function ensureAgentReaper() {
    try {
      var current = String(System.getProperty(REAPER_PROPERTY) || "").split("|");
      if (current.length === 3 && current[0] === REAPER_REVISION && Number(now()) - Number(current[2]) < 3 * REAPER_PERIOD_MILLIS) {
        return false;
      }
      var id = String(UUID.randomUUID());
      System.setProperty(REAPER_PROPERTY, REAPER_REVISION + "|" + id + "|" + Number(now()));
      var registry = getRegistry();
      var clock = sweepClock();
      var thread = new Thread(new Runnable({
        run: function () {
          while (reaperTick(id, registry, clock)) {
            // one sweep a minute
          }
        }
      }), "c8o-agent-bridge-reaper");
      thread.setDaemon(true);
      thread.start();
      return true;
    } catch (_ignoreReaper) {
      return false;
    }
  }

  // a minute of the reaper; false once another reaper replaced it
  function reaperTick(id, registry, clock) {
    try {
      Thread.sleep(REAPER_PERIOD_MILLIS);
    } catch (_reaperInterrupted) {
      return false;
    }
    if (String(System.getProperty(REAPER_PROPERTY) || "").split("|")[1] !== id) {
      return false;
    }
    System.setProperty(REAPER_PROPERTY, REAPER_REVISION + "|" + id + "|" + Number(now()));
    try {
      sweepIfDue(registry, clock, REAPER_PERIOD_MILLIS / 2);
    } catch (_ignoreReaperSweep) {}
    return true;
  }

  // Session measures of a Vibe conversation, for reports: usage totals, session measures and per-turn detail, read
  // from its journal. The conversation is the Assistant thread id (agent-…) or the Vibe session id.
  function findVibeSessionDir(workspaceRoot, sessionId) {
    var vibeRoot = new File(agentsDirectory(workspaceRoot), "vibe");
    var compactHomes = new File(vibeRoot, "c").listFiles();
    for (var compactIndex = 0; compactHomes !== null && compactIndex < compactHomes.length; compactIndex++) {
      if (new File(compactHomes[compactIndex], "logs/session/unified/" + sessionId + "/journal").isDirectory()) {
        return compactHomes[compactIndex];
      }
    }
    var homes = vibeRoot.listFiles();
    for (var h = 0; homes !== null && h < homes.length; h++) {
      if (!homes[h].isDirectory() || !/^homes-/.test(String(homes[h].getName()))) {
        continue;
      }
      var users = new File(homes[h], "users").listFiles();
      for (var u = 0; users !== null && u < users.length; u++) {
        var places = [new File(users[u], ".vibe-home")];
        var conversations = new File(users[u], "conversations").listFiles();
        for (var c = 0; conversations !== null && c < conversations.length; c++) {
          places.push(new File(conversations[c], ".vibe-home"));
        }
        for (var p = 0; p < places.length; p++) {
          if (new File(places[p], "logs/session/unified/" + sessionId + "/journal").isDirectory()) {
            return places[p];
          }
        }
      }
    }
    return null;
  }

  C8O.agentBridge.sessionMetrics = function (options) {
    options = options || {};
    var workspaceRoot = trim(options.workspaceRoot) || engineWorkspaceRoot();
    var threadid = trim(options.threadid || options.conversationId);
    var sessionId = trim(options.sessionId);
    var model = trim(options.model);
    var provider = "";
    if (threadid.length) {
      if (!/^agent-[A-Za-z0-9-]{1,80}$/.test(threadid)) {
        return { ok: false, error: "invalid_threadid" };
      }
      var providers = agentsDirectory(workspaceRoot).listFiles();
      for (var i = 0; providers !== null && i < providers.length && !sessionId.length; i++) {
        var users = new File(providers[i], "users").listFiles();
        for (var j = 0; users !== null && j < users.length && !sessionId.length; j++) {
          var record = readJsonFile(new File(new File(new File(users[j], "conversations"), threadid), "conversation.json"));
          if (record && trim(record.externalSessionId).length) {
            sessionId = trim(record.externalSessionId);
            model = model || trim(record.model);
            provider = trim(record.provider);
          }
        }
      }
      if (!sessionId.length) {
        return { ok: false, error: "conversation_not_found", threadid: threadid };
      }
    }
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(sessionId)) {
      return { ok: false, error: "invalid_session" };
    }
    var vibeHome = findVibeSessionDir(workspaceRoot, sessionId);
    if (vibeHome === null) {
      return { ok: false, error: "journal_not_found", threadid: threadid, sessionId: sessionId };
    }
    var usage = vibeJournalUsage(String(vibeHome.getPath()), sessionId, model, { withTurns: true });
    var metrics = usage ? usage.metrics : null;
    if (usage) {
      delete usage.metrics;
    }
    return { ok: true, threadid: threadid, sessionId: sessionId, provider: provider, model: model, usage: usage, metrics: metrics, timestamp: now() };
  };

  // The gateway of this server for a caller with no user (a workflow step, a scheduler job): its address (the symbol
  // agentbridge.gateway.url, else the Convertigo gateway) and the server's key (the symbol agentbridge.gateway.apikey.secret,
  // else the key file agents/convertigo/llm-api-key). Never a per-user key: such a caller has no user. withKey gives the
  // key itself, for a server-side call only (Private sequence agent_gateway_credential); models lists the models the
  // gateway offers that key, with their prices and context window (modelSpecs). The key is never logged.
  C8O.agentBridge.gatewayCredential = function(options) {
    options = options || {};
    var symbol = configuredGatewayApiKey();
    var key = symbol.set ? symbol.key : readConvertigoGatewayKeyFile({});
    var answer = { ok: true, url: convertigoGatewayUrl({}), source: key.length ? (symbol.set ? "symbol" : "file") : "none", present: key.length > 0 };
    if (options.models === true && key.length) {
      answer.models = fetchConvertigoGatewayModelIds({}, key, { connect: 4000, socket: 8000 });
      // what the Bridge knows of each (prices per million tokens, context window), for a caller that declares the model
      // to another runner (an AgentRunner job): the same tables as the Vibe sessions of Tigo
      answer.modelSpecs = answer.models.map(function(id) {
        var prices = vibeModelPricesFor(id);
        var spec = { id: id, inputPrice: Number(prices.inputPrice), outputPrice: Number(prices.outputPrice) };
        if (Object.prototype.hasOwnProperty.call(VIBE_MODEL_CONTEXT_WINDOWS, id)) { spec.contextWindow = VIBE_MODEL_CONTEXT_WINDOWS[id]; }
        return spec;
      });
    }
    if (options.withKey === true) {
      answer.key = key;
    }
    return answer;
  };

  C8O.agentBridge.quota = function(options) {
    options = options || {};
    var entry = getRegistry().get(resolveHandle(options.handle));
    if (entry === null || typeof entry === "undefined" || !processAlive(entry.process)) {
      var accountQuota = readWrapperAccountQuota(options);
      var retained = accountQuota || (entry && entry.quota) || null;
      return {ok:true,status:retained ? "ok" : "unavailable",quota:retained};
    }
    if (entry.provider === "codex" && entry.protocol === "codex-app-server" && processAlive(entry.process)) {
      try { codexAppServerRequest(entry, "account/rateLimits/read", null, 5000); }
      catch (_quotaUnavailable) { /* Quota availability must not fail the active turn. */ }
    }
    if (entry.provider === "claude" && entry.protocol === "claude-stream-json") {
      try {
        if (!entry.claudeControlInitialized) { claudeControlRequest(entry,"initialize",{},10000);entry.claudeControlInitialized = true; }
        claudeControlRequest(entry,"get_usage",{skip_behaviors:true},10000);
      } catch (_claudeQuotaUnavailable) { /* Older CLIs keep their event snapshot. */ }
    }
    return {ok:true,status:entry.quota ? "ok" : "unavailable",quota:entry.quota || null};
  };
