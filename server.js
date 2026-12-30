'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');
const multer = require('multer');

const app = express();
app.set('trust proxy', 1);
const port = Number(process.env.PORT || 3000);
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const videoDir = path.resolve(process.env.VIDEO_DIR || path.join(dataDir, 'video'));
const videoPath = path.join(videoDir, 'loopcast-video');
const manifestPath = path.join(videoDir, 'video.json');
const settingsPath = path.join(dataDir, 'settings.json');
const configuredUploadMb = Number(process.env.MAX_UPLOAD_MB || 2048);
const configuredRestartDelayMs = Number(process.env.FFMPEG_RESTART_DELAY_MS || 10000);
const maxUploadBytes = (Number.isFinite(configuredUploadMb) && configuredUploadMb > 0 ? configuredUploadMb : 2048) * 1024 * 1024;
const restartDelayMs = Math.max(1000, Number.isFinite(configuredRestartDelayMs) ? configuredRestartDelayMs : 10000);
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const logs = [];
const sessions = new Map();
const loginAttempts = new Map();

let settings = { passwordHash: null, streamKey: null, setupToken: null };
let settingsWriteChain = Promise.resolve();
let video = null;
let child = null;
let restartTimer = null;
let desiredRunning = false;
let sessionStartedAt = null;
let state = 'STOPPED';
let uploadBusy = false;
let setupBusy = false;
let stopPromise = null;

fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
fs.chmodSync(dataDir, 0o700);
fs.mkdirSync(videoDir, { recursive: true, mode: 0o700 });
fs.chmodSync(videoDir, 0o700);

function addLog(message) {
  const safeMessage = settings.streamKey ? String(message).split(settings.streamKey).join('[redacted]') : String(message);
  logs.push({ time: new Date().toISOString(), message: safeMessage.slice(0, 1000) });
  if (logs.length > 200) logs.splice(0, logs.length - 200);
  console.log(`[${new Date().toISOString()}] ${safeMessage}`);
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = await new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key));
  });
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

async function verifyPassword(password, encodedHash) {
  const [, saltHex, hashHex] = String(encodedHash || '').split('$');
  if (!saltHex || !hashHex || !/^[a-f0-9]{32}$/.test(saltHex) || !/^[a-f0-9]{128}$/.test(hashHex)) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = await new Promise((resolve, reject) => {
    crypto.scrypt(password, Buffer.from(saltHex, 'hex'), expected.length, (error, key) => error ? reject(error) : resolve(key));
  });
  return crypto.timingSafeEqual(expected, actual);
}

async function persistSettings(update) {
  const operation = settingsWriteChain.then(async () => {
    const next = { ...settings };
    update(next);
    const tempPath = `${settingsPath}.${crypto.randomUUID()}.tmp`;
    await fs.promises.writeFile(tempPath, JSON.stringify(next), { mode: 0o600 });
    await fs.promises.chmod(tempPath, 0o600);
    await fs.promises.rename(tempPath, settingsPath);
    settings = next;
  });
  settingsWriteChain = operation.catch(() => {});
  return operation;
}

async function loadSettings() {
  try {
    const saved = JSON.parse(await fs.promises.readFile(settingsPath, 'utf8'));
    if (saved.passwordHash != null && typeof saved.passwordHash !== 'string') throw new Error('Invalid saved dashboard password.');
    if (saved.streamKey != null && typeof saved.streamKey !== 'string') throw new Error('Invalid saved YouTube stream key.');
    if (saved.setupToken != null && typeof saved.setupToken !== 'string') throw new Error('Invalid saved setup token.');
    settings = {
      passwordHash: saved.passwordHash || null,
      streamKey: saved.streamKey || null,
      setupToken: saved.setupToken || null
    };
    await fs.promises.chmod(settingsPath, 0o600);
  } catch (error) {
    if (error.code !== 'ENOENT') throw new Error(`Could not load LoopCast settings: ${error.message}`);
  }
  if (!settings.passwordHash && !settings.setupToken) {
    await persistSettings(next => { next.setupToken = crypto.randomBytes(24).toString('base64url'); });
  } else if (settings.passwordHash && settings.setupToken) {
    await persistSettings(next => { next.setupToken = null; });
  }
  if (!settings.passwordHash) addLog(`First-run setup code (copy from service logs): ${settings.setupToken}`);
}

