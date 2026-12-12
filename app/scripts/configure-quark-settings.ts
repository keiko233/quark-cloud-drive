/**
 * Keep settings that are required by the containerized Quark instance
 * deterministic across fresh and existing wine-data volumes.
 *
 * Beyond pinning the mounted Downloads folder and disabling the desktop
 * floating widget, this disables background timers, notifications, clipboard
 * watchers, Explorer shell hooks, and URI scheme handlers that waste resident
 * memory and CPU inside a headless Wine container. Unknown user settings are
 * preserved.
 */

import { readFile, writeFile } from "node:fs/promises";

export const DEFAULT_QUARK_DOWNLOAD_PATH = "C:\\users\\wineuser\\Downloads";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function applyBooleanOverrides(
  target: Record<string, unknown>,
  overrides: Record<string, boolean>,
): boolean {
  let changed = false;
  for (const [key, expected] of Object.entries(overrides)) {
    if (target[key] !== expected) {
      target[key] = expected;
      changed = true;
    }
  }
  return changed;
}

export function normalizeQuarkPreference(
  input: Record<string, unknown>,
  downloadPath = DEFAULT_QUARK_DOWNLOAD_PATH,
): { preference: Record<string, unknown>; changed: boolean } {
  const preference: Record<string, unknown> = { ...input };
  const globalSetting: Record<string, unknown> = isRecord(
    preference["global:setting"],
  )
    ? { ...preference["global:setting"] }
    : {};
  const downloadPosition: Record<string, unknown> = isRecord(
    globalSetting.downloadPosition,
  )
    ? { ...globalSetting.downloadPosition }
    : {};
  const permissionSwitch: Record<string, unknown> = isRecord(
    globalSetting.permissionSwitch,
  )
    ? { ...globalSetting.permissionSwitch }
    : {};
  const menuSwitch: Record<string, unknown> = isRecord(globalSetting.menuSwitch)
    ? { ...globalSetting.menuSwitch }
    : {};
  const registerUriSchemeSwitch: Record<string, unknown> = isRecord(
    globalSetting.registerUriSchemeSwitch,
  )
    ? { ...globalSetting.registerUriSchemeSwitch }
    : {};

  let changed = !isRecord(preference["global:setting"]) ||
    !isRecord(globalSetting.downloadPosition) ||
    !isRecord(globalSetting.permissionSwitch) ||
    !isRecord(globalSetting.menuSwitch) ||
    !isRecord(globalSetting.registerUriSchemeSwitch);

  if (downloadPosition.where !== downloadPath) {
    downloadPosition.where = downloadPath;
    changed = true;
  }
  if (downloadPosition.enable !== true) {
    downloadPosition.enable = true;
    changed = true;
  }

  if (globalSetting.clipboardForDownloadEnable !== false) {
    globalSetting.clipboardForDownloadEnable = false;
    changed = true;
  }

  if (
    applyBooleanOverrides(permissionSwitch, {
      floatingWinEnable: false,
      notificationEnable: false,
      autoLaunchEnable: false,
      setToMyComputerEnable: false,
      enableRestoreServe: false,
    })
  ) {
    changed = true;
  }

  if (
    applyBooleanOverrides(menuSwitch, {
      autoBackupEnable: false,
      toPhoneEnable: false,
      uploadEnable: false,
      pdfConvertEnable: false,
      officeConvertEnable: false,
      picConvertEnable: false,
      noteConvertEnable: false,
    })
  ) {
    changed = true;
  }

  if (
    applyBooleanOverrides(registerUriSchemeSwitch, {
      http: false,
      magnet: false,
      torrent: false,
    })
  ) {
    changed = true;
  }

  globalSetting.downloadPosition = downloadPosition;
  globalSetting.permissionSwitch = permissionSwitch;
  globalSetting.menuSwitch = menuSwitch;
  globalSetting.registerUriSchemeSwitch = registerUriSchemeSwitch;
  preference["global:setting"] = globalSetting;

  return { preference, changed };
}

async function main(): Promise<void> {
  const dataDir = process.argv[2];
  if (!dataDir) {
    console.error("usage: configure-quark-settings.ts <quark-data-dir>");
    process.exit(2);
  }

  const preferencePath = `${dataDir}/preference.json`;
  let current: Record<string, unknown>;
  try {
    current = JSON.parse(await readFile(preferencePath, "utf8"));
    if (!isRecord(current)) throw new Error("root value is not an object");
  } catch (error) {
    if (!isNotFound(error)) {
      throw new Error(`cannot read or parse ${preferencePath}: ${error}`);
    }
    current = {};
  }

  const { preference, changed } = normalizeQuarkPreference(current);
  if (!changed) {
    console.log(`Quark settings already normalized: ${preferencePath}`);
    return;
  }

  await writeFile(
    preferencePath,
    `${JSON.stringify(preference, null, "\t")}\n`,
  );
  console.log(`Normalized Quark settings: ${preferencePath}`);
}

if (import.meta.main) {
  await main();
}
