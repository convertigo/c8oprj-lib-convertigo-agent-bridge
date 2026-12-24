# Bridge Contract

Le contrat initial est expose par le projet Convertigo dedie
`lib_ConvertigoAgentBridge`. `lib_ConvertigoMCP` reste uniquement le serveur MCP que
l'agent peut appeler sur :

```text
http://localhost:18082/convertigo/api/mcp
```

Les clients Studio Eclipse, Studio Web ou NoCode peuvent consommer le bridge en
HTTP classique. Le stream est un long-poll avec curseur, sans WebSocket.

## Endpoint HTTP

Dans l'etat actuel, les appels directs ajoutent `__connector=void` :

```text
http://localhost:18082/convertigo/projects/lib_ConvertigoAgentBridge/.json?__connector=void&__sequence=<sequence>
```

Ce connecteur ne sert qu'a satisfaire la resolution HTTP du moteur Convertigo.
Il ne porte aucune logique metier.

## Acces

Les sequences pilotent des agents qui ont des outils fichiers et le MCP Convertigo,
et le Studio ecoute sur toutes les interfaces reseau. Chaque sequence Public commence
par `C8O.agentBridge.requireCaller()` (`js/agent_bridge_access.js`), qui refuse un
appel anonyme (`agent_bridge_caller_refused`) et n'accepte que :

- une session `WEB_ADMIN` (le Studio, ou un pilote apres
  `admin/services/engine.Authenticate`, meme cookie que les appels au bridge) ;
- l'Assistant du meme moteur, qui envoie la cle d'appelant dans l'en-tete
  `X-Convertigo-Agent-Bridge-Key`. La cle est creee au premier usage dans
  `context.server` (`lib_ConvertigoAgentBridge.callerKey.v1`), sous le verrou du store,
  change a chaque demarrage du moteur et n'est jamais ecrite sur disque.

`agent_quota` et `agent_session_metrics` gardent leur propre controle `WEB_ADMIN`.
L'accessibilite ne protege rien ici : en mode Studio, le moteur execute aussi les
sequences Private appelees en HTTP.

## Cycle minimal

Verifier ou installer Python dans le workspace Convertigo :

```json
{
  "__connector": "void",
  "__sequence": "agent_python_setup",
  "install": "true"
}
```

Verifier le runtime Vibe :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_setup",
  "install": "false",
  "configure": "false"
}
```

Installer/configurer Vibe dans `<workspace>/agents/vibe` si besoin :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_setup",
  "install": "true",
  "configure": "true",
  "mcpEndpoint": "http://localhost:18082/convertigo/api/mcp"
}
```

`agent_vibe_setup install=true` appelle le meme bootstrap Python que
`agent_python_setup`, meme si un Python systeme est disponible. Le runtime
Python gere est installe sous `<workspace>/agents/runtimes/python`, puis le
venv Vibe sous `<workspace>/agents/vibe/.venv` est cree ou migre avec ce
runtime.

Les installations serveur peuvent utiliser un miroir interne :

```json
{
  "__connector": "void",
  "__sequence": "agent_python_setup",
  "install": "true",
  "pythonAssetUrlPrefix": "https://mirror.example/pbs/{tag}",
  "pythonArchiveSha256": "..."
}
```

Les chemins de configuration (`installDir`, `pythonInstallDir`, `cwd`) sont
relatifs au workspace Convertigo quand ils ne sont pas absolus.

Demarrer une session ACP :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_start",
  "handle": "agent-vibe-acp-1",
  "cwd": "/Users/nicolas/git",
  "vibeHome": "/Users/nicolas/git/agents/vibe/.vibe-home",
  "mcpEndpoint": "http://localhost:18082/convertigo/api/mcp",
  "env": "{\"MISTRAL_API_KEY\":\"...\"}",
  "ttlSeconds": "3600"
}
```

Demarrer une session ACP avec isolation par conversation :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_start",
  "handle": "agent-vibe-acp-1",
  "cwd": "/Users/nicolas/git",
  "vibeHomeScope": "conversation",
  "userId": "user stable id",
  "conversationId": "conversation stable id",
  "projectId": "project stable id",
  "credentialsPolicy": "user-home"
}
```

