// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStreamPromises from "node:stream/promises";

import type { FdConnectorState } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import {
  CONNECTOR_STATE_VERSION,
  type CommandResult,
  type ConnectorService,
  type PersistedConnectorState,
  fileExists,
  firstHttpUrl,
  isAbortError,
  listSkillNames,
  parseJsonObject,
  parseTrailingJsonObject,
  readPersistedState,
  runCommand,
  sanitizeMessage,
  syncBundledSkills,
  writePersistedState,
} from "./ConnectorRuntime.ts";
import { resolveDingtalkConnectorResources } from "./DingtalkConnectorResources.ts";

const CONNECTOR_ID = "dingtalk" as const;
const DISPLAY_NAME = "钉钉" as const;
const SKILL_PREFIX = "dingtalk-";
/** dws waits up to 10 minutes for the browser; give it a little longer. */
const LOGIN_TIMEOUT_MS = 660_000;
/** Printed by dws while the organization has not enabled CLI data access. */
const ORG_ACCESS_PENDING = /尚未开启\s*CLI|CLI\s*数据访问权限|提交授权申请|等待提交申请/;

export const ORG_ACCESS_PENDING_MESSAGE =
  "你的钉钉组织还没开通这项授权：请在授权页点「申请」，管理员同意后这里会自动继续。";
export const AUTHORIZE_IN_BROWSER_MESSAGE =
  "请在浏览器用钉钉扫码，并选择要连接的组织；完成后这里会自动继续。";

interface AuthSnapshot {
  readonly authState: FdConnectorState["authState"];
  readonly accountLabel: string | null;
}

export class DingtalkConnector extends Context.Service<DingtalkConnector, ConnectorService>()(
  "@t3tools/desktop/connectors/DingtalkConnector",
) {}

function emptyState(input: {
  readonly enabled: boolean;
  readonly lastError: string | null;
  readonly message?: string | null;
  readonly busy?: boolean;
}): FdConnectorState {
  return {
    id: CONNECTOR_ID,
    displayName: DISPLAY_NAME,
    enabled: input.enabled,
    busy: input.busy ?? false,
    installState: "not_installed",
    authState: "unknown",
    accountLabel: null,
    cliVersion: null,
    installedCliPath: null,
    skillsRoot: null,
    skillCount: 0,
    installedSkillNames: [],
    lastError: input.lastError,
    message: input.message ?? null,
    authAction: null,
  };
}

function cliReport(result: CommandResult): Record<string, unknown> | null {
  return parseTrailingJsonObject(result.stdout) ?? parseTrailingJsonObject(result.stderr);
}

function cliErrorMessage(result: CommandResult): string | null {
  const error = cliReport(result)?.error;
  if (typeof error !== "object" || error === null) return null;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && message.trim() ? message.trim() : null;
}

async function sha256File(path: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(path), hash);
  return hash.digest("hex");
}

/** The login waited too long, whether dws gave up or FD's own deadline stopped it. */
export function describeDingtalkLoginTimeout(organizationAccessPending: boolean): string {
  return organizationAccessPending
    ? "等待组织开通 CLI 访问超时。请让钉钉管理员在开发者后台「CLI 接入管理」中开启后，再点「连接」。"
    : "钉钉授权超时，请重新点「连接」并在浏览器完成扫码。";
}

/** Turns a failed `dws auth login` into what the employee should do next. */
export function describeDingtalkLoginFailure(
  result: CommandResult,
  organizationAccessPending: boolean,
): string {
  const message = cliErrorMessage(result);
  if (message && /deadline exceeded|timeout|timed out/i.test(message)) {
    return describeDingtalkLoginTimeout(organizationAccessPending);
  }
  if (message) return `钉钉授权失败：${message}`;
  const raw = result.stderr.trim() || result.stdout.trim();
  return raw ? `钉钉授权失败：${sanitizeMessage(raw)}` : "钉钉授权未完成。";
}

/** Reads `dws auth status --format json`. */
export function parseDingtalkAuthStatus(result: CommandResult): AuthSnapshot {
  const report = cliReport(result);
  if (!report) return { authState: result.code === 0 ? "unknown" : "failed", accountLabel: null };
  if (report.authenticated !== true || report.token_valid === false) {
    return { authState: "not_authenticated", accountLabel: null };
  }
  const parts = [report.corp_name, report.user_name].filter(
    (part): part is string => typeof part === "string" && part.trim().length > 0,
  );
  return {
    authState: "authenticated",
    accountLabel:
      parts.length > 0
        ? parts
            .map((part) => part.trim())
            .join(" · ")
            .slice(0, 200)
        : null,
  };
}

