# Architecture and Development

## Architecture

The separation follows [NapCat's core/adapter design](https://github.com/NapNeko/NapCatQQ/blob/main/packages/napcat-adapter/index.ts):
one set of drive capabilities serves both external protocols.

```mermaid
flowchart LR
    REST["REST / OpenAPI"] --> Service["Shared handlers + session policy"]
    MCP["MCP"] --> Service
    Service --> Drive["Drive actions"]
    Drive --> API["Quark JSON API"]
    Drive --> Native["Quark native downloader"]
    Service --> Session["Lightweight native CDP session"]
    Session --> Quark["Wine / Electron on Xvfb"]
    API -. authenticated renderer transport .- Quark
    Native -. native store calls .- Quark
    Manager["Local process manager"] --> Quark
    Service --> Manager
```

- [Drive API](../packages/drive/src/api) builds and parses Quark's API calls
  against a transport interface. The
  [renderer adapter](../packages/drive/src/browser/renderer-http.ts) uses
  Quark's existing network stack and cookies over a lightweight Bun `WebSocket`
  [CDP client](../packages/drive/src/browser/cdp-client.ts) without loading
  Playwright or enabling heavy DevTools inspector domains. Native transfers
  call the download store directly. Neither path clicks through the UI.
- [Service](../packages/service/src) owns sign-in, session attachment, the idle
  policy, on-demand `x11vnc` lifecycle, and the REST and MCP adapters. Both
  adapters call the same handlers.
- [Manager](../packages/manager/src) runs in the same Bun process
  (`bun --smol`). It serializes Wine lifecycle and window operations. The
  diagnostic CDP proxy supports DevTools; normal service requests attach to
  Quark's internal CDP port.

## Project layout

| Path | Responsibility |
| --- | --- |
| `app/` | Entry point, Dockerfile, and Quark launch scripts |
| `packages/contract/` | oRPC contracts and Zod schemas |
| `packages/config/` | Environment parsing and the shared logger |
| `packages/drive/` | Quark session, JSON API, native downloads, share saves |
| `packages/service/` | REST/OpenAPI, MCP, noVNC, policy, and composition |
| `packages/manager/` | Wine/Electron lifecycle and CDP proxy |

## Resource footprint and GPU opt-in

- **Idle sleep**: By default, Quark minimizes after 2 minutes of inactivity
  (`CLIENT_IDLE_MINIMIZE_AFTER_MS=120000`) and stops Wine/Electron after 5
  minutes (`CLIENT_IDLE_STOP_AFTER_MS=300000`), dropping idle container memory
  to ~60–80 MiB (`Xvfb` + `bun --smol`) while keeping REST/MCP online and
  auto-waking on the next drive request. Explicit `CLIENT_IDLE_*` environment
  variables reconcile onto persisted SQLite config on container startup, and
  `GET/PATCH /config` adjusts them live.
- **Active memory**: Compose defaults to `DOCKER_MEMORY=768m`,
  `DOCKER_SHM_SIZE=256m`, and `BUN_JSC_FORCE_RAM_SIZE=268435456`.
- **Hardware GPU acceleration (optional)**: The default image omits Xorg, Mesa
  DRI, and VAAPI drivers to keep the image compact. To build with hardware
  rendering support, set `ENABLE_HW_GPU=1` at build time, set
  `QUARK_DISPLAY=xorg`, and mount `/dev/dri` via a Compose override.

Idle shutdown leaves the API running. An explicit `POST /manager/stop` keeps
Quark stopped until `/manager/start` or `/manager/restart`. Active local
downloads and cloud tasks prevent idle sleep. `QUARK_AUTOSTART=false` disables
startup at boot while allowing drive requests to wake the client on demand.

## Development and checks

```bash
bun run download-debs             # first build only: fetch the Spark packages
docker compose -f docker-compose.yaml -f compose.build.yaml up -d --build
bun install --frozen-lockfile
bun run check
bun run test
```

The local scripts under `app/scripts/` are written in TypeScript with
[dax](https://github.com/dsherret/dax), so they run through Bun and share the
same cross-platform command helpers instead of Bash.

Podman is supported for local builds: `prepare-wineprefix.ts` uses `podman`
when it is installed, otherwise `sudo docker`. Set
`CONTAINER_ENGINE="sudo podman"` for rootful Podman, or use
`podman compose`/`podman-compose` in place of `docker compose`.

Use `compose.dev.yaml` instead of `compose.build.yaml` for the development
overlay:

```bash
docker compose -f docker-compose.yaml -f compose.dev.yaml up --build
```

The dev container watches the Bun service and reattaches to an already-running
Quark client after reload. Tests cover HTTP and MCP routing, share task
confirmation, and the native download interface with a simulated client.

With a running, signed-in Quark client, run `bun run test:e2e` to check file
queries and verify an actual download lands on disk. The download test queues a
small account file and removes the downloaded test artifact. Set
`QUARK_API_URL`, `QUARK_E2E_CDP_URL` (default `http://127.0.0.1:9223`), and
`QUARK_DOWNLOADS_HOST_DIR` when using a different development port or mount. To
test a real share save, also provide `QUARK_E2E_SHARE_URL` and
`QUARK_E2E_SHARE_TO_FID` for a test folder. This check leaves the imported files
in that folder for inspection.

See [API reference](api.md) for the complete REST and MCP surface.
