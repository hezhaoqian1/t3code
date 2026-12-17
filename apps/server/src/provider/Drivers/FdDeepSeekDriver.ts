// @effect-diagnostics runEffectInsideEffect:off
// @effect-diagnostics globalFetch:off
import type { ProviderSessionStartInput, RuntimeMode, ServerProvider } from "@t3tools/contracts";
import { HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { imageBytesMatchMimeType } from "../../imageMime.ts";
import { ServerConfig } from "../../config.ts";
import { FdRuntimeCredentialStore } from "../../fd/FdRuntimeCredentialStore.ts";
import { makeFdCodexAdapter } from "../../fd-codex/FdCodexAdapter.ts";
import type { FdServerRuntimeCredentialProjection } from "@t3tools/contracts/fd/runtime-credentials";
import { FdAgentKernel } from "../../fd-agent/FdAgentKernel.ts";
import { makeFdLocalTools, type FdLocalToolProfile } from "../../fd-agent/FdLocalTools.ts";
import { FdResponsesClient } from "../../fd-agent/FdResponsesClient.ts";
import { FdVisionService } from "../../fd-vision/FdVisionService.ts";
import { prepareAttachments } from "../../fileAnalysis/PrepareAttachments.ts";
import { combineAttachmentTools } from "../../fileAnalysis/AttachmentTools.ts";
import { makePdfPageTools } from "../../fileAnalysis/PdfPageTools.ts";
import { makeDocumentTools } from "../../fileAnalysis/DocumentTools.ts";
import { makeSheetTools } from "../../fileAnalysis/SheetTools.ts";
import {
  FD_RESPONSES_LIMITS,
  FD_RESPONSES_MODEL,
  type FdResponsesInputImageContentPart,
} from "../../fd-agent/FdResponsesProtocol.ts";
import {
  FD_RESPONSES_MODEL_CATALOG,
  isFdResponsesModelAdvertised,
  resolveFdResponsesModelConfig,
} from "../../fd-codex/ResponsesModelCatalog.ts";
import type { ResponsesCodexModelConfig } from "../../fd-codex/ResponsesCodexConfig.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { makeFdDeepSeekTextGeneration } from "../../textGeneration/FdDeepSeekTextGeneration.ts";
import {
  FdEnterpriseAgentClient,
  FdSkillCatalog,
} from "../../fd-skills/FdEnterpriseAgentClient.ts";
import { FdEnterpriseThreadRuntime } from "../../fd-skills/FdEnterpriseThreadRuntime.ts";
import { ReimbursementService } from "../../fd-reimbursement/ReimbursementService.ts";
import { NativeSkillCatalog } from "../../fd-skills/NativeSkillCatalog.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "../../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../../workspace/WorkspaceFileSystem.ts";
import { FD_DEEPSEEK_DRIVER_KIND, makeFdDeepSeekAdapter } from "../Layers/FdDeepSeekAdapter.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "../ProviderDriver.ts";
import { ProviderAdapterRequestError } from "../Errors.ts";

const FdDeepSeekConfig = Schema.Record(Schema.String, Schema.Never);
type FdDeepSeekConfig = typeof FdDeepSeekConfig.Type;

export type FdDeepSeekDriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FdRuntimeCredentialStore
  | FileSystem.FileSystem
  | ProcessRunner.ProcessRunner
  | ServerConfig
  | VcsProcess.VcsProcess
  | WorkspaceEntries.WorkspaceEntries
  | WorkspaceFileSystem.WorkspaceFileSystem;

const FD_IMAGE_MIME_TYPES = new Set(["image/gif", "image/jpeg", "image/png", "image/webp"]);
const FD_INTERNAL_DEEPSEEK_VARIANT = /^deepseek-(?:v4-)?(?:flash|pro)-(?:max|none)$/i;

export function shouldAdvertiseFdModelSlug(slug: string): boolean {
  return !FD_INTERNAL_DEEPSEEK_VARIANT.test(slug.trim());
}

async function fetchFdUserModelSlugs(
  credentials: FdServerRuntimeCredentialProjection,
): Promise<ReadonlyArray<string> | undefined> {
  try {
    const fetchImpl = (globalThis as typeof globalThis & { fetch: typeof fetch }).fetch;
    const response = await fetchImpl(`${credentials.newApiOrigin}/api/user/models`, {
      headers: { Authorization: `Bearer ${credentials.accessToken}` },
      signal: AbortSignal.timeout(8_000),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { success?: boolean; data?: unknown };
    return body.success !== false && Array.isArray(body.data)
      ? [
          ...new Set(
            body.data
              .filter(
                (value): value is string => typeof value === "string" && value.trim().length > 0,
              )
              .map((value) => value.trim()),
          ),
        ]
      : undefined;
  } catch {
    return undefined;
  }
}

function modelConfigForSlug(slug: string): ResponsesCodexModelConfig {
  return resolveFdResponsesModelConfig(slug)!;
}

export const resolveFdLocalToolContext = Effect.fn("resolveFdLocalToolContext")(function* (input: {
  readonly cwd: string;
  readonly projectWorkspaceRoot: string | undefined;
  readonly officeWorkspaceRoot: string;
  readonly officeModeEnabled: boolean;
  readonly runtimeMode: RuntimeMode;
}): Effect.fn.Return<
  { readonly cwd: string; readonly profile: FdLocalToolProfile },
  never,
  FileSystem.FileSystem
> {
  if (!input.officeModeEnabled) return { cwd: input.cwd, profile: "project" };

  const fileSystem = yield* FileSystem.FileSystem;
  const canonicalOfficeWorkspaceRoot = yield* fileSystem
    .realPath(input.officeWorkspaceRoot)
    .pipe(Effect.option);
  const safeOfficeWorkspaceRoot = Option.getOrElse(
    canonicalOfficeWorkspaceRoot,
    () => input.officeWorkspaceRoot,
  );

  const officeProfile = input.runtimeMode === "approval-required" ? "office-read-only" : "project";

  // Missing project provenance stays in the default workspace. Supervised
  // sessions retain the restricted office tool profile.
  if (!input.projectWorkspaceRoot) {
    return { cwd: safeOfficeWorkspaceRoot, profile: officeProfile };
  }

  const canonicalProjectWorkspaceRoot = yield* fileSystem
    .realPath(input.projectWorkspaceRoot)
    .pipe(Effect.option);
  if (Option.isNone(canonicalProjectWorkspaceRoot) || Option.isNone(canonicalOfficeWorkspaceRoot)) {
    return { cwd: safeOfficeWorkspaceRoot, profile: officeProfile };
  }
  return canonicalProjectWorkspaceRoot.value === canonicalOfficeWorkspaceRoot.value
    ? { cwd: canonicalOfficeWorkspaceRoot.value, profile: officeProfile }
    : { cwd: input.cwd, profile: "project" };
});

export const resolveFdOrdinarySessionInput = Effect.fn("resolveFdOrdinarySessionInput")(
  function* (input: {
    readonly session: ProviderSessionStartInput;
    readonly officeWorkspaceRoot: string;
    readonly officeModeEnabled: boolean;
  }) {
    const context = yield* resolveFdLocalToolContext({
      cwd: input.session.cwd ?? input.officeWorkspaceRoot,
      projectWorkspaceRoot: input.session.projectWorkspaceRoot,
      officeWorkspaceRoot: input.officeWorkspaceRoot,
      officeModeEnabled: input.officeModeEnabled,
      runtimeMode: input.session.runtimeMode,
    });

    // The office profile limits which local tools exist; it must not silently
    // replace the runtime permission mode selected for the session.
    return { ...input.session, cwd: context.cwd };
  },
);

export const resolveFdDeepSeekAttachments = Effect.fn("resolveFdDeepSeekAttachments")(function* (
  attachments: ReadonlyArray<import("@t3tools/contracts").ChatAttachment>,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const serverConfig = yield* ServerConfig;
  const parts: Array<FdResponsesInputImageContentPart> = [];

  for (const attachment of attachments) {
    if (attachment.type !== "image" || !FD_IMAGE_MIME_TYPES.has(attachment.mimeType)) {
      return yield* new ProviderAdapterRequestError({
        provider: FD_DEEPSEEK_DRIVER_KIND,
        method: "turn/start",
        detail: "FD image attachment type is unsupported.",
      });
    }
    const attachmentPath = resolveAttachmentPath({
      attachmentsDir: serverConfig.attachmentsDir,
      attachment,
    });
    if (!attachmentPath) {
      return yield* new ProviderAdapterRequestError({
        provider: FD_DEEPSEEK_DRIVER_KIND,
        method: "turn/start",
        detail: "FD image attachment reference is invalid.",
      });
    }
    const bytes = yield* fileSystem.readFile(attachmentPath).pipe(
      Effect.mapError(
        () =>
          new ProviderAdapterRequestError({
            provider: FD_DEEPSEEK_DRIVER_KIND,
            method: "turn/start",
            detail: "FD image attachment is unavailable.",
          }),
      ),
    );
    if (
      bytes.byteLength === 0 ||
      bytes.byteLength !== attachment.sizeBytes ||
      bytes.byteLength > FD_RESPONSES_LIMITS.maxImageBytes
    ) {
      return yield* new ProviderAdapterRequestError({
        provider: FD_DEEPSEEK_DRIVER_KIND,
        method: "turn/start",
        detail: "FD image attachment failed size validation.",
      });
    }
    if (!imageBytesMatchMimeType(bytes, attachment.mimeType)) {
      return yield* new ProviderAdapterRequestError({
        provider: FD_DEEPSEEK_DRIVER_KIND,
        method: "turn/start",
        detail: "FD image attachment failed binary validation.",
      });
    }
    parts.push({
      type: "input_image",
      image_url: `data:${attachment.mimeType};base64,${Buffer.from(bytes).toString("base64")}`,
    });
  }

  return parts;
});

export const FdDeepSeekDriver: ProviderDriver<FdDeepSeekConfig, FdDeepSeekDriverEnv> = {
  driverKind: FD_DEEPSEEK_DRIVER_KIND,
  metadata: { displayName: "FD DeepSeek", supportsMultipleInstances: false },
  configSchema: FdDeepSeekConfig,
  defaultConfig: () => ({}),
  create: ({ instanceId, displayName, accentColor, enabled }) =>
    Effect.gen(function* () {
      const credentials = yield* FdRuntimeCredentialStore;
      const platform = yield* HostProcessPlatform;
      const enterpriseRuntime = yield* Effect.serviceOption(FdEnterpriseThreadRuntime);
      // 钉钉报销 tasks bring their 报销单 tools; absent in builds without the service.
      const reimbursement = yield* Effect.serviceOption(ReimbursementService);
      const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
      const processRunner = yield* ProcessRunner.ProcessRunner;
      const vcsProcess = yield* VcsProcess.VcsProcess;
      const fileSystem = yield* FileSystem.FileSystem;
      const serverConfig = yield* ServerConfig;
      const client = new FdResponsesClient(credentials);
      const visionService = new FdVisionService(client);
      const kernel = new FdAgentKernel(client);
      // The latest model each thread chose, so page tools that run during a
      // turn recognize pages with that thread's authorized visual model.
      const threadModels = new Map<string, string>();
      const attachmentTools = combineAttachmentTools(
        makePdfPageTools({
          attachmentsDir: serverConfig.attachmentsDir,
          platform,
          vision: visionService,
          modelForThread: (threadId) => threadModels.get(threadId),
        }),
        makeSheetTools({ attachmentsDir: serverConfig.attachmentsDir, platform }),
        makeDocumentTools({ attachmentsDir: serverConfig.attachmentsDir, platform }),
      );
      const ordinaryAdapter = yield* makeFdCodexAdapter({
        instanceId,
        documentTools: attachmentTools,
        ...(Option.isSome(reimbursement)
          ? {
              taskRuntime: (threadId) =>
                reimbursement.value.agentRuntime(threadId).pipe(Effect.map(Option.getOrUndefined)),
            }
          : {}),
      });
      const enterpriseClient = new FdEnterpriseAgentClient({
        credentials: () => Effect.runPromise(credentials.current).then(Option.getOrUndefined),
      });
      if (Option.isSome(enterpriseRuntime)) {
        yield* enterpriseRuntime.value.setHistoryLoader((threadId) =>
          enterpriseClient.getHistory(threadId),
        );
      }
      const fdSkillCatalog = new FdSkillCatalog(enterpriseClient);
      const initialCredentialState = yield* credentials.current;
      let fdSkillCatalogState: "loading" | "ready" | "error" = Option.isSome(initialCredentialState)
        ? "loading"
        : "ready";
      const refreshFdSkillCatalog = async (
        credentialState: Option.Option<FdServerRuntimeCredentialProjection>,
      ): Promise<void> => {
        if (Option.isNone(credentialState)) {
          fdSkillCatalog.clear();
          fdSkillCatalogState = "ready";
          return;
        }
        fdSkillCatalogState = "loading";
        try {
          await fdSkillCatalog.refresh();
          fdSkillCatalogState = "ready";
        } catch {
          fdSkillCatalogState = "error";
        }
      };
      if (Option.isSome(initialCredentialState)) {
        // The initial provider snapshot is what feeds the composer picker. Wait
        // for the first permission-filtered catalog so an authenticated session
        // cannot permanently render an empty FD Skill list due to a startup race.
        yield* Effect.promise(() => refreshFdSkillCatalog(initialCredentialState));
      }
      const userSkillCatalog = new NativeSkillCatalog();
      yield* Effect.promise(() => userSkillCatalog.refresh());
      let authorizedModels = new Set(
        Option.isSome(initialCredentialState)
          ? yield* Effect.promise(() => fetchFdUserModelSlugs(initialCredentialState.value))
          : [],
      );
      let modelCatalogOwner = enterpriseOwnerKey(initialCredentialState);
      let modelCatalogRequest = 0;
      const adapter = yield* makeFdDeepSeekAdapter({
        instanceId,
        isSupportedModel: (model) => authorizedModels.has(model),
        kernel,
        ordinaryAdapter,
        ordinarySessionInput: (input) =>
          resolveFdOrdinarySessionInput({
            session: input,
            officeWorkspaceRoot: serverConfig.cwd,
            officeModeEnabled:
              serverConfig.mode === "desktop" && serverConfig.autoBootstrapProjectFromCwd,
          }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
        toolsForSession: (input) => {
          const cwd = input.cwd ?? serverConfig.cwd;
          return resolveFdLocalToolContext({
            cwd,
            projectWorkspaceRoot: input.projectWorkspaceRoot,
            officeWorkspaceRoot: serverConfig.cwd,
            officeModeEnabled:
              serverConfig.mode === "desktop" && serverConfig.autoBootstrapProjectFromCwd,
            runtimeMode: input.runtimeMode,
          }).pipe(
            Effect.flatMap((context) => makeFdLocalTools(context.cwd, context.profile)),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(WorkspaceFileSystem.WorkspaceFileSystem, workspaceFileSystem),
            Effect.provideService(WorkspaceEntries.WorkspaceEntries, workspaceEntries),
            Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
            Effect.provideService(VcsProcess.VcsProcess, vcsProcess),
          );
        },
        resolveAttachments: (attachments) =>
          resolveFdDeepSeekAttachments(attachments).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(ServerConfig, serverConfig),
          ),
        visionService,
        observeTurnModel: (threadId, model) => {
          threadModels.set(threadId, model);
        },
        ...(Option.isSome(reimbursement)
          ? {
              observeTurnInput: (threadId, text) =>
                reimbursement.value.observeEmployeeMessage(threadId, text),
            }
          : {}),
        prepareAttachments: (turn, model, signal, onProgress) =>
          prepareAttachments({
            platform,
            turn,
            model,
            signal,
            onProgress,
            attachmentsDir: serverConfig.attachmentsDir,
            vision: visionService,
            // Desktop turns run in Codex, which offers the PDF page tools.
            pageTools: true,
          }),
        nativeSkillCatalogForSession: async (input) => {
          const catalog = new NativeSkillCatalog(input.cwd ? { projectRoot: input.cwd } : {});
          await catalog.refresh();
          return catalog;
        },
        fdSkillCatalog,
        enterpriseClient,
        enterpriseGeneration: () =>
          Option.isSome(enterpriseRuntime) ? enterpriseRuntime.value.getGeneration() : 0,
      });
      let previousRuntimeCredential = runtimeCredentialKey(initialCredentialState);
      let previousEnterpriseOwner = enterpriseOwnerKey(initialCredentialState);
      let previousCredentialState = initialCredentialState;
      const clearEnterpriseState = Effect.gen(function* () {
        if (Option.isSome(enterpriseRuntime)) {
          yield* enterpriseRuntime.value.clearAll();
        }
      });
      const textGeneration = makeFdDeepSeekTextGeneration(client);

      const buildSnapshot = Effect.fn("buildFdDeepSeekSnapshot")(function* (
        credentialState: Option.Option<FdServerRuntimeCredentialProjection>,
      ): Effect.fn.Return<ServerProvider> {
        const checkedAt = yield* DateTime.now.pipe(Effect.map(DateTime.formatIso));
        const authenticated = Option.isSome(credentialState);
        const owner = enterpriseOwnerKey(credentialState);
        if (enterpriseOwnerKey(yield* credentials.current) !== owner) {
          return yield* buildSnapshot(yield* credentials.current);
        }
        const request = ++modelCatalogRequest;
        if (owner !== modelCatalogOwner) {
          authorizedModels = new Set();
          modelCatalogOwner = owner;
        }
        const dynamicSlugs = authenticated
          ? yield* Effect.promise(() => fetchFdUserModelSlugs(credentialState.value))
          : [];
        // An empty successful response revokes all models. A failed refresh
        // preserves only this account's last authoritative catalog.
        if (enterpriseOwnerKey(yield* credentials.current) !== owner) {
          return yield* buildSnapshot(yield* credentials.current);
        }
        if (request === modelCatalogRequest && dynamicSlugs !== undefined) {
          authorizedModels = new Set(dynamicSlugs);
        }
        const modelCatalog = [
          ...FD_RESPONSES_MODEL_CATALOG.filter((model) => authorizedModels.has(model.slug)),
          ...[...authorizedModels]
            .filter(
              (slug) => shouldAdvertiseFdModelSlug(slug) && !isFdResponsesModelAdvertised(slug),
            )
            .map(modelConfigForSlug),
        ];
        return {
          instanceId,
          driver: FD_DEEPSEEK_DRIVER_KIND,
          displayName: displayName ?? "FD DeepSeek",
          ...(accentColor ? { accentColor } : {}),
          continuation: {
            groupKey: defaultProviderContinuationIdentity({
              driverKind: FD_DEEPSEEK_DRIVER_KIND,
              instanceId,
            }).continuationKey,
          },
          showInteractionModeToggle: true,
          requiresNewThreadForModelChange: false,
          enabled,
          status: enabled && authenticated ? "ready" : enabled ? "warning" : "disabled",
          auth: authenticated
            ? { status: "authenticated", type: "fd-account", label: "FD Account" }
            : { status: "unauthenticated", type: "fd-account", label: "FD Account" },
          checkedAt,
          skillCatalogState: fdSkillCatalogState,
          ...(!authenticated && enabled
            ? { message: "Sign in to FD to use the model runtime." }
            : {}),
          models: modelCatalog.map((model) => ({
            slug: model.slug,
            name: model.name,
            ...(model.shortName ? { shortName: model.shortName } : {}),
            isCustom: false,
            isDefault: model.slug === FD_RESPONSES_MODEL,
            capabilities: {
              optionDescriptors: [],
              supportsTools: model.supportsTools,
              supportsVision: model.supportsVision,
              supportsReasoning: model.supportsReasoning,
              supportsStructuredOutput: model.supportsStructuredOutput,
              supportsForcedToolChoice: model.supportsForcedToolChoice,
              supportsParallelToolCalls: model.supportsParallelToolCalls,
            },
          })),
          slashCommands: [{ name: "compact", description: "压缩当前任务上下文" }],
          skills: [
            ...userSkillCatalog.snapshot.skills.map((skill) => ({
              name: skill.name,
              description: skill.description,
              path: skill.skillPath,
              scope: `${skill.scope}:${skill.source}`,
              enabled: true,
              displayName: skill.name,
              shortDescription: skill.description,
            })),
            ...(fdSkillCatalog.authorized
              ? fdSkillCatalog.snapshot.skills.map((skill) => ({
                  name: skill.name,
                  description: skill.description,
                  path: `fd-managed://${skill.versionId}`,
                  scope: "fd-managed",
                  enabled: true,
                  displayName: skill.displayName,
                  shortDescription: skill.description,
                }))
              : []),
          ],
        } satisfies ServerProvider;
      });

      const getSnapshot = credentials.current.pipe(Effect.flatMap(buildSnapshot));
      const snapshot = {
        getSnapshot,
        // Local skills are scanned from disk and FD Skills come from the
        // account's catalog; both only change when the user adds or is
        // granted one, so they are rescanned on request instead of polled.
        refresh: Effect.gen(function* () {
          const credentialState = yield* credentials.current;
          yield* Effect.promise(() =>
            Promise.all([userSkillCatalog.refresh(), refreshFdSkillCatalog(credentialState)]),
          );
        }),
        streamChanges: Stream.unwrap(
          credentials.subscribe.pipe(
            Effect.map((subscription) =>
              Stream.merge(
                subscription.changes,
                Stream.tick("30 seconds").pipe(
                  Stream.drop(1),
                  Stream.mapEffect(() => credentials.current),
                ),
              ),
            ),
          ),
        ).pipe(
          Stream.mapEffect((credentialState) =>
            Effect.gen(function* () {
              const nextRuntimeCredential = runtimeCredentialKey(credentialState);
              const nextEnterpriseOwner = enterpriseOwnerKey(credentialState);
              const credentialChanged = credentialState !== previousCredentialState;
              if (nextEnterpriseOwner !== previousEnterpriseOwner) {
                yield* clearEnterpriseState;
              }
              if (nextRuntimeCredential !== previousRuntimeCredential) {
                yield* adapter.stopAll().pipe(Effect.orDie);
              }
              if (nextEnterpriseOwner !== previousEnterpriseOwner) {
                fdSkillCatalog.clear();
              }
              previousRuntimeCredential = nextRuntimeCredential;
              previousEnterpriseOwner = nextEnterpriseOwner;
              previousCredentialState = credentialState;
              if (credentialChanged) {
                yield* Effect.promise(() => refreshFdSkillCatalog(credentialState));
              }
              if (
                Option.isSome(credentialState) &&
                Option.isSome(enterpriseRuntime) &&
                credentialChanged
              ) {
                yield* enterpriseRuntime.value.reloadAllHistory();
              }
              return yield* buildSnapshot(credentialState);
            }),
          ),
        ),
      };

      return {
        instanceId,
        driverKind: FD_DEEPSEEK_DRIVER_KIND,
        continuationIdentity: defaultProviderContinuationIdentity({
          driverKind: FD_DEEPSEEK_DRIVER_KIND,
          instanceId,
        }),
        displayName,
        accentColor,
        enabled,
        snapshot,
        adapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
};

function runtimeCredentialKey(
  credentialState: Option.Option<FdServerRuntimeCredentialProjection>,
): string {
  return Option.match(credentialState, {
    onNone: () => "none",
    onSome: (credentials) =>
      `${credentials.newApiOrigin}:${credentials.userId}:${credentials.runtimeTokenId}:${credentials.runtimeApiKey}`,
  });
}

function enterpriseOwnerKey(
  credentialState: Option.Option<FdServerRuntimeCredentialProjection>,
): string {
  return Option.match(credentialState, {
    onNone: () => "none",
    onSome: (credentials) => `${credentials.newApiOrigin}:${credentials.userId}`,
  });
}
