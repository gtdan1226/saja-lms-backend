const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function checkHealth(databaseStatus, expectedStatus) {
  const database = http.createServer((req, res) => {
    res.writeHead(databaseStatus, { 'content-type': 'application/json' });
    res.end(JSON.stringify(databaseStatus === 200 ? [{ id: 'main' }] : { message: 'database unavailable' }));
  });
  const databasePort = await listen(database);
  const reservation = http.createServer();
  const appPort = await listen(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const app = spawn(process.execPath, ['server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, PORT: String(appPort), SUPABASE_URL: `http://127.0.0.1:${databasePort}`, SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_health_test' },
    stdio: 'ignore',
  });
  try {
    let response;
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        response = await fetch(`http://127.0.0.1:${appPort}/api/health`, { signal: AbortSignal.timeout(8000) });
        break;
      } catch {
        if (app.exitCode !== null) throw new Error('LMS server exited before becoming ready');
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    assert.ok(response, 'LMS starts');
    assert.equal(response.status, expectedStatus);
    const body = await response.json();
    assert.equal(body.supabaseConfigured, true);
    assert.equal(body.supabaseConnected, databaseStatus === 200);
    assert.equal(body.ok, databaseStatus === 200);
  } finally {
    const exited = new Promise(resolve => app.once('exit', resolve));
    app.kill();
    await exited;
    await new Promise(resolve => database.close(resolve));
  }
}

test('health reports ready when the database query succeeds', () => checkHealth(200, 200));
test('configured credentials do not mask a database outage', () => checkHealth(503, 503));
