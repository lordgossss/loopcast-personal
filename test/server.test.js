'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const port = 3100 + Math.floor(Math.random() * 1000);
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loopcast-test-'));
const binDirectory = path.join(directory, 'bin');
const ffmpegCountPath = path.join(directory, 'ffmpeg-count');
const password = 'LoopCast-test-password-123';
const streamKey = 'test-secret-stream-key';
let server;
let serverOutput = '';

fs.mkdirSync(binDirectory);
fs.writeFileSync(path.join(binDirectory, 'ffprobe'), `#!${process.execPath}\nconsole.log(JSON.stringify({format:{duration:"12.5"},streams:[{codec_type:"video"}]}));\n`, { mode: 0o755 });
fs.writeFileSync(path.join(binDirectory, 'ffmpeg'), `#!${process.execPath}\nconst fs=require('node:fs');\nfs.appendFileSync(process.env.LOOPCAST_TEST_FFMPEG_COUNT,'start\\n');\nprocess.stderr.write('process diagnostic: test-secret-stream-key\\\\n');\nprocess.on('SIGTERM',()=>process.exit(0));\nsetInterval(()=>{},1000);\n`, { mode: 0o755 });

function startServer() {
  serverOutput = '';
  server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(port),
      DATA_DIR: directory,
      LOOPCAST_TEST_FFMPEG_COUNT: ffmpegCountPath,
      PATH: `${binDirectory}${path.delimiter}${process.env.PATH}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  server.stdout.setEncoding('utf8');
  server.stderr.setEncoding('utf8');
  server.stdout.on('data', chunk => { serverOutput += chunk; });
  server.stderr.on('data', chunk => { serverOutput += chunk; });
  return server;
}

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {}
    if (server.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`LoopCast test server did not start: ${serverOutput}`);
}

async function stopServer() {
  if (!server || server.exitCode !== null) return;
  const stopped = new Promise(resolve => server.once('exit', resolve));
  server.kill('SIGTERM');
  await stopped;
}

function cookieFrom(response) {
  return response.headers.get('set-cookie').split(';', 1)[0];
}

function authHeaders(cookie) {
  return { Cookie: cookie };
}

function jsonOptions(method, body, cookie) {
  return {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? authHeaders(cookie) : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  };
}

before(async () => {
  startServer();
  await waitForServer();
});

after(async () => {
  await stopServer();
  fs.rmSync(directory, { recursive: true, force: true });
});

test('health is public; initial setup is available without a preconfigured password', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const setup = await fetch(`http://127.0.0.1:${port}/api/setup-status`);
  const setupStatus = await setup.json();
  assert.deepEqual(setupStatus, { setupRequired: true });
  const setupCode = serverOutput.match(/First-run setup code \(copy from service logs\): ([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(setupCode);
  globalThis.testSetupToken = setupCode;
  assert.equal(JSON.stringify(setupStatus).includes(setupCode), false);
  const privateStatus = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.equal(privateStatus.status, 401);
});

test('initial password setup creates the protected dashboard session', async () => {
  const incorrectToken = await fetch(`http://127.0.0.1:${port}/api/setup`, jsonOptions('POST', { setupToken: 'invalid', password }));
  assert.equal(incorrectToken.status, 401);
  const shortPassword = await fetch(`http://127.0.0.1:${port}/api/setup`, jsonOptions('POST', { setupToken: globalThis.testSetupToken, password: 'short' }));
  assert.equal(shortPassword.status, 400);
  const setup = await fetch(`http://127.0.0.1:${port}/api/setup`, jsonOptions('POST', {
    setupToken: globalThis.testSetupToken,
    password
  }));
  assert.equal(setup.status, 200);
  const cookie = cookieFrom(setup);
  assert.equal((await setup.json()).ok, true);
  const setupStatus = await fetch(`http://127.0.0.1:${port}/api/setup-status`);
  assert.deepEqual(await setupStatus.json(), { setupRequired: false });
  const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(cookie) });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).status, 'STOPPED');
  const staticDashboard = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(staticDashboard.status, 200);
  globalThis.testSessionCookie = cookie;
});

