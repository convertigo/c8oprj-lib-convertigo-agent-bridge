# Convertigo Agent Bridge Notes

This project is the Convertigo-side runtime bridge for local AI agents such as
Codex and Vibe. Keep this file current when workflow decisions or runtime
contracts change, so another agent can resume the work without rediscovering the
same context.

## Convertigo Project Editing

- Do not hand-edit `_c8oProject/*.yaml` or `c8oProject.yaml`.
- Use the Convertigo MCP tools for every Convertigo object mutation, then verify
  the live tree with `databaseobject_tree_get` when needed.
- Direct edits are acceptable for plain source files such as `js/*.js`,
  `docs/*.md`, `README.md`, and this `AGENTS.md`.
- After editing JavaScript helpers, run `node --check` on the touched files.

## Runtime Scope

- Managed MCP client configuration, probes, session refreshes and internal
  sequences always mark requests as quiet. `requireCaller` runs the Bridge's
  `js/tigo_request_logs.js` after authentication for requests without raw
  credential parameters. The helper reads `agentbridge.mcp.nolog` at request
  time, so diagnostic changes take effect with the client's current configuration.
- For the public Assistant hosted at `assistant.convertigo.com`, backend-apps
  needs only `lib_ConvertigoAssistant`: do not deploy this Bridge or
  `lib_ConvertigoMCP` there. Both belong to the developer's local Studio stack.
  Publishing the three-project Studio bundle does not authorize deploying all
  three projects on backend-apps. A separate server/NoCode agent execution host
  has its own full-stack requirements.
- Default Studio workspace root is usually
  `/Users/nicolas/dev/convertigo/runtime-ConvertigoStudioHotfix/.metadata/.plugins/com.twinsoft.convertigo.studio`.
- Runtime agent files use the global symbol `assistant.agents.directory` when set;
  otherwise they live under `<workspaceRoot>/agents`. Do not infer the engine
  workspace from the repository or relocate existing data automatically.
- Do not commit generated runtime content from `<workspaceRoot>/agents`.
- Agent settings expose each managed CLI's installed version. Checking the
  latest available version is opt-in through `checkUpdates` and cached to avoid
  registry traffic during normal agent calls. The default cache is persisted for
  six hours in `<workspaceRoot>/agents/runtime-update-checks.json`. The same file
  also keeps the last discovered provider model catalog, default model, and
  default reasoning level so presence-only startup checks can hydrate the prompt
  bar without invoking the CLI. Use
  `refreshUpdateCheck` only for an explicit user refresh or immediately after an
  install/update.
- Startup environment checks must use `runtimePresenceOnly`. This checks known
  managed paths and `PATH` entries without invoking the CLI; full model
  discovery is deferred until configuration is opened or the agent starts.
- A full settings read probes each command once (`activeProbeMemo`, set by
  `C8O.agentBridge.settings` for the read only): `firstWorkingCommand` and the
  Playwright MCP probe answer from it. Codex is detected before and after its
  home is prepared, then Node and the Playwright MCP again for Claude; without
  it a No Code read ran `npm --version` six times, 10 s on test-nocode. Its
  timings line gives each provider's time (`providerMs`). Installs and starts
  never use the memo. Run `node --test tests/settings_probe_once.test.js`.
- Provider readiness requires both a usable managed runtime and locally
  configured authentication. Settings expose only authentication presence,
  status, source type, and the required action; never expose credential values.
  Codex accepts a scoped/user `auth.json` or `OPENAI_API_KEY`. Vibe accepts
  `MISTRAL_API_KEY` from the scoped/user `.vibe/.env` or process environment.
- Settings checks have a per-provider budget (`settingsTimeoutMs`, 25 s by
  default). The runtime probes, gateway requests and ACP discovery share it.
  A timed-out provider returns `settings_error` and never invalidates another
  provider's catalogue. Studio settings read providers in separate requests and
  contexts, so the first reply does not wait for the other checks. Static model
  fallbacks report `catalogLoaded: false` until a catalogue is really loaded.
- Aggregate and presence-only Codex settings use local state and the cached
  app-server verdict. A full Codex-only read makes at most one rate-limits
  probe for an expired managed login with a refresh credential. A definitive
  401/rejected refresh is cached against that credential file's revision and
  means `authentication_required`/`codex_login`. An expired source is not
  imported into another home. `CODEX_TEST_BINARY=<absolute path> node --test
  tests/settings_probe_once.test.js` runs the real Codex refresh fixture, with
  a synthetic home and a loopback 401.
- Settings are read with the displayed conversation's id in the request, also
  while its turn runs (a viewer opening it). Settings may only run the periodic
  orphan purge (`cleanupAgentStorage({workspaceRoot})`), never the public
  `cleanupStorage`: its request fallbacks pick up that id and the
  exact-conversation cleanup stops the agent process (Vibe journals
  "client interrupt", Codex also loses its conversation home). Run
  `node tests/settings_storage_cleanup.test.js` after changing this.
- When no provider is ready, settings must leave the default provider empty so
  the Assistant can ask the user to choose Vibe or Codex. Runtime setup may
  finish with `authentication_required`; session start must stop immediately in
  that state instead of spawning a process that will fail remotely.
- Runtime installation and updates are explicit operations. Codex updates use
  the managed `@openai/codex@latest` package and Vibe updates use the managed
  `mistral-vibe` package. Do not silently update a provider while starting or
  resuming a conversation.
- Runtime archive downloads must use the Convertigo engine HTTP client. Every
  network-capable child process started by the bridge, including npm, pip,
  Codex, and Vibe, must receive proxy variables derived from the engine
  `ProxyManager`, including bypass domains and the local NTLM bridge when
  applicable. Never log proxy URLs containing credentials.
- Engines exposing `ProcessUtils.configureProxyEnvironment(Map)` own the single
  subprocess proxy relay for manual and PAC modes, including anonymous, Basic
  and NTLM authentication. Apply it after all caller environment substitutions
  and before starting the process. Keep installer-specific aliases pointed at
  that same relay; never start another relay in this library.
- With that engine API, HTTP requests use `Engine.theApp.httpClient4` without a
  library-selected proxy or proxy authorization header. Older engines retain
  the manual configuration path and, in PAC mode (Studio 8.4.4 to 8.4.7), ask
  `ProxyManager.getPacInfos` for the route of the address the agent's model
  calls go to (the gateway in Convertigo mode): one route for the whole
  process, none for a command without a target. These engines answer "direct"
  when the PAC script fails (their log has the error). They cannot read an
  answer with several choices (`PROXY host:3128; DIRECT`), nor give a child
  process a PAC-selected NTLM proxy: both are refused before anything starts.
  Advise Studio 8.4.8 or later behind a PAC.
- Always retain loopback hosts in child `NO_PROXY`, even with the engine proxy
  disabled. An error of the PAC resolution must stop before spawning a network process.
  Gateway model discovery uses the engine HTTP client and the same proxy helper.
- The managed Vibe runtime is the 3.2 line from 3.2.2: installs ask pip for
  `mistral-vibe>=3.2.2,<3.3` (MANAGED_VIBE_LINE, MANAGED_VIBE_MINIMUM); generated configs
  enable the system trust store and turn telemetry off (see "Vibe 3.2 runtime"). Cover proxy changes with
  `node --test tests/proxy_transport.test.js` and preserve cached model fallback.
- Refresh model capabilities from the installed CLI after setup. A runtime
  update affects new agent processes/conversations; an already running process
  may keep its previous model catalog until it is restarted.
- Runtime presence checks must stop at the first usable executable. On Windows,
  remove surrounding double quotes from PATH entries and explicit command paths;
  skip candidates that cannot be inspected or canonicalized. One malformed PATH
  entry must never abort all provider settings. Run
  `node --test tests/windows_runtime_paths.test.js` after changing discovery.
  These tests model Windows filesystem failures; they do not replace native
  Windows installation validation. After enabling Windows long paths, restart
  Studio (a Windows reboot may also be needed). An older bundle is not a proven
  workaround: this discovery code predates the 0.4.x releases.

## Tigo's role in the agent instructions

- `tigoRoleRule(noCode)` (js/agent_bridge_common.js) is in the instructions of every agent: the No Code and Studio
  AGENTS.md of Vibe and Codex (`agentSkillInstructions`), the CLAUDE.md of Claude (`claudeInstructions`,
  `claudeFlowInstructions`), the Flow facade home (`vibeFlowFacadeAgents`), and a Studio Vibe home after the MCP's
  `_setupVibe` (`ensureVibeStudioRoleRule`, once, before the compaction rules). Tigo never compares Convertigo with
  other platforms nor recommends another product; asked to, it says so, states what blocks and offers the Convertigo
  routes, and stays honest. Run `node --test tests/tigo_role_rule.test.js`. The live check is
  `tests/preflight/role_live.py` of lib_ConvertigoMCP (one paid turn).

## Claude Code Integration

- Main file: `js/agent_bridge_claude.js`, loaded after the Codex file by
  `js/vibe_agent_bridge.js`. Sequences: `agent_claude_setup`, `agent_claude_start`,
  `agent_claude_prompt`, `agent_claude_close`.
- Protocol `claude-stream-json`: one resident `claude -p` process per handle,
  fed on stdin with `{"type":"user",...}` messages; `--resume <sessionId>` on
  restart. Model or effort changes restart the process, never a second one.
- Managed home is `<workspaceRoot>/agents/claude/homes/users/<id>/claude-home`
  (`CLAUDE_CONFIG_DIR`). MCP is declared in `convertigo-mcp.json` with
  `Bearer ${CONVERTIGO_MCP_TOKEN}` and passed with `--strict-mcp-config`; the
  token only exists in the process environment.
- Skills are delegated to `lib_ConvertigoMCP._setupClaude` with
  `configureMcp=false`; the bridge adds the `convertigo-studio` router.
  A Studio (generalist) Claude home holds both Legacy and Flow packs when Flow
  is available, and never receives `convertigo-nocode`. An explicit `flow`
  conversation gets the Flow pack only (see "Flow capability pack for Claude").
- Authentication mirrors Codex: sync `.credentials.json` from `~/.claude` or the
  user-scoped home, or import it from the macOS keychain; verify with
  `claude auth status`. Never log or return token values.
- Authentication probe cache keys use canonical CLI and home paths so Homebrew
  symlinks share one verdict. A successful login invalidates that entry in both
  memory and `agents/claude-auth-checks.json` once; repeated completed-login
  polls keep the new verdict cached. Run `node tests/claude_authentication.test.js`.
- Playwright viewer automation is not wired for Claude yet; `CLAUDE.md` tells
  the agent to report unvalidated browser proof instead of bypassing.
- Tests: `node tests/claude_provider.test.js`.

## Claude and Vibe viewer automation

- Claude and Vibe reuse the Codex viewer wiring: `ensureManagedViewerDebugPort`
  leases one JxBrowser debug port per conversation, the managed home becomes
  conversation-scoped, `X-Convertigo-Viewer-Debug-Port` is sent to the
  Convertigo MCP, and `@playwright/mcp` is installed in the provider npm prefix
  (`agents/claude/npm`, `agents/vibe/npm`) and declared as a stdio MCP server
  bound to `--cdp-endpoint http://127.0.0.1:<port> --shared-browser-context`.
- Claude declares it in the generated `convertigo-mcp.json`; Vibe declares it in
  the managed `config.toml` (`transport = "stdio"`). Settings probes
  (`discoverVibeSettings`) must pass `disableViewerDebugPortReservation` so they
  never lease ports.
- Playwright tool names are `mcp__playwright__browser_*` for Claude. A Claude
  conversation gets the Flow capability pack only with the `flow` profile
  (Codex and Vibe Studio homes get it with any Studio profile).
- Electron Studio: the engine runs with the Java system property
  `convertigo.studio.cdp.port`, the CDP port of the Studio agent browser (one
  browser for the whole Studio, one page, `about:blank` until the agent
  navigates it; no `Target.createTarget`; `Browser.close` ends it). The Eclipse
  Studio never sets it. With it (`studioAgentBrowserCdpPort`, a value that is
  not a port 1024-65535 is ignored), `ensureManagedViewerDebugPort` gives every
  conversation that would lease a port that port instead, with no lease file,
  and `resolvePlaywrightMcpCdpEndpoint` turns every endpoint it would resolve
  into `http://127.0.0.1:<port>` (a call that resolves none still resolves
  none). The agent instructions of the three runtimes describe that browser
  instead of the Studio JxBrowser, and a Codex or Vibe turn on it is prefixed by
  `withStudioAgentBrowserPrompt`, since their Studio homes take the viewer rules
  from the Convertigo skills. Run `node --test tests/electron_agent_browser.test.js`.