Envoyer un prompt sans bloquer :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_prompt",
  "handle": "agent-vibe-acp-1",
  "prompt": "Inspecte le workspace Convertigo et resume le projet courant.",
  "waitForCompletion": "false"
}
```

Lire le stream :

```json
{
  "__connector": "void",
  "__sequence": "agent_events",
  "handle": "agent-vibe-acp-1",
  "cursor": "0",
  "limit": "100",
  "waitMs": "1000"
}
```

Arreter :

```json
{
  "__connector": "void",
  "__sequence": "agent_vibe_close",
  "handle": "agent-vibe-acp-1"
}
```

## Codex resident

Le bridge utilise maintenant Codex en mode resident par defaut, via :

```text
codex app-server --listen stdio://
```

`agent_codex_start` lance ce process, initialise le protocole JSON-RPC
app-server, puis cree ou reprend un thread Codex. `agent_codex_prompt` n'appelle
plus `codex exec` en mode par defaut ; il envoie un `turn/start` au process
stdio deja vivant.

`agent_codex_start` est idempotent pour un handle vivant. Si le handle existe
encore dans le registry serveur et que son process est vivant, la sequence
retourne `status: "already_running"` et reutilise le meme app-server. Cette
propriete permet a l'Assistant de prechauffer Codex quand l'utilisateur reprend
une conversation, avant le premier prompt.

Le mode historique reste disponible en fallback avec `codexRuntimeMode=exec`.
Dans ce cas, chaque prompt repasse par `codex exec --json` ou
`codex exec resume --json`.

## Claude Code resident

`agent_claude_start` lance :

```text
claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-mode bypassPermissions --mcp-config <home>/convertigo-mcp.json --strict-mcp-config [--model <alias>] [--effort <level>] [--resume <sessionId>]
```

`agent_claude_prompt` ecrit un message `{"type":"user","message":{...}}` sur le
stdin du process vivant. `agent_claude_start` est idempotent pour un handle
vivant (`already_running`) et redemarre le process avec `--resume` quand le
modele, l'effort, le mode reveal ou le jeton MCP change. L'id de session Claude
est expose dans `state.sessionId` et repris par l'Assistant comme
`externalSessionId`.

Il redemarre aussi, sur la meme session, quand la cle de catalogue MCP de
l'Assistant change (`mcpCatalogKey`, `feedback:on|mcp:<version>` : `report-create`
apparait quand l'utilisateur accepte d'envoyer ses retours ; un process demarre
sans cle vaut `feedback:off`) ou quand lib_ConvertigoMCP a ete reinstalle depuis
son demarrage (`warning` `mcp_catalog_changed` ou `mcp_generation_changed`), au
demarrage comme au prompt. `agent_claude_start` n'a pas de variable pour la cle :
l'Assistant l'envoie comme parametre de requete, lu par les replis du Bridge.

Un tour interrompu (Stop, ou le Bridge pour des echecs identiques) finit sur un
`result` qui n'est pas un succes (`error_during_execution`) : c'est un `turn/end`
avec `interrupted: true`, `subtype` et `result.stopReason: "cancelled"`, jamais un
`turn/error`. Un vrai echec garde son `turn/error`, avec le sous-type lisible a
part du texte (`error.code`, `error.subtype`, `subtype`).

## Semantique des evenements

Chaque evenement contient :

- `index` : curseur strictement croissant par process.
- `at` : timestamp epoch millis.
- `type` : type normalise de l'evenement.
- `data` : payload de l'evenement.

`agent_events` retourne le prochain curseur a utiliser. Le client rappelle la
sequence avec ce curseur pour recevoir uniquement les nouveaux evenements.

Types normalises principaux :

- `system/start`, `system/exit`, `system/closed`
- `acp/request`, `acp/response`, `acp/session`, `acp/error`
- `reasoning/chunk`
- `answer/chunk`
- `tool/start`, `tool/update`
- `usage/update`
- `plan/update`
- `commands/update`
- `permission/request`, `permission/selected`

Les notifications ACP `agent_thought_chunk`, `agent_message_chunk`,
`tool_call`, `tool_call_update`, `usage_update`,
`available_commands_update` et `plan` sont converties en evenements pollables.

Un `tool/update` au statut `failed` porte `failure` : `code`, `message`,
`retryable`, `details` et `durationMs` (mesure depuis le `tool_call`). Vibe
repond a tout appel qu'il n'a pas pu mener par le meme message, "The provided
tool call failed" : la cause est le code (`mcp_transport_failed`,
`mcp_timeout`, `mcp_authorization_required`...).

Vibe rend toute erreur HTTP d'un MCP en `mcp_http_error`, non reessayable, sans
le statut ni le corps. lib_ConvertigoMCP garde la derniere reponse
reessayable (le 503 d'un jeton qu'il n'a pas pu verifier) de chaque
conversation Tigo (`X-Convertigo-Conversation-Id`) dans `context.server`, sous
`lib_ConvertigoMCP.retryableAnswers`. Un `mcp_http_error` d'une session dont
la conversation a recu une telle reponse pendant l'appel est donc
`retryable: true`, avec `details` `{httpStatus, mcpCode}` quand Vibe n'en
donne pas.

Un process ne mene qu'un tour a la fois : tant qu'un tour tourne,
`agent_vibe_prompt` repond `status: "busy"` sans rien envoyer a Vibe. Seule la
fin de la requete du tour en cours (`turn/end` ou `turn/error` du meme
`requestId`) le termine : le refus d'un second prompt ne le termine pas.

Une session Vibe qui a perdu le MCP Convertigo le reste : un HTTP 401 du MCP
pendant un appel fait suspendre le serveur pour la session. Jusqu'a Vibe 3.0.2,
la suspension demande au coeur Rust une reconfiguration qu'il refuse pendant
l'appel : l'echec dit "Core rejected durable input: RustRejectedApplyResult(...
code='invalid_state', command_type='reconfigure', state='running'))" (code
`effect_recovery_failed`), et chaque appel suivant le repete. Depuis 3.0.3,
l'appel echoue en `mcp_authorization_required`, puis en `mcp_unknown_route`.
Un `tool/update` en echec qui porte un refus du coeur a `coreRefusal` :
`rejection`, `code`, `commandType`, `state` et `repr`. Le premier de ces echecs
(refus du coeur sur tout outil, ou `mcp_authorization_required` /
`mcp_unknown_route` sur un outil Convertigo) donne un `warning`
`core_rejected_input` ou `convertigo_mcp_suspended` et marque le process ; un
tour dont la requete echoue sur un refus du coeur le marque aussi. Au
troisieme de suite (un appel reussi remet le compte a zero), le Bridge annule
le tour Vibe (`session/cancel`, `turn/interrupt_requested` de raison `mcp_lost`,
`warning` `mcp_lost_turn_stopped`, avec `resume: true|false`).

Une fois par message de l'utilisateur (`resume: true`), le tour de l'Assistant
continue : la reponse de Vibe a l'annulation ne finit pas le tour (ni `turn/end`
ni `acp/response_error`), ou, sans reponse 15 s plus tard, le process est arrete
sans evenement de fin (`mcp_lost_process_stopped`, etat `restarting`). Le Bridge
attend ensuite le MCP comme au demarrage (sonde `initialize` avec le jeton de la
session toutes les 2 s, `progress/message` de code `convertigo_mcp_wait`, 60 s au
plus), redemarre Vibe sur la meme session dans le meme tour (memes handle, flux et
curseurs) et lui envoie une consigne de reprise : les outils Convertigo ont ete
perdus puis sont revenus, la derniere modification peut etre incomplete, appeler
`project-changes`, relire les objets modifies depuis la derniere preuve reussie,
reparer ce qui est a moitie fait, puis continuer la demande. Il pousse `warning`
`mcp_lost_resumed` (`cause` : `convertigo_mcp_suspended` ou `core_rejected_input`,
`requestId` de la reprise, `message`) et une ligne `progress/message` de code
`mcp_lost_resumed`. Si le MCP ne revient pas, le tour finit par `warning`
`convertigo_mcp_unreachable` et `turn/error`
`{code: "convertigo_mcp_unreachable", message}` (francais puis anglais, qui dit
que la derniere modification peut etre incomplete).

Une deuxieme perte dans le meme message (`resume: false`) garde l'ancien
comportement : le process est arrete si le tour tourne encore 15 s plus tard
(`mcp_lost_process_stopped`) et le demarrage suivant remplace un process marque,
sur la meme session (`warning` `mcp_lost_restart`) : le nouveau process relit ses
outils et son jeton MCP.

### Changements non prouves en fin de tour (Vibe)

lib_ConvertigoMCP ecrit, pour chaque conversation qu'il recoit dans
`X-Convertigo-Conversation-Id`, l'etat de ses preuves dans `context.server`, sous
`lib_ConvertigoMCP.proofState` : une map de l'id de conversation vers une chaine
JSON `{"v":1, "at", "writes", "unproven":[{"qname", "project", "kind":
"backend"|"ui"|"file", "changedAt"}], "lastProof": {"tool", "target", "at",
"ok"}|null}`. Le Bridge la lit sans rien supposer (cle, map ou entree absente,
`v` autre que 1 : rien). Quand le dernier message du modele finirait un tour, il
garde les elements de `changedAt` posterieur au debut du tour de l'utilisateur et
retire les `ui` qu'un appel Playwright vu par le Bridge (`browser_snapshot`,
`browser_evaluate`, `browser_take_screenshot`, `browser_click`,
`browser_navigate` du serveur `playwright`, ou un `run_typescript` qui les appelle)
a prouves en reussissant apres leur changement.

- S'il en reste et que la reponse se dit reussie (corrige, resolu, regle,
  fonctionne, operationnel, build OK/reussi, c'est bon, fixed, resolved, works,
  working, build OK/succeeded..., hors negation) sans dire deja qu'ils ne sont pas
  verifies (non verifie, pas pu verifier, reste a verifier, non prouve, not
  verified, could not verify, unverified...), le Bridge envoie dans le meme tour
  une consigne : prouver les QNames listes (15 au plus) avec `requestable-execute`
  ou `browser-verify`, ou dire clairement a l'utilisateur lesquels ne sont pas
  verifies et pourquoi. Une seule par message de l'utilisateur, hors du compte des
  autres relances : `turn/nudge` de raison `unproven_changes` (`items`,
  `itemCount`) et une ligne `progress/message`. La meme consigne part quand la
  reponse ne se dit pas reussie mais que le tour a agi (un appel qui change
  quelque chose) sans rien demander a l'utilisateur (ni question, ni carte qui
  demande) : elle commence alors par « your turn ends ».
- Un tour qui a agi et finit avec son plan ouvert (une etape `pending` ou
  `in_progress` de la derniere mise a jour `plan`), sans rien demander a
  l'utilisateur, recoit une fois par message de l'utilisateur une consigne de
  continuer ou de dire pourquoi il s'arrete : `turn/nudge` de raison `open_plan`
  (`plan: {done, total}`), compte avec les autres relances du tour (deux au plus).
- Qu'il ait relance ou non, un tour qui finit (son `turn/end`, arret compris) avec
  des elements restants pousse juste avant son `turn/end` un `warning`
  `{phase: "turn/proof", reason: "unverified_changes", items: [{qname, kind}]
  (15 au plus), count: <total>, nudged: true|false, message: "<N> change(s) not
  proven after their last change"}`.

### MCP Convertigo absent au demarrage d'une session Vibe

Vibe 3.1 resout ses serveurs MCP au demarrage d'une session (`session/new`,
`session/load`). Si le MCP Convertigo refuse alors la connexion ou le jeton, la
session n'a aucun outil Convertigo pendant toute sa vie, meme quand le MCP repond
de nouveau. Vibe le dit une fois, par un message d'agent a lui juste apres le
demarrage : `MCP server 'Convertigo' failed to connect: mcp_transport_failed.`
(ou `authentication was rejected.`). Le Bridge :

