const { createServer } = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline');
const assert = require('node:assert/strict');

async function rejectedRefresh(binary, home) {
  await fs.mkdir(home, { recursive: true, mode: 0o700 });
  const jwt = claims => [Buffer.from('{"alg":"none"}').toString('base64url'), Buffer.from(JSON.stringify(claims)).toString('base64url'), 'test'].join('.');
  const past = Math.floor(Date.now() / 1000) - 3600;
  await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: {
      id_token: jwt({ email: 'fixture@example.invalid', 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture' } }),
      access_token: jwt({ exp: past }), refresh_token: 'synthetic-refresh-only', account_id: 'fixture'
    },
    last_refresh: new Date(past * 1000).toISOString()
  }), { mode: 0o600 });
  const calls = [];
  const server = createServer((req, res) => {
    calls.push([req.method, req.url]);
    req.resume();
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: {
      code: req.url === '/oauth/token' ? 'refresh_token_expired' : 'token_expired',
      message: 'Provided authentication token is expired'
    } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const local = `http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(home, 'config.toml'), `chatgpt_base_url = "${local}/backend-api"\ncheck_for_update_on_startup = false\ncli_auth_credentials_store = "file"\n`);
  const blocked = 'http://127.0.0.1:1';
  const env = {
    PATH: '/usr/bin:/bin', HOME: home, CODEX_HOME: home,
    CODEX_REFRESH_TOKEN_URL_OVERRIDE: local + '/oauth/token', CODEX_APP_SERVER_CHATGPT_BASE_URL: local + '/backend-api',
    HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: '127.0.0.1',
    http_proxy: blocked, https_proxy: blocked, all_proxy: blocked, no_proxy: '127.0.0.1'
  };
  const cli = spawn(binary, ['app-server', '--listen', 'stdio://'], { cwd: home, env, stdio: ['pipe', 'pipe', 'pipe'] });
  // The CLI transcript may contain diagnostic details. Keep stdout only for the JSON-RPC reply.
  cli.stderr.resume();
  const stdout = readline.createInterface({ input: cli.stdout });
  const response = new Promise((resolve, reject) => {
    cli.once('error', reject);
    cli.once('exit', code => reject(new Error(`Fixture app-server ended before replying (${code})`)));
    stdout.on('line', line => {
      const message = JSON.parse(line);
      if (message.id === 1 && message.error) reject(new Error('Fixture initialize failed'));
      if (message.id === 1 && !message.error) {
        cli.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
        cli.stdin.write(JSON.stringify({ id: 2, method: 'account/rateLimits/read' }) + '\n');
      }
      if (message.id === 2) resolve(message);
    });
  });
  const timer = setTimeout(() => cli.kill('SIGKILL'), 12000);
  try {
    cli.stdin.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'fixture', version: '1' } } }) + '\n');
    const reply = await response;
    assert.ok(reply.error);
    assert.ok(calls.some(([method, pathname]) => method === 'POST' && pathname === '/oauth/token'),
      'Codex sent a real refresh request to the loopback fixture');
    return reply.error.message;
  } finally {
    clearTimeout(timer);
    cli.kill('SIGKILL');
    stdout.close();
    server.close();
  }
}
module.exports = { rejectedRefresh };