- No managed runtime offers `browser_run_code_unsafe` (`PLAYWRIGHT_MCP_EXCLUDED_TOOLS`):
  agents wrote whole Playwright programs with it instead of the dedicated tools.
  The provider runtime passes `--disallowedTools mcp__playwright__browser_run_code_unsafe`
  (`claudeCommand`); Codex and Vibe write `disabled_tools = ["browser_run_code_unsafe"]`
  in the `playwright` server of `config.toml` (a Vibe home records it in its
  intent, `playwrightDisabledTools`, so a home written before is written again
  once). Proofs go to `browser-verify` (low-code) or to the dedicated tools
  (navigate, snapshot, fill_form, click, type, evaluate, take_screenshot) for
  Flow and without a verifier; `browser_evaluate` stays. Never recommend the
  excluded tool in an instruction text. Run `node --test tests/playwright_tool_exclusion.test.js`.
- Every managed Playwright MCP server (Codex `config.toml`, Vibe `config.toml`,
  the provider runtime's `convertigo-mcp.json`) starts through the Playwright MCP
  guard: `node <agents>/guard/playwright-mcp-guard.cjs -- <the command as before>`
  (`playwrightMcpGuardedLaunch`; the shipped source is `node/playwright_guard.cjs`,
  copied when it differs). `browser_wait_for` takes `time` in seconds and stops at
  30; Mistral Large 4 passed milliseconds and waited 30 s each time (71 waits, 35 min
  of a 95-min run). The stdio proxy reads a numeric `time` above 30 and from 100 up
  as milliseconds, caps it to 0..30, says so in the `tools/list` description of
  `time`, and passes every other message, stderr, the exit code and signals through.
  Without the shipped file or a node, for a `.cmd`/`.bat` launcher on Windows, or
  with `agentbridge.playwright.guard=false`, the server starts as before. A Vibe home
  records `playwrightGuard` (`PLAYWRIGHT_MCP_GUARD_REVISION`) in its intent; bump it
  when the proxy changes. No Code homes have no Playwright server. Run
  `node --test tests/playwright_wait_guard.test.js`.
- A Vibe conversation's Playwright server gets `--files-dir <the temporary folder of
  the conversation>` before the `--` of the guard (`vibePlaywrightFilesDir`, the
  folder `agentTempDir` gives its turns: the start passes its working directory to
  `vibeSetup`, and the folder is in the config intent). Playwright MCP resolves a relative
  `filename` against the working directory, and a screenshot landed at the root of
  the Studio plugin folder: the guard saves the relative name of a capture
  (`browser_take_screenshot`, `browser_pdf_save`) in that folder, creating its
  subfolders, and leaves an absolute name, a name already in it, one that would leave
  it, and the other tools alone. The same folder is the `--output-dir` of Playwright: an
  allowed root of its file access, since the agent works in the folder of the selected
  project (Playwright 0.0.86 refused a named capture outside `<project>/.playwright-mcp`
  and `<project>`), and where the viewer downloads land (`downloads/`). The Vibe
  instructions say so. Codex and the provider runtime have no folder argument.
- Vibe keeps the tools of its MCP servers behind `search_tool_functions`, a model
  request of several seconds each time (two before the first browser proof of a
  frontend on Windows). The Vibe instructions name the Playwright tools as
  `run_typescript` calls them, `tools.mcp_playwright.browser_navigate({ url })` and the
  others (`VIBE_PLAYWRIGHT_TOOLS_RULE`), so that no search is needed, as for the rows
  of a No Code application (`noCodeRowsRule`). A Studio Vibe home takes its AGENTS.md
  from the Convertigo MCP project (`_setupVibe`): the rule is in the sections the Bridge
  writes there (`vibeFlowCliFlowSection`, `vibeFlowCliSection`, `vibeFlowFacadeAgents`)
  and in `agentSkillInstructions`. The other providers keep their names.
  Run `node tests/vibe_playwright_tool_names.test.js`.
- A Vibe or Codex agent works in the folder of the selected project
  (`agentWorkingDirectory`, `entry.workDir`: the process, the ACP session, the Codex
  threads, turns and exec run): the engine knows that folder (`projectDirectoryByName`),
  a project imported from Git included, which is not under the workspace (Eclipse
  records its place in `.metadata/.plugins/org.eclipse.core.resources/.projects/<name>/.location`).
  Without a selected project, the projects folder of the engine (`Engine.PROJECTS_PATH`).
  A folder the caller gives, other than the workspace root, is kept (a No Code session
  works in its own). The workspace root stays `entry.cwd`, the base of the temporary
  folders below. Claude keeps the workspace root: its sessions are stored by working
  directory, and `--resume` of an existing conversation needs the same one. Run
  `node --test tests/agent_working_directory.test.js`.
- Each conversation has a temporary folder for the agent's payloads, scripts and
  notes: `<cwd>/.agent-tmp/<conversation>` (`<session folder>/.agent-tmp` for a
  No Code Vibe session, inside what its sandbox writes). The start of each
  runtime creates it (`prepareAgentTempDir`, not for a settings probe), each
  turn names it first (`withAgentTempDirPrompt`, created again if it went away),
  and the instructions say to write temporary files there, never at the
  workspace or project root (a Studio agent had written `_mcp_payloads/` at the
  workspace root). Homes are often shared by a user's conversations, so the
  instruction files carry the rule and the turn carries the path. Nothing purges
  these folders yet. Run `node --test tests/agent_temp_dir.test.js`.

## Flow capability pack for Vibe

- A Vibe Studio home (provider `vibe` or the `convertigo` gateway, any non
  No Code profile, `flow` included) gets the Flow pack when
  `flowCapabilityAvailable()` holds, as `setupCodexStudio` does for Codex.
- `writeLocalVibeConfig` declares a second `[[mcp_servers]]`,
  `name = "convertigo-flow"` (the server the Flow skills name; its tools read
  `convertigo-flow_<tool>`), on `/api/flow-mcp` of the same engine with
  `toolsRevision=<flowMcpCatalogRevision()>`, the same static auth
  (`api_key_env = "CONVERTIGO_MCP_TOKEN"`) and X-Convertigo-* headers as
  `Convertigo`, plus `X-Convertigo-Guidance-Version`. The `Convertigo` server
  always stays on `/api/mcp` (`vibeLegacyMcpEndpoint`), even for a `flow`
  profile. The recorded intent carries `flowEndpoint` (only when the pack is
  present, so homes without Flow are not rewritten), and the reuse check reads
  the Flow url back from config.toml.
- After `_setupVibe`, `syncVibeFlowPack` copies the three Flow skills from
  `lib_flow_mcp/_flow/resources/skills`, adds them to `enabled_skills` (an
  explicit list hides every skill it does not name), adds
  `[tools.convertigo-flow_*]` permissions for `VIBE_FLOW_TOOL_NAMES` and the
  routing section of AGENTS.md (before the compaction rules). Without Flow it
  removes all of it. A missing Flow skill source is a configuration error.
- The Flow server is never an ACP session server. Vibe merges the session
  servers over config.toml by name (`WithUnionMerge(merge_key="name")`) and keeps
  the session entry whole: its config headers, `tool_timeout_sec` and
  `startup_timeout_sec` are dropped. That is also why `buildMcpServers` repeats
  `X-Convertigo-No-Log`, `X-Convertigo-Reveal-Mode` and
  `X-Convertigo-Guidance-Version` on the session `Convertigo` server: the ones
  of config.toml never reached the engine.
- One MCP facade for a Flow conversation (`vibeFlowFacade`), unless it has Flow
  by the c8o command (see that section): when the
  conversation profile is `flow` (explicit, or a Flow primary project), the
  Vibe home declares `convertigo-flow` only, in config.toml (no `Convertigo`
  entry, no ACP session server), and the Convertigo tools a Flow project needs
  come through the relay of lib_flow_mcp (`LEGACY_RELAY_TOOLS`).
  `lib_ConvertigoMCP._setupVibe` is not run for such a home:
  `setupVibeFlowFacadeHome` writes its AGENTS.md (no Legacy guidance), the
  plan sync hook, `enabled_skills` with the Flow skills only and the built-in
  tool permissions `_setupVibe` would give. `inspectVibeConfig` reads the auth
  and headers of a Flow-only config from `convertigo-flow` (`flowOnly`), and
  the expected `endpoint` of its intent is "". Codex keeps both servers: its
  Studio home is shared by the user's conversations, and profiles are routing
  hints there.
- Vibe has no MCP `resources/read`: AGENTS.md tells the agent to read a Flow
  guide with `flow-resource-get` and its `uri` (lib_flow_mcp 0.2.4 answers it
  from the MCP resource). A failed `mcp_convertigo_flow.*` call counts as a lost
  MCP like a `mcp_Convertigo.*` one (`vibeMcpLostReason`).
- Run `node --test tests/vibe_flow_pack.test.js`.

## Flow by the c8o command (Vibe)

- The Bridge chooses it with no setting (`flowCliMode`). A Studio conversation of
  the generalist or `flow` profile, not read only and without an edit profile, on an engine
  with the Flow pack, gets it when the loaded `lib_flow_mcp` has `cli/c8o.mjs`
  of version 0.7.0 or later (`FLOW_CLI_MINIMUM_VERSION`: an older c8o reads a
  token file only) and a Node runs it (`flowCliNode`: the agents' Node, then the engine's PATH).
  The agent then works on the project files and promotes them with `c8o sync`,
  through the Flow MCP endpoint in its sources mode, with the same token and
  rights. Anything missing keeps the Flow MCP server.
- That home has no `convertigo-flow` server: `vibeExpectedFlowMcpUrl` answers ""
  so `writeLocalVibeConfig` and `syncVibeFlowPack` leave out the server, its tool
  permissions, its three skills and its routing section. The intent records
  `flowCli`, so leaving or getting c8o writes config.toml again.
- `syncVibeFlowCli` (before `syncVibeFlowPack`) writes `c8o.json` (the Flow MCP
  url, the conversation, viewer and reveal headers, the conversation's project), the
  `bin/c8o` and `bin/c8o.cmd` launchers (the Node and the script by absolute
  path), the `convertigo-flow-cli` skill in `enabled_skills`, and the section
  `## Convertigo Flow by the c8o command` of AGENTS.md; for any other
  conversation it removes them. `applyFlowCliEnvironment` gives the process
  `C8O_CONFIG` and puts `bin` first on the PATH. No token is written: `c8o`
  reads `CONVERTIGO_MCP_TOKEN` of the process, renewed with it.
- A `flow` conversation (a Flow primary project, or an explicit Flow request) with
  c8o is no facade (`vibeFlowFacade` answers false): its home keeps the
  `Convertigo` server declared (the home, its reuse and the MCP probe of a turn
  stay those of a Studio home) but offers none of its tools: the top-level
  `disabled_tools` of config.toml has `Convertigo_*` (`mergeVibeFlowCliHiddenTools`),
  and c8o reaches the Convertigo tools the Flow MCP relays, as the facade did. It
  gets the Flow section of AGENTS.md (no Legacy authoring) and leaves the
  `convertigo-vibe-generalist` skill out of `enabled_skills`; a generalist
  conversation gets the tools and the skill back. Without c8o it keeps its facade.
- No Code, a read-only Studio and the edit profiles keep their homes. `FLOW_CLI_PROVIDERS` names the agents that get
  c8o (Vibe); the home files are the same for Codex and Claude.
  `-Dconvertigo.agent.flowCli=false` keeps the Flow MCP server everywhere.
- Run `node --test tests/vibe_flow_cli.test.js`.

## Flow capability pack for Claude

- A Claude conversation of the `flow` profile (explicit, or a Flow primary
  project; the profile exists only on an engine with Flow) gets the same one
  MCP facade as a Vibe one (`claudeFlowFacade`). A Studio Claude conversation
  always runs in a home of its own (`claudeStart` leases its viewer port), so
  no other conversation changes. The generalist and No Code profiles keep
  their homes; `flow` lists `claude` in `supportedProviders`.
- `bootstrapClaudeHome` writes `convertigo-mcp.json` with the options of the
  `flow` profile: `convertigo-flow` (HTTP, `/api/flow-mcp?jsonOnly=true`, the
  same `Bearer ${CONVERTIGO_MCP_TOKEN}` and headers as the Legacy `convertigo`
  server, `X-Convertigo-Guidance-Version` and `X-Convertigo-Agent-Provider:
  claude` included) and `playwright`, no `convertigo`. The Flow MCP relays the
  Convertigo tools a Flow project needs with those headers; the provider header
  keeps the gateway-model tools (`image-describe`, `browser-verify`,
  `subagent-run`) out of Claude's catalog.
- `installClaudeSkills` copies the three Flow skills from
  `lib_flow_mcp/_flow/resources/skills` (a missing source is a configuration
  error) and removes `convertigo-studio`, `convertigo-generalist` and
  `convertigo-nocode`: Claude Code offers every skill of its home.
  `lib_ConvertigoMCP._setupClaude` is not run for such a home. A Studio home
  removes the Flow skills of an earlier `flow` profile.
  `managedSkillBundleSlugs(options, "claude")` is the Flow skills for a Flow
  conversation; `claudePrompt` reads the bundle with the conversation's
  profile, since the Assistant's Claude prompt names none.
- `CLAUDE.md` is `claudeFlowInstructions`: one server, the Flow routing
  (`## Convertigo Flow routing`), the viewer and working rules, then
  `## After a context compaction (Convertigo Flow)`. Claude Code reloads
  CLAUDE.md after a compaction (`InstructionsLoaded`, `load_reason:
  "compact"`). Claude Code reads MCP resources, so the guides are read as
  resources (`flow-resource-get` stays a fallback).
- Permissions: nothing per server. Claude runs with `--permission-mode
  bypassPermissions --dangerously-skip-permissions --strict-mcp-config`, and the
  Bridge answers `can_use_tool` with allow, for `mcp__convertigo-flow__*` and
  `mcp__playwright__*` as for `mcp__convertigo__*`.
- Lost MCP: the `system/init` check stops the turn for any server that is not
  `connected`, `convertigo-flow` included. `inspectClaudeMcpConfig` expects the
  server of the conversation's profile.
- The gateway home (`claudeGatewayHome`) replaces its skills with the managed
  home's, so the skills of an earlier profile leave it too.
- Compaction: the Bridge sets nothing for Claude Code (no threshold, no
  `autoCompactEnabled`, no hook). Claude Code compacts at the auto-compact
  window (the model's context window, up to 1M) minus about 33k tokens (20k
  kept for the answer, 13k of margin); `CLAUDE_CODE_AUTO_COMPACT_WINDOW` or the
  `autoCompactWindow` setting (100k to 1M tokens) and
  `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` lower it, `DISABLE_AUTO_COMPACT` turns it
  off, a `## Compact Instructions` section of CLAUDE.md or a `PreCompact` hook
  steers the summary (checked in Claude Code 2.1.303).
- Run `node --test tests/claude_flow_pack.test.js`.

## Requests waiting for the panel

- lib_ConvertigoMCP leaves requests for the Tigo panel of a conversation in the
  server store `lib_ConvertigoAssistant.hostRequests` (keyed by the
  `X-Convertigo-Conversation-Id` the Bridge sends): a preview capture, or a No Code
  write held while the user has "Confirmer avant de modifier" on. The panel takes
  them when it reads the turn, after `agent_events` returns. `hostRequestWaiting`
  ends that wait at once for a `pending` request (once per request), so the card
  shows without waiting 10 s; a held call sends no event meanwhile.
- The confirmation gate itself is in the MCP router and keys on the No Code token,
  so the Bridge keeps answering Vibe permission requests itself
  (`choosePermissionOption`). Only Vibe sends the conversation header in No Code
  (`buildMcpServers`); Codex and Claude No Code configs are shared by the user's
  conversations, so they send none, and with the switch on the MCP refuses their
  writes (`cannot_ask`) instead of writing unconfirmed. Run
  `node --test tests/host_request_wait.test.js`.

## Studio read only: the agents' own file and shell tools

- "Lecture seule" of the Studio panel is `user:studio` with `mode: "readonly"` in
  `lib_ConvertigoAssistant.writeConfirm` (`context.server`). The MCP refuses the
  writes of the managed tokens; the agents' own file and shell tools never reach
  the MCP, so the Bridge removes them (`studioWriteConfirmMode`,
  `studioReadOnlyProfile`). The Assistant publishes the choice when the user
  switches and at each message, before it calls start and prompt: a switch
  applies at the next turn, the MCP covers the running one. No Code sessions
  (any user but `studio`) are never concerned.
- Codex: no restart. Each `turn/start` names its `sandboxPolicy` (the override
  holds for later turns): `{type: "readOnly", networkAccess: false}` while read
  only, the thread's own policy otherwise (`dangerFullAccess` by default; a
  `workspace-write` thread gets `workspaceWrite` back once after read only). A
  thread started or resumed read only gets `sandbox: "read-only"`; exec mode
  drops the bypass for `-c sandbox_mode="read-only"`. Shell writes and patches
  fail in the sandbox; MCP and Playwright servers run outside it.
