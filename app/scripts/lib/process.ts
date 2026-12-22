interface ExecveProcess {
  execve?: (
    file: string,
    args?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => never;
}

export interface RunCommandOptions {
  quiet?: boolean;
  noThrow?: boolean;
  timeoutMs?: number;
  capture?: boolean;
}

export interface RunCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Check whether an executable exists on PATH using Bun's native lookup. */
export function commandExists(name: string): boolean {
  return Bun.which(name) !== null;
}

/**
 * Run a child command with Bun.spawn (replacing `dax`). Inherits stdio by
 * default; pass `quiet: true` to discard output, `capture: true` to collect
 * stdout/stderr strings, `noThrow: true` to return non-zero exit codes, and
 * `timeoutMs` to kill long-running commands with exit code 124.
 */
export async function runCommand(
  cmd: readonly string[],
  options: RunCommandOptions = {},
): Promise<RunCommandResult> {
  const stdoutMode = options.capture
    ? "pipe"
    : options.quiet
    ? "ignore"
    : "inherit";
  const stderrMode = options.capture
    ? "pipe"
    : options.quiet
    ? "ignore"
    : "inherit";

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...cmd], {
      stdin: "ignore",
      stdout: stdoutMode,
      stderr: stderrMode,
    });
  } catch (error) {
    if (options.noThrow) {
      return {
        code: 127,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      };
    }
    throw error;
  }

  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (options.timeoutMs && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill();
      } catch {
        // already exited
      }
    }, options.timeoutMs);
  }

  const stdoutPromise =
    options.capture && proc.stdout && typeof proc.stdout !== "number"
      ? new Response(proc.stdout).text()
      : Promise.resolve("");
  const stderrPromise =
    options.capture && proc.stderr && typeof proc.stderr !== "number"
      ? new Response(proc.stderr).text()
      : Promise.resolve("");

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    stdoutPromise,
    stderrPromise,
  ]);
  if (timer) clearTimeout(timer);

  const code = timedOut ? 124 : exitCode;
  if (code !== 0 && !options.noThrow) {
    throw new Error(
      `Command failed (exit ${code}): ${cmd.join(" ")}${
        stderr.trim() ? `\n${stderr.trim()}` : ""
      }`,
    );
  }
  return { code, stdout, stderr };
}

/**
 * Replace the current Bun process with another executable, matching a shell
 * `exec`. This keeps PID 1, signal handling, and the idle memory footprint
 * identical to the previous Bash entrypoints.
 */
export function execReplace(file: string, args: string[]): never {
  const execve = (process as ExecveProcess).execve;
  if (typeof execve !== "function") {
    throw new Error("process.execve is unavailable");
  }
  execve(file, [file, ...args], process.env);
  throw new Error("process.execve returned unexpectedly");
}

/** Start a background command without leaving an unhandled rejection behind. */
export function spawnBackground(cmd: readonly string[]): {
  kill: () => void;
} {
  const child = Bun.spawn([...cmd], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  void child.exited.catch(() => {});
  return {
    kill: () => {
      try {
        child.kill();
      } catch {
        // already exited
      }
    },
  };
}

/** Keep a container process alive so its logs/VNC remain available on errors. */
export function holdOpen(): Promise<never> {
  return new Promise<never>(() => {});
}

/** Quote one value for a POSIX shell command string. */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Split whitespace-separated Chromium flags from the environment. */
export function splitArgs(value: string | undefined): string[] {
  return value?.trim().split(/\s+/).filter(Boolean) ?? [];
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
  return value;
}

export function isRoot(): boolean {
  return (process.getuid?.() ?? -1) === 0;
}
