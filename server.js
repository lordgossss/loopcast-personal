'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');
const multer = require('multer');

const app = express();
const port = Number(process.env.PORT || 3000);
const videoDir = path.resolve(process.env.VIDEO_DIR || '/data/video');
const videoPath = path.join(videoDir, 'loopcast-video');
const manifestPath = path.join(videoDir, 'video.json');
const configuredUploadMb = Number(process.env.MAX_UPLOAD_MB || 2048);
const configuredRestartDelayMs = Number(process.env.FFMPEG_RESTART_DELAY_MS || 10000);
const maxUploadBytes = (Number.isFinite(configuredUploadMb) && configuredUploadMb > 0 ? configuredUploadMb : 2048) * 1024 * 1024;
const restartDelayMs = Math.max(1000, Number.isFinite(configuredRestartDelayMs) ? configuredRestartDelayMs : 10000);
const password = process.env.DASHBOARD_PASSWORD;
const streamKey = process.env.YOUTUBE_STREAM_KEY;
const logs = [];

let video = null;
let child = null;
let restartTimer = null;
let desiredRunning = false;
let sessionStartedAt = null;
let state = 'STOPPED';
let uploadBusy = false;
let stopPromise = null;

fs.mkdirSync(videoDir, { recursive: true });

function addLog(message) {
  const safeMessage = streamKey ? String(message).split(streamKey).join('[redacted]') : String(message);
  logs.push({ time: new Date().toISOString(), message: safeMessage.slice(0, 1000) });
  if (logs.length > 200) logs.splice(0, logs.length - 200);
  console.log(`[${new Date().toISOString()}] ${safeMessage}`);
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function basicAuth(req, res, next) {
  if (!password) return res.status(503).send('Dashboard authentication is not configured.');
  const header = req.headers.authorization || '';
  const match = header.match(/^Basic\s+(.+)$/i);
  if (match) {
    let supplied;
    try {
      supplied = Buffer.from(match[1], 'base64').toString('utf8').split(':').slice(1).join(':');
    } catch {
      supplied = '';
    }
    const expectedBuffer = Buffer.from(password);
    const suppliedBuffer = Buffer.from(supplied);
    if (expectedBuffer.length === suppliedBuffer.length && crypto.timingSafeEqual(expectedBuffer, suppliedBuffer)) {
      return next();
    }
  }
  res.set('WWW-Authenticate', 'Basic realm="LoopCast", charset="UTF-8"');
  return res.status(401).send('Authentication required.');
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
  if (!streamKey) {
    desiredRunning = false;
    state = 'ERROR';
    addLog('Cannot start: YOUTUBE_STREAM_KEY is not configured.');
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
    '-f', 'flv', `rtmps://a.rtmps.youtube.com/live2/${streamKey}`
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

app.get('/health', (_req, res) => res.status(200).json({ ok: true }));
app.use(basicAuth);
app.use(express.static(path.join(__dirname, 'public'), { index: 'index.html' }));

app.get('/api/status', (_req, res) => res.json(statusPayload()));
app.get('/api/logs', (_req, res) => res.json({ logs }));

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
  if (!streamKey) return res.status(503).json({ error: 'YOUTUBE_STREAM_KEY is not configured on the server.' });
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
    if (!streamKey) return res.status(503).json({ error: 'YOUTUBE_STREAM_KEY is not configured on the server.' });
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
  if (!password) {
    console.error('DASHBOARD_PASSWORD must be set before starting LoopCast.');
    process.exit(1);
  }
  await loadSavedVideo();
  app.listen(port, '0.0.0.0', () => addLog(`LoopCast listening on port ${port}.`));
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
main().catch(error => {
  console.error(`LoopCast startup failed: ${error.message}`);
  process.exit(1);
});