async function probeVideo(filePath) {
  return new Promise((resolve, reject) => {
    const probe = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration:stream=codec_type',
      '-of', 'json',
      filePath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => probe.kill('SIGKILL'), 30000);
    probe.stdout.on('data', chunk => { stdout += chunk; });
    probe.stderr.on('data', chunk => { stderr += chunk; });
    probe.on('error', error => {
      clearTimeout(timeout);
      reject(new Error(`Unable to run ffprobe: ${error.message}`));
    });
    probe.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) return reject(httpError(`Video could not be inspected: ${stderr.trim() || `ffprobe exited ${code}`}`, 400));
      try {
        const info = JSON.parse(stdout);
        const duration = Number(info.format?.duration);
        if (!info.streams?.some(stream => stream.codec_type === 'video') || !Number.isFinite(duration) || duration <= 0) {
          return reject(httpError('The uploaded file must contain a playable video track.', 400));
        }
        resolve(duration);
      } catch (error) {
        reject(httpError(`Invalid video metadata: ${error.message}`, 400));
      }
    });
  });
}

async function loadSavedVideo() {
  try {
    const [manifest, stat] = await Promise.all([
      fs.promises.readFile(manifestPath, 'utf8').then(JSON.parse),
      fs.promises.stat(videoPath)
    ]);
    if (typeof manifest.name !== 'string') throw new Error('Saved video metadata is invalid.');
    const duration = await probeVideo(videoPath);
    video = { name: manifest.name, size: stat.size, duration };
  } catch (error) {
    if (error.code !== 'ENOENT') addLog(`Could not load saved video: ${error.message}`);
    video = null;
  }
}

function statusPayload() {
  const uptimeSeconds = sessionStartedAt && desiredRunning
    ? Math.floor((Date.now() - sessionStartedAt) / 1000)
    : 0;
  return {
    status: state,
    ffmpegRunning: Boolean(child && child.exitCode === null),
    uptimeSeconds,
    maxUploadMb: Math.floor(maxUploadBytes / (1024 * 1024)),
    video,
    lastError: [...logs].reverse().find(entry => /error|failed|could not|unable/i.test(entry.message))?.message || null
  };
}

function scheduleRestart() {
  if (!desiredRunning || restartTimer) return;
  state = 'RESTARTING';
  addLog(`FFmpeg exited unexpectedly; retrying in ${Math.round(restartDelayMs / 1000)} seconds.`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    launchFfmpeg();
  }, restartDelayMs);
}

function launchFfmpeg() {
  if (!desiredRunning || child) return;
  if (!video) {
    desiredRunning = false;
    state = 'ERROR';
    addLog('Cannot start: upload a valid video first.');
    return;
  }
  if (!settings.streamKey) {
    desiredRunning = false;
    state = 'ERROR';
    addLog('Cannot start: save a YouTube stream key in Settings first.');
    return;
  }

  state = 'STARTING';
  const args = [
    '-hide_banner', '-nostdin', '-loglevel', 'warning',
    '-re', '-stream_loop', '-1', '-i', videoPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', 'scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2,setsar=1',
    '-r', '30', '-c:v', 'libx264', '-preset', 'veryfast',
    '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
    '-pix_fmt', 'yuv420p', '-g', '60', '-keyint_min', '60',
    '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
    '-f', 'flv', `rtmps://a.rtmps.youtube.com/live2/${settings.streamKey}`
  ];

  let process;
  try {
    process = spawn('ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    state = 'ERROR';
    addLog(`Unable to launch FFmpeg: ${error.message}`);
    scheduleRestart();
    return;
  }
  child = process;
  process.stderr.setEncoding('utf8');
  process.stderr.on('data', chunk => {
    for (const line of chunk.split(/\r?\n/).filter(Boolean)) addLog(`FFmpeg: ${line}`);
  });
  process.once('spawn', () => {
    if (desiredRunning && child === process) {
      state = 'LIVE';
      addLog('FFmpeg process started; streaming to YouTube.');
    }
  });
  process.once('error', error => {
    addLog(`FFmpeg process error: ${error.message}`);
    if (child === process) child = null;
    state = 'ERROR';
  });
  process.once('close', (code, signal) => {
    if (child === process) child = null;
    if (!desiredRunning) {
      state = 'STOPPED';
      return;
    }
    state = 'ERROR';
    addLog(`FFmpeg exited (code ${code ?? 'unknown'}, signal ${signal || 'none'}).`);
    scheduleRestart();
  });
}

function startStream() {
  if (desiredRunning || child) return;
  desiredRunning = true;
  sessionStartedAt = Date.now();
  launchFfmpeg();
}

async function stopStream() {
  desiredRunning = false;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (!child) {
    state = 'STOPPED';
    sessionStartedAt = null;
    return;
  }
  if (stopPromise) return stopPromise;
  const current = child;
  stopPromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (child === current) current.kill('SIGKILL');
      const finalTimeout = setTimeout(() => reject(new Error('FFmpeg did not stop after SIGKILL.')), 5000);
      current.once('close', () => {
        clearTimeout(finalTimeout);
        resolve();
      });
    }, 10000);
    current.once('close', () => {
      clearTimeout(timeout);
      resolve();
    });
    current.kill('SIGTERM');
  }).finally(() => {
    stopPromise = null;
    if (child === current) child = null;
    if (!child) {
      state = 'STOPPED';
      sessionStartedAt = null;
      addLog('Stream stopped.');
    }
  });
  return stopPromise;
}