- sonde le MCP avant de demarrer un process qui l'utilise (Studio et No Code) :
  un `initialize` MCP avec l'url et les en-tetes que Vibe utilisera, en direct
  sans proxy pour une adresse locale (environ 12 ms quand il repond). S'il ne
  repond pas, le demarrage l'attend jusqu'a 6 s, puis demarre le process marque ;
- lit la notice : c'est une ligne du journal (`progress/message`, code
  `mcp_connect_failed`), jamais la reponse. Une notice qui nomme `Convertigo` ou
  `convertigo-flow` marque le process, sauf si un outil Convertigo y a deja
  repondu (un rafraichissement rate garde ses outils) ;
- ne lance jamais de tour sur un process marque : `agent_vibe_prompt` demarre le
  tour sans l'envoyer a Vibe (`turn/start` avec `deferred: "convertigo_mcp"`,
  `requestId` `mcp-wait-<ms>`), pousse `warning`
  `convertigo_mcp_unavailable_at_start` (`source` `probe` ou `notice`, `error`),
  attend le MCP (une sonde toutes les 2 s, une ligne `progress/message` de code
  `convertigo_mcp_wait` toutes les 15 s, 60 s au plus), puis redemarre Vibe sur la
  meme session dans le meme tour et lui envoie le message
  (`warning` `convertigo_mcp_restarted`, `resent: false`) ;