export const make = Effect.fn("dingtalkConnector.make")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const backendPool = yield* DesktopBackendPool.DesktopBackendPool;
  const primaryBackend = yield* backendPool.primary;
  const shell = yield* ElectronShell.ElectronShell;
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const root = environment.path.join(environment.stateDir, "connectors", "dingtalk");
  const statePath = environment.path.join(root, "connector-state.json");
  const configDir = environment.path.join(root, "config");
  const skillsRoot = environment.path.join(
    environment.stateDir,
    "connectors",
    "skills",
    "connector-dingtalk",
  );
  const resources = resolveDingtalkConnectorResources(environment);
  // Mirrors the Agent's environment (apps/server/src/fd-codex/FdCodexChildEnvironment.ts).
  // dws keeps logins in a machine-wide keychain (Windows registry, macOS Keychain) and
  // falls back to its default account from any config dir, so DWS_KEYCHAIN_DIR (its
  // credential-root switch) gives FD a namespace of its own: FD's 断开 never signs out
  // the employee's other dws tools, and their logins never count as FD's.
  const commandEnvironment = {
    ...process.env,
    DWS_CONFIG_DIR: configDir,
    DWS_KEYCHAIN_DIR: environment.path.join(configDir, "keychain"),
    DWS_NO_UPDATE_CHECK: "1",
  };
  const listeners = new Set<(state: FdConnectorState) => Effect.Effect<void>>();
  let busy = false;
  let busyMessage: string | null = null;
  let authAction: FdConnectorState["authAction"] = null;
  let activeCommandController: AbortController | null = null;
  let activeOperation: Promise<void> | null = null;
  let cancelRequested = false;

  const persisted = () => readPersistedState(statePath);
  const persistPatch = async (patch: Partial<PersistedConnectorState>) => {
    const current = await persisted();
    await writePersistedState(statePath, {
      ...current,
      ...patch,
      version: CONNECTOR_STATE_VERSION,
    });
  };

  const restartAgentRuntime = async () => {
    await Effect.runPromiseWith(context)(
      primaryBackend.stop().pipe(Effect.andThen(primaryBackend.start)),
    );
  };

  // SOURCE.md names the dws release the bundled Skills came from. Keeping a copy beside
  // the employee's Skills shows when an app update shipped a different CLI.
  const bundledSourcePath = environment.path.join(
    environment.path.dirname(resources.skillsSourceRoot),
    "SOURCE.md",
  );
  const syncedSourcePath = environment.path.join(skillsRoot, ".fd-skills-source.md");
  const readText = (path: string) => NodeFSP.readFile(path, "utf8").catch(() => null);

  const syncSkills = async () => {
    await syncBundledSkills({
      sourceRoot: resources.skillsSourceRoot,
      skillsRoot,
      prefix: SKILL_PREFIX,
      missingMessage: "安装包缺少钉钉官方 Skills，请重新安装 FD AI。",
    });
    // Drop Skills a newer dws release removed, so the agent never follows a stale guide.
    const bundled = new Set(await listSkillNames(resources.skillsSourceRoot, SKILL_PREFIX));
    for (const name of await listSkillNames(skillsRoot, SKILL_PREFIX)) {
      if (!bundled.has(name)) {
        await NodeFSP.rm(environment.path.join(skillsRoot, name), { recursive: true, force: true });
      }
    }
    const source = await readText(bundledSourcePath);
    if (source !== null) await NodeFSP.writeFile(syncedSourcePath, source);
  };

  // After an app update the bundled dws is new but the employee's copied Skills are not;
  // refresh them once so the CLI and its Skills stay on the same release. Skills that
  // were never copied (never connected) wait for the first connect.
  let skillsUpToDate: Promise<void> | null = null;
  const ensureSkillsMatchBundle = () =>
    (skillsUpToDate ??= (async () => {
      const [bundled, synced] = await Promise.all([
        readText(bundledSourcePath),
        readText(syncedSourcePath),
      ]);
      if (bundled !== null && synced !== null && bundled !== synced) await syncSkills();
    })().catch(() => undefined));

  // FD runs its own copy of the bundled dws (see DingtalkConnectorResources.ts), refreshed
  // whenever the bundled binary changes, i.e. after an app update.
  const cliDigestPath = environment.path.join(resources.cliBinDir, ".fd-dws-sha256");
  const installCli = async (): Promise<string | null> => {
    const installed = await fileExists(resources.cliPath);
    const bundledDigest = await sha256File(resources.bundledCliPath).catch(() => null);
    if (bundledDigest === null) return installed ? resources.cliPath : null;
    if (installed && (await readText(cliDigestPath))?.trim() === bundledDigest) {
      return resources.cliPath;
    }
    await NodeFSP.mkdir(resources.cliBinDir, { recursive: true, mode: 0o700 });
    const temporary = `${resources.cliPath}.${process.pid}-${NodeCrypto.randomUUID()}.tmp`;
    try {
      // A plain byte copy carries no extended attributes, so a macOS quarantine flag
      // on the installed app never reaches the command-line binary.
      await NodeStreamPromises.pipeline(
        NodeFS.createReadStream(resources.bundledCliPath),
        NodeFS.createWriteStream(temporary, { mode: 0o755 }),
      );
      await NodeFSP.rename(temporary, resources.cliPath);
    } catch (error) {
      await NodeFSP.rm(temporary, { force: true });
      // Windows cannot replace an executable that is running (an Agent command, say):
      // keep the previous copy for now and try again on the next start.
      if (installed) return resources.cliPath;
      throw error;
    }
    await NodeFSP.writeFile(cliDigestPath, bundledDigest);
    return resources.cliPath;
  };
  let cliInstall: Promise<string | null> | null = null;
  const dwsPath = () =>
    (cliInstall ??= installCli().catch(() => {
      cliInstall = null;
      return null;
    }));

  const run = (cliPath: string, args: ReadonlyArray<string>, timeoutMs: number) =>
    runCommand(cliPath, args, { cwd: root, env: commandEnvironment, timeoutMs });

  const readCliVersion = async (cliPath: string): Promise<string | null> => {
    const result = await run(cliPath, ["version", "--format", "json"], 15_000);
    if (result.code !== 0) return null;
    const version = parseJsonObject(result.stdout)?.version;
    return typeof version === "string" && version.trim() ? version.trim().slice(0, 128) : null;
  };

  const readAuth = async (cliPath: string): Promise<AuthSnapshot> =>
    parseDingtalkAuthStatus(await run(cliPath, ["auth", "status", "--format", "json"], 20_000));

  const computeState = async (): Promise<FdConnectorState> => {
    await ensureSkillsMatchBundle();
    const persistedState = await persisted();
    const cliPath = await dwsPath();
    const skillNames = await listSkillNames(skillsRoot, SKILL_PREFIX);
    if (!cliPath) {
      return emptyState({
        enabled: persistedState.enabled,
        lastError: persistedState.lastError,
        busy,
        message: busyMessage,
      });
    }
    const [cliVersion, auth] = await Promise.all([
      readCliVersion(cliPath).catch(() => null),
      readAuth(cliPath).catch((): AuthSnapshot => ({ authState: "unknown", accountLabel: null })),
    ]);
    return {
      id: CONNECTOR_ID,
      displayName: DISPLAY_NAME,
      enabled: persistedState.enabled,
      busy,
      installState: busy ? "installing" : "installed",
      authState: busy && authAction !== null ? "authenticating" : auth.authState,
      accountLabel: auth.authState === "authenticated" ? auth.accountLabel : null,
      cliVersion,
      installedCliPath: cliPath,
      skillsRoot: skillNames.length > 0 ? skillsRoot : null,
      skillCount: skillNames.length,
      installedSkillNames: skillNames,
      lastError: auth.authState === "authenticated" ? null : persistedState.lastError,
      message: busyMessage,
      authAction,
    };
  };

  const publish = async () => {
    const state = await computeState();
    for (const listener of listeners) runFork(listener(state));
    return state;
  };

  const withBusy = async <A>(message: string, operation: () => Promise<A>): Promise<A> => {
    if (busy) throw new Error("钉钉连接器正在处理中，请稍后再试。");
    busy = true;
    busyMessage = message;
    authAction = null;
    let completeOperation!: () => void;
    const operationCompletion = new Promise<void>((resolve) => {
      completeOperation = resolve;
    });
    activeOperation = operationCompletion;
    const operationPromise = operation();
    try {
      await publish();
      return await operationPromise;
    } finally {
      busy = false;
      busyMessage = null;
      try {
        await publish();
      } finally {
        completeOperation();
        if (activeOperation === operationCompletion) activeOperation = null;
      }
    }
  };

  const ensureInstalled = async (): Promise<string> => {
    await NodeFSP.mkdir(configDir, { recursive: true, mode: 0o700 });
    await syncSkills();
    // Retry a failed copy here so its real cause reaches the employee.
    const cliPath = (await dwsPath()) ?? (await installCli());
    if (!cliPath) throw new Error("安装包缺少钉钉组件，请重新安装 FD AI。");
    return cliPath;
  };

  const logout = async (cliPath: string): Promise<void> => {
    const result = await run(cliPath, ["auth", "logout"], 30_000);
    if (result.code === 0) return;
    if ((await readAuth(cliPath)).authState === "authenticated") {
      throw new Error(cliErrorMessage(result) ?? "钉钉账号断开失败，请稍后重试。");
    }
  };

  const connect = async () =>
    withBusy("正在准备连接钉钉…", async () => {
      const commandController = new AbortController();
      activeCommandController = commandController;
      cancelRequested = false;
      let organizationAccessPending = false;
      try {
        const cliPath = await ensureInstalled();
        await persistPatch({ enabled: true, lastError: null });
        if ((await readAuth(cliPath)).authState === "authenticated") {
          busyMessage = "正在退出当前钉钉账号…";
          await publish();
          await logout(cliPath);
        }
        busyMessage = "正在打开钉钉授权页面…";
        await publish();

        let output = "";
        const login = await runCommand(cliPath, ["auth", "login", "--no-browser"], {
          cwd: root,
          env: commandEnvironment,
          timeoutMs: LOGIN_TIMEOUT_MS,
          signal: commandController.signal,
          onOutput: async (chunk) => {
            output = (output + chunk).slice(-16_384);
            if (authAction === null) {
              const url = firstHttpUrl(output);
              if (url) {
                authAction = { verificationUrl: url.slice(0, 2_048), userCode: null };
                busyMessage = AUTHORIZE_IN_BROWSER_MESSAGE;
                await shell.openExternal(url).pipe(Effect.runPromise);
                await publish();
              }
            }
            if (!organizationAccessPending && ORG_ACCESS_PENDING.test(output)) {
              organizationAccessPending = true;
              busyMessage = ORG_ACCESS_PENDING_MESSAGE;
              await publish();
            }
          },
        });
        if (login.code !== 0) {
          throw new Error(describeDingtalkLoginFailure(login, organizationAccessPending));
        }
        authAction = null;
        if ((await readAuth(cliPath)).authState !== "authenticated") {
          throw new Error("钉钉授权尚未完成，请在浏览器完成授权后重试。");
        }
        busyMessage = "钉钉账号已连接。";
        await persistPatch({ enabled: true, lastError: null });
        await restartAgentRuntime();
        return { state: await computeState() };
      } catch (error) {
        authAction = null;
        if (cancelRequested || commandController.signal.aborted || isAbortError(error)) {
          await persistPatch({ enabled: false, lastError: null });
          return { state: await computeState() };
        }
        // runCommand reports FD's own deadline as "<path> timed out"; never show the path.
        const timedOut = error instanceof Error && error.message.endsWith(" timed out");
        await persistPatch({
          lastError: timedOut
            ? describeDingtalkLoginTimeout(organizationAccessPending)
            : sanitizeMessage(error),
        });
        throw error;
      } finally {
        if (activeCommandController === commandController) activeCommandController = null;
      }
    });

  const disconnect = async () => {
    if (busy) {
      cancelRequested = true;
      activeCommandController?.abort();
      const operation = activeOperation;
      if (operation) {
        try {
          await operation;
        } catch {
          // The cancelled connect operation is intentionally discarded.
        }
      }
    }
    return withBusy("正在断开钉钉连接…", async () => {
      const cliPath = await dwsPath();
      if (cliPath) await logout(cliPath);
      authAction = null;
      await persistPatch({ enabled: false, lastError: null });
      await restartAgentRuntime();
      return { state: await computeState() };
    });
  };

  return DingtalkConnector.of({
    paths: { root, skillsRoot, binDir: resources.cliBinDir },
    getState: Effect.tryPromise(() => computeState()).pipe(Effect.orDie),
    refresh: Effect.tryPromise(async () => {
      await syncSkills();
      await restartAgentRuntime();
      return { state: await publish() };
    }).pipe(Effect.orDie),
    connect: Effect.tryPromise(() => connect()).pipe(Effect.orDie),
    disconnect: Effect.tryPromise(() => disconnect()).pipe(Effect.orDie),
    setEnabled: (enabled) =>
      Effect.tryPromise(async () => {
        if (enabled) await syncSkills();
        await persistPatch({ enabled, lastError: null });
        await restartAgentRuntime();
        return { state: await publish() };
      }).pipe(Effect.orDie),
    subscribe: (listener) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          listeners.add(listener);
          void publish();
          return () => listeners.delete(listener);
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ).pipe(Effect.asVoid),
  });
});

export const layer = Layer.effect(DingtalkConnector, make());
