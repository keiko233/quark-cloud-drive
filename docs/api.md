# API Reference

The service exposes one JSON API over HTTP. The interactive reference is served
at `http://localhost:3000/`, and the raw OpenAPI document is available at
`/spec.json`. MCP clients connect to `http://localhost:3000/mcp` using
**Streamable HTTP**.

All examples assume the service is running at `http://localhost:3000`.

## Conventions

- Quark IDs (`fid`) are strings. The drive root is `fid=0`.
- Request and response bodies are JSON unless noted otherwise.
- Add `raw=true` to a GET query or `"raw": true` to a JSON body to include the
  untouched upstream Quark payload under `raw`.
- Business errors use the HTTP status codes from the API. A missing or expired
  Quark session returns `401 UNAUTHORIZED`; sign in again through
  `/login/qrcode`.
- MCP tools use the same field names as the REST API, take flat arguments, and
  return structured results.

## Endpoint overview

| Method | Path | Purpose | MCP tool |
| --- | --- | --- | --- |
| `GET` | `/login/qrcode` | Sign-in QR code as a PNG | `login_qr_code` |
| `GET` | `/login/status` | Check sign-in state | `login_status` |
| `GET` | `/account` | Used and total drive capacity | `get_account` |
| `GET` | `/files?fid=0` | List a folder | `list_files` |
| `GET` | `/files/info?fid=…` | Get one file or folder | `get_file` |
| `POST` | `/downloads` | Queue a local download | `start_download` |
| `GET` | `/downloads?taskId=…` | List or track local downloads | `list_downloads` |
| `PATCH` | `/downloads` | Pause, resume, or cancel local downloads | `control_downloads` |
| `GET` | `/cloud-tasks` | List cloud tasks and counts | `list_cloud_tasks` |
| `PATCH` | `/cloud-tasks` | Resume or delete cloud tasks | `control_cloud_tasks` |
| `POST` | `/share-imports` | Submit a share save | `save_share` |
| `GET` | `/share-imports?taskId=…` | Check a share save | `get_share_import` |
| `GET` | `/config` | Read idle-monitor settings | — |
| `PATCH` | `/config` | Update idle-monitor settings | — |
| `GET` | `/status` | Runtime status snapshot | — |
| `GET` | `/events` | Server-sent events | — |
| `GET` | `/manager/status` | Quark process status | — |
| `POST` | `/manager/start` | Start Quark | — |
| `POST` | `/manager/stop` | Stop Quark | — |
| `POST` | `/manager/restart` | Restart Quark | — |
| `POST` | `/manager/minimize` | Minimize the Quark window | — |
| `POST` | `/manager/restore` | Restore the Quark window | — |
| `GET` | `/manager/events` | Process event stream (SSE) | — |
| `GET` | `/healthz` | Health check | — |
| `GET` | `/history` | Recently recorded task history | — |
| `GET` | `/devtools` | Quark DevTools target picker | — |
| `GET` | `/vnc` | noVNC login window | — |
| `GET` | `/spec.json` | OpenAPI document | — |

## Sign-in and account

### QR code

Download the sign-in QR code as a PNG:

```bash
curl -o login.png http://localhost:3000/login/qrcode
```

Open the image in a browser and scan it with the Quark mobile app. The QR code
can expire; request a new one if needed.

### Login status

```bash
curl http://localhost:3000/login/status
```

```json
{ "loggedIn": true }
```

### Account capacity

```bash
curl http://localhost:3000/account
```

`capacity` is a compact display string such as `4.3T/6T`; `useCapacity` and
`totalCapacity` are byte counts when Quark reports them.

## Files

### List a folder

```bash
curl "http://localhost:3000/files?fid=0"
```

Each item contains `fid`, `name`, `dir`, `sizeBytes`, `size`, `type`,
`updatedAt`, and `updatedAtSeconds`. Use `fid` from this response for downloads
or further listing.

### Get one file or folder

```bash
curl "http://localhost:3000/files/info?fid=<fid>"
```

Returns `name`, `dir`, `dirFid` (parent folder), size, type, and modification
time.

## Local downloads

A **local download** copies a file or folder from Quark to the container's
Downloads directory, which is mounted at `./downloads` on the host.

### Start a download

```bash
curl -X POST http://localhost:3000/downloads \
  -H "Content-Type: application/json" \
  -d '{"fid":"<file-or-folder-fid>"}'
```

The response contains `taskId`, `name`, `dir`, and `directory`. Downloading a
folder queues its entire subtree.