- The provider runtime (`agent_bridge_claude.js`): `--disallowedTools` adds Bash, PowerShell, Monitor, Edit,
  MultiEdit, Write, NotebookEdit and EnterWorktree to the excluded Playwright
  tool (one list, `claudeDisallowedTools`); unknown names are ignored. The entry
  records `studioReadOnly`; a change restarts the process with `--resume`
  (`read_only_changed`, at start and at prompt). Read, Glob, Grep and the MCP stay.
- Vibe: `disabled_tools = ["bash*", "git_bash*", "powershell*", "write_file",
  "edit"]` at the top of config.toml (`vibeToolPolicyLines`). Vibe 3 denies a
  runtime builtin (shell, process, write, edit) that the catalogue lacks, even
  with `permission = "always"`. `vibeToolPolicy` is `studio-readonly-v1` while
  read only and "" otherwise, so the home intent rewrites config.toml and the
  resident process restarts on the same session (`tool_policy_changed`).
  Homes outside read only keep the intent they were written with.
- Run `node --test tests/studio_read_only_tools.test.js`.

## Edit profile of a Studio conversation (A/B)

`editProfile` (`yaml`, `html`, or empty for the default MCP tools) is passed by lib_ConvertigoAssistant at each Vibe
start of a conversation the user switched with `/profil` (see lib_ConvertigoAssistant `docs/edit-profiles.md`). It
applies to a Studio (generalist) Vibe conversation with a home of its own only (`conversationEditProfile`), and `html`
only on an engine of 8.5.0 or more whose `NgxIonicRoundTripConverter` has `importIntoLoadedProject(String, String)`
(`ionicRoundTripAvailable`, by reflection; elsewhere an html conversation runs as the default):
- the Convertigo MCP server of the conversation gets `X-Convertigo-Edit-Profile` (config.toml and the ACP session server
  of `buildMcpServers`); lib_ConvertigoMCP `js/edit_profile.js` narrows the tools (`yaml`) or adds the Ionic import
  (`html`);
- `syncVibeEditProfile`, after `_setupVibe` and the Flow pack, gives `write_file` and `edit` `permission = "never"` and
  an allowlist of Vibe path grants (`yaml`: `c8oProject.yaml`, `_c8oProject/`, `js/` of the project; `html`:
  `_private/ionic/src/app/`; both: `<workspace>/.agent-tmp/`), and writes the "Conversation edit profile (A/B)" section of
  AGENTS.md; without a profile it puts back the Studio tables and removes the section;
- the profile and its projects are part of `vibeToolPolicy` (and `editProfile` of the config intent), so a change writes
  the config again and restarts the process on its session. Read only wins over a profile.
The shell keeps the Studio's settings. Tests: `node --test tests/edit_profile.test.js`.

## Vibe image attachments

- `agent_vibe_prompt` accepts `images` (JSON array of local paths). `vibePrompt`
  turns PNG/JPEG/GIF/WebP files into ACP image blocks (10 MB, 8 images max)
  only when `vibeModelSpec(model).supportsImages` is true; otherwise the images
  are skipped, a `warning` event is emitted and the prompt tells the agent to
  say the model cannot see images.
- Verified 2026-09-14: `mistral-vibe-cli-latest` (vibe-thinking, Mistral Medium
  3.5) accepts images; `zai-glm-5-2` through Mistral returns 400 "Image input is
  not enabled for this model". `VIBE_GLM_SUPPORTS_IMAGES` records that fact and
  `migrateManagedVibeModelPresets` realigns existing managed presets.
- No Code (entries with `noCode`): `vibeImageBlocks` reads the user's
  attachments only (`noCodeAttachmentAllowed`: agents/<provider>/users/<user>/
  conversations/<id>/attachments, agents/attachments/<user>/); the path comes
  from the page. For a model that cannot see, `describeImagesForBlindModel` has
  each image described by image-describe, loaded from the installed
  lib_ConvertigoMCP (`js/tools_image_describe.js`), on the user's gateway key:
  3 images and 45 s per message at most, the description appended to the
  prompt, a "describe" line in startup-timings.ndjson, the calls kept in
  `convertigo-image-descriptions.json` beside the session journal and counted by
  `vibeJournalUsage`. Each described image is also pushed as an `image-describe`
  tool call (tool/start, tool/update with the image path and the description)
  right after turn/start, the prompt's cursor before them, so the Assistant shows
  its thumbnail as in the Studio. Cover with
  `node --test tests/nocode_image_describe.test.js`.

## Codex Integration

- Main files:
  - `js/agent_bridge_common.js`
  - `js/agent_bridge_codex.js`
  - `js/vibe_agent_bridge.js`
- The default Codex home scope is `user`, not the user's global home. When a
  Studio JxBrowser CDP endpoint is supplied for Playwright MCP and no scope is
  explicitly forced, use `conversation` scope so each live viewer context gets a
  fresh Codex home and config.
- The visible default Codex home path is:
  `<workspaceRoot>/agents/codex/homes/users/<stable-user-id>/codex-home`
- Avoid hidden `.codex-home` directories for the default managed home; Finder
  visibility matters for support and demos.
- The Codex CLI should be installed under `<workspaceRoot>/agents/codex/npm`
  when the managed workspace install path is used.
- The managed Codex runtime must also install `@playwright/mcp` in the same npm
  prefix, with browser downloads disabled. Codex `config.toml` must expose it as
  `[mcp_servers.playwright]` using `npx --prefix <workspaceRoot>/agents/codex/npm
  playwright-mcp --cdp-endpoint <Studio JxBrowser debug URL>
  --shared-browser-context` only for viewer-scoped homes. For forced shared/user
  homes, keep Playwright MCP disabled unless the caller explicitly accepts a
  hardcoded endpoint.
- Agents must use the Playwright MCP browser tools for viewer automation. Do not
  instruct agents to run ad hoc Node scripts with `require("playwright")` or
  `chromium.connectOverCDP(...)`. If the browser target is `about:blank` before
  `mobile-builder-open` reports `browserControlReady:true`, instruct the agent
  to poll the builder readiness. If the tools are unavailable, disabled, still
  on `about:blank` after readiness, stale, or attached to another endpoint,
  instruct the agent to report the managed MCP configuration issue instead of
  bypassing it.
- Codex setup must synchronize the Convertigo Generalist skill into the managed
  `codex-home/skills/convertigo-generalist/SKILL.md` and write MCP config into
  `codex-home/config.toml`. The Convertigo MCP entry must include the static
  `X-Convertigo-Guidance-Version` header matching the managed skill version.
  Studio/generalist conversations also reserve one stable JxBrowser debug port:
  write it both to Playwright's `--cdp-endpoint` and to the Convertigo MCP
  `X-Convertigo-Viewer-Debug-Port` header. The MCP injects that transport value
  into viewer calls, so prompts and agents must not carry the port themselves.
  Normalize the managed Playwright CDP endpoint to `127.0.0.1` so Node does not
  resolve `localhost` to an IPv6 listener that JxBrowser does not expose.
