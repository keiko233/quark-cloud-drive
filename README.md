# Quark Cloud Drive (夸克网盘) in Docker — REST API & MCP Server

**English** | [简体中文](README.zh-CN.md)

[![Build](https://github.com/keiko233/quark-cloud-drive/actions/workflows/app.yml/badge.svg?branch=main)](https://github.com/keiko233/quark-cloud-drive/actions/workflows/app.yml)
[![Docker image](https://img.shields.io/badge/ghcr.io-keiko233%2Fquark--cloud--drive-2496ED?logo=docker&logoColor=white)](https://github.com/keiko233/quark-cloud-drive/pkgs/container/quark-cloud-drive)
[![Platform](https://img.shields.io/badge/platform-linux%2Famd64-555)](#requirements)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-8A2BE2)](https://modelcontextprotocol.io)

**Quark Cloud Drive in a box.** This project runs the Quark desktop
client inside a Docker container and exposes it through a clean **REST/OpenAPI
API** and an **MCP server**. Browse your drive, mint external HTTP Range
streaming links, download files and folders to your server, manage cloud tasks,
and save share links — from a script, an API client, or an AI assistant.

No desktop, no GPU, and no browser window required. The Quark client sleeps
when idle and wakes automatically when you send a request.

## Features

- **One-command Docker deployment** — runs on any x86_64 Linux host, NAS, VM, or home server.
- **QR sign-in** — scan once with the Quark mobile app; you never give this project your account credentials.
- **REST + OpenAPI** — every operation is a simple JSON endpoint with interactive documentation.
- **MCP server** — connect Claude Code, Cursor, or any MCP-compatible client to `http://<host>:3000/mcp`.
- **Zero-disk streaming links** — mint signed `/dl/<token>/<filename>` URLs with full `206 Range` support for browsers, `aria2c`, `curl`, and media players (`VLC`, `IINA`, `PotPlayer`) while Quark sleeps in the background.
- **Local downloads with multi-mount routing** — download any file or folder to `./downloads` (or allowlisted `targetDir` subpaths and extra mounted drives), with pause, resume, and cancel.
- **Cloud task control** — list, resume, or delete Quark offline downloads, cloud saves, and other tasks.
- **Share saves** — save `pan.quark.cn` share links into your drive, with optional passcode and destination folder.
- **Low idle footprint** — about 60–80 MiB of memory while idle; REST, MCP, and active `/dl` streams stay online and wake the client only when needed.
- **Persistent session** — the login session, settings, and task history survive container restarts.

## Quick start

### Requirements

- Docker Engine 24+ with Docker Compose v2 (`docker compose version`), or Podman 4+ with a Compose provider
- An **x86_64 / amd64** host — the image targets `linux/amd64`. ARM hosts can run it through emulation, but performance is not guaranteed
- Linux x86_64 is recommended. Docker Desktop on Windows or macOS works through its Linux VM; Apple Silicon uses amd64 emulation
- At least 1 GB RAM and 2 GB free disk space
- A Quark account and the Quark mobile app for QR sign-in

### 1. Start the container

Create a folder, download only the Compose file, and start the service:

```bash
mkdir quark-cloud-drive
cd quark-cloud-drive
curl -fL -O https://raw.githubusercontent.com/keiko233/quark-cloud-drive/main/docker-compose.yaml
docker compose up -d
```

The Compose file pulls the prebuilt image from GHCR automatically; you do not
need to clone the repository or download the source code.

Podman users can run the same Compose file with `podman compose` (or
`podman-compose`); the image is OCI-compatible. For source builds, see
[docs/architecture.md](docs/architecture.md#development-and-checks).

If your Compose version does not pull automatically, run `docker compose pull`
before starting it.

On Windows, open the link in a browser and save the file as
`docker-compose.yaml`, then run `docker compose up -d` in that folder.

Prefer building the image yourself? See
[docs/architecture.md](docs/architecture.md#development-and-checks) for the
extra build prerequisites.

Check that it is running:

```bash
curl http://localhost:3000/healthz
# {"ok":true}
```

### 2. Sign in with the Quark app

1. Open <http://localhost:3000/login/qrcode> in a browser.
2. Scan the QR code with the Quark mobile app and confirm the login.
3. Open <http://localhost:3000/login/status>. `{"loggedIn":true}` means you are ready.

If the QR page is not convenient, open <http://localhost:3000/vnc> to use the
full Quark client window instead.

You only need to do this once. The session is stored in `./wine-data-spark`, so
keep that folder when updating or moving the container.

### 3. Use it

| What | Where |
| --- | --- |
| Interactive API docs | <http://localhost:3000/> |
| OpenAPI spec | <http://localhost:3000/spec.json> |
| MCP endpoint | <http://localhost:3000/mcp> |
| noVNC login window | <http://localhost:3000/vnc> |

> This is an API/MCP gateway, not a full web drive interface. Use the API docs,
> your own scripts, or an MCP client to work with your drive.

## Use with AI assistants (MCP)

The MCP server uses **Streamable HTTP**. Point any MCP-compatible client at:

```
http://<server-ip>:3000/mcp
```

Example client configuration:

```json
{
  "mcpServers": {
    "quark-cloud-drive": {
      "type": "http",
      "url": "http://localhost:3000/mcp"
    }
  }
}
```

With Claude Code:

```bash
claude mcp add --transport http quark-cloud-drive http://localhost:3000/mcp
```

Then ask your assistant things like:

- “List the files in my Quark drive.”
- “Give me a direct streaming link for `demo.mp4`.”
- “Download the folder `Movies` into `movies/2026` on the server.”
- “Save this share link to my drive: `https://pan.quark.cn/s/...`”
- “Which cloud tasks are still running?”

### Available MCP tools

| Tool | What it does |
| --- | --- |
| `login_qr_code` | Get a QR code image for sign-in |
| `login_status` | Check whether the Quark session is signed in |
| `get_account` | Show used and total drive capacity |
| `list_files` | List a folder (`fid=0` is the root) |
| `get_file` | Get information about one file or folder |
| `create_download_link` | Mint a short-lived signed zero-disk HTTP Range streaming link for a file |
| `start_download` | Download a file or folder to the server's Downloads directory or an allowlisted `targetDir` |
| `list_downloads` | Check local download progress and paths |
| `control_downloads` | Pause, resume, or cancel local downloads |
| `list_cloud_tasks` | List Quark cloud tasks with status counts |
| `control_cloud_tasks` | Resume or delete cloud tasks |
| `save_share` | Save a Quark share link into your drive |
| `get_share_import` | Check whether a share save has completed |

## Common tasks (REST)

All examples assume the service is at `http://localhost:3000`. The root folder
is `fid=0`.

List files in the root folder:

```bash
curl "http://localhost:3000/files?fid=0"
```

Check account capacity:

```bash
curl http://localhost:3000/account
```

Mint an external streaming link (works with browsers, `aria2c`, `curl`, and `VLC` without `412` errors):

```bash
curl -X POST http://localhost:3000/downloads/links \
  -H "Content-Type: application/json" \
  -d '{"fid":"<file-fid>"}'
```

Download a file or folder to the server (with optional `targetDir`):

```bash
curl -X POST http://localhost:3000/downloads \
  -H "Content-Type: application/json" \
  -d '{"fid":"<file-or-folder-fid>","targetDir":"movies/2026"}'
```

Check download progress:

```bash
curl "http://localhost:3000/downloads?taskId=<task-id>"
```

List running cloud tasks:

```bash
curl "http://localhost:3000/cloud-tasks?status=running"
```

Save a share link:

```bash
curl -X POST http://localhost:3000/share-imports \
  -H "Content-Type: application/json" \
  -d '{"url":"https://pan.quark.cn/s/...","passcode":"1234"}'
```

For the complete endpoint list, request/response fields, and the v1 migration
guide, see [docs/api.md](docs/api.md).

## Files and data

| Location | Contents |
| --- | --- |
| `./downloads` | Default directory for local server downloads; mount additional folders via `QUARK_DOWNLOAD_DIRS` if needed |
| `./wine-data-spark` | Quark login session and client settings — keep this to stay signed in |
| `app-data` Docker volume | API settings, task history, and persisted link-signing secret (`kv.sqlite3`) |

A local download is finished only when its status is `finish`. Downloading a
folder queues the whole folder tree, including all subfolders.

## Configuration

The defaults work for most users. To customise them:

```bash
cp .env.example .env
# edit .env, then apply the changes
docker compose up -d
```

| Variable | Default | Description |
| --- | --- | --- |
| `SERVER_PORT` | `3000` | Port for the API, MCP, OpenAPI docs, `/dl` streams, and noVNC |
| `PUBLIC_BASE_URL` | *(auto)* | External base origin for `/dl/<token>/<filename>` URLs |
| `QUARK_LINK_TTL_SECONDS` | `3600` | Default lifetime in seconds for signed streaming download links |
| `QUARK_DOWNLOAD_DIRS` | *(empty)* | Extra allowlisted download mounts mapped to Wine drives (e.g. `media=/media`) |
| `DOCKER_MEMORY` | `768m` | Container memory limit |
| `DOCKER_CPUS` | `2.0` | Container CPU limit |
| `DOCKER_SHM_SIZE` | `256m` | Shared memory size used by the Quark client |
| `QUARK_AUTOSTART` | `true` | Start the Quark client with the container |
| `CLIENT_IDLE_MINIMIZE_AFTER_MS` | `120000` | Minimise Quark after 2 minutes idle |
| `CLIENT_IDLE_STOP_AFTER_MS` | `300000` | Stop Quark after 5 minutes idle |
| `LOG_LEVEL` | `info` | Log verbosity (`debug`, `info`, `warn`, `error`) |
| `ENABLE_HW_GPU` | `0` | Build-time only: enable optional hardware GPU support |
| `QUARK_DISPLAY` | `xvfb` | Display backend; use `xorg` with `ENABLE_HW_GPU=1` for GPU acceleration |

The full list is documented in [`.env.example`](.env.example). Hardware GPU
support is optional and only useful on hosts with a compatible `/dev/dri`
device; see [docs/architecture.md](docs/architecture.md#resource-footprint-and-gpu-opt-in).

## Maintenance

Update to the latest image:

```bash
docker compose pull
docker compose up -d
```

View logs:

```bash
docker compose logs -f
```

Stop the service:

```bash
docker compose down
```

Back up your login session and history by copying `./wine-data-spark` and the
`app-data` volume. To reset the login, stop the container, remove
`./wine-data-spark`, and start it again — you will need to scan a new QR code.

Change the web port by setting `SERVER_PORT=8080` in `.env`, then run
`docker compose up -d` and open <http://localhost:8080>.

## Troubleshooting

- **The first request after a while is slow.** This is normal: Quark sleeps when
  idle. The request wakes it automatically, which can take a few seconds.
- **The QR code has expired.** Reload <http://localhost:3000/login/qrcode>.
- **I was signed out after an update.** Make sure `./wine-data-spark` was not
  deleted or moved.
- **Port 3000 is already in use.** Change `SERVER_PORT` in `.env`.
- **`exec format error` or very slow startup on a NAS.** The image is built for
  `linux/amd64`; use an x86_64 host or enable amd64 emulation.
- **Downloads do not appear.** A transfer only writes its final files when its
  status becomes `finish`. Large folders can take a while.
- **I need the login window.** Open <http://localhost:3000/vnc>.

## Security

- **This service has no built-in authentication.** Do not expose port 3000
  directly to the public internet. Use a trusted LAN, a VPN such as Tailscale or
  WireGuard, or a reverse proxy with authentication. Signed `/dl/<token>/<filename>`
  links carry their own expiration token and never expose your Quark cookies.
- `./wine-data-spark` contains your Quark login session. Treat it like a
  secret and do not share it.
- One container runs one Quark account. For multiple accounts, run separate
  containers with different `SERVER_PORT` values and data directories.
- This is an unofficial community project, not affiliated with Quark or
  Alibaba. Use it in accordance with Quark's terms of service.

## Development

Architecture, resource details, and development commands live in
[docs/architecture.md](docs/architecture.md). The short version:

```bash
bun install --frozen-lockfile
bun run check
bun run test
```

## Documentation

- [API reference](docs/api.md) — endpoints, workflows, and v1 migration
- [Architecture and development](docs/architecture.md)
- [简体中文 README](README.zh-CN.md)