- pendant un tour, une notice annule le tour Vibe (`session/cancel`, `warning`
  `convertigo_mcp_unavailable_at_start`, `source: "notice"`) ; a sa reponse (ou
  15 s apres, process arrete), meme attente et meme redemarrage, puis Vibe recoit
  de nouveau le message avec une note (`convertigo_mcp_restarted`,
  `resent: true`), une fois par message de l'utilisateur ;
- si le MCP ne revient pas (ou se coupe de nouveau apres ce redemarrage), le tour
  finit par `warning` `convertigo_mcp_unreachable` (`code` : `connection_refused`,
  `timeout`, `unauthorized`, `http_<status>`, `restart_limit`,
  `restart_failed`...; `attempts`, `waitedMs`, `cause`) puis `turn/error`
  `{code: "convertigo_mcp_unreachable", message}` dont le message, en francais puis
  en anglais, dit a l'utilisateur que le MCP ne repond pas. Le process garde sa
  marque : le message suivant redemarre Vibe des que le MCP repond.

Le redemarrage dans le tour (`restartVibeInPlace`) repasse par `agent_vibe_start`
avec les options du premier demarrage : le nouveau process prend le handle, le
tour et le flux d'evenements de l'ancien (memes curseurs, indices croissants),
l'ancien ne pousse plus rien. Pendant ce temps l'etat du handle est `restarting`
(ni `exited` ni `closed`) et une lecture `agent_events` attend le nouveau process.
Une session vide qui ne se recharge pas (`Session not found`) est remplacee par
une nouvelle : un evenement `session/update` porte son `sessionId`. Un `Stop`
pendant l'attente finit le tour (`turn/end`, `stopReason: "cancelled"`).

### Jeton MCP gere expire (Vibe)

Un process Vibe garde son jeton MCP toute sa vie (`CONVERTIGO_MCP_TOKEN`, en-tete
`Authorization` de son `config.toml`). Le jeton gere du panneau a un bail
(lib_ConvertigoMCP) : il finit apres son temps d'inactivite (30 min) ou quand
le moteur ne le tient plus. Le MCP repond alors a un `tools/call` par l'erreur
de l'outil `MCP token expired: ...`, et refuse un `tools/list` par un 401 apres
lequel Vibe n'a plus d'outil Convertigo. Le Bridge :