- Keep `codex-home/managed-skill-bundle.json` as the per-conversation content
  fingerprint for managed skills. A new conversation records its initial
  baseline because it has no stale context. A resumed conversation must reread
  only the skills whose SHA-256 changed, and the bridge acknowledges the new
  bundle only after observing those reads. If installed skill content changes
  while a resident app-server is alive, restart it before submitting the next
  prompt.
- In Flow reveal mode, canonical frontend source writes use `reveal: true`.
  After the first frontend read of every resumed turn, agents call the
  idempotent `dev.ensure` action with `wait:false` before mutation so a Studio
  restart does not hide the live construction phase.
  Local images are imported only through `frontend-svelte-asset-import`; its
  returned `resources/...` URL is the canonical authoring value. Do not teach
  agents to copy project assets with shell commands or into generated static
  directories.
  Before a Playwright action, call `frontend-svelte-action` with `dev.open` and
  continue only when it reports `browserControlReady: true`.
  When an existing conversation home is repaired, restart its resident Codex
  app-server automatically before submitting the pending prompt.
- When the Assistant passes `agentProfile=nocode`, `skillProfile=nocode`,
  `assistantContext=nocode`, or targets the `C8Oforms` project, setup must use
  the managed `convertigo-nocode` skill instead of `convertigo-generalist`.
  C8Oforms should also pass the authenticated `userId` and `user` home scope so
  each user gets separate Codex/Vibe homes under the workspace agent runtime.
- The `convertigo-nocode` skill is a folder: SKILL.md and the drawer files its
  `> Drawer` lines name (lib_ConvertigoMCP AGENT.md, "The No Code skill"). Every
  No Code install writes them together (`writeNoCodeSkillFolder`: Vibe, the provider
  runtime, Codex without `_setupCodex`; `_setupCodex` writes them itself) and removes the
  `.md` files the installed SKILL.md no longer names, so an MCP of before the
  drawers (SKILL.md alone) leaves none behind. A No Code Vibe reads the folder
  with `read_file` under every confining policy (`vibeToolPolicyTables`; under
  mcp-only `read_file` is `never` but on that folder). Run
  `node --test tests/nocode_skill_drawers.test.js`.
- For NoCode Codex sessions, the Assistant creates the C8Oforms MCP token from
  the authenticated session and passes only an opaque server-memory handle to the
  bridge. The bridge resolves that handle, sets `C8O_NOCODE_MCP_TOKEN` only in
  the Codex process environment, and writes `bearer_token_env_var` to
  `codex-home/config.toml`; never write the raw token to config files, prompts,
  logs, or conversation records.
- Embedded NoCode MCP requests carry `X-Convertigo-Agent-Profile: nocode`.
  The MCP filters its catalog and rejects tools outside the explicit no-code
  allowlist. This is a capability restriction, not authentication: bearer
  validation and C8Oforms ACLs remain mandatory. Studio requests are unchanged.
  Synchronize a NoCode-only `AGENTS.md` for both Codex and Vibe; never suggest
  fallback to generic requestable/project tools. An existing form is known from
  its outline (the Assistant puts the outline of the open application in the turn
  context, else `nocode-form-get` `outline: "app"`), then read by parts through
  `nocode-form-get` before advice or edits; empty updates are never reads.
- Vibe resolves its MCP servers when its session starts, and its core refuses to
  reconfigure them during a turn: a session started while AgentStackInstall
  replaced `lib_ConvertigoMCP` kept no Convertigo tool for its whole life
  (test-nocode 16/11). `vibeStartSteps` notes the MCP generation a session starts
  with (`mcpGenerationProbe`: version and identity of the loaded project, "" while
  it is being replaced, "absent" without it), waits while it is being replaced
  (`vibeMcpGenerationBeforeStart`), starts the session again once when it changed
  while Vibe read its tools, else answers `mcp/unavailable`
  (`vibeRestartIfMcpChanged`), and restarts a resident or prewarmed session on
  the same session id when the MCP was installed since (`mcp_generation_changed`).
- Vibe caches the MCP tool catalog on disk for 24 h, keyed on sha256 of the
  serialized server entry (`registry.py:_server_key`), and never reruns
  `tools/list` while that entry is fresh. Skills and `config.toml` are pushed by
  the bridge, but the catalog is pulled by Vibe, so a stack upgrade alone leaves
  an existing home on the previous tool list: that is how a 0.2.13 `SKILL.md`
  ended up telling an agent to call a `nocode-form-get` its catalog did not
  expose. `vibeMcpTransportEndpoint` therefore carries
  `toolsRevision=<managedMcpCatalogRevision()>`, folding the deployed
  `lib_ConvertigoMCP` version and the source skill hash into the URL, and
  `pruneVibeDescriptorCache` drops the entries left behind when the server entry
  is rewritten. Keep this parameter separate from `descriptorVersion`: the MCP
  compares that one byte for byte and reports `mcp_guidance_version_mismatch` on
  every guarded tool call. `buildMcpServers` and the managed `config.toml` must
  keep producing the same URL, or Vibe maintains two catalog caches.
- For Studio/generalist sessions, the Assistant supplies an opaque handle for a
  short-lived `lib_ConvertigoMCP` token. Resolve it only from the shared server
  store, inject it as `CONVERTIGO_MCP_TOKEN`, and configure Codex or Vibe to
  derive the Authorization bearer header from that environment variable. Never
  persist or return the raw token.
- The same opaque handle and `CONVERTIGO_MCP_TOKEN` secret authenticate both
  Legacy and Flow MCP endpoints. Configure both MCP entries with that variable
  and fingerprint the common token when deciding whether a resident agent
  process must restart.
- Experimental Flow support stays on the private `codex/flow-agent-profile`
  branch. The Studio user has one Codex home containing both the Legacy and
  Flow MCP servers. `lib_ConvertigoMCP._setupCodex` owns the Legacy skill pack and
  `lib_flow_mcp._setupCodex` owns the Flow pack; AgentBridge adds only the small
  routing skill. Legacy/Flow profiles are routing hints and conversation
  metadata, never home or history boundaries.
- Treat Flow as an alpha capability, not as baseline Convertigo vocabulary.
  Expose its profile, prompts, skills, MCP entry, and setup requirements only
  when the running engine is at least 8.5.0 and both `lib_flow_engine` and
  `lib_flow_mcp` are loaded. Otherwise Studio setup and user-facing guidance
  must remain standard Convertigo-only and must not mention Flow.
- Keep `assistantSurface` independent from authoring routing. A value such as
  `studio` describes the host UI and must never silently select Legacy.
- A non-`studio` Assistant user is a NoCode identity. It must be forced to the
  NoCode capability pack and must never receive Legacy or Flow MCP access.
- The MCP endpoint should be derived from the current Convertigo endpoint when
  possible. Local hotfix Studio commonly uses
  `http://localhost:18082/convertigo/api/mcp`; standard Studio/server ports may
  differ.
- Validate Codex setup with `lib_ConvertigoAgentBridge.agent_codex_setup` before
  debugging Assistant UI symptoms.
- Codex runs in resident app-server mode by default:
  `codex app-server --listen stdio://`. `agent_codex_start` must stay
  idempotent for a live handle and return `already_running` rather than spawning
  another process.
- Codex app-server starts write PID metadata under
  `<workspaceRoot>/agents/codex/app-server-pids/<handle>.json`. Keep this file
  in sync with close/sweep behavior so project reloads do not leave invisible
  orphan processes.
- Codex runs its own sub-agents (`spawn_agent`, feature `multi_agent`, on by
  default) as child threads of the same app-server process: their
  `turn/started`, items, deltas, `error` and `turn/completed` reach the Bridge
  with the child's `threadId` (Codex 0.153.4 sends no `thread/started` for a
  child; the main thread names it in `subAgentActivity` items). Only the
  conversation's thread (`entry.codexThreadId`) ends the turn, streams the
  answer, updates the plan and sets `activeTurnId` (what Stop interrupts); a
  child's `turn/completed` used to end the Tigo turn with the sub-agent's report
  as the answer while the main agent was still waiting for it. A child's tool
  calls become tool events titled `[<sub-agent>] <tool>` (without `item`, which
  the panel would use to retitle a shell call), its messages `progress/message`
  lines `[<sub-agent>] <text>`; its deltas, reasoning and plan are dropped; its
  failure is a `warning`. Every such event carries `subagent` ({threadId, name,
  path, role, status}); the main thread's `subAgentActivity` gives one
  `codex-subagent:<threadId>` tool card (running, then completed with the
  report) and its `collabAgentToolCall` items (`wait`, `spawnAgent`...) tool
  events. The fixtures are real Codex 0.153.4 transcripts. Stop: Codex
  interrupts only the main thread's turn and its sub-agents went on working and
  spending; the `codex-app-server` interrupt adapter also sends `turn/interrupt`
  for each child turn still running (`codexInterruptSubagents`). A shell command
  a child had started (`sleep 240`) still survives as a child of the app-server
  until the conversation closes: Codex behaviour, not the Bridge's. Run
  `node --test tests/codex_subagent_threads.test.js`.

## Current 1.2.0 Roadmap

- Expose an agent settings/capabilities contract for the Assistant UI.
- Models and reasoning choices must be discovered from the installed CLIs when
  possible, not maintained only as Assistant-side hardcoded values.
- The contract should describe providers, available models, default model,
  reasoning levels, and support flags such as resume, stop, images, and MCP.
- Vibe model and reasoning choices come from ACP `session/new.configOptions`
  and later `config_option_update` events. Do not infer the account-specific
  catalog only from `config.toml`; cache the ACP result per scoped `VIBE_HOME`.
- Keep the Convertigo Generalist skill synchronized and forced by setup; it
  should not be a user-visible choice in Studio.
- `mobile-builder-open` may return `browserDebugUrl`,
  `browserDevToolsJsonUrl`, and `browserDevToolsWebSocketUrl`. These values
  target the visible Studio JxBrowser mobile viewer. The bridge should scope the
  CDP endpoint to the managed Codex home used for that conversation so
  `[mcp_servers.playwright]` starts `@playwright/mcp` against the visible viewer
  instead of opening a separate browser.

## Who owns the managed MCP url (contract with lib_ConvertigoMCP)

Two independently released projects write the same `[[mcp_servers]]` entry of
the managed Vibe `config.toml`: this Bridge writes the file, then calls
`lib_ConvertigoMCP._setupVibe` through `installAgentSkills`, so the MCP project
always runs last on it.

**The Bridge owns the `url` of that entry.** It is built by
`vibeMcpTransportEndpoint` in `js/agent_bridge_common.js` and looks like:

```
http://<host>/convertigo/api/mcp?jsonOnly=false&from_bridge=true&descriptorVersion=<guidance>&toolsRevision=<hash>
```

- `from_bridge=true` is the ownership marker. `_setupVibe` (and `_setupCodex` /
  `_setupClaude`) must leave a marked url byte for byte alone. They still repair
  everything else in the entry: `tool_timeout_sec`, `[mcp_servers.auth]`, the
  `X-Convertigo-Guidance-Version` header, the `[tools.*]` permissions.
- Without the marker the MCP setup keeps its previous behaviour and rewrites the
  url to its own `?jsonOnly=true` form. That is deliberate: it still repairs a
  stale or hand-written entry, and an older Bridge paired with a newer MCP
  behaves exactly as it does today.
- A newer Bridge paired with an older MCP simply gets its url clobbered again,
  as before. Nothing crashes; only the cache-busting is lost.
- The marker is inert server side. `_c8oProject/sequences/mcp_endpoint.yaml`
  reads only `request`, `jsonOnly` and — as a fallback when the
  `X-Convertigo-Guidance-Version` header is absent — `descriptorVersion`. The
  `/api/mcp` URL mapper maps `request` and `jsonOnly` only, and ignores every
  other query parameter. Verified live: the same `tools/call` with and without
  `from_bridge=true` returns byte-identical responses, guidance handshake
  included.
- Why the url has to survive: Vibe caches the MCP tool catalog for 24 h under
  sha256 of the serialized server entry. `toolsRevision` (MCP project version +
  hash of the source skill) is the only lever that invalidates that cache under
  an existing home, and it only works if it is still in the file Vibe reads.
