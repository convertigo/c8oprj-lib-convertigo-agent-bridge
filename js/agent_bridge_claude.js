// Claude Code provider implementation.
// Loaded by vibe_agent_bridge.js after agent_bridge_common.js.
//
// Claude Code runs as a resident `claude -p` process that speaks the
// stream-json protocol on stdin/stdout. The managed home is a CLAUDE_CONFIG_DIR
// under <workspaceRoot>/agents/claude, the Convertigo MCP server is declared in
// a generated --mcp-config file whose Authorization header references the
// CONVERTIGO_MCP_TOKEN environment variable, so the bearer token is never
// written to disk.
  var CLAUDE_PACKAGE_NAME = "@anthropic-ai/claude-code";
  var CLAUDE_PROTOCOL = "claude-stream-json";
  var CLAUDE_MCP_CONFIG_FILE = "convertigo-mcp.json";
  var CLAUDE_CREDENTIALS_FILE = ".credentials.json";
  var CLAUDE_STATE_FILE = ".claude.json";
  var CLAUDE_INSTRUCTIONS_FILE = "CLAUDE.md";
  var CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials";
  var CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
  // Compatibility fallback only. The stream-json initialize control reply owns
  // account-specific model names, resolved versions and effort capabilities.
  var CLAUDE_MODEL_CATALOG = [
    { id: "fable", label: "Claude Fable", description: "", defaultReasoning: "", priority: 1 },
    { id: "opus", label: "Claude Opus", description: "", defaultReasoning: "", priority: 2 },
    { id: "sonnet", label: "Claude Sonnet", description: "", defaultReasoning: "", priority: 3 },
    { id: "haiku", label: "Claude Haiku", description: "", defaultReasoning: "", priority: 4 }
  ];

  function claudeInstallDir(options, workspaceRoot) {
    return normalizeDirectory(options.installDir, childPath(filePath(agentsDirectory(workspaceRoot)), "claude"), workspaceRoot);
  }

  function claudeNpmPrefix(installDir) {
    return childPath(installDir, "npm");
  }

  function claudeLocalBin(installDir) {
    return childPath(childPath(claudeNpmPrefix(installDir), "node_modules/.bin"), scriptCommandName("claude"));
  }

  function claudePackageSpec(options) {
    var name = trim(options.claudePackage || options.packageName) || CLAUDE_PACKAGE_NAME;
    var version = trim(options.claudeVersion || options.packageVersion || options.version) || "latest";
    return version.length ? name + "@" + version : name;
  }

  function defaultClaudeHomePath() {
    return childPath(String(System.getProperty("user.home")), ".claude");
  }

  function effectiveClaudeHomePath(homePath) {
    var home = trim(homePath);
    return home.length ? home : defaultClaudeHomePath();
  }

  function claudeSecureStorageHome(homePath) {
    var home = trim(homePath).replace(/\\/g,"/");
    var scoped = home.match(/^(.*\/users\/[^/]+)\/conversations\/[^/]+\/claude-home\/?$/);
    return scoped ? scoped[1] + "/claude-home" : home;
  }

  function isConversationScopedClaudeHome(value) {
    var text = trim(value).replace(/\\/g, "/");
    return text.indexOf("/conversations/") >= 0 && /\/claude-home\/?$/.test(text);
  }

  function resolveClaudeHome(options, installDir) {
    options = options || {};
    var explicit = trim(options.claudeHome || options.agentHome);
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
    var scope = normalizeCodexHomeScope(options.claudeHomeScope || options.homeScope || options.scope);
    var project = resolveProjectIdOption(options);
    if (scope === "default") {
      return { scope: "default", path: "", explicit: false, userId: "", conversationId: "", projectId: project, error: "" };
    }
    if (scope === "shared") {
      return { scope: "shared", path: childPath(installDir, "claude-home"), explicit: false, userId: "", conversationId: "", projectId: project, error: "" };
    }
    var root = childPath(installDir, "homes");
    var user = trim(options.userId) || contextUserId();
    if (scope === "user") {
      if (!user.length) {
        return { scope: "user", path: "", explicit: false, userId: "", conversationId: "", projectId: project, error: "userId is required for user scoped CLAUDE_CONFIG_DIR" };
      }
      var userBase = childPath(childPath(root, "users"), userPathSlug(user));
      return { scope: "user", path: childPath(userBase, "claude-home"), explicit: false, userId: user, conversationId: "", projectId: project, error: "" };
    }
    var conv = resolveConversationIdOption(options);
    var convBase;
    if (user.length) {
      convBase = childPath(childPath(root, "users"), userPathSlug(user));
      convBase = childPath(childPath(convBase, "conversations"), stableId("conversation", conv));
    } else {
      convBase = childPath(childPath(root, "conversations"), stableId("conversation", conv));
    }
    return { scope: "conversation", path: childPath(convBase, "claude-home"), explicit: false, userId: user, conversationId: conv, projectId: project, error: "" };
  }

  function claudeRuntimeEnv(options, homePath) {
    var env = {};
    options = options || {};
    var path = nodeRuntimeSearchPath(options);
    if (path.length) {
      env.PATH = path + String(File.pathSeparator) + String(System.getenv("PATH") || "");
    }
    if (trim(homePath).length) {
      env.CLAUDE_CONFIG_DIR = trim(homePath);
      // Viewer/MCP config stays conversation-scoped; OAuth refresh belongs to
      // the authenticated user, including the macOS scoped Keychain service.
      env.CLAUDE_SECURESTORAGE_CONFIG_DIR = claudeSecureStorageHome(homePath);
    }
    env.DISABLE_AUTOUPDATER = "1";
    env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE = "1";
    // claude -p has no task tools unless asked: TaskCreate / TaskUpdate feed the Assistant's plan.
    env.CLAUDE_CODE_ENABLE_TODO_TOOLS = "1";
    // Claude Code aborts MCP tool calls after 60 s by default; Convertigo tools such as
    // mobile-builder-open (wait up to 180 s), builds and batches legitimately run longer.
    env.MCP_TOOL_TIMEOUT = String(intValue(options.claudeMcpToolTimeoutMs || options.mcpToolTimeoutMs, 600000, 60000, 3600000));
    env.MCP_TIMEOUT = String(intValue(options.claudeMcpStartupTimeoutMs || options.mcpStartupTimeoutMs, 60000, 10000, 600000));
    // Claude Code compacts near the end of its window by default (about 967k tokens of 1M): a long build then re-sends
    // that much context on every turn. CLAUDE_CODE_AUTO_COMPACT_WINDOW compacts about 33k tokens below the given window
    // (100k minimum); 0 keeps Claude Code's default.
    var compactWindow = intValue(options.claudeAutoCompactWindow, 300000, 0, 2000000);
    if (compactWindow >= 100000) {
      env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(compactWindow);
    }
    applyManagedMcpEnvironment(env, options);
    return env;
  }

  function claudeMcpConfigFile(homePath) {
    return new File(effectiveClaudeHomePath(homePath), CLAUDE_MCP_CONFIG_FILE);
  }

  // One Convertigo server, named by the profile: `convertigo` (Legacy) for a Studio conversation, `convertigo-flow` for a
  // Flow one (claudeFlowFacade, on the Flow endpoint), whose Convertigo tools come through its relay. Both get the same
  // auth and headers; the Flow MCP forwards them to the Legacy one for a relayed tool.
  function buildClaudeMcpConfig(mcpEndpoint, options, homePath) {
    options = options || {};
    var serverName = managedMcpServerName(options);
    var headers = {};
    headers["X-Convertigo-Guidance-Version"] = codexSkillGuidanceVersion(homePath, options);
    // Claude reads images and runs its own sub-agents: the MCP leaves out the tools that would call a gateway model.
    headers["X-Convertigo-Agent-Provider"] = "claude";
    if (usesProtectedConvertigoMcp(mcpEndpoint, options)) {
      headers.Authorization = "Bearer ${" + mcpBearerTokenEnv(options) + "}";
    }
    if (revealModeEnabled(options, null)) {
      headers["X-Convertigo-Reveal-Mode"] = "true";
    }
    headers["X-Convertigo-No-Log"] = "true";
    var viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    if (viewerDebugPort >= 1024) {
      headers["X-Convertigo-Viewer-Debug-Port"] = String(viewerDebugPort);
    }
    // The Tigo conversation, as Vibe and Codex name it: the MCP shows the cards of "Confirmer avant de modifier" in it and
    // records the sub-agent runs under it. Only in a home of this conversation: a shared home serves several.
    if (mcpConversationId(options).length && (isConversationScopedClaudeHome(homePath) || (!trim(homePath).length && viewerDebugPort >= 1024))) {
      headers["X-Convertigo-Conversation-Id"] = mcpConversationId(options);
    }
    var servers = {};
    servers[serverName] = {
      type: "http",
      url: managedMcpTransportEndpoint(mcpEndpoint),
      headers: headers
    };
    // A Studio home with Flow available also reaches the Flow MCP (same token and headers), as Codex does.
    var flowServerName = AGENT_CAPABILITY_PROFILES.flow.mcpServerName;
    if (serverName !== flowServerName && normalizeSkillProfile(options) !== "nocode" && flowCapabilityAvailable()) {
      servers[flowServerName] = {
        type: "http",
        url: managedMcpTransportEndpoint(mcpEndpointForProfile({ mcpEndpoint: mcpEndpoint }, "flow")),
        headers: JSON.parse(JSON.stringify(headers))
      };
    }
    // the yaml profile of a conversation with the Legacy c8o: the server refuses the tools that change a project
    if (claudeLegacyCliMode(options)) {
      servers[serverName].headers[EDIT_PROFILE_HEADER] = "yaml";
    }
    var playwright = claudePlaywrightServer(options);
    if (playwright !== null) {
      servers.playwright = playwright;
    }
    return { mcpServers: typeof addTigoClaudeServers === "function" ? addTigoClaudeServers(servers,options) : servers };
  }

  function claudePlaywrightEnabled(options) {
    options = options || {};
    if (boolValue(options.disablePlaywrightMcp || options.skipPlaywrightMcpConfig, false)) {
      return false;
    }
    if (normalizeSkillProfile(options) === "nocode") {
      return false;
    }
    var endpoint = resolvePlaywrightMcpCdpEndpoint(options);
    if (!endpoint.length) {
      return false;
    }
    if (trim(options.claudeHome || options.agentHome).length) {
      return true;
    }
    var scopeOption = trim(options.claudeHomeScope || options.homeScope || options.scope);
    return !scopeOption.length || normalizeCodexHomeScope(scopeOption) === "conversation";
  }

  // The Playwright MCP server attaches to the Studio JxBrowser viewer through the
  // conversation-scoped CDP endpoint, exactly like the managed Codex home. The
  // package lives in the Claude npm prefix (<installDir>/npm) so no browser is
  // downloaded: PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD stays set.
  function claudePlaywrightServer(options) {
    options = options || {};
    if (!claudePlaywrightEnabled(options)) {
      return null;
    }
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = claudeInstallDir(options, workspaceRoot);
    if (!new File(childPath(childPath(codexNodeModulesPath(installDir), "@playwright/mcp"), "package.json")).isFile()) {
      return null;
    }
    var direct = playwrightMcpDirectLaunch(options, installDir);
    // through the Playwright MCP guard (playwrightMcpGuardedLaunch): browser_wait_for in seconds, at most 30
    var launch = playwrightMcpGuardedLaunch(options, direct !== null ? direct : {
      command: codexPlaywrightMcpCommand(options, installDir),
      args: ["--prefix", codexNpmPrefix(installDir), codexPlaywrightMcpBinaryName(options), "--cdp-endpoint", resolvePlaywrightMcpCdpEndpoint(options), "--shared-browser-context"].concat(playwrightViewerInitArgs(installDir))
    });
    return {
      type: "stdio",
      command: launch.command,
      args: launch.args,
      env: { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" }
    };
  }

  // The names the provider runtime gives the excluded tools of its `playwright` server.
  function claudeExcludedPlaywrightTools() {
    return PLAYWRIGHT_MCP_EXCLUDED_TOOLS.map(function (tool) { return "mcp__playwright__" + tool; });
  }

  // The tools of the provider runtime that write files, while the Studio is read only (studioReadOnly): its shells (a
  // redirection writes; Monitor runs a command), its file writers, and the worktree it would create. --disallowedTools
  // takes them out of the model's tool list, sub-agents included; Read, Glob, Grep and the MCP servers stay. A name the
  // installed version does not know is ignored (PowerShell outside Windows, MultiEdit of older versions).
  var CLAUDE_READ_ONLY_DISALLOWED_TOOLS = ["Bash", "PowerShell", "Monitor", "Edit", "MultiEdit", "Write", "NotebookEdit", "EnterWorktree"];

  // Everything the provider runtime does not offer this process: the excluded Playwright tools when it has the MCP
  // config file (and so a `playwright` server), the file writers and shells while the Studio is read only.
  // The Convertigo agent of a No Code session on a Claude model of the gateway (the Assistant sends convertigoAgent with the
  // model's gateway name, convertigoClaudeRoute): Claude Code takes the place of Vibe, so it takes the engine's No Code
  // policy instead of a Studio session's tools. Its working directory is the workspace (no folder of its own yet), so under
  // every policy but full it runs as mcp-only: the Convertigo MCP, its skills, a to-do list, and reading the files of its
  // skills; no shell, no file writer, no web, no sub-agent, and every other call is refused (--permission-mode dontAsk).
  // A No Code server whose administrators chose the Claude Code agent itself keeps the tools it had: this applies to the
  // Convertigo agent only.
  var CLAUDE_CONFINED_TOOLS = ["Read", "Skill", "TodoWrite"];

  function claudeConvertigoToolPolicy(options) {
    options = options || {};
    if (!boolValue(options.convertigoAgent, false) || normalizeSkillProfile(options) !== "nocode"
        || !claudeGatewayModel(trim(options.model || options.agentModel))) {
      return "";
    }
    return engineNoCodeToolInfo().policy === "full" ? "" : "mcp-only";
  }

  // a path for a permission rule of Claude Code: //absolute/path, with forward slashes
  function claudeRulePath(path) {
    return "//" + String(path).replace(/\\/g, "/").replace(/^\/+/, "");
  }

  // --settings of a confined Claude Code: what it may do without being asked; dontAsk refuses everything else
  function claudeConfinedSettings(entry) {
    var configDir = trim(entry && entry.env && entry.env.CLAUDE_CONFIG_DIR) || trim(entry && entry.claudeConfigDir);
    var allow = ["mcp__" + (trim(entry && entry.mcpServerName) || "convertigo"), "Skill", "TodoWrite"];
    if (configDir.length) {
      allow.push("Read(" + claudeRulePath(configDir) + "/skills/**)");
    }
    return JSON.stringify({ permissions: { allow: allow, defaultMode: "dontAsk" } });
  }

  function claudeDisallowedTools(entry) {
    var tools = trim(entry && entry.mcpConfigFile).length ? claudeExcludedPlaywrightTools() : [];
    return entry && entry.studioReadOnly === true ? tools.concat(CLAUDE_READ_ONLY_DISALLOWED_TOOLS) : tools;
  }

  function writeClaudeMcpConfig(homePath, mcpEndpoint, options) {
    var file = claudeMcpConfigFile(homePath);
    var next = JSON.stringify(buildClaudeMcpConfig(mcpEndpoint, options, homePath), null, 2) + "\n";
    var previous = file.isFile() ? readTextFile(file) : "";
    if (previous === next) {
      return false;
    }
    writeTextFile(file, next);
    return true;
  }

  function inspectClaudeMcpConfig(homePath, options) {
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
      path: "",
      stdout: "",
      stderr: "",
      error: ""
    };
    try {
      var file = claudeMcpConfigFile(homePath);
      result.path = filePath(file);
      if (!file.isFile()) {
        result.error = CLAUDE_MCP_CONFIG_FILE + " not found";
        return result;
      }
      var parsed = parseJsonSafe(readTextFile(file), null);
      var servers = parsed && parsed.mcpServers && typeof parsed.mcpServers === "object" ? parsed.mcpServers : {};
      result.hasLegacy = Object.prototype.hasOwnProperty.call(servers, "convertigo");
      result.hasFlow = Object.prototype.hasOwnProperty.call(servers, "convertigo-flow");
      result.hasManagedServer = Object.prototype.hasOwnProperty.call(servers, capabilityProfile.mcpServerName);
      result.hasConvertigo = result.hasLegacy || result.hasFlow || result.hasManagedServer;
      result.hasPlaywright = Object.prototype.hasOwnProperty.call(servers, "playwright");
      result.ok = result.hasManagedServer;
    } catch (error) {
      result.error = String(error);
    }
    return result;
  }

  function claudeCommandCandidates(options, installDir) {
    var userHome = String(System.getProperty("user.home"));
    return [
      trim(options.claudePath || options.commandPath),
      claudeLocalBin(installDir),
      childPath(childPath(userHome, ".local"), "bin/claude"),
      childPath(childPath(userHome, ".claude"), "local/claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
      "claude"
    ];
  }

  function detectClaudeRuntimePresence(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = claudeInstallDir(options, workspaceRoot);
    var home = resolveClaudeHome(options, installDir);
    var command = firstExistingCommand(claudeCommandCandidates(options, installDir), nodeRuntimeSearchPath(options));
    if (command.found && commandPathStartsWith(command, installDir)) {
      var version = installedNpmPackageVersion(installDir, npmPackageNameFromSpec(claudePackageSpec(options)));
      command.version = version.length ? version + " (Claude Code)" : "";
    }
    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      claudeHome: home.path,
      home: publicHomeInfo(home),
      mcpEndpoint: resolveMcpEndpoint(options),
      claude: command,
      playwright: {
        installed: new File(childPath(childPath(codexNodeModulesPath(installDir), "@playwright/mcp"), "package.json")).isFile()
      },
      mcp: inspectClaudeMcpConfig(home.path, options)
    };
  }

  function detectClaudeRuntime(options) {
    options = options || {};
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = claudeInstallDir(options, workspaceRoot);
    var home = resolveClaudeHome(options, installDir);
    var command = firstWorkingCommand(claudeCommandCandidates(options, installDir), ["--version"], nodeRuntimeSearchPath(options));
    return {
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      claudeHome: home.path,
      home: publicHomeInfo(home),
      mcpEndpoint: resolveMcpEndpoint(options),
      claude: command,
      playwright: detectCodexPlaywrightRuntime(options, installDir),
      mcp: inspectClaudeMcpConfig(home.path, options)
    };
  }

  function compactClaudeSetup(setup) {
    setup = setup || {};
    var mcp = setup.mcp || {};
    return {
      workspaceRoot: String(setup.workspaceRoot || ""),
      installDir: String(setup.installDir || ""),
      claudeHome: String(setup.claudeHome || ""),
      home: setup.home || {},
      mcpEndpoint: String(setup.mcpEndpoint || ""),
      claude: compactCommandStatus(setup.claude),
      playwright: {
        installed: !!(setup.playwright && (setup.playwright.installed === true || setup.playwright.found === true || setup.playwright.packageExists === true)),
        version: String(setup.playwright && setup.playwright.version || "")
      },
      mcp: {
        checked: mcp.checked === true,
        ok: mcp.ok === true,
        hasConvertigo: mcp.hasConvertigo === true,
        hasManagedServer: mcp.hasManagedServer === true,
        managedServerName: String(mcp.managedServerName || ""),
        path: String(mcp.path || ""),
        error: String(mcp.error || "")
      }
    };
  }

  function ensureClaudeRuntime(options) {
    options = options || {};
    var before = detectClaudeRuntime(options);
    var force = boolValue(options.forceClaudeInstall || options.forceInstall || options.force, false);
    var workspaceFirstOption = typeof options.workspaceInstallFirst !== "undefined" ? options.workspaceInstallFirst : options.preferWorkspaceInstall;
    var workspaceFirst = boolValue(typeof workspaceFirstOption === "undefined" ? true : workspaceFirstOption, true);
    var reused = function (attempted, steps) {
      return {
        attempted: attempted,
        installed: false,
        reused: true,
        method: "existing",
        package: "",
        npm: null,
        before: before.claude,
        claude: before.claude,
        steps: steps || [],
        timestamp: now()
      };
    };
    if (before.claude.found && !force && (!workspaceFirst || commandPathStartsWith(before.claude, before.installDir))) {
      var existing = reused(false, []);
      existing.playwright = ensureClaudePlaywrightRuntime(options, before.installDir, before.claude);
      return existing;
    }
    var method = trim(options.claudeInstallMethod || options.installMethod) || "npm";
    if (method !== "npm") {
      throw new Error("Unsupported Claude install method: " + method);
    }
    var lock = acquireFileLock(new File(childPath(before.installDir, "claude-install.lock")), intValue(options.claudeInstallLockTimeoutMs, 600000, 10000, 3600000));
    var steps = [];
    try {
      before = detectClaudeRuntime(options);
      if (before.claude.found && !force && (!workspaceFirst || commandPathStartsWith(before.claude, before.installDir))) {
        return reused(true, steps);
      }
      var fallbackClaude = before.claude.found && !commandPathStartsWith(before.claude, before.installDir) ? before.claude : null;
      try {
        ensureDirectory(new File(before.installDir));
        var npmPrefix = claudeNpmPrefix(before.installDir);
        ensureDirectory(new File(npmPrefix));
        var npmRuntime = ensureNpmRuntime(options);
        var packageSpec = claudePackageSpec(options);
        var installOptions = { codexInstallTimeoutMs: options.claudeInstallTimeoutMs || options.npmInstallTimeoutMs };
        var install = runNpmInstall(npmRuntime.npm, packageSpec, npmPrefix, installOptions);
        steps.push({ action: "npm_install", package: packageSpec, prefix: npmPrefix, result: install });
        if (!install.ok) {
          throw new Error("Unable to install Claude Code with npm: " + (install.stderr || install.stdout || install.error));
        }
        var afterOptions = {};
        for (var key in options) {
          if (Object.prototype.hasOwnProperty.call(options, key)) {
            afterOptions[key] = options[key];
          }
        }
        afterOptions.claudePath = claudeLocalBin(before.installDir);
        var after = detectClaudeRuntime(afterOptions);
        if (!after.claude.found) {
          throw new Error("Claude Code package was installed but no runnable claude executable was found");
        }
        return {
          attempted: true,
          installed: true,
          reused: false,
          method: "npm",
          package: packageSpec,
          npm: npmRuntime,
          before: before.claude,
          claude: after.claude,
          claudePath: after.claude.path,
          playwright: ensureClaudePlaywrightRuntime(options, before.installDir, after.claude),
          steps: steps,
          timestamp: now()
        };
      } catch (installError) {
        if (workspaceFirst && fallbackClaude !== null && !force) {
          return {
            attempted: true,
            installed: false,
            reused: true,
            method: "workspace_install_failed_user_fallback",
            package: claudePackageSpec(options),
            npm: null,
            before: before.claude,
            claude: fallbackClaude,
            claudePath: fallbackClaude.path,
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

  function ensureClaudePlaywrightRuntime(options, installDir, claudeCommand) {
    // Playwright MCP does not depend on the Claude CLI: a user's own claude (outside installDir) gets the
    // browser tools too, from the same npm prefix. Without them a Claude agent has no way to see the app.
    if (!claudeCommand) {
      return { attempted: false, installed: false, reused: false, skipped: true, method: "no_claude", steps: [], timestamp: now() };
    }
    try {
      return ensureCodexPlaywrightRuntime(options, installDir);
    } catch (playwrightError) {
      return { attempted: true, installed: false, reused: false, skipped: false, method: "npm", error: String(playwrightError), steps: [], timestamp: now() };
    }
  }

  function claudeLatestVersion(options, setup) {
    options = options || {};
    var managedPathPrefix = String(setup.installDir || "");
    if (!setup.claude || setup.claude.found !== true) {
      return { checked: false, latestVersion: "", error: "", checkedAt: 0, managedPathPrefix: managedPathPrefix };
    }
    var packageName = npmPackageNameFromSpec(claudePackageSpec(options));
    var cacheKey = "claude:" + packageName;
    if (!boolValue(options.checkUpdates, false)) {
      var cachedLatest = readCachedRuntimeUpdate(cacheKey, setup.workspaceRoot);
      if (cachedLatest !== null) {
        cachedLatest.managedPathPrefix = managedPathPrefix;
        return cachedLatest;
      }
      return { checked: false, latestVersion: "", error: "", checkedAt: 0, managedPathPrefix: managedPathPrefix };
    }
    var latest = cachedRuntimeUpdate(cacheKey, options, setup.workspaceRoot, function () {
      var npmRuntime = detectNpmRuntime(options);
      if (!npmRuntime.npm.found) {
        return { checked: true, latestVersion: "", error: "npm not found" };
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
    latest.managedPathPrefix = managedPathPrefix;
    return latest;
  }

  // Authentication ---------------------------------------------------------

  function emptyClaudeCredentialsState() {
    return { exists: false, expired: false, stale: false, expiresAt: 0, updatedAt: 0, hasRefreshToken: false, method: "" };
  }

  function claudeCredentialsState(file) {
    if (!fileHasContent(file)) {
      return emptyClaudeCredentialsState();
    }
    var parsed = readJsonFile(file) || {};
    var oauth = parsed.claudeAiOauth || parsed.oauth || {};
    var accessToken = trim(oauth.accessToken || oauth.access_token);
    var apiKey = trim(parsed.apiKey || parsed.anthropicApiKey);
    if (!accessToken.length && !apiKey.length) {
      return emptyClaudeCredentialsState();
    }
    var expiresAt = Number(oauth.expiresAt || oauth.expires_at || 0);
    var hasRefreshToken = trim(oauth.refreshToken || oauth.refresh_token).length > 0;
    var outdated = expiresAt > 0 && expiresAt <= now() + 60000;
    return {
      exists: true,
      // Hard expiry: nothing local can revive the session.
      expired: outdated && !hasRefreshToken,
      // A refresh token is only a promise: it may have been revoked server side, so the
      // copy is "stale" and must be re-validated instead of being trusted for ever.
      stale: outdated && hasRefreshToken,
      expiresAt: expiresAt,
      updatedAt: Number(file.lastModified() || 0),
      hasRefreshToken: hasRefreshToken,
      method: accessToken.length ? "oauth" : "api_key"
    };
  }

  function isMacOs() {
    try {
      return String(System.getProperty("os.name") || "").toLowerCase().indexOf("mac") >= 0;
    } catch (_ignoreOsName) {
      return false;
    }
  }

  function readKeychainClaudeCredentials(homePath) {
    if (!isMacOs()) {
      return "";
    }
    try {
      var services = [CLAUDE_KEYCHAIN_SERVICE];
      var secureHome = claudeSecureStorageHome(homePath);
      if (secureHome.length) {
        var normalized = String(Packages.java.text.Normalizer.normalize(secureHome,Packages.java.text.Normalizer.Form.NFC));
        services.unshift(CLAUDE_KEYCHAIN_SERVICE + "-" + hashShort(normalized).substring(0,8));
      }
      for (var i = 0; i < services.length; i++) {
        var probe = runCommand(["/usr/bin/security", "find-generic-password", "-s", services[i], "-w"], { timeoutMs: 8000 });
        if (!probe.ok) { continue; }
        var text = trim(probe.stdout), parsed = parseJsonSafe(text,null);
        if (parsed && typeof parsed === "object") { return text; }
      }
      return "";
    } catch (_ignoreKeychain) {
      return "";
    }
  }

  function claudeCredentialSourceDirs(options, homeDir) {
    options = options || {};
    var sources = [];
    var workspaceRoot = resolveWorkspaceRoot(options);
    var installDir = claudeInstallDir(options, workspaceRoot);
    var userHome = resolveClaudeHome({
      workspaceRoot: workspaceRoot,
      installDir: installDir,
      claudeHomeScope: "user",
      userId: trim(options.userId) || contextUserId()
    }, installDir);
    if (trim(userHome.path).length && filePath(new File(userHome.path)) !== filePath(homeDir)) {
      sources.push(new File(userHome.path));
    }
    sources.push(new File(defaultClaudeHomePath()));
    return sources;
  }

  function newestUsableClaudeCredentialsFile(directories) {
    var selected = null;
    for (var i = 0; directories && i < directories.length; i++) {
      var candidate = new File(directories[i], CLAUDE_CREDENTIALS_FILE);
      var state = claudeCredentialsState(candidate);
      if (!state.exists || state.expired) {
        continue;
      }
      if (selected === null || Number(candidate.lastModified()) > Number(selected.lastModified())) {
        selected = candidate;
      }
    }
    return selected;
  }

  function writeClaudeCredentialsFile(targetDir, text) {
    var target = new File(targetDir, CLAUDE_CREDENTIALS_FILE);
    writeTextFile(target, String(text).replace(/\n*$/, "\n"));
    try {
      target.setReadable(false, false);
      target.setReadable(true, true);
      target.setWritable(false, false);
      target.setWritable(true, true);
    } catch (_ignoreCredentialPermissions) {}
    return target;
  }

  // Identity of a stored session: the tokens and their expiry, whatever the file layout.
  function claudeCredentialsFingerprint(text) {
    var parsed = parseJsonSafe(trim(text), null);
    if (parsed === null || typeof parsed !== "object") {
      return trim(text);
    }
    var oauth = parsed.claudeAiOauth || parsed.oauth || {};
    return [
      trim(oauth.accessToken || oauth.access_token),
      trim(oauth.refreshToken || oauth.refresh_token),
      String(Number(oauth.expiresAt || oauth.expires_at || 0)),
      trim(parsed.apiKey || parsed.anthropicApiKey)
    ].join("|");
  }

  function syncClaudeCredentials(sourceDirs, homeDir, report) {
    var target = new File(homeDir, CLAUDE_CREDENTIALS_FILE);
    var targetState = claudeCredentialsState(target);
    var source = newestUsableClaudeCredentialsFile(sourceDirs);
    // A stale managed user copy must not mask a later workstation sign-in.
    // Compare expiry before timestamps: copying a file changes its mtime but
    // does not make its OAuth session newer.
    var keychain = trim(readKeychainClaudeCredentials(filePath(homeDir)));
    var keychainParsed = parseJsonSafe(keychain,{}), keychainOauth = keychainParsed.claudeAiOauth || keychainParsed.oauth || {};
    var keychainExpiry = Number(keychainOauth.expiresAt || keychainOauth.expires_at || 0);
    if (source !== null && keychainExpiry > Number(claudeCredentialsState(source).expiresAt || 0) && keychainExpiry > Number(targetState.expiresAt || 0)) {
      writeClaudeCredentialsFile(homeDir,keychain);
      report.copied.push(CLAUDE_CREDENTIALS_FILE);report.authenticationSource = "keychain";report.authenticationImported = true;return;
    }
    if (source !== null) {
      syncAgentUserFile(source.getParentFile(), homeDir, CLAUDE_CREDENTIALS_FILE, report, targetState.exists && targetState.expired);
      report.authenticationSource = filePath(source.getParentFile());
      report.authenticationImported = !targetState.exists || targetState.expired;
      return;
    }
    // No readable file source. On macOS `~/.claude/.credentials.json` never exists: the
    // credentials live in the Keychain and the managed copy is only a snapshot. Re-read the
    // Keychain and refresh the copy as soon as it differs, otherwise a rotated or revoked
    // session is kept for ever and the agent keeps declaring itself authenticated.
    if (keychain.length) {
      var current = "";
      try {
        current = fileHasContent(target) ? readTextFile(target) : "";
      } catch (_ignoreCredentialCompare) {
        current = "";
      }
      // Compare the tokens, not the bytes: the CLI rewrites the file in its own layout, so
      // a raw text comparison would copy the very same session over and over.
      if (!targetState.exists || claudeCredentialsFingerprint(current) !== claudeCredentialsFingerprint(keychain)) {
        writeClaudeCredentialsFile(homeDir, keychain);
        report.copied.push(CLAUDE_CREDENTIALS_FILE);
        report.authenticationSource = "keychain";
        report.authenticationImported = true;
        return;
      }
      report.reused.push(CLAUDE_CREDENTIALS_FILE);
      report.authenticationSource = "keychain";
      return;
    }
    if (targetState.exists && !targetState.expired) {
      report.reused.push(CLAUDE_CREDENTIALS_FILE);
    }
  }

  function inspectClaudeAuthentication(homePath) {
    if (environmentHasValue("ANTHROPIC_API_KEY") || environmentHasValue("CLAUDE_CODE_OAUTH_TOKEN")) {
      return authenticationInfo(true, "environment", "");
    }
    var homes = [];
    if (trim(homePath).length) {
      homes.push(new File(trim(homePath)));
    }
    homes.push(new File(defaultClaudeHomePath()));
    var firstExpired = null;
    var seen = {};
    for (var i = 0; i < homes.length; i++) {
      var path = filePath(homes[i]);
      if (seen[path]) {
        continue;
      }
      seen[path] = true;
      var scoped = i === 0 && trim(homePath).length > 0;
      var state = claudeCredentialsState(new File(homes[i], CLAUDE_CREDENTIALS_FILE));
      if (!state.exists) {
        continue;
      }
      if (state.expired) {
        var expired = authenticationInfo(false, "", "claude_login", "expired");
        expired.expiresAt = state.expiresAt;
        expired.home = path;
        if (firstExpired === null) {
          firstExpired = expired;
        }
        continue;
      }
      var info = authenticationInfo(true, scoped ? "scoped_home" : "user_home", "");
      info.home = path;
      info.expiresAt = state.expiresAt;
      info.updatedAt = state.updatedAt;
      if (state.stale === true) {
        // The access token is past its expiry and only a refresh token is left: the CLI may
        // still be able to refresh it, so stay configured, but ask for a real check.
        info.status = "stale";
        info.staleCredentials = true;
      }
      return info;
    }
    if (readKeychainClaudeCredentials(homePath).length) {
      return authenticationInfo(true, "keychain", "");
    }
    return firstExpired !== null ? firstExpired : authenticationInfo(false, "", "claude_login");
  }

  // Authentication probe ---------------------------------------------------
  //
  // Codex has `codex doctor` plus an app-server probe (agent_bridge_common.js) to tell a
  // revoked session from a healthy one. Claude had nothing: `claude auth status` was only
  // run when the credentials file already said "not configured", so a revoked session that
  // still has a refresh token on disk stayed `configured: true` for ever. The probe below
  // is the Claude equivalent: it asks the CLI, caches the answer, and never breaks the
  // settings call when the CLI is missing, slow or answers something unexpected.

  var CLAUDE_AUTH_PROBE_CACHE_KEY = "lib_ConvertigoAgentBridge.claudeAuthProbeCache.v1";
  var CLAUDE_AUTH_PROBE_CACHE_FILE = "claude-auth-checks.json";
  var CLAUDE_AUTH_PROBE_CACHE_MS = 300000;
  // How long a conclusive answer still speaks for its home in a presence-only settings call (no CLI run there).
  var CLAUDE_AUTH_HOME_VERDICT_MS = 86400000;

  // Wordings the Claude CLI and the Anthropic API use when the stored OAuth session cannot
  // be used any more (revoked, refresh refused, signed out elsewhere).
  var CLAUDE_REVOKED_SESSION_PATTERNS = [
    "not logged in",
    "please run /login",
    "please run `claude login`",
    "please log in again",
    "please sign in again",
    "authentication_error",
    "invalid api key",
    "invalid bearer token",
    "oauth token has expired",
    "oauth token expired",
    "oauth token is invalid",
    "oauth token revoked",
    "token has been revoked",
    "refresh token was revoked",
    "refresh token has expired",
    "refresh token not found",
    "refresh token is invalid",
    "invalid refresh token",
    "failed to refresh",
    "could not refresh",
    "unable to refresh",
    "invalid_grant",
    "session has expired",
    "session expired",
    "credentials are invalid",
    "401 unauthorized"
  ];

  function claudeMatchesAny(text, patterns) {
    var lower = String(text || "").toLowerCase();
    if (!lower.length) {
      return false;
    }
    for (var i = 0; i < patterns.length; i++) {
      if (lower.indexOf(patterns[i]) !== -1) {
        return true;
      }
    }
    return false;
  }

  function claudeLooksLikeRevokedSession(text) {
    return claudeMatchesAny(text, CLAUDE_REVOKED_SESSION_PATTERNS);
  }

  // Small local cache, in the spirit of cachedRuntimeUpdate() but kept inside this file so
  // the Claude probe owns its own (much shorter) lifetime. It lives in the engine server
  // store when there is one, so it survives between sequence executions.
  function claudeAuthProbeCacheMap() {
    try {
      var store = getServerStore();
      if (store !== null) {
        var cache = store.get(CLAUDE_AUTH_PROBE_CACHE_KEY);
        if (cache === null || typeof cache === "undefined") {
          cache = new ConcurrentHashMap();
          store.set(CLAUDE_AUTH_PROBE_CACHE_KEY, cache);
        }
        return cache;
      }
    } catch (_ignoreClaudeAuthProbeStore) {}
    if (!C8O.agentBridge._claudeAuthProbeCache) {
      C8O.agentBridge._claudeAuthProbeCache = {};
    }
    return C8O.agentBridge._claudeAuthProbeCache;
  }

  // The engine store does not always survive between sequence executions (that is why the
  // shared runtime cache also has a file), so the probe answer is mirrored in a small JSON
  // file next to the managed agents. Both layers are best effort: any failure just means
  // one more `claude auth status` call.
  function claudeAuthProbeCacheFile(options) {
    try {
      var root = trim(resolveWorkspaceRoot(options || {}));
      return root.length ? new File(filePath(agentsDirectory(root)), CLAUDE_AUTH_PROBE_CACHE_FILE) : null;
    } catch (_ignoreClaudeAuthProbeFile) {
      return null;
    }
  }

  function claudeAuthProbeCacheKey(homePath, commandPath) {
    // Presence-only discovery resolves symlinks; full discovery may keep the
    // Homebrew link. Both must read and refresh the same authentication verdict.
    return "claude-auth:" + hashShort(filePath(new File(trim(commandPath))) + ":" + filePath(new File(effectiveClaudeHomePath(homePath))));
  }

  function claudeAuthProbeFileRead(options, key) {
    try {
      var file = claudeAuthProbeCacheFile(options);
      if (file === null || !fileHasContent(file)) {
        return null;
      }
      var value = readJsonFile(file);
      var stored = value && value.checks ? value.checks[key] : null;
      return stored && typeof stored === "object" ? stored : null;
    } catch (_ignoreClaudeAuthProbeFileRead) {
      return null;
    }
  }

  function claudeAuthProbeFileWrite(options, key, value) {
    var lock = null;
    try {
      var file = claudeAuthProbeCacheFile(options);
      if (file === null) {
        return;
      }
      ensureDirectory(file.getParentFile());
      try {
        lock = acquireFileLock(new File(file.getParentFile(), CLAUDE_AUTH_PROBE_CACHE_FILE + ".lock"), 5000);
      } catch (_ignoreClaudeAuthProbeLock) {
        lock = null;
      }
      var current = readJsonFile(file);
      if (current === null || typeof current !== "object" || typeof current.checks !== "object" || current.checks === null) {
        current = { version: 1, checks: {} };
      }
      var currentTime = now();
      for (var existing in current.checks) {
        if (Object.prototype.hasOwnProperty.call(current.checks, existing) &&
          Math.max(Number(current.checks[existing] && current.checks[existing].nextCheckAt || 0),
            Number(current.checks[existing] && current.checks[existing].keepUntil || 0)) <= currentTime) {
          delete current.checks[existing];
        }
      }
      if (value === null) {
        delete current.checks[key];
      } else {
        current.checks[key] = value;
      }
      writeTextFile(file, JSON.stringify(current));
    } catch (_ignoreClaudeAuthProbeFileWrite) {
    } finally {
      try { if (lock !== null) { lock.release(); } } catch (_ignoreClaudeAuthProbeUnlock) {}
    }
  }

  function claudeAuthProbeCacheRead(cache, key) {
    try {
      var raw = typeof cache.get === "function" ? cache.get(key) : cache[key];
      if (raw === null || typeof raw === "undefined") {
        return null;
      }
      return parseJsonSafe(String(raw), null);
    } catch (_ignoreClaudeAuthProbeRead) {
      return null;
    }
  }

  function claudeAuthProbeCacheWrite(cache, key, value) {
    try {
      var raw = JSON.stringify(value);
      if (typeof cache.put === "function") {
        cache.put(key, raw);
      } else {
        cache[key] = raw;
      }
    } catch (_ignoreClaudeAuthProbeWrite) {}
  }

  function invalidateClaudeAuthenticationProbe(options, homePath, commandPath) {
    var key;
    try {
      key = claudeAuthProbeCacheKey(homePath, commandPath);
    } catch (_ignoreClaudeAuthProbeKey) {
      return;
    }
    try {
      var cache = claudeAuthProbeCacheMap();
      if (typeof cache.remove === "function") {
        cache.remove(key);
      } else {
        delete cache[key];
      }
    } catch (_ignoreClaudeAuthProbeRemove) {}
    // Both layers must be cleared: the persisted verdict can outlive this
    // sequence's server store. Keep other CLI/home cache entries intact.
    claudeAuthProbeFileWrite(options, key, null);
  }

  function claudeCachedAuthenticationProbe(key, options, loader) {
    options = options || {};
    var cacheMs = intValue(options.claudeAuthCheckCacheMs, CLAUDE_AUTH_PROBE_CACHE_MS, 0, 86400000);
    // Only an explicit Claude authentication refresh (a sign-in, or a caller asking for a
    // forced check) bypasses the window: `refreshUpdateCheck` is the runtime/version flag
    // and the settings call sets it routinely, which would defeat the cache entirely.
    var refresh = boolValue(options.refreshClaudeAuthCheck, false);
    var cache = claudeAuthProbeCacheMap();
    var currentTime = now();
    if (!refresh && cacheMs > 0) {
      var cached = claudeAuthProbeCacheRead(cache, key);
      if (cached !== null && Number(cached.nextCheckAt || 0) > currentTime) {
        cached.cached = true;
        return cached;
      }
      var persisted = claudeAuthProbeFileRead(options, key);
      if (persisted !== null && Number(persisted.nextCheckAt || 0) > currentTime) {
        persisted.cached = true;
        claudeAuthProbeCacheWrite(cache, key, persisted);
        return persisted;
      }
    }
    var loaded = loader();
    loaded.checkedAt = currentTime;
    loaded.nextCheckAt = cacheMs > 0 ? currentTime + cacheMs : currentTime;
    loaded.cached = false;
    // Only a conclusive answer is worth caching: a timeout or a missing CLI must be retried.
    if (loaded.conclusive === true && cacheMs > 0) {
      loaded.keepUntil = currentTime + CLAUDE_AUTH_HOME_VERDICT_MS;
      claudeAuthProbeCacheWrite(cache, key, loaded);
      claudeAuthProbeFileWrite(options, key, loaded);
    }
    return loaded;
  }

  function claudeAuthenticationProbe(options, homePath, commandPath) {
    var startedAt = now();
    var result = {
      checked: true,
      conclusive: false,
      valid: false,
      unauthorized: false,
      loggedIn: false,
      authMethod: "",
      reason: "",
      error: "",
      durationMs: 0
    };
    var command = trim(commandPath);
    if (!command.length) {
      result.reason = "cli_missing";
      result.error = "The Claude CLI is not available; authentication was not verified.";
      result.durationMs = now() - startedAt;
      return result;
    }
    var probe = null;
    try {
      probe = runCommand([command, "auth", "status"], {
        timeoutMs: intValue(options && options.claudeAuthCheckTimeoutMs, intValue(options && options.authProbeTimeoutMs, 10000, 1000, 60000), 1000, 60000),
        env: claudeRuntimeEnv(options || {}, homePath)
      });
    } catch (e) {
      result.reason = "probe_failed";
      result.error = String(e);
      result.durationMs = now() - startedAt;
      return result;
    }
    var output = String((probe.stdout || "") + "\n" + (probe.stderr || ""));
    result.exitCode = Number(probe.exitCode);
    if (trim(probe.error) === "timeout") {
      result.reason = "timeout";
      result.error = "The `claude auth status` probe timed out.";
      result.durationMs = now() - startedAt;
      return result;
    }
    var parsed = parseJsonSafe(trim(probe.stdout), null);
    if (parsed && typeof parsed === "object" && typeof parsed.loggedIn !== "undefined") {
      var loggedIn = parsed.loggedIn === true || String(parsed.loggedIn) === "true";
      result.conclusive = true;
      result.loggedIn = loggedIn;
      result.authMethod = trim(parsed.authMethod || parsed.auth_method || "");
      result.valid = loggedIn && !claudeLooksLikeRevokedSession(probe.stderr);
      result.unauthorized = !result.valid;
      result.reason = result.valid ? "logged_in" : "logged_out";
      return finishClaudeAuthenticationProbe(result, startedAt);
    }
    if (claudeLooksLikeRevokedSession(output)) {
      result.conclusive = true;
      result.unauthorized = true;
      result.reason = "revoked";
      result.error = trim(output).substring(0, 400);
      return finishClaudeAuthenticationProbe(result, startedAt);
    }
    if (claudeMatchesAny(output, ["command not found", "no such file or directory", "is not recognized"])) {
      result.reason = "cli_missing";
      result.error = trim(output).substring(0, 400);
      return finishClaudeAuthenticationProbe(result, startedAt);
    }
    result.reason = "unexpected_output";
    result.error = trim(output).substring(0, 400) || ("`claude auth status` exited with " + probe.exitCode);
    return finishClaudeAuthenticationProbe(result, startedAt);
  }

  function finishClaudeAuthenticationProbe(result, startedAt) {
    result.durationMs = now() - startedAt;
    return result;
  }

  function claudeAuthHomeKey(homePath) {
    var home = new File(effectiveClaudeHomePath(homePath));
    try {
      return String(home.getCanonicalPath());
    } catch (_ignoreCanonicalHome) {
      return filePath(home);
    }
  }

  // The last conclusive answer of the CLI for a Claude home, whatever the CLI path that gave it (a presence-only
  // settings call knows no CLI path), while it still speaks for that home; null otherwise.
  function claudeKnownHomeVerdict(options, homePath) {
    var home = claudeAuthHomeKey(homePath);
    var currentTime = now();
    var best = null;
    var consider = function (entry) {
      if (entry && typeof entry === "object" && entry.conclusive === true && trim(entry.home) === home &&
        Number(entry.keepUntil || 0) > currentTime && (best === null || Number(entry.checkedAt || 0) > Number(best.checkedAt || 0))) {
        best = entry;
      }
    };
    try {
      var cache = claudeAuthProbeCacheMap();
      if (typeof cache.keySet === "function") {
        var keys = cache.keySet().toArray();
        for (var i = 0; i < keys.length; i++) {
          consider(claudeAuthProbeCacheRead(cache, String(keys[i])));
        }
      } else {
        for (var key in cache) {
          if (Object.prototype.hasOwnProperty.call(cache, key)) {
            consider(claudeAuthProbeCacheRead(cache, key));
          }
        }
      }
    } catch (_ignoreKnownVerdictMemory) {}
    try {
      var file = claudeAuthProbeCacheFile(options);
      var value = file !== null && fileHasContent(file) ? readJsonFile(file) : null;
      var checks = value && value.checks && typeof value.checks === "object" ? value.checks : {};
      for (var stored in checks) {
        if (Object.prototype.hasOwnProperty.call(checks, stored)) {
          consider(checks[stored]);
        }
      }
    } catch (_ignoreKnownVerdictFile) {}
    return best;
  }

  // A conclusive answer of the CLI applied to what the files and the Keychain say.
  function claudeAuthenticationFromProbe(authentication, probe, checkMethod) {
    authentication.check = probe;
    authentication.checked = true;
    authentication.checkMethod = checkMethod;
    if (probe.unauthorized === true) {
      var revoked = authenticationInfo(false, "", "claude_login", probe.reason === "revoked" ? "revoked" : "expired");
      revoked.home = trim(authentication.home);
      revoked.expiresAt = Number(authentication.expiresAt || 0);
      revoked.updatedAt = Number(authentication.updatedAt || 0);
      revoked.checked = true;
      revoked.checkMethod = checkMethod;
      revoked.check = probe;
      revoked.verifiedByCli = true;
      revoked.message = "The stored Claude session is no longer usable. Sign in again to Claude Code.";
      return revoked;
    }
    if (authentication.configured !== true || trim(authentication.status) === "stale") {
      var verified = authenticationInfo(true, "cli:" + (trim(probe.authMethod) || "unknown"), "");
      verified.home = trim(authentication.home);
      verified.expiresAt = Number(authentication.expiresAt || 0);
      verified.updatedAt = Number(authentication.updatedAt || 0);
      verified.checked = true;
      verified.checkMethod = checkMethod;
      verified.check = probe;
      verified.verifiedByCli = true;
      return verified;
    }
    authentication.verifiedByCli = true;
    return authentication;
  }

  function claudeDoctorAuthentication(options, homePath, commandPath, forceCheck) {
    var authentication = inspectClaudeAuthentication(homePath);
    var command = trim(commandPath);
    if (!command.length) {
      // Presence-only settings call, or no CLI at all. The files and the Keychain also hold the sign-in of the user's
      // own Claude Code (~/.claude, its Keychain entry), which the Claude home of this Studio may not have: the last
      // answer of the CLI for this home wins, so that a presence read and a full read agree (Ready then Needs setup).
      var known = authentication.configured === true && trim(authentication.method) === "environment" ? null : claudeKnownHomeVerdict(options, homePath);
      if (known !== null) {
        known.cached = true;
        return claudeAuthenticationFromProbe(authentication, known, "auth-status-cached");
      }
      authentication.check = { checked: false, reason: "cli_missing" };
      return authentication;
    }
    if (authentication.configured === true && trim(authentication.method) === "environment") {
      // ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN win over the stored session.
      return authentication;
    }
    var probeOptions = {};
    options = options || {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        probeOptions[key] = options[key];
      }
    }
    if (forceCheck === true) {
      probeOptions.refreshClaudeAuthCheck = true;
    }
    // Keep the key on canonical CLI/home paths, not credentials timestamps:
    // `claude auth status` itself refreshes and rewrites the credentials file.
    // Login forces a real check and clears both cache layers after success.
    var probe = null;
    try {
      var cacheKey = claudeAuthProbeCacheKey(homePath, command);
      probe = claudeCachedAuthenticationProbe(cacheKey, probeOptions, function () {
        var answer = claudeAuthenticationProbe(probeOptions, homePath, command);
        if (answer && typeof answer === "object") {
          answer.home = claudeAuthHomeKey(homePath);
        }
        return answer;
      });
    } catch (_ignoreAuthProbe) {
      probe = null;
    }
    if (probe === null) {
      authentication.check = { checked: false, reason: "probe_failed" };
      return authentication;
    }
    if (probe.conclusive !== true) {
      // Missing CLI, timeout or unexpected output: never let the probe break the settings
      // call, fall back to what the credentials say and report why.
      authentication.check = probe;
      authentication.checked = true;
      authentication.checkMethod = "auth-status";
      authentication.checkFallbackReason = trim(probe.reason) || "unknown";
      return authentication;
    }
    return claudeAuthenticationFromProbe(authentication, probe, "auth-status");
  }

  // Browser login ----------------------------------------------------------
  //
  // `claude auth login` opens the Anthropic OAuth page in a browser and waits for the
  // localhost callback. On POSIX hosts the bridge points BROWSER to a tiny script that
  // records the URL instead, so the Studio UI opens it in the user's browser exactly
  // like the Codex flow. On Windows Claude Code opens the default browser itself.

  var CLAUDE_LOGIN_URL_FILE_ENV = "C8O_CLAUDE_LOGIN_URL_FILE";
  var CLAUDE_LOGIN_BROWSER_SCRIPT = "claude-login-browser.sh";

  function claudeLoginOptions(options) {
    options = optionsWithRequestFallbacks(options || {});
    var copy = {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        copy[key] = options[key];
      }
    }
    copy.claudeHome = "";
    copy.agentHome = "";
    copy.claudeHomeScope = "user";
    copy.homeScope = "user";
    copy.userId = trim(options.userId) || contextUserId() || "studio";
    return copy;
  }

  function claudeLoginKey(homePath) {
    return "claude-login:" + filePath(new File(homePath));
  }

  function ensureClaudeLoginBrowserScript(installDir) {
    if (isWindows()) {
      return "";
    }
    var script = new File(installDir, CLAUDE_LOGIN_BROWSER_SCRIPT);
    var source = [
      "#!/bin/sh",
      "# Generated by lib_ConvertigoAgentBridge: records the Claude sign-in URL instead of opening a browser.",
      "if [ -n \"$" + CLAUDE_LOGIN_URL_FILE_ENV + "\" ]; then",
      "  printf '%s\\n' \"$1\" >> \"$" + CLAUDE_LOGIN_URL_FILE_ENV + "\"",
      "fi",
      "exit 0",
      ""
    ].join("\n");
    var current = "";
    try { current = script.isFile() ? readTextFile(script) : ""; } catch (_ignoreClaudeBrowserScriptRead) {}
    if (current !== source) {
      ensureDirectory(script.getParentFile());
      writeTextFile(script, source);
    }
    try { script.setExecutable(true, false); } catch (_ignoreClaudeBrowserScriptExec) {}
    return filePath(script);
  }

  function claudeLoginCapturedUrl(entry) {
    try {
      if (trim(entry.urlFile).length && new File(entry.urlFile).isFile()) {
        var lines = readTextFile(new File(entry.urlFile)).split(/\r?\n/);
        for (var i = lines.length - 1; i >= 0; i--) {
          var line = trim(lines[i]);
          if (line.indexOf("http") === 0) {
            return line;
          }
        }
      }
    } catch (_ignoreClaudeLoginUrl) {}
    return "";
  }

  function publicClaudeLogin(entry, options) {
    var timedOut = expireLoginProcess(entry, AGENT_LOGIN_TIMEOUT_MS);
    var output = loginProcessOutput(entry);
    var alive = processAlive(entry.process);
    var exitCode = loginProcessExitCode(entry, alive);
    var authentication = null;
    if (!alive) {
      if (!entry.authentication) {
        // The CLI is the source of truth once the login process has exited.
        entry.authentication = claudeDoctorAuthentication(options, entry.home, entry.commandPath, true);
        if (entry.authentication.configured === true) {
          invalidateClaudeAuthenticationProbe(options, entry.home, entry.commandPath);
        }
      }
      authentication = entry.authentication;
    }
    var authenticated = authentication !== null && authentication.configured === true;
    var error = "";
    if (!alive && !authenticated) {
      error = timedOut ? "Claude browser sign-in timed out." : (trim(output).length ? trim(output) : ("Claude sign-in exited with code " + exitCode));
    }
    // From a container the browser callback cannot arrive: the page to open is the one that shows a code to paste.
    var container = agentLoginMode() !== "local";
    var manualUrl = loginProcessUrl(output);
    return {
      ok: alive || authenticated,
      status: alive ? "waiting_for_login" : (authenticated ? "authenticated" : "error"),
      running: alive,
      authenticated: authenticated,
      home: entry.home,
      loginMode: container ? "code" : "browser",
      codeRequired: alive && container,
      verificationUrl: container ? manualUrl : claudeLoginCapturedUrl(entry),
      manualUrl: manualUrl,
      message: alive ? (container ? "Sign in on the Claude page, then paste the code it shows." : "Waiting for Claude browser authentication.") : (authenticated ? "Claude authentication completed." : "Claude authentication did not complete."),
      error: error,
      exitCode: exitCode,
      startedAt: Number(entry.startedAt || 0),
      timestamp: now()
    };
  }

  function claudeLoginRuntime(loginOptions) {
    var setup = detectClaudeRuntimePresence(loginOptions);
    if (!setup.claude || setup.claude.found !== true) {
      return { ok: false, setup: setup, error: "Managed Claude Code runtime is not available." };
    }
    if (!trim(setup.claudeHome).length) {
      return { ok: false, setup: setup, error: setup.home && setup.home.error ? setup.home.error : "Managed CLAUDE_CONFIG_DIR is not available." };
    }
    return { ok: true, setup: setup };
  }

  C8O.agentBridge.claudeLoginStatus = function (options) {
    var loginOptions = claudeLoginOptions(options);
    var runtime = claudeLoginRuntime(loginOptions);
    if (!runtime.ok) {
      return { ok: false, status: "missing", error: runtime.error, timestamp: now() };
    }
    var setup = runtime.setup;
    var entry = providerLoginRegistry().get(claudeLoginKey(setup.claudeHome));
    if (entry === null || typeof entry === "undefined") {
      // As the settings read it: the last answer of the CLI for this home, else the files and the Keychain.
      var authentication = claudeDoctorAuthentication(loginOptions, setup.claudeHome, "", false);
      return {
        ok: authentication.configured === true,
        status: authentication.configured === true ? "authenticated" : "login_required",
        running: false,
        authenticated: authentication.configured === true,
        authentication: authentication,
        timestamp: now()
      };
    }
    var status = publicClaudeLogin(entry, loginOptions);
    if (status.authenticated === true) {
      bootstrapClaudeHome(loginOptions, setup.claudeHome, setup.mcpEndpoint);
      status.authentication = claudeDoctorAuthentication(loginOptions, setup.claudeHome, "", false);
    }
    return status;
  };

  C8O.agentBridge.claudeLoginStart = function (options) {
    var loginOptions = claudeLoginOptions(options);
    var runtime = claudeLoginRuntime(loginOptions);
    if (!runtime.ok) {
      return { ok: false, status: "missing", error: runtime.error, timestamp: now() };
    }
    var setup = runtime.setup;
    var loginBootstrap = bootstrapClaudeHome(loginOptions, setup.claudeHome, setup.mcpEndpoint);
    var key = claudeLoginKey(setup.claudeHome);
    var registry = providerLoginRegistry();
    var existing = registry.get(key);
    if (existing !== null && typeof existing !== "undefined" && processAlive(existing.process)) {
      return publicClaudeLogin(existing, loginOptions);
    }
    var authentication = claudeDoctorAuthentication(loginOptions, setup.claudeHome, setup.claude.path, loginBootstrap.authenticationImported === true);
    if (authentication.configured === true && !boolValue(options && options.forceLogin, false)) {
      invalidateClaudeAuthenticationProbe(loginOptions, setup.claudeHome, setup.claude.path);
      return {
        ok: true,
        status: "authenticated",
        running: false,
        authenticated: true,
        authentication: authentication,
        timestamp: now()
      };
    }
    var urlFile = File.createTempFile("c8o-claude-login-url-", ".txt");
    var stdoutFile = File.createTempFile("c8o-claude-login-out-", ".log");
    var stderrFile = File.createTempFile("c8o-claude-login-err-", ".log");
    var env = claudeRuntimeEnv(loginOptions, setup.claudeHome);
    var browserScript = ensureClaudeLoginBrowserScript(setup.installDir);
    if (browserScript.length) {
      env.BROWSER = browserScript;
      env[CLAUDE_LOGIN_URL_FILE_ENV] = filePath(urlFile);
    }
    var pb = new ProcessBuilder(toJavaList([setup.claude.path, "auth", "login"]));
    envObjectToMap(pb.environment(), env);
    applyEngineProxyEnvironment(pb.environment(), "https://claude.com");
    pb.directory(new File(setup.workspaceRoot));
    pb.redirectOutput(stdoutFile);
    pb.redirectError(stderrFile);
    var entry = {
      provider: "claude",
      process: pb.start(),
      home: setup.claudeHome,
      commandPath: setup.claude.path,
      stdoutFile: stdoutFile,
      stderrFile: stderrFile,
      urlFile: filePath(urlFile),
      startedAt: now()
    };
    registry.put(key, entry);
    return publicClaudeLogin(entry, loginOptions);
  };

  // The code the Claude sign-in page shows, pasted by the user: the login process reads it on its standard input.
  C8O.agentBridge.claudeLoginCode = function (options) {
    var loginOptions = claudeLoginOptions(options);
    var runtime = claudeLoginRuntime(loginOptions);
    if (!runtime.ok) {
      return { ok: false, status: "missing", error: runtime.error, timestamp: now() };
    }
    var entry = providerLoginRegistry().get(claudeLoginKey(runtime.setup.claudeHome));
    if (entry === null || typeof entry === "undefined" || !processAlive(entry.process)) {
      return { ok: false, status: "login_required", error: "No Claude sign-in is waiting for a code: start the sign-in again.", timestamp: now() };
    }
    // The page shows code#state: anything else is refused before the CLI, which would wait without a word.
    var code = trim((options && options.loginCode) || requestParameter("loginCode"));
    if (!/^[^#\s]+#[^#\s]+$/.test(code)) {
      return { ok: false, status: "waiting_for_login", codeRequired: true, error: "Paste the whole code the Claude page shows.", timestamp: now() };
    }
    var writeError = writeLoginCode(entry, code);
    if (writeError.length) {
      return { ok: false, status: processAlive(entry.process) ? "waiting_for_login" : "login_required", error: writeError, timestamp: now() };
    }
    try { entry.process.waitFor(20, Packages.java.util.concurrent.TimeUnit.SECONDS); } catch (_ignoreClaudeCodeWait) {}
    return C8O.agentBridge.claudeLoginStatus(options);
  };

  // Managed home -----------------------------------------------------------

  // The directory Claude Code runs in (and Playwright MCP with it): the workspace root unless a cwd is given, as claudeStart does.
  function claudeWorkingDir(options) {
    var root = resolveWorkspaceRoot(options || {});
    return filePath(new File(normalizeDirectory((options || {}).cwd, root, root)));
  }

  function claudePlaywrightOutputDir(options) {
    return claudeWorkingDir(options) + "/.playwright-mcp";
  }

  // The credentials Claude Code reads in its environment (they win over the sign-in of its home)
  var CLAUDE_CREDENTIAL_VARIABLES = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_FOUNDRY_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"];

  // The Legacy c8o of a yaml Studio conversation (legacyCliMode "claude"; the conversation's own options, not a copy for
  // another profile). Claude Code gives its commands its whole environment and cannot keep a variable from them: the
  // process gets no other token than the c8o one (claudeStart), so a process that needs another one in its environment
  // has no c8o: a gateway model (ANTHROPIC_AUTH_TOKEN) or a credential of the Studio's environment. Never for a Flow or
  // No Code conversation, nor one with the MCP connections of Tigo resources (their secrets pass by the environment, under
  // any name).
  function claudeLegacyCliMode(options) {
    var base = options && options.profileBaseOptions || options || {};
    if (normalizeSkillProfile(base) === "nocode" || claudeFlowFacade(base) || claudeGatewayModel(trim(base.model || base.agentModel))) {
      return false;
    }
    var extra = typeof base.env === "string" ? parseJsonSafe(base.env, {}) || {} : base.env && typeof base.env === "object" ? base.env : {};
    for (var i = 0; i < CLAUDE_CREDENTIAL_VARIABLES.length; i++) {
      if (environmentHasValue(CLAUDE_CREDENTIAL_VARIABLES[i]) || trim(extra[CLAUDE_CREDENTIAL_VARIABLES[i]]).length) {
        return false;
      }
    }
    // The start and the setup lease the viewer port on the options, not on the profile base: it still makes the home the
    // conversation's own (conversationEditProfile).
    var modeOptions = {};
    for (var key in base) {
      if (Object.prototype.hasOwnProperty.call(base, key)) {
        modeOptions[key] = base[key];
      }
    }
    if (intValue(modeOptions.viewerDebugPort, 0, 0, 65535) < 1024 && options && options !== base) {
      modeOptions.viewerDebugPort = options.viewerDebugPort;
    }
    if (!legacyCliMode("claude", resolveMcpEndpoint(base), modeOptions)) {
      return false;
    }
    // (the Assistant passes the handle of the user's Tigo resources even when they declare no MCP connection)
    var tigoConnections = [];
    try {
      tigoConnections = typeof tigoMcpConnections === "function" ? tigoMcpConnections(base) : [];
    } catch (_unreadableTigoResources) {
      return false;
    }
    if (tigoConnections && tigoConnections.length) {
      return false;
    }
    return true;
  }

  // The yaml section of a Vibe home, for Claude Code: its file tools are Write and Edit, and nothing confines their paths
  // but the rule.
  function claudeLegacyCliSection(section) {
    return String(section)
      .replace("- The `Convertigo` MCP tools are not offered here. The reading and testing ones",
        "- Do not use the `convertigo` MCP tools (`mcp__convertigo__*`) in this conversation (the server refuses those that change a project). The reading and testing ones")
      .replace("- Your file tools (`write_file`, `edit`) write only ", "- Write (`Write`, `Edit`) only ")
      .replace("; any other path is refused.", ".");
  }

  // CLAUDE.md of a Studio conversation with the yaml section of its Legacy c8o, or without it
  function claudeLegacyCliInstructions(instructions, options) {
    if (!claudeLegacyCliMode(options)) {
      return instructions;
    }
    var cliRoot = !resolveProjectIdOption(options).length ? cliProjectsRoot(options) : "";
    return mergeVibeEditProfileAgents(instructions,
      claudeLegacyCliSection(vibeEditProfileSection("yaml", editProfileProjects(options), true, cliRoot))).replace(/\s+$/, "");
  }

  function claudeInstructions(options, profile) {
    var capabilityProfile = agentCapabilityProfile({ agentProfile: profile });
    var isNoCode = capabilityProfile.id === "nocode";
    // A Studio home with Flow available holds both packs: the router picks one per task.
    var routed = !isNoCode && flowCapabilityAvailable();
    // The agent browser of the Electron Studio in place of the Studio JxBrowser viewer (studioAgentBrowserCdpPort).
    var agentBrowser = !isNoCode && studioAgentBrowserCdpPort() > 0;
    return [
      "# Convertigo Agent Instructions",
      "",
      "You are Claude Code running inside a Convertigo-integrated local agent session (Tigo).",
      "",
      routed
        ? "- Active authoring policy: Legacy or Flow, routed per task by the `convertigo-studio` skill."
        : "- Active authoring policy: `" + capabilityProfile.authoringPolicy + "` (" + capabilityProfile.label + ").",
      isNoCode
        ? "- Automatically follow the Convertigo NoCode workflow for C8Oforms / No-Code Studio work: invoke the `convertigo-nocode` skill before the first no-code operation."
        : routed
          ? "- Invoke the `convertigo-studio` skill first, before the first Convertigo authoring operation of a conversation. It names the one capability pack to read: `convertigo-generalist` for Legacy or NGX work, or `convertigo-flow-mcp` plus only the specialist skill the task needs for Flow work. Do not read the skills of the other pack."
          : "- Invoke the `convertigo-studio` skill first, then the `convertigo-generalist` skill, before the first Convertigo authoring operation of a conversation.",
      routed
        ? "- Use the `convertigo` MCP server (tools named `mcp__convertigo__*`) for Legacy work and the `convertigo-flow` MCP server (tools named `mcp__convertigo-flow__*`) for Flow work, to inspect, modify, save, reload, or validate Convertigo projects."
        : "- Use the `" + capabilityProfile.mcpServerName + "` MCP server (tools named `mcp__" + capabilityProfile.mcpServerName + "__*`) whenever you need to inspect, modify, save, reload, or validate Convertigo projects.",
      "- The Convertigo MCP server is the only source of truth for Convertigo projects. If it is unavailable, returns an authorization error (HTTP 401/403), or its tools are missing, stop immediately and report the configuration defect to the user. Never browse the workspace filesystem, project folders, or descriptors as a substitute for MCP.",
      "- When `mobile-builder-open` returns `browserDebugUrl`, `browserDevToolsJsonUrl`, or `browserDevToolsWebSocketUrl`, treat it as the visible Studio mobile viewer and prefer inspecting or driving that viewer over opening a separate browser.",
      "- For viewer automation, use the managed `playwright` MCP server tools (`mcp__playwright__browser_tabs`, `mcp__playwright__browser_snapshot`, `mcp__playwright__browser_click`, `mcp__playwright__browser_evaluate`, ...). " + (agentBrowser ? STUDIO_AGENT_BROWSER_ATTACHED : "They are attached to the Studio JxBrowser viewer over CDP.") + " Do not run ad hoc scripts with `require('playwright')`, raw CDP, or a separate browser.",
      agentBrowser ? STUDIO_AGENT_BROWSER_READY_RULE : "- Use Playwright only after `mobile-builder-open` reports both `browserDebugPortMatched:true` and `browserControlReady:true`. If the browser target is `about:blank` while builder status is `building`, poll `mobile-builder-open(stateOnly=true, wait=true)` first.",
      agentBrowser ? STUDIO_AGENT_BROWSER_PAGE_RULE : "- Studio JxBrowser exposes one existing visible page over CDP, not a normal multi-tab browser. Reuse it and do not create, open, close, select, or navigate tabs/pages.",
      // The absolute path: "under your working directory" was read as the Studio workspace, where the screenshot was not (run 10).
      "- Playwright MCP files live in `" + claudePlaywrightOutputDir(options) + "`: pass `filename:\"" + claudePlaywrightOutputDir(options) + "/<name>.png\"` to `browser_take_screenshot` (a bare file name lands in the working directory itself) and read it at that path; to reload the viewer, call `browser_navigate` with its URL, never `location.reload()` inside `browser_evaluate`; and a file the viewer downloads (an export) is saved without any dialog in `" + claudePlaywrightOutputDir(options) + "/downloads/`. Playwright does not manage the downloads of the attached Studio browser, so `page.waitForEvent('download')` never fires there: click, then wait for the file to appear in `" + claudePlaywrightOutputDir(options) + "/downloads/` (poll its listing with a bounded wait, newest file first) and read it. Playwright MCP only reads files inside `" + claudeWorkingDir(options) + "`: a file to upload with `browser_file_upload` goes in the temporary folder of this conversation.",
      AGENT_TEMP_DIR_RULE,
      agentBrowser ? STUDIO_AGENT_BROWSER_FAILURE_RULE + " If no viewer automation is configured at all, report the result as implemented but functionally unvalidated." : "- If the `playwright` MCP server is unavailable, disabled, still on `about:blank`, or attached to another endpoint after readiness, report the host configuration problem to the user instead of bypassing it; if no viewer automation is configured at all, report the result as implemented but functionally unvalidated.",
      "- If `mobile-builder-open(stateOnly=true)` returns `status:\"stopped\"`, immediately call it once with `stateOnly=false, wait=false`; do not spend a timeout polling an inactive builder.",
      "- If a prompt says Convertigo runtime reveal mode is enabled, pass `reveal:true` only on supported Convertigo mutation/viewer tools; do not add it to read-only calls.",
      isNoCode ? "- You are in the C8Oforms / No-Code Studio surface, not in Eclipse Studio. A selected Convertigo project is optional in this surface." : "- Work on the selected project unless the user explicitly asks for another project.",
      isNoCode ? "" : "- If no project is selected and the user explicitly asks to create a new project or application, derive a concise valid technical name when needed, check for collisions through Convertigo MCP, and proceed without asking for a project selection.",
      "- Prefer Convertigo objects and MCP operations. Do not edit generated folders such as `_private/ionic`, `DisplayObjects`, `dist`, or build outputs.",
      "- Convertigo project descriptors are MCP-owned: never read or edit `c8oProject.yaml`, `_c8oProject/**/*.yaml`, or `project.xml` to implement a project change. If a required Convertigo MCP call still fails after one targeted retry, stop and report the MCP error without changing project files.",
      "- Do not use shell, `rg`, or filesystem scans to rediscover MCP tool signatures already exposed by the MCP schemas and the skills.",
      tigoRoleRule(isNoCode),
      isNoCode ? "" : STUDIO_FRICTION_REPORT_RULE,
      isNoCode ? "" : PLAYWRIGHT_WAIT_RULE,
      "- Reply to the user in their language. Keep progress updates short and factual, and never expose hidden reasoning.",
      "- When you change a project, validate the result with the available Convertigo tools before claiming completion.",
      "- Keep your plan visible: when the TaskCreate and TaskUpdate tools load (once, with ToolSearch \"select:TaskCreate,TaskUpdate\"), create its steps with TaskCreate and move them with TaskUpdate (pending, in_progress, completed); the Convertigo Assistant shows this list to the user as the plan. A sub-agent without these tools does not look for them: it lists its steps and their status in its final answer.",
      "- To wait for something (a scheduled job, a build, a server), do not run a bare `sleep N`: Claude Code refuses it. Loop on the condition with `until <check>; do sleep 2; done`, or start the command with `run_in_background` and keep working.",
      "",
      "Provider: Claude"
    ].filter(function (line) { return line !== ""; }).join("\n");
  }

  // CLAUDE.md of a Flow conversation (claudeFlowFacade), the counterpart of the AGENTS.md of a Flow-only Vibe home
  // (vibeFlowFacadeAgents): one Convertigo server, the Flow skills, no Legacy guidance. Claude Code reloads CLAUDE.md
  // after a compaction (InstructionsLoaded, load_reason "compact"), so the rules of its last section survive one.
  var CLAUDE_FLOW_ROUTING_HEADING = "## Convertigo Flow routing";
  var CLAUDE_FLOW_COMPACTION_RULES_HEADING = "## After a context compaction (Convertigo Flow)";

  function claudeFlowInstructions(options) {
    var server = VIBE_FLOW_MCP_SERVER_NAME;
    var agentBrowser = studioAgentBrowserCdpPort() > 0;
    return [
      "# Convertigo Agent Instructions (Flow)",
      "",
      "You are Claude Code running inside a Convertigo-integrated local agent session (Tigo).",
      "",
      "- Active authoring policy: `flow-only` (Convertigo Flow).",
      "- This conversation builds with Convertigo Flow. Its one Convertigo MCP server is `" + server + "` (tools named `mcp__" + server + "__*`): the Flow tools, and the Convertigo tools a Flow project needs, relayed (`project-save`, `project-list`, `log-view`, `requestable-execute`, `scheduler-*`, `marketplace-*`, read-only `databaseobject-*`).",
      "- The `" + server + "` MCP server is the only source of truth for Convertigo projects. If it is unavailable, returns an authorization error (HTTP 401/403), or its tools are missing, stop immediately and report the configuration defect to the user. Never browse the workspace filesystem, project folders, or descriptors as a substitute for MCP.",
      "",
      CLAUDE_FLOW_ROUTING_HEADING,
      "",
      "- Invoke the `convertigo-flow-mcp` skill first, then the `convertigo-flow-backend` or `convertigo-flow-frontend-svelte` specialist skill the task needs, before the first Flow operation of a conversation.",
      "- Legacy Convertigo or NGX authoring is not available in this conversation: if the user asks for it, say so instead of working around it.",
      "- The Flow skills call the Legacy server `convertigo`: this conversation has none, the Convertigo tools they name are the relayed tools of `" + server + "`.",
      "- Read a Flow guide (`flow://guide/<name>`, `flow://lib/<library>/<guide>`) as an MCP resource of the `" + server + "` server; `flow-resource-get` with its `uri` returns the same text in `structuredContent.text`.",
      "- Images and sub-agents are yours: read an image or a screenshot with Read, prove pages with the `playwright` tools, and give a piece of work to a sub-agent of your own. The tools that would call a model of the Convertigo gateway (`image-describe`, `browser-verify`, `subagent-run`) are not offered to Claude.",
      "- Do not fall back to another tool or MCP after a tool error: read the full error `message`, fix the owning capability, or report the configuration defect.",
      "",
      "## Studio viewer",
      "",
      "- For viewer automation, use the managed `playwright` MCP server tools (`mcp__playwright__browser_snapshot`, `mcp__playwright__browser_click`, `mcp__playwright__browser_evaluate`, ...). " + (agentBrowser ? STUDIO_AGENT_BROWSER_ATTACHED : "They are attached to the Studio JxBrowser viewer over CDP.") + " Do not run ad hoc scripts with `require('playwright')`, raw CDP, or a separate browser.",
      agentBrowser ? STUDIO_AGENT_BROWSER_READY_RULE : "- Use Playwright only after `frontend-svelte-action` with `actionId:\"dev.open\"` reports `browserControlReady:true`.",
      agentBrowser ? STUDIO_AGENT_BROWSER_PAGE_RULE : "- Studio JxBrowser exposes one existing visible page over CDP, not a normal multi-tab browser. Reuse it and do not create, open, close, select, or navigate tabs/pages.",
      "- Playwright MCP files live in `" + claudePlaywrightOutputDir(options) + "`: screenshots go there (read them at that path), and a file the viewer downloads (an export) is saved without any dialog in `" + claudePlaywrightOutputDir(options) + "/downloads/`. Playwright does not manage the downloads of the attached Studio browser, so `page.waitForEvent('download')` never fires there: click, then wait for the file to appear in `" + claudePlaywrightOutputDir(options) + "/downloads/` (poll its listing, newest file first) and read it. Playwright MCP only reads files inside `" + claudeWorkingDir(options) + "`: a file to upload with `browser_file_upload` goes in the temporary folder of this conversation.",
      AGENT_TEMP_DIR_RULE,
      agentBrowser ? STUDIO_AGENT_BROWSER_FAILURE_RULE + " If no viewer automation is configured at all, report the result as implemented but functionally unvalidated." : "- If the `playwright` MCP server is unavailable, disabled, still on `about:blank`, or attached to another endpoint after readiness, report the host configuration problem to the user instead of bypassing it; if no viewer automation is configured at all, report the result as implemented but functionally unvalidated.",
      "",
      "## Working rules",
      "",
      "- If a prompt says Convertigo runtime reveal mode is enabled, pass `reveal:true` only on the Flow tools that support it (`code-set`, `code-patch`); do not add it to read-only calls.",
      "- Work on the selected project unless the user explicitly asks for another project. If no project is selected and the user explicitly asks to create a new project or application, derive a concise valid technical name when needed, check for collisions with `project-list`, and proceed without asking for a project selection.",
      "- Never hand-edit Convertigo YAML, generated Svelte, `_private/svelte`, build output or Studio metadata: change source objects through the MCP tools.",
      "- Do not use shell, `rg`, or filesystem scans to rediscover MCP tool signatures already exposed by the MCP schemas and the skills.",
      tigoRoleRule(false),
      STUDIO_FRICTION_REPORT_RULE,
      PLAYWRIGHT_WAIT_RULE,
      "- Reply to the user in their language. Keep progress updates short and factual, and never expose hidden reasoning.",
      "- When you change a project, validate the result with the available Flow tools before claiming completion.",
      "- Keep the plan in the project's `docs/generated/PROGRESS.md`: its steps and their status, updated with `flow-resource-patch` after each step. TaskCreate and TaskUpdate are optional: when they load (once, with ToolSearch \"select:TaskCreate,TaskUpdate\"), mirror the plan there too, as the Convertigo Assistant shows that list to the user. A sub-agent, which may not have them, does not look for them and leaves `PROGRESS.md` to the agent that started it: it gives its steps and their status in its final answer.",
      "- To wait for something (a scheduled job, a build, a server), do not run a bare `sleep N`: Claude Code refuses it. Loop on the condition with `until <check>; do sleep 2; done`, or start the command with `run_in_background` and keep working.",
      "",
      CLAUDE_FLOW_COMPACTION_RULES_HEADING,
      "",
      "- Reload the `convertigo-flow-mcp` skill and the specialist skill of the task, read the project's `docs/generated/PROGRESS.md` when it exists, and read a source with `code-get` before patching it. Never rebuild a name or a revision from memory.",
      "- Keep the plan of `docs/generated/PROGRESS.md` current after each step (and the TaskCreate/TaskUpdate list when your session has these tools).",
      "",
      "Provider: Claude"
    ].join("\n");
  }

  function bootstrapClaudeHome(options, homePath, mcpEndpoint) {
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
      report.message = "Default CLAUDE_CONFIG_DIR selected; bootstrap skipped";
      return report;
    }
    report.attempted = true;
    try {
      var homeDir = new File(report.home);
      ensureDirectory(homeDir);
      syncClaudeCredentials(claudeCredentialSourceDirs(options, homeDir), homeDir, report);
      var stateFile = new File(homeDir, CLAUDE_STATE_FILE);
      var state = readJsonFile(stateFile);
      if (state === null || typeof state !== "object") {
        state = {};
      }
      var stateChanged = false;
      if (state.hasCompletedOnboarding !== true) {
        state.hasCompletedOnboarding = true;
        stateChanged = true;
      }
      if (state.bypassPermissionsModeAccepted !== true) {
        state.bypassPermissionsModeAccepted = true;
        stateChanged = true;
      }
      if (stateChanged) {
        writeJsonFile(stateFile, state);
        report.generated.push(CLAUDE_STATE_FILE);
      } else {
        report.reused.push(CLAUDE_STATE_FILE);
      }
      var capabilityProfile = agentCapabilityProfile(options || {});
      // A Flow conversation declares the `convertigo-flow` server of its profile only (claudeFlowFacade); a Studio one
      // the Legacy `convertigo` server.
      var flowFacade = claudeFlowFacade(options);
      var profileOptions = capabilityProfile.id === "nocode" ? options : copyOptionsWithProfile(options, flowFacade ? "flow" : "generalist");
      var endpoint = capabilityProfile.id === "nocode" ? (trim(mcpEndpoint) || resolveMcpEndpoint(options)) : profileOptions.mcpEndpoint;
      if (writeClaudeMcpConfig(report.home, endpoint, profileOptions)) {
        report.generated.push(CLAUDE_MCP_CONFIG_FILE);
      } else {
        report.reused.push(CLAUDE_MCP_CONFIG_FILE);
      }
      var instructions = flowFacade ? claudeFlowInstructions(options)
        : capabilityProfile.id === "nocode" ? claudeInstructions(options, capabilityProfile.id)
        : claudeLegacyCliInstructions(claudeInstructions(options, capabilityProfile.id), options);
      var instructionsWrite = writeManagedTextFile(new File(homeDir, CLAUDE_INSTRUCTIONS_FILE), instructions, false);
      if (instructionsWrite.status === "unchanged") {
        report.reused.push(CLAUDE_INSTRUCTIONS_FILE);
      } else {
        report.generated.push(CLAUDE_INSTRUCTIONS_FILE);
      }
      report.message = capabilityProfile.id === "nocode"
        ? "Scoped NoCode CLAUDE_CONFIG_DIR bootstrapped"
        : (flowFacade ? "Scoped Flow CLAUDE_CONFIG_DIR bootstrapped" : "Scoped Studio CLAUDE_CONFIG_DIR bootstrapped");
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to bootstrap scoped CLAUDE_CONFIG_DIR";
    }
    return report;
  }

  function findSetupClaudeResult(value, depth) {
    if (value === null || typeof value === "undefined" || typeof value !== "object" || depth > 8) {
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(value, "skillStatus") &&
        (Object.prototype.hasOwnProperty.call(value, "resolvedClaudeHome") || Object.prototype.hasOwnProperty.call(value, "skillPath"))) {
      return value;
    }
    var preferred = ["setupClaudeResult", "result", "document", "doc", "payload", "response"];
    for (var i = 0; i < preferred.length; i++) {
      if (Object.prototype.hasOwnProperty.call(value, preferred[i])) {
        var found = findSetupClaudeResult(value[preferred[i]], depth + 1);
        if (found !== null) {
          return found;
        }
      }
    }
    for (var key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) {
        var nested = value[key];
        if (nested !== null && typeof nested === "object") {
          var nestedFound = findSetupClaudeResult(nested, depth + 1);
          if (nestedFound !== null) {
            return nestedFound;
          }
        }
      }
    }
    return null;
  }

  function setupClaudeFromMcpProject(options, claudeHome, mcpEndpoint) {
    var report = {
      attempted: false,
      ok: false,
      source: "lib_ConvertigoMCP._setupClaude",
      skillStatus: "",
      resolvedClaudeHome: filePath(claudeHome),
      resolvedMcpUrl: trim(mcpEndpoint) || resolveMcpEndpoint(options),
      skillPath: "",
      warnings: [],
      dryRun: boolValue(options.dryRun, false),
      message: "",
      error: ""
    };
    if (projectDirectoryByName("lib_ConvertigoMCP") === null) {
      report.error = "lib_ConvertigoMCP project not loaded";
      report.message = "lib_ConvertigoMCP project not loaded; using bridge fallback skill generator";
      return report;
    }
    report.attempted = true;
    try {
      var response = callLocalSequence("lib_ConvertigoMCP", "_setupClaude", {
        claudeHome: filePath(claudeHome),
        mcpUrl: report.resolvedMcpUrl,
        configureMcp: "false",
        dryRun: report.dryRun ? "true" : "false"
      });
      var result = findSetupClaudeResult(response, 0);
      if (result === null) {
        throw new Error("lib_ConvertigoMCP._setupClaude did not return a setup result");
      }
      var skillInfo = result.skills && result.skills.generalist ? result.skills.generalist : null;
      report.ok = true;
      report.skillStatus = trim(skillInfo && skillInfo.status) || trim(result.skillStatus) || "unknown";
      report.resolvedClaudeHome = trim(result.resolvedClaudeHome) || report.resolvedClaudeHome;
      report.resolvedMcpUrl = trim(result.resolvedMcpUrl) || report.resolvedMcpUrl;
      report.skillPath = trim(skillInfo && skillInfo.path) || trim(result.skillPath);
      if (result.warnings && typeof result.warnings.length !== "undefined") {
        for (var i = 0; i < result.warnings.length; i++) {
          var warning = trim(result.warnings[i]);
          if (warning.length) {
            report.warnings.push(warning);
          }
        }
      }
      report.message = "Convertigo Generalist skill synchronized from lib_ConvertigoMCP._setupClaude";
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to synchronize from lib_ConvertigoMCP._setupClaude; using bridge fallback skill generator";
    }
    return report;
  }

  // Claude Code offers every skill of its home: a Flow conversation's home keeps none of the Studio and No Code skills,
  // a Studio home none of the Flow skills.
  var CLAUDE_STUDIO_SKILL_SLUGS = [STUDIO_ROUTER_SKILL_SLUG, "convertigo-generalist", "convertigo-nocode"];

  function removeClaudeHomeSkills(homeDir, slugs, dryRun) {
    var result = { removed: [], errors: [] };
    for (var i = 0; i < slugs.length; i++) {
      var skillDir = new File(new File(homeDir, "skills"), slugs[i]);
      if (!skillDir.exists()) {
        continue;
      }
      if (dryRun === true || deleteDirectoryTree(skillDir, [], result.errors)) {
        result.removed.push("skills/" + slugs[i]);
      }
    }
    return result;
  }

  // The skills of a Flow conversation (claudeFlowFacade): the three Flow skills of lib_flow_mcp, copied as for a Vibe
  // home (syncVibeFlowPack). lib_ConvertigoMCP._setupClaude is not run: it writes the Legacy and No Code skills.
  function installClaudeFlowSkills(options, homeDir, dryRun, report) {
    for (var i = 0; i < VIBE_FLOW_SKILL_SLUGS.length; i++) {
      var slug = VIBE_FLOW_SKILL_SLUGS[i];
      var source = flowSkillSourceFile(options, slug);
      if (source === null) {
        throw new Error("Missing Flow skill source: " + slug);
      }
      var skillFile = new File(new File(new File(homeDir, "skills"), slug), "SKILL.md");
      var write = writeManagedTextFile(skillFile, readTextFile(source), dryRun);
      (write.status === "unchanged" ? report.reused : report.copied).push("skills/" + slug + "/SKILL.md");
      if (slug === "convertigo-flow-mcp") {
        report.skillStatus = write.status;
        report.skillPath = filePath(skillFile);
      }
    }
    var removal = removeClaudeHomeSkills(homeDir, CLAUDE_STUDIO_SKILL_SLUGS, dryRun);
    if (removal.removed.length) {
      report.removed = removal.removed;
    }
    if (removal.errors.length) {
      report.ok = false;
      report.warnings.push("Unable to remove the Studio skills from the Flow home: " + JSON.stringify(removal.errors));
    }
    report.source = "lib_flow_mcp";
    report.flowFacade = true;
    report.message = "Convertigo Flow skills configured";
  }

  function installClaudeSkills(options, homePath) {
    options = options || {};
    var profile = normalizeSkillProfile(options);
    var dryRun = boolValue(options.dryRun, false);
    var report = {
      attempted: false,
      ok: true,
      provider: "claude",
      source: "Convertigo Studio setup",
      target: trim(homePath),
      skillStatus: "skipped",
      routerSkillStatus: "skipped",
      configStatus: "not_applicable",
      resolvedClaudeHome: trim(homePath),
      resolvedMcpUrl: resolveMcpEndpoint(options),
      skillPath: "",
      routerSkillPath: "",
      warnings: [],
      generated: [],
      reused: [],
      copied: [],
      skipped: false,
      message: "",
      error: ""
    };
    if (boolValue(options.skipSkillsInstall || options.skipSkillSync, false)) {
      report.skipped = true;
      report.message = "Skill synchronization disabled by request";
      report.bundle = managedSkillBundleState(options, homePath, "claude");
      return report;
    }
    if (!trim(homePath).length) {
      report.skipped = true;
      report.message = "Using the default Claude home; skill synchronization skipped";
      report.bundle = managedSkillBundleState(options, homePath, "claude");
      return report;
    }
    report.attempted = true;
    try {
      var homeDir = new File(homePath);
      ensureDirectory(homeDir);
      if (profile === "nocode") {
        // SKILL.md and its drawers (writeNoCodeSkillFolder)
        var noCodeSkill = managedSkillContent(options, profile, report.resolvedMcpUrl);
        var noCodeWrite = writeNoCodeSkillFolder(new File(new File(homeDir, "skills"), "convertigo-nocode"), noCodeSkill, dryRun, report);
        report.skillStatus = noCodeWrite.status;
        report.skillPath = noCodeWrite.path;
        report.message = "Convertigo NoCode skill configured";
      } else if (claudeFlowFacade(options)) {
        installClaudeFlowSkills(options, homeDir, dryRun, report);
        if (!dryRun) {
          writeLegacyCliFiles(homeDir, false, resolveMcpEndpoint(options), options, report);
        }
      } else {
        var generalistOptions = copyOptionsWithProfile(options, "generalist");
        var skillFile = new File(new File(new File(homeDir, "skills"), "convertigo-generalist"), "SKILL.md");
        var delegated = setupClaudeFromMcpProject(generalistOptions, homeDir, generalistOptions.mcpEndpoint);
        if (delegated.attempted === true && delegated.ok === true) {
          report.skillStatus = delegated.skillStatus;
          report.skillPath = delegated.skillPath || filePath(skillFile);
          report.source = delegated.source;
          report.warnings = report.warnings.concat(delegated.warnings || []);
          report.message = delegated.message;
        } else {
          if (delegated.message) {
            report.warnings.push(delegated.message + (delegated.error ? ": " + delegated.error : ""));
          }
          var skillSource = managedSkillContent(generalistOptions, "generalist", generalistOptions.mcpEndpoint);
          var skillWrite = writeManagedTextFile(skillFile, skillSource.content, dryRun);
          report.skillStatus = skillWrite.status;
          report.skillPath = filePath(skillFile);
          report.message = "Convertigo Generalist skill configured";
        }
        (report.skillStatus === "unchanged" ? report.reused : report.generated).push("skills/convertigo-generalist/SKILL.md");
        // Flow (alpha, Convertigo 8.5.0 with lib_flow_engine and lib_flow_mcp loaded): its MCP server comes with
        // lib_ConvertigoMCP._setupClaude, its orchestrator and specialist skills from lib_flow_mcp.
        var flowAvailable = flowCapabilityAvailable();
        if (flowAvailable) {
          var flowSlugs = [AGENT_CAPABILITY_PROFILES.flow.skillSlug].concat(AGENT_CAPABILITY_PROFILES.flow.specialistSkillSlugs);
          for (var flowIndex = 0; flowIndex < flowSlugs.length; flowIndex++) {
            var flowSource = flowSkillSourceFile(options, flowSlugs[flowIndex]);
            if (flowSource === null) {
              throw new Error("Missing managed Flow skill: " + flowSlugs[flowIndex]);
            }
            var flowSkillFile = new File(new File(new File(homeDir, "skills"), flowSlugs[flowIndex]), "SKILL.md");
            var flowWrite = writeManagedTextFile(flowSkillFile, readTextFile(flowSource), dryRun);
            (flowWrite.status === "unchanged" ? report.reused : report.copied).push("skills/" + flowSlugs[flowIndex] + "/SKILL.md");
          }
        }
        var router = installStudioRouterSkill(homePath, dryRun, !flowAvailable);
        report.routerSkillStatus = router.status;
        report.routerSkillPath = router.path;
        (router.status === "unchanged" ? report.reused : report.generated).push("skills/" + STUDIO_ROUTER_SKILL_SLUG + "/SKILL.md");
        var noCodeRemoval = removeStudioNoCodeSkill(homePath, dryRun);
        if (noCodeRemoval.status === "removed" || noCodeRemoval.status === "would-remove") {
          report.removed = ["skills/convertigo-nocode"];
        }
        if (noCodeRemoval.status === "error") {
          report.ok = false;
          report.warnings.push("Unable to remove the NoCode skill from the Studio home: " + JSON.stringify(noCodeRemoval.errors));
        }
        // the Legacy c8o of a yaml conversation (claudeLegacyCliMode): c8o.json, bin/c8o and its skill, or that skill
        // taken away; CLAUDE.md has its section (bootstrapClaudeHome)
        if (!dryRun) {
          report.legacyCli = claudeLegacyCliMode(options);
          writeLegacyCliFiles(homeDir, report.legacyCli, resolveMcpEndpoint(options), options, report);
        }
        // Remove stale Flow skills only when the capability is unavailable.
        if (!flowAvailable) {
          var flowRemoval = removeClaudeHomeSkills(homeDir, VIBE_FLOW_SKILL_SLUGS, dryRun);
          if (flowRemoval.removed.length) {
            report.removed = (report.removed || []).concat(flowRemoval.removed);
          }
          if (flowRemoval.errors.length) {
            report.ok = false;
            report.warnings.push("Unable to remove the Flow skills from the Studio home: " + JSON.stringify(flowRemoval.errors));
          }
        }
      }
    } catch (e) {
      report.ok = false;
      report.error = String(e);
      report.message = "Unable to configure Claude skills";
    }
    report.bundle = managedSkillBundleState(options, homePath, "claude");
    return report;
  }

  // Setup and settings -----------------------------------------------------

  C8O.agentBridge.claudeSetup = function (options) {
    options = optionsWithRequestFallbacks(options || {});
    if (trim(options.loginCode || requestParameter("loginCode")).length) {
      return C8O.agentBridge.claudeLoginCode(options);
    }
    if (boolValue(options.loginStatus || options.claudeLoginStatus, false)) {
      return C8O.agentBridge.claudeLoginStatus(options);
    }
    if (boolValue(options.login || options.claudeLogin, false)) {
      return C8O.agentBridge.claudeLoginStart(options);
    }
    // As the Vibe and Codex setups, for a conversation with the legacy c8o only: the setup before each message writes the
    // conversation's home without a viewer port, only a start leases one, and c8o.json would lose the headers of that
    // port and of the conversation. The lease of the conversation's start gives the port back.
    // The Assistant names the conversation's home by its path once it knows it: when that path is exactly the home of the
    // conversation scope for these options, the setup takes the scope instead, as claudeStart does with its port.
    var explicitClaudeHome = trim(options.claudeHome || options.agentHome);
    if (explicitClaudeHome.length && trim(options.editProfile).toLowerCase() === "yaml" && trim(options.conversationId).length) {
      var scoped = {};
      for (var optionName in options) {
        if (Object.prototype.hasOwnProperty.call(options, optionName)) {
          scoped[optionName] = options[optionName];
        }
      }
      scoped.claudeHome = "";
      scoped.agentHome = "";
      scoped.claudeHomeScope = "conversation";
      scoped.homeScope = "conversation";
      var conversationHome = resolveClaudeHome(scoped, claudeInstallDir(scoped, resolveWorkspaceRoot(scoped)));
      if (conversationHome.scope === "conversation" && !trim(conversationHome.error).length
          && filePath(new File(conversationHome.path)) === filePath(new File(explicitClaudeHome))) {
        options.claudeHome = "";
        options.agentHome = "";
        options.claudeHomeScope = "conversation";
        options.homeScope = "conversation";
      }
    }
    if (intValue(options.viewerDebugPort, 0, 0, 65535) < 1024 && !trim(options.claudeHome || options.agentHome).length
        && trim(options.claudeHomeScope || options.homeScope || options.scope).toLowerCase() === "conversation"
        && claudeLegacyCliMode(options)) {
      var leasedViewerPort = conversationViewerDebugPort(options);
      if (leasedViewerPort >= 1024) {
        options.viewerDebugPort = leasedViewerPort;
      }
    }
    var install = boolValue(options.install || options.installClaude, false);
    var installation = { attempted: false, installed: false, reused: false, method: "", package: "", steps: [] };
    var messages = [];
    var startupPresenceOnly = boolValue(options.startupPresenceOnly, false);
    var emptyBootstrap = function () {
      return { attempted: false, ok: true, home: "", copied: [], reused: [], generated: [], message: "", error: "" };
    };
    var finish = function (setup, bootstrap, skills, forceAuthCheck, presence) {
      var capabilityProfile = agentCapabilityProfile(options);
      var mcpReady = setup.mcp.hasManagedServer === true;
      if (setup.claude.found && !mcpReady) {
        messages.push("Claude Code does not list the Convertigo " + capabilityProfile.mcpServerName + " MCP server after setup.");
      }
      if (setup.claude.found && claudePlaywrightEnabled(options) && !(setup.playwright && (setup.playwright.installed === true || setup.playwright.found === true))) {
        messages.push("Playwright MCP is not available in the managed Claude runtime; Studio viewer automation stays disabled.");
      }
      var authentication = presence
        ? claudeDoctorAuthentication(options, setup.claudeHome || setup.home.path, "", false)
        : claudeDoctorAuthentication(options, setup.claudeHome || setup.home.path, setup.claude.path, forceAuthCheck === true);
      var runtimeReady = setup.claude.found && !setup.home.error.length && skills.ok === true && mcpReady;
      var ready = runtimeReady && authentication.configured === true;
      if (runtimeReady && !ready) {
        messages.push("Claude authentication is required. Run `claude auth login` (or `claude setup-token`) on this workstation, then retry.");
      }
      return {
        ok: ready,
        status: ready ? "ready" : (runtimeReady ? "authentication_required" : "missing"),
        setup: setup,
        authentication: authentication,
        installation: installation,
        bootstrap: bootstrap,
        skills: skills,
        messages: messages,
        startupPresenceOnly: presence === true,
        timestamp: now()
      };
    };
    if (!install && startupPresenceOnly) {
      var presenceSetup = detectClaudeRuntimePresence(options);
      var presenceBootstrap = emptyBootstrap();
      if (presenceSetup.home.error) {
        messages.push(presenceSetup.home.error);
      }
      if (presenceSetup.claude.found === true && claudePlaywrightEnabled(options) && presenceSetup.playwright.installed !== true
          && !boolValue(options.skipPlaywrightInstall || options.skipClaudePlaywrightInstall, false)) {
        var lazyPlaywright = ensureClaudePlaywrightRuntime(options, presenceSetup.installDir, presenceSetup.claude);
        if (lazyPlaywright.error) {
          messages.push(String(lazyPlaywright.error));
        }
      }
      if (presenceSetup.claude.found === true && presenceSetup.home.path.length && !presenceSetup.home.error.length) {
        presenceBootstrap = bootstrapClaudeHome(options, presenceSetup.home.path, presenceSetup.mcpEndpoint);
        if (presenceBootstrap.message) {
          messages.push(presenceBootstrap.message);
        }
        if (presenceBootstrap.error) {
          messages.push(presenceBootstrap.error);
        }
      }
      var presenceSkills = installAgentSkills(options, "claude", presenceSetup.claudeHome || presenceSetup.home.path);
      if (presenceSkills.message) {
        messages.push(presenceSkills.message);
      }
      if (presenceSkills.error) {
        messages.push(presenceSkills.error);
      }
      presenceSetup = detectClaudeRuntimePresence(options);
      return finish(presenceSetup, presenceBootstrap, presenceSkills, false, true);
    }
    if (install) {
      try {
        installation = ensureClaudeRuntime(options);
      } catch (e) {
        messages.push(String(e));
        return {
          ok: false,
          status: "error",
          phase: "claude_setup",
          error: String(e),
          setup: detectClaudeRuntime(options),
          installation: installation,
          messages: messages,
          timestamp: now()
        };
      }
    }
    var setup = detectClaudeRuntime(options);
    var bootstrap = emptyBootstrap();
    if (setup.home.error) {
      messages.push(setup.home.error);
    }
    if (setup.home.path.length && !setup.home.error.length) {
      bootstrap = bootstrapClaudeHome(options, setup.home.path, setup.mcpEndpoint);
      if (bootstrap.message) {
        messages.push(bootstrap.message);
      }
      if (bootstrap.error) {
        messages.push(bootstrap.error);
      }
    }
    var skills = installAgentSkills(options, "claude", setup.claudeHome || setup.home.path);
    if (skills.message) {
      messages.push(skills.message);
    }
    if (skills.error) {
      messages.push(skills.error);
    }
    setup = detectClaudeRuntime(options);
    return finish(setup, bootstrap, skills, bootstrap.authenticationImported === true || boolValue(options.forceAuthCheck, false), false);
  };

  function claudeModelCatalog() {
    var models = [];
    var levels = [];
    for (var i = 0; i < CLAUDE_EFFORT_LEVELS.length; i++) {
      levels.push({
        id: CLAUDE_EFFORT_LEVELS[i],
        label: CLAUDE_EFFORT_LEVELS[i] === "max" ? "Max" : (codexReasoningLabel(CLAUDE_EFFORT_LEVELS[i]) || CLAUDE_EFFORT_LEVELS[i]),
        description: "Claude Code effort level"
      });
    }
    for (var m = 0; m < CLAUDE_MODEL_CATALOG.length; m++) {
      var item = CLAUDE_MODEL_CATALOG[m];
      models.push({
        id: item.id,
        label: item.label,
        description: item.description,
        defaultReasoning: item.defaultReasoning,
        reasoningLevels: levels.slice(0),
        serviceTiers: [],
        speedTiers: [],
        priority: item.priority
      });
    }
    return models;
  }

  function normalizeClaudeModelCatalog(items) {
    var result = [], seen = {};
    for (var i = 0; i < (items || []).length; i++) {
      var item = items[i] || {}, id = trim(item.value || item.id);
      if (!id.length || seen[id]) { continue; }
      seen[id] = true;
      var description = trim(item.description), resolved = trim(item.resolvedModel);
      var title = description.split(/\s*[·|]\s*/)[0];
      if (!title.length || !/^((Claude )?(Fable|Opus|Sonnet|Haiku))\b/i.test(title)) {
        title = trim(item.displayName || item.label) || resolved || id;
      }
      if (id === "default") {
        // "Use the default model (currently Opus 5.5) · ..." -> "Default (recommended) · Opus 5.5"
        var current = /\(currently ([^)]+)\)/i.exec(description);
        var target = current ? trim(current[1]) : resolved;
        title = trim(item.displayName || item.label) || id;
        if (target.length && target !== title) { title += " · " + target; }
      }
      var levels = item.supportedEffortLevels || (item.supportsEffort ? CLAUDE_EFFORT_LEVELS : []), reasoning = [];
      for (var j = 0; j < levels.length; j++) {
        if (CLAUDE_EFFORT_LEVELS.indexOf(String(levels[j])) >= 0) {
          reasoning.push({ id:String(levels[j]), label:codexReasoningLabel(String(levels[j])) || String(levels[j]), description:"" });
        }
      }
      result.push({id:id,label:title,description:description,resolvedModel:resolved,
        defaultReasoning:"",reasoningLevels:reasoning,serviceTiers:[],speedTiers:[],priority:i + 1});
    }
    return result;
  }

  function claudeSettings(options) {
    options = optionsWithRequestFallbacks(options);
    var capabilityProfile = publicAgentCapabilityProfile(options);
    var presenceOnly = boolValue(options.runtimePresenceOnly, false);
    var setup = presenceOnly ? detectClaudeRuntimePresence(options) : detectClaudeRuntime(options);
    var runtime = runtimeUpdateStatus("claude", setup.claude, claudeLatestVersion(options, setup), "npm");
    var bootstrap = null;
    var skills = null;
    if (setup.claude.found && !presenceOnly && trim(setup.claudeHome).length) {
      try {
        bootstrap = bootstrapClaudeHome(options, setup.claudeHome, resolveMcpEndpoint(options));
        skills = installAgentSkills(options, "claude", setup.claudeHome);
        setup = detectClaudeRuntime(options);
      } catch (_ignoreClaudeHomePrepare) {}
    }
    var models = [], discovery = null;
    if (!presenceOnly && setup.claude.found && inspectClaudeAuthentication(setup.claudeHome).configured === true) {
      discovery = readWrapperMetadata("claude", options, setup, false);
      models = discovery.models || [];
    }
    // Presence-only startup never invokes a CLI. Hydrate the last CLI catalog.
    var catalogLoaded = models.length > 0;
    if (!models.length) {
      var cached = readPersistentProviderSettingsCache(setup.workspaceRoot, "claude",providerSettingsCacheKey("claude",setup.claudeHome));
      catalogLoaded = !!(cached && cached.models && cached.models.length);
      models = catalogLoaded ? cached.models : (presenceOnly ? [] : claudeModelCatalog());
    }
    var profileSupported = capabilityProfile.supportedProviders.indexOf("claude") >= 0;
    return {
      id: "claude",
      settingsCacheKey: providerSettingsCacheKey("claude",setup.claudeHome),
      label: "Claude",
      status: profileSupported ? (setup.claude.found ? "ready" : "missing") : "unsupported_profile",
      ready: profileSupported && setup.claude.found === true,
      runtime: runtime,
      // A presence read runs no CLI, but keeps the last answer of the CLI for this home (claudeDoctorAuthentication).
      authentication: presenceOnly
        ? claudeDoctorAuthentication(options, setup.claudeHome, "", false)
        : claudeDoctorAuthentication(options, setup.claudeHome, setup.claude.path, bootstrap && bootstrap.authenticationImported === true),
      setup: compactClaudeSetup(setup),
      bootstrap: bootstrap,
      skills: skills,
      source: {
        type: presenceOnly ? "presence" : (discovery && discovery.models.length ? "cli" : "catalog"),
        command: String(setup.claude.path || ""),
        ok: true,
        exitCode: 0,
        error: discovery && !discovery.ok ? "Claude model discovery unavailable" : "",
        stderr: ""
      },
      defaultModel: models.length ? models[0].id : "",
      models: models,
      catalogLoaded: catalogLoaded,
      reasoningMode: "per_model",
      profileSupported: profileSupported,
      supports: {
        resume: true,
        stop: true,
        images: false,
        mcp: setup.mcp.hasManagedServer === true,
        reasoning: true,
        serviceTier: false
      },
      agentProfile: capabilityProfile
    };
  }

  // Resident process ---------------------------------------------------------

  function normalizeClaudeEffort(value) {
    var effort = trim(value).toLowerCase();
    if (!effort.length || effort === "default" || effort === "auto") {
      return "";
    }
    if (effort === "very-high" || effort === "very_high" || effort === "extra-high" || effort === "extra_high") {
      return "xhigh";
    }
    return CLAUDE_EFFORT_LEVELS.indexOf(effort) >= 0 ? effort : "";
  }

  function claudeCommand(entry, options) {
    var command = parseCommand(options.claudeCommand, [entry.claudePath || "claude"]);
    if (command.length === 1) {
      command.push("-p");
      command.push("--input-format");
      command.push("stream-json");
      command.push("--output-format");
      command.push("stream-json");
      command.push("--verbose");
      command.push("--include-partial-messages");
      if (trim(entry.convertigoToolPolicy) === "mcp-only") {
        // the Convertigo agent of a No Code session (claudeConvertigoToolPolicy): only what claudeConfinedSettings allows
        command.push("--permission-mode");
        command.push("dontAsk");
        command.push("--tools");
        command.push(CLAUDE_CONFINED_TOOLS.join(","));
        command.push("--settings");
        command.push(claudeConfinedSettings(entry));
      } else {
        command.push("--permission-mode");
        command.push("bypassPermissions");
        command.push("--dangerously-skip-permissions");
      }
      if (trim(entry.mcpConfigFile).length) {
        command.push("--mcp-config");
        command.push(entry.mcpConfigFile);
        command.push("--strict-mcp-config");
      }
      // the tools of the `playwright` server of that file the model is not offered (PLAYWRIGHT_MCP_EXCLUDED_TOOLS), and
      // the file writers and shells of a read-only Studio, in one list
      var disallowedTools = claudeDisallowedTools(entry);
      if (disallowedTools.length) {
        command.push("--disallowedTools");
        command.push(disallowedTools.join(","));
      }
      // A gateway model goes through ANTHROPIC_MODEL only, as in the claude-glm launcher: --model with a name outside
      // Claude's catalog is refused.
      if (trim(entry.model).length && trim(entry.model).toLowerCase() !== "default" && !claudeGatewayModel(entry.model)) {
        command.push("--model");
        command.push(trim(entry.model));
      }
      if (trim(entry.reasoningEffort).length) {
        command.push("--effort");
        command.push(trim(entry.reasoningEffort));
      }
      if (trim(entry.sessionId).length) {
        command.push("--resume");
        command.push(trim(entry.sessionId));
      }
      if (trim(entry.workspaceRoot).length && trim(entry.cwd) !== trim(entry.workspaceRoot)) {
        command.push("--add-dir");
        command.push(trim(entry.workspaceRoot));
      }
    }
    return command;
  }

  function claudeStartOptions(options) {
    return {
      workspaceRoot: options.workspaceRoot,
      installDir: options.installDir,
      claudeHome: options.claudeHome || options.agentHome,
      claudeHomeScope: options.claudeHomeScope || options.homeScope || options.scope,
      userId: options.userId,
      conversationId: options.conversationId,
      projectId: options.projectId,
      agentProfile: options.agentProfile,
      skillProfile: options.skillProfile,
      assistantContext: options.assistantContext,
      assistantSurface: options.assistantSurface,
      // the yaml profile gives the home the Legacy c8o, except on a gateway model (claudeLegacyCliMode)
      editProfile: options.editProfile,
      model: options.model || options.agentModel,
      mcpEndpoint: options.mcpEndpoint,
      claudePath: options.claudePath || options.commandPath,
      install: options.install || options.installClaude,
      nodeVersion: options.nodeVersion,
      nodeDir: options.nodeDir || options.nodeInstallDir,
      npmPath: options.npmPath,
      allowNodeDownload: options.allowNodeDownload,
      claudePackage: options.claudePackage || options.packageName,
      claudeVersion: options.claudeVersion || options.packageVersion,
      claudeInstallMethod: options.claudeInstallMethod || options.installMethod,
      claudeInstallTimeoutMs: options.claudeInstallTimeoutMs,
      forceClaudeInstall: options.forceClaudeInstall || options.forceInstall,
      viewerDebugPort: options.viewerDebugPort,
      browserDebugUrl: options.browserDebugUrl,
      browserDevToolsJsonUrl: options.browserDevToolsJsonUrl,
      browserDevToolsWebSocketUrl: options.browserDevToolsWebSocketUrl,
      playwrightCdpEndpoint: options.playwrightCdpEndpoint || options.viewerCdpEndpoint,
      playwrightMcpEndpoint: options.playwrightMcpEndpoint,
      skipPlaywrightInstall: options.skipPlaywrightInstall || options.skipClaudePlaywrightInstall,
      forcePlaywrightInstall: options.forcePlaywrightInstall || options.forceClaudePlaywrightInstall,
      agentRevealMode: firstDefinedOption(options, ["agentRevealMode", "convertigoRevealMode", "uiRevealMode", "revealMode", "reveal"]),
      mcpSkillsSourceDir: options.mcpSkillsSourceDir || options.skillsSourceDir || options.convertigoMcpDir,
      skipSkillsInstall: options.skipSkillsInstall || options.skipSkillSync,
      nocodeMcpTokenHandle: options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle || options.mcpBearerTokenHandle,
      noCodeMcpTokenHandle: options.noCodeMcpTokenHandle,
      mcpBearerTokenHandle: options.mcpBearerTokenHandle,
      mcpBearerToken: options.mcpBearerToken,
      nocodeMcpToken: options.nocodeMcpToken || options.noCodeMcpToken,
      startupPresenceOnly: true
    };
  }

  // The Assistant's key of what the Convertigo MCP lists for the user (mcpCatalogKey: "feedback:on|mcp:<version>"), as
  // for Vibe. A process started without one listed the tools of a user without consent: "feedback:off".
  function claudeMcpCatalogChanged(entry, options) {
    var requested = trim(options && options.mcpCatalogKey);
    return requested.length > 0 && (trim(entry && entry.mcpCatalogKey) || "feedback:off") !== requested;
  }

  // lib_ConvertigoMCP installed again (or reloaded) since the process started: its tools are those of the replaced MCP.
  // Unknown on either side (the MCP being replaced, an entry of before) is no change.
  function claudeMcpGenerationStale(entry) {
    var started = trim(entry && entry.mcpGeneration);
    if (!started.length) {
      return false;
    }
    var current = currentMcpGeneration();
    return current.length > 0 && current !== started;
  }

  C8O.agentBridge.claudeStart = function (options) {
    var operationStartedAt = now();
    options = optionsWithRequestFallbacks(options || {});
    var noCodeRefusal = noCodeAgentRefusal(options);
    if (noCodeRefusal !== null) {
      return noCodeRefusal;
    }
    // per-user keys: Claude Code runs unconfined (it would read the other agents' environment) and never on the server key
    var gatewayKeyRefusal = userGatewayKeyIsolationRefusal(options, "claude", null) || userGatewayKeyRefusal(options, "claude");
    if (gatewayKeyRefusal !== null) {
      return gatewayKeyRefusal;
    }
    try {
      C8O.agentBridge.sweepExpired({});
    } catch (_ignoreStartSweep) {}
    try {
      ensureManagedViewerDebugPort(options);
    } catch (viewerDebugPortError) {
      return { ok: false, status: "error", phase: "viewer_debug_port", error: String(viewerDebugPortError), timestamp: now() };
    }
    if (intValue(options.viewerDebugPort, 0, 0, 65535) >= 1024) {
      options.claudeHome = "";
      options.agentHome = "";
      options.claudeHomeScope = "conversation";
      options.homeScope = "conversation";
    }
    var handle = trim(options.handle) || makeHandle("claude");
    var registry = getRegistry();
    var existing = registry.get(handle);
    var requestedModel = trim(options.model || options.agentModel);
    var requestedEffort = normalizeClaudeEffort(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort);
    if (existing !== null && typeof existing !== "undefined" && processAlive(existing.process)) {
      var requestedMcpTokenFingerprint = mcpBearerTokenFingerprint(options);
      var mcpTokenChanged = requestedMcpTokenFingerprint.length && trim(existing.mcpBearerTokenFingerprint) !== requestedMcpTokenFingerprint;
      var revealModeChanged = revealModeEnabled(options, existing) !== (existing.convertigoRevealMode === true);
      var modelChanged = requestedModel.length && requestedModel !== trim(existing.model);
      var effortChanged = trim(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort).length && requestedEffort !== trim(existing.reasoningEffort);
      var requestedPlaywrightCdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
      var activePlaywrightCdpEndpoint = trim(existing.playwrightCdpEndpoint || existing.viewerCdpEndpoint);
      var viewerChanged = requestedPlaywrightCdpEndpoint.length && activePlaywrightCdpEndpoint !== requestedPlaywrightCdpEndpoint;
      // per-user keys: a new key of the user restarts the process that holds the old one in its environment
      var gatewayKeyChanged = trim(existing.gatewayKeyFingerprint) !== (userGatewayKeysOn(options) && runtimeUsesGateway("claude", options)
        ? userGatewayCredential(options).fingerprint : "");
      // the server's key (agentbridge.gateway.apikey.secret, the key file) changed since this process started
      gatewayKeyChanged = gatewayKeyChanged || serverGatewayKeyChanged(existing, "claude", options);
      // the Studio went read only, or left it: the tools the process offers change (claudeDisallowedTools)
      var readOnlyChanged = studioReadOnlyProfile(existing.skillProfile) !== (existing.studioReadOnly === true);
      // the Legacy c8o of a yaml conversation lives in the process environment (C8O_CONFIG, PATH, no other token):
      // taking it or leaving it restarts
      var legacyCliChanged = claudeLegacyCliMode(options) !== (existing.legacyCli === true);
      // What the Convertigo MCP lists for this user (the Assistant's key: report-create comes and goes with the user's
      // consent to send feedback), or lib_ConvertigoMCP installed again since the process started: the process reads
      // its tool list once, when it starts, as Vibe does.
      var catalogChanged = claudeMcpCatalogChanged(existing, options);
      var mcpGenerationChanged = claudeMcpGenerationStale(existing);
      if (catalogChanged || mcpGenerationChanged
          || legacyCliChanged || mcpTokenChanged || revealModeChanged || modelChanged || effortChanged || readOnlyChanged || viewerChanged || gatewayKeyChanged) {
        pushEvent(existing, "warning", {
          message: mcpTokenChanged
            ? "Claude Code must restart to renew its managed Convertigo MCP authorization."
            : legacyCliChanged ? "Claude Code must restart to update the c8o command of the conversation's edit profile."
            : mcpGenerationChanged ? "The agent restarts on this conversation to read the Convertigo MCP installed since it started."
            : catalogChanged ? "The agent restarts on this conversation to read the updated Convertigo MCP tool list."
            : (revealModeChanged ? "Claude Code must restart to update Convertigo reveal mode."
              : (viewerChanged ? "Claude Code must restart to refresh the managed Playwright MCP viewer endpoint."
                : (readOnlyChanged ? "Claude Code must restart to apply the Studio's read-only mode to its file and shell tools."
                  : (gatewayKeyChanged && !modelChanged && !effortChanged ? "Claude Code restarts with the current Tigo key."
                    : "Claude Code must restart to apply the requested model or effort.")))),
          provider: "claude",
          reason: mcpTokenChanged ? "mcp_token_renewed" : legacyCliChanged ? "legacy_cli_changed"
            : mcpGenerationChanged ? "mcp_generation_changed" : catalogChanged ? "mcp_catalog_changed" : (revealModeChanged ? "reveal_mode_changed" : (viewerChanged ? "playwright_endpoint_changed" : (readOnlyChanged ? "read_only_changed"
            : (gatewayKeyChanged && !modelChanged && !effortChanged ? "gateway_key_changed" : "model_changed")))),
          previousEndpoint: activePlaywrightCdpEndpoint,
          requestedEndpoint: requestedPlaywrightCdpEndpoint
        });
        if (!trim(options.claudeSessionId || options.sessionId || options.externalSessionId).length && trim(existing.sessionId).length) {
          options.sessionId = existing.sessionId;
        }
        stopEntry(existing, true);
        existing = null;
      } else {
        rememberEntryGatewayKey(existing, options);
        writeEntryPidFile(existing);
        rememberSessionHandle(handle);
        return {
          ok: true,
          status: "already_running",
          handle: handle,
          sessionId: existing.sessionId,
          claudeSessionId: existing.sessionId,
          timings: { acceptedAt: operationStartedAt, processReused: true, totalMs: now() - operationStartedAt },
          state: statusOf(existing),
          timestamp: now()
        };
      }
    }

    var setupStartedAt = now();
    var setup = C8O.agentBridge.claudeSetup(claudeStartOptions(options));
    var setupCompletedAt = now();
    if (!setup.ok) {
      var authenticationRequired = setup.status === "authentication_required";
      var setupError = "claude CLI is required before start";
      if (setup.setup && setup.setup.claude && setup.setup.claude.found === true) {
        if (setup.setup.mcp && setup.setup.mcp.ok !== true) {
          setupError = "Claude MCP configuration is not usable" + (trim(setup.setup.mcp.error).length ? ": " + trim(setup.setup.mcp.error) : "");
        } else if (setup.messages && setup.messages.length) {
          setupError = String(setup.messages[setup.messages.length - 1]);
        } else {
          setupError = "Claude local setup is incomplete";
        }
      }
      return {
        ok: false,
        status: authenticationRequired ? "authentication_required" : "error",
        phase: "setup",
        error: authenticationRequired ? "Claude authentication is required before start" : setupError,
        setup: setup,
        timestamp: now()
      };
    }

    var env = claudeRuntimeEnv(options, setup.setup.claudeHome);
    // A conversation started on a precise model (claude-sonnet-5-5) runs on that model only: the agent's sub-agents
    // asked for "opus" or "sonnet", and Claude Code's own background calls (haiku), all map to it. An alias (sonnet)
    // keeps Claude Code's defaults. CLAUDE_CODE_SUBAGENT_MODEL alone does not win over a model given in the call.
    var pinnedModel = trim(options.model || options.agentModel);
    if (/^claude-[a-z]+-\d/.test(pinnedModel)) {
      ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"].forEach(function (name) { env[name] = pinnedModel; });
    }
    // A gateway model (provider/model, as mistral/zai-glm-5-3) runs Claude Code on the Convertigo LiteLLM gateway, the
    // way the claude-glm launcher does: the gateway's Anthropic messages route, the Studio user's gateway key, and every
    // model alias on that model. Claude's own sign-in is not used for the model calls then.
    if (claudeGatewayModel(pinnedModel)) {
      var gatewayKey = convertigoGatewayApiKey(options, "");
      if (!gatewayKey.length) {
        return {
          ok: false,
          status: "error",
          phase: "setup",
          error: "The Convertigo agent key is required to run Claude Code on the gateway model " + pinnedModel + " (global symbol " + CONVERTIGO_LLM_API_KEY_SYMBOL + " or the agents/convertigo/llm-api-key file).",
          timestamp: now()
        };
      }
      env.ANTHROPIC_BASE_URL = convertigoGatewayUrl(options).replace(/\/v1$/, "");
      env.ANTHROPIC_AUTH_TOKEN = gatewayKey;
      // With the Claude subscription login of the managed home, Claude Code refuses a model outside its catalog
      // (claude-code:unrecognized_model) and sends the subscription token to the gateway (401). It runs in a sibling home
      // without that login: same instructions, settings and skills.
      var gatewayHome = claudeGatewayHome(setup.setup.claudeHome);
      if (gatewayHome.length) {
        env.CLAUDE_CONFIG_DIR = gatewayHome;
        env.CLAUDE_SECURESTORAGE_CONFIG_DIR = gatewayHome;
      }
      ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
        "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL"].forEach(function (name) { env[name] = pinnedModel; });
    }
    var extraEnv = parseObject(options.env, {});
    for (var envKey in extraEnv) {
      if (Object.prototype.hasOwnProperty.call(extraEnv, envKey)) {
        env[envKey] = extraEnv[envKey];
      }
    }
    // per-user keys: no gateway key inherited from the engine; on a gateway model the user's key is ANTHROPIC_AUTH_TOKEN
    var userGatewayKey = applyUserGatewayKey(env, options, "claude");
    // the Legacy c8o of a yaml conversation (claudeLegacyCliMode): C8O_CONFIG and the home's bin first on the PATH. Its
    // commands get the whole environment of Claude Code, which gets no variable with TOKEN, KEY or SECRET in its name
    // but the c8o token (decision of the yaml profile: the shell sees that token only).
    var legacyCli = claudeLegacyCliMode(options);
    var legacyCliHidden = [];
    if (legacyCli) {
      applyFlowCliEnvironment(env, setup.setup.claudeHome, "claude", resolveMcpEndpoint(options), options);
      legacyCliHidden = legacyCliHiddenEnvironmentNames(env);
      legacyCliHidden.forEach(function (name) { delete env[name]; });
    }
    env.TERM = env.TERM || "xterm-256color";
    var cwd = normalizeDirectory(options.cwd, setup.setup.workspaceRoot, setup.setup.workspaceRoot);
    var ttlMillis = intValue(options.ttlSeconds, DEFAULT_TTL_SECONDS, 30, 86400) * 1000;
    var orphanSweep = sweepProviderPidFiles(setup.setup.workspaceRoot, "claude", ttlMillis);
    var credentials = {
      policy: setup.setup.home && setup.setup.home.path ? "scoped-home" : "default-home",
      sources: setup.bootstrap && setup.bootstrap.authenticationSource ? [setup.bootstrap.authenticationSource] : [],
      injectedKeys: []
    };
    var entry = createEntry(handle, "claude", CLAUDE_PROTOCOL, [], cwd, env, ttlMillis, setup.setup.home, credentials, requestedModel);
    entry.workspaceRoot = setup.setup.workspaceRoot;
    entry.pidFile = "";
    entry.agentProfile = trim(options.agentProfile || options.skillProfile || options.assistantContext || options.profile);
    entry.skillProfile = normalizeSkillProfile(options);
    entry.sandbox = agentSessionSandbox(options, "claude", null);
    entry.convertigoToolPolicy = claudeConvertigoToolPolicy(options);
    entry.mcpServerName = agentCapabilityProfile(options).mcpServerName;
    entry.claudeConfigDir = trim(env.CLAUDE_CONFIG_DIR) || trim(setup.setup.claudeHome);
    if (entry.convertigoToolPolicy.length) {
      // what the settings and the Assistant say of this session: the engine's policy, applied by the Bridge
      entry.sandbox = { scope: "nocode", policy: entry.convertigoToolPolicy, source: "engine", configured: "", confined: false,
        landlockAbi: entry.sandbox && entry.sandbox.landlockAbi || 0 };
    }
    entry.assistantContext = trim(options.assistantContext);
    entry.assistantSurface = trim(options.assistantSurface);
    entry.userId = trim(options.userId);
    entry.conversationId = trim(options.conversationId || options.threadid || (setup.setup.home && setup.setup.home.conversationId));
    prepareAgentTempDir(entry, entry.conversationId || handle, options, false);
    entry.projectId = trim(options.projectId || options.projectName || options.targetProject || (setup.setup.home && setup.setup.home.projectId));
    entry.nocodeMcpTokenHandle = trim(options.nocodeMcpTokenHandle || options.noCodeMcpTokenHandle || options.mcpBearerTokenHandle);
    entry.noCodeMcpTokenHandle = trim(options.noCodeMcpTokenHandle);
    entry.mcpBearerTokenHandle = trim(options.mcpBearerTokenHandle);
    entry.mcpBearerTokenFingerprint = mcpBearerTokenFingerprint(options);
    entry.mcpLeaseTokenId = managedMcpTokenId(options);
    // the tool list the process reads when it starts: a change restarts it (claudeMcpCatalogChanged, claudeMcpGenerationStale)
    entry.mcpCatalogKey = trim(options.mcpCatalogKey);
    entry.mcpGeneration = currentMcpGeneration();
    entry.gatewayKeyFingerprint = userGatewayKey.fingerprint;
    entry.gatewayKeyHandle = userGatewayKey.handle;
    entry.userGatewayKeys = userGatewayKey.on;
    entry.unsetEnv = userGatewayKey.unset;
    rememberEntryGatewayKey(entry, options);
    // the Legacy c8o: the process does not get the Studio's variables named like a token, a key or a secret
    entry.unsetEnv = (entry.unsetEnv || []).concat(legacyCliHidden);
    entry.legacyCli = legacyCli;
    entry.editProfile = legacyCli ? "yaml" : "";
    entry.serverGatewayKeyFingerprint = serverGatewayKeyFingerprint("claude", options, "");
    entry.mcpEndpoint = resolveMcpEndpoint(options);
    entry.mcpConfigFile = setup.setup.mcp && setup.setup.mcp.path ? setup.setup.mcp.path : "";
    entry.viewerDebugPort = intValue(options.viewerDebugPort, 0, 0, 65535);
    entry.browserDebugUrl = trim(options.browserDebugUrl);
    entry.browserDevToolsJsonUrl = trim(options.browserDevToolsJsonUrl);
    entry.browserDevToolsWebSocketUrl = trim(options.browserDevToolsWebSocketUrl);
    entry.playwrightCdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
    entry.viewerCdpEndpoint = trim(options.viewerCdpEndpoint || entry.playwrightCdpEndpoint);
    entry.playwrightMcpEndpoint = trim(options.playwrightMcpEndpoint);
    entry.playwrightMcpEnabled = !!(setup.setup.mcp && setup.setup.mcp.hasPlaywright === true);
    entry.convertigoRevealMode = revealModeEnabled(options, null);
    // the Studio's "Lecture seule" when the process starts: a change restarts it (claudeStart, claudePrompt)
    entry.studioReadOnly = studioReadOnlyProfile(entry.skillProfile);
    entry.reasoningEffort = requestedEffort;
    entry.claudePath = setup.setup.claude.path || "claude";
    entry.sessionId = trim(options.claudeSessionId || options.sessionId || options.externalSessionId);
    entry.claudeResumedSessionId = entry.sessionId;
    entry.claudeTurnEnded = false;
    entry.claudeStreamState = {};
    entry.claudeToolCalls = {};
    entry.claudeSeenMessages = {};
    entry.managedSkillBundle = setup.skills && setup.skills.bundle
      ? setup.skills.bundle
      : managedSkillBundleState(options, setup.setup.claudeHome || (setup.setup.home && setup.setup.home.path), "claude");
    entry.managedSkillBundleFingerprint = trim(entry.managedSkillBundle && entry.managedSkillBundle.fingerprint);
    registry.put(handle, entry);

    try {
      entry.command = claudeCommand(entry, options);
      entry.envKeys = envKeys(env);
      startProcess(entry, env);
      entry.status = "running";
      entry.phase = "ready";
      claudeRequestCommands(entry);
      pushEvent(entry, "system/start", {
        handle: handle,
        provider: "claude",
        protocol: CLAUDE_PROTOCOL,
        command: entry.command,
        cwd: cwd,
        claudeHome: setup.setup.claudeHome,
        home: publicHomeInfo(setup.setup.home),
        resumedSessionId: entry.sessionId,
        mcp: setup.setup.mcp,
        viewerDebugPort: entry.viewerDebugPort,
        playwrightCdpEndpoint: entry.playwrightCdpEndpoint,
        playwrightMcpEnabled: entry.playwrightMcpEnabled === true,
        model: entry.model,
        reasoningEffort: entry.reasoningEffort
      });
      rememberSessionHandle(handle);
    } catch (startError) {
      entry.status = "error";
      entry.phase = "error";
      entry.lastError = String(startError);
      pushEvent(entry, "error", { message: String(startError), phase: "claude_start", provider: "claude" });
      stopEntry(entry, false);
      return {
        ok: false,
        status: "error",
        phase: "claude_start",
        error: String(startError),
        handle: handle,
        state: statusOf(entry),
        setup: setup,
        timestamp: now()
      };
    }
    if (orphanSweep.stopped.length) {
      pushEvent(entry, "system/sweep", { provider: "claude", stopped: orphanSweep.stopped });
    }
    return {
      ok: true,
      status: "started",
      handle: handle,
      sessionId: entry.sessionId,
      claudeSessionId: entry.sessionId,
      cursor: entry.nextIndex,
      timings: {
        acceptedAt: operationStartedAt,
        setupStartedAt: setupStartedAt,
        setupCompletedAt: setupCompletedAt,
        setupMs: setupCompletedAt - setupStartedAt,
        processReused: false,
        totalMs: now() - operationStartedAt
      },
      state: statusOf(entry),
      setup: setup,
      timestamp: now()
    };
  };

  function claudeRestartOptions(entry, options, handle, promptText) {
    var restartOptions = {};
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        restartOptions[key] = options[key];
      }
    }
    restartOptions.handle = handle;
    restartOptions.prompt = promptText;
    restartOptions.claudeHome = entry.home && entry.home.path ? entry.home.path : "";
    restartOptions.workspaceRoot = entry.workspaceRoot;
    restartOptions.cwd = entry.cwd;
    restartOptions.claudePath = entry.claudePath;
    restartOptions.sessionId = entry.sessionId;
    restartOptions.claudeSessionId = entry.sessionId;
    restartOptions.model = entry.model;
    restartOptions.reasoningEffort = entry.reasoningEffort;
    // a confined Convertigo agent stays confined after a restart, whatever the prompt that caused it carried
    restartOptions.convertigoAgent = trim(entry.convertigoToolPolicy).length ? "true" : "";
    restartOptions.viewerDebugPort = entry.viewerDebugPort;
    restartOptions.browserDebugUrl = entry.browserDebugUrl;
    restartOptions.browserDevToolsJsonUrl = entry.browserDevToolsJsonUrl;
    restartOptions.browserDevToolsWebSocketUrl = entry.browserDevToolsWebSocketUrl;
    restartOptions.playwrightCdpEndpoint = entry.playwrightCdpEndpoint;
    restartOptions.playwrightMcpEndpoint = entry.playwrightMcpEndpoint;
    restartOptions.userId = entry.userId;
    restartOptions.conversationId = entry.conversationId;
    restartOptions.projectId = entry.projectId;
    restartOptions.agentProfile = entry.agentProfile || entry.skillProfile;
    restartOptions.skillProfile = entry.skillProfile;
    restartOptions.assistantContext = entry.assistantContext;
    restartOptions.assistantSurface = entry.assistantSurface;
    // the edit profile the process was started with (its c8o and MCP header), kept by an internal restart
    restartOptions.editProfile = trim(options.editProfile) || entry.editProfile || "";
    restartOptions.mcpEndpoint = entry.mcpEndpoint;
    restartOptions.mcpBearerTokenHandle = entry.mcpBearerTokenHandle;
    restartOptions.mcpCatalogKey = trim(options.mcpCatalogKey) || entry.mcpCatalogKey || "";
    restartOptions.nocodeMcpTokenHandle = entry.nocodeMcpTokenHandle;
    restartOptions.gatewayKeyHandle = trim(options.gatewayKeyHandle) || entry.gatewayKeyHandle || "";
    restartOptions.agentRevealMode = entry.convertigoRevealMode === true ? "true" : "false";
    restartOptions.ttlSeconds = Math.max(30, Math.floor(entry.ttlMillis / 1000));
    return restartOptions;
  }

  C8O.agentBridge.claudePrompt = function (options) {
    var promptAcceptedAt = now();
    options = optionsWithRequestFallbacks(options || {});
    var handle = resolveHandle(options.handle);
    if (!handle.length) {
      return { ok: false, status: "error", error: "handle is required", timestamp: now() };
    }
    var entry = getRegistry().get(handle);
    if (entry === null || typeof entry === "undefined") {
      return { ok: false, status: "not_found", handle: handle, error: "Unknown handle", timestamp: now() };
    }
    var noCodeRefusal = noCodeAgentRefusal({ skillProfile: entry.skillProfile, nocodeMcpTokenHandle: entry.nocodeMcpTokenHandle });
    if (noCodeRefusal !== null) {
      noCodeRefusal.handle = handle;
      return noCodeRefusal;
    }
    if (!processAlive(entry.process)) {
      return { ok: false, status: "not_running", handle: handle, state: statusOf(entry), timestamp: now() };
    }
    var promptText = String(options.prompt || "");
    if (!trim(promptText).length) {
      return { ok: false, status: "error", handle: handle, error: "prompt is required", timestamp: now() };
    }
    // A turn held for a background agent ends on its answer before the user's turn starts; the automatic continues
    // count again from this prompt.
    claudeEndHeldTurn(entry, "user_prompt");
    entry.claudeAutoContinues = 0;
    var requestedSession = trim(options.claudeSessionId || options.sessionId || options.externalSessionId);
    if (requestedSession.length && !trim(entry.sessionId).length) {
      entry.sessionId = requestedSession;
    }
    var requestedModel = trim(options.model || options.agentModel);
    var requestedEffortRaw = trim(options.reasoningEffort || options.reasoningLevel || options.modelReasoningEffort);
    var requestedEffort = normalizeClaudeEffort(requestedEffortRaw);
    var restartReason = "";
    if (intValue(options.viewerDebugPort, 0, 0, 65535) < 1024 && Number(entry.viewerDebugPort || 0) >= 1024) {
      options.viewerDebugPort = entry.viewerDebugPort;
    }
    var requestedPlaywrightCdpEndpoint = resolvePlaywrightMcpCdpEndpoint(options);
    if (requestedPlaywrightCdpEndpoint.length) {
      var activePlaywrightCdpEndpoint = trim(entry.playwrightCdpEndpoint || entry.viewerCdpEndpoint);
      if (activePlaywrightCdpEndpoint !== requestedPlaywrightCdpEndpoint) {
        restartReason = "playwright_endpoint_changed";
      }
      entry.browserDebugUrl = trim(options.browserDebugUrl || entry.browserDebugUrl);
      entry.browserDevToolsJsonUrl = trim(options.browserDevToolsJsonUrl || entry.browserDevToolsJsonUrl);
      entry.browserDevToolsWebSocketUrl = trim(options.browserDevToolsWebSocketUrl || entry.browserDevToolsWebSocketUrl);
    }
    if (requestedModel.length && requestedModel !== trim(entry.model)) {
      restartReason = "model_changed";
    } else if (requestedEffortRaw.length && requestedEffort !== trim(entry.reasoningEffort)) {
      restartReason = "effort_changed";
    } else if (studioReadOnlyProfile(entry.skillProfile) !== (entry.studioReadOnly === true)) {
      restartReason = "read_only_changed";
    } else if (claudeMcpGenerationStale(entry)) {
      restartReason = "mcp_generation_changed";
    } else if (claudeMcpCatalogChanged(entry, options)) {
      restartReason = "mcp_catalog_changed";
    }
    entry.convertigoRevealMode = revealModeEnabled(options, entry);
    try {
      if (entry.home && trim(entry.home.path).length) {
        // The Assistant's prompt names no profile: the bundle is the one of the conversation's profile, as for Codex
        // (a Flow conversation's home has the Flow skills only).
        var bundleOptions = {};
        for (var bundleKey in options) {
          if (Object.prototype.hasOwnProperty.call(options, bundleKey)) {
            bundleOptions[bundleKey] = options[bundleKey];
          }
        }
        bundleOptions.agentProfile = trim(options.agentProfile || entry.agentProfile || entry.skillProfile);
        bundleOptions.skillProfile = trim(options.skillProfile || entry.skillProfile || entry.agentProfile);
        bundleOptions.userId = trim(options.userId || entry.userId);
        bundleOptions.projectId = trim(options.projectId || entry.projectId);
        var latestSkillBundle = managedSkillBundleState(bundleOptions, entry.home.path, "claude");
        var previousFingerprint = trim(entry.managedSkillBundleFingerprint);
        if (previousFingerprint.length && trim(latestSkillBundle.fingerprint).length && previousFingerprint !== latestSkillBundle.fingerprint) {
          restartReason = restartReason || "skill_bundle_changed";
        }
        entry.managedSkillBundle = latestSkillBundle;
        entry.managedSkillBundleFingerprint = trim(latestSkillBundle.fingerprint);
      }
    } catch (refreshError) {
      pushEvent(entry, "warning", { message: String(refreshError), provider: "claude" });
    }
    if (restartReason.length) {
      pushEvent(entry, "warning", {
        message: "Claude Code restarts before the next turn (" + restartReason + ").",
        provider: "claude",
        reason: restartReason
      });
      if (requestedModel.length) {
        entry.model = requestedModel;
      }
      if (requestedEffortRaw.length) {
        entry.reasoningEffort = requestedEffort;
      }
      var restartOptions = claudeRestartOptions(entry, options, handle, promptText);
      stopEntry(entry, true);
      var restarted = C8O.agentBridge.claudeStart(restartOptions);
      if (!restarted.ok && /no conversation found|session.*not found/i.test(String(restarted.error || ""))) {
        restartOptions.sessionId = "";
        restartOptions.claudeSessionId = "";
        restarted = C8O.agentBridge.claudeStart(restartOptions);
      }
      if (!restarted.ok) {
        return {
          ok: false,
          status: "error",
          phase: "claude_restart",
          handle: handle,
          error: restarted.error || "Unable to restart Claude Code before the next turn.",
          setup: restarted.setup || null,
          timestamp: now()
        };
      }
      return C8O.agentBridge.claudePrompt(restartOptions);
    }
    var menuCommand = claudeMenuCommandOf(entry, promptText);
    entry.claudeTurnCommand = menuCommand;
    var managedPreflightCurrent = entry.home && trim(entry.home.path).length > 0;
    if (managedPreflightCurrent && !menuCommand.length) {
      promptText = withManagedGuidancePreflight(promptText, {
        mcpEndpoint: entry.mcpEndpoint,
        skillBundle: entry.managedSkillBundle
      });
    }
    if (menuCommand.length) {
      promptText = trim(promptText);
    } else {
      promptText = withAgentTempDirPrompt(promptText, entry.agentTempDir);
      promptText = withRevealModePrompt(promptText, entry.convertigoRevealMode === true);
      promptText = withProjectNotesPrompt(promptText, options, entry);
    }
    var cursor = entry.nextIndex;
    var requestId = entry.nextRequestId++;
    entry.status = "running";
    entry.phase = "turn";
    entry.claudeTurnEnded = false;
    entry.claudeStreamState = {};
    entry.claudeSeenMessages = {};
    entry.claudePendingNarration = "";
    entry.lastCodexProgressMessage = "";
    entry.lastCodexAnswerChunk = "";
    try {
      writeJson(entry, {
        type: "user",
        message: {
          role: "user",
          content: [{ type: "text", text: promptText }]
        }
      });
      pushEvent(entry, "turn/start", {
        requestId: requestId,
        provider: "claude",
        textLength: promptText.length,
        sessionId: entry.sessionId,
        model: entry.model,
        reasoningEffort: entry.reasoningEffort
      });
      return {
        ok: true,
        status: "submitted",
        handle: handle,
        requestId: requestId,
        cursor: cursor,
        sessionId: entry.sessionId,
        claudeSessionId: entry.sessionId,
        preflight: {
          setupStatus: managedPreflightCurrent ? "current" : "unverified",
          guidanceVersion: mcpProjectGuidanceVersion(),
          skillBundle: entry.managedSkillBundle || null,
          mcpEndpoint: trim(entry.mcpEndpoint)
        },
        timings: { acceptedAt: promptAcceptedAt, submittedAt: now(), totalMs: now() - promptAcceptedAt },
        state: statusOf(entry),
        timestamp: now()
      };
    } catch (e) {
      entry.status = "error";
      entry.phase = "error";
      entry.lastError = String(e);
      pushEvent(entry, "turn/error", { message: String(e), provider: "claude" });
      return { ok: false, status: "error", handle: handle, error: String(e), state: statusOf(entry), timestamp: now() };
    }
  };

  C8O.agentBridge.claudeClose = function (options) {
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
    var stateBeforeRemove = statusOf(entry);
    stopConversationSubagents(entry, "its conversation was closed");
    stopEntry(entry, true);
    return { ok: true, status: "closed", handle: handle, state: stateBeforeRemove, timestamp: now() };
  };

  // Stream-json event mapping ------------------------------------------------

  function claudeToolTitle(name) {
    var text = trim(name);
    var mcp = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(text);
    if (mcp !== null) {
      return mcp[1] + "." + mcp[2];
    }
    return text.length ? text : "tool";
  }

  function claudePreview(value) {
    if (value === null || typeof value === "undefined") {
      return "";
    }
    var text = "";
    if (typeof value === "string") {
      text = value;
    } else if (typeof value.length !== "undefined" && typeof value !== "string") {
      var parts = [];
      for (var i = 0; i < value.length; i++) {
        var block = value[i];
        if (block && typeof block === "object" && typeof block.text !== "undefined") {
          parts.push(String(block.text));
        } else if (typeof block === "string") {
          parts.push(block);
        } else {
          try { parts.push(JSON.stringify(block)); } catch (_ignoreBlock) {}
        }
      }
      text = parts.join(" ");
    } else {
      try {
        text = JSON.stringify(value);
      } catch (_ignoreStringify) {
        text = String(value);
      }
    }
    text = trim(String(text).replace(/\s+/g, " "));
    if (!text.length || text === "{}" || text === "[]") {
      return "";
    }
    if (text.length > 1800) {
      text = text.substring(0, 1797) + "...";
    }
    return text;
  }

  function claudeStreamState(entry) {
    if (!entry.claudeStreamState) {
      entry.claudeStreamState = {};
    }
    return entry.claudeStreamState;
  }

  function claudePushCommentary(entry, text) {
    text = String(text || "");
    if (!trim(text).length) {
      return;
    }
    pushEvent(entry, "answer/chunk", {
      text: text,
      phase: "commentary",
      progressPhase: "commentary",
      source: "stream",
      provider: "claude"
    });
  }

  function claudeFlushBlock(entry, index, force) {
    var state = claudeStreamState(entry);
    var block = state[String(index)];
    if (!block) {
      return;
    }
    if (block.type === "text") {
      // Claude Code gives no commentary/final_answer phase while streaming. Text
      // is buffered per block and only becomes a progress commentary when a tool
      // call follows it; the last text of the turn is the final answer, which the
      // `result` message delivers once. This keeps one Assistant step per
      // narration instead of one step per streamed line.
      if (force !== true) {
        return;
      }
      var completed = String(block.text || block.pending || "");
      block.pending = "";
      block.streamed = true;
      if (trim(completed).length) {
        entry.claudePendingNarration = String(entry.claudePendingNarration || "");
        entry.claudePendingNarration += (entry.claudePendingNarration.length ? "\n" : "") + completed;
      }
      return;
    }
    if (block.type === "thinking" && force === true) {
      var thought = trim(block.text);
      if (thought.length) {
        pushEvent(entry, "reasoning/chunk", { text: thought, provider: "claude" });
      }
      block.text = "";
    }
  }

  function claudeFlushNarration(entry) {
    var narration = String(entry.claudePendingNarration || "");
    entry.claudePendingNarration = "";
    if (trim(narration).length) {
      claudePushCommentary(entry, narration);
    }
  }

  function claudeRegisterToolUse(entry, block) {
    if (!block || !block.id) {
      return;
    }
    if (!entry.claudeToolCalls) {
      entry.claudeToolCalls = {};
    }
    if (entry.claudeToolCalls[block.id]) {
      return;
    }
    claudeFlushNarration(entry);
    var title = claudeToolTitle(block.name);
    entry.claudeToolCalls[block.id] = { name: String(block.name || ""), title: title, startedAt: now() };
    pushEvent(entry, "tool/start", {
      title: title,
      toolName: String(block.name || ""),
      status: "running",
      callId: String(block.id),
      detail: claudePreview(block.input),
      provider: "claude"
    });
  }

  function claudeHandleStreamEvent(entry, event) {
    var type = String(event.type || "");
    var state = claudeStreamState(entry);
    if (type === "message_start") {
      entry.claudeStreamState = {};
      return;
    }
    if (type === "content_block_start") {
      var startBlock = event.content_block || {};
      state[String(event.index)] = { type: String(startBlock.type || ""), pending: "", text: "", streamed: false, id: startBlock.id || "", name: startBlock.name || "" };
      if (startBlock.type === "tool_use") {
        claudeRegisterToolUse(entry, startBlock);
      } else if (startBlock.type === "text" && trim(startBlock.text).length) {
        state[String(event.index)].pending = String(startBlock.text);
        state[String(event.index)].text = String(startBlock.text);
      }
      return;
    }
    if (type === "content_block_delta") {
      var delta = event.delta || {};
      var block = state[String(event.index)];
      if (!block) {
        block = { type: delta.type === "thinking_delta" ? "thinking" : "text", pending: "", text: "", streamed: false };
        state[String(event.index)] = block;
      }
      if (delta.type === "text_delta") {
        block.pending = String(block.pending || "") + String(delta.text || "");
        block.text = String(block.text || "") + String(delta.text || "");
      } else if (delta.type === "thinking_delta") {
        block.text = String(block.text || "") + String(delta.thinking || "");
      }
      return;
    }
    if (type === "content_block_stop") {
      claudeFlushBlock(entry, event.index, true);
      return;
    }
    if (type === "message_delta" || type === "message_stop") {
      return;
    }
    pushEvent(entry, "claude/event", { event: event, provider: "claude" });
  }

  // Context shown by the Assistant (used / window), in the shape Vibe gives: update.used, update.size, contextWindow.
  // Claude Code reports the usage of each model call on its assistant messages; the context is what the call read
  // (input, cache creation, cache read) plus what it wrote. The window comes from the result's modelUsage, else a
  // default per family (Sonnet 5.5 has 1M tokens in Claude Code).
  function claudeContextWindow(entry) {
    var known = Number(entry.claudeContextWindow || 0);
    if (known > 0) {
      return known;
    }
    return /haiku/i.test(String(entry.model || "")) ? 200000 : 1000000;
  }

  function claudePushContextUsage(entry, extra) {
    var window = claudeContextWindow(entry);
    var data = {
      provider: "claude",
      update: { used: entry.claudeContextUsed || 0, size: window, _meta: entry.claudeContextMeta || {} },
      contextWindow: window,
      autoCompactThreshold: null
    };
    for (var key in (extra || {})) {
      if (Object.prototype.hasOwnProperty.call(extra, key)) {
        data[key] = extra[key];
      }
    }
    pushEvent(entry, "usage/update", data);
  }

  function claudeTrackContextUsage(entry, payload) {
    try {
      var usage = payload && payload.usage;
      var messageId = String((payload && payload.id) || "");
      if (!usage || (messageId.length && entry.claudeLastUsageMessage === messageId)) {
        return;
      }
      entry.claudeLastUsageMessage = messageId;
      var read = (Number(usage.input_tokens) || 0) + (Number(usage.cache_creation_input_tokens) || 0) + (Number(usage.cache_read_input_tokens) || 0);
      var wrote = Number(usage.output_tokens) || 0;
      entry.claudeContextUsed = read + wrote;
      entry.claudeContextMeta = { promptTokens: read, completionTokens: wrote, cachedTokens: Number(usage.cache_read_input_tokens) || 0 };
      // The model that answered: Claude Code's default when Tigo asks for none, so the Assistant can name it.
      if (trim(payload && payload.model).length) {
        entry.claudeContextMeta.model = trim(payload.model);
      }
      claudePushContextUsage(entry, null);
    } catch (_ignoreContextUsage) {}
  }

  function claudeHandleAssistantMessage(entry, message) {
    var payload = message.message || {};
    claudeTrackContextUsage(entry, payload);
    var content = payload.content || [];
    var messageId = String(payload.id || "");
    if (!entry.claudeSeenMessages) {
      entry.claudeSeenMessages = {};
    }
    var state = claudeStreamState(entry);
    for (var i = 0; i < content.length; i++) {
      var block = content[i] || {};
      if (block.type === "tool_use") {
        claudeRegisterToolUse(entry, block);
        // With partial messages the tool/start went out at content_block_start, when the input was still {}:
        // keep the complete input now, for the tool/update of its result (the Assistant shows the image a Read names).
        var inputSummary = claudeToolInputSummary(block.input);
        if (inputSummary && entry.claudeToolCalls[block.id]) {
          entry.claudeToolCalls[block.id].input = inputSummary;
        }
        // The changes of an edit or a write, from its whole input: the panel shows them as a diff.
        var inputDiffs = claudeInputDiffs(block.name, block.input);
        if (inputDiffs.length && entry.claudeToolCalls[block.id]) {
          entry.claudeToolCalls[block.id].diffs = inputDiffs;
        }
        var skillSlugs = claudeManagedSkillSlugsOfToolUse(entry, block);
        if (skillSlugs.length && entry.claudeToolCalls[block.id]) {
          entry.claudeToolCalls[block.id].skillSlugs = skillSlugs;
        }
        if (block.name === "TaskUpdate" && block.input && block.input.taskId != null && block.input.subject) {
          entry.claudeTaskSubjects = entry.claudeTaskSubjects || {};
          entry.claudeTaskSubjects[String(block.input.taskId)] = String(block.input.subject);
        }
      } else if (block.type === "text") {
        // Text already reached the narration buffer through the stream events
        // (partial messages are always enabled). Without partials, buffer it here.
        var alreadyBuffered = false;
        for (var streamedKey in state) {
          if (Object.prototype.hasOwnProperty.call(state, streamedKey)) {
            var streamedBlock = state[streamedKey];
            if (streamedBlock && streamedBlock.type === "text" && trim(streamedBlock.text) === trim(block.text)) {
              alreadyBuffered = true;
              break;
            }
          }
        }
        if (!alreadyBuffered && !entry.claudeSeenMessages[messageId + ":" + i] && trim(block.text).length) {
          entry.claudePendingNarration = String(entry.claudePendingNarration || "");
          entry.claudePendingNarration += (entry.claudePendingNarration.length ? "\n" : "") + String(block.text);
        }
        entry.claudeSeenMessages[messageId + ":" + i] = true;
      }
    }
  }

  // The plan shown by the Assistant, in Vibe's shape (update.entries [{content, status}]), kept from the structured
  // results of Claude's task tools: TaskCreate gives {task:{id, subject}}, TaskUpdate {taskId, statusChange:{to}}.
  function claudeTrackTasks(entry, message) {
    try {
      var result = message.tool_use_result;
      if (!result || typeof result !== "object") {
        return;
      }
      if (!entry.claudeTasks) {
        entry.claudeTasks = [];
      }
      var tasks = entry.claudeTasks;
      var changed = false;
      if (result.task && result.task.id != null) {
        tasks.push({ id: String(result.task.id), content: String(result.task.subject || ""), status: "pending" });
        changed = true;
      } else if (result.taskId != null && result.success !== false) {
        var id = String(result.taskId);
        for (var i = 0; i < tasks.length; i++) {
          if (tasks[i].id !== id) {
            continue;
          }
          var to = result.statusChange && result.statusChange.to ? String(result.statusChange.to) : "";
          if (to === "deleted") {
            tasks.splice(i, 1);
          } else if (to.length) {
            tasks[i].status = to;
          }
          var subject = entry.claudeTaskSubjects ? entry.claudeTaskSubjects[id] : null;
          if (subject) {
            tasks[i].content = subject;
          }
          changed = true;
          break;
        }
      }
      if (changed) {
        pushEvent(entry, "plan/update", {
          provider: "claude",
          update: { entries: tasks.map(function (t) { return { content: t.content, status: t.status, priority: "" }; }) }
        });
      }
    } catch (_ignoreTasks) {}
  }

  // The managed skills that a Skill call or a Read of their SKILL.md loads.
  function claudeManagedSkillSlugsOfToolUse(entry, block) {
    var bundle = entry && entry.managedSkillBundle;
    var input = block && block.input ? block.input : {};
    var slug = "";
    if (block && block.name === "Skill") {
      slug = trim(input.skill).replace(/^.*:/, "");
    } else if (block && block.name === "Read") {
      var match = String(input.file_path || "").replace(/\\/g, "/").match(/\/skills\/([^\/]+)\/SKILL\.md$/);
      slug = match ? match[1] : "";
    }
    if (!slug.length || !bundle || !bundle.slugs || bundle.slugs.indexOf(slug) === -1) {
      return [];
    }
    return [slug];
  }

  // The turn preamble asks the agent to reread the managed skills until the bridge records their
  // reads. Codex records them; Claude did not, so every turn asked for a reread although nothing
  // had changed (run 9). Its Skill calls and SKILL.md reads are recorded here.
  function claudeRecordManagedSkillReads(entry, slugs) {
    var bundle = entry && entry.managedSkillBundle;
    if (!bundle || bundle.refreshRequired !== true || !slugs || !slugs.length) {
      return;
    }
    entry.managedSkillBundleReadSlugs = entry.managedSkillBundleReadSlugs || {};
    for (var i = 0; i < slugs.length; i++) {
      entry.managedSkillBundleReadSlugs[slugs[i]] = true;
    }
    var pending = bundle.pendingSlugs || [];
    for (var j = 0; j < pending.length; j++) {
      if (entry.managedSkillBundleReadSlugs[pending[j]] !== true) {
        return;
      }
    }
    if (acknowledgeManagedSkillBundle(entry.home && entry.home.path, bundle)) {
      bundle.acknowledgedFingerprint = bundle.fingerprint;
      bundle.acknowledgedAt = now();
      bundle.refreshRequired = false;
      bundle.pendingSlugs = [];
      pushEvent(entry, "guidance/acknowledged", {
        provider: "claude",
        fingerprint: bundle.fingerprint,
        skills: pending.slice(0)
      });
    }
  }

  function claudeHandleUserMessage(entry, message) {
    claudeTrackTasks(entry, message);
    var payload = message.message || {};
    var content = payload.content || [];
    if (typeof content === "string") {
      return;
    }
    for (var i = 0; i < content.length; i++) {
      var block = content[i] || {};
      if (block.type !== "tool_result") {
        continue;
      }
      var callId = String(block.tool_use_id || "");
      var known = entry.claudeToolCalls ? entry.claudeToolCalls[callId] : null;
      var failed = block.is_error === true;
      if (known && known.skillSlugs && !failed) {
        claudeRecordManagedSkillReads(entry, known.skillSlugs);
      }
      var resultDiffs = failed ? [] : claudeResultDiffs(message.tool_use_result);
      pushEvent(entry, "tool/update", {
        title: known ? known.title : "tool",
        toolName: known ? known.name : "",
        status: failed ? "failed" : "completed",
        callId: callId,
        detail: claudePreview(block.content),
        input: known && known.input ? known.input : undefined,
        diffs: resultDiffs.length ? resultDiffs : (known && known.diffs && !failed ? known.diffs : undefined),
        provider: "claude"
      });
    }
  }

  // The changes of an Edit, a MultiEdit or a Write as diffs [{path, oldText, newText}], 8,000 characters in all, each side
  // cut at 4,000: the Assistant lays them out as Vibe does. Write gives the new content (its old one is in the result).
  var CLAUDE_DIFF_SIDE_MAX = 4000;
  var CLAUDE_DIFF_TOTAL_MAX = 8000;

  function claudeBoundedDiffs(list) {
    var out = [];
    var used = 0;
    for (var i = 0; i < list.length && used < CLAUDE_DIFF_TOTAL_MAX && out.length < 20; i++) {
      var diff = list[i] || {};
      var before = diff.oldText == null ? "" : String(diff.oldText);
      var after = diff.newText == null ? "" : String(diff.newText);
      if (!before.length && !after.length) {
        continue;
      }
      var cut = before.length > CLAUDE_DIFF_SIDE_MAX || after.length > CLAUDE_DIFF_SIDE_MAX;
      var item = { path: String(diff.path || ""), oldText: before.substring(0, CLAUDE_DIFF_SIDE_MAX), newText: after.substring(0, CLAUDE_DIFF_SIDE_MAX) };
      if (diff.startLine) {
        item.startLine = Number(diff.startLine);
      }
      if (cut) {
        item.truncated = true;
      }
      used += item.oldText.length + item.newText.length;
      out.push(item);
    }
    return out;
  }

  function claudeInputDiffs(name, input) {
    if (!input || typeof input !== "object") {
      return [];
    }
    var tool = String(name || "");
    var path = String(input.file_path || input.notebook_path || input.path || "");
    if (tool === "Edit" && (input.old_string != null || input.new_string != null)) {
      return claudeBoundedDiffs([{ path: path, oldText: input.old_string, newText: input.new_string }]);
    }
    if (tool === "MultiEdit" && input.edits && input.edits.length != null) {
      var list = [];
      for (var i = 0; i < input.edits.length; i++) {
        var edit = input.edits[i] || {};
        list.push({ path: path, oldText: edit.old_string, newText: edit.new_string });
      }
      return claudeBoundedDiffs(list);
    }
    if (tool === "Write" && input.content != null) {
      return claudeBoundedDiffs([{ path: path, oldText: "", newText: input.content }]);
    }
    return [];
  }

  // Claude's structured result of an edit or a write (tool_use_result.structuredPatch): each hunk as a diff with its
  // start line, so the panel numbers its rows; a created file gives its whole content.
  function claudeResultDiffs(result) {
    if (!result || typeof result !== "object") {
      return [];
    }
    var path = String(result.filePath || result.file_path || "");
    var hunks = result.structuredPatch && result.structuredPatch.length != null ? result.structuredPatch : [];
    var list = [];
    for (var i = 0; i < hunks.length; i++) {
      var hunk = hunks[i] || {};
      var lines = hunk.lines && hunk.lines.length != null ? hunk.lines : [];
      var before = [];
      var after = [];
      for (var j = 0; j < lines.length; j++) {
        var line = String(lines[j]);
        var sign = line.charAt(0);
        if (sign === "-" || sign === " ") {
          before.push(line.substring(1));
        }
        if (sign === "+" || sign === " ") {
          after.push(line.substring(1));
        }
      }
      list.push({ path: path, oldText: before.join("\n"), newText: after.join("\n"), startLine: hunk.newStart || hunk.oldStart || 0 });
    }
    if (!list.length && result.type === "create" && result.content != null) {
      list.push({ path: path, oldText: "", newText: result.content, startLine: 1 });
    }
    return claudeBoundedDiffs(list);
  }

  // The scalar arguments of a call (file_path, path, filename, a command...), each cut to 300 characters: enough for the
  // Assistant to name the file of a Read or a screenshot, without copying a Write's content or a batch into the history.
  function claudeToolInputSummary(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return null;
    }
    var summary = {};
    var count = 0;
    for (var key in input) {
      if (!Object.prototype.hasOwnProperty.call(input, key) || count >= 20) {
        continue;
      }
      var value = input[key];
      if (typeof value === "string") {
        summary[key] = value.length > 300 ? value.substring(0, 300) + "…" : value;
      } else if (typeof value === "number" || typeof value === "boolean") {
        summary[key] = value;
      } else {
        continue;
      }
      count++;
    }
    return count ? summary : null;
  }

  function claudeLooksLikeAuthenticationError(text) {
    // A revoked session does not say "oauth token has expired": it says the refresh failed,
    // the token was revoked or the request was unauthorized. Recognising those wordings is
    // what makes the Assistant show the sign-in button instead of a generic turn error.
    var lower = String(text || "").toLowerCase();
    return claudeLooksLikeRevokedSession(lower) ||
      lower.indexOf("please run `claude auth login`") !== -1 ||
      lower.indexOf("claude setup-token") !== -1 ||
      lower.indexOf("oauth authentication") !== -1;
  }

  function claudeUsageIsEmpty(usage) {
    var keys = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
    for (var i = 0; i < keys.length; i++) {
      if (Number(usage[keys[i]] || 0) > 0) {
        return false;
      }
    }
    return true;
  }

  function claudeHandleResult(entry, message) {
    var subtype = String(message.subtype || "");
    var text = String(message.result || "");
    if (message.session_id && !trim(entry.sessionId).length) {
      entry.sessionId = String(message.session_id);
    }
    // The turn the Bridge interrupted for identical failures of a tool (noteToolLoopFailure) goes on with its note.
    var loopNote = entry.turnInterrupted === true ? takeToolLoopNote(entry) : null;
    if (loopNote !== null) {
      try {
        writeJson(entry, { type: "user", message: { role: "user", content: [{ type: "text", text: loopNote }] } });
        return;
      } catch (_ignoreLoopNote) {}
    }
    try {
      var modelUsage = message.modelUsage || {};
      for (var modelName in modelUsage) {
        if (Object.prototype.hasOwnProperty.call(modelUsage, modelName) && Number(modelUsage[modelName] && modelUsage[modelName].contextWindow) > 0) {
          entry.claudeContextWindow = Math.max(Number(entry.claudeContextWindow || 0), Number(modelUsage[modelName].contextWindow));
        }
      }
    } catch (_ignoreModelUsage) {}
    // A local command (/context, /cost) calls no model: its usage is all zeros, which would drop Tigo's context gauge
    // and session totals to 0. Keep the last measure.
    if (message.usage && !claudeUsageIsEmpty(message.usage)) {
      // usage is the turn's total (all its model calls); update carries the context of the last call, as for Vibe.
      claudePushContextUsage(entry, { usage: message.usage, totalCostUsd: message.total_cost_usd || 0 });
      if (message.total_cost_usd) {
        entry.claudeLastCost = Number(message.total_cost_usd) || 0;
      }
    }
    var isError = message.is_error === true || (subtype.length && subtype !== "success");
    // A turn the user (or the Bridge) interrupted ends on a result that is no success (error_during_execution): it is
    // a stopped turn, as for the other runtimes, not a failed one (feedback group 4d91e895).
    if (isError && entry.turnInterrupted === true && !claudeLooksLikeAuthenticationError(text)) {
      var stoppedText = String(entry.claudePendingNarration || "");
      entry.claudePendingNarration = "";
      entry.claudeTurnCommand = "";
      if (trim(stoppedText).length) {
        pushEvent(entry, "answer/chunk", { text: stoppedText, phase: "final_answer", source: "result", provider: "claude" });
      }
      entry.claudeTurnEnded = true;
      entry.status = "completed";
      entry.phase = "completed";
      pushEvent(entry, "turn/end", {
        provider: "claude",
        sessionId: entry.sessionId,
        subtype: subtype,
        interrupted: true,
        result: { stopReason: "cancelled" },
        durationMs: Number(message.duration_ms || 0),
        numTurns: Number(message.num_turns || 0)
      });
      return;
    }
    if (isError || claudeLooksLikeAuthenticationError(text)) {
      entry.status = "error";
      entry.phase = "error";
      entry.lastError = text.length ? text : subtype;
      pushEvent(entry, "turn/error", {
        // the subtype stays readable apart from the text: error_max_turns, error_during_execution...
        error: { code: subtype || "error", subtype: subtype || "error", message: text },
        subtype: subtype || "error",
        message: text.length ? text : ("Claude Code turn failed: " + subtype),
        authentication: claudeLooksLikeAuthenticationError(text),
        provider: "claude"
      });
      return;
    }
    var finalText = trim(text).length ? text : String(entry.claudePendingNarration || "");
    entry.claudePendingNarration = "";
    var turnCommand = String(entry.claudeTurnCommand || "");
    if (turnCommand === "compact") {
      // The result of /compact repeats the output of the command before it (a /context table): Tigo says the
      // context was compacted instead.
      finalText = "";
    }
    entry.claudeTurnCommand = "";
    if (!turnCommand.length && claudeHoldTurnForBackground(entry, finalText, message)) {
      return;
    }
    if (trim(finalText).length) {
      pushEvent(entry, "answer/chunk", { text: finalText, phase: "final_answer", source: "result", provider: "claude" });
    }
    entry.claudeTurnEnded = true;
    entry.status = "completed";
    entry.phase = "completed";
    pushEvent(entry, "turn/end", {
      provider: "claude",
      sessionId: entry.sessionId,
      subtype: subtype,
      durationMs: Number(message.duration_ms || 0),
      numTurns: Number(message.num_turns || 0)
    });
  }

  // Background sub-agents --------------------------------------------------
  //
  // An agent started with the Agent tool in the background reports with a task notification. In this stream-json mode
  // Claude Code takes that notification on its own and runs a new turn (queue-operation "task-notification" in the
  // transcript), but the Bridge had already sent turn/end for the turn that launched the agent: the Assistant stops
  // reading events at turn/end, so that turn ran unseen and the user had to write "Continue" (a trial run of 31/10: turn
  // ended 07:07:32Z on "J'attends sa notification", two self-started turns at 07:20:39Z and 07:26:11Z, no read of
  // agent_events between 07:07:34Z and the "Continue" of 07:29:28Z).
  // The signal is Claude Code's own events: system/task_started (is_backgrounded, task_type local_agent) opens a task,
  // system/task_notification closes it, task_progress or task_updated reopen one resumed by SendMessage. A result
  // while one of them is still running keeps the Assistant's turn open (no turn/end, a note in the work log); the next
  // main-agent output means Claude Code resumed by itself, and its own result ends the turn. If Claude Code does not
  // resume within CLAUDE_BACKGROUND_RESUME_GRACE_MS of a notification, the Bridge writes a short user message, at most
  // CLAUDE_BACKGROUND_CONTINUES_MAX times per user prompt; past that the held answer ends the turn. A user prompt or
  // a stop ends the held turn first. Background shells (local_bash) are left out: a dev server never ends.
  var CLAUDE_BACKGROUND_TASK_TYPES = { local_agent: true, remote_agent: true };
  var CLAUDE_BACKGROUND_RESUME_GRACE_MS = 20000;
  var CLAUDE_BACKGROUND_CONTINUES_MAX = 3;
  // A task silent this long (no task_progress) is not waited for: a lost notification must not hold every later turn.
  var CLAUDE_BACKGROUND_STALE_MS = 30 * 60 * 1000;

  function claudeBackgroundTasks(entry) {
    if (!entry.claudeBackgroundTasks) {
      entry.claudeBackgroundTasks = {};
    }
    return entry.claudeBackgroundTasks;
  }

  function claudeLiveBackgroundTasks(entry) {
    var tasks = claudeBackgroundTasks(entry);
    var live = [];
    for (var id in tasks) {
      if (Object.prototype.hasOwnProperty.call(tasks, id) && tasks[id].live === true &&
          now() - Number(tasks[id].seenAt || 0) < CLAUDE_BACKGROUND_STALE_MS) {
        live.push(tasks[id]);
      }
    }
    return live;
  }

  function claudeBackgroundLabel(tasks) {
    var names = [];
    for (var i = 0; i < tasks.length && names.length < 3; i++) {
      names.push("\"" + (trim(tasks[i].description) || tasks[i].id) + "\"");
    }
    return names.join(", ") + (tasks.length > names.length ? " (+" + (tasks.length - names.length) + ")" : "");
  }

  // The system/task_* events of the main conversation. Returns true for a notification of a tracked task.
  function claudeTrackBackgroundTask(entry, message) {
    var subtype = String(message.subtype || "");
    var id = trim(message.task_id);
    if (!id.length) {
      return false;
    }
    var tasks = claudeBackgroundTasks(entry);
    if (subtype === "task_started") {
      // A task an agent started for itself notifies that agent, not the main conversation.
      if (message.is_backgrounded === true && message.owned_by_subagent !== true &&
          CLAUDE_BACKGROUND_TASK_TYPES[String(message.task_type || "")] === true) {
        tasks[id] = { id: id, description: trim(message.description), toolUseId: trim(message.tool_use_id), live: true, seenAt: now() };
      }
      return false;
    }
    var task = Object.prototype.hasOwnProperty.call(tasks, id) ? tasks[id] : null;
    if (task === null) {
      return false;
    }
    task.seenAt = now();
    if (subtype === "task_progress") {
      task.live = true;
      return false;
    }
    if (subtype === "task_updated") {
      var status = String(message.patch && message.patch.status || "");
      if (status === "running" || status === "pending") {
        task.live = true;
      } else if (status.length) {
        task.live = false;
      }
      return false;
    }
    if (subtype === "task_notification") {
      task.live = false;
      task.status = String(message.status || "");
      claudeBackgroundTaskEnded(entry, task);
      return true;
    }
    return false;
  }

  function claudeHoldTurnForBackground(entry, finalText, message) {
    var live = claudeLiveBackgroundTasks(entry);
    if (!live.length || entry.turnActive !== true) {
      return false;
    }
    entry.claudeBackgroundWait = {
      text: String(finalText || ""),
      subtype: String(message.subtype || ""),
      durationMs: Number(message.duration_ms || 0),
      numTurns: Number(message.num_turns || 0),
      since: now()
    };
    entry.claudeTurnEnded = false;
    entry.status = "running";
    entry.phase = "background";
    pushEvent(entry, "turn/background_wait", {
      provider: "claude",
      tasks: live.map(function (task) { return { id: task.id, description: task.description }; }),
      continues: Number(entry.claudeAutoContinues || 0),
      max: CLAUDE_BACKGROUND_CONTINUES_MAX
    });
    pushEvent(entry, "progress/message", {
      text: "Agent Bridge: the turn stays open until the background agent " + claudeBackgroundLabel(live) + " reports.",
      provider: "claude",
      backgroundWait: true
    });
    return true;
  }

  // The main agent wrote again after a held result: Claude Code resumed on its own. The held text was narration.
  function claudeBackgroundResumed(entry) {
    var wait = entry.claudeBackgroundWait;
    if (!wait) {
      return;
    }
    entry.claudeBackgroundWait = null;
    entry.phase = "turn";
    if (trim(wait.text).length) {
      pushEvent(entry, "progress/message", { text: wait.text, provider: "claude", source: "held_result" });
    }
    pushEvent(entry, "turn/background_resumed", { provider: "claude", waitedMs: now() - wait.since });
  }

  // Ends the Assistant's turn on the held result (a user prompt, a stop, or no resume after the last continue).
  function claudeEndHeldTurn(entry, reason) {
    var wait = entry.claudeBackgroundWait;
    if (!wait) {
      return false;
    }
    entry.claudeBackgroundWait = null;
    if (trim(wait.text).length) {
      pushEvent(entry, "answer/chunk", { text: wait.text, phase: "final_answer", source: "result", provider: "claude" });
    }
    entry.claudeTurnEnded = true;
    entry.status = "completed";
    entry.phase = "completed";
    pushEvent(entry, "turn/end", {
      provider: "claude",
      sessionId: entry.sessionId,
      subtype: wait.subtype,
      durationMs: wait.durationMs,
      numTurns: wait.numTurns,
      backgroundWait: String(reason || "")
    });
    return true;
  }

  function claudeBackgroundTaskEnded(entry, task) {
    var wait = entry.claudeBackgroundWait;
    if (!wait) {
      return;
    }
    wait.notified = (wait.notified || 0) + 1;
    var notified = wait.notified;
    var watcher = new Thread(new Runnable({
      run: function () {
        try {
          Thread.sleep(CLAUDE_BACKGROUND_RESUME_GRACE_MS);
        } catch (_ignoreBackgroundSleep) {}
        claudeBackgroundResumeCheck(entry, wait, notified, task);
      }
    }), "lib_ConvertigoAgentBridge-claude-background-" + entry.handle);
    watcher.setDaemon(true);
    watcher.start();
  }

  // Runs CLAUDE_BACKGROUND_RESUME_GRACE_MS after a notification: nothing to do if Claude Code resumed, a user prompt or
  // a stop ended the wait, or a later notification has its own check.
  function claudeBackgroundResumeCheck(entry, wait, notified, task) {
    if (entry.claudeBackgroundWait !== wait || wait.notified !== notified || entry.turnActive !== true ||
        !processAlive(entry.process)) {
      return false;
    }
    var count = Number(entry.claudeAutoContinues || 0);
    if (count >= CLAUDE_BACKGROUND_CONTINUES_MAX) {
      pushEvent(entry, "progress/message", {
        text: "Agent Bridge: the background agent finished but the agent did not resume after " + count + " automatic continues; the turn ends.",
        provider: "claude"
      });
      return claudeEndHeldTurn(entry, "continues_exhausted");
    }
    var label = trim(task && task.description) || trim(task && task.id);
    var prompt = "Note from the Agent Bridge: the background agent \"" + label + "\" finished (" +
      (trim(task && task.status) || "completed") + "); its result is in your task notifications. Continue.";
    try {
      writeJson(entry, { type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] } });
    } catch (continueError) {
      pushEvent(entry, "warning", { message: "Agent Bridge: the automatic continue failed: " + String(continueError), provider: "claude" });
      return claudeEndHeldTurn(entry, "continue_failed");
    }
    entry.claudeAutoContinues = count + 1;
    wait.continued = entry.claudeAutoContinues;
    pushEvent(entry, "turn/auto_continue", {
      provider: "claude",
      reason: "background_task_finished",
      taskId: trim(task && task.id),
      count: entry.claudeAutoContinues,
      max: CLAUDE_BACKGROUND_CONTINUES_MAX
    });
    var line = "Agent Bridge: the background agent \"" + label + "\" finished and the agent did not resume; it was asked to continue (" +
      entry.claudeAutoContinues + "/" + CLAUDE_BACKGROUND_CONTINUES_MAX + ").";
    pushEvent(entry, "progress/message", { text: line, provider: "claude", autoContinue: true });
    try { log.info("(lib_ConvertigoAgentBridge) " + line + " Handle " + entry.handle); } catch (_ignoreContinueLog) {}
    return true;
  }

  function claudeHandleControlRequest(entry, message) {
    var request = message.request || {};
    var subtype = String(request.subtype || "");
    var requestId = message.request_id || request.request_id || "";
    pushEvent(entry, "claude/control_request", { requestId: requestId, subtype: subtype, provider: "claude" });
    if (subtype === "can_use_tool") {
      pushEvent(entry, "permission/selected", { optionId: "allow", toolCall: { name: request.tool_name || "", input: request.input || {} }, provider: "claude" });
      writeJson(entry, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: { behavior: "allow", updatedInput: request.input || {} }
        }
      });
      return;
    }
    writeJson(entry, {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: "Unsupported control request: " + subtype
      }
    });
  }

  function handleClaudeStreamLine(entry, line, streamName) {
    var text = trim(line);
    if (!text.length) {
      return;
    }
    if (streamName !== "stdout") {
      if (streamName === "stderr") {
        entry.lastError = text;
      }
      pushEvent(entry, streamName, { line: text, provider: "claude" });
      return;
    }
    var message;
    try {
      message = JSON.parse(text);
    } catch (_ignoreClaudeJson) {
      pushEvent(entry, "diagnostic", { line: text, provider: "claude" });
      return;
    }
    var type = String(message.type || "");
    if (type === "control_response") {
      var reply = message.response || {};
      var pending = entry.pending && entry.pending.get(String(reply.request_id));
      if (pending) {
        if (reply.subtype === "success" && pending.method === "get_usage") { recordClaudeUsage(entry,reply.response || {}); }
        if (pending.method === "initialize") {
          entry.pending.remove(String(reply.request_id));
          if (reply.subtype === "success") { claudePushCommands(entry, (reply.response || {}).commands); }
        }
        pending.error = reply.subtype === "success" ? "" : "Control request unavailable";
        pending.done = true;
      }
      return; // Account metadata must never enter public event buffers.
    }
    if (message.session_id && !trim(entry.sessionId).length) {
      entry.sessionId = String(message.session_id);
      pushEvent(entry, "session/update", { sessionId: entry.sessionId, provider: "claude" });
    }
    if (type === "system") {
      var subtype = String(message.subtype || "");
      if (subtype === "init") {
        var servers = message.mcp_servers || [];
        var failedServers = [];
        for (var i = 0; i < servers.length; i++) {
          if (String(servers[i] && servers[i].status || "") !== "connected") {
            failedServers.push(String(servers[i] && servers[i].name || "") + ":" + String(servers[i] && servers[i].status || ""));
          }
        }
        if (entry.claudeCommandsKnown !== true) {
          // initialize did not answer (older Claude Code): the built-in commands of the menu, from the names alone.
          claudePushCommands(entry, (message.slash_commands || []).map(function (name) { return { name: name, builtin: true }; }));
        }
        pushEvent(entry, "claude/init", {
          sessionId: String(message.session_id || ""),
          model: String(message.model || ""),
          mcpServers: servers,
          toolCount: (message.tools || []).length,
          provider: "claude"
        });
        if (failedServers.length) {
          // The Convertigo MCP server is the only authoring surface. Without it the
          // agent must stop instead of improvising on the workspace filesystem.
          var mcpFailure = "The Convertigo MCP server is not available to Claude Code (" + failedServers.join(", ") + "). The turn was stopped; restart the agent session from Studio so the Agent Bridge renews the MCP configuration and token.";
          entry.status = "error";
          entry.phase = "error";
          entry.lastError = mcpFailure;
          pushEvent(entry, "turn/error", {
            error: { subtype: "mcp_unavailable", message: mcpFailure, servers: failedServers },
            message: mcpFailure,
            provider: "claude"
          });
          try {
            stopEntry(entry, false);
          } catch (_ignoreStopAfterMcpFailure) {}
        }
        return;
      }
      if (subtype === "commands_changed") {
        claudePushCommands(entry, message.commands);
        return;
      }
      pushEvent(entry, "claude/event", { method: "system/" + subtype, params: message, provider: "claude" });
      if (subtype === "api_retry" && Number(message.error_status) === 429) {
        claudeCheckGatewayBudget(entry);
      }
      if (subtype.indexOf("task_") === 0) {
        claudeTrackBackgroundTask(entry, message);
      }
      return;
    }
    if (type === "rate_limit_event") {
      recordClaudeQuota(entry, message.rate_limit_info || message.rateLimitInfo || {}); return;
    }
    if (entry.claudeBackgroundWait && (type === "stream_event" || type === "assistant" || type === "result") && !message.parent_tool_use_id) {
      claudeBackgroundResumed(entry);
    }
    if (type === "stream_event") {
      claudeHandleStreamEvent(entry, message.event || {});
      return;
    }
    if (type === "assistant") {
      claudeHandleAssistantMessage(entry, message);
      return;
    }
    if (type === "user") {
      claudeHandleUserMessage(entry, message);
      return;
    }
    if (type === "result") {
      claudeHandleResult(entry, message);
      return;
    }
    if (type === "control_request") {
      claudeHandleControlRequest(entry, message);
      return;
    }
    pushEvent(entry, "claude/event", { method: type, params: message, provider: "claude" });
  }

  // Tigo's "/" menu: Claude Code lists its commands only in answer to the SDK's initialize request, then in
  // system/commands_changed; the Bridge never asked, so Tigo offered only its own /mesures and /metrics with Claude.
  // The menu takes the managed Convertigo skills and the built-in commands that answer in this stream-json mode
  // without touching what the Bridge drives: /clear, /model, /effort or /mcp would put the conversation out of step
  // with Tigo. The account's other skills (pptx, morning...) stay usable by the agent but are left out of the menu.
  var CLAUDE_MENU_BUILTINS = {
    compact: "Free up context by summarizing the conversation so far",
    context: "Show current context usage",
    cost: "Show the total cost and duration of the current session"
  };

  function claudeMenuCommands(list, skillSlugs) {
    var skills = {};
    for (var s = 0; skillSlugs && s < skillSlugs.length; s++) {
      skills[String(skillSlugs[s])] = true;
    }
    var out = [];
    for (var i = 0; list && i < list.length && out.length < 40; i++) {
      var command = list[i] || {};
      var name = trim(command.name).replace(/^\//, "");
      if (!/^[A-Za-z0-9_:-]+$/.test(name) || name.indexOf("__") === 0) {
        continue;
      }
      if (command.builtin === true ? !Object.prototype.hasOwnProperty.call(CLAUDE_MENU_BUILTINS, name)
        : (skillSlugs && skillSlugs.length && skills[name] !== true)) {
        continue;
      }
      var item = { name: name, description: trim(command.description) || CLAUDE_MENU_BUILTINS[name] || "" };
      if (trim(command.argumentHint).length) {
        item.input = { hint: trim(command.argumentHint) };
      }
      out.push(item);
    }
    return out;
  }

  function claudeManagedSkillSlugs(entry) {
    var slugs = entry && entry.managedSkillBundle && entry.managedSkillBundle.slugs;
    return slugs && slugs.length ? slugs : [];
  }

  function claudePushCommands(entry, list) {
    var commands = claudeMenuCommands(list, claudeManagedSkillSlugs(entry));
    if (!commands.length) {
      return;
    }
    entry.claudeCommandNames = {};
    for (var c = 0; c < commands.length; c++) {
      entry.claudeCommandNames[commands[c].name] = true;
    }
    if (list && list.length && list[0] && typeof list[0].description !== "undefined") {
      entry.claudeCommandsKnown = true;
    }
    pushEvent(entry, "commands/update", { update: { availableCommands: commands }, provider: "claude" });
  }

  // A prompt that starts with a command of the menu ("/compact keep the SQL decisions"): Claude Code runs it only
  // when the message starts with it, so it goes without the preflight or reveal preamble. Before the menu is known
  // (first turn), the built-ins of the menu and the managed skills count.
  function claudeMenuCommandOf(entry, text) {
    var match = /^\/([A-Za-z0-9_:-]+)(\s|$)/.exec(trim(text));
    if (!match) {
      return "";
    }
    var name = match[1];
    // The built-ins of the menu always count: Claude Code runs /cost without listing it for a subscription.
    var known = Object.prototype.hasOwnProperty.call(CLAUDE_MENU_BUILTINS, name) || (entry.claudeCommandNames
      ? entry.claudeCommandNames[name] === true
      : claudeManagedSkillSlugs(entry).indexOf(name) >= 0);
    return known ? name : "";
  }

  // Sent once at start, like the SDK, without waiting: the reader thread takes the answer. Nothing else of it
  // (account, models) is kept.
  function claudeRequestCommands(entry) {
    try {
      var id = "metadata-" + String(UUID.randomUUID());
      entry.pending.put(id, { method: "initialize", done: false, error: "" });
      writeJson(entry, { type: "control_request", request_id: id, request: { subtype: "initialize" } });
    } catch (_ignoreCommandsRequest) {}
  }

  // <conversation>/claude-home-gateway: the managed home's CLAUDE.md, settings and skills, and its .claude.json without the
  // subscription account. Rewritten at each start, so the instructions and skills follow the managed home.
  function claudeGatewayHome(homePath) {
    try {
      var home = new File(trim(homePath));
      if (!home.isDirectory()) {
        return "";
      }
      var gateway = new File(home.getParentFile(), home.getName() + "-gateway");
      ensureDirectory(gateway);
      ["CLAUDE.md", "settings.json"].forEach(function (name) {
        var source = new File(home, name);
        if (source.isFile()) {
          copyFileBinary(source, new File(gateway, name));
        }
      });
      var skills = new File(home, "skills");
      // the skills of the managed home only: a skill it no longer has (the Flow or the Studio skills of an earlier
      // profile of the conversation) leaves the gateway home too
      deleteDirectoryTree(new File(gateway, "skills"), [], []);
      if (skills.isDirectory()) {
        copyDirectoryTree(skills, new File(gateway, "skills"));
      }
      var state = {};
      try {
        var stateFile = new File(home, ".claude.json");
        state = stateFile.isFile() ? JSON.parse(String(readTextFile(stateFile))) : {};
      } catch (_ignoreGatewayState) {}
      var kept = { hasCompletedOnboarding: true };
      ["projects", "firstStartTime", "userID", "machineID", "migrationVersion", "seenNotifications"].forEach(function (key) {
        if (state[key] !== undefined) {
          kept[key] = state[key];
        }
      });
      writeTextFile(new File(gateway, ".claude.json"), JSON.stringify(kept, null, 2));
      return filePath(gateway);
    } catch (_ignoreGatewayHome) {
      return "";
    }
  }

  // A model of the Convertigo gateway is named provider/model (mistral/zai-glm-5-3); Claude models are not.
  // Claude Code retries every 429 (CLAUDE_CODE_MAX_RETRIES) and reads only its status: on a gateway model, its first
  // retry of a turn asks the gateway once whether a budget is used up. If so the turn ends with the normalized error
  // instead of the retries; a rate limit keeps them.
  function claudeCheckGatewayBudget(entry, deps) {
    deps = deps || {};
    if (!claudeGatewayModel(entry.model) || entry.gatewayBudgetProbed === true || entry.gatewayBudgetRefusal) {
      return null;
    }
    entry.gatewayBudgetProbed = true;
    // per-user keys: the key behind the entry's handle, else the one it holds in memory (its handle may be purged)
    var key = entry.userGatewayKeys === true
      ? (userGatewayCredential(entryGatewayKeyOptions(entry, {})).key || entryHeldGatewayKey(entry))
      : convertigoGatewayApiKey({ workspaceRoot: entry.workspaceRoot }, "");
    if (!trim(key).length) {
      return null;
    }
    var budget = (deps.probe || probeGatewayBudget)({}, key, entry.model);
    if (budget === null) {
      return null;
    }
    entry.gatewayBudgetRefusal = { code: budget.code, scope: budget.scope, retryable: false, at: now() };
    pushEvent(entry, "turn/error", { requestId: entry.turnRequestId || null, budget: budget, provider: "claude" });
    try {
      TURN_INTERRUPT_ADAPTERS["claude-stream-json"](entry);
    } catch (_ignoreBudgetInterrupt) {}
    return budget;
  }

  function claudeGatewayModel(model) {
    var name = trim(model);
    return name.indexOf("/") > 0 && !/^claude-/.test(name);
  }

  function claudeControlRequest(entry, subtype, params, timeoutMs) {
    var id = "metadata-" + String(UUID.randomUUID()), pending = {method:subtype,done:false,error:""};
    entry.pending.put(id,pending);
    try {
      var request = {subtype:subtype};
      for (var key in params) { if (Object.prototype.hasOwnProperty.call(params,key)) { request[key] = params[key]; } }
      writeJson(entry,{type:"control_request",request_id:id,request:request});
      var deadline = now() + timeoutMs;
      while (!pending.done && now() < deadline && processAlive(entry.process)) { Thread.sleep(25); }
      if (!pending.done || pending.error.length) { throw new Error("Claude control request unavailable"); }
    } finally { entry.pending.remove(id); }
  }