- reconnait la fin du jeton : la reponse `MCP token expired` d'un outil
  Convertigo, un `mcp_authorization_required`/`mcp_unknown_route` alors que le
  bail est fini, le bail fini sous un tour (son gardien) ou au moment d'un
  prompt ;
- pousse `warning` `mcp_token_expired` (`phase: "mcp/auth"`, `source` :
  `tool_answer`, `unauthorized`, `lease_ended`; `resume`), et son etat
  (`state.mcpTokenRenewal`) vaut `"needed"` ;
- ne peut pas creer de jeton (McpManagedTokenCreate demande un administrateur) :
  l'Assistant en donne un dans sa lecture `agent_events` (parametre de requete
  `mcpBearerTokenHandle`, le handle d'un jeton vivant en memoire serveur) ; le
  Bridge ne prend qu'un autre jeton dont le bail vit (`"received"`) ;
- pendant un tour, annule le tour Vibe, attend le jeton (une ligne
  `progress/message` de code `mcp_token_wait` toutes les 15 s, 60 s au plus),
  redemarre Vibe avec lui dans le meme tour (`restartVibeInPlace`) et reprend
  (`warning` `mcp_lost_resumed`, `cause: "mcp_token_expired"`), une fois par
  message ; un prompt a un process dont le bail est fini attend de meme
  (`turn/start` avec `deferred: "mcp_token"`) puis Vibe recoit le message ;
- sans jeton dans les 60 s, finit le tour par `warning`
  `convertigo_mcp_unreachable` (`code: "token_expired"`) et `turn/error`
  `{code: "convertigo_mcp_unreachable", message}` ; le demarrage suivant remplace
  le process (`restartReason` `mcp_token_expired`).

La reprise d'un MCP perdu (`convertigo_mcp_suspended`) renouvelle de meme le
jeton avant de redemarrer Vibe quand son bail est fini.

### MCP Convertigo muet avant l'appel (Vibe)

Vibe 3.2 ouvre une session MCP pour chaque appel. Quand le MCP Convertigo ne
repond pas, l'ouverture (ou la liste des outils) echoue et l'appel finit en
`failed` avec `mcp_transport_failed`, `mcp_timeout` ou
`mcp_transport_disconnected` et un message qui dit `failed before the call` :
l'outil n'a pas tourne. Le Bridge compte ces echecs comme un MCP perdu (cause
`convertigo_mcp_unanswered`) :

- le premier pousse `warning` `convertigo_mcp_unanswered` (`phase: "vibe/mcp"`,
  `detail`) ; seul un appel Convertigo qui passe remet le compte a zero, un autre
  outil non ; le process n'est pas marque pour un redemarrage ;
- au troisieme, `warning` `mcp_lost_turn_stopped` (`cause`, `count`, `resume`),
  annulation du tour Vibe, attente du MCP puis redemarrage de Vibe sur la meme
  session dans le meme tour, avec une note qui dit a l'agent de refaire l'appel
  qui a echoue (`mcp_lost_resumed`), une fois par message ;
- deja repris pour ce message, ou MCP qui ne revient pas : `warning`
  `convertigo_mcp_unreachable` (`cause: "convertigo_mcp_unanswered"`) et
  `turn/error` `{code: "convertigo_mcp_unreachable", message}`, la phrase
  bilingue qui dit que le MCP ne repond pas ;
- l'evenement `tool/update` de ces echecs porte `mcpLost: true`.

Les instructions des homes Vibe (Studio, No Code, facade Flow) disent a l'agent
de ne plus appeler d'outil Convertigo ni de contourner (curl, fichiers) apres un
tel echec, et qu'un outil appele depuis `run_typescript` est annule a 60 s du
programme (limite de Vibe) : un outil long s'appelle seul.

### Credit et erreurs du fournisseur du modele (tous les runtimes)

Le runtime laisse passer le texte du fournisseur : `Client error '402 Payment
Required' for url ... Out of credits`, `You're out of Vibe allowance.` (Vibe
-31001, `data.reason: "usage_limit"`), `API error occurred: Status N. Body:
{...}`. Un evenement d'erreur (`turn/error`, `acp/response_error`, `error`,
`turn/failed`) qui en porte un devient `{code, status, retryable, message,
error: {code, status, message}, providerError}` avec les ids du tour, sans corps
ni url du fournisseur :

- `provider_credit_exhausted` (402, credits ou forfait epuises ; la date de
  renouvellement quand Vibe la donne) : recharger le compte du fournisseur,
  attendre le renouvellement, ou choisir un autre modele ou agent ;
- `provider_rate_limited` (429, `retryable`) : attendre une minute ;
- `provider_error` : un 5xx (`retryable`, reessayer dans quelques minutes) ou un
  autre 4xx (renvoyer le message, sinon changer de modele ou de conversation).

Restent a leur traitement : une cle refusee (401, 403, 407), un budget de la
passerelle (`budget_exceeded`), un modele refuse, une connexion refusee, l'erreur
HTTP d'un serveur local (le MCP Convertigo) et les lignes `stderr`.

### Echecs identiques d'un outil (tous les runtimes)

