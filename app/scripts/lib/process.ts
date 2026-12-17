import type { CommandBuilder, CommandChild } from "dax";

interface ExecveProcess {
  execve?: (
    file: string,
    args?: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) => never;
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
export function spawnBackground(builder: CommandBuilder): CommandChild {
  const child = builder.noThrow().spawn();
  child.catch(() => {});
  return child;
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
