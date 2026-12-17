# Scripts

The scripts in this directory are TypeScript programs built with
[dax](https://github.com/dsherret/dax). Run them with Bun; do not call them
with a shell.

| Script | Purpose |
| --- | --- |
| `download-debs.ts` | Fetch and validate the Spark `.deb` packages used by the Docker build. |
| `prepare-wineprefix.ts` | Build the installer/VNC image and capture a reusable Wine prefix archive. |
| `run-quark.ts` | Container entrypoint: starts Xorg/Xvfb, VNC, and the Bun API. |
| `launch-quark.ts` | Manager-facing launcher: normalizes settings and execs Wine. |
| `dev-entrypoint.ts` | Development supervisor: refreshes dependencies when `bun.lock` changes, then runs `bun dev`. |
| `configure-quark-settings.ts` | Normalizes Quark's persisted settings for headless operation. |
| `optimize-spark-bottle.ts` | Build-time Spark bottle/asar size and memory optimizer. |

Common commands:

```bash
bun run download-debs
bun run prepare-wineprefix
```

`prepare-wineprefix.ts` uses `podman` when it is installed and falls back to
`sudo docker`. Override the command explicitly when needed:

```bash
CONTAINER_ENGINE="sudo podman" bun run prepare-wineprefix
CONTAINER_ENGINE="docker" bun run prepare-wineprefix
```

Environment overrides are documented in each script's constants, including
`DEB_DIR`, `DEEPIN_WINE8_URL`, `SPARK_QUARK_URL`, `IMAGE`, `CONTAINER`,
`VNC_PORT`, `OUT_DIR`, `TIMEOUT_SECONDS`, and `CONTAINER_ENGINE`.
