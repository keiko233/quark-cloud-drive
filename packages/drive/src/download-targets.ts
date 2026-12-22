import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
} from "node:fs";
import { posix } from "node:path";
import {
  type DownloadMountSpec,
  parseDownloadMountSpecs,
  QUARK_DOWNLOAD_DIRS,
  QUARK_DOWNLOADS_DIR,
} from "@quark/config";

/** Client-input validation failure mapped to HTTP 400 BAD_REQUEST. */
export class QuarkInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QuarkInputError";
  }
}

export function isQuarkInputError(error: unknown): error is QuarkInputError {
  return error instanceof QuarkInputError;
}

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const WIN32_FORBIDDEN_SEGMENT_CHARS = /[<>"|?*]/;
const WIN32_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export interface ResolveDownloadTargetOptions {
  /** Requested destination directory (relative subpath, mount-prefixed path, or allowlisted Unix path). */
  targetDir?: string;
  /** Default Windows Downloads directory reported by the Quark renderer. */
  defaultWineDir: string;
  /** Optional container Unix path corresponding to `defaultWineDir`. */
  defaultUnixDir?: string;
  /** Optional allowlisted extra mounts; defaults to parsed `QUARK_DOWNLOAD_DIRS`. */
  extraMounts?: readonly DownloadMountSpec[];
}

export interface ResolvedDownloadTarget {
  readonly mountAlias: string;
  readonly winePath: string;
  readonly unixPath: string | null;
}

function validateWin32Segment(segment: string, original: string): void {
  if (segment === "" || segment === "." || segment === "..") {
    throw new QuarkInputError(
      `Invalid targetDir "${original}": path traversal segments are not allowed`,
    );
  }
  if (segment.trim() !== segment || segment.endsWith(".")) {
    throw new QuarkInputError(
      `Invalid targetDir "${original}": directory names cannot start/end with spaces or end with a dot`,
    );
  }
  if (WIN32_FORBIDDEN_SEGMENT_CHARS.test(segment) || segment.includes(":")) {
    throw new QuarkInputError(
      `Invalid targetDir "${original}": directory segment "${segment}" contains invalid Windows characters`,
    );
  }
  const stem = segment.split(".")[0] ?? "";
  if (WIN32_RESERVED_DEVICE.test(stem)) {
    throw new QuarkInputError(
      `Invalid targetDir "${original}": "${segment}" is a reserved Windows device name`,
    );
  }
}

function joinWinePath(wineRoot: string, segments: readonly string[]): string {
  const normalizedRoot = wineRoot.replace(/\//g, "\\");
  if (segments.length === 0) {
    return /^[A-Za-z]:\\?$/.test(normalizedRoot)
      ? `${normalizedRoot.slice(0, 2)}\\`
      : normalizedRoot.replace(/\\+$/, "");
  }
  const trimmedRoot = normalizedRoot.replace(/\\+$/, "");
  return [trimmedRoot, ...segments].join("\\");
}

function ensureContainedUnixDirectory(
  unixRoot: string,
  segments: readonly string[],
  original: string,
): string {
  if (!existsSync(unixRoot)) {
    throw new QuarkInputError(
      `Configured download mount root "${unixRoot}" does not exist`,
    );
  }
  const canonicalRoot = realpathSync(unixRoot);
  const withinRoot = (candidate: string): boolean =>
    candidate === canonicalRoot || candidate.startsWith(`${canonicalRoot}/`);

  let current = canonicalRoot;
  for (const segment of segments) {
    const next = posix.join(current, segment);
    if (existsSync(next)) {
      const stat = lstatSync(next);
      const resolvedNext = realpathSync(next);
      if (!withinRoot(resolvedNext)) {
        throw new QuarkInputError(
          `Invalid targetDir "${original}": symlink escapes allowlisted root "${unixRoot}"`,
        );
      }
      if (!stat.isDirectory()) {
        // If `next` is a symlink to a directory inside `canonicalRoot`, check target stat.
        try {
          if (!lstatSync(resolvedNext).isDirectory()) {
            throw new QuarkInputError(
              `Invalid targetDir "${original}": "${segment}" already exists and is not a directory`,
            );
          }
        } catch (error) {
          if (error instanceof QuarkInputError) throw error;
          throw new QuarkInputError(
            `Invalid targetDir "${original}": cannot access "${segment}"`,
          );
        }
      }
      current = resolvedNext;
    } else {
      mkdirSync(next, { recursive: true });
      const resolvedCreated = realpathSync(next);
      if (!withinRoot(resolvedCreated)) {
        throw new QuarkInputError(
          `Invalid targetDir "${original}": resolved path escapes allowlisted root "${unixRoot}"`,
        );
      }
      current = resolvedCreated;
    }
  }

  return current;
}

/**
 * Resolve an optional `targetDir` against allowlisted download mounts and
 * return the safe Windows `savePath` to pass to Quark's download store.
 */
export function resolveDownloadTargetDir(
  options: ResolveDownloadTargetOptions,
): ResolvedDownloadTarget {
  const defaultUnixDir = (options.defaultUnixDir ?? QUARK_DOWNLOADS_DIR).trim();
  const extraMounts = options.extraMounts ??
    parseDownloadMountSpecs(QUARK_DOWNLOAD_DIRS);

  const rawInput = options.targetDir;
  if (rawInput === undefined || rawInput.trim() === "") {
    return {
      mountAlias: "downloads",
      winePath: options.defaultWineDir,
      unixPath: defaultUnixDir || null,
    };
  }

  const trimmed = rawInput.trim();
  if (CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new QuarkInputError("Invalid targetDir: control characters are not allowed");
  }

  const slashNormalized = trimmed.replace(/\\/g, "/");
  if (slashNormalized.startsWith("//") || /^[A-Za-z]:/.test(slashNormalized)) {
    throw new QuarkInputError(
      `Invalid targetDir "${trimmed}": raw Windows drive letters and UNC paths are not allowed; use a relative path or allowlisted mount alias`,
    );
  }

  let selectedAlias = "downloads";
  let selectedWineRoot = options.defaultWineDir;
  let selectedUnixRoot = defaultUnixDir || null;
  let relativeSegments: string[];

  if (slashNormalized.startsWith("/")) {
    const normalizedAbs = posix.normalize(slashNormalized).replace(/\/+$/, "") || "/";
    if (
      slashNormalized.split("/").some((seg) => seg === "..") ||
      normalizedAbs === "/"
    ) {
      throw new QuarkInputError(
        `Invalid targetDir "${trimmed}": path traversal is not allowed`,
      );
    }

    const candidates: Array<{
      alias: string;
      unixRoot: string;
      wineRoot: string;
    }> = [
      ...(defaultUnixDir
        ? [{
          alias: "downloads",
          unixRoot: posix.resolve(defaultUnixDir),
          wineRoot: options.defaultWineDir,
        }]
        : []),
      ...extraMounts.map((mount) => ({
        alias: mount.alias,
        unixRoot: mount.unixRoot,
        wineRoot: mount.wineRoot,
      })),
    ].sort((a, b) => b.unixRoot.length - a.unixRoot.length);

    const matched = candidates.find((candidate) =>
      normalizedAbs === candidate.unixRoot ||
      normalizedAbs.startsWith(`${candidate.unixRoot}/`)
    );
    if (!matched) {
      throw new QuarkInputError(
        `Invalid targetDir "${trimmed}": path is outside allowlisted download directories`,
      );
    }

    selectedAlias = matched.alias;
    selectedUnixRoot = matched.unixRoot;
    selectedWineRoot = matched.wineRoot;
    const suffix = normalizedAbs.slice(matched.unixRoot.length).replace(/^\/+/, "");
    relativeSegments = suffix === "" ? [] : suffix.split("/");
  } else {
    const cleaned = slashNormalized.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (cleaned === "" || cleaned === ".") {
      return {
        mountAlias: "downloads",
        winePath: options.defaultWineDir,
        unixPath: defaultUnixDir || null,
      };
    }

    const rawSegments = cleaned.split("/");
    if (rawSegments.some((seg) => seg === "" || seg === "." || seg === "..")) {
      throw new QuarkInputError(
        `Invalid targetDir "${trimmed}": empty or traversal path segments are not allowed`,
      );
    }

    const [first, ...rest] = rawSegments as [string, ...string[]];
    if (first.toLowerCase() === "downloads") {
      selectedAlias = "downloads";
      selectedWineRoot = options.defaultWineDir;
      selectedUnixRoot = defaultUnixDir || null;
      relativeSegments = rest;
    } else {
      const extra = extraMounts.find(
        (mount) => mount.alias.toLowerCase() === first.toLowerCase(),
      );
      if (extra) {
        selectedAlias = extra.alias;
        selectedWineRoot = extra.wineRoot;
        selectedUnixRoot = extra.unixRoot;
        relativeSegments = rest;
      } else {
        selectedAlias = "downloads";
        selectedWineRoot = options.defaultWineDir;
        selectedUnixRoot = defaultUnixDir || null;
        relativeSegments = rawSegments;
      }
    }
  }

  for (const segment of relativeSegments) {
    validateWin32Segment(segment, trimmed);
  }

  const unixPath = selectedUnixRoot
    ? ensureContainedUnixDirectory(selectedUnixRoot, relativeSegments, trimmed)
    : null;

  return {
    mountAlias: selectedAlias,
    winePath: joinWinePath(selectedWineRoot, relativeSegments),
    unixPath,
  };
}
