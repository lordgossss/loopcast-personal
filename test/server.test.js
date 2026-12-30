'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');

const port = 3100 + Math.floor(Math.random() * 1000);
const password = 'test-dashboard-password';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'loopcast-test-'));
const binDirectory = path.join(directory, 'bin');
const ffmpegCountPath = path.join(directory, 'ffmpeg-count');
fs.mkdirSync(binDirectory);
fs.writeFileSync(path.join(binDirectory, 'ffprobe'), `#!${process.execPath}\nconsole.log(JSON.stringify({format:{duration:"12.5"},streams:[{codec_type:"video"}]}));\n`, { mode: 0o755 });
fs.writeFileSync(path.join(binDirectory, 'ffmpeg'), `#!${process.execPath}\nconst fs=require('node:fs');\nfs.appendFileSync(process.env.LOOPCAST_TEST_FFMPEG_COUNT,'start\\n');\nprocess.stderr.write('process diagnostic: test-secret-stream-key\\\\n');\nprocess.on('SIGTERM',()=>process.exit(0));\nsetInterval(()=>{},1000);\n`, { mode: 0o755 });
const server = spawn(process.execPath, ['server.js'], {
  cwd: path.join(__dirname, '..'),
  env: {
    ...process.env,
    PORT: String(port),
    DASHBOARD_PASSWORD: password,
    YOUTUBE_STREAM_KEY: 'test-secret-stream-key',
    VIDEO_DIR: directory,
    LOOPCAST_TEST_FFMPEG_COUNT: ffmpegCountPath,
    PATH: `${binDirectory}${path.delimiter}${process.env.PATH}`
  },
  stdio: ['ignore', 'ignore', 'pipe']
});
const authorization = `Basic ${Buffer.from(`loopcast:${password}`).toString('base64')}`;

async function waitForServer() {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`);
      if (response.ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('LoopCast test server did not start.');
}

before(waitForServer);
after(async () => {
  server.kill('SIGTERM');
  await new Promise(resolve => server.once('exit', resolve));
  fs.rmSync(directory, { recursive: true, force: true });
});

test('health endpoint is public and dashboard endpoints require authentication', async () => {
  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });
  const privateStatus = await fetch(`http://127.0.0.1:${port}/api/status`);
  assert.equal(privateStatus.status, 401);
  assert.match(privateStatus.headers.get('www-authenticate'), /^Basic/);
  const dashboard = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(dashboard.status, 401);
});

test('authenticated API reports status and rejects starting without a video', async () => {
  const headers = { Authorization: authorization };
  const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers });
  assert.equal(status.status, 200);
  assert.equal((await status.json()).status, 'STOPPED');
  const start = await fetch(`http://127.0.0.1:${port}/api/start`, { method: 'POST', headers });
  assert.equal(start.status, 400);
  assert.match((await start.json()).error, /upload a video/i);
});

test('upload rejects unsupported file extensions', async () => {
  const form = new FormData();
  form.append('video', new Blob(['not a video']), 'notes.txt');
  const response = await fetch(`http://127.0.0.1:${port}/api/upload`, {
    method: 'POST',
    headers: { Authorization: authorization },
    body: form
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /MP4, MOV, or MKV/);
});

test('uploads one video, starts only one FFmpeg process, and stops cleanly', async () => {
  const headers = { Authorization: authorization };
  const form = new FormData();
  form.append('video', new Blob(['fake video bytes']), 'loop.mov');
  const uploaded = await fetch(`http://127.0.0.1:${port}/api/upload`, { method: 'POST', headers, body: form });
  assert.equal(uploaded.status, 200);
  const uploadData = await uploaded.json();
  assert.equal(uploadData.video.name, 'loop.mov');
  assert.equal(uploadData.video.duration, 12.5);

  const firstStart = await fetch(`http://127.0.0.1:${port}/api/start`, { method: 'POST', headers });
  const secondStart = await fetch(`http://127.0.0.1:${port}/api/start`, { method: 'POST', headers });
  assert.equal(firstStart.status, 200);
  assert.equal(secondStart.status, 200);
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const status = await fetch(`http://127.0.0.1:${port}/api/status`, { headers }).then(response => response.json());
    if (status.status === 'LIVE') break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const running = await fetch(`http://127.0.0.1:${port}/api/status`, { headers }).then(response => response.json());
  assert.equal(running.status, 'LIVE');
  assert.equal(running.ffmpegRunning, true);
  assert.equal(JSON.stringify(running).includes('test-secret-stream-key'), false);
  for (let attempt = 0; attempt < 20 && !fs.existsSync(ffmpegCountPath); attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const logs = await fetch(`http://127.0.0.1:${port}/api/logs`, { headers }).then(response => response.json());
  assert.equal(fs.existsSync(ffmpegCountPath), true, JSON.stringify(logs));
  assert.equal(fs.readFileSync(ffmpegCountPath, 'utf8').trim().split('\n').length, 1);

  const stopped = await fetch(`http://127.0.0.1:${port}/api/stop`, { method: 'POST', headers });
  assert.equal(stopped.status, 200);
  assert.equal((await stopped.json()).status, 'STOPPED');
  const completedLogs = await fetch(`http://127.0.0.1:${port}/api/logs`, { headers }).then(response => response.json());
  assert.equal(JSON.stringify(completedLogs).includes('test-secret-stream-key'), false);
  assert.equal(JSON.stringify(completedLogs).includes('[redacted]'), true);
});