### Track a download

```bash
curl "http://localhost:3000/downloads?taskId=<task-id>"
```

Omit `taskId` to list all local downloads. A file is only complete when
`status` is `finish`. Other states include `new`, `init`, `ready`, `running`,
`pause`, `cancel`, and `error`.

### Pause, resume, or cancel

```bash
curl -X PATCH http://localhost:3000/downloads \
  -H "Content-Type: application/json" \
  -d '{"taskIds":["<task-id>"],"operation":"pause"}'
```

`operation` is `pause`, `resume`, or `cancel`. `cancel` also removes the task
from the app's list; partial `.qkdownloading` files are cleaned up on a best
effort basis.

## Cloud tasks

Cloud tasks are Quark's own background tasks: offline downloads, cloud saves,
unzips, uploads, and similar operations. They are separate from local
downloads.

### List cloud tasks

```bash
curl "http://localhost:3000/cloud-tasks?status=running&size=20"
```

Optional query parameters:

| Parameter | Description |
| --- | --- |
| `status` | `all`, `todo`, `running`, `finish`, `fail`, or `pause` |
| `type` | Quark task type filter |
| `size` | Page size, 1–100 |
| `cursor` | Cursor returned by the previous page |

The response includes `tasks`, per-status `counts`, and `cursor`.

### Resume or delete cloud tasks

```bash
curl -X PATCH http://localhost:3000/cloud-tasks \
  -H "Content-Type: application/json" \
  -d '{"taskIds":["<task-id>"],"operation":"resume"}'
```

`operation` is `resume` (which also retries failed tasks) or `delete`.

## Share saves

### Submit a share

```bash
curl -X POST http://localhost:3000/share-imports \
  -H "Content-Type: application/json" \
  -d '{"url":"https://pan.quark.cn/s/<share-id>","passcode":"1234","toFid":"0"}'
```

- `url` accepts a `https://pan.quark.cn/s/<id>` URL or a bare share ID.
- `passcode` is optional.
- `toFid` is optional. It defaults to Quark's `来自：分享` folder; use `"0"`
  for the drive root.

The response has `status: "submitted"` and a `taskId`. Submission does not mean
the files are already saved.

### Check a share save

```bash
curl "http://localhost:3000/share-imports?taskId=<task-id>"
```

If the previous response returned `nextRetryIndex`, pass it as `retryIndex`:

```bash
curl "http://localhost:3000/share-imports?taskId=<task-id>&retryIndex=<next-retry-index>"
```

Only `status: "completed"` confirms the save. `savedFids` contains IDs reported
by Quark and may be empty. Do not resubmit the share just to check progress.

## Runtime and process control

### Runtime status

```bash
curl http://localhost:3000/status
```

Includes process state, login state, running cloud-task count, operation queue,
health score, idle timing, and the monitor's last decision.

### Idle settings

```bash
curl http://localhost:3000/config
curl -X PATCH http://localhost:3000/config \
  -H "Content-Type: application/json" \
  -d '{"minimizeAfterMs":120000,"stopAfterMs":300000}'
```

### Quark process

```bash
curl http://localhost:3000/manager/status
curl -X POST http://localhost:3000/manager/restart
```

The process controls are HTTP-only and intentionally not exposed as MCP tools.

### Events

`GET /events` and `GET /manager/events` are server-sent event streams for
queue, process, monitor, and operation updates.

### Diagnostics

- `GET /history` returns the latest 50 recorded tasks.
- `GET /devtools` lists Quark's DevTools targets for debugging.
- `GET /vnc` opens the full Quark window through noVNC.

## Migration from v1

- Replace `POST /download-file` and MCP `download_file` with `POST /downloads`
  and `start_download`. The URL-only GET and `download_urls` were removed.
  Downloads use the configured server mount; `toDir` is no longer an argument.
- Replace `/download-task` with `/downloads`, `/task-list` with
  `/cloud-tasks`, and `/import-share-link` with `/share-imports`.
- Replace `/list-file`, `/file-info`, `/user-info`, `/login-status`, and
  `/login-qrcode` with their v2 paths above. `/status` includes queue status.
- Process controls remain available over HTTP at
  `/manager/{status,start,stop,restart,minimize,restore,events}`. MCP only
  exposes sign-in and drive tools. The separate HTTP manager transport and the
  `QUARK_MANAGER_MODE` / `QUARK_MANAGER_URL` settings were removed.