test('unsupported upload extensions are rejected', async () => {
  const form = new FormData();
  form.append('video', new Blob(['not a video']), 'notes.txt');
  const response = await fetch(`http://127.0.0.1:${port}/api/upload`, {
    method: 'POST',
    headers: authHeaders(globalThis.testSessionCookie),
    body: form
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /MP4, MOV, or MKV/);
});

test('settings, upload, streaming, password changes, and restart persistence work without exposing secrets', async () => {
  const cookie = globalThis.testSessionCookie;
  const noVideoStart = await fetch(`http://127.0.0.1:${port}/api/start`, jsonOptions('POST', {}, cookie));
  assert.equal(noVideoStart.status, 400);

  const savedKey = await fetch(`http://127.0.0.1:${port}/api/settings/stream-key`, jsonOptions('POST', { streamKey }, cookie));
  assert.equal(savedKey.status, 200);
  assert.equal(JSON.stringify(await savedKey.json()).includes(streamKey), false);
  const settings = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: authHeaders(cookie) });
  assert.deepEqual(await settings.json(), { streamKeyConfigured: true });

  const form = new FormData();
  form.append('video', new Blob(['fake video bytes']), 'loop.mov');
  const uploaded = await fetch(`http://127.0.0.1:${port}/api/upload`, {
    method: 'POST',
    headers: authHeaders(cookie),
    body: form
  });
  assert.equal(uploaded.status, 200);
  const uploadData = await uploaded.json();
  assert.equal(uploadData.video.name, 'loop.mov');
  assert.equal(uploadData.video.duration, 12.5);

  const firstStart = await fetch(`http://127.0.0.1:${port}/api/start`, jsonOptions('POST', {}, cookie));
  const secondStart = await fetch(`http://127.0.0.1:${port}/api/start`, jsonOptions('POST', {}, cookie));
  assert.equal(firstStart.status, 200);
  assert.equal(secondStart.status, 200);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(cookie) }).then(response => response.json());
    if (status.status === 'LIVE') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const running = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(cookie) }).then(response => response.json());
  assert.equal(running.status, 'LIVE');
  assert.equal(running.ffmpegRunning, true);
  assert.equal(JSON.stringify(running).includes(streamKey), false);
  for (let attempt = 0; attempt < 20 && !fs.existsSync(ffmpegCountPath); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(fs.readFileSync(ffmpegCountPath, 'utf8').trim().split('\n').length, 1);

  const stopped = await fetch(`http://127.0.0.1:${port}/api/stop`, jsonOptions('POST', {}, cookie));
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json()).status, 'STOPPED');
  const logs = await fetch(`http://127.0.0.1:${port}/api/logs`, { headers: authHeaders(cookie) }).then(response => response.json());
  assert.equal(JSON.stringify(logs).includes(streamKey), false);
  assert.equal(JSON.stringify(logs).includes('[redacted]'), true);

  const newPassword = 'LoopCast-new-password-456';
  const changePassword = await fetch(`http://127.0.0.1:${port}/api/settings/password`, jsonOptions('POST', {
    currentPassword: password,
    newPassword
  }, cookie));
  assert.equal(changePassword.status, 200);
  const newCookie = cookieFrom(changePassword);
  const oldSession = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(cookie) });
  assert.equal(oldSession.status, 401);
  const newSession = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(newCookie) });
  assert.equal(newSession.status, 200);

  const settingsFile = path.join(directory, 'settings.json');
  assert.equal(fs.statSync(settingsFile).mode & 0o777, 0o600);
  await stopServer();
  startServer();
  await waitForServer();
  const relogin = await fetch(`http://127.0.0.1:${port}/api/login`, jsonOptions('POST', { password: newPassword }));
  assert.equal(relogin.status, 200);
  const restoredCookie = cookieFrom(relogin);
  const restoredStatus = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: authHeaders(restoredCookie) }).then(response => response.json());
  assert.equal(restoredStatus.video.name, 'loop.mov');
  const restoredSettings = await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: authHeaders(restoredCookie) }).then(response => response.json());
  assert.deepEqual(restoredSettings, { streamKeyConfigured: true });
});