- Covered by `tests/agent_bridge_runtime.test.js` here, and by
  `tests/scripts/validate_setup_vibe_config.js` on the MCP side.

## Vibe Integration

- Gateway model list (`gateway-models.json`): presence reads must stay fast,
  but they refresh a list older than 5 min by reading `/models` alone, with
  short timeouts and no effort probe; full reads probe new models only. A model
  the provider refuses (`tier_not_allowed`, `key_model_access_denied`) is kept
  in `refused`, out of the offer, until a full read probes it successfully.
  Per-model specs (`VIBE_MODEL_*`) need a source in their comment: measured on
  the gateway or published. Tests: `node --test
  tests/gateway_models_refresh.test.js`.
- Managed Mistral GLM presets use `mistral-direct` with `backend = "generic"`
  and `api_style = "reasoning"`. The OpenAI adapter stringifies Mistral's
  thinking blocks into the answer; the reasoning adapter preserves separate
  answer/reasoning channels while forwarding low/high/max unchanged. Existing
  managed homes migrate on setup/start. Keep explicit custom cache prices.
- GLM input/output/cached-input estimates are 1.4/4.4/0.14 USD per million
  tokens. ACP cost is a session token estimate, never proof of a cash charge,
  subscription, or account balance. An API key can use a Mistral subscription.
- Keep `resolveVibeProfile` distinct from the public `vibeProfile` sequence
  input. Convertigo `include()` evaluates helpers in the request scope, even
  inside the loader IIFE; a helper named like the input overwrites it and
  silently selects Mistral instead of Convertigo. The sequence-level tests in
  `tests/vibe_sequence_profile.test.js` exercise this loader behavior for setup,
  start and settings without starting a runtime or touching credentials.
- Main files:
  - `js/agent_bridge_common.js`
  - `js/agent_bridge_vibe.js`
  - `js/vibe_agent_bridge.js`
- Vibe conversations and homes are managed under `<workspaceRoot>/agents/vibe`.
- Vibe setup is workspace-managed like Codex setup: install or reuse the
  standalone Python under `<workspaceRoot>/agents/runtimes/python`, create the
  Vibe venv under `<workspaceRoot>/agents/vibe/.venv` with that Python, and run
  only the managed `vibe` and `vibe-acp` binaries. External Python/Vibe paths
  are diagnostic or explicit opt-out fallbacks, not the default runtime.
- Bootstrap each scoped `VIBE_HOME` by synchronizing `~/.vibe/.env` when it
  exists. Start Vibe with the `vibe-home` credentials policy by default; do not
  send the raw Mistral key through Assistant sequence payloads.
- Apply an Assistant model or thinking selection through ACP
  `session/set_config_option` after `session/new`. The remote Vibe catalog can
  also contain account-routed models that are not present in the initial static
  TOML file.
- With Vibe 2.25 and later, MCP custom headers must live in the explicit
  `[mcp_servers.auth]` block (for example as an inline `headers` map). A legacy
  `[mcp_servers.headers]` table cannot coexist with explicit authentication.
  Full settings discovery repairs this managed configuration through
  `lib_ConvertigoMCP._setupVibe` and invalidates the cached model catalog before
  starting ACP discovery.
- Keep a managed `glm-5-2` preset targeting `zai-glm-5-2`: account-routed
  models are not guaranteed CLI defaults. Migrate the former managed alias
  without deleting its model definition or touching user-defined presets.
- Synchronize generalist Vibe guidance through
  `lib_ConvertigoMCP._setupVibe`. The generated entry point is
  `skills/convertigo-vibe-generalist/SKILL.md`; never copy or direct the agent
  to the MCP repository's root `AGENT.md` or `TOOLS.md`, which are maintainer
  documentation.
- In NoCode/C8Oforms contexts, Vibe should resolve home scope by user, not by
  conversation, unless the caller explicitly overrides the scope.
- Do not add project names into the filesystem path for Codex/Vibe homes.
  Projects belong in conversation metadata (`projectNames`, `primaryProject`)
  so one conversation can cover no project, a scratch flow, or several impacted
  projects without changing homes.
- The Assistant startup path should not auto-resume the latest conversation.
  It should list conversations and capabilities; a conversation becomes active
  only when the user resumes it explicitly or sends the first prompt.
- Once the user explicitly resumes a Codex conversation, the Assistant may
  prewarm the resident app-server before the first prompt. This prewarm is
  best-effort and should still rely on `agent_codex_prompt` start fallback if the
  process is not ready.
- Agent processes are swept (`sweepRegistry`) at each Vibe start, at most every
  10 s on event reads, and every minute by one daemon reaper thread per engine
  (`ensureAgentReaper`; bump `REAPER_REVISION` when the sweep changes). A process
  stops when dead, idle beyond its TTL (1 h; in No Code the No Code idle time; at
  least 1 h in a turn), or prewarmed (`prewarm` on agent_vibe_start, one per user)
  and idle the prewarm time without its first message. A No Code user keeps a few
  Vibe processes and the engine a bounded number, least recently used idle one
  first, never one in a turn or starting. A new vibe-acp costs 15-20 s on the
  No Code servers, so the defaults keep processes long; global symbols read at
  each sweep (`processLimits`) change them, with no restart:
  `agentbridge.nocode.idle_ttl_seconds` (3600), `agentbridge.vibe.prewarm_ttl_seconds`
  (1800), `agentbridge.nocode.max_vibe_per_user` (3: two conversations and the
  spare) and `agentbridge.vibe.max_processes` (16, 0 for no limit; stop reason
  `global_limit`). A prewarm asked again for the same conversation (the panel
  opening again) refreshes the spare's idle time. Each stop writes a "stop" line
  (with `prewarm`) in `agents/vibe/startup-timings.ndjson`, and a start that takes
  a prewarm says `tookPrewarm`. A start finding its conversation's process still
  starting waits for it, and the starts of one handle run one at a time
  (`withVibeStartLock`, one lock per handle in the server store, step
  `start/lock`): the panel's background prewarm and a message sent at once each
  started a vibe-acp, and the one the registry lost ran on, never swept. Cover
  with `node --test tests/vibe_process_guards.test.js`.
- Python/Vibe setup is separate from Codex setup. Keep the shared helper logic in
  `agent_bridge_common.js` and provider-specific behavior in the provider files.
- The `bash` tool of a Studio Vibe home runs `/bin/bash`: `syncVibeBashShell`,
  last step of the home setup, writes `shell = "/bin/bash"` in the
  `[tools.bash]` table the Legacy setup or the Flow facade wrote (never a new
  table) outside Windows and when `/bin/bash` is executable. Without it Vibe takes the first of zsh, bash and sh on the PATH,
  and zsh fails bash scripts (`[ "$a" == "$b" ]`: « == not found »). A `shell`
  already in the table is kept; No Code homes are unchanged. Cover with
  `node --test tests/vibe_bash_shell.test.js`.
- Vibe's bash tool refuses an interpreter run alone (`denylist_standalone`:
  `python3`, `bash`, `vi`...), so `echo ... | python3` fails while
  `python3 -c '...'` and `python3 file.py` run. Keep that guard; the one-line
  `VIBE_SHELL_PYTHON_RULE` tells the agents that have the shell how to call
  Python: No Code under `sandboxed-shell` or `full`, Studio and Flow facade
  homes unless the Studio is read only. Test:
  `node --test tests/vibe_shell_python_rule.test.js`.

## Convertigo MCP missing at a Vibe session start

- Vibe 3.1 resolves its MCP servers once, when a session starts: a Convertigo MCP that refuses the connection or the
  token then leaves the session without Convertigo tools for its whole life. Vibe's only signal is an agent message
  of its own, `MCP server 'Convertigo' failed to connect: <error>.` (live lines in
  `tests/fixtures/vibe-3.1.0-mcp-connect-notice.ndjson`); `session/new` carries no tool list.
