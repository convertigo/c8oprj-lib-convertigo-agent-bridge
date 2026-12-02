// Called after Bridge authentication, with credential exchanges kept quiet.
try {
  var tigoLogSymbol = Packages.com.twinsoft.convertigo.engine.Engine.theApp.databaseObjectsManager
    .symbolsGetValue("agentbridge.mcp.nolog");
  if (/^(false|0|off|no)$/i.test(String(tigoLogSymbol).trim())) {
    Packages.org.apache.log4j.MDC.remove("nolog");
  }
} catch (_ignoreTigoLogSymbol) {}
