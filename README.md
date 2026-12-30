# LoopCast — YouTube 24/7 Live Stream Controller

LoopCast is a private web dashboard for looping one uploaded video into a YouTube Live broadcast. FFmpeg reads the video in real time, scales/pads it to 1920×1080 at 30 FPS, encodes H.264/AAC, and sends it to YouTube over RTMPS. An unexpected FFmpeg exit is retried after a configurable delay; the controller never intentionally starts a second FFmpeg process.

## Run locally

Requirements: Node.js 20.18+, npm, FFmpeg and ffprobe on `PATH` (included in Docker).

```sh
npm install
npm start
```

Open `http://localhost:3000`. On first start, copy the one-time setup code printed in the server logs and enter it on the setup screen with a dashboard password (12 characters minimum). On Render, copy this code from the service logs; only people with access to those logs can claim the initial setup. Then open **Secure settings** to enter and save your YouTube stream key. Upload a video and use the dashboard controls to start, stop, or restart the stream. No password or stream key environment variables are required.

By default, local settings and uploaded video are saved in `./data` with owner-only directory/file permissions. Set `DATA_DIR` in `.env` only if you want to move this storage location. Optional settings such as `PORT`, `MAX_UPLOAD_MB`, and `FFMPEG_RESTART_DELAY_MS` can also be set in `.env`; do not store secrets there.

Uploads accept MP4, MOV, and MKV, up to 2048 MB by default. Uploading replaces the current source and is only allowed while streaming is stopped. FFmpeg/ffprobe validates that the file contains a video track before saving it.

## Docker

Build and run with a persistent Docker volume:

```sh
docker build -t loopcast .
docker run --name loopcast -p 10000:10000 \
  -v loopcast-data:/data \
  loopcast
```

Open `http://localhost:10000`, copy the one-time setup code from `docker logs loopcast`, and complete first-run setup. The container stores the password hash, YouTube stream key, and uploaded video below `/data`. Settings are stored server-side with owner-only file permissions; the stream key is write-only in the dashboard and is never returned by an API or logged. The temporary setup code is printed to service logs until an account is created; keep those logs private.

## Deploy on Render

The included `render.yaml` is configured for a paid, always-on **Standard** Docker Web Service with a 10 GB persistent disk mounted at `/data`.

1. Push this repository to GitHub and create a Render Blueprint from it, or create a Docker Web Service for this repository.
2. Use a paid, always-on instance for continuous streaming. The included Blueprint selects Standard.
3. Attach a persistent disk mounted at `/data` (the Blueprint provisions 10 GB). LoopCast stores its video under `/data/video` and settings in `/data/settings.json`, so they survive service restarts and deploys.
4. Deploy, copy the temporary first-run setup code from the Render service logs, and open the service URL. Enter that code with your chosen dashboard password, then save your YouTube stream key in **Secure settings**. The setup code is removed from settings once setup succeeds.

**Render Free limitations:** The dashboard can be used for testing on a Free service when Docker Web Services are available to the account, but Free instances can sleep and do not support persistent disks. Stored settings and uploads are on ephemeral container storage and can be lost when the service is restarted, redeployed, or its filesystem is reset. A sleeping service cannot keep FFmpeg streaming, so Free is not suitable for durable video storage or a 24/7 broadcast. Do not rely on a Free instance as the only copy of your video or credentials.

Render's paid persistent disk is mounted at `/data`; outside that mount the container filesystem is ephemeral. A deploy/restart interrupts the current YouTube broadcast; FFmpeg auto-restart handles process/network failures only while the Node service remains running. The app creates its storage directories automatically.

## Security and operations

- First-run setup is available only until a dashboard password is created. Passwords are stored as salted scrypt hashes.
- Sign-in uses an HttpOnly, SameSite session cookie (Secure behind Render HTTPS). Changing the password invalidates existing sessions.
- The YouTube stream key is stored only on the server in the private settings file. The API returns only whether a key is configured; it never returns the value. Captured FFmpeg output is redacted before it reaches logs.
- All stream controls, upload, logs, and settings APIs require a signed-in session. `/health` is public for platform health checks.
- Stop the stream before replacing the video or changing/removing the saved stream key.

## API

`/health` and `GET /api/setup-status` are public. `POST /api/setup` requires the temporary one-time code and is disabled after the first dashboard password is created. `POST /api/login` is the only other unauthenticated write route; all other `/api/*` routes require a valid session cookie.

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/status` | Stream/process status, uptime, and saved video metadata |
| `GET` | `/api/logs` | Recent sanitized controller/FFmpeg logs |
| `POST` | `/api/upload` | Upload one `video` multipart field |
| `POST` | `/api/start` | Start the looping stream |
| `POST` | `/api/stop` | Stop FFmpeg cleanly |
| `POST` | `/api/restart` | Stop and start the stream |
| `GET` | `/api/settings` | Whether a stream key is configured; never returns the key |
| `POST` | `/api/settings/stream-key` | Save or replace the key |
| `DELETE` | `/api/settings/stream-key` | Remove the saved key |
| `POST` | `/api/settings/password` | Verify current password and change it |
| `POST` | `/api/logout` | End the current dashboard session |

`MAX_UPLOAD_MB` changes the upload limit. `FFMPEG_RESTART_DELAY_MS` controls retry delay (default 10000; minimum 1000). Logs are bounded in memory and do not persist across service restarts.
