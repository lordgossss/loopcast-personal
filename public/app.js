'use strict';

const setupPanel = document.getElementById('setup-panel');
const loginPanel = document.getElementById('login-panel');
const dashboard = document.getElementById('dashboard');
const logoutButton = document.getElementById('logout-button');
const statusChip = document.getElementById('status-chip');
const banner = document.getElementById('live-banner');
const statusText = document.getElementById('status-text');
const bannerStatus = document.getElementById('banner-status');
const uptimeNode = document.getElementById('uptime');
const encoderStatus = document.getElementById('encoder-status');
const encoderDot = document.getElementById('encoder-dot');
const fileInfo = document.getElementById('file-info');
const fileName = document.getElementById('file-name');
const fileDetails = document.getElementById('file-details');
const logList = document.getElementById('log-list');
const toast = document.getElementById('toast');
const input = document.getElementById('video-input');
let currentStatus = 'STOPPED';
let toastTimer;

function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const days = Math.floor(total / 86400);
  const hours = Math.floor(total / 3600) % 24;
  const minutes = Math.floor(total / 60) % 60;
  const secs = total % 60;
  return `${days ? `${String(days).padStart(2, '0')}:` : ''}${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatBytes(bytes) {
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.toggle('error-toast', isError);
  toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('visible'), 3600);
}

function showDashboard(visible) {
  dashboard.hidden = !visible;
  logoutButton.hidden = !visible;
  setupPanel.hidden = true;
  loginPanel.hidden = true;
  if (visible) {
    refresh();
    refreshSettings();
  }
}

async function request(url, options = {}) {
  const headers = { ...options.headers };
  if (!(options.body instanceof FormData)) headers['Content-Type'] = 'application/json';
  const response = await fetch(url, { ...options, headers });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) throw new Error(data.error || 'Sign in to continue.');
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
  return data;
}

async function loadAccess() {
  try {
    const setup = await request('/api/setup-status');
    if (setup.setupRequired) {
      setupPanel.hidden = false;
      loginPanel.hidden = true;
      dashboard.hidden = true;
      return;
    }
    const session = await fetch('/api/session');
    if (session.ok) return showDashboard(true);
    dashboard.hidden = true;
    setupPanel.hidden = true;
    loginPanel.hidden = false;
  } catch (error) {
    showToast(error.message, true);
  }
}

function setStatus(data) {
  currentStatus = data.status || 'STOPPED';
  statusChip.dataset.state = currentStatus;
  banner.dataset.state = currentStatus;
  statusText.textContent = currentStatus;
  bannerStatus.textContent = currentStatus === 'LIVE' ? 'STREAMING TO YOUTUBE' : `STREAM ${currentStatus}`;
  uptimeNode.textContent = formatDuration(data.uptimeSeconds);
  const active = Boolean(data.ffmpegRunning);
  encoderDot.classList.toggle('active', active);
  encoderStatus.textContent = active ? 'FFmpeg running' : currentStatus === 'RESTARTING' ? 'Retrying' : 'Idle';
  document.getElementById('start-button').disabled = active || currentStatus === 'STARTING' || !data.video;
  document.getElementById('restart-button').disabled = !data.video || currentStatus === 'STOPPED' && !active;
  document.getElementById('stop-button').disabled = !active && currentStatus !== 'RESTARTING' && currentStatus !== 'STARTING';
  if (data.video) {
    fileInfo.classList.add('has-video');
    fileName.textContent = data.video.name;
    fileDetails.textContent = `${formatBytes(data.video.size)} · ${formatDuration(data.video.duration)}`;
  } else {
    fileInfo.classList.remove('has-video');
    fileName.textContent = 'No video uploaded';
    fileDetails.textContent = `MP4, MOV, or MKV · up to ${data.maxUploadMb || 2048} MB`;
  }
}

function renderLogs(entries) {
  const visible = entries.slice(-80);
  if (!visible.length) {
    logList.innerHTML = '<div class="log-entry"><span class="log-time">--:--:--</span><span class="log-message">Waiting for stream activity…</span></div>';
    return;
  }
  logList.replaceChildren(...visible.map(entry => {
    const row = document.createElement('div');
    row.className = 'log-entry';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = new Date(entry.time).toLocaleTimeString();
    const message = document.createElement('span');
    message.className = 'log-message';
    message.textContent = entry.message;
    if (/error|failed|exited|unable|cannot/i.test(entry.message)) message.classList.add('error');
    row.append(time, message);
    return row;
  }));
  logList.scrollTop = logList.scrollHeight;
}

async function refresh() {
  try {
    const [status, logs] = await Promise.all([request('/api/status'), request('/api/logs')]);
    setStatus(status);
    renderLogs(logs.logs || []);
  } catch (error) {
    if (error.message === 'Sign in to continue.') return loadAccess();
    showToast(error.message, true);
  }
}

async function refreshSettings() {
  try {
    const settings = await request('/api/settings');
    document.getElementById('stream-key-state').textContent = settings.streamKeyConfigured ? 'Configured · hidden' : 'Not configured';
    document.getElementById('clear-stream-key').disabled = !settings.streamKeyConfigured || !['STOPPED', 'ERROR'].includes(currentStatus);
  } catch (error) {
    showToast(error.message, true);
  }
}

async function runAction(action, message) {
  const button = document.getElementById(`${action}-button`);
  button.disabled = true;
  try {
    const result = await request(`/api/${action}`, { method: 'POST' });
    setStatus(result);
    showToast(message);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    await refresh();
  }
}

async function submitCredentials(form, endpoint, data, successMessage) {
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request(endpoint, { method: 'POST', body: JSON.stringify(data) });
    form.reset();
    showDashboard(true);
    showToast(successMessage);
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
}

document.getElementById('setup-form').addEventListener('submit', event => {
  event.preventDefault();
  const setupToken = document.getElementById('setup-token').value;
  const password = document.getElementById('setup-password').value;
  submitCredentials(event.currentTarget, '/api/setup', { setupToken, password }, 'Your secure dashboard is ready.');
});

document.getElementById('login-form').addEventListener('submit', event => {
  event.preventDefault();
  const password = document.getElementById('login-password').value;
  submitCredentials(event.currentTarget, '/api/login', { password }, 'Signed in.');
});

document.getElementById('logout-button').addEventListener('click', async () => {
  try {
    await request('/api/logout', { method: 'POST' });
    dashboard.hidden = true;
    logoutButton.hidden = true;
    loginPanel.hidden = false;
    showToast('Signed out.');
  } catch (error) {
    showToast(error.message, true);
  }
});

document.getElementById('stream-key-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request('/api/settings/stream-key', {
      method: 'POST',
      body: JSON.stringify({ streamKey: document.getElementById('stream-key').value })
    });
    form.reset();
    showToast('YouTube stream key saved securely.');
    await refreshSettings();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('clear-stream-key').addEventListener('click', async () => {
  if (!window.confirm('Remove the saved YouTube stream key?')) return;
  try {
    await request('/api/settings/stream-key', { method: 'DELETE' });
    showToast('Saved stream key removed.');
    await refreshSettings();
  } catch (error) {
    showToast(error.message, true);
  }
});

document.getElementById('password-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await request('/api/settings/password', {
      method: 'POST',
      body: JSON.stringify({
        currentPassword: document.getElementById('current-password').value,
        newPassword: document.getElementById('new-password').value
      })
    });
    form.reset();
    showToast('Dashboard password updated.');
  } catch (error) {
    showToast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

document.getElementById('start-button').addEventListener('click', () => runAction('start', 'Stream starting.'));
document.getElementById('restart-button').addEventListener('click', () => runAction('restart', 'Stream restarted.'));
document.getElementById('stop-button').addEventListener('click', async () => {
  if (!window.confirm('Stop the live stream? This will end the broadcast on YouTube.')) return;
  await runAction('stop', 'Stream stopped.');
});

input.addEventListener('change', async () => {
  const file = input.files?.[0];
  if (!file) return;
  const form = new FormData();
  form.append('video', file);
  showToast('Uploading and checking your video…');
  try {
    await request('/api/upload', { method: 'POST', body: form });
    showToast('Video uploaded and ready to stream.');
    await refresh();
  } catch (error) {
    showToast(error.message, true);
  } finally {
    input.value = '';
  }
});

setInterval(() => {
  if (!dashboard.hidden) {
    refresh();
    refreshSettings();
  }
}, 5000);
loadAccess();