Un agent qui repete un appel en echec n'etait arrete par rien (150
`browser_evaluate` en 5 min sur la meme erreur). Chaque `tool/update` en echec
(Vibe, Codex, l'autre runtime de la passerelle) est compare aux autres du tour,
sans reussite de cet outil entre les deux, de deux facons :

- le meme appel : meme outil, memes arguments, meme erreur. Dans l'erreur, les
  horodatages, durees, numeros de ligne et autres nombres isoles sont masques ;
  un nombre colle a un nom (`client1`, `step_2`) reste, il fait partie du nom ;
- un appel semblable : meme outil, erreur semblable une fois tous les nombres
  masques, arguments differents (un autre `old_string` sur le meme fichier, un
  autre selecteur, `client1` puis `client2`). Une erreur qui ne dit rien de
  l'appel (code de sortie, `The provided tool call failed`, rien trouve) n'a pas
  d'appels semblables : 30 commandes differentes qui sortent en code 1 ne sont
  pas une boucle.

Les arguments viennent du `tool_call` de Vibe (`rawInput`), de l'appel de
l'autre runtime, de l'item de Codex (`command`, `arguments`) ; un runtime qui
n'en donne pas est compte sur son erreur seule. Une reussite de l'outil remet
ses comptes a zero et leve sa note (un long tour dont les editions reussissent
pour la plupart n'est pas une boucle). Ne comptent pas : `mcpLost: true`, un
echec `retryable`.

Pour un outil cle par ses arguments (shell, `run_typescript`, recherche), une
reussite ne remet a zero que les echecs du meme appel : `echo ok` qui reussit
n'efface pas les echecs de `npm run build`.

Limite (Vibe 3.2.8, verifie le 23/12 sur `vibe-acp` derriere un faux modele) :
une commande shell qui sort avec un code non nul arrive `completed`, et son
`rawOutput` vaut `{stdout, stderr, output, truncated}`, sans code de sortie ni
marque d'echec. Le code n'existe que dans ce que recoit le modele
(`returncode`), dans le journal de session (`tool_succeeded`,
`structured_content.returncode`) et pour les hooks `post_tool`
(`tool_output.returncode`). Le Bridge ne devine pas l'echec a partir du texte :
`cat /nexiste/pas` repete n'est ni note ni arrete
(`tests/fixtures/vibe-3.2.8-shell-exit-1.ndjson`). Seuls les echecs que Vibe
marque `failed` comptent pour le shell.

- au 4e echec du meme appel, ou au 4e echec semblable de suite :
  `warning` `tool_loop_noted` (`phase: "turn/loop"`, `tool`, `count` le nombre
  d'echecs compte, `error` coupee a 300 caracteres, et `variedArguments: true`
  quand les arguments changeaient d'un echec a l'autre), `progress/message` de code
  `tool_loop_noted`, interruption du pas de l'agent
  (`turn/interrupt_requested`, `reason: "tool_loop"`), puis, dans le meme tour de
  l'utilisateur, une note a l'agent (`turn/nudge`, `reason: "tool_loop"`) :
  l'outil, l'erreur, changer l'appel ou dire a l'utilisateur ce qui bloque ;
- un travail qui avance n'est pas une boucle, si un autre appel (une
  modification, une recherche) a reussi depuis le dernier echec : un echec qui
  annonce moins d'erreurs que tous les precedents (12 tests en echec, puis 9)
  repart a 1, sans limite ; un echec pas encore vu (une commande dont la sortie
  donne d'autres nombres, un autre site web) repart a 1 aussi, mais 12 echecs
  sans meilleur resultat sont une boucle : note au 12e, arret au suivant. Tout le
  reste compte comme le meme echec. Dates, durees, tailles et numeros de ligne
  sont ignores, et le port d'une adresse ne fait pas un autre site ;
- des appels envoyes ensemble comptent une fois : l'agent n'a encore lu aucune
  reponse ;
- ensuite, le meme appel en echec encore, ou le 8e echec semblable de suite
  (`variedArguments: true`, `count` 8) : `warning`
  `tool_loop_stopped` et le tour finit (`turn/end` ou `turn/error` du runtime) ;
  la note du `turn/nudge` porte aussi `variedArguments` dans ce cas ;
  un autre appel qui atteint 4 recoit d'abord sa propre note ; deux notes par
  outil et quatre par message au plus, puis la boucle suivante arrete le tour ;
- un Stop de l'utilisateur entre les deux finit le tour : pas de note.

### Tour deja en cours (Vibe)

Vibe refuse un prompt, ou un reglage (`session/set_config_option`), quand un
tour a lui tourne : `A turn is already running`. Il peut encore fermer un tour
juste apres avoir repondu au prompt qu'un Stop a annule. Le Bridge :

- admet un prompt en une etape : la verification qu'aucun tour ne tourne et le
  debut du tour se font sous la porte du process (`admissionGate`) ; un second
  prompt repond `busy` sans aller a Vibe ;
- renvoie un prompt que Vibe refuse ainsi quand Vibe peut fermer un tour (moins
  de 10 s apres un `session/cancel`, la fin d'un tour, ou son travail hors d'un
  tour du Bridge) : toutes les 250 ms, 15 s au plus, dans le meme tour (evenement
  `turn/retry`, `progress/message` de code `turn_busy_wait` apres 2 s) ; sinon le
  tour finit par `turn/error` `{busy: true, error: {code: "turn_busy", message}}` :
  le message n'a pas ete envoye ;
- ne change aucun reglage pendant un tour : un modele ou un effort demande par
  un demarrage pendant un tour s'applique au prompt suivant, et un reglage refuse
  pendant la fermeture d'un tour est renvoye (meme budget) ;
- ne pousse pour ces refus ni `turn/error` ni `acp/response_error` du tour : le
  refus d'un prompt qui n'est pas celui du tour est un `warning` `turn_busy` ou
  `other_prompt_error` (`otherRequest: true`).

### Modeles de la passerelle Convertigo (Vibe)

La liste des modeles est `gateway-models.json`, un fichier pour tout le serveur.
Une lecture `runtimePresenceOnly` (ouverture du panneau, creation d'une
conversation) sert la liste en cache, et relit `/models` quand elle a plus de
5 min : la liste seule, 1,5 s de connexion et 2,5 s de lecture au plus, sans
sonde d'effort ni Vibe de reglages. Un modele nouveau n'a pas d'efforts jusqu'a
la lecture complete suivante, qui ne sonde que lui. Si la passerelle ne repond
pas, la liste en cache reste, et la lecture suivante attend de nouveau 5 min.

Quand le fournisseur derriere la passerelle refuse le modele d'un tour (Mistral
`tier_not_allowed`, code 1910, HTTP 403 ; LiteLLM `key_model_access_denied` ;
passerelle Convertigo `team_model_access_denied`, HTTP 403, "is not available
for this API key"),
le `turn/error` et l'`acp/response_error` du tour portent
`modelRefused: {code: "model_not_allowed", model: "<alias>", retryable: false}`
et leur message d'erreur devient `model_not_allowed: The gateway does not give
access to the model <alias> (<type>). Choose another model.` a la place du
corps du fournisseur. Le modele sort de l'offre (`refused` du fichier) jusqu'a
ce qu'une lecture complete le sonde de nouveau et que la passerelle l'accepte ;
un demarrage qui le demande recoit le modele par defaut. Une sonde d'effort
refusee de la meme facon le retire aussi.

Le modele de vision de la conversation, pour lib_ConvertigoMCP : son
verificateur (`subagent-run` profil `verifier`, `browser-verify`) et
`image-describe` (aussi derriere les captures d'apercu No Code) suivent le
modele de la conversation quand il lit les images et que la passerelle y donne
acces, sinon `mistral/mistral-large-4`. A chaque prompt d'une conversation Vibe
de la passerelle, et a chaque changement de son modele, le Bridge ecrit dans
`context.server`, sous `lib_ConvertigoAgentBridge.conversationModels`, une map
de l'id de conversation (`X-Convertigo-Conversation-Id`) vers une chaine JSON
`{"v":1, "at", "model": "<nom passerelle du modele>", "visionModel": "<ce nom,
ou vide>"}`. `visionModel` est vide pour un modele sans images (GLM 5.3), refuse
(`refused` de `gateway-models.json`), mene par l'autre runtime d'agent de la
passerelle (`gatewayClaudeModel`), ou absent de la liste.
Les entrees de plus de 24 h partent, 500 conversations au plus. Le MCP garde
Large 4 sans entree, et y revient si la passerelle refuse le modele ou si son
premier appel echoue.

Dans ce prototype, les demandes ACP `session/request_permission` sont traitees
automatiquement en selectionnant l'option `allow_once` ou une option
equivalente quand elle existe.

## Registry serveur

Le registry des process est stocke dans `context.server` sous une cle propre au
projet. Les handles ne sont donc pas serialises en base et disparaissent au
redemarrage du moteur Convertigo.

Un handle courant est aussi stocke dans la session HTTP avec
`context.httpSession`. Une UI peut donc demarrer un process, puis appeler
`agent_vibe_prompt` et `agent_events` sans repasser explicitement le handle tant
que la session HTTP reste la meme.

Pour Codex app-server, le bridge ecrit en plus un fichier PID par handle sous :

```text
<workspaceRoot>/agents/codex/app-server-pids/<handle>.json
```

Ce fichier contient le PID du wrapper Node, la commande, le workspace root, le
handle et le TTL. Il sert uniquement au nettoyage des process orphelins quand le
registry `context.server` a ete perdu, par exemple apres un reload projet ou un
redemarrage partiel. Les PID files ne remplacent pas le registry memoire pour le
flux normal.

## Isolation et credentials

Le `VIBE_HOME` est resolu avant le demarrage du process :

- `vibeHome` explicite : utilise tel quel.
- `vibeHomeScope=shared` : `<workspace>/agents/vibe/.vibe-home`.
- `vibeHomeScope=user` : home dedie a `userId`.
- `vibeHomeScope=conversation` : home dedie a `conversationId`, optionnellement
  sous `userId` et `projectId`.

Les identifiants ne sont pas recopies en clair dans les chemins ; le bridge
utilise des UUID stables derives des valeurs fournies.

Le setup copie `~/.vibe/.env` vers le `VIBE_HOME` scope quand il existe. Les
credentials sont ensuite choisis avec `credentialsPolicy`; la valeur par
defaut est `vibe-home` :

- `explicit` : variables fournies dans `env` uniquement.
- `user-home` : lit `~/.vibe/.env` et injecte les variables absentes.
- `vibe-home` : lit `<VIBE_HOME>/.env`.
- `auto` : lit d'abord `<VIBE_HOME>/.env`, puis `~/.vibe/.env`.

Le status retourne les noms de variables disponibles, jamais leurs valeurs.

## Nettoyage

`agent_sweep_expired` ferme les process dont l'inactivite depasse leur TTL, ou
le seuil `maxIdleSeconds` fourni a l'appel. Cette sequence est faite pour etre
appelee plus tard par un scheduler Convertigo.

Au demarrage Codex, `agent_codex_start` balaie aussi les PID files Codex et
ferme les app-servers orphelins expires. Un process est conserve si son PID est
encore reference par une entree vivante du registry. Quand un handle est ferme
normalement avec `agent_codex_close`, le PID file correspondant est supprime.

Les runtimes Python ne sont pas supprimes par `agent_sweep_expired`. Ils sont
des outils partages du workspace, comme le cache Node.js du moteur.

## Validation locale

Validation faite le 2026-06-15 via HTTP `localhost:18082` :

- `agent_vibe_setup install=false configure=false` retourne `status: "ready"`.
- `agent_vibe_start` avec `MISTRAL_API_KEY=dummy` valide le handshake ACP
  `initialize` + `session/new`.
- Le resultat `session/new.configOptions` alimente le catalogue de modeles et
  niveaux de raisonnement du provider Vibe; les changements sont appliques par
  `session/set_config_option` et caches par `VIBE_HOME`.
- Le setup des homes geres utilise `glm-5-2` fourni nativement par Vibe.
  L'ancien preset gere
  `zai-glm-5-2` est retire lors de la migration pour eviter un doublon dans
  `configOptions`.
- Un home explicite isole sous `agents/vibe/homes/test-explicit/.vibe-home`
  valide aussi le handshake ACP.
- `agent_events` retourne les evenements initiaux du process Vibe ACP.
- `agent_vibe_close` ferme le process.
- `agent_sweep_expired` supprime les handles abandonnes.

## Panel interactions: agent questions and held permissions

A panel that shows them says so when it starts a Vibe process: `agent_vibe_start` with
`panelInteractions=questions,permissions` (either word alone works). Without it the Bridge keeps the former behaviour:
agent questions are cancelled and permission requests answered by the Bridge.

- **Questions.** With `questions`, the Bridge declares `elicitation.form` in the ACP `initialize`, so Vibe enables its
  `ask_user_question` tool. Its `elicitation/create` request is held and pushed as
  `question/request {requestId, sessionId, toolCallId, message, schema, expiresInMs}`. `schema` is the ACP
  `requestedSchema`: one property per question (`q0`, `q1`...), `type: "string"` with `oneOf: [{const, title}]` for a
  single choice, `type: "array"` with `items.anyOf` for several. The answer may also be a free text.
- **Permissions.** With `permissions` and `agent_vibe_prompt` `permissionMode=ask` (that turn only; `auto` by default),
  a `session/request_permission` is held and pushed as
  `permission/request {requestId, sessionId, title, toolCall, options: [{optionId, name, kind}], expiresInMs}`.
  The No Code tool policy still refuses its tools first, and No Code processes always answer at once.
- **Answer.** `agent_interaction_answer` with `handle` and `requestId`, then:
  - for a question, `action` (`accept`, `decline` or `cancel`) and, for `accept`, `content`: a JSON object keyed like
    the schema's properties;
  - for a permission, `optionId`, one of the options offered.

  The Bridge answers the agent and pushes `question/resolved {requestId, action, content}` or
  `permission/selected {requestId, optionId, byUser: true}`. The call answers `{ok, status: "answered"}`, or
  `not_pending` when the request was already answered, expired or cancelled.
- **Timeouts and stops.**
  - A question left unanswered for 10 minutes is cancelled and pushed as `question/expired`.
  - A permission left 5 minutes gets its `reject_once` option and is pushed as `permission/expired`.
  - `agent_interrupt` cancels what waits: `question/resolved` with action `cancel`, `permission/cancelled`.

### Claude edits and writes

`tool/update` of an Edit, MultiEdit or Write carries `diffs: [{path, oldText, newText, startLine?, truncated?}]`, 8,000
characters in all, each side cut at 4,000. They come from Claude's structured patch when the result has one, so each
hunk carries its start line; otherwise from the call's whole input.
