import { m } from "../paraglide/messages";
import { getLocale } from "../paraglide/runtime";

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "-";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** idx;
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

export function formatSpeed(bytesPerSec: number | null | undefined): string {
  if (!bytesPerSec || bytesPerSec <= 0) return "0 B/s";
  return `${formatBytes(bytesPerSec)}/s`;
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || ms < 0) return "-";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return m.time_seconds({ count: totalSec });
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min < 60) {
    return sec > 0
      ? m.time_minutes_seconds({ min, sec })
      : m.time_minutes({ count: min });
  }
  const hr = Math.floor(min / 60);
  const remMin = min % 60;
  return remMin > 0
    ? m.time_hours_minutes({ hr, min: remMin })
    : m.time_hours({ count: hr });
}

export function formatTimestamp(epochMs: number | null | undefined): string {
  if (!epochMs) return "-";
  return new Intl.DateTimeFormat(getLocale(), {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(new Date(epochMs));
}

export function formatRelativeTime(epochMs: number | null | undefined): string {
  if (!epochMs) return "-";
  const diff = Date.now() - epochMs;
  if (diff < 5_000) return m.time_just_now();
  if (diff < 60_000) return m.time_seconds_ago({ count: Math.floor(diff / 1000) });
  if (diff < 3_600_000) return m.time_minutes_ago({ count: Math.floor(diff / 60_000) });
  if (diff < 86_400_000) return m.time_hours_ago({ count: Math.floor(diff / 3_600_000) });
  return formatTimestamp(epochMs);
}

export function formatEta(
  sizeBytes: number | null,
  transferredBytes: number | null,
  speedBytesPerSec: number,
): string {
  if (!sizeBytes || !transferredBytes || speedBytesPerSec <= 0) return "-";
  const remain = sizeBytes - transferredBytes;
  if (remain <= 0) return m.time_done();
  return formatDuration((remain / speedBytesPerSec) * 1000);
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const el = document.createElement("textarea");
      el.value = text;
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
      el.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(el);
      return ok;
    } catch {
      return false;
    }
  }
}

export function getCloudTaskTypeLabel(taskTypeName: string): string {
  switch (taskTypeName) {
    case "upload":
      return m.cloud_type_upload();
    case "download":
      return m.cloud_type_download();
    case "offline":
      return m.cloud_type_offline();
    case "backup":
      return m.cloud_type_backup();
    case "unzip":
      return m.cloud_type_unzip();
    case "offline_download":
      return m.cloud_type_offline_download();
    case "cloud_save":
      return m.cloud_type_cloud_save();
    case "speedup_download":
      return m.cloud_type_speedup_download();
    case "browser_download":
      return m.cloud_type_browser_download();
    case "abnormal_download":
      return m.cloud_type_abnormal_download();
    case "device_upload":
      return m.cloud_type_device_upload();
    default:
      return taskTypeName;
  }
}
