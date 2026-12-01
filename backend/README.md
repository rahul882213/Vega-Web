# Vega Web Standalone Backend

Standalone Node.js Express backend replacing the deleted Netlify serverless backend for `Vega-Web`.

## Endpoints

- `GET /api/health` (and `GET /health`): Health status, uptime, and FFmpeg/FFprobe availability.
- `POST /api/proxy` (and `POST /api/edge-proxy`): Full HTTP/2 + HTTP/1.1 provider proxy with custom headers, cookies, redirect control, and base64 payloads.
- `GET /api/base-url`: Dynamic provider domain resolution (`Zenda-Cross/vega-providers`, `punisher-303/providers`, and live portal mirror checks).
- `POST /api/crypto/digest`: Hash digest helper (`MD5`, `SHA-1`, `SHA-256`, `SHA-384`, `SHA-512`).
- `GET /api/stream-proxy`: Byte-range (`206`) media streaming, HTTP/2 CDN proxy, subtitle proxy, and HLS `.m3u8` manifest rewriter.
- `GET /api/probe-stream`: Media stream metadata probe (`ffprobe`).
- `GET /api/subtitle-extract`: Embedded subtitle extraction to WebVTT (`ffmpeg`).
- `GET /api/transcode-stream`: Live FFmpeg remux (`hw`) and software transcode (`sw`) for MKV/HEVC/AC3/EAC3 playback.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | HTTP port to bind (`0.0.0.0`). |
| `NODE_ENV` | `production` | Runtime environment mode. |
| `ALLOWED_ORIGINS` | `*` | Comma-separated CORS origins (set to `https://rahul882213.github.io` in production, or `*`). |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Upstream HTTP request timeout in ms. |
| `MODFLIX_TTL_MS` | `3600000` | Provider base-url cache TTL in ms. |

## Local Run

```bash
cd backend
npm install
npm start
```

## Deployment Options

### Option 1: Northflank (Recommended — Buildpack or Docker)
- **Root Full-Stack Buildpack (frontend + backend together)**:
  1. Connect `rahul882213/Vega-Web` (`main` branch) in Northflank with Buildpack build type and root directory `/`.
  2. Northflank detects `Procfile` (`web: npm start`), `package.json`, and `package-lock.json`, runs `npm ci` + `npm run build`, and starts `server.ts`.
  3. Set environment variables: `NODE_ENV=production` and `ALLOWED_ORIGINS=*` (or your frontend origin).
  4. Set Health Check path to `/api/health` on the service HTTP port (`PORT` injected automatically by Northflank).
- **Standalone Backend with FFmpeg/FFprobe (`backend/Dockerfile`)**:
  1. If you need server-side MKV/HEVC transcoding (`/api/transcode-stream`) and embedded subtitle extraction (`/api/subtitle-extract`), deploy using Dockerfile path `/backend/Dockerfile`.

### Option 2: Railway (`backend/railway.json` included)
1. Create a new Railway service from `rahul882213/Vega-Web` and set **Root Directory** to `backend` (`backend/railway.json` configures Docker + `/api/health`).
2. Set `ALLOWED_ORIGINS=*` (and `NODE_ENV=production`).
3. Verify `GET https://<your-backend-url>/api/health` returns `{"ok":true,...}` and `POST /api/proxy` returns JSON.

### Option 3: Render (Docker — includes FFmpeg/FFprobe)
1. Connect `rahul882213/Vega-Web` (`main` branch) in Render with **Runtime: Docker** and **Dockerfile Path** `backend/Dockerfile`.
2. Set **Health Check Path** to `/api/health`, `NODE_ENV=production`, and `ALLOWED_ORIGINS=*`.

### Connect to GitHub Pages Frontend
- Option A (Build default): Set `VITE_REMOTE_BACKEND_URL=https://<your-northflank-url>` before running `npm run build` and publishing `dist/` to `gh-pages` (or save your backend URL in Settings before clicking **Create & Push Repo**).
- Option B (Runtime Settings): Open your GitHub Pages site -> **Settings -> API & Stream Backend -> Remote Proxy Server**, paste `https://<your-northflank-url>`, click **Save**, then click **Test**.
