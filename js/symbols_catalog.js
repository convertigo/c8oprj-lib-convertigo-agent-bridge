if (typeof C8O === "undefined") {
  var C8O = {};
}

// The part of this project in the catalog of the "Server symbols" page of C8Oforms (Administration): the global symbols
// under agentbridge. that a server administrator may set for the agents of Tigo. The Private sequence SymbolsCatalog
// answers it, called by C8Oforms on the server only when this project is loaded; C8Oforms merges it with its own catalog
// without knowing Tigo. Entries follow C8Oforms' js/symbols_catalog.js (function s):
//   name         under agentbridge. only (C8Oforms refuses any other name from this library)
//   topic        "tigo"
//   type         text, boolean, enum, url or secret (a name ending in .secret is always secret: never shown)
//   def          the default written in the code, or null when there is none (tests/symbols_catalog.test.js checks it)
//   values       the choices of an enum
//   level        "app": a C8Oforms administrator may change it; "server": a server administrator only (secrets, addresses
//                that receive a secret, anything touching the server's limits, costs, processes or logs)
//   effect       "now" (read at each use), "start", "login" or "run" (the agents started next)
//   readers      the projects that read it
//   advanced     shown with the advanced symbols only
//   label, description   { en, fr, es, it, "zh-CN" }
// Never a value: the page reads the values itself. The symbols under assistant. that this project reads
// (assistant.agents.directory, assistant.nocode.contract_preload) are described by lib_ConvertigoAssistant, whose
// prefix they carry. The levels are proposals for the product owner (a security choice).
C8O.agentBridgeSymbolsCatalog = (function () {
  var LIBRARY = "lib_ConvertigoAgentBridge";
  var PREFIX = "agentbridge.";
  var TOPIC = "tigo";
  var LANGUAGES = ["en", "fr", "es", "it", "zh-CN"];
  var BRIDGE = ["lib_ConvertigoAgentBridge"];
  var TIGO = ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant", "lib_ConvertigoMCP"];

  var list = [];

  function texts(en, fr, es, it, zh) {
    return { en: en, fr: fr, es: es, it: it, "zh-CN": zh };
  }

  // s(name, type, def, options, label, description): def is the default written in the code, null when there is none.
  function s(name, type, def, options, label, description) {
    var entry = { name: name, topic: TOPIC, type: type, def: def, level: "server", effect: "now", readers: BRIDGE };
    for (var key in options) {
      if (Object.prototype.hasOwnProperty.call(options, key)) {
        entry[key] = options[key];
      }
    }
    if (/\.secret$/.test(name)) {
      entry.type = "secret";
    }
    entry.label = label;
    entry.description = description;
    list.push(entry);
  }

  // ---- LLM gateway of the Convertigo agent (js/agent_bridge_common.js) ---------------------------------------------------
  // server: the address receives the gateway key (the server's, or each user's where the server gives one).
  s("agentbridge.gateway.url", "url", "https://llm.convertigo.com/v1", { effect: "run" },
    texts("LLM gateway address", "Adresse de la passerelle LLM", "Dirección de la pasarela LLM", "Indirizzo del gateway LLM", "LLM 网关地址"),
    texts(
      "Address of the LLM gateway the Convertigo agent calls, sending it its gateway key. https only (http on this machine only); any other value is ignored. Applies to the agents started next.",
      "Adresse de la passerelle LLM qu'appelle l'agent Convertigo, en lui envoyant sa clé de passerelle. https uniquement (http seulement sur cette machine) ; toute autre valeur est ignorée. S'applique aux agents démarrés ensuite.",
      "Dirección de la pasarela LLM a la que llama el agente Convertigo, enviándole su clave de pasarela. Solo https (http solo en esta máquina); cualquier otro valor se ignora. Se aplica a los agentes iniciados después.",
      "Indirizzo del gateway LLM chiamato dall'agente Convertigo, a cui invia la sua chiave del gateway. Solo https (http solo su questa macchina); qualsiasi altro valore viene ignorato. Si applica agli agenti avviati in seguito.",
      "Convertigo 代理调用的 LLM 网关地址，代理会向其发送网关密钥。仅限 https（http 仅限本机）；其他值将被忽略。对之后启动的代理生效。"));
  // server: the model sets the price of each request.
  s("agentbridge.gateway.default_model", "text", "mistral-large-4", {},
    texts("Default model of the gateway", "Modèle par défaut de la passerelle", "Modelo predeterminado de la pasarela", "Modello predefinito del gateway", "网关默认模型"),
    texts(
      "The model a conversation of the Convertigo agent starts on when nobody chose one: a model name or alias the gateway lists. When the gateway does not list it: mistral-large-4 if listed, else the first model listed. The model sets the price of each request.",
      "Le modèle sur lequel démarre une conversation de l'agent Convertigo quand personne n'en a choisi : un nom ou un alias de modèle listé par la passerelle. S'il n'est pas listé : mistral-large-4 s'il l'est, sinon le premier modèle listé. Le modèle fixe le prix de chaque requête.",
      "El modelo con el que empieza una conversación del agente Convertigo cuando nadie ha elegido uno: un nombre o alias de modelo que lista la pasarela. Si no lo lista: mistral-large-4 si está listado; si no, el primer modelo listado. El modelo fija el precio de cada solicitud.",
      "Il modello con cui inizia una conversazione dell'agente Convertigo quando nessuno ne ha scelto uno: un nome o alias di modello elencato dal gateway. Se non è elencato: mistral-large-4 se elencato, altrimenti il primo modello elencato. Il modello determina il prezzo di ogni richiesta.",
      "在无人选择模型时，Convertigo 代理对话使用的模型：网关列出的模型名称或别名。若网关未列出该模型，则使用 mistral-large-4（如已列出），否则使用列出的第一个模型。模型决定每次请求的价格。"));
  // server: a secret.
  s("agentbridge.gateway.apikey.secret", "secret", null, { readers: TIGO },
    texts("Gateway key of the server", "Clé de passerelle du serveur", "Clave de pasarela del servidor", "Chiave del gateway del server", "服务器网关密钥"),
    texts(
      "The key of the LLM gateway for the agents of this server. Set, it wins over the key file agents/convertigo/llm-api-key and running agents restart with it at their next message; a value that cannot be a key leaves them without a key. When the server gives each user a key, the agents use that one. Never shown.",
      "La clé de la passerelle LLM des agents de ce serveur. Définie, elle l'emporte sur le fichier agents/convertigo/llm-api-key et les agents en cours redémarrent avec elle à leur prochain message ; une valeur qui ne peut pas être une clé les laisse sans clé. Quand le serveur donne une clé à chaque utilisateur, les agents utilisent celle-ci. Jamais affichée.",
      "La clave de la pasarela LLM de los agentes de este servidor. Definida, prevalece sobre el archivo agents/convertigo/llm-api-key y los agentes en curso se reinician con ella en su próximo mensaje; un valor que no puede ser una clave los deja sin clave. Cuando el servidor da una clave a cada usuario, los agentes usan esa. Nunca se muestra.",
      "La chiave del gateway LLM per gli agenti di questo server. Se definita, prevale sul file agents/convertigo/llm-api-key e gli agenti in esecuzione ripartono con essa al loro prossimo messaggio; un valore che non può essere una chiave li lascia senza chiave. Quando il server assegna una chiave a ogni utente, gli agenti usano quella. Mai mostrata.",
      "本服务器代理使用的 LLM 网关密钥。设置后，它优先于密钥文件 agents/convertigo/llm-api-key，正在运行的代理会在下一条消息时使用它重新启动；无法作为密钥的值会使代理没有密钥。当服务器为每个用户分配密钥时，代理使用用户自己的密钥。从不显示。"));
  // server: the settings of the models of another gateway (a customer's own endpoint); they set the context sent to it
  // and the costs shown.
  s("agentbridge.gateway.models", "text", null, { effect: "run", readers: TIGO, advanced: true },
    texts("Settings of the gateway models", "Réglages des modèles de la passerelle", "Ajustes de los modelos de la pasarela", "Impostazioni dei modelli del gateway", "网关模型设置"),
    texts(
      "For a gateway whose models Tigo does not know (your own OpenAI-compatible endpoint): a JSON object, model id as the gateway lists it -> its settings, each optional: contextWindow (tokens), compactAt (tokens; without it, 85% of the window, and maxOutputTokens + 8192 below it), maxOutputTokens, images (true or false), reasoning (false: no reasoning effort sent), inputPrice, cachedInputPrice and outputPrice (US dollars per million tokens). Example: {\"my-model\": {\"contextWindow\": 131072, \"images\": false}}. Wins over the built-in values. An invalid value is ignored, with a line in the engine log. Applies to the agents started next.",
      "Pour une passerelle dont Tigo ne connaît pas les modèles (votre propre point d'accès compatible OpenAI) : un objet JSON, identifiant du modèle tel que la passerelle le liste -> ses réglages, chacun facultatif : contextWindow (tokens), compactAt (tokens ; sans lui, 85 % de la fenêtre, et maxOutputTokens + 8192 en dessous), maxOutputTokens, images (true ou false), reasoning (false : aucun effort de raisonnement envoyé), inputPrice, cachedInputPrice et outputPrice (dollars US par million de tokens). Exemple : {\"mon-modele\": {\"contextWindow\": 131072, \"images\": false}}. L'emporte sur les valeurs intégrées. Une valeur invalide est ignorée, avec une ligne dans le journal du moteur. S'applique aux agents démarrés ensuite.",
      "Para una pasarela cuyos modelos Tigo no conoce (su propio punto de acceso compatible con OpenAI): un objeto JSON, identificador del modelo tal como lo lista la pasarela -> sus ajustes, todos opcionales: contextWindow (tokens), compactAt (tokens; sin él, el 85 % de la ventana, y maxOutputTokens + 8192 por debajo), maxOutputTokens, images (true o false), reasoning (false: no se envía ningún esfuerzo de razonamiento), inputPrice, cachedInputPrice y outputPrice (dólares estadounidenses por millón de tokens). Ejemplo: {\"mi-modelo\": {\"contextWindow\": 131072, \"images\": false}}. Prevalece sobre los valores integrados. Un valor no válido se ignora, con una línea en el registro del motor. Se aplica a los agentes iniciados después.",
      "Per un gateway di cui Tigo non conosce i modelli (il vostro endpoint compatibile OpenAI): un oggetto JSON, identificativo del modello come lo elenca il gateway -> le sue impostazioni, tutte facoltative: contextWindow (token), compactAt (token; senza, l'85% della finestra, e maxOutputTokens + 8192 al di sotto), maxOutputTokens, images (true o false), reasoning (false: nessuno sforzo di ragionamento inviato), inputPrice, cachedInputPrice e outputPrice (dollari USA per milione di token). Esempio: {\"mio-modello\": {\"contextWindow\": 131072, \"images\": false}}. Prevale sui valori integrati. Un valore non valido viene ignorato, con una riga nel log del motore. Si applica agli agenti avviati in seguito.",
      "适用于 Tigo 不认识其模型的网关（您自己的 OpenAI 兼容端点）：一个 JSON 对象，键为网关列出的模型 ID，值为其设置，均为可选：contextWindow（token）、compactAt（token；未设置时为窗口的 85%，且至少比窗口低 maxOutputTokens + 8192）、maxOutputTokens、images（true 或 false）、reasoning（false：不发送推理强度）、inputPrice、cachedInputPrice 和 outputPrice（每百万 token 的美元价格）。示例：{\"my-model\": {\"contextWindow\": 131072, \"images\": false}}。优先于内置值。无效值将被忽略，并在引擎日志中记录一行。对之后启动的代理生效。"));
  // server: which model the side functions call, and so what they cost.
  s("agentbridge.gateway.flash_model", "text", null, { readers: TIGO, advanced: true },
    texts("Model of Flash", "Modèle de Flash", "Modelo de Flash", "Modello di Flash", "Flash 使用的模型"),
    texts(
      "The model the quick creation of No Code (Flash) writes with: a model the gateway lists, or off to turn Flash off. Empty: the built-in choice when the gateway lists it, else the default model of the gateway; when none is listed, Flash answers that it is off.",
      "Le modèle avec lequel écrit la création rapide de No Code (Flash) : un modèle listé par la passerelle, ou off pour désactiver Flash. Vide : le choix intégré si la passerelle le liste, sinon le modèle par défaut de la passerelle ; si aucun n'est listé, Flash répond qu'il est désactivé.",
      "El modelo con el que escribe la creación rápida de No Code (Flash): un modelo que lista la pasarela, u off para desactivar Flash. Vacío: la elección integrada si la pasarela la lista; si no, el modelo predeterminado de la pasarela; si ninguno está listado, Flash responde que está desactivado.",
      "Il modello con cui scrive la creazione rapida di No Code (Flash): un modello elencato dal gateway, oppure off per disattivare Flash. Vuoto: la scelta integrata se il gateway la elenca, altrimenti il modello predefinito del gateway; se nessuno è elencato, Flash risponde che è disattivato.",
      "No Code 快速创建（Flash）所用的模型：网关列出的模型，或 off 以关闭 Flash。留空：若网关列出内置选择则使用它，否则使用网关的默认模型；若都未列出，Flash 会回答它已关闭。"));
  s("agentbridge.gateway.verifier_model", "text", null, { readers: TIGO, advanced: true },
    texts("Model of the verifier", "Modèle du vérificateur", "Modelo del verificador", "Modello del verificatore", "验证器使用的模型"),
    texts(
      "The model of the verifier sub-agent, which checks an application in a browser from screenshots: a model the gateway lists that reads images, or off to turn the verifier off. Empty: the built-in choice when the gateway lists it, else the default model of the gateway when it reads images; otherwise the verifier answers that it is off.",
      "Le modèle du sous-agent vérificateur, qui contrôle une application dans un navigateur à partir de captures d'écran : un modèle listé par la passerelle qui lit les images, ou off pour désactiver le vérificateur. Vide : le choix intégré si la passerelle le liste, sinon le modèle par défaut de la passerelle s'il lit les images ; à défaut, le vérificateur répond qu'il est désactivé.",
      "El modelo del subagente verificador, que comprueba una aplicación en un navegador a partir de capturas de pantalla: un modelo que lista la pasarela y que lee imágenes, u off para desactivar el verificador. Vacío: la elección integrada si la pasarela la lista; si no, el modelo predeterminado de la pasarela si lee imágenes; en otro caso, el verificador responde que está desactivado.",
      "Il modello del sotto-agente verificatore, che controlla un'applicazione in un browser a partire da schermate: un modello elencato dal gateway che legge le immagini, oppure off per disattivare il verificatore. Vuoto: la scelta integrata se il gateway la elenca, altrimenti il modello predefinito del gateway se legge le immagini; in caso contrario il verificatore risponde che è disattivato.",
      "验证器子代理（通过截图在浏览器中检查应用）所用的模型：网关列出的、能读取图像的模型，或 off 以关闭验证器。留空：若网关列出内置选择则使用它，否则在网关默认模型能读取图像时使用默认模型；否则验证器会回答它已关闭。"));
  s("agentbridge.gateway.vision_model", "text", null, { readers: TIGO, advanced: true },
    texts("Model of image descriptions", "Modèle de description d'images", "Modelo de descripción de imágenes", "Modello di descrizione delle immagini", "图像描述使用的模型"),
    texts(
      "The model that describes images for an agent whose model cannot see them (attached images, captures of the No Code preview): a model the gateway lists that reads images, or off to turn the descriptions off. Empty: the conversation's model when it reads images, else the built-in choice when the gateway lists it, else the default model of the gateway when it reads images; otherwise the images are not described and the agent says so.",
      "Le modèle qui décrit les images pour un agent dont le modèle ne les voit pas (images jointes, captures de l'aperçu No Code) : un modèle listé par la passerelle qui lit les images, ou off pour désactiver les descriptions. Vide : le modèle de la conversation s'il lit les images, sinon le choix intégré si la passerelle le liste, sinon le modèle par défaut de la passerelle s'il lit les images ; à défaut, les images ne sont pas décrites et l'agent le dit.",
      "El modelo que describe las imágenes para un agente cuyo modelo no las ve (imágenes adjuntas, capturas de la vista previa de No Code): un modelo que lista la pasarela y que lee imágenes, u off para desactivar las descripciones. Vacío: el modelo de la conversación si lee imágenes; si no, la elección integrada si la pasarela la lista; si no, el modelo predeterminado de la pasarela si lee imágenes; en otro caso, las imágenes no se describen y el agente lo dice.",
      "Il modello che descrive le immagini per un agente il cui modello non le vede (immagini allegate, catture dell'anteprima No Code): un modello elencato dal gateway che legge le immagini, oppure off per disattivare le descrizioni. Vuoto: il modello della conversazione se legge le immagini, altrimenti la scelta integrata se il gateway la elenca, altrimenti il modello predefinito del gateway se legge le immagini; in caso contrario le immagini non vengono descritte e l'agente lo dice.",
      "为无法查看图像的代理描述图像（附加的图像、No Code 预览截图）所用的模型：网关列出的、能读取图像的模型，或 off 以关闭描述。留空：若对话模型能读取图像则使用它，否则若网关列出内置选择则使用它，否则在网关默认模型能读取图像时使用默认模型；否则不描述图像，代理会说明这一点。"));

  // ---- Logs and processes of the agents --------------------------------------------------------------------------------
  // server: off, the engine log holds the users' messages and what the agents read and write (forms, data).
  s("agentbridge.mcp.nolog", "boolean", "true", { readers: TIGO },
    texts("Tigo requests kept out of the logs", "Requêtes de Tigo hors des journaux", "Solicitudes de Tigo fuera de los registros", "Richieste di Tigo escluse dai log", "Tigo 请求不写入日志"),
    texts(
      "true: the engine writes no log of the requests of Tigo (its panel, the agent bridge and the Convertigo MCP calls of the agents). false: it logs them from the next request, key exchanges excepted; the logs then hold the users' messages and what the agents read and write.",
      "true : le moteur n'écrit aucun journal des requêtes de Tigo (son panneau, le pont des agents et les appels Convertigo MCP des agents). false : il les journalise dès la requête suivante, sauf les échanges de clés ; les journaux contiennent alors les messages des utilisateurs et ce que les agents lisent et écrivent.",
      "true: el motor no escribe ningún registro de las solicitudes de Tigo (su panel, el puente de los agentes y las llamadas Convertigo MCP de los agentes). false: las registra desde la siguiente solicitud, salvo los intercambios de claves; los registros contienen entonces los mensajes de los usuarios y lo que los agentes leen y escriben.",
      "true: il motore non scrive alcun log delle richieste di Tigo (il suo pannello, il bridge degli agenti e le chiamate Convertigo MCP degli agenti). false: le registra dalla richiesta successiva, tranne gli scambi di chiavi; i log contengono allora i messaggi degli utenti e ciò che gli agenti leggono e scrivono.",
      "true：引擎不记录 Tigo 的请求（其面板、代理桥以及代理的 Convertigo MCP 调用）。false：从下一次请求开始记录（密钥交换除外）；日志中将包含用户的消息以及代理读取和写入的内容。"));
  // server: off, a killed engine can leave agent processes running on the server.
  s("agentbridge.process.guard", "boolean", "true", { effect: "run", advanced: true },
    texts("Guard of the agent processes", "Garde des processus des agents", "Protección de los procesos de los agentes", "Protezione dei processi degli agenti", "代理进程守护"),
    texts(
      "true: the agent processes run under a guard that stops them with the engine, even when the engine is killed (it needs a Node runtime; a .cmd or .bat command on Windows has none). false: without the guard, a killed engine can leave agents running. Applies to the agents started next.",
      "true : les processus des agents tournent sous une garde qui les arrête avec le moteur, même quand le moteur est tué (il faut un runtime Node ; une commande .cmd ou .bat sous Windows n'en a pas). false : sans cette garde, un moteur tué peut laisser des agents tourner. S'applique aux agents démarrés ensuite.",
      "true: los procesos de los agentes se ejecutan bajo una protección que los detiene con el motor, incluso cuando el motor se termina a la fuerza (requiere un runtime de Node; un comando .cmd o .bat en Windows no la tiene). false: sin ella, un motor terminado a la fuerza puede dejar agentes en ejecución. Se aplica a los agentes iniciados después.",
      "true: i processi degli agenti girano sotto una protezione che li ferma insieme al motore, anche quando il motore viene terminato forzatamente (serve un runtime Node; un comando .cmd o .bat su Windows non ne ha). false: senza di essa, un motore terminato può lasciare agenti in esecuzione. Si applica agli agenti avviati in seguito.",
      "true：代理进程在守护下运行，引擎停止时（即使被强制终止）会一并停止（需要 Node 运行时；Windows 上的 .cmd 或 .bat 命令不受守护）。false：没有守护时，被强制终止的引擎可能留下仍在运行的代理。对之后启动的代理生效。"));
  // server: off, an agent that passes milliseconds waits the 30 s maximum at each browser wait, which costs time and requests.
  s("agentbridge.playwright.guard", "boolean", "true", { effect: "run", advanced: true },
    texts("Guard of the browser tool", "Garde de l'outil navigateur", "Protección de la herramienta de navegador", "Protezione dello strumento browser", "浏览器工具守护"),
    texts(
      "true: the browser tool of the agents (Playwright MCP) runs behind a guard that reads a wait of 100 or more as milliseconds, so that a model meaning 2500 ms does not wait the 30-second maximum, and explains the error of a page the viewer does not show. false starts it without the guard. Applies to the agents started next.",
      "true : l'outil navigateur des agents (Playwright MCP) passe par une garde qui lit une attente de 100 ou plus en millisecondes, pour qu'un modèle qui veut dire 2500 ms n'attende pas les 30 secondes maximales, et qui explique l'erreur d'une page que le visualiseur n'affiche pas. false le démarre sans cette garde. S'applique aux agents démarrés ensuite.",
      "true: la herramienta de navegador de los agentes (Playwright MCP) pasa por una protección que lee una espera de 100 o más como milisegundos, para que un modelo que quiere decir 2500 ms no espere los 30 segundos máximos, y que explica el error de una página que el visor no muestra. false la inicia sin ella. Se aplica a los agentes iniciados después.",
      "true: lo strumento browser degli agenti (Playwright MCP) passa da una protezione che legge un'attesa di 100 o più come millisecondi, così un modello che intende 2500 ms non aspetta i 30 secondi massimi, e che spiega l'errore di una pagina che il visualizzatore non mostra. false lo avvia senza di essa. Si applica agli agenti avviati in seguito.",
      "true：代理的浏览器工具（Playwright MCP）通过守护运行：守护会将 100 及以上的等待值视为毫秒，避免模型本想等待 2500 毫秒却等满 30 秒上限，并解释查看器未显示页面时的错误。false 则不经守护直接启动。对之后启动的代理生效。"));
  // server: each retry is one more paid request.
  s("agentbridge.vibe.printed_call_retries", "enum", "1", { values: ["0", "1"], advanced: true },
    texts("Retry of a call written as text", "Relance d'un appel écrit en texte", "Reintento de una llamada escrita como texto", "Nuovo tentativo di una chiamata scritta come testo", "以文本形式写出的调用的重试"),
    texts(
      "When a Vibe model writes a tool call and its arguments as text instead of making it, Tigo asks it once more to make the call (1) or lets the turn end (0). Each retry is one more paid request.",
      "Quand un modèle Vibe écrit un appel d'outil et ses arguments en texte au lieu de le faire, Tigo lui demande une fois de plus de le faire (1) ou laisse le tour se terminer (0). Chaque relance est une requête payante de plus.",
      "Cuando un modelo Vibe escribe una llamada a una herramienta y sus argumentos como texto en lugar de hacerla, Tigo le pide una vez más que la haga (1) o deja que el turno termine (0). Cada reintento es una solicitud de pago más.",
      "Quando un modello Vibe scrive una chiamata a uno strumento e i suoi argomenti come testo invece di farla, Tigo gli chiede ancora una volta di farla (1) o lascia terminare il turno (0). Ogni nuovo tentativo è una richiesta a pagamento in più.",
      "当 Vibe 模型以文本形式写出工具调用及其参数而没有实际调用时，Tigo 会再要求它调用一次（1），或让本轮结束（0）。每次重试都会多一次付费请求。"));

  // ---- Lifetimes of the Vibe processes (js/agent_bridge_common.js, processLimits) -----------------------------------------
  // server: each kept process holds memory on the server; each stopped one costs the next user a 15-20 s start.
  s("agentbridge.nocode.idle_ttl_seconds", "number", "3600", { advanced: true },
    texts("Idle time of a No Code agent", "Inactivité d'un agent No Code", "Inactividad de un agente No Code", "Inattività di un agente No Code", "No Code 代理的空闲时间"),
    texts(
      "Seconds a No Code conversation's agent process stays alive without activity, 60 to 86400. A conversation reopened within this time answers at once; after it, its agent starts again (15-20 s on a loaded server). Read at each check of the processes, every minute.",
      "Secondes pendant lesquelles le processus de l'agent d'une conversation No Code reste en vie sans activité, de 60 à 86400. Une conversation rouverte dans ce délai répond tout de suite ; au-delà, son agent redémarre (15 à 20 s sur un serveur chargé). Lu à chaque contrôle des processus, toutes les minutes.",
      "Segundos que el proceso del agente de una conversación No Code sigue vivo sin actividad, de 60 a 86400. Una conversación reabierta dentro de este plazo responde enseguida; después, su agente vuelve a arrancar (15-20 s en un servidor cargado). Se lee en cada control de los procesos, cada minuto.",
      "Secondi durante i quali il processo dell'agente di una conversazione No Code resta attivo senza attività, da 60 a 86400. Una conversazione riaperta entro questo tempo risponde subito; dopo, il suo agente riparte (15-20 s su un server carico). Letto a ogni controllo dei processi, ogni minuto.",
      "No Code 会话的代理进程在无活动时保持运行的秒数，60 到 86400。在此时间内重新打开的会话会立即响应；超过后，其代理需重新启动（在负载较高的服务器上需 15-20 秒）。每分钟检查进程时读取。"));
  s("agentbridge.vibe.prewarm_ttl_seconds", "number", "1800", { advanced: true, readers: ["lib_ConvertigoAgentBridge", "lib_ConvertigoAssistant"] },
    texts("Life of the prepared agent", "Durée de l'agent préparé", "Duración del agente preparado", "Durata dell'agente preparato", "预备代理的存活时间"),
    texts(
      "Seconds the agent prepared for a user's next No Code conversation (started when the Tigo panel opens) waits for its first message, 60 to 86400. A new conversation within this time answers at once, without the 15-20 s start of an agent.",
      "Secondes pendant lesquelles l'agent préparé pour la prochaine conversation No Code d'un utilisateur (démarré à l'ouverture du panneau Tigo) attend son premier message, de 60 à 86400. Une nouvelle conversation dans ce délai répond tout de suite, sans les 15 à 20 s de démarrage d'un agent.",
      "Segundos que el agente preparado para la próxima conversación No Code de un usuario (iniciado al abrir el panel de Tigo) espera su primer mensaje, de 60 a 86400. Una nueva conversación dentro de este plazo responde enseguida, sin los 15-20 s de arranque de un agente.",
      "Secondi durante i quali l'agente preparato per la prossima conversazione No Code di un utente (avviato all'apertura del pannello Tigo) attende il primo messaggio, da 60 a 86400. Una nuova conversazione entro questo tempo risponde subito, senza i 15-20 s di avvio di un agente.",
      "为用户下一次 No Code 会话预备的代理（打开 Tigo 面板时启动）等待第一条消息的秒数，60 到 86400。在此时间内开始的新会话会立即响应，无需代理 15-20 秒的启动时间。"));
  s("agentbridge.nocode.max_vibe_per_user", "number", "3", { advanced: true },
    texts("Agents kept per No Code user", "Agents gardés par utilisateur No Code", "Agentes mantenidos por usuario No Code", "Agenti mantenuti per utente No Code", "每个 No Code 用户保留的代理数"),
    texts(
      "Agent processes one No Code user keeps alive, 1 to 50: by default two conversations and the agent prepared for the next one. Above it, the least recently used idle one stops; never one that is working.",
      "Processus d'agent qu'un utilisateur No Code garde en vie, de 1 à 50 : par défaut deux conversations et l'agent préparé pour la suivante. Au-delà, le moins récemment utilisé parmi les inactifs s'arrête ; jamais un agent au travail.",
      "Procesos de agente que un usuario No Code mantiene vivos, de 1 a 50: por defecto dos conversaciones y el agente preparado para la siguiente. Por encima, se detiene el inactivo usado hace más tiempo; nunca uno que está trabajando.",
      "Processi di agente che un utente No Code mantiene attivi, da 1 a 50: per impostazione predefinita due conversazioni e l'agente preparato per la successiva. Oltre, si ferma quello inattivo usato meno di recente; mai uno al lavoro.",
      "单个 No Code 用户保持运行的代理进程数，1 到 50：默认为两个会话加上为下一个会话预备的代理。超过时，停止最久未使用的空闲进程；正在工作的进程绝不会被停止。"));
  s("agentbridge.vibe.max_processes", "number", "16", { advanced: true },
    texts("Agents kept on the server", "Agents gardés sur le serveur", "Agentes mantenidos en el servidor", "Agenti mantenuti sul server", "服务器上保留的代理数"),
    texts(
      "Vibe agent processes the server keeps alive for all its users, 0 for no limit, at most 1000. Above it, the least recently used idle one stops, whoever its user; never one that is working or starting. Each process holds about 0.2 GB of memory.",
      "Processus d'agent Vibe que le serveur garde en vie pour tous ses utilisateurs, 0 pour aucune limite, 1000 au plus. Au-delà, le moins récemment utilisé parmi les inactifs s'arrête, quel que soit son utilisateur ; jamais un agent au travail ou en démarrage. Chaque processus occupe environ 0,2 Go de mémoire.",
      "Procesos de agente Vibe que el servidor mantiene vivos para todos sus usuarios, 0 para ningún límite, 1000 como máximo. Por encima, se detiene el inactivo usado hace más tiempo, sea cual sea su usuario; nunca uno que trabaja o arranca. Cada proceso ocupa unos 0,2 GB de memoria.",
      "Processi di agente Vibe che il server mantiene attivi per tutti i suoi utenti, 0 per nessun limite, al massimo 1000. Oltre, si ferma quello inattivo usato meno di recente, qualunque sia il suo utente; mai uno al lavoro o in avvio. Ogni processo occupa circa 0,2 GB di memoria.",
      "服务器为所有用户保持运行的 Vibe 代理进程数，0 表示不限制，最多 1000。超过时，停止最久未使用的空闲进程，无论属于哪个用户；正在工作或启动中的进程绝不会被停止。每个进程约占 0.2 GB 内存。"));

  function copy(value) {
    return JSON.parse(JSON.stringify(value));
  }

  return {
    library: LIBRARY,
    prefix: PREFIX,
    topic: TOPIC,
    languages: LANGUAGES.slice(),
    // the entries, a copy for each caller
    symbols: function () {
      return copy(list);
    },
    // the answer of the sequence SymbolsCatalog
    build: function (version) {
      return { library: LIBRARY, version: String(version == null ? "" : version), symbols: copy(list) };
    }
  };
})();
