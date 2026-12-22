#!/usr/bin/env bun
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { commandExists, execReplace, runCommand } from "./lib/process.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

async function main(): Promise<void> {
  process.chdir(REPO_ROOT);

  if (!commandExists("bun")) {
    console.error("ERROR: bun is required for development");
    process.exit(1);
  }

  // The repository is bind-mounted in Compose while node_modules lives in a
  // named volume. Reconcile dependencies only when the lockfile changed.
  const lockHash = createHash("sha256")
    .update(readFileSync("bun.lock"))
    .digest("hex");
  const stamp = join("node_modules", ".quark-dev-lock");
  const installedHash = existsSync(stamp)
    ? readFileSync(stamp, "utf8").trim()
    : "";

  if (!existsSync("node_modules") || installedHash !== lockHash) {
    console.log(
      "--- Installing workspace dependencies (bun.lock changed) ---",
    );
    await runCommand(["bun", "install", "--frozen-lockfile"]);
    writeFileSync(stamp, `${lockHash}\n`);
  }

  console.log("--- Starting Bun dev supervisor ---");
  execReplace(process.execPath, ["dev"]);
}

if (import.meta.main) {
  await main();
}
