// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { FdConnectorActionResult, FdConnectorState } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/**
 * What the IPC layer needs from one connector. Feishu and DingTalk each wrap
 * their vendor CLI behind this shape so the renderer can address them by id.
 */
export interface ConnectorService {
  readonly paths: {
    readonly root: string;
    readonly skillsRoot: string;
    readonly binDir: string;
  };
  readonly getState: Effect.Effect<FdConnectorState>;
  readonly refresh: Effect.Effect<FdConnectorActionResult>;
  readonly connect: Effect.Effect<FdConnectorActionResult>;
  readonly disconnect: Effect.Effect<FdConnectorActionResult>;
  readonly setEnabled: (enabled: boolean) => Effect.Effect<FdConnectorActionResult>;
  readonly subscribe: (
    listener: (state: FdConnectorState) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export const CONNECTOR_STATE_VERSION = 1;

export interface PersistedConnectorState {
  readonly version: 1;
  readonly enabled: boolean;
  readonly lastError: string | null;
}

export interface CommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions {
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export function sanitizeMessage(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value ?? "Unknown error");
  return (
    raw
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 760) || "Unknown error"
  );
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await NodeFSP.access(path);
    return true;
  } catch {
    return false;
  }
}

export async function readPersistedState(path: string): Promise<PersistedConnectorState> {
  try {
    const parsed = JSON.parse(
      await NodeFSP.readFile(path, "utf8"),
    ) as Partial<PersistedConnectorState>;
    return {
      version: CONNECTOR_STATE_VERSION,
      enabled: parsed.enabled !== false,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError.slice(0, 760) : null,
    };
  } catch {
    return { version: CONNECTOR_STATE_VERSION, enabled: false, lastError: null };
  }
}

export async function writePersistedState(
  path: string,
  state: PersistedConnectorState,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true, mode: 0o700 });
  await NodeFSP.writeFile(path, JSON.stringify(state, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
}

/**
 * Runs a connector CLI and collects its output. `onOutput` sees each chunk as
 * it arrives, for CLIs that print an authorization URL and then keep waiting.
 */
export async function runCommand(
  command: string,
  args: ReadonlyArray<string>,
  options: CommandOptions & {
    readonly onOutput?: (chunk: string) => void | Promise<void>;
  },
): Promise<CommandResult> {
  // The connector folder only exists after the first connect; a missing cwd would make
  // every status read on a fresh install fail as ENOENT and show the state as unknown.
  await NodeFSP.mkdir(options.cwd, { recursive: true, mode: 0o700 });
  return await new Promise((resolve, reject) => {
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const signal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      signal,
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    const errorChunks: Buffer[] = [];
    const tap = (chunk: Buffer) => {
      if (!options.onOutput) return;
      void Promise.resolve(options.onOutput(chunk.toString("utf8"))).catch(() => undefined);
    };
    child.stdout.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      tap(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      errorChunks.push(chunk);
      tap(chunk);
    });
    child.on("error", (error) => {
      reject(signal.aborted ? new Error(`${command} timed out`) : error);
    });
    child.on("close", (code) => {
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(chunks).toString("utf8"),
        stderr: Buffer.concat(errorChunks).toString("utf8"),
      });
    });
  });
}

export function parseJsonObject(output: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(output);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** For CLIs that print progress lines before their JSON report. */
export function parseTrailingJsonObject(output: string): Record<string, unknown> | null {
  const lines = output.replace(/\r/g, "\n").split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (!lines[index]!.trimStart().startsWith("{")) continue;
    const parsed = parseJsonObject(lines.slice(index).join("\n").trim());
    if (parsed) return parsed;
  }
  return null;
}

export function isAbortError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "AbortError" || /aborted|cancelled/i.test(error.message))
  );
}

export function firstHttpUrl(output: string): string | null {
  return output.match(/https?:\/\/[^\s"'<>]+/)?.[0] ?? null;
}

export async function listSkillNames(
  skillsRoot: string,
  prefix: string,
): Promise<ReadonlyArray<string>> {
  try {
    const entries = await NodeFSP.readdir(skillsRoot, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
      if (await fileExists(NodePath.join(skillsRoot, entry.name, "SKILL.md"))) {
        names.push(entry.name);
      }
    }
    return names.sort((left, right) => left.localeCompare(right));
  } catch {
    return [];
  }
}

/**
 * Copies the vendor Skills shipped in the installer into the connector's own
 * Skill root, which the Agent runtime reads while the connector is enabled.
 */
export async function syncBundledSkills(input: {
  readonly sourceRoot: string;
  readonly skillsRoot: string;
  readonly prefix: string;
  readonly missingMessage: string;
}): Promise<void> {
  const names = await listSkillNames(input.sourceRoot, input.prefix);
  if (names.length === 0) throw new Error(input.missingMessage);
  await NodeFSP.mkdir(input.skillsRoot, { recursive: true, mode: 0o700 });
  for (const name of names) {
    await NodeFSP.cp(NodePath.join(input.sourceRoot, name), NodePath.join(input.skillsRoot, name), {
      recursive: true,
      force: true,
      errorOnExist: false,
    });
  }
}