- `vibeStartSteps` probes the MCP before spawning (`convertigoMcpProbeTarget`, `convertigoMcpProbeHttp`: an MCP
  `initialize` with the session's url and headers, `Proxy.NO_PROXY` on loopback), waits up to 6 s, then starts the
  process marked (`convertigoMcpMissing`). A notice marks it too. A marked process is replaced at the next start once
  the MCP answers; its prompt waits for the MCP within the turn (`deferVibePromptUntilMcp`) and Vibe restarts on the
  same session in the same turn (`restartVibeInPlace`, `adoptVibeTurn`: the new entry takes the handle, the turn and
  the event list; the old one is `eventsDetached`). A notice during a turn cancels it and resends the message once.
  No turn runs without its tools: an MCP that stays away ends the turn (`convertigo_mcp_unreachable`, 60 s).
- Threads of the Bridge outlive the request that started them, and the engine then removes `context` and `server`
  from the scope ("context" is not defined): `getServerStore` keeps the store of the last request
  (`lastServerStore`), and `requestParameter`/`callLocalSequence` read no request on a `lib_ConvertigoAgentBridge-`
  thread. Without it, a restart from a background thread lost the registry and every server secret.
- The same recovery resumes a turn that lost the Convertigo MCP (`noteVibeMcpLost`, third lost call in a row): once
  per user message, kind `resume`, a continuation prompt that has the model call `project-changes` and repair its last
  change (warning `mcp_lost_resumed`); a second loss in the message keeps the stop-and-wait-for-the-next-message path.
- Run `node --test tests/vibe_mcp_unavailable_at_start.test.js tests/vibe_mcp_lost_resume.test.js tests/vibe_mcp_lost.test.js`
  and the Bridge suite.

## Expired managed MCP token of a Vibe process

- A Vibe process keeps its MCP token for its whole life; the panel's managed token is leased (lib_ConvertigoMCP) and
  ends after its idle time. The MCP then answers a tools/call "MCP token expired" and refuses tools/list with a 401,
  after which Vibe has no Convertigo tool. Restarting Vibe with the same token gives the same refusal.
- `noteVibeMcpTokenExpired` (tool answer, a 401 with the lease gone `managedMcpLeaseEnded`, the lease keeper, a prompt
  to an ended lease) pushes `mcp_token_expired` and sets `mcpTokenRenewal` (statusOf: "needed"). Only the Assistant can
  create a token: its `agent_events` read brings `mcpBearerTokenHandle` (a request parameter, no YAML variable), taken
  by `acceptMcpTokenRenewal` when it is another live token. The recovery (`runVibeMcpRecovery`) waits for it
  (`waitForMcpTokenRenewal`, 60 s), puts it into `startOptions`, restarts Vibe within the turn and resumes.
- Run `node --test tests/vibe_mcp_token_expired.test.js` (harness `tests/helpers/vibe_harness.js`).

## "A turn is already running" (Vibe)

- Vibe refuses a prompt or a `session/set_config_option` while a turn of its own runs, also an instant after it
  answered a cancelled prompt. The prompt admission is one step (`claimPromptAdmission`, an AtomicBoolean per entry);
  a refused turn prompt is sent again while Vibe may be closing a turn (`noteVibeTurnBusy`, `vibeBusyRecently`), else
  the turn ends with `turn/error` `busy: true`; a start during a turn keeps its model and effort for the next prompt
  (`configureOrDeferVibeSession`), and a refused setting is sent again (`vibeSetConfigOption`). These refusals push no
  `acp/response_error`. Vibe 3.2.2 refuses a prompt with its own error, -31010 "A prompt is already running in this
  session..." (`VIBE_PROMPT_BUSY_CODE`), which `vibeTurnBusyError` reads like the 3.1 text; a setting still gets the
  3.1 text. The Assistant sends the messages typed during a turn as one prompt right when the turn ends or its stop is
  done (lib_ConvertigoAssistant queue), the moment this resend covers. Run `node --test tests/vibe_turn_busy.test.js
  tests/vibe_runtime_3_2.test.js tests/queued_prompt_busy.test.js`.

## Unproven changes at the end of a Vibe turn

- Contract with lib_ConvertigoMCP (server store key `lib_ConvertigoMCP.proofState`, a map from the conversation id of
  `X-Convertigo-Conversation-Id` to `{"v":1,"unproven":[{qname,project,kind,changedAt}],"lastProof":...}`) and with
  the Assistant (warning `unverified_changes`): see docs/bridge-contract.md. Read defensively: no data, nothing done.
- `sendVibeProofNudge` runs after the other nudges, once per user message (`turnProofNudges`, not counted in
  VIBE_TURN_NUDGES_MAX), only for an `end_turn` whose last message claims success (`vibeClaimsSuccess`, negations
  excluded) without saying what is not verified (`vibeSaysUnverified`). `pushVibeUnprovenWarning` runs before every
  Vibe `turn/end`. UI items are proven by a Playwright browser call the Bridge saw complete after their change.
- Run `node --test tests/vibe_unproven_changes.test.js` and the Bridge suite.

## Event Flow

- Assistant UI reads agent progress through `agent_events` / long polling.
- Do not depend on WebSocket for now; it is not yet supported by the server/SDK
  and is often blocked in enterprise environments.
- Avoid flooding Studio logs. Prefer long polling and meaningful progress
  events over tight polling loops.
- Stop/close behavior should be explicit and should clean up process handles kept
  in server memory.

## Build And Release

- Follow the standard Convertigo project build used by the neighboring projects;
  do not invent a custom GitHub Actions build path.
- Tags are expected to match the Convertigo project version when producing `.car`
  releases.

## Plan sync hook (Vibe)

- Tigo shows the agent's `todo` list as the plan. In long builds the agent forgot it
  for dozens of minutes while keeping `docs/generated/PROGRESS.md` current (run 4:
  4 todo writes in about 600 tool calls), whatever the skill said.
- `setupVibeFromMcpProject` installs `hooks/vibe_plan_sync.py` as
  `VIBE_HOME/hooks/convertigo_plan_sync.py` and declares it in `VIBE_HOME/hooks.toml`
  (type `post_tool`, between `# BEGIN/END convertigo-plan-sync` markers; other hooks
  of the file are kept). Vibe runs it after every tool call with the Python of its
  own venv and appends its `additional_context` to the tool result the model reads.
- The hook appends a reminder to rewrite the todo list after a second PROGRESS.md
  write without a todo write in between, or after 25 calls without one
  (`CONVERTIGO_PLAN_SYNC_EVERY`), quoting the last todo list and the "Lots" section
  of PROGRESS.md. State: `<session>/convertigo-plan-sync.json`. It never rewrites
  the plan itself, and any error leaves the tool result untouched.
- A Vibe process reads hooks.toml when it starts: running conversations get the
  hook at their next start. `vibePlanSync=false` removes the block.
- Run `node --test tests/vibe_plan_sync.test.js` after changing this.

## Who may call the Bridge sequences

- Every Public sequence starts with `C8O.agentBridge.requireCaller();` right after
  `include("js/vibe_agent_bridge.js");` (`js/agent_bridge_access.js`). Anonymous callers
  are refused: the Studio listens on every interface, and these sequences drive agents
  that have file tools and the Convertigo MCP.
- Accepted: a WEB_ADMIN session, or the Assistant of this engine with the engine caller
  key in `X-Convertigo-Agent-Bridge-Key`. The key is created on first use in
  `context.server` (`lib_ConvertigoAgentBridge.callerKey.v1`) under the store lock, lives
  in memory only and changes at each engine start. lib_ConvertigoAssistant
  (`js/agent_bridge_client.js`) uses the same entry and lock.
- A new Public sequence must add the same call; `tests/agent_bridge_access.test.js`
  fails otherwise. `agent_quota` and `agent_session_metrics` keep their own WEB_ADMIN
  checks. Accessibility is no protection: the Studio runs Private requestables over HTTP.
- Run `node --test tests/agent_bridge_access.test.js` after changing this.

## Quota snapshots

- Private `agent_quota(handle, provider)` reads account rate limits from an existing
  Codex app-server or Claude stream-json process. Without a live process, an explicit
  authenticated quota read may run a short metadata-only CLI probe in the user
  home (30-second cache), without creating a conversation or sending a prompt. The authenticated Assistant
  facade chooses the server-only handle after checking owner/provider. Quota
  failures are nonfatal; no quota is added to public status or event buffers.
  The private sequence also checks Studio WEB_ADMIN or server authentication:
  Studio mode can execute Private requestables over HTTP, so Private alone is
  not the authentication boundary.
- `account/rateLimits/updated` (Codex), `rate_limit_event` (Claude) and ACP
  `usage_update` (Vibe) update aggregate snapshots in server memory, read only
  through the private quota sequence.
  Only Codex/Claude reported limit windows represent account quotas; ACP context
  tokens/cost are separate and do not imply a credit balance.
- Snapshots contain only provider, source, window percentages/reset times,
  timestamps and optional context/cost aggregates. Never pass credentials or
  raw protocol messages as a quota snapshot. Missing values are not zero usage.
- ACP context carries `limitKind: "compaction"` and `costKind: "session_estimate"`.
  Its size is the CLI's effective compaction threshold, not necessarily the
  model's maximum context length. Do not infer billing mode from a key or CLI name.
- Vibe session totals come from the unified journal (`vibeJournalUsage`, state in
  `<session>/convertigo-usage.json`) and travel as `journalUsage` with each
  usage update and as `quota.context.journal`. `requests`, `inputTokens`,
  `cachedTokens`, `outputTokens` and `cacheRate` are the agent's own model
  requests (context and cache). `models` has one entry per model of the session:
  the agent's models (`kind: "agent"`, cost from the journal tokens at the Vibe
  config prices, `costSource: "journal"`) and the vision models of the Convertigo
  MCP tool `image-describe` (`kind: "vision"`, `calls`, cost the gateway
  charged, `costSource: "gateway"`) and the sub-agent runs of `subagent-run` and
  `browser-verify` (`kind: "subagent"`, one row per `profile` and `model`, key
  `subagent:<profile>|<model>`, `runs`, `calls` = model calls, gateway cost),
  read from the `tool_succeeded` results whose usage block names one of these
  tools, each counted once by its `callId` (the run id for a sub-agent).
- The Convertigo MCP server entries carry `X-Convertigo-Conversation-Id` (the
  Tigo conversation, `mcpConversationId`): always in the ACP session servers,
  in a config file only for a conversation-scoped home (with a viewer port),
  and in the `convertigo-mcp.json` of a Claude conversation home. The MCP
  sub-agent tools record their runs under it, and the MCP shows the cards of
  "Confirmer avant de modifier" (No Code and Studio) in that conversation.
  `costAmount`/`costCurrency` and `sessionTokens` are the whole session, every
  model included; a cost is null when one model of the session has none. Codex
  and Claude conversations do not read the vision calls yet.
- The MCP's verifier and `image-describe` follow the conversation's model when
  it reads images and the gateway gives access to it, else Large 4 (measured
  08/12, AB-99). At each prompt of a gateway Vibe conversation and whenever its
  model changes, `publishConversationVisionModel` puts
  `{"v":1, at, model, visionModel}` under
  `lib_ConvertigoAgentBridge.conversationModels` of the server store, keyed by
  `mcpConversationId` (`docs/bridge-contract.md`). `visionModel` is the gateway
  name, or "" for a model without images (`gatewayModelSupportsImages`), refused
  (`refused` of gateway-models.json), run by the other gateway agent runtime
  (`gatewayClaudeModel`) or not listed. A model chosen during a conversation
  changes no MCP header, hence the store.
  Run `node --test tests/conversation_vision_model.test.js`.
- Run `node tests/agent_quota.test.js`, `node tests/claude_provider.test.js` and
  `node tests/agent_bridge_runtime.test.js` after changing this contract.

## CLI metadata discovery

- Claude model labels, resolved versions and effort levels come from the installed authenticated CLI stream-json `initialize` reply. Generic family aliases are compatibility fallback only. Catalog caches are scoped to the Claude home; presence-only startup never runs the CLI.
- Claude quota refresh uses `get_usage` with `skip_behaviors:true`, including before the first prompt. Those percentages are already 0–100; `rate_limit_event` utilization is a 0–1 fraction. Normalize ISO resets to epoch seconds and include model-scoped weekly windows. Raw control replies (account identity included) never enter public events.
- Codex metadata probes use only initialize and `account/rateLimits/read`, with no thread creation. Vibe ACP still supplies context usage rather than account credit.
- Push/tag CI only builds CARs and publishes pre-releases; it never deploys,
  regardless of `[skip deploy]`. Stable promotion is manual after review.

- A newer workstation Keychain OAuth expiry takes precedence over an older managed credential file when synchronizing conversation homes. A copied file’s modification time alone must not make an expired session win over a later sign-in.

- Modern Claude Code uses a home-hashed Keychain service on macOS. `CLAUDE_SECURESTORAGE_CONFIG_DIR` points conversation processes at their user’s auth home while `CLAUDE_CONFIG_DIR` keeps MCP/viewer settings isolated. Read the scoped Keychain service before legacy global credentials; never overwrite a new sign-in with an expired snapshot.

## Windows installation diagnostics

- Full Windows settings checks read `LongPathsEnabled` and probe a temporary
  >260-character file path in `agents`, then clean it up. Short write failures
  are inconclusive; never label them as disabled long paths. Presence-only
  startup reuses the five-minute cache and does not spawn diagnostic commands.
- Expose only PATH entry position, length and category. Never publish PATH
  contents, registry command output, credentials or per-user keys as diagnostics.
- See `docs/windows-runtime.md`. Native Windows verification remains necessary;
  a passing Java filesystem check does not certify Python/npm support.

## Tigo 1.5 custom resources

- Bridge 0.4.23 accepts `tigoResourcesHandle` on provider start/prompt sequences.
  `js/agent_bridge_resources.js` resolves it only from private shared memory;
  reject missing/expired handles. Never accept inline connection credentials.
- Preserve the mandatory managed Convertigo MCP/skills. Additional connections
  are named `tigo_<hash>`, scoped to conversation homes and replaced only when an
  explicit broker context is supplied. Do not remove unrelated user servers.
- Codex TOML uses `env_http_headers` and `env_vars`; Claude JSON uses `${ENV}`
  references. Vibe ACP HTTP headers exist only transiently in session memory;
  ACP stdio entries have no `type` property and use name/value `env` arrays.
- Apply custom secret environment values only to the intended provider process.
  Configuration files and public protocol replies must not contain raw values.
- Run `node --test tests/tigo_resources.test.js` together with runtime/provider
  tests when changing this contract. Assistant 1.5.0 owns library UI/storage and
  determines when a configuration change requires process restart and resume.

## Release channels

- Stable Tigo bundle: Assistant 1.4.49, Bridge 0.4.22, MCP 0.2.23.
- Preview Tigo bundle: Assistant 1.5.1, Bridge 0.4.24, MCP 0.2.24.
- All new GitHub tag publications are pre-releases and cannot become Latest
  automatically. No push or tag deploys a server. Hosted Assistant deployment
  has a separate manual workflow in its repository; do not deploy Bridge/MCP
  on backend-apps merely to host assistant.convertigo.com.

## Gateway model refresh and image support

- `refreshModelCatalog` bypasses the five-minute gateway model cache and the
  provider metadata cache. Runtime presence checks stay offline, and a failed
  refresh retains the last known offer. Parse each flag before combining it.
- Empty cached effort lists are retried at catalog expiry; an explicit refresh
  rechecks the efforts probed more than 24 h ago (`GATEWAY_EFFORTS_REPROBE_MS`,
  per model in `effortsAt` of `gateway-models.json`; a cache without it is
  rechecked once). New models are always probed. Rechecking every model on each
  refresh cost 3 models x 4 efforts, twice per settings read (provider, then the
  settings Vibe config): 29 s of an administrator's 62 s on test-nocode (16/11).
  `settingsCacheMaxAgeMs` (how old cached provider settings may be before a full
  read starts a settings Vibe; the Assistant settings page sends one week) is not a
  variable of `agent_settings`: the request fallbacks carry it.
  An unrelated HTTP 400 is an unknown probe result, not
  evidence that reasoning is unsupported. After applying a gateway offer,
  recompute `supports.reasoning` and `reasoningMode` from the offered levels,
  including when restoring an old provider cache. Cover this with
  `node --test tests/gateway_effort_refresh.test.js`.
- Mistral Large 4 (`mistral/mistral-large-4` and its ACP alias) accepts images.
  Declare `supports_images = true` in its managed config and transmit ACP image
  blocks; GLM remains text-only. Do not apply GLM capabilities to every model.
