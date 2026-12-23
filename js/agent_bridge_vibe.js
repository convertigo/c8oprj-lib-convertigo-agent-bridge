// Vibe ACP provider implementation.
// Loaded by vibe_agent_bridge.js after agent_bridge_common.js.
  C8O.agentBridge.vibeSetup = function (options) {
    options = optionsWithRequestFallbacks(options || {});
    if (boolValue(options.loginStatus || options.vibeLoginStatus, false)) {
      return C8O.agentBridge.vibeLoginStatus(options);
    }
    if (boolValue(options.login || options.vibeLogin, false)) {
      return C8O.agentBridge.vibeLoginStart(options);
    }
    if (trim(options.gatewayApiKey).length) {
      var stored = C8O.agentBridge.vibeGatewayKeyStore(options);
      if (stored.ok !== true) {
        return stored;
      }
      options.gatewayApiKey = "";
    }
    // Once the project's viewer runs, the Assistant's setup before each message writes the conversation's home (scope
    // "conversation") without a viewer port: only a start leases one. Without it, c8o.json and config.toml would lose the
    // headers of that port and of the conversation. The lease of the conversation's start gives the port back.
    if (intValue(options.viewerDebugPort, 0, 0, 65535) < 1024 && !trim(options.vibeHome).length
        && trim(options.vibeHomeScope || options.homeScope).toLowerCase() === "conversation") {
      var leasedViewerPort = conversationViewerDebugPort(options);
      if (leasedViewerPort >= 1024) {
        options.viewerDebugPort = leasedViewerPort;
      }
    }
    var profile = resolveVibeProfile(options);
    var install = boolValue(options.install, false);
    var forceVibeInstall = boolValue(options.forceVibeInstall || options.forceInstall || options.force, false);
    var configure = boolValue(options.configure, false);
    var startupPresenceOnly = boolValue(options.startupPresenceOnly, false) && !install;
    var detectSetup = function () {
      return startupPresenceOnly ? detectRuntimePresence(options) : detectRuntime(options);
    };
    var setup = detectSetup();
    startupMark("setup/detect");
    var workspaceFirstOption = typeof options.workspaceInstallFirst !== "undefined" ? options.workspaceInstallFirst : options.preferWorkspaceInstall;
    var workspaceFirst = boolValue(typeof workspaceFirstOption === "undefined" ? true : workspaceFirstOption, true);
    var installation = {
      attempted: false,
      installed: false,
      python: null,
      steps: []
    };
    var messages = [];
    var bootstrap = {
      attempted: false,
      ok: true,
      home: setup.vibeHome,
      copied: [],
      reused: [],
      refreshed: [],
      message: "",
      error: ""
    };

    var runInstallStep = function (args, timeoutMs, label, proxyTargetUrl) {
      var result = runCommandCaptured(args, { timeoutMs: timeoutMs, proxyTargetUrl: proxyTargetUrl || "" });
      installation.steps.push(compactCommandResult(result, 4000));
      requireSuccessfulCommand(result, label);
    };

    try {
      if (setup.home.error) {
        throw new Error(setup.home.error);
      }
      if (configure) {
        var expectedBearerEnv = usesProtectedConvertigoMcp(setup.mcpEndpoint, options) ? mcpBearerTokenEnv(options) : "";
        var expectedViewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
        if (vibePlaywrightEnabled(options) && !new File(childPath(childPath(codexNodeModulesPath(setup.installDir), "@playwright/mcp"), "package.json")).isFile()) {
          var vibePlaywright = ensureVibePlaywrightRuntime(options, setup.installDir);
          if (vibePlaywright.error) {
            messages.push("Playwright MCP is not available in the managed Vibe runtime: " + vibePlaywright.error);
          } else if (vibePlaywright.installed === true) {
            messages.push("Playwright MCP installed in the managed Vibe runtime.");
          }
        }
        var expectedGatewayUrl = profile === "convertigo" ? convertigoGatewayUrl(options) : "";
        // Rewrite the config, hence restart Vibe on it, when the gateway offer changed since
        // this home was written. It also covers a resumed conversation.
        var expectedGatewayModels = profile === "convertigo" ? vibeGatewayModelsFingerprint(vibeGatewayModelSpecs(options, setup.vibeHome)) : "";
        // `!!` on purpose: `"".length && true` is the number 0, which never compares equal to
        // the boolean read back from the file.
        var expectedRevealMode = !!(expectedBearerEnv.length && revealModeEnabled(options, null));
        var expectedNoLog = expectedBearerEnv.length > 0;
        var expectedPlaywright = vibePlaywrightServer(options);
        var expectedPlaywrightEndpoint = expectedPlaywright === null ? "" : resolvePlaywrightMcpCdpEndpoint(options);
        var expectedPlaywrightCommand = expectedPlaywright === null ? "" : trim(expectedPlaywright.command);
        // A home written before the `mistral-direct` provider existed only declares `mistral`:
        // rewrite it once so the managed GLM presets get the generic backend, then reuse it.
        var expectedProviderNames = expectedVibeProviderNames(profile);
        // A Flow-only home (vibeFlowFacade) has no `Convertigo` server: its expected url is "".
        var expectedEndpoint = vibeFlowFacade(setup.mcpEndpoint, options)
          ? ""
          : vibeMcpTransportEndpoint(vibeLegacyMcpEndpoint(setup.mcpEndpoint), options);
        // The Flow server of a Studio home with Flow ("" otherwise): its url carries the Flow catalog revision.
        var expectedFlowEndpoint = vibeExpectedFlowMcpUrl(setup.mcpEndpoint, options);
        var expectedModel = options.model || options.agentModel;
        // What a write would produce. `lib_ConvertigoMCP._setupVibe` post-processes config.toml
        // after the write (see VIBE_CONFIG_INTENT_FILE), so the full MCP url can only be
        // compared through the intent recorded beside the file. `active_model` is deliberately
        // out: agent_vibe_start passes an empty model on purpose and sets the session model over
        // ACP, so recording it would make start and setup fight over the file.
        var intentFields = {
          modelConfigRevision: VIBE_MODEL_CONFIG_REVISION,
          bearerTokenEnv: expectedBearerEnv,
          endpoint: expectedEndpoint,
          gatewayModels: expectedGatewayModels,
          gatewayUrl: expectedGatewayUrl,
          noLog: expectedNoLog,
          playwrightCommand: expectedPlaywrightCommand,
          playwrightEndpoint: expectedPlaywrightEndpoint,
          providerNames: expectedProviderNames,
          systemTrustStore: true,
          revealMode: expectedRevealMode,
          viewerDebugPort: expectedBearerEnv.length ? expectedViewerDebugPort : 0,
          conversationId: expectedBearerEnv.length && expectedViewerDebugPort >= 1024 ? mcpConversationId(options) : ""
        };
        // Only a No Code home, or a Studio home while the Studio is read only, records it: other homes keep the intent
        // they were written with, and a Studio home leaving read only is written again without its disabled_tools.
        var expectedToolPolicy = vibeToolPolicy(options);
        if (expectedToolPolicy.length) {
          intentFields.toolPolicy = expectedToolPolicy;
        }
        // Only a home of a conversation with an edit profile records it (conversationEditProfile): it changes the header
        // of the Convertigo server; other homes keep the intent they were written with.
        if (conversationEditProfile(options).length) {
          intentFields.editProfile = conversationEditProfile(options);
        }
        // Only a home with the Flow pack records it, so homes without Flow keep the intent they were written with.
        if (expectedFlowEndpoint.length) {
          intentFields.flowEndpoint = expectedFlowEndpoint;
        }
        // Only a home with Flow by c8o records it (flowCliMode): that home has no Flow MCP server, and leaving or
        // getting c8o writes config.toml again
        if (flowCliMode("vibe", setup.mcpEndpoint, options)) {
          intentFields.flowCli = FLOW_CLI_REVISION;
        }
        // Only a home with the Playwright server records the tools it leaves out: a home written before has them all
        // and is written again once.
        if (expectedPlaywright !== null) {
          intentFields.playwrightDisabledTools = PLAYWRIGHT_MCP_EXCLUDED_TOOLS.join(",");
        }
        // Only a home whose Playwright server runs through the guard records it: the command stays the same node, so a
        // home written before the guard (or with another revision of it) is written again once.
        if (expectedPlaywright !== null && expectedPlaywright.guarded === true) {
          intentFields.playwrightGuard = PLAYWRIGHT_MCP_GUARD_REVISION;
          // its --files-dir: another working directory writes the server entry again
          intentFields.playwrightFilesDir = vibePlaywrightFilesDir(options);
        }
        var expectedIntent = vibeConfigIntent(intentFields);
        var recordedIntent = readVibeConfigIntent(setup.vibeHome);
        // The file-derived checks stay: they catch a config.toml deleted or hand-edited behind
        // the recorded intent. Only the MCP url is compared on its base, the part `_setupVibe`
        // leaves alone.
        if (setup.config.selected.valid
            && recordedIntent === expectedIntent
            && trim(setup.config.selected.providerNames) === expectedProviderNames
            && mcpEndpointBaseUrl(setup.config.selected.endpoint) === mcpEndpointBaseUrl(expectedEndpoint)
            && mcpEndpointBaseUrl(setup.config.selected.flowEndpoint) === mcpEndpointBaseUrl(expectedFlowEndpoint)
            && trim(setup.config.selected.bearerTokenEnv) === expectedBearerEnv
            && Number(setup.config.selected.viewerDebugPort || 0) === (expectedBearerEnv.length ? expectedViewerDebugPort : 0)
            && trim(setup.config.selected.playwrightEndpoint) === expectedPlaywrightEndpoint
            && trim(setup.config.selected.playwrightCommand) === expectedPlaywrightCommand
            && trim(setup.config.selected.gatewayUrl) === expectedGatewayUrl
            && trim(setup.config.selected.gatewayModels) === expectedGatewayModels
            && (setup.config.selected.revealMode === true) === expectedRevealMode
            && (setup.config.selected.noLog === true) === expectedNoLog) {
          messages.push("Local VIBE_HOME config reused: " + setup.config.selected.path);
        } else {
          var written = writeLocalVibeConfig(setup.vibeHome, setup.mcpEndpoint, expectedModel, options);
          writeVibeConfigIntent(setup.vibeHome, expectedIntent);
          messages.push("Local VIBE_HOME config written: " + written.path + " (" + written.model + ")");
          // Vibe keys its tool catalog cache on the serialized MCP server entry, so prune only
          // when that entry really changed: a model or provider change leaves it valid.
          var mcpEntryChanged = !recordedIntent.length
            || vibeConfigIntentSubset(recordedIntent, VIBE_CONFIG_MCP_INTENT_KEYS)
              !== vibeConfigIntentSubset(expectedIntent, VIBE_CONFIG_MCP_INTENT_KEYS);
          if (mcpEntryChanged) {
            var prunedDescriptors = pruneVibeDescriptorCache(setup.vibeHome);
            if (prunedDescriptors.removed.length) {
              messages.push("Stale Vibe MCP descriptor cache removed: " + prunedDescriptors.removed.join(", "));
            }
          }
        }
        var presetMigration = migrateManagedVibeConfig(setup.vibeHome);
        if (presetMigration.removed.length) {
          messages.push("Legacy managed Vibe model preset migrated: " + presetMigration.removed.join(", "));
        }
      }
      startupMark("setup/config");
      bootstrap = bootstrapVibeHome(setup.vibeHome, options);
      startupMark("setup/bootstrap");
      if (bootstrap.message) {
        messages.push(bootstrap.message);
      }
      if (!bootstrap.ok) {
        throw new Error(bootstrap.error || bootstrap.message);
      }

      var workspaceVibeReady = commandPathStartsWith(setup.vibe, setup.installDir) && commandPathStartsWith(setup.vibeAcp, setup.installDir);
      if (install && (forceVibeInstall || !setup.vibe.found || !setup.vibeAcp.found || (workspaceFirst && !workspaceVibeReady))) {
        installation.attempted = true;
        ensureDirectory(new File(setup.installDir));
        installation.python = ensurePythonRuntime({
          workspaceRoot: options.workspaceRoot,
          pythonPath: options.pythonPath,
          pythonInstallDir: options.pythonInstallDir,
          pythonArchiveUrl: options.pythonArchiveUrl,
          pythonArchiveSha256: options.pythonArchiveSha256,
          pythonAssetUrlPrefix: options.pythonAssetUrlPrefix,
          pythonMirrorBaseUrl: options.pythonMirrorBaseUrl,
          pythonVersion: options.pythonVersion,
          pythonBuildTag: options.pythonBuildTag,
          pythonPlatform: options.pythonPlatform,
          pythonArchiveFlavor: options.pythonArchiveFlavor,
          allowPythonDownload: typeof options.allowPythonDownload === "undefined" ? true : options.allowPythonDownload,
          forcePythonInstall: options.forcePythonInstall,
          workspaceInstallFirst: workspaceFirst
        });
        var basePython = installation.python && installation.python.python ? installation.python.python : null;
        if (!basePython || !basePython.found) {
          throw new Error("Managed Python is required to install mistral-vibe");
        }
        if (workspaceFirst && !commandPathStartsWith(basePython, installation.python.runtime.installDir)) {
          throw new Error("Python setup did not select the managed workspace runtime");
        }
        var venvExists = new File(setup.venvDir).exists();
        var venvManaged = !venvExists || !workspaceFirst || commandPathStartsWith({
          path: parseTomlValue(readTextFile(new File(setup.venvDir, "pyvenv.cfg")), "home")
        }, installation.python.runtime.installDir);
        if (!venvExists || !venvManaged) {
          var venvArgs = [basePython.path, "-m", "venv"];
          if (venvExists) {
            venvArgs.push("--clear");
          }
          venvArgs.push(setup.venvDir);
          runInstallStep(venvArgs, 120000, "Vibe virtual environment creation");
        }
        var venvPython = venvBinPath(setup.venvDir, "python");
        runInstallStep([venvPython, "-m", "pip", "install", "--upgrade", "pip"], 180000, "Vibe pip bootstrap", "https://pypi.org");
        runInstallStep([venvPython, "-m", "pip", "install", "--upgrade", managedVibePackageRequirement()], 600000, "Vibe runtime installation", "https://pypi.org");

        setup = detectRuntime(options);
        var managedVibeReady = commandPathStartsWith(setup.vibe, setup.venvDir) && commandPathStartsWith(setup.vibeAcp, setup.venvDir);
        if (!managedVibeReady) {
          throw new Error("Vibe installation completed without runnable managed vibe and vibe-acp commands in " + setup.venvDir);
        }
        installation.installed = true;
      }
    } catch (e) {
      messages.push(String(e));
      setup = detectSetup();
      if (!workspaceFirst && setup.vibe.found && setup.vibeAcp.found && !forceVibeInstall) {
        messages.push("Workspace Vibe install failed; using user PATH fallback.");
        installation.error = String(e);
        var fallbackSkills = installAgentSkills(options, "vibe", setup.vibeHome);
        if (fallbackSkills.message) {
          messages.push(fallbackSkills.message);
        }
        if (fallbackSkills.error) {
          messages.push(fallbackSkills.error);
        }
        var fallbackAuthentication = inspectVibeAuthentication(setup.vibeHome, profile, options);
        var fallbackReady = fallbackAuthentication.configured === true && fallbackSkills.ok !== false;
        if (!fallbackReady) {
          messages.push(fallbackAuthentication.configured === true
            ? "Vibe skill configuration is required before start."
            : vibeAuthenticationRequiredMessage(profile));
        }
        return {
          ok: fallbackReady,
          status: fallbackReady ? "ready" : (fallbackSkills.ok === false ? "configuration_error" : "authentication_required"),
          phase: "fallback",
          setup: setup,
          authentication: fallbackAuthentication,
          installation: installation,
          bootstrap: bootstrap,
          skills: fallbackSkills,
          messages: messages,
          timestamp: now()
        };
      }
      return {
        ok: false,
        status: "error",
        phase: "setup",
        error: String(e),
        setup: setup,
        installation: installation,
        bootstrap: bootstrap,
        messages: messages,
        timestamp: now()
      };
    }

    if (installation.installed !== true) {
      setup = detectSetup();
    }
    var runtimeReady = setup.vibe.found && setup.vibeAcp.found && (!workspaceFirst || (
      commandPathStartsWith(setup.vibe, setup.venvDir) && commandPathStartsWith(setup.vibeAcp, setup.venvDir)
    ));
    var authentication = inspectVibeAuthentication(setup.vibeHome, profile, options);
    startupMark("setup/install");
    var skills = installAgentSkills(options, "vibe", setup.vibeHome);
    startupMark("setup/skills");
    var skillsReady = skills.ok !== false;
    var ready = runtimeReady && authentication.configured === true && skillsReady;
    if (runtimeReady && authentication.configured !== true) {
      messages.push(vibeAuthenticationRequiredMessage(profile));
    }
    if (!skillsReady) {
      messages.push(skills.error || "Vibe skill configuration is required before start.");
    }
    if (!setup.config.selected.valid) {
      messages.push("Selected VIBE_HOME has no valid Convertigo MCP HTTP server config yet");
    }
    if (skills.message) {
      messages.push(skills.message);
    }
    if (skills.error) {
      messages.push(skills.error);
    }
    return {
      ok: ready,
      status: ready ? "ready" : (!skillsReady ? "configuration_error" : (runtimeReady ? "authentication_required" : "missing")),
      setup: setup,
      authentication: authentication,
      installation: installation,
      bootstrap: bootstrap,
      skills: skills,
      messages: messages,
      timestamp: now()
    };
  };

  C8O.agentBridge.pythonSetup = function (options) {
    options = options || {};
    var installOption = typeof options.install !== "undefined" ? options.install : options.installPython;
    var install = boolValue(installOption, false);
    var messages = [];
    try {
      var before = detectPythonRuntime(options, "");
      var installation = {
        attempted: false,
        installed: false,
        reused: false,
        steps: []
      };
      if (install) {
        installation = ensurePythonRuntime(options);
      }
      var after = detectPythonRuntime(options, "");
      var ready = after.command.found;
      if (!ready && !install) {
        messages.push("Python is missing. Call with install=true to install a workspace-local runtime.");
      }
      return {
        ok: ready,
        status: ready ? "ready" : "missing",
        workspaceRoot: after.workspaceRoot,
        python: after.command,
        pythonRuntime: after.runtime,
        before: before.command,
        installation: installation,
        messages: messages,
        timestamp: now()
      };
    } catch (e) {
      return {
        ok: false,
        status: "error",
        phase: "python_setup",
        error: String(e),
        setup: detectPythonRuntime(options, ""),
        messages: messages,
        timestamp: now()
      };
    }
  };

  // vibeStart, timed: one line per start in agents/vibe/startup-timings.ndjson (see startupTimer)
  C8O.agentBridge.vibeStart = function (options) {
    var timer = startupTimer("start", {
      handle: trim(options && options.handle),
      conversationId: trim(options && options.conversationId),
      agentProfile: trim(options && (options.agentProfile || options.skillProfile)),
      prewarm: boolValue(options && options.prewarm, false)
    });
    var outer = activeStartupTimer;
    activeStartupTimer = timer;
    var result = null;
    try {
      var handle = trim(options && options.handle);
      var locked = withVibeStartLock(handle, STARTING_GRACE_MILLIS, function () {
        startupMark("start/lock");
        return vibeStartSteps(options);
      });
      result = locked.ran ? locked.value
        : { ok: false, status: "error", phase: "starting", handle: handle, error: "Vibe is still starting this conversation", timestamp: now() };
      return result;
    } finally {
      activeStartupTimer = outer;
      timer.fields.restarted = !!(result && result.status === "started" && trim(options && (options.sessionId || options.externalSessionId)).length);
      writeStartupTimings(timer, trim(options && options.workspaceRoot), result ? trim(result.status) : "exception");
    }
  };

  // The starts of one conversation run one at a time. The No Code panel's prewarm (a background request) and a first
  // message sent at once both found no process for the conversation and each started one: the registry kept the last,
  // and the other vibe-acp ran on outside it, never swept, until the engine stopped (bench 10/12/2026, Bridge b.47). The
  // second start now waits for the first, then finds its process. One lock per handle in the server store, dropped by
  // its last holder; a start of the same handle within a start (the same thread) goes through.
  var VIBE_START_LOCKS_KEY = "lib_ConvertigoAgentBridge.vibeStartLocks.v1";
  var ReentrantLock = Packages.java.util.concurrent.locks.ReentrantLock;

  function vibeStartLocks() {
    var store = getServerStore();
    if (store === null) {
      C8O.agentBridge._vibeStartLocks = C8O.agentBridge._vibeStartLocks || new ConcurrentHashMap();
      return C8O.agentBridge._vibeStartLocks;
    }
    var locks = store.get(VIBE_START_LOCKS_KEY);
    if (locks === null || typeof locks === "undefined") {
      locks = new ConcurrentHashMap();
      store.set(VIBE_START_LOCKS_KEY, locks);
    }
    return locks;
  }

  // {ran: true, value: run()} with the start lock of `handle`; {ran: false} when another start held it past maxMs
  function withVibeStartLock(handle, maxMs, run) {
    if (!trim(handle).length) {
      return { ran: true, value: run() };
    }
    var locks = vibeStartLocks();
    var deadline = now() + maxMs;
    for (;;) {
      var lock = new ReentrantLock();
      var held = locks.putIfAbsent(handle, lock);
      if (held !== null && typeof held !== "undefined") {
        lock = held;
      }
      if (!lock.tryLock(Math.max(0, deadline - now()), TimeUnit.MILLISECONDS)) {
        return { ran: false };
      }
      // its last holder dropped it from the map meanwhile: take the lock the map holds now
      if (!lock.equals(locks.get(handle))) {
        lock.unlock();
        continue;
      }
      try {
        return { ran: true, value: run() };
      } finally {
        if (Number(lock.getHoldCount()) === 1 && !lock.hasQueuedThreads()) {
          locks.remove(handle, lock);
        }
        lock.unlock();
      }
    }
  }

  // false when the entry is still starting after maxMs
  function waitWhileStarting(entry, maxMs) {
    var deadline = now() + maxMs;
    while (entry.status === "starting" && now() < deadline) {
      Thread.sleep(100);
    }
    return entry.status !== "starting";
  }

  // The generation of lib_ConvertigoMCP a new session starts with ("" for a settings probe, which reads models only),
  // waiting while AgentStackInstall replaces it; null when it does not settle in time.
  function vibeMcpGenerationBeforeStart(settingsProbe) {
    if (settingsProbe === true) {
      return "";
    }
    var generation = currentMcpGeneration();
    if (generation.length) {
      return generation;
    }
    generation = waitForStableMcpGeneration(MCP_GENERATION_WAIT_MS);
    startupMark("mcp/wait");
    return generation.length ? generation : null;
  }

  // null when the session kept the lib_ConvertigoMCP it started with. When the MCP changed while Vibe read its tools,
  // the session may have none: it is replaced once, after the MCP settles, by startAgain (vibeStartSteps); a second
  // change, or an MCP that does not settle, answers an error rather than a turn without the Convertigo tools.
  function vibeRestartIfMcpChanged(entry, mcpBefore, options, startAgain) {
    if (entry.settingsProbe === true) {
      return null;
    }
    var mcpAfter = currentMcpGeneration();
    if (mcpAfter === mcpBefore) {
      return null;
    }
    pushEvent(entry, "warning", {
      phase: "mcp/catalog",
      reason: "mcp_changed_while_starting",
      before: mcpBefore,
      after: mcpAfter,
      message: "The Convertigo MCP changed while Vibe started: Vibe starts again to read its tools."
    });
    if (entry.adoptedTurn === true) {
      // a restart in place (restartVibeInPlace): the next start takes this entry's turn and stream again
      entry.restartingInPlace = true;
      entry.status = "restarting";
      stopEntryProcess(entry);
    } else {
      stopEntry(entry, true);
    }
    if (boolValue(options.mcpGenerationRetry, false) || !waitForStableMcpGeneration(MCP_GENERATION_WAIT_MS).length) {
      return { ok: false, status: "error", phase: "mcp/unavailable", handle: trim(entry.handle), error: VIBE_MCP_UPDATING_MESSAGE, timestamp: now() };
    }
    var again = {};
    for (var optionName in options) {
      if (Object.prototype.hasOwnProperty.call(options, optionName)) {
        again[optionName] = options[optionName];
      }
    }
    again.mcpGenerationRetry = true;
    if (entry.adoptedTurn === true) {
      again.restartInPlace = "true";
    }
    startupMark("mcp/restart");
    return startAgain(again);
  }

  function vibeStartSteps(options) {
    var noCodeRefusal = noCodeAgentRefusal(options);
    if (noCodeRefusal !== null) {
      return noCodeRefusal;
    }
    options = optionsWithRequestFallbacks(options || {});
    // per-user keys: no start without the user's key, never on the server key
    var gatewayKeyRefusal = userGatewayKeyRefusal(options, "vibe");
    if (gatewayKeyRefusal !== null) {
      return gatewayKeyRefusal;
    }
    options = withConvertigoSessionModel(options);
    var requestedModel = trim(options.model || options.agentModel);
    var handle = trim(options.handle) || makeHandle("vibe");
    try {
      ensureManagedViewerDebugPort(options);
    } catch (viewerDebugPortError) {
      return { ok: false, status: "error", phase: "viewer_debug_port", error: String(viewerDebugPortError), timestamp: now() };
    }
    if (intValue(options.viewerDebugPort, 0, 0, 65535) >= 1024 && !trim(options.vibeHome).length) {
      options.vibeHomeScope = "conversation";
      options.homeScope = "conversation";
    }
    var registry = getRegistry();
    ensureAgentReaper();
    try {
      sweepIfDue(registry, sweepClock(), 0, {});
    } catch (_ignoreStartSweep) {}
    var existing = registry.get(handle);
    // per-user keys: another user's process (a prewarm included) is never taken, nor restarted with its session
    var ownerRefusal = existing !== null && typeof existing !== "undefined" ? userGatewayKeyOwnerRefusal(existing, options, true) : null;
    if (ownerRefusal !== null) {
      ownerRefusal.handle = handle;
      return ownerRefusal;
    }
    var timeoutMs = intValue(options.requestTimeoutMs, 60000, 1000, 600000);
    // A restart within the running turn (restartVibeInPlace): the old process stops here, without any event, and the
    // new one takes its turn and its event stream (adoptVibeTurn).
    var inPlaceOf = null;
    if (boolValue(options.restartInPlace, false) && existing !== null && typeof existing !== "undefined" && existing.restartingInPlace === true) {
      inPlaceOf = existing;
      existing = null;
      if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
        options.sessionId = trim(inPlaceOf.sessionId);
      }
      inPlaceOf.status = "restarting";
      stopEntryProcess(inPlaceOf);
    }
    // A prewarm never changes a process its conversation already has (a late prewarm call must not reset its model),
    // unless the Convertigo MCP was replaced since it started: it is started again now, not at the user's message.
    // A prewarm asked again for the same conversation (the panel opened again) keeps its spare process from expiring:
    // the user is around, and its next conversation takes it.
    if (boolValue(options.prewarm, false) && existing !== null && typeof existing !== "undefined"
        && (existing.status === "starting" || (processAlive(existing.process) && !vibeMcpGenerationStale(existing)))) {
      if (existing.prewarm === true) {
        existing.lastAccess = now();
      }
      return { ok: true, status: "already_running", handle: handle, state: statusOf(existing), timestamp: now() };
    }
    // The prewarm of this conversation may still be starting its process: wait for it rather than start a second one.
    if (existing !== null && typeof existing !== "undefined" && existing.status === "starting") {
      if (!waitWhileStarting(existing, STARTING_GRACE_MILLIS)) {
        return { ok: false, status: "error", phase: "starting", handle: handle, error: "Vibe is still starting this conversation", timestamp: now() };
      }
      existing = registry.get(handle);
    }
    // A process that lost the Convertigo MCP (noteVibeMcpLost) keeps it lost: it is replaced, alive or not, and the
    // session goes on in the new process, which reads its tools and its MCP token again.
    if (existing !== null && typeof existing !== "undefined" && VIBE_MCP_LOST_RESTARTS[trim(existing.restartReason)] === true) {
      if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
        options.sessionId = trim(existing.sessionId);
      }
      pushEvent(existing, "warning", {
        phase: "vibe/mcp",
        reason: "mcp_lost_restart",
        cause: trim(existing.restartReason),
        detail: existing.restartDetail || null,
        message: "Vibe restarts on this conversation to get the Convertigo MCP back."
      });
      stopEntry(existing, true);
      existing = null;
    }
    // A process that started without its Convertigo tools (convertigoMcpMissing: the probe failed or Vibe said so) is
    // replaced as soon as the MCP answers; while it does not, it is kept and its next prompt waits for the MCP.
    if (existing !== null && typeof existing !== "undefined" && existing.convertigoMcpMissing && existing.turnActive !== true
        && existing.mcpProbeTarget && processAlive(existing.process) && !boolValue(options.prewarm, false)
        && convertigoMcpProbeHttp(existing.mcpProbeTarget, {}).ok === true) {
      if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
        options.sessionId = trim(existing.sessionId);
      }
      pushEvent(existing, "warning", {
        phase: "vibe/mcp",
        reason: "convertigo_mcp_restarted",
        cause: "convertigo_mcp_unavailable_at_start",
        resent: false,
        message: "The Convertigo MCP answers again: Vibe restarts on this conversation to get its tools."
      });
      stopEntry(existing, true);
      existing = null;
    }
    if (existing !== null && typeof existing !== "undefined" && processAlive(existing.process)) {
      var requestedMcpTokenFingerprint = mcpBearerTokenFingerprint(options);
      var requestedPlaywrightCdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
      var activePlaywrightCdpEndpoint = trim(existing.playwrightCdpEndpoint || existing.viewerCdpEndpoint);
      var viewerChanged = requestedPlaywrightCdpEndpoint.length && activePlaywrightCdpEndpoint !== requestedPlaywrightCdpEndpoint;
      var revealChanged = (existing.convertigoRevealMode === true) !== revealModeEnabled(options, null);
      // What the Convertigo MCP lists for this user (the Assistant's key: its report tool comes and goes with the
      // user's consent to send feedback). Vibe reads the tool list once, when its process starts.
      var requestedCatalogKey = trim(options.mcpCatalogKey);
      var catalogChanged = requestedCatalogKey.length > 0 && (trim(existing.mcpCatalogKey) || "feedback:off") !== requestedCatalogKey;
      // lib_ConvertigoMCP was installed again (or reloaded) since this process started: its tools are those of the
      // replaced MCP, or none when the replacement happened while it started (mcpGenerationProbe).
      var mcpGenerationChanged = vibeMcpGenerationStale(existing);
      // A No Code process started before its config.toml removed the shell and file tools still has them; so does a
      // Studio process started before the Studio went read only, and one started read only lacks them after.
      var toolPolicyChanged = trim(existing.toolPolicy) !== vibeToolPolicy(options);
      // per-user keys: the key lives in the process environment, a new key (renewed, revoked then granted) restarts it
      var requestedGatewayKeyFingerprint = userGatewayKeysOn(options) && runtimeUsesGateway("vibe", options)
        ? userGatewayCredential(options).fingerprint : "";
      var gatewayKeyChanged = trim(existing.gatewayKeyFingerprint) !== requestedGatewayKeyFingerprint;
      // the server's key (agentbridge.gateway.apikey.secret, the key file) changed since this process started
      var serverKeyChanged = !gatewayKeyChanged && serverGatewayKeyChanged(existing, "vibe", options);
      if (requestedMcpTokenFingerprint.length
          && trim(existing.mcpBearerTokenFingerprint) !== requestedMcpTokenFingerprint) {
        pushEvent(existing, "warning", {
          phase: "mcp/auth",
          message: "Vibe must restart to renew its managed Convertigo MCP authorization."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (gatewayKeyChanged || serverKeyChanged) {
        if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
          options.sessionId = trim(existing.sessionId);
        }
        pushEvent(existing, "warning", {
          phase: "gateway/key",
          reason: "gateway_key_changed",
          message: serverKeyChanged ? "Vibe restarts on this conversation with the current Tigo key of the server."
            : "Vibe restarts on this conversation with the current Tigo key of its user."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (viewerChanged) {
        pushEvent(existing, "warning", {
          phase: "viewer",
          reason: "playwright_endpoint_changed",
          message: "Vibe must restart to refresh the managed Playwright MCP viewer endpoint.",
          previousEndpoint: activePlaywrightCdpEndpoint,
          requestedEndpoint: requestedPlaywrightCdpEndpoint
        });
        stopEntry(existing, true);
        existing = null;
      } else if (vibeRuntimeCatalogNeedsRestart(existing, requestedModel)) {
        // Managed config changes or a model absent from the ACP catalog require a new process.
        // Reuse the session when supported; no runtime download/install is required.
        if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
          options.sessionId = trim(existing.sessionId);
        }
        pushEvent(existing, "warning", {
          phase: "session/config",
          reason: "model_catalog_changed",
          message: "Vibe must restart to apply the updated runtime configuration or model capabilities."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (toolPolicyChanged) {
        if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
          options.sessionId = trim(existing.sessionId);
        }
        pushEvent(existing, "warning", {
          phase: "session/config",
          reason: "tool_policy_changed",
          message: "Vibe must restart to apply the tools this session may use."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (mcpGenerationChanged) {
        // The session goes on in a new process that reads the tools of the MCP loaded now.
        if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
          options.sessionId = trim(existing.sessionId);
        }
        pushEvent(existing, "warning", {
          phase: "mcp/catalog",
          reason: "mcp_generation_changed",
          previous: trim(existing.mcpGeneration),
          current: currentMcpGeneration(),
          message: "Vibe restarts on this conversation to read the Convertigo MCP installed since it started."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (catalogChanged) {
        // The session goes on in a new process that reads the new tool list.
        if (!trim(options.sessionId || options.externalSessionId || options.vibeSessionId).length) {
          options.sessionId = trim(existing.sessionId);
        }
        pushEvent(existing, "warning", {
          phase: "mcp/catalog",
          reason: "mcp_catalog_changed",
          message: "Vibe must restart to read the updated Convertigo MCP tool list."
        });
        stopEntry(existing, true);
        existing = null;
      } else if (revealChanged) {
        // The reveal request travels as an MCP header in config.toml: restart to apply it.
        pushEvent(existing, "warning", {
          phase: "reveal",
          reason: "reveal_mode_changed",
          message: "Vibe must restart to update Convertigo reveal mode."
        });
        stopEntry(existing, true);
        existing = null;
      }
    }
    if (existing !== null && typeof existing !== "undefined" && processAlive(existing.process)) {
      // a process started unconfined before this server had per-user keys does not go on beside them
      var reuseRefusal = userGatewayKeyIsolationRefusal(options, "vibe",
        { confined: !!(existing.sandbox && existing.sandbox.confined === true), policy: trim(existing.noCodePolicy) });
      if (reuseRefusal !== null) {
        stopEntry(existing, true);
        return reuseRefusal;
      }
      if (existing.prewarm === true && !boolValue(options.prewarm, false)) {
        // the conversation's first message takes its prewarmed process: the conversation's TTL applies from now on
        existing.prewarm = false;
        if (activeStartupTimer !== null) {
          activeStartupTimer.fields.tookPrewarm = true;
        }
      }
      // its prompt follows: a sweep in between must not take this process for an idle one
      existing.lastAccess = now();
      try {
        // not during a turn: Vibe refuses it then, the next prompt applies it (applyDeferredVibeSessionConfig)
        configureOrDeferVibeSession(existing, options, timeoutMs);
      } catch (configureExistingError) {
        pushEvent(existing, "warning", {
          phase: "session/config",
          message: String(configureExistingError)
        });
      }
      rememberEntryGatewayKey(existing, options);
      rememberSessionHandle(handle);
      return {
        ok: true,
        status: "already_running",
        handle: handle,
        providerSettings: existing.providerSettings || null,
        state: statusOf(existing),
        timestamp: now()
      };
    }
    startupMark("existing");
    // The Convertigo MCP this session reads its tools from, never while AgentStackInstall replaces it: a session that
    // starts then keeps no Convertigo tool. A settings probe reads models only.
    var settingsProbe = boolValue(options.settingsProbe, false);
    var mcpBefore = vibeMcpGenerationBeforeStart(settingsProbe);
    if (mcpBefore === null) {
      return { ok: false, status: "error", phase: "mcp/unavailable", handle: handle, error: VIBE_MCP_UPDATING_MESSAGE, timestamp: now() };
    }
    var autoConfigure = boolValue(options.autoConfigure, !trim(options.vibeHome).length);
    var setup = C8O.agentBridge.vibeSetup({
      vibeProfile: resolveVibeProfile(options),
      llmGatewayUrl: options.llmGatewayUrl,
      llmGatewayModel: options.llmGatewayModel,
      llmGatewayThinking: options.llmGatewayThinking,
      workspaceRoot: options.workspaceRoot,
      installDir: options.installDir,
      // the working directory of the process: the temporary folder of the conversation, where Playwright saves a capture
      cwd: options.cwd,
      vibeHome: options.vibeHome,
      vibeHomeScope: options.vibeHomeScope || options.homeScope || options.scope,
      userId: options.userId,
      conversationId: options.conversationId,
      projectId: options.projectId,
      mcpEndpoint: options.mcpEndpoint,
      model: "",
      install: boolValue(options.install, false),
      pythonPath: options.pythonPath,
      pythonInstallDir: options.pythonInstallDir,
      pythonArchiveUrl: options.pythonArchiveUrl,
      pythonArchiveSha256: options.pythonArchiveSha256,
      pythonAssetUrlPrefix: options.pythonAssetUrlPrefix,
      pythonMirrorBaseUrl: options.pythonMirrorBaseUrl,
      pythonVersion: options.pythonVersion,
      pythonBuildTag: options.pythonBuildTag,
      pythonPlatform: options.pythonPlatform,
      pythonArchiveFlavor: options.pythonArchiveFlavor,
      allowPythonDownload: options.allowPythonDownload,
      forcePythonInstall: options.forcePythonInstall,
      mcpBearerToken: options.mcpBearerToken,
      mcpBearerTokenHandle: options.mcpBearerTokenHandle,
      nocodeMcpToken: options.nocodeMcpToken || options.noCodeMcpToken,
      nocodeMcpTokenHandle: options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle,
      agentProfile: options.agentProfile,
      skillProfile: options.skillProfile,
      assistantContext: options.assistantContext,
      editProfile: options.editProfile,
      // the reveal mode of the conversation: the headers of its config.toml and of c8o.json (a change restarts Vibe)
      agentRevealMode: revealModeEnabled(options, null),
      viewerDebugPort: options.viewerDebugPort,
      browserDebugUrl: options.browserDebugUrl,
      browserDevToolsJsonUrl: options.browserDevToolsJsonUrl,
      browserDevToolsWebSocketUrl: options.browserDevToolsWebSocketUrl,
      playwrightCdpEndpoint: options.playwrightCdpEndpoint || options.viewerCdpEndpoint,
      playwrightMcpEndpoint: options.playwrightMcpEndpoint,
      skipPlaywrightInstall: options.skipPlaywrightInstall || options.skipVibePlaywrightInstall,
      configure: autoConfigure,
      startupPresenceOnly: true
    });
    startupMark("setup");
    if (!setup.ok) {
      var authenticationRequired = setup.status === "authentication_required";
      return {
        ok: false,
        status: authenticationRequired ? "authentication_required" : "error",
        phase: "setup",
        error: authenticationRequired ? "Vibe authentication is required before start" : (setup.error || (setup.skills && setup.skills.error) || "Vibe local setup is required before start"),
        setup: setup,
        timestamp: now()
      };
    }

    var env = parseObject(options.env, {});
    var vibeHome = setup.setup.vibeHome;
    if (!trim(options.credentialsPolicy || options.envPolicy).length) {
      options.credentialsPolicy = "vibe-home";
    }
    var credentials = applyCredentialsPolicy(env, options, vibeHome);
    var userGatewayKey = applyUserGatewayKey(env, options, "vibe");
    if (vibeHome.length) {
      env.VIBE_HOME = vibeHome;
    }
    var vibeNodePath = nodeRuntimeSearchPath(options);
    if (vibeNodePath.length && !trim(env.PATH).length) {
      env.PATH = vibeNodePath + String(File.pathSeparator) + String(System.getenv("PATH") || "");
    }
    applyManagedMcpEnvironment(env, options);
    var mcpEndpoint = trim(options.mcpEndpoint) || setup.setup.mcpEndpoint || resolveMcpEndpoint(options);
    // Flow by c8o: its configuration and launcher, written in the home by syncVibeFlowCli
    applyFlowCliEnvironment(env, vibeHome, "vibe", mcpEndpoint, options);
    startupMark("env");
    var cwd = normalizeDirectory(options.cwd, setup.setup.workspaceRoot, setup.setup.workspaceRoot);
    var command = parseCommand(options.command, [setup.setup.vibeAcp.path || "vibe-acp"]);
    // A No Code session works in its own folder; under sandboxed-shell the engine's helper confines vibe-acp to it.
    var noCodeSandbox = null;
    try {
      noCodeSandbox = noCodeSessionSandbox(options, setup.setup, vibeHome);
      if (noCodeSandbox !== null) {
        cwd = noCodeSandbox.cwd;
        env.TMPDIR = noCodeSandbox.tmp;
        if (noCodeSandbox.confined) {
          env.HOME = noCodeSandbox.home;
          env.XDG_CACHE_HOME = noCodeSandbox.cache;
          if (noCodeSandbox.pythonPath.length) {
            env.PYTHONPATH = noCodeSandbox.pythonPath + (trim(env.PYTHONPATH).length ? String(File.pathSeparator) + env.PYTHONPATH : "");
          }
          if (noCodeSandbox.pythonBin.length) {
            env.PATH = noCodeSandbox.pythonBin + String(File.pathSeparator) + (trim(env.PATH) || String(System.getenv("PATH") || ""));
          }
          command = noCodeSandbox.wrap(command);
        }
      }
    } catch (sandboxError) {
      return { ok: false, status: "error", phase: "sandbox", error: String(sandboxError), timestamp: now() };
    }
    var isolationRefusal = userGatewayKeyIsolationRefusal(options, "vibe", noCodeSandbox);
    if (isolationRefusal !== null) {
      return isolationRefusal;
    }
    applyVibePythonHooks(env, noCodeSandbox, isConvertigoGatewayProfile(options));
    applyVibeRuntimeEnvironment(env);
    startupMark("sandbox");
    // The Convertigo MCP this session will read its tools from, probed before Vibe starts: Vibe resolves its servers
    // once, at the start of the session. A start waits a little for it; past that, the process starts marked and its
    // prompt waits for the MCP within the turn (see vibeMcpConnectNotices in agent_bridge_common.js).
    var mcpProbeTarget = convertigoMcpProbeTarget(mcpEndpoint, options);
    var mcpAtStart = null;
    if (mcpProbeTarget !== null) {
      mcpAtStart = convertigoMcpProbeHttp(mcpProbeTarget, {});
      if (!mcpAtStart.ok && !boolValue(options.prewarm, false) && inPlaceOf === null) {
        mcpAtStart = waitForConvertigoMcp(mcpProbeTarget, CONVERTIGO_MCP_START_WAIT_MS, null, null).last;
      }
      startupMark("mcp/probe");
    }
    var noCode = normalizeSkillProfile(options) === "nocode";
    var ttlMillis = intValue(options.ttlSeconds, noCode ? NOCODE_TTL_SECONDS : DEFAULT_TTL_SECONDS, 30, 86400) * 1000;
    var entry = createEntry(handle, "vibe", "acp", command, cwd, env, ttlMillis, setup.setup.home, credentials, requestedModel || setup.setup.model);
    // without an explicit ttlSeconds, a No Code process follows the No Code idle time in force (processLimits)
    entry.noCodeIdleTtl = noCode && !trim(options.ttlSeconds).length;
    // the agent works in the folder of its project; a No Code session in its own folder
    entry.workDir = noCodeSandbox !== null ? cwd : agentWorkingDirectory(options, setup.setup.workspaceRoot);
    // a settings probe (discoverVibeSettings) closes at once and does not count toward the user's limit
    entry.ownerKey = boolValue(options.settingsProbe, false) ? "" : trim(options.userId);
    entry.noCode = noCode;
    // The interactions the panel shows (agent questions, held permissions): an older panel gets the former behaviour.
    var panelInteractions = panelInteractionsOf(options);
    entry.panelQuestions = panelInteractions.questions;
    entry.panelPermissions = panelInteractions.permissions;
    entry.prewarm = boolValue(options.prewarm, false);
    entry.modelConfigRevision = VIBE_MODEL_CONFIG_REVISION;
    entry.vibeHome = vibeHome;
    entry.vibeProfile = resolveVibeProfile(options);
    entry.mcpBearerTokenFingerprint = mcpBearerTokenFingerprint(options);
    entry.mcpLeaseTokenId = managedMcpTokenId(options);
    entry.gatewayKeyFingerprint = userGatewayKey.fingerprint;
    entry.gatewayKeyHandle = userGatewayKey.handle;
    entry.userGatewayKeys = userGatewayKey.on;
    entry.unsetEnv = userGatewayKey.unset;
    rememberEntryGatewayKey(entry, options);
    entry.serverGatewayKeyFingerprint = serverGatewayKeyFingerprint("vibe", options, vibeHome);
    entry.noCodeAccess = noCodeAccessOptions(options);
    entry.workspaceRoot = setup.setup.workspaceRoot;
    entry.convertigoRevealMode = revealModeEnabled(options, null);
    entry.mcpCatalogKey = trim(options.mcpCatalogKey);
    entry.settingsProbe = settingsProbe;
    entry.mcpGeneration = mcpBefore;
    entry.mcpProbeTarget = mcpProbeTarget;
    if (mcpAtStart !== null && mcpAtStart.ok !== true) {
      entry.convertigoMcpMissing = { source: "probe", error: mcpAtStart.code, at: now() };
    }
    // what a restart within a turn starts again with (restartVibeInPlace)
    entry.startOptions = {};
    for (var startOption in options) {
      if (Object.prototype.hasOwnProperty.call(options, startOption) && startOption !== "restartInPlace" && startOption !== "prewarm") {
        entry.startOptions[startOption] = options[startOption];
      }
    }
    if (inPlaceOf !== null) {
      adoptVibeTurn(entry, inPlaceOf);
    }
    entry.toolPolicy = vibeToolPolicy(options);
    entry.noCodePolicy = noCodeSandbox !== null ? noCodeSandbox.policy : noCodeToolPolicyName(options);
    entry.sandbox = agentSessionSandbox(options, "vibe", noCodeSandbox);
    entry.viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    entry.browserDebugUrl = trim(options.browserDebugUrl);
    entry.playwrightCdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
    entry.viewerCdpEndpoint = trim(options.viewerCdpEndpoint || entry.playwrightCdpEndpoint);
    entry.playwrightMcpEnabled = trim(setup.setup.config && setup.setup.config.selected && setup.setup.config.selected.playwrightEndpoint).length > 0;
    // a No Code session folder belongs to its conversation alone: its temporary folder is <folder>/.agent-tmp
    prepareAgentTempDir(entry, trim(options.conversationId) || handle, options, noCodeSandbox !== null);
    registry.put(handle, entry);
    try {
      enforceProcessLimits(registry, entry);
    } catch (_ignoreUserLimit) {}
    startupMark("entry");

    try {
      startProcess(entry, env);
      pushEvent(entry, "system/start", {
        handle: handle,
        command: command,
        cwd: cwd,
        workDir: entry.workDir,
        envKeys: envKeys(env),
        vibeHome: vibeHome,
        model: setup.setup.model,
        home: publicHomeInfo(setup.setup.home),
        credentials: {
          policy: credentials.policy,
          injectedKeys: credentials.injectedKeys,
          sources: credentials.sources
        },
        mcpEndpoint: mcpEndpoint,
        viewerDebugPort: entry.viewerDebugPort,
        playwrightCdpEndpoint: entry.playwrightCdpEndpoint,
        playwrightMcpEnabled: entry.playwrightMcpEnabled === true
      });

      entry.phase = "initialize";
      entry.init = acpRequest(entry, "initialize", {
        protocolVersion: 1,
        clientInfo: {
          name: "lib_ConvertigoAgentBridge",
          version: "0.1.0"
        },
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false
          },
          terminal: false,
          auth: {
            terminal: false
          },
          session: {
            configOptions: {}
          },
          // Vibe enables its ask_user_question tool only for a client that shows forms (elicitation.form).
          elicitation: entry.panelQuestions === true ? { form: {} } : undefined
        }
      }, timeoutMs);
      startupMark("acp/initialize");

      // A conversation whose agent process died (restart, crash, idle sweep) gets its context
      // back when the harness can resume or reload a session (vibeRestoreSession); otherwise, or on failure, a new one
      // starts.
      var previousSessionId = trim(options.sessionId || options.externalSessionId || options.vibeSessionId);
      entry.session = null;
      // the conversation the MCP calls name (X-Convertigo-Conversation-Id): their retryable answers are kept under it
      entry.mcpConversationId = mcpConversationId(options);
      if (previousSessionId.length) {
        var restored = vibeRestoreSession(entry, previousSessionId, entry.workDir, buildMcpServers(mcpEndpoint, options), timeoutMs);
        if (restored !== null) {
          entry.session = restored.session;
          entry.sessionRestored = true;
          entry.sessionRestoreMethod = restored.method;
          pushEvent(entry, "session/restored", {
            sessionId: previousSessionId,
            method: restored.method,
            replayedUpdates: Number(entry.replayedUpdates || 0)
          });
        }
      }
      if (entry.session === null) {
        entry.phase = "session/new";
        entry.session = acpRequest(entry, "session/new", {
          cwd: entry.workDir,
          mcpServers: buildMcpServers(mcpEndpoint, options)
        }, timeoutMs);
      }
      startupMark(entry.sessionRestored !== true ? "acp/session-new"
        : (entry.sessionRestoreMethod === "session/resume" ? "acp/session-resume" : "acp/session-load"));
      entry.sessionId = String(entry.session.sessionId || entry.session.session_id || "");
      var sessionProvider = vibeSettings({
        vibeProfile: resolveVibeProfile(options),
        workspaceRoot: setup.setup.workspaceRoot,
        vibeHome: setup.setup.vibeHome,
        vibeHomeScope: "explicit",
        mcpEndpoint: mcpEndpoint,
        runtimePresenceOnly: true
      });
      updateVibeProviderSettings(entry, entry.session.configOptions || entry.session.config_options || [], sessionProvider);
      startupMark("settings");
      configureVibeSession(entry, options, timeoutMs);
      startupMark("configure");
      // lib_ConvertigoMCP changed while Vibe read its tools: this session may have none. It is replaced once, after
      // the MCP settles; a second change answers an error rather than a turn without the Convertigo tools.
      var mcpChanged = vibeRestartIfMcpChanged(entry, mcpBefore, options, vibeStartSteps);
      if (mcpChanged !== null) {
        return mcpChanged;
      }
      // the Convertigo tools before the first message of a home that has none cached (waitForVibeMcpDescriptor)
      if (!boolValue(options.settingsProbe, false)) {
        entry.phase = "mcp/tools";
        waitForVibeMcpDescriptor(entry, vibeHome, vibeConvertigoMcpServerName(mcpEndpoint, options));
        startupMark("mcp/tools");
      }
      entry.phase = "ready";
      entry.status = "running";
      pushEvent(entry, "acp/session", {
        sessionId: entry.sessionId,
        result: entry.session
      });
      rememberSessionHandle(handle);

      return {
        ok: true,
        status: "started",
        handle: handle,
        sessionId: entry.sessionId,
        cursor: entry.nextIndex,
        providerSettings: entry.providerSettings || null,
        state: statusOf(entry),
        timestamp: now()
      };
    } catch (e) {
      entry.status = "error";
      entry.lastError = String(e);
      entry.closedAt = now();
      if (entry.adoptedTurn === true) {
        // a restart within a turn: the recovery ends the turn with its own message (endVibeTurnWithoutMcp)
        entry.eventsDetached = true;
        stopEntryProcess(entry);
      } else {
        pushEvent(entry, "error", {
          message: String(e),
          phase: entry.phase,
          acpError: e.acpError || null
        });
        stopEntry(entry, false);
      }
      return {
        ok: false,
        status: "error",
        phase: entry.phase,
        error: redactUserGatewayKey(entry, String(e)),
        acpError: redactUserGatewayKey(entry, e.acpError || null),
        handle: handle,
        state: statusOf(entry),
        timestamp: now()
      };
    }
  }

  // How a conversation whose vibe-acp process ended gets its Vibe session back. Vibe 3.2.2 advertises session/resume
  // (agentCapabilities.sessionCapabilities.resume): the session reopens without replaying its history, and the answer
  // carries its modes and configOptions as session/new does. Vibe 3.1 has session/load only, which replays the whole
  // stored history as session/update notifications that the Bridge drops (replayingSession, handleAcpLine): the longer
  // the conversation, the longer its restart. Vibe 3.1.5 answers session/resume with an empty result and does not
  // advertise it, so it is never used there.
  function vibeSessionRestoreMethods(init) {
    var caps = init && init.agentCapabilities ? init.agentCapabilities : {};
    var sessionCaps = caps.sessionCapabilities || caps.session_capabilities || null;
    var methods = [];
    if (sessionCaps && typeof sessionCaps === "object" && sessionCaps.resume && typeof sessionCaps.resume === "object") {
      methods.push("session/resume");
    }
    if (caps.loadSession === true || caps.load_session === true) {
      methods.push("session/load");
    }
    return methods;
  }

  // -32602 "Session not found: <id>": the session is gone (deleted, never saved before its process ended); a new one
  // starts. Another -32602 (invalid parameters) still falls back to session/load.
  var VIBE_SESSION_NOT_FOUND_CODE = -32602;
  var VIBE_SESSION_NOT_FOUND_PATTERN = /Session not found/i;
  // Vibe 3.2.2: "This session is open in another Vibe window. Close it there, then try again." The process the
  // Bridge just stopped can hold the session an instant longer: the same request is sent again for a few seconds.
  var VIBE_SESSION_HELD_CODE = -31011;
  var VIBE_SESSION_HELD_RETRY_MS = 250;
  var VIBE_SESSION_HELD_RETRY_MAX_MS = 8000;

  function vibeAcpErrorCode(error) {
    var acp = error && error.acpError;
    return acp && typeof acp === "object" ? Number(acp.code) : 0;
  }

  // {session, method} when the previous session came back, null when a new one must start. A resume that fails for
  // another reason than an unknown session falls back to session/load, which still brings the context back.
  function vibeRestoreSession(entry, sessionId, cwd, mcpServers, timeoutMs) {
    var methods = vibeSessionRestoreMethods(entry.init);
    for (var i = 0; i < methods.length; i++) {
      var method = methods[i];
      entry.phase = method;
      entry.replayingSession = method === "session/load";
      var started = now();
      try {
        while (true) {
          try {
            var restored = acpRequest(entry, method, { sessionId: sessionId, cwd: cwd, mcpServers: mcpServers }, timeoutMs) || {};
            restored.sessionId = sessionId;
            return { session: restored, method: method };
          } catch (heldError) {
            if (vibeAcpErrorCode(heldError) !== VIBE_SESSION_HELD_CODE || now() - started >= VIBE_SESSION_HELD_RETRY_MAX_MS) {
              throw heldError;
            }
            vibeBusySleep(VIBE_SESSION_HELD_RETRY_MS);
          }
        }
      } catch (restoreError) {
        var notFound = vibeAcpErrorCode(restoreError) === VIBE_SESSION_NOT_FOUND_CODE
          && VIBE_SESSION_NOT_FOUND_PATTERN.test(String(restoreError.acpError.message || ""));
        var next = !notFound && i + 1 < methods.length ? methods[i + 1] : "";
        pushEvent(entry, "warning", {
          phase: method,
          message: "The previous agent session could not be " + (method === "session/resume" ? "resumed" : "reloaded")
            + (next.length ? ", trying " + next : ", starting a new one") + ": " + String(restoreError)
        });
        if (!next.length) {
          return null;
        }
      } finally {
        entry.replayingSession = false;
      }
    }
    return null;
  }

  // Vibe 3.2.2 lets a turn wait 2.5 s for an MCP server it has no cached tools of (_COLD_INTEGRATIONS_WAIT_S of its
  // harness adapter), then runs without them; they join a later turn. Vibe 3.1 waited for the server's discovery. A new
  // Studio conversation has a home of its own, so its first message always starts so: on the bench of 09/12, with an
  // MCP that listed its tools in 4 s or 8 s, the first two messages had no Convertigo tool (1.5 s: they had them).
  // vibeStart waits here, once the session is open (its discovery runs from then on), until Vibe has cached the
  // server's tools (<VIBE_HOME>/logs/mcp-descriptors/unified/v2/<hash>.json, "sourceName"), when the home has no such
  // descriptor of the last 24 h (Vibe's own cache lifetime). With 3.1 the wait only moves the one of the first turn.
  var VIBE_MCP_DESCRIPTOR_TTL_MS = 86400000;
  var VIBE_MCP_DESCRIPTOR_WAIT_MS = 20000;
  var VIBE_MCP_DESCRIPTOR_POLL_MS = 100;
  var VIBE_MCP_DESCRIPTOR_HEAD_CHARS = 4096;
  var vibeMcpDescriptorSleep = function (ms) {
    Thread.sleep(ms);
  };

  // The server whose tools the first message needs: `Convertigo`, or `convertigo-flow` for a Flow-only home, else "".
  function vibeConvertigoMcpServerName(mcpEndpoint, options) {
    if (convertigoMcpSessionServer(mcpEndpoint, options) !== null) {
      return "Convertigo";
    }
    return vibeExpectedFlowMcpUrl(mcpEndpoint, options).length ? VIBE_FLOW_MCP_SERVER_NAME : "";
  }

  // The name of the server a cached descriptor is for, read from the head of the file (its tools come after).
  function vibeMcpDescriptorSourceName(file) {
    var reader = null;
    try {
      reader = new java.io.InputStreamReader(new java.io.FileInputStream(file), "UTF-8");
      var buffer = java.lang.reflect.Array.newInstance(java.lang.Character.TYPE, VIBE_MCP_DESCRIPTOR_HEAD_CHARS);
      var count = reader.read(buffer);
      var head = count > 0 ? String(new java.lang.String(buffer, 0, count)) : "";
      var match = /"sourceName"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(head);
      return match ? match[1] : "";
    } catch (_ignoreDescriptorRead) {
      return "";
    } finally {
      try { if (reader !== null) { reader.close(); } } catch (_ignoreDescriptorClose) {}
    }
  }

  // Whether the home has a descriptor of `name` of the last 24 h. `seen` keeps the file names already read.
  function vibeMcpDescriptorCached(vibeHome, name, seen) {
    try {
      var dir = new File(new File(new File(new File(new File(trim(vibeHome)), "logs"), "mcp-descriptors"), "unified"), "v2");
      var files = dir.isDirectory() ? dir.listFiles() : null;
      for (var i = 0; files !== null && i < files.length; i++) {
        var fileName = String(files[i].getName());
        if (!/\.json$/.test(fileName) || now() - Number(files[i].lastModified()) > VIBE_MCP_DESCRIPTOR_TTL_MS) {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(seen, fileName)) {
          seen[fileName] = vibeMcpDescriptorSourceName(files[i]) === name;
        }
        if (seen[fileName] === true) {
          return true;
        }
      }
    } catch (_ignoreDescriptorDir) {}
    return false;
  }

  // {state: "skipped" | "cached" | "listed" | "timeout" | "exited", ms}. A start whose MCP probe failed is left to the
  // recovery of a missing Convertigo MCP (convertigoMcpMissing).
  function waitForVibeMcpDescriptor(entry, vibeHome, name) {
    if (!trim(name).length || !trim(vibeHome).length || entry.convertigoMcpMissing) {
      return { state: "skipped", ms: 0 };
    }
    var seen = {};
    if (vibeMcpDescriptorCached(vibeHome, name, seen)) {
      return { state: "cached", ms: 0 };
    }
    var started = now();
    while (now() - started < VIBE_MCP_DESCRIPTOR_WAIT_MS) {
      vibeMcpDescriptorSleep(VIBE_MCP_DESCRIPTOR_POLL_MS);
      if (vibeMcpDescriptorCached(vibeHome, name, seen)) {
        return { state: "listed", ms: now() - started };
      }
      if (entry.process && !processAlive(entry.process)) {
        return { state: "exited", ms: now() - started };
      }
    }
    pushEvent(entry, "warning", {
      phase: "vibe/mcp",
      reason: "mcp_tools_not_listed",
      server: name,
      waitedMs: now() - started,
      message: "Vibe had not listed the tools of the " + name + " MCP after " + Math.round((now() - started) / 1000)
        + " s: the first message may start without them."
    });
    return { state: "timeout", ms: now() - started };
  }

  C8O.agentBridge.discoverVibeSettings = function (options, provider) {
    options = options || {};
    provider = provider || {};
    // Per-user Tigo keys and no key of the user's in this read: the probe (a Vibe start) would be refused, so the gateway
    // offer is the catalog (gatewayOfferCatalogWithoutUserKey). A new user without a Vibe home reaches the first start.
    if (typeof userGatewayKeyRefusal === "function" && typeof gatewayOfferCatalogWithoutUserKey === "function"
        && userGatewayKeyRefusal(options, "vibe") !== null) {
      var offerCatalog = gatewayOfferCatalogWithoutUserKey(provider);
      if (offerCatalog !== null) {
        return offerCatalog;
      }
    }
    var setup = provider.setup || {};
    var handle = makeHandle("vibe-settings");
    var started = null;
    try {
      var discoveryProfile = trim(provider.profile) || (typeof resolveVibeProfile === "function" ? resolveVibeProfile(options) : "mistral");
      started = C8O.agentBridge.vibeStart({
        handle: handle,
        vibeProfile: discoveryProfile,
        llmGatewayUrl: options.llmGatewayUrl || (provider.gateway && provider.gateway.url),
        // Only an explicit model pins the offer; the default one must not hide the others.
        llmGatewayModel: options.llmGatewayModel,
        llmGatewayThinking: options.llmGatewayThinking,
        workspaceRoot: trim(options.workspaceRoot || setup.workspaceRoot),
        vibeHome: trim(options.vibeHome || setup.vibeHome),
        vibeHomeScope: trim(options.vibeHome || setup.vibeHome).length ? "explicit" : (options.vibeHomeScope || options.homeScope),
        userId: options.userId,
        conversationId: options.conversationId,
        projectId: options.projectId,
        mcpEndpoint: options.mcpEndpoint,
        model: "",
        reasoningEffort: "",
        mcpBearerToken: options.mcpBearerToken,
        mcpBearerTokenHandle: options.mcpBearerTokenHandle,
        nocodeMcpToken: options.nocodeMcpToken || options.noCodeMcpToken,
        nocodeMcpTokenHandle: options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle,
        gatewayKeyHandle: options.gatewayKeyHandle,
        install: false,
        autoConfigure: true,
        disableViewerDebugPortReservation: true,
        disablePlaywrightMcp: true,
        settingsProbe: true,
        requestTimeoutMs: options.settingsTimeoutMs || options.requestTimeoutMs || 60000
      });
      if (started && started.ok !== false && started.providerSettings) {
        var discovered = started.providerSettings;
        // The ACP catalog only knows models: keep the logical identity and diagnostics.
        ["id", "label", "harness", "profile", "gateway", "identity", "authentication", "runtime", "setup", "skills", "agentProfile", "profileSupported"].forEach(function (key) {
          if (typeof provider[key] !== "undefined" && provider[key] !== null && (key === "id" || key === "label" || key === "harness" || key === "profile" || key === "gateway" || key === "identity" || typeof discovered[key] === "undefined")) {
            discovered[key] = provider[key];
          }
        });
        return applyGatewayOfferToProvider(discovered);
      }
      provider.source = provider.source || {};
      provider.source.discoveryError = started && started.error ? String(started.error) : "Vibe model discovery returned no catalog";
      provider.source.settingsCachedAt = 0;
      return provider;
    } catch (e) {
      provider.source = provider.source || {};
      provider.source.discoveryError = String(e);
      return provider;
    } finally {
      try {
        C8O.agentBridge.vibeClose({ handle: handle });
      } catch (_ignoreVibeSettingsProbeClose) {}
    }
  };

  // A No Code user's images come from the conversation's attachments only: the Assistant stores them under
  // agents/<provider>/users/<user>/conversations/<id>/attachments or agents/attachments/<user>/, while the path in the
  // request comes from the page. Another path (another user's files, the server's) is not read.
  function noCodeAttachmentAllowed(entry, path) {
    try {
      var owner = trim(entry.ownerKey);
      var root = trim(entry.workspaceRoot);
      if (!owner.length || !root.length || !trim(path).length) {
        return false;
      }
      var agents = String(agentsDirectory(root).getCanonicalPath()).replace(/\\/g, "/") + "/";
      var file = String(new File(trim(path)).getCanonicalPath()).replace(/\\/g, "/");
      if (file.indexOf(agents) !== 0) {
        return false;
      }
      var rel = file.substring(agents.length);
      var slug = userPathSlug(owner).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp("^[^/]+/users/" + slug + "/conversations/[^/]+/attachments/[^/]").test(rel)
        || new RegExp("^attachments/" + slug + "/[^/]+/[^/]").test(rel);
    } catch (_ignoreAttachmentCheck) {
      return false;
    }
  }

  // A No Code agent whose model cannot see (GLM through the Convertigo gateway) lost the images its user attached: a
  // paper form, a scan, a mockup. image-describe (lib_ConvertigoMCP: a vision model of the gateway) now describes each
  // of them on the user's own gateway key, and the description goes with the prompt. At most 3 images and 45 s per
  // message, so the prompt still reaches Vibe within the Assistant's wait; the calls count in the conversation's usage.
  var NOCODE_DESCRIBED_IMAGES_MAX = 3;
  var NOCODE_IMAGE_DESCRIBE_BUDGET_MS = 45000;
  var NOCODE_IMAGE_DESCRIBE_MAX_TOKENS = 3000;
  var NOCODE_IMAGE_QUESTION = "Describe this image for an agent that builds forms, applications and Baserow tables from it "
    + "and cannot see it. Transcribe every visible text exactly: titles, labels, field names, options, column headers and "
    + "values. Give the structure: the sections, each field with its apparent type (text, date, number, checkbox, list...), "
    + "the tables with their columns, and the layout. Say what you cannot read instead of guessing.";

  // image-describe of the installed lib_ConvertigoMCP (its request, image checks and usage), or null without it
  function loadImageDescribe() {
    try {
      var manager = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager;
      var project = manager.getOriginalProjectByName(MCP_CATALOG_PROJECT);
      if (project === null || typeof project === "undefined") {
        return null;
      }
      var file = new File(project.getDirFile(), "js/tools_image_describe.js");
      if (!file.isFile()) {
        return null;
      }
      // include is shadowed: the file's include() calls (its MCP siblings) would resolve against this project, where
      // they do not exist, and make the load fail; run() needs none of them
      var api = new Function("C8O", "include", readTextFile(file) + "\nreturn C8O.imageDescribe;")({}, undefined);
      return api && typeof api.run === "function" && typeof api.javaHost === "function" ? api : null;
    } catch (_ignoreImageDescribe) {
      return null;
    }
  }

  // deps (tests): api (image-describe), key (gateway key), record (usage writer)
  function describeImagesForBlindModel(entry, skipped, deps) {
    var report = { text: "", described: [], failed: [] };
    var blind = [];
    for (var i = 0; i < skipped.length; i++) {
      if (skipped[i].reason === "model_without_vision") {
        blind.push(skipped[i]);
      }
    }
    if (entry.noCode !== true || !blind.length) {
      return report;
    }
    deps = deps || {};
    var api = deps.api !== undefined ? deps.api : loadImageDescribe();
    // per-user keys: the user's key only, never the server's
    var key = deps.key !== undefined ? deps.key : (entry.userGatewayKeys === true
      ? userGatewayCredential(entryGatewayKeyOptions(entry, deps.options)).key
      : convertigoGatewayApiKey({ workspaceRoot: entry.workspaceRoot }, entry.vibeHome));
    if (api === null || !trim(key).length) {
      return report;
    }
    // The vision model: agentbridge.gateway.vision_model, else image-describe's own model (Mistral Large 4) when the
    // gateway has it, else the default model when it reads images (gatewaySideModel). None: no call, and the prompt says
    // why the images were not described.
    var vision = deps.vision !== undefined ? deps.vision : gatewaySideModel("vision", { workspaceRoot: entry.workspaceRoot },
      [trim(api.DEFAULT_MODEL) || "mistral/mistral-large-4"]);
    if (vision.off) {
      for (var o = 0; o < blind.length; o++) {
        report.failed.push({ path: blind[o].path, name: String(new File(blind[o].path).getName()), reason: vision.code });
      }
      report.off = vision;
      report.text += "\n\nNote from the Agent Bridge: the attached image(s) could not be described for the active model, which does not read images. "
        + vision.message + " Tell the user that the images were not read; continue with the text of the request.";
      return report;
    }
    var deadline = now() + NOCODE_IMAGE_DESCRIBE_BUDGET_MS;
    var base = api.javaHost();
    var host = {
      readKey: function () { return key; },
      // image-describe asks these when it has them (lib_ConvertigoMCP js/tools_image_describe.js): the gateway it calls,
      // for its messages, and whether a model may get a reasoning level (none with reasoning: false, nor for a model of
      // another gateway that no setting describes)
      gatewayUrl: function () { return convertigoGatewayUrl({}); },
      reasoningAllowed: function (model) {
        var reasoning = gatewayModelSettingValue(model, "reasoning");
        return reasoning === false ? false : (reasoning === true || convertigoGatewayIsDefault({}));
      },
      // the attached file itself, already checked by vibeImageBlocks
      readImageFile: function (pathText) {
        var file = new File(pathText);
        return { bytes: Files.readAllBytes(file.toPath()), path: String(file.getPath()) };
      },
      decodeBase64: base.decodeBase64,
      encodeBase64: base.encodeBase64,
      now: base.now,
      post: function (url, apiKey, body, timeoutMs) {
        // image-describe calls its own gateway constant: the configured gateway (agentbridge.gateway.url) wins
        var gatewayUrl = convertigoGatewayUrl({});
        if (api.GATEWAY_URL && String(url).indexOf(api.GATEWAY_URL) === 0 && gatewayUrl !== String(api.GATEWAY_URL).replace(/\/+$/, "")) {
          url = gatewayUrl + String(url).substring(String(api.GATEWAY_URL).replace(/\/+$/, "").length);
        }
        return base.post(url, apiKey, body, Math.max(1000, Math.min(Number(timeoutMs), deadline - now())));
      }
    };
    var usages = [];
    for (var b = 0; b < blind.length; b++) {
      var name = String(new File(blind[b].path).getName());
      if (b >= NOCODE_DESCRIBED_IMAGES_MAX || now() >= deadline) {
        report.failed.push({ path: blind[b].path, name: name, reason: b >= NOCODE_DESCRIBED_IMAGES_MAX ? "too_many" : "time" });
        continue;
      }
      try {
        var result = api.run({ path: blind[b].path, question: NOCODE_IMAGE_QUESTION, maxTokens: NOCODE_IMAGE_DESCRIBE_MAX_TOKENS, model: vision.model }, host);
        var description = trim(result && result.description);
        if (!description.length) {
          throw new Error(trim(result && result.warning) || "no description");
        }
        if (result.usage) {
          usages.push(result.usage);
        }
        report.described.push({ path: blind[b].path, name: name, model: trim(result.model), description: description, image: result.image || null });
        report.text += "\n\nAttached image \"" + name + "\": you cannot see images, so the Agent Bridge had it described by the vision model `"
          + trim(result.model) + "`" + (result.truncated === true ? " (its description was cut)" : "") + ". The description:\n" + description;
      } catch (describeError) {
        var describeBudget = gatewayBudgetError(String(describeError && describeError.message ? describeError.message : describeError));
        if (describeBudget !== null) {
          // no further call: the budget does not come back, and the gateway's message is not repeated
          report.budget = describeBudget;
          report.failed.push({ path: blind[b].path, name: name, reason: "budget_exceeded" });
          break;
        }
        report.failed.push({ path: blind[b].path, name: name, reason: String(describeError && describeError.message ? describeError.message : describeError) });
      }
    }
    if (usages.length) {
      try {
        (deps.record || recordDescribedImagesUsage)(entry, usages);
      } catch (_ignoreDescribedUsage) {}
    }
    return report;
  }

  // Each described image shows in the turn as an image-describe call, as in the Studio: the Assistant page draws the
  // image (its thumbnail, loaded through AgentWorkspaceImage) with the question and the description.
  function pushDescribedImageEvents(entry, described) {
    for (var d = 0; d < described.described.length; d++) {
      var item = described.described[d];
      var callId = "bridge-image-describe-" + now() + "-" + d;
      var input = { path: item.path, question: NOCODE_IMAGE_QUESTION };
      pushEvent(entry, "tool/start", {
        sessionId: entry.sessionId || "", toolCallId: callId, title: "image-describe", toolName: "image-describe", status: "in_progress",
        update: { sessionUpdate: "tool_call", toolCallId: callId, title: "image-describe", status: "in_progress", rawInput: input }
      });
      pushEvent(entry, "tool/update", {
        sessionId: entry.sessionId || "", toolCallId: callId, title: "image-describe", toolName: "image-describe", status: "completed",
        detail: JSON.stringify({ description: item.description, model: item.model, image: { path: item.path, mimeType: item.image && item.image.mimeType || "", bytes: item.image && item.image.bytes || 0 } }),
        update: { sessionUpdate: "tool_call_update", toolCallId: callId, title: "image-describe", status: "completed", rawInput: input }
      });
    }
  }

  // the calls go beside the session journal, counted with the session by vibeJournalUsage
  function recordDescribedImagesUsage(entry, usages) {
    if (!trim(entry.vibeHome).length || !/^[A-Za-z0-9._-]{1,128}$/.test(trim(entry.sessionId))) {
      return;
    }
    var file = new File(new File(trim(entry.vibeHome), "logs/session/unified/" + trim(entry.sessionId)), VIBE_DESCRIBED_IMAGES_FILE);
    var state = readJsonFile(file) || {};
    var segment = state.segment && typeof state.segment === "object" ? state.segment : emptyVibeJournalSegment();
    var seen = {};
    for (var s = 0; segment.visionCallIds && s < segment.visionCallIds.length; s++) {
      seen[segment.visionCallIds[s]] = true;
    }
    for (var u = 0; u < usages.length; u++) {
      addVisionUsage(segment, usages[u], seen);
    }
    writeJsonFile(file, { version: 1, segment: segment });
  }

  C8O.agentBridge.vibePrompt = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    var entry = getRegistry().get(handle);
    if (entry === null || typeof entry === "undefined") {
      return { ok: false, status: "not_found", handle: handle, error: "Unknown handle", timestamp: now() };
    }
    if (!processAlive(entry.process) || entry.status !== "running") {
      return { ok: false, status: "not_running", handle: handle, state: statusOf(entry), timestamp: now() };
    }
    var noCodeRefusal = noCodeAgentRefusal(entry.noCodeAccess);
    if (noCodeRefusal !== null) {
      noCodeRefusal.handle = handle;
      return noCodeRefusal;
    }
    // per-user keys: a prompt of another user never runs on this process and its user's key
    var promptOwnerRefusal = userGatewayKeyOwnerRefusal(entry, options, false);
    if (promptOwnerRefusal !== null) {
      promptOwnerRefusal.handle = handle;
      return promptOwnerRefusal;
    }
    // per-user keys: the user's key is still there at each prompt (the Assistant drops it with the right), or no prompt
    if (entry.userGatewayKeys === true) {
      var gatewayKeyRefusal = userGatewayKeyRefusal(entryGatewayKeyOptions(entry, options), "vibe");
      if (gatewayKeyRefusal !== null) {
        gatewayKeyRefusal.handle = handle;
        return gatewayKeyRefusal;
      }
      rememberEntryGatewayKey(entry, entryGatewayKeyOptions(entry, options));
    }
    writeStartupTimings(startupTimer("prompt", { handle: handle }), entry.workspaceRoot, "received");
    entry.prewarm = false;

    entry.convertigoRevealMode = revealModeEnabled(options, entry);
    // "ask": the agent's permission requests wait for the panel's answer (permission/request), for this turn.
    entry.permissionMode = trim(options.permissionMode != null ? options.permissionMode : optionOrRequest(options, "permissionMode")).toLowerCase() === "ask" ? "ask" : "auto";
    var promptText = String(options.prompt || "");
    if (!trim(promptText).length) {
      return { ok: false, status: "error", handle: handle, error: "prompt is required", timestamp: now() };
    }
    promptText = withProjectNotesPrompt(promptText, options, entry);
    promptText = withAgentTempDirPrompt(promptText, entry.agentTempDir);
    promptText = withRevealModePrompt(promptText, entry.convertigoRevealMode === true);
    promptText = withStudioAgentBrowserPrompt(promptText, entry.playwrightMcpEnabled === true ? entry.playwrightCdpEndpoint : "");
    var messageId = trim(options.messageId);
    var promptBlocks = [{
      type: "text",
      text: promptText
    }];
    var images = vibeImageBlocks(firstDefinedOption(options, ["images", "imagePaths", "attachments"]) || optionOrRequest(options, "images"), entry.model,
      entry.noCode === true ? function (path) { return noCodeAttachmentAllowed(entry, path); } : null);
    for (var imageIndex = 0; imageIndex < images.blocks.length; imageIndex++) {
      promptBlocks.push(images.blocks[imageIndex]);
    }
    var describeTimer = startupTimer("describe", { handle: handle });
    var described = describeImagesForBlindModel(entry, images.skipped, { options: options });
    if (described.budget) {
      // the budget is used up: the prompt is not sent, the turn ends here with the normalized error
      writeStartupTimings(describeTimer, entry.workspaceRoot, "budget_exceeded");
      return { ok: false, status: "failed", handle: handle, code: described.budget.code, scope: described.budget.scope,
        retryable: false, budget: described.budget, error: GATEWAY_BUDGET_MESSAGE, state: statusOf(entry), timestamp: now() };
    }
    if (described.described.length || described.failed.length) {
      describeTimer.fields.described = described.described.length;
      describeTimer.fields.failed = described.failed.length;
      writeStartupTimings(describeTimer, entry.workspaceRoot, described.failed.length ? "partial" : "described");
      promptBlocks[0].text += described.text;
      images.skipped = images.skipped.filter(function (item) {
        // no vision model on this gateway: described.text already says why, the note below would contradict it
        return !described.described.some(function (done) { return done.path === item.path; })
          && !(described.off && item.reason === "model_without_vision");
      });
    }
    if (images.skipped.length) {
      pushEvent(entry, "warning", {
        phase: "prompt/images",
        message: "Some attached images were not sent to Vibe: " + JSON.stringify(images.skipped),
        skipped: images.skipped,
        provider: "vibe"
      });
      var noVision = images.skipped.filter(function (item) { return item.reason === "model_without_vision"; });
      if (noVision.length) {
        promptBlocks[0].text += "\n\nNote from the Agent Bridge: " + noVision.length + " attached image(s) could not be sent to the active model `"
          + trim(noVision[0].model) + "` because the bridge has no verified image-input support for that model. Explain that the attachment was not transmitted; do not infer that the upstream model itself lacks vision. Continue with the text of the request.";
      }
    }
    var params = {
      sessionId: entry.sessionId,
      prompt: promptBlocks
    };
    if (messageId.length) {
      params.messageId = messageId;
    }
    // Vibe runs one turn at a time and refuses a prompt sent during a turn: it is not sent, and the turn goes on. The
    // check and the start of the turn are one step (claimPromptAdmission): two prompts at once both passed the check.
    var busy = { ok: false, status: "busy", handle: handle, error: "A turn is already running in this conversation", state: statusOf(entry), timestamp: now() };
    if (!claimPromptAdmission(entry)) {
      return busy;
    }
    try {
      if (entry.turnActive === true) {
        return busy;
      }
      return admitVibePrompt(entry, handle, options, params, messageId, promptBlocks, promptText.length, images.blocks.length, described);
    } finally {
      releasePromptAdmission(entry);
    }
  };

  // The admitted prompt: the turn starts here, Vibe gets it, or the turn waits for its Convertigo MCP first.
  function admitVibePrompt(entry, handle, options, params, messageId, promptBlocks, textLength, imageCount, described) {
    if (entry.convertigoMcpMissing && entry.mcpProbeTarget) {
      return deferVibePromptUntilMcp(entry, handle, messageId, promptBlocks, textLength, imageCount, described);
    }
    // The token of this process ended (its lease is gone): Vibe would get "MCP token expired", then lose its tools.
    if (entry.mcpProbeTarget && managedMcpLeaseEnded(entry)) {
      return deferVibePromptUntilMcp(entry, handle, messageId, promptBlocks, textLength, imageCount, described, "mcp_token_expired");
    }
    // a model or effort asked while a turn ran: applied now, before the turn (configureVibeSession refuses during one)
    applyDeferredVibeSessionConfig(entry);
    // the model of this turn, and a refusal noted since, for the MCP's verifier and image-describe
    publishConversationVisionModel(entry);

    try {
      entry.mcpLostFailures = 0;
      entry.mcpLostCause = "";
      var pending = sendAcpRequest(entry, "session/prompt", params);
      // the message, for a restart of Vibe within this turn (restartVibeInPlace), and for a prompt Vibe refused because
      // it was still closing its previous turn (retryVibeBusyPrompt)
      entry.turnPromptBlocks = promptBlocks;
      entry.turnPromptMessageId = messageId;
      entry.turnPromptParams = params;
      entry.turnBusyRetries = 0;
      entry.turnBusySince = 0;
      entry.turnBusyNoted = false;
      pushEvent(entry, "turn/start", {
        requestId: pending.id,
        messageId: messageId,
        textLength: textLength,
        imageCount: imageCount
      });
      // the turn's events start here: the images described for it come first
      var turnCursor = entry.nextIndex;
      pushDescribedImageEvents(entry, described);
      var wait = boolValue(options.waitForCompletion, false);
      if (wait) {
        var timeoutMs = intValue(options.requestTimeoutMs, 600000, 1000, 3600000);
        var response = waitForPending(entry, pending, timeoutMs, true);
        return {
          ok: true,
          status: "completed",
          handle: handle,
          requestId: pending.id,
          response: redactUserGatewayKey(entry, response),
          cursor: entry.nextIndex,
          state: statusOf(entry),
          timestamp: now()
        };
      }
      return {
        ok: true,
        status: "submitted",
        handle: handle,
        requestId: pending.id,
        cursor: turnCursor,
        state: statusOf(entry),
        timestamp: now()
      };
    } catch (e) {
      entry.lastError = String(e);
      pushEvent(entry, "turn/error", {
        message: String(e),
        acpError: e.acpError || null
      });
      return {
        ok: false,
        status: "error",
        handle: handle,
        error: redactUserGatewayKey(entry, String(e)),
        acpError: redactUserGatewayKey(entry, e.acpError || null),
        state: statusOf(entry),
        timestamp: now()
      };
    }
  }

  // A prompt to a process that started without its Convertigo tools, or whose MCP token ended (cause
  // mcp_token_expired): the turn starts now, without Vibe, waits for the MCP or a new token (progress lines), then Vibe
  // restarts on the same session and gets the message, or the turn ends saying why (beginVibeMcpRecovery).
  function deferVibePromptUntilMcp(entry, handle, messageId, promptBlocks, textLength, imageCount, described, cause) {
    var missing = entry.convertigoMcpMissing || {};
    var tokenExpired = cause === "mcp_token_expired";
    var requestId = "mcp-wait-" + now();
    entry.mcpLostFailures = 0;
    entry.mcpLostCause = "";
    pushEvent(entry, "turn/start", {
      requestId: requestId,
      messageId: messageId,
      textLength: textLength,
      imageCount: imageCount,
      deferred: tokenExpired ? "mcp_token" : "convertigo_mcp"
    });
    entry.turnPromptBlocks = promptBlocks;
    entry.turnPromptMessageId = messageId;
    var turnCursor = entry.nextIndex;
    pushDescribedImageEvents(entry, described);
    if (tokenExpired) {
      requestMcpTokenRenewal(entry, "lease_ended");
      pushEvent(entry, "warning", {
        phase: "mcp/auth",
        reason: "mcp_token_expired",
        source: "lease_ended",
        resume: true,
        message: "The authorization of the Convertigo MCP of this Vibe process expired: the turn waits for a new one from the panel, "
          + "then Vibe restarts on this conversation and gets the message."
      });
    } else {
      pushEvent(entry, "warning", {
        phase: "vibe/mcp",
        reason: "convertigo_mcp_unavailable_at_start",
        source: trim(missing.source) || "probe",
        error: trim(missing.error),
        message: "Vibe started this session without the Convertigo MCP (" + (trim(missing.error) || "no answer")
          + "): the turn waits for the MCP, then Vibe restarts on this conversation."
      });
    }
    beginVibeMcpRecovery(entry, "deferred", tokenExpired ? "mcp_token_expired" : "convertigo_mcp_unavailable_at_start", false);
    return { ok: true, status: "submitted", handle: handle, requestId: requestId, cursor: turnCursor, state: statusOf(entry), timestamp: now() };
  }

  C8O.agentBridge.vibeClose = function (options) {
    options = options || {};
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    var registry = getRegistry();
    var entry = registry.get(handle);
    if (entry === null || typeof entry === "undefined") {
      forgetSessionHandle(handle);
      return { ok: true, status: "not_found", handle: handle, timestamp: now() };
    }
    // An explicit close is the fallback when session/cancel did not finish the turn.
    // Do not wait on another protocol write (session/close) to the same blocked pipe.
    var stateBeforeRemove = statusOf(entry);
    abortVibeMcpRecovery(entry, "closed");
    stopConversationSubagents(entry, "its conversation was closed");
    stopEntry(entry, true);
    return {
      ok: true,
      status: "closed",
      handle: handle,
      state: stateBeforeRemove,
      timestamp: now()
    };
  };

  // Browser login (Mistral AI Studio sign-in) ------------------------------
  //
  // Vibe only exposes its browser sign-in through the interactive onboarding TUI
  // (`vibe --setup`) or through ACP `authenticate`. The bridge drives the same
  // Python service headlessly with the managed venv interpreter: the helper prints
  // the sign-in URL, waits for the browser confirmation, then stores the API key in
  // the user scoped VIBE_HOME `.env` (never in the bridge output).

  var VIBE_LOGIN_SCRIPT_NAME = "c8o_vibe_browser_login.py";
  var VIBE_LOGIN_SCRIPT_VERSION = "3";

  function vibeLoginScriptSource() {
    return [
      "# Generated by lib_ConvertigoAgentBridge (v" + VIBE_LOGIN_SCRIPT_VERSION + "). Do not edit.",
      "# Headless Mistral AI Studio browser sign-in for a managed VIBE_HOME.",
      "import asyncio",
      "import os",
      "import pathlib",
      "import sys",
      "",
      "",
      "def emit(tag, value=''):",
      "    sys.stdout.write(tag + (' ' + str(value) if value != '' else '') + '\\n')",
      "    sys.stdout.flush()",
      "",
      "",
      "def write_env(path, key, value):",
      "    path.parent.mkdir(parents=True, exist_ok=True)",
      "    lines = path.read_text(encoding='utf-8').splitlines() if path.exists() else []",
      "    out = []",
      "    replaced = False",
      "    for line in lines:",
      "        body = line.strip()",
      "        if body.startswith('export '):",
      "            body = body[7:].strip()",
      "        if body.startswith(key + '='):",
      "            if not replaced:",
      "                out.append(key + '=' + value)",
      "                replaced = True",
      "            continue",
      "        out.append(line)",
      "    if not replaced:",
      "        out.append(key + '=' + value)",
      "    tmp = path.with_name(path.name + '.tmp')",
      "    tmp.write_text('\\n'.join(out) + '\\n', encoding='utf-8')",
      "    try:",
      "        os.chmod(tmp, 0o600)",
      "    except OSError:",
      "        pass",
      "    os.replace(tmp, path)",
      "",
      "",
      "def main():",
      "    home = os.environ.get('VIBE_HOME', '').strip()",
      "    if not home:",
      "        emit('C8O_LOGIN_ERROR', 'VIBE_HOME is not set')",
      "        return 2",
      "    try:",
      "        from vibe.core.config import DEFAULT_PROVIDERS",
      "        from vibe.setup.auth import BrowserSignInError, BrowserSignInErrorCode, BrowserSignInService, HttpBrowserSignInGateway",
      "    except Exception as exc:",
      "        emit('C8O_LOGIN_ERROR', 'Vibe browser sign-in is not available in this runtime: ' + str(exc))",
      "        return 3",
      "    provider = next((item for item in DEFAULT_PROVIDERS if item.name == 'mistral'), None)",
      "    if provider is None or not provider.supports_browser_sign_in:",
      "        emit('C8O_LOGIN_ERROR', 'The Mistral provider does not support browser sign-in')",
      "        return 3",
      "    env_key = provider.api_key_env_var or 'MISTRAL_API_KEY'",
      "",
      "    async def wait_for_completion(gateway, attempt):",
      "        # Mistral rate-limits the poll endpoint (HTTP 429 after ~1 minute at 3 s);",
      "        # Vibe's own service gives up after 3 consecutive failures, so poll more",
      "        # slowly and back off on failures until the attempt expires.",
      "        from datetime import UTC, datetime",
      "        delay = 5.0",
      "        while datetime.now(UTC) < attempt.expires_at:",
      "            try:",
      "                result = await gateway.poll(attempt.poll_url)",
      "            except BrowserSignInError as exc:",
      "                if exc.code is not BrowserSignInErrorCode.POLL_FAILED:",
      "                    raise",
      "                delay = min(delay * 2, 30.0)",
      "                await asyncio.sleep(delay)",
      "                continue",
      "            delay = 5.0",
      "            if result.status == 'pending':",
      "                await asyncio.sleep(delay)",
      "                continue",
      "            if result.status == 'completed' and result.exchange_token:",
      "                return result.exchange_token",
      "            raise BrowserSignInError('Browser sign-in ' + str(result.status) + ((': ' + result.message) if result.message else '') + '.', code=BrowserSignInErrorCode.UNKNOWN_STATE)",
      "        raise BrowserSignInError('Browser sign-in timed out.', code=BrowserSignInErrorCode.TIMED_OUT)",
      "",
      "    async def run():",
      "        gateway = HttpBrowserSignInGateway(",
      "            browser_base_url=provider.browser_auth_base_url,",
      "            api_base_url=provider.browser_auth_api_base_url,",
      "        )",
      "        service = BrowserSignInService(gateway)",
      "        try:",
      "            attempt = await service.start_attempt()",
      "            emit('C8O_SIGN_IN_URL', attempt.sign_in_url)",
      "            emit('C8O_SIGN_IN_EXPIRES_AT', attempt.expires_at.isoformat())",
      "            if os.environ.get('C8O_VIBE_OPEN_BROWSER') == '1':",
      "                try:",
      "                    import webbrowser",
      "                    emit('C8O_BROWSER_OPENED', str(webbrowser.open(attempt.sign_in_url)))",
      "                except Exception as exc:",
      "                    emit('C8O_BROWSER_OPEN_FAILED', str(exc))",
      "            exchange_token = await wait_for_completion(gateway, attempt)",
      "            return await gateway.exchange(attempt.process_id, exchange_token, attempt.code_verifier)",
      "        finally:",
      "            await service.aclose()",
      "",
      "    try:",
      "        api_key = asyncio.run(run())",
      "    except BrowserSignInError as exc:",
      "        cause = exc.__cause__",
      "        emit('C8O_LOGIN_ERROR', str(exc) + (' (' + type(cause).__name__ + ': ' + str(cause) + ')' if cause is not None else ''))",
      "        return 4",
      "    except Exception as exc:",
      "        emit('C8O_LOGIN_ERROR', type(exc).__name__ + ': ' + str(exc))",
      "        return 4",
      "    if not api_key:",
      "        emit('C8O_LOGIN_ERROR', 'Sign-in completed without an API key')",
      "        return 4",
      "    try:",
      "        write_env(pathlib.Path(home) / '.env', env_key, api_key)",
      "    except OSError as exc:",
      "        emit('C8O_LOGIN_ERROR', 'Unable to store the API key: ' + str(exc))",
      "        return 5",
      "    emit('C8O_LOGIN_COMPLETED', env_key)",
      "    return 0",
      "",
      "",
      "if __name__ == '__main__':",
      "    sys.exit(main())",
      ""
    ].join("\n");
  }

  function ensureVibeLoginScript(installDir) {
    var script = new File(installDir, VIBE_LOGIN_SCRIPT_NAME);
    var source = vibeLoginScriptSource();
    var current = "";
    try { current = script.isFile() ? readTextFile(script) : ""; } catch (_ignoreVibeLoginScriptRead) {}
    if (current !== source) {
      ensureDirectory(script.getParentFile());
      writeTextFile(script, source);
    }
    return filePath(script);
  }

  function vibeLoginOptions(options) {
    options = optionsWithRequestFallbacks(options || {});
    var copy = {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        copy[key] = options[key];
      }
    }
    copy.vibeHome = "";
    copy.agentHome = "";
    copy.vibeHomeScope = "user";
    copy.homeScope = "user";
    copy.userId = trim(options.userId) || contextUserId() || "studio";
    return copy;
  }

  function vibeLoginKey(homePath) {
    return "vibe-login:" + filePath(new File(homePath));
  }

  function vibeAuthenticationRequiredMessage(profile) {
    return profile === "convertigo"
      ? "Convertigo agent key is required. Provide the LiteLLM virtual key (" + CONVERTIGO_LLM_API_KEY_ENV + ") for this Studio user, or set it on the server in the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + "."
      : "Vibe authentication is required. Configure MISTRAL_API_KEY in the Vibe profile.";
  }

  // Convertigo gateway profile: store the per-user virtual key in the user scoped home.
  C8O.agentBridge.vibeGatewayKeyStore = function (options) {
    options = optionsWithRequestFallbacks(options || {});
    if (userGatewayKeysOn(options)) {
      // per-user keys: a key is never written to a home
      return { ok: false, status: "error", code: "user_keys_managed", error: "Tigo keys are managed per user on this server.", timestamp: now() };
    }
    if (configuredGatewayApiKey().set) {
      // the server's symbol replaces a key of a home at its next start: storing one would not last
      return { ok: false, status: "error", code: "server_key_managed",
        error: "The Convertigo agent key of this server is set in the global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + ".", timestamp: now() };
    }
    var key = trim(options.gatewayApiKey);
    if (!key.length) {
      return { ok: false, status: "error", error: "gatewayApiKey is required", timestamp: now() };
    }
    var keyOptions = vibeLoginOptions(withVibeProfile(options, "convertigo"));
    var setup = detectRuntimePresence(keyOptions);
    if (!trim(setup.vibeHome).length) {
      return { ok: false, status: "error", error: setup.home && setup.home.error ? setup.home.error : "Managed VIBE_HOME is not available.", timestamp: now() };
    }
    writeEnvFileValue(new File(setup.vibeHome, ".env"), CONVERTIGO_LLM_API_KEY_ENV, key);
    return {
      ok: true,
      status: "stored",
      home: setup.vibeHome,
      authentication: inspectVibeAuthentication(setup.vibeHome, "convertigo"),
      timestamp: now()
    };
  };

  function vibeLoginRuntime(loginOptions) {
    if (isConvertigoGatewayProfile(loginOptions)) {
      return { ok: false, setup: null, error: "The Convertigo agent mode uses a managed gateway key; browser sign-in does not apply." };
    }
    var setup = detectRuntimePresence(loginOptions);
    var python = setup.python || {};
    if (!python.found || !commandPathStartsWith(python, setup.venvDir)) {
      return { ok: false, setup: setup, error: "Managed Vibe runtime is not available." };
    }
    if (!trim(setup.vibeHome).length) {
      return { ok: false, setup: setup, error: setup.home && setup.home.error ? setup.home.error : "Managed VIBE_HOME is not available." };
    }
    return { ok: true, setup: setup, python: python };
  }

  function publicVibeLogin(entry) {
    var timedOut = expireLoginProcess(entry, AGENT_LOGIN_TIMEOUT_MS);
    var output = loginProcessOutput(entry);
    var alive = processAlive(entry.process);
    var exitCode = loginProcessExitCode(entry, alive);
    var completed = output.indexOf("C8O_LOGIN_COMPLETED") !== -1;
    var urlMatch = output.match(/C8O_SIGN_IN_URL\s+(\S+)/);
    var errorMatch = output.match(/C8O_LOGIN_ERROR\s+([^\n]*)/);
    var authentication = alive ? null : inspectVibeAuthentication(entry.home);
    var authenticated = !alive && completed && authentication !== null && authentication.configured === true;
    var error = "";
    if (!alive && !authenticated) {
      error = timedOut ? "Vibe browser sign-in timed out." : (errorMatch ? trim(errorMatch[1]) : (completed ? "Vibe stored the API key but the managed VIBE_HOME still reports no credentials." : trim(output) || ("Vibe browser sign-in exited with code " + exitCode)));
    }
    return {
      ok: alive || authenticated,
      status: alive ? "waiting_for_login" : (authenticated ? "authenticated" : "error"),
      running: alive,
      authenticated: authenticated,
      home: entry.home,
      verificationUrl: urlMatch ? trim(urlMatch[1]) : "",
      message: alive ? "Waiting for Mistral browser authentication." : (authenticated ? "Vibe authentication completed." : "Vibe authentication did not complete."),
      error: error,
      exitCode: exitCode,
      startedAt: Number(entry.startedAt || 0),
      timestamp: now()
    };
  }

  C8O.agentBridge.vibeLoginStatus = function (options) {
    var loginOptions = vibeLoginOptions(options);
    var runtime = vibeLoginRuntime(loginOptions);
    if (!runtime.ok) {
      return { ok: false, status: "missing", error: runtime.error, timestamp: now() };
    }
    var home = runtime.setup.vibeHome;
    var entry = providerLoginRegistry().get(vibeLoginKey(home));
    if (entry === null || typeof entry === "undefined") {
      var authentication = inspectVibeAuthentication(home);
      return {
        ok: authentication.configured === true,
        status: authentication.configured === true ? "authenticated" : "login_required",
        running: false,
        authenticated: authentication.configured === true,
        authentication: authentication,
        timestamp: now()
      };
    }
    var status = publicVibeLogin(entry);
    if (status.authenticated === true) {
      status.authentication = inspectVibeAuthentication(home);
    }
    return status;
  };

  C8O.agentBridge.vibeLoginStart = function (options) {
    var loginOptions = vibeLoginOptions(options);
    var runtime = vibeLoginRuntime(loginOptions);
    if (!runtime.ok) {
      return { ok: false, status: "missing", error: runtime.error, timestamp: now() };
    }
    var setup = runtime.setup;
    var home = setup.vibeHome;
    ensureDirectory(new File(home));
    var key = vibeLoginKey(home);
    var registry = providerLoginRegistry();
    var existing = registry.get(key);
    if (existing !== null && typeof existing !== "undefined" && processAlive(existing.process)) {
      return publicVibeLogin(existing);
    }
    var authentication = inspectVibeAuthentication(home);
    if (authentication.configured === true && !boolValue(options && options.forceLogin, false)) {
      return {
        ok: true,
        status: "authenticated",
        running: false,
        authenticated: true,
        authentication: authentication,
        timestamp: now()
      };
    }
    var script = ensureVibeLoginScript(setup.installDir);
    var stdoutFile = File.createTempFile("c8o-vibe-login-out-", ".log");
    var stderrFile = File.createTempFile("c8o-vibe-login-err-", ".log");
    var env = {
      VIBE_HOME: home,
      PYTHONUNBUFFERED: "1",
      PYTHONIOENCODING: "utf-8"
    };
    if (isWindows()) {
      // Like Claude Code on Windows, let the helper open the default browser itself;
      // the Assistant still receives the URL and may open it too.
      env.C8O_VIBE_OPEN_BROWSER = "1";
    }
    var nodePath = nodeRuntimeSearchPath(loginOptions);
    if (nodePath.length) {
      env.PATH = nodePath + String(File.pathSeparator) + String(System.getenv("PATH") || "");
    }
    var pb = new ProcessBuilder(toJavaList([runtime.python.path, script]));
    envObjectToMap(pb.environment(), env);
    applyEngineProxyEnvironment(pb.environment(), "https://console.mistral.ai");
    pb.directory(new File(setup.workspaceRoot));
    pb.redirectOutput(stdoutFile);
    pb.redirectError(stderrFile);
    var entry = {
      provider: "vibe",
      process: pb.start(),
      home: home,
      stdoutFile: stdoutFile,
      stderrFile: stderrFile,
      startedAt: now()
    };
    registry.put(key, entry);
    return publicVibeLogin(entry);
  };
