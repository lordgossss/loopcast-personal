# LoopCast — YouTube 24/7 Live Stream Controller

LoopCast is a private dashboard and Node.js/Express controller that loops one uploaded video into a YouTube Live broadcast. FFmpeg reads the video in real time, scales/pads it to 1920×1080 at 30 FPS, encodes H.264/AAC, and sends it to YouTube over RTMPS. An unexpected FFmpeg exit is retried after a configurable delay; the controller never intentionally starts a second FFmpeg process.

## Requirements

- Node.js 20.18+ and npm
- FFmpeg and ffprobe on `PATH` (included in the Docker image)
- A YouTube channel enabled for live streaming and a stream key from YouTube Live Control Room
- A long, unique dashboard password

## Run locally

```sh
npm install
cp .env.example .env
# Set DASHBOARD_PASSWORD and YOUTUBE_STREAM_KEY in .env
npm start
```

Open `http://localhost:3000`. Your browser will request the dashboard password using HTTP Basic Authentication. Video data is stored in `/data/video` by default; set `VIDEO_DIR=./data/video` for local development if `/data` is not writable. The app creates the directory automatically. `/health` is a public health check; all dashboard files and `/api/*` routes require authentication.

Supported uploads are MP4, MOV, and MKV, up to 2048 MB by default. Change the limit with `MAX_UPLOAD_MB`. Uploading replaces the previous video and is only allowed while streaming is stopped. FFmpeg and ffprobe validate the actual video content before it is saved.

## Docker

Build and run with a persistent local volume:

```sh
docker build -t loopcast .
docker run --name loopcast -p 10000:10000 \
  -e DASHBOARD_PASSWORD='use-a-long-unique-password' \
  -e YOUTUBE_STREAM_KEY='your-youtube-stream-key' \
  -v loopcast-data:/data \
  loopcast
```

The stream key is only read by the backend from the environment, is never returned by an API, and is redacted from captured FFmpeg output. Do not put credentials in the Docker image or source control.

## Deploy on Render

1. Push this repository to GitHub and create a Render Blueprint from it, or create a **Docker Web Service** using this repository.
2. Select a **paid, always-on instance** (the included `render.yaml` uses the Standard paid plan). Free instances can sleep and are not suitable for 24/7 streaming.
3. Attach a persistent disk mounted at `/data`. The Blueprint provisions a 10 GB disk; when configuring manually, add a disk with mount path `/data` and enough space for your video. The app stores the upload in `/data/video`, so it survives deploys and restarts. Container filesystem outside the disk is ephemeral.
4. Set `DASHBOARD_PASSWORD` and `YOUTUBE_STREAM_KEY` in the Render service's environment settings as secret values. Never commit actual credentials.
5. Deploy and open the Render service URL. Sign in with the dashboard password, upload one video, then start the stream.

The service listens on Render's `PORT`, exposes `/health` for health checks, and includes the required FFmpeg binaries in its Docker image. Keep the paid service and disk active for the continuous stream. A Render restart or deploy interrupts the live broadcast; the controller restarts FFmpeg only while its Node process remains alive.

## API

All routes other than `/health` require HTTP Basic Authentication.

| Method | Route | Description |
| --- | --- | --- |
| `GET` | `/api/status` | Stream/process status, uptime, and saved video metadata |
| `POST` | `/api/upload` | Upload one `video` multipart field |
| `POST` | `/api/start` | Start the looping stream |
| `POST` | `/api/stop` | Stop FFmpeg cleanly |
| `POST` | `/api/restart` | Stop and start the stream |
| `GET` | `/api/logs` | Recent sanitized controller/FFmpeg logs |
| `GET` | `/health` | Unauthenticated service health check |

`FFMPEG_RESTART_DELAY_MS` controls automatic restart delay (default 10000; minimum 1000). Logs are bounded in memory and do not persist across service restarts.
