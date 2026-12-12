import { expect, test } from "bun:test";
import {
  DEFAULT_QUARK_DOWNLOAD_PATH,
  normalizeQuarkPreference,
} from "./configure-quark-settings.ts";

test("normalizeQuarkPreference disables background switches and preserves user fields", () => {
  const first = normalizeQuarkPreference({
    customRootField: "keep-me",
    "global:setting": {
      customNestedField: 42,
      clipboardForDownloadEnable: true,
      permissionSwitch: {
        floatingWinEnable: true,
        notificationEnable: true,
      },
    },
  });

  expect(first.changed).toBe(true);
  expect(first.preference.customRootField).toBe("keep-me");
  const globalSetting = first.preference["global:setting"] as Record<
    string,
    unknown
  >;
  expect(globalSetting.customNestedField).toBe(42);
  expect(globalSetting.clipboardForDownloadEnable).toBe(false);
  expect(globalSetting.downloadPosition).toEqual({
    where: DEFAULT_QUARK_DOWNLOAD_PATH,
    enable: true,
  });
  expect(globalSetting.permissionSwitch).toEqual({
    floatingWinEnable: false,
    notificationEnable: false,
    autoLaunchEnable: false,
    setToMyComputerEnable: false,
    enableRestoreServe: false,
  });
  expect(globalSetting.registerUriSchemeSwitch).toEqual({
    http: false,
    magnet: false,
    torrent: false,
  });

  const second = normalizeQuarkPreference(first.preference);
  expect(second.changed).toBe(false);
});