function createSession(req, res) {
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `loopcast_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secure}`);
}

function clearSessionCookie(req, res) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `loopcast_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`);
}

function getSessionToken(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)loopcast_session=([a-f0-9]{64})(?:;|$)/);
  return match?.[1] || null;
}

function requireAuth(req, res, next) {
  const token = getSessionToken(req);
  const expiresAt = token && sessions.get(token);
  if (!expiresAt || expiresAt <= Date.now()) {
    if (token) sessions.delete(token);
    return res.status(401).json({ error: 'Sign in to continue.' });
  }
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  next();
}

function validateNewPassword(password) {
  return typeof password === 'string' && password.length >= 12 && password.length <= 1024;
}

const storage = multer.diskStorage({
  destination: videoDir,
  filename: (_req, _file, callback) => callback(null, `.upload-${crypto.randomUUID()}`)
});
const upload = multer({
  storage,
  limits: { fileSize: maxUploadBytes, files: 1 },
  fileFilter: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    if (!['.mp4', '.mov', '.mkv'].includes(extension)) {
      return callback(httpError('Upload an MP4, MOV, or MKV video.', 400));
    }
    callback(null, true);
  }
});

app.use(express.json({ limit: '16kb' }));
app.get('/health', (_req, res) => res.status(200).json({ ok: true }));
app.get('/api/setup-status', (_req, res) => res.json({ setupRequired: !settings.passwordHash }));

app.post('/api/setup', async (req, res, next) => {
  if (settings.passwordHash || setupBusy) return res.status(409).json({ error: 'Initial setup is already complete.' });
  const suppliedToken = typeof req.body?.setupToken === 'string' ? req.body.setupToken : '';
  const expectedToken = Buffer.from(settings.setupToken || '');
  const actualToken = Buffer.from(suppliedToken);
  if (expectedToken.length !== actualToken.length || !crypto.timingSafeEqual(expectedToken, actualToken)) {
    return res.status(401).json({ error: 'The one-time setup code is incorrect.' });
  }
  if (!validateNewPassword(req.body?.password)) {
    return res.status(400).json({ error: 'Choose a password with at least 12 characters.' });
  }
  setupBusy = true;
  try {
    const passwordHash = await hashPassword(req.body.password);
    if (settings.passwordHash) return res.status(409).json({ error: 'Initial setup is already complete.' });
    await persistSettings(next => {
      next.passwordHash = passwordHash;
      next.setupToken = null;
    });
    createSession(req, res);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  } finally {
    setupBusy = false;
  }
});

app.post('/api/login', async (req, res, next) => {
  const ip = req.ip;
  const attempts = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 10 * 60 * 1000 };
  if (attempts.resetAt <= Date.now()) {
    attempts.count = 0;
    attempts.resetAt = Date.now() + 10 * 60 * 1000;
  }
  if (attempts.count >= 10) return res.status(429).json({ error: 'Too many sign-in attempts. Try again in a few minutes.' });
  try {
    if (settings.passwordHash && typeof req.body?.password === 'string' && await verifyPassword(req.body.password, settings.passwordHash)) {
      loginAttempts.delete(ip);
      createSession(req, res);
      return res.json({ ok: true });
    }
    attempts.count += 1;
    loginAttempts.set(ip, attempts);
    res.status(401).json({ error: 'Incorrect password.' });
  } catch (error) {
    next(error);
  }
});

app.use('/api', requireAuth);
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

app.get('/api/session', (_req, res) => res.json({ authenticated: true }));
app.get('/api/status', (_req, res) => res.json(statusPayload()));
app.get('/api/logs', (_req, res) => res.json({ logs }));
app.get('/api/settings', (_req, res) => res.json({ streamKeyConfigured: Boolean(settings.streamKey) }));