- Mistral Large 4 starts on the thinking level `medium` when nobody chose one
  (`VIBE_MODEL_DEFAULT_THINKING`, measured on a CRM build: faster than high, same
  score). Its settings offer used to take the level of the catalog session's active
  model (GLM 5.3's `high`), and the Assistant sends `defaultReasoning` as
  `reasoningEffort` when the user saved nothing. `applyGatewayOfferToProvider` (every
  settings read, cached ones included) and `vibeGatewayModelSpecs` (config.toml)
  apply it, clamped to what the gateway accepts (high where medium is refused). A
  saved level and an explicit `llmGatewayThinking` still win. Run
  `node --test tests/ml4_default_thinking.test.js`.
- The Convertigo mode starts on Mistral Large 4 when nobody chose a model
  (`CONVERTIGO_LLM_GATEWAY_DEFAULT_ALIAS`, 17/11/2026: the everyday tasks of an A/B
  at about half GLM 5.3's price and a third of its time per request). The default
  is explicit (`convertigoGatewayPreferredAlias`): the global symbol
  `agentbridge.gateway.default_model` when listed, else Mistral Large 4 when
  listed, else the first listed model. Never the order of the gateway list (it
  sorts glm-5-3 first), nor the model a session last wrote in the cached catalog
  or in `config.toml` (`active_model`): `applyGatewayOfferToProvider` and
  `vibeSettings` reset the provider's `defaultModel` to it. The built-in offer
  used before the gateway answers (`CONVERTIGO_LLM_GATEWAY_MODEL`) is the same
  model. A model asked for (`model`, a user's or a No Code administrator's) still
  runs when listed. GLM 5.3 stays offered.
- A model of Anthropic on the Convertigo gateway (`gatewayClaudeModel`: `anthropic/claude-*`, its name without the
  upstream path starts with `claude-`) runs with the Claude harness, never Vibe. The Convertigo offer marks it
  (`harness: "claude"`, `gatewayModel`, Claude Code's efforts low to max, no one-token probe of its chat completions);
  the Assistant starts Claude Code on its gateway name (/v1/messages, same key). Which keys see such a model is the
  gateway's business. Claude Code running the Convertigo agent of a No Code session (`convertigoAgent` of
  `agent_claude_start`, set by the Assistant) takes the engine's No Code policy (`claudeConvertigoToolPolicy`): under
  every policy but `full` it runs mcp-only, `--permission-mode dontAsk`, `--tools Read,Skill,TodoWrite` and `--settings`
  allowing the Convertigo MCP, Skill, TodoWrite and reading its skills only (its cwd is the workspace: no folder of its
  own yet). The Claude Code agent a No Code server's administrators chose, and the Studio, keep their tools. A restart
  keeps the policy. Run `node --test tests/claude_gateway_harness.test.js`.
- The server's gateway key can come from the ciphered global symbol
  `agentbridge.gateway.apikey.secret` (`configuredGatewayApiKey`): per-user keys first
  (fail closed), then the symbol when set, then an explicit option, then the key file.
  Rotation reaches every Vibe home through the fingerprint marker and
  `CONVERTIGO_LLM_API_KEY_SOURCE`; clearing it goes back to the file. Never log or
  return the value. See `docs/nocode-user-keys.md`; run
  `node --test tests/gateway_key_symbol.test.js`.
- A refusal of the gateway is the key's only when it comes from the gateway (`gatewayAccessVerdict`): a 401, or a 403
  whose body is a LiteLLM error (`{"error": {...}}`; an invalid key answers 401 `token_not_found_in_db`). Any other 403
  (HTML, empty, another JSON), a 407 and a CONNECT the proxy refused (`TunnelRefusedException`) are the network in
  front of it: the Convertigo provider's authentication is `status: "blocked"` (`blockedGatewayAuthentication`,
  action `convertigo_network`, `httpStatus`, `gatewayHost`), never "rejected". Messages and the engine log name the
  status and the gateway's host only (log: content type and json/html/empty, never the body, a header or the url).
  Vibe takes any 401 or 403 for a refused credential: a gateway turn refused that way asks `/models` once a minute per
  conversation (`gatewayTurnAccessBlocked`) and answers `gateway_blocked:` when the network refused it. Per-user keys
  keep their state (log only). Run `node --test tests/gateway_blocked_by_network.test.js`.
- The « Server symbols » page of the C8Oforms administration shows the `agentbridge.` symbols through the
  private sequence `SymbolsCatalog` (`js/symbols_catalog.js`: `{ library, version, symbols }`, never a value,
  labels and descriptions in en, fr, es, it, zh-CN). A new `agentbridge.` symbol read by the code goes into that
  catalog; the `assistant.` ones belong to lib_ConvertigoAssistant's. Run `node --test tests/symbols_catalog.test.js`.
- Another OpenAI-compatible gateway (a customer's vLLM or TGI, `agentbridge.gateway.url`) serves models the tables
  above do not know. The global symbol `agentbridge.gateway.models` is a JSON object, model id (or its alias) ->
  `{contextWindow, compactAt, maxOutputTokens, images, reasoning, inputPrice, cachedInputPrice, outputPrice}`, each
  optional (`parseGatewayModelSettings`, `gatewayModelSetting`). A setting wins over `VIBE_MODEL_CONTEXT_WINDOWS`,
  `VIBE_MODEL_COMPACT_THRESHOLDS`, `VIBE_MODEL_MAX_OUTPUT_TOKENS`, `VIBE_MODEL_PRICES` and
  `gatewayModelSupportsImages`; the tables stay the default of the Convertigo gateway's models. A window without
  `compactAt` compacts at 85 % of the window, and at least `maxOutputTokens` + 8,192 below it, never under half of it
  (`derivedCompactThreshold`). `reasoning: false` gives the model no level and no probe. An invalid value is ignored (the
  whole symbol, or the field alone) with one warning per distinct value; a model without a setting keeps the behaviour
  of before. Models with settings add their output cap and images to the models fingerprint (a change rewrites the
  homes); the others keep theirs. On another gateway, a model whose efforts are not probed yet gets no level.
- The effort probe asks the same request without `reasoning_effort` once per model when a 400 or 422 does not name
  the parameter: taken, the levels are refused (a strict server that does not name the field); refused too, the result
  stays unknown. On another gateway an empty list holds 24 h like any other (`effortsAt`); on the Convertigo gateway it
  is still probed again at each full read.
- Side functions (`gatewaySideModel`): `agentbridge.gateway.flash_model`, `.verifier_model` and `.vision_model` name a
  model the gateway lists, or `off`. Rule: off; the symbol's model when listed (trusted before the list is read); the
  built-in models when listed (without a list, only on the Convertigo gateway); the default model when listed and, for
  the verifier and image descriptions, when it reads images; else off with a message naming the symbol. The MCP applies
  it to Flash, the verifier and image-describe (`js/gateway_models.js`); the Bridge to the descriptions it asks for a No
  Code model that cannot see (`describeImagesForBlindModel` passes the model; off, no call and the prompt says why).
  Run `node --test tests/gateway_model_settings.test.js`.
- A gateway model's default effort is its own (`VIBE_MODEL_DEFAULT_THINKING`),
  else the profile's (`CONVERTIGO_LLM_GATEWAY_THINKING`), clamped to what it
  accepts: never the level the catalog session sat on.
- A Convertigo session started without a model (`withConvertigoSessionModel`,
  `vibeStartSteps`): the user's saved choice (Studio only), else the default model
  at its default effort. An existing home keeps the `active_model` it was written
  with or that Vibe wrote back after a model switch, so an empty model would run
  that one. No Code passes its administrators' model, or none for the default,
  and ignores the users' own saved preferences. Settings probes are left alone.
- Saved preferences carry `modelChosen` (`savedAgentPreferences`). For the
  Convertigo mode a save is a choice when the model or the effort the provider
  really offers (an effort it refuses becomes the default first) is not the
  default, or when the same values were already a choice; otherwise the
  preference follows the default model at its default effort
  (`validatedAgentPreferences`). Other providers' defaults follow their last
  session, so whatever their users save stays a choice. A preference saved
  without the flag is a choice except the old implicit default the first
  "Continue" saved, Convertigo `glm-5-3` at `high`
  (`LEGACY_IMPLICIT_AGENT_PREFERENCES`). Run
  `node --test tests/gateway_default_model.test.js`.
- Configuration intent revision `gateway-vision-v2` refreshes existing managed
  configs without requiring runtime reinstallation. If an attachment is skipped
  for an unknown capability, explain that it was not transmitted rather than
  claiming the upstream model cannot see images.
- `node tests/gateway_models.test.js` checks metadata refresh, offline startup,
  stale-catalog fallback and the outbound ACP image payload without inference.


## Studio native tools

Every Studio skill profile keeps the Studio native tool policy; only No Code is restricted, and a Studio while it
is read only (see "Studio read only: the agents' own file and shell tools").
Prefer the owning Convertigo MCP tools for authoring, without disabling native tools for Flow.

## Printed Vibe todo calls

`vibePrintedCallOf` recognizes complete `todo {JSON}`, `todo … {JSON}`, `todo:{JSON}` and `todo({JSON})` responses and reuses the existing
bounded printed-call retry (one per turn, never after Stop/refusal/error). The Bridge asks for a real tool call;
it never executes printed arguments. Keep ordinary answers, questions and malformed JSON outside this rule.
The short announcement detector also recognizes present-tense verification after a write;
read-only turns and requests for user input still finish normally.
Run `node --test tests/vibe_turn_nudge.test.js` and the Bridge suite after changing it.
Before changing the managed runtime line, set `VIBE_TEST_PYTHONS` to a JSON array of the
Python executables for the previous and new installed runtimes, then run that
test. It validates the generated `mistral` and `convertigo` configurations and
feeds their actual ACP serializers through the turn handler, entirely offline.
The runtime fixtures accept 3.0.4, 3.1.0, 3.1.5 and 3.2.2. Live model behavior needs a separate check.

## Vibe turns ending on a tool error

`vibeToolErrorAnswerOf` recognizes a final message that is only the error of a tool call: `<tool> failed: <JSON
error | exception | one short line>`, a JSON error object, or an exception line with only stack lines after it.
The turn is nudged (reason `tool_error`, the shared two-nudge bound) only when it made a tool call and the last
ACP plan update (`entry.planEntries`, the todo list Tigo shows) still has a pending or in-progress step. A finished
plan, no plan, prose that explains the error, Stop, cancellation and refused writes end the turn as before.
Run `node --test tests/vibe_turn_nudge.test.js` and the Bridge suite after changing it.

## Flow MCP failures and per-request journal measures

Flow MCP errors keep `isError:true` for every provider. `mcpResultError` recognizes MCP envelopes in
provider results; both ACP events and journal metrics classify a nominal `completed`/`tool_succeeded`
containing such an error as failed. Do not treat an application result's ordinary `error` property as a tool failure.

Usage state v3 / metrics v2 retains bounded `modelRequests` (1000 rows) with observed journal start/end,
duration and available input/cached/output/reasoning tokens. Prompt text and tool arguments never enter these rows.
Both managed Vibe profiles use `api_timeout = 90.0` and `api_stream_idle_timeout = 120.0`.
The 3.1 Unified Harness applies the first value before any output and the second after output starts.
Vibe owns the one stall retry. Keep an idle margin for providers that may buffer tool arguments.
`VIBE_MODEL_CONFIG_REVISION` migrates existing homes and restarts resident processes before reuse.
The MCP catalogue stays cached for a timeout-only change.

The managed Python hook `c8o_vibe_request_timings.py` observes Vibe's stream guard start and first output
(text, reasoning or tool fragments). Before the journal result, it saves only the action ID and attempt
timestamps in the session's `convertigo-request-timings/` folder. `convertigo-usage.json` joins on the
journal action ID, including on prompt settlement when a failure may omit the usage update.
Rows with `timingSource: vibe_stream_guard` use the last attempt's timing and include
`attempts` for retries. Timestamps are epoch milliseconds and `timeToFirstTokenMs` uses a monotonic clock.
The hook supplies no provider-side latency. With older journals or a runtime without the hook, the start
and end still use the observed journal boundaries (`journal_boundary`) and missing first-output fields stay null.
Request details travel in explicit exports. Migration rereads retained journal segments and preserves the
previous metrics snapshot. Run `node --test tests/vibe_mcp_metrics.test.js tests/agent_quota.test.js` and the
installed-runtime tests with the pinned Vibe Python.

Printed `todo({...})` calls are recognized too. After bounded nudges fail, the turn ends with
`incomplete:true` and `PRINTED_TOOL_CALL`, and emits a progress diagnostic; it never executes printed arguments.

## Tigo right of the No Code Studio

- A No Code session needs the Tigo right of its user (C8Oforms `tigo_rights`).
  The Assistant checks it for the user of the session; the Bridge checks it
  again on the agent's No Code MCP token (`noCodeAgentRefusal`): at
  `vibeStart`/`codexStart`/`claudeStart` and at each prompt (a running entry
  keeps `noCodeAccess`), C8Oforms `APIV2_McpTokenValidate` answers
  `agent_not_allowed` once the right is withdrawn. Without a token, or without a
  C8Oforms that knows the right (no `APIV2_AgentAccess`), the Bridge leaves it to
  the Assistant and the MCP. Cover with `node --test tests/nocode_agent_access.test.js`.

## Managed No Code permissions

- Restricted ACP sessions deny missing or unrecognized tool permission titles.
  Native file tools operate within the session folder; requests outside it are
  refused. A missing title emits `permission/refused` with `unknown_tool`.
- Without Landlock, `files` and `sandboxed-shell` resolve to `mcp-only`, including
  engines that do not expose sandbox diagnostics. Studio sessions retain their
  existing policy. The policy revision refreshes homes and restarts residents.
- Restricted managed configurations select `accept-edits`, disable blanket
  approval, and deny file access outside the working directory. These settings
  supplement kernel confinement; they do not replace it.
- Vibe 3 sets a tool answer over 16,000 characters, or a `run_typescript` return
  too large for the model, aside in the session's records
  (`VIBE_HOME/logs/session/unified/<session>/tool-results/<tool>-<call>.json`)
  and shows the model an excerpt and that path. Every confining policy lets
  `read_file` read it back (`vibeToolPolicyTables`, allowlist
  `VIBE_HOME/logs/session/unified/*/tool-results/*`), `mcp-only` included
  (policy v7): without it an `mcp-only` agent saw the excerpt only. Vibe matches
  the glob on the resolved path, one part per `*`, so the session's journal,
  scratchpad and attachments, `config.toml`, `/proc` and other homes stay
  refused; another session of the same user does not (the `config.toml` is the
  home's). Landlock is unchanged: it already allows the whole `VIBE_HOME`.
- Web: Vibe 3 has no local web tool (`web_fetch`/`web_search` in `disabled_tools` are inert; its web tools are
  Mistral's `web_search` connector, which needs a Mistral-backend provider and key, not relayed by the gateway).
  Under `sandboxed-shell` only, the NoCode `AGENTS.md` names `sandbox/python/c8o_web_read.py` (`noCodeWebReadRule`):
  public `http(s)` pages as text, 12,000 characters a call, `--offset` for the rest, private addresses refused.
  Policy v8. Run `node --test tests/nocode_web_read.test.js`.
- Run `node --test tests/nocode_tool_policy.test.js` and the full test suite.



## No Code per-user gateway keys and the Tigo budget

- Design, isolation analysis and the checks left to securite-cve: `docs/nocode-user-keys.md` (contract
  `tigo-nocode-contract.md` sections 6 and 8, convertigo/c8oprj-tigoaccess#5).
- `userGatewayKeysOn`: a No Code session on a server whose C8Oforms has `APIV2_TigoUserKey` and that is registered with
  TigoAccess (`C8Oforms.tigo.server.id`). There the gateway key is
  the user's, from the masked `gatewayKeyHandle` (server memory, written by the Assistant). It goes into the process
  environment only, never into a home `.env` or the key file (`scrubGatewayKeyFromEnvFile` removes an old server key).
  Nothing falls back to the server key: a missing handle gives `gateway_credential_missing`. A new key restarts the
  process. Once seen, the mode stays on while the registration cannot be read for sure (C8Oforms or its sequence
  missing, an empty symbol table, a read that throws); a deliberate removal of the symbol ends it without a restart, once
  every read for 1.5 s says so and the agents started with users' keys are stopped (`userGatewayKeysSettle`). Run
  `node --test tests/nocode_user_key_release.test.js`. The bundle's owner must equal the call's user. A
  running process keeps its key past its lifetime (by fingerprint). Events never carry the key (`redactUserGatewayKey`):
  each entry keeps the keys it was given in memory (`rememberEntryGatewayKey`, non-enumerable), so a renewed or purged
  handle changes nothing, and any `sk-` key-shaped token is masked as a floor. The Studio key file path is unchanged.
- On a server with per-user keys (`serverUsesUserGatewayKeys`: registered, or seen and not deliberately removed), only a
  Vibe confined by Landlock under `files` or `mcp-only` runs, whatever the profile or the caller
  (`userGatewayKeyIsolationRefusal`, also checked when a process is reused). Every other agent answers
  `agent_isolation_unavailable`. `sandboxed-shell` is capped to `files` there (`engineNoCodeToolInfo`).
  `sandbox/c8o-agent-isolation-test.sh` (T1) checks the isolation on Linux, and the helper's CI runs it.
- `gatewayBudgetError` / `pushEvent`: a LiteLLM budget refusal (type `budget_exceeded`, HTTP 429 on 1.99.1, 422 from
  1.104 on: the type decides, never the status; entity `team_member` = scope member) is
  `{code: "budget_exceeded", scope, retryable: false}` on every error event, without the gateway message or ids.
  RPM/TPM and upstream 429s, and a 422 that is not a budget, keep their handling.
- On a server with per-user keys a Vibe process, a prewarmed or kept-alive one included, stays with the user it started
  for: another user's start or prompt on its handle gets `conversation_not_owned` (`userGatewayKeyOwnerRefusal`).
- Vibe on the gateway loads `sandbox/python/c8o_gateway_budget.py` (`C8O_GATEWAY_BUDGET_HOOK=1`). A budget 4xx is
  then not retried, and the hook prints `C8O_GATEWAY_BUDGET_EXCEEDED {"scope": …}` on stderr. Claude Code on a gateway
  model asks the gateway once at its first 429 retry. A Codex `error` with `willRetry` does not end the turn. The
  gateway probes (model list, efforts, budget) use the engine's HTTP client and proxy (`postGatewayChatCompletion`).
- Run `node --test tests/nocode_user_gateway_key.test.js tests/nocode_user_key_security.test.js tests/gateway_budget_exceeded.test.js`. With
  `VIBE_TEST_PYTHON=<managed venv python>`, the hook also runs against Vibe's real retry loop.

## Managed runtime update target

- The qualified Vibe runtime is a line, not one version: every 3.2.x from 3.2.2 is fine
  (MANAGED_VIBE_LINE "3.2", MANAGED_VIBE_MINIMUM "3.2.2", 3.1 line until 09/12). Installation
  and the update action ask pip for `mistral-vibe>=3.2.2,<3.3`, so they get the newest
  3.2.x; an installed one is never reinstalled unless the install is forced. 3.2.0 and 3.2.1
  are below the line: their vibe-acp does not advertise session/resume.
- The registry check (`pip index versions`) keeps the released versions (`versions`).
  runtime.latestVersion and targetVersion are the newest final 3.2.x from 3.2.2 among them
  (`managedVibeTargetVersion`), never 3.3 or a pre-release; availableVersion retains
  the registry's newest package. An installed 3.2.x is up to date unless a newer
  3.2.x exists; an older line (3.1.x, 3.0.x) is offered the newest 3.2.x. Existing cached
  registry checks (without the list) follow the line without rewriting the cache or
  starting a runtime. An installed 3.1.x keeps running until the user updates it: every
  3.2 adaptation is chosen by what vibe-acp advertises or answers, never by its version.
- Run tests/runtime_update_target.test.js with the runtime and proxy suites.

## Vibe 3.2 runtime

Benched on 09/12 with vibe-acp 3.1.5 and 3.2.2 behind a recording fake model and a hand-written HTTP MCP, then through
the Assistant and this Bridge on a headless 8.5 engine.

- A conversation whose process ended comes back by `session/resume` when vibe-acp advertises it
  (`agentCapabilities.sessionCapabilities.resume`, 3.2.2 on): no history replay, the answer has `modes` and
  `configOptions`. Else `session/load` (3.1), whose replay is dropped (`replayingSession`). `vibeRestoreSession`:
  -31011 (the session still held by the process just stopped) is asked again for 8 s; another resume failure falls back
  to `session/load`; -32602 "Session not found" starts a new session. 3.1.5 has a resume handler that answers `{}`
  without advertising it: never used there. Startup timings name the step `acp/session-resume`.
- vibe-acp gets `VIBE_CLI_OIDC_ENABLED=0`, `VIBE_TOKEN_STORE=memory` and `CI=true` (`applyVibeRuntimeEnvironment`,
  unless the caller set them): 3.2.2 signs in with OIDC by default and reads the OIDC session of the OS keyring, shared
  by every home of the OS user; it no longer sets CI for the agent's shell commands. 3.1 reads none of them.
- config.toml has `enable_telemetry = false` (both profiles, revision `...-telemetry-off`): 3.2.2 connects to Mistral's
  Sentry as it starts otherwise.
- A refused key (-32000 auth_required on 3.2, -31002 on 3.1, "Invalid API key" / "credential was rejected") and a sign-in
  that cannot be checked (-31009) get `authRefusal {code, retryable}` and a message without the variable name
  (`noteVibeAuthRefusal`). The process keeps refusing every prompt after a 401 (both versions): a new key restarts it.
- Unchanged in 3.2.2: tool results over 16,000 characters are saved to the session's tool-results and the model sees an
  excerpt; images in tool results become "[Image]" with the generic backend unless the provider sets
  `tool_result_images = true` (exists since 3.1.5, not written by the Bridge); no `web_fetch` builtin.
  `compaction_prompt_id` is ignored by 3.1.5 and 3.2.2 ("no longer used" in vibe.log): the Convertigo compaction prompt
  has no effect.
- With no cached MCP descriptor (every new Studio conversation: its home is its own), 3.2.2 lets the first turn wait
  2.5 s for the MCP tools (`_COLD_INTEGRATIONS_WAIT_S`), then runs without them; 3.1.5 waited for the discovery. Bench:
  an MCP listing its tools in 4 s or 8 s left the first two messages without any Convertigo tool. `vibeStart` waits
  (`waitForVibeMcpDescriptor`, startup step `mcp/tools`, at most 20 s, never for a settings probe or an MCP the probe
  found missing) until `<VIBE_HOME>/logs/mcp-descriptors/unified/v2/*.json` has a descriptor of the server (its
  `sourceName`) of the last 24 h. Live on a headless engine: 0.7-1.1 s on a new conversation, 2-6 ms on a resumed one.
- Run `node --test tests/vibe_runtime_3_2.test.js` and the suite with `VIBE_TEST_PYTHON(S)` on both runtimes.

## Printed JSON tool calls

The ACP adapter retains the complete final-message candidate up to 262144 characters,
separately from the short announcement tail. It never classifies a suffix after overflow.
The candidate is the last agent message only: a chunk with a new `messageId` starts it
again, as the panel shows the last message alone as the answer. A printed call written as
its own message after a narration was read with the narration and never nudged (3.1.0
lines in `tests/fixtures/vibe-3.1.0-printed-call-second-message.ndjson`).
A known tool or namespaced MCP tool followed only by a JSON object (with up to eight
non-word separator characters) can request a real tool call in the same session.
It never executes arguments from text. Printed-call retries default to one per user
turn; `agentbridge.vibe.printed_call_retries=0` disables them, and values above one
are capped at one. Bare-name and announcement nudges retain their separate existing
bounds. Stop, cancellation, errors and refused writes do not restart a turn.
The existing `turn/nudge` and progress events record tool/count/limit/length, without
copying printed arguments to the retry log. Run `node --test tests/printed_json_call.test.js
tests/vibe_turn_nudge.test.js` and the full Bridge suite. All transcripts in the new
regression tests are synthetic; no inference is needed.