app.post('/api/settings/stream-key', async (req, res, next) => {
  const streamKey = typeof req.body?.streamKey === 'string' ? req.body.streamKey.trim() : '';
  if (!streamKey || streamKey.length > 512) return res.status(400).json({ error: 'Enter a valid YouTube stream key.' });
  if (desiredRunning || child) return res.status(409).json({ error: 'Stop the stream before changing its key.' });
  try {
    await persistSettings(next => { next.streamKey = streamKey; });
    res.json({ ok: true, streamKeyConfigured: true });
  } catch (error) {
    next(error);
  }
});

app.delete('/api/settings/stream-key', async (_req, res, next) => {
  if (desiredRunning || child) return res.status(409).json({ error: 'Stop the stream before removing its key.' });
  try {
    await persistSettings(next => { next.streamKey = null; });
    res.json({ ok: true, streamKeyConfigured: false });
  } catch (error) {
    next(error);
  }
});

app.post('/api/settings/password', async (req, res, next) => {
  const { currentPassword, newPassword } = req.body || {};
  if (typeof currentPassword !== 'string' || typeof newPassword !== 'string') {
    return res.status(400).json({ error: 'Enter your current password and a new password.' });
  }
  if (!validateNewPassword(newPassword)) return res.status(400).json({ error: 'New passwords must be at least 12 characters.' });
  try {
    if (!await verifyPassword(currentPassword, settings.passwordHash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    const passwordHash = await hashPassword(newPassword);
    await persistSettings(next => { next.passwordHash = passwordHash; });
    sessions.clear();
    createSession(req, res);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.post('/api/logout', (req, res) => {
  const token = getSessionToken(req);
  if (token) sessions.delete(token);
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/upload', (req, res, next) => {
  upload.single('video')(req, res, async error => {
    if (error) return next(error);
    if (!req.file) return res.status(400).json({ error: 'Choose a video to upload.' });
    if (uploadBusy) {
      await fs.promises.unlink(req.file.path).catch(() => {});
      return res.status(409).json({ error: 'Another upload is already in progress.' });
    }
    uploadBusy = true;
    try {
      if (desiredRunning || child) {
        return res.status(409).json({ error: 'Stop the stream before replacing its video.' });
      }
      const duration = await probeVideo(req.file.path);
      await fs.promises.rename(req.file.path, videoPath);
      const metadata = { name: req.file.originalname.split(/[\\/]/).pop(), size: req.file.size, duration };
      await fs.promises.writeFile(manifestPath, JSON.stringify(metadata), { mode: 0o600 });
      await fs.promises.chmod(manifestPath, 0o600);
      video = metadata;
      addLog(`Video uploaded: ${metadata.name} (${metadata.size} bytes).`);
      res.json({ ok: true, video });
    } catch (uploadError) {
      await fs.promises.unlink(req.file.path).catch(() => {});
      next(uploadError);
    } finally {
      uploadBusy = false;
    }
  });
});

app.post('/api/start', (_req, res) => {
  if (!video) return res.status(400).json({ error: 'Upload a video before starting the stream.' });
  if (!settings.streamKey) return res.status(400).json({ error: 'Save a YouTube stream key in Settings before starting.' });
  startStream();
  res.json(statusPayload());
});

app.post('/api/stop', async (_req, res, next) => {
  try {
    await stopStream();
    res.json(statusPayload());
  } catch (error) {
    state = 'ERROR';
    addLog(`Unable to stop FFmpeg cleanly: ${error.message}`);
    next(error);
  }
});

app.post('/api/restart', async (_req, res, next) => {
  try {
    if (!video) return res.status(400).json({ error: 'Upload a video before starting the stream.' });
    if (!settings.streamKey) return res.status(400).json({ error: 'Save a YouTube stream key in Settings before starting.' });
    await stopStream();
    startStream();
    res.json(statusPayload());
  } catch (error) {
    state = 'ERROR';
    addLog(`Unable to restart stream: ${error.message}`);
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  const status = error instanceof multer.MulterError
    ? (error.code === 'LIMIT_FILE_SIZE' ? 413 : 400)
    : (error.status || 500);
  if (status >= 500) addLog(`Request failed: ${error.message}`);
  res.status(status).json({ error: status === 413 ? 'Video exceeds the upload size limit.' : error.message });
});

async function shutdown() {
  try {
    await stopStream();
    process.exit(0);
  } catch (error) {
    addLog(`Shutdown error: ${error.message}`);
    process.exit(1);
  }
}

async function main() {
  await loadSettings();
  await loadSavedVideo();
  app.listen(port, '0.0.0.0', () => addLog(`LoopCast listening on port ${port}.`));
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
main().catch(error => {
  console.error(`LoopCast startup failed: ${error.message}`);
  process.exit(1);
});
