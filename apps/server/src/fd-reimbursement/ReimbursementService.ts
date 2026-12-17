// @effect-diagnostics nodeBuiltinImport:off - reads uploads and keeps 报销单 files on disk.
/**
 * ReimbursementService - the backend of 钉钉报销 tasks. Each task has one 报销单
 * ("claim") kept on the local service. The employee edits it in the app, the AI
 * fills in details through its tools, and only the employee's 「确认提交」 sends it
 * to DingTalk 「报销审批」, always through the employee's own dws login.
 *
 * Submitting follows the official dws approval guide: one create per confirmed
 * check, no retry after a business error, then a read-back of the saved 审批.
 *
 * @module ReimbursementService
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  type DesktopBackendConnector,
  type ReimbursementAddFilesInput,
  type ReimbursementBankAccount,
  type ReimbursementClaim,
  type ReimbursementClaimEvent,
  type ReimbursementClaimFile,
  type ReimbursementDepartment,
  type ReimbursementDraft,
  type ReimbursementEditInput,
  type ReimbursementForm,
  type ReimbursementInvoice,
  type ReimbursementListRelatedResult,
  type ReimbursementRelatedInstance,
  type ReimbursementStartResult,
  type ReimbursementSubmitInput,
  type ReimbursementSubmitResult,
  ReimbursementError,
  type ThreadId,
} from "@t3tools/contracts";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { ServerConfig } from "../config.ts";
import { CONNECTOR_ENVIRONMENT } from "../fd-codex/FdCodexChildEnvironment.ts";
import { enabledConnectors } from "../fd-codex/FdConnectorInstructions.ts";
import { ProcessRunner, type ProcessRunOutput } from "../processRunner.ts";
import {
  parseAssistantUpdate,
  REIMBURSEMENT_DEVELOPER_INSTRUCTIONS,
  REIMBURSEMENT_READ_TOOL,
  REIMBURSEMENT_REVIEW_TOOL,
  REIMBURSEMENT_TOOL_SPECS,
  REIMBURSEMENT_UPDATE_TOOL,
  type ReimbursementToolSpec,
} from "./ReimbursementAgentTools.ts";
import {
  addFiles as addClaimFiles,
  applyAssistantUpdate,
  applyEmployeeEdits,
  claimForAssistant,
  createClaim,
  draftOf,
  rememberEmployeeAmounts,
  type StoredClaim,
} from "./ReimbursementClaim.ts";
import { ReimbursementClaimStore } from "./ReimbursementClaimStore.ts";
import { parseInvoiceText, suggestCategory } from "./InvoiceText.ts";
import { looksLikePdf, readPdfLayoutText } from "./PdfInvoiceText.ts";
import {
  type AttachmentValue,
  buildCreateRequest,
  checkSavedInstance,
  type ForecastNode,
  forecastRequest,
  maskAccount,
  type ParsedReimbursementForm,
  parseForecastRoute,
  parseReimbursementSchema,
  totalOf,
  validateDraft,
} from "./ReimbursementForm.ts";

/** The DingTalk template a claim is submitted to; a near-miss name is never used instead. */
export const REIMBURSEMENT_TEMPLATE_NAME = "报销审批";
/** Set to 1 to run DingTalk's preview mode instead of submitting (QA). */
export const REIMBURSEMENT_DRY_RUN_ENV = "FD_REIMBURSEMENT_DRY_RUN";
const BANK_ACCOUNT_SECRET = "fd-reimbursement-bank-account";
const CONFIRMATION_TTL_MS = 30 * 60_000;
/** Windows passes at most 32,767 characters on a command line; dws reads the claim from one. */
const MAX_REQUEST_LENGTH = 28_000;
const RELATED_WINDOW_DAYS = 119;
const SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".heic"]);

const NOT_CONNECTED = "请先在「设置 → 连接器」里连接钉钉，再回来提交报销。";
const NO_CLAIM = "这个任务没有报销单。要报销请新建任务，在「FD Skills」里选「钉钉报销」。";
const MAYBE_SUBMITTED =
  "提交可能没有完成。请先到钉钉「工作台 → OA审批 → 我发起的」看一下，确认没有这张报销单再重新提交。";
const NOT_CREATED = "FD 去钉钉查过了，没有生成这张报销单，可以重新点「检查并提交」再提交一次。";
const CREATED_ANYWAY =
  "提交时钉钉报了错，但报销单已经生成了。请在钉钉「我发起的」里打开核对一下，不要重复提交。";
/** How long DingTalk gets to list a 审批 it made despite answering with an error. */
const CREATED_CHECK_DELAY = Duration.seconds(3);
/** How far before sending a listed 审批 may start and still count as this one (clock skew). */
const CREATED_CHECK_SLACK_MS = 30_000;
const IMAGE_NOTE = "图片：要报销的话点「添加一行」填写金额";

/** What the AI gets in a task that has a 报销单. */
export interface ReimbursementAgentRuntime {
  readonly developerInstructions: string;
  readonly tools: ReadonlyArray<ReimbursementToolSpec>;
  readonly handles: (tool: string) => boolean;
  readonly execute: (
    tool: string,
    argumentsValue: unknown,
  ) => Effect.Effect<{ readonly success: boolean; readonly text: string }>;
}

export class ReimbursementService extends Context.Service<
  ReimbursementService,
  {
    /** Opens the task's 报销单, creating it from the employee's template if it has none. */
    readonly start: (threadId: ThreadId) => Effect.Effect<ReimbursementStartResult>;
    /** Drops the task's 报销单 and its files. */
    readonly discard: (threadId: ThreadId) => Effect.Effect<void, ReimbursementError>;
    readonly addFiles: (
      input: ReimbursementAddFilesInput,
    ) => Effect.Effect<void, ReimbursementError>;
    readonly edit: (input: ReimbursementEditInput) => Effect.Effect<void, ReimbursementError>;
    readonly listRelated: (
      threadId: ThreadId,
    ) => Effect.Effect<ReimbursementListRelatedResult, ReimbursementError>;
    /** Checks the claim with DingTalk and puts it up for the employee's 「确认提交」. */
    readonly review: (
      threadId: ThreadId,
      requestedBy: "employee" | "assistant",
    ) => Effect.Effect<void, ReimbursementError>;
    readonly submit: (
      input: ReimbursementSubmitInput,
    ) => Effect.Effect<ReimbursementSubmitResult, ReimbursementError>;
    /** The task's claim now and after every change. */
    readonly claimEvents: (threadId: ThreadId) => Stream.Stream<ReimbursementClaimEvent>;
    /** Instructions and tools for the AI; none when the task has no 报销单. */
    readonly agentRuntime: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ReimbursementAgentRuntime>>;
    /** Notes the amounts an employee wrote in a message of a 报销 task. */
    readonly observeEmployeeMessage: (threadId: ThreadId, text: string) => Effect.Effect<void>;
  }
>()("t3/fd-reimbursement/ReimbursementService") {}

interface LoadedForm {
  readonly loadedAt: number;
  readonly processCode: string;
  readonly processName: string;
  readonly parsed: ParsedReimbursementForm;
  readonly applicantName: string | null;
  readonly departments: ReadonlyArray<ReimbursementDepartment>;
}

interface Preferences {
  readonly processCode?: string;
  readonly values?: Readonly<Record<string, string>>;
}

/**
 * How long a new 报销单 reuses the template and the employee's departments FD last read,
 * so 「再报一笔」 opens at once. Older than this, opening one reads them again.
 */
const FORM_FRESH_MS = 10 * 60_000;

const JsonText = Schema.fromJsonString(Schema.Unknown);
const toJson = Schema.encodeSync(JsonText);
const fromJson = Schema.decodeUnknownOption(JsonText);

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim()
    ? value.trim()
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : null;
const asArray = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

function parseJsonOutput(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const whole = fromJson(trimmed);
  if (Option.isSome(whole)) return whole.value;
  // dws can print a notice line before its JSON.
  const start = trimmed.indexOf("{");
  return start < 0 ? null : Option.getOrNull(fromJson(trimmed.slice(start)));
}

/** The useful part of a dws response: raw commands use `result`, shortcuts use `data`. */
function payloadOf(response: unknown): unknown {
  const record = asRecord(response);
  if (!record) return response;
  return record.result ?? record.data ?? record;
}

/** Depth-first search for the first record a predicate accepts. */
function findRecord(
  value: unknown,
  accept: (record: Record<string, unknown>) => boolean,
  depth = 0,
): Record<string, unknown> | null {
  if (depth > 6) return null;
  const record = asRecord(value);
  if (record && accept(record)) return record;
  const children = record ? Object.values(record) : Array.isArray(value) ? value : [];
  for (const child of children) {
    const found = findRecord(child, accept, depth + 1);
    if (found) return found;
  }
  return null;
}

function dwsProblem(response: unknown, output: ProcessRunOutput): ReimbursementError | null {
  const record = asRecord(response);
  const error = asRecord(record?.error);
  const message =
    asString(error?.message) ??
    (record?.success === false || record?.ok === false
      ? (asString(record.errorMsg) ?? asString(record.message) ?? "钉钉返回失败。")
      : null);
  if (!message && Number(output.code) === 0 && record) return null;
  const raw = (message ?? (output.stderr.trim() || "钉钉组件运行失败。")).slice(0, 300);
  const timedOut = error?.reason === "request_timeout" || /time\s?out|超时/i.test(raw);
  const text = timedOut ? "钉钉那边处理超时了。" : raw;
  const signedOut =
    error?.category === "auth" ||
    /未登录|登录已过期|重新登录|授权已失效|not logged in|unauthori[sz]ed|token (expired|invalid)/i.test(
      text,
    );
  return signedOut
    ? new ReimbursementError({ reason: "not_connected", detail: NOT_CONNECTED })
    : new ReimbursementError({
        reason: "dingtalk_failed",
        detail: timedOut ? text : `钉钉返回：${text}`,
      });
}

/**
 * The claim as one canonical string, so a confirmation matches only the content it
 * showed: the draft, which bank account, and the claim version.
 */
export function claimDigest(
  draft: ReimbursementDraft,
  claim: Pick<ReimbursementClaim, "version" | "bankAccount">,
): string {
  return NodeCrypto.createHash("sha256")
    .update(toJson({ draft, version: claim.version, bankAccount: claim.bankAccount }))
    .digest("hex");
}

function departmentsOf(self: unknown): {
  readonly name: string | null;
  readonly departments: ReadonlyArray<ReimbursementDepartment>;
} {
  const employee = asRecord(asRecord(asArray(self)[0])?.orgEmployeeModel);
  const departments = asArray(employee?.depts).flatMap((entry) => {
    const record = asRecord(entry);
    const id = asString(record?.deptId);
    const name = asString(record?.deptName) ?? asString(record?.deptPathName);
    return id && name ? [{ id, name }] : [];
  });
  return { name: asString(employee?.orgUserName), departments };
}

function relatedStatus(record: Record<string, unknown>): string | null {
  const status = asString(record.processInstanceStatus);
  if (status === "RUNNING") return "审批中";
  if (status === "COMPLETED" && asString(record.processInstanceResult) === "agree") return "已通过";
  return null;
}

/** Reminders shown with the preview; none of them blocks submitting. */
function previewWarnings(form: ParsedReimbursementForm, draft: ReimbursementDraft): string[] {
  const warnings: string[] = [];
  const hospitality = draft.rows
    .map((row, index) => (/招待/.test(row.category) ? index + 1 : null))
    .filter((index): index is number => index !== null);
  if (hospitality.length > 0) {
    warnings.push(
      `第 ${hospitality.join("、")} 行是业务招待费：请确认费用明细写清了时间、地点、人物和事由。`,
    );
  }
  const relate = form.fields.find((field) => field.kind === "relate");
  const related = draft.values.find((entry) => entry.label === relate?.label)?.value.trim();
  if (relate && !related && draft.rows.some((row) => /采购|借款/.test(row.category))) {
    warnings.push(`采购或冲抵借款通常要在「${relate.label}」里关联对应的审批单。`);
  }
  return warnings;
}

/** The bank account secret entered for one task's claim. */
function claimBankAccountSecret(threadId: ThreadId): string | null {
  const segment = toSafeThreadAttachmentSegment(threadId);
  return segment ? `${BANK_ACCOUNT_SECRET}-${segment}` : null;
}

function fileKindOf(name: string): ReimbursementClaimFile["kind"] | null {
  const extension = NodePath.extname(name).toLowerCase();
  if (extension === ".pdf") return "pdf";
  return IMAGE_EXTENSIONS.has(extension) ? "image" : null;
}

const refusal = (problems: ReadonlyArray<string>) =>
  new ReimbursementError({ reason: "invalid_draft", detail: problems.join("\n") || "改不了。" });

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const processRunner = yield* ProcessRunner;
  const secrets = yield* ServerSecretStore;
  const platform = yield* HostProcessPlatform;
  const hostEnvironment = yield* HostProcessEnvironment;

  const preferencesPath = NodePath.join(config.stateDir, "fd-reimbursement", "preferences.json");
  const store = new ReimbursementClaimStore(config.stateDir);
  const mutation = yield* Semaphore.make(1);
  const withLock = mutation.withPermits(1);
  let formCache: LoadedForm | null = null;
  /** The checked route of each review, by digest; submit needs its chosen approvers. */
  const routes = new Map<string, ReadonlyArray<ForecastNode>>();
  let lastSweepAt = 0;

  const newId = () => NodeCrypto.randomUUID();

  const dingtalkConnector = Effect.fn("Reimbursement.connector")(function* () {
    const connectors = (config.fdConnectors ?? []).filter((entry) => entry.id === "dingtalk");
    const enabled = yield* Effect.promise(() => enabledConnectors(connectors));
    const connector = enabled[0];
    if (!connector) {
      return yield* new ReimbursementError({ reason: "not_connected", detail: NOT_CONNECTED });
    }
    return connector;
  });

  const runDws = (
    connector: DesktopBackendConnector,
    args: ReadonlyArray<string>,
    timeoutSeconds = 60,
  ): Effect.Effect<unknown, ReimbursementError> =>
    processRunner
      .run({
        command: NodePath.join(connector.binPath, platform === "win32" ? "dws.exe" : "dws"),
        args: [...args, "--format", "json"],
        env: CONNECTOR_ENVIRONMENT.dingtalk(connector.configDir),
        timeout: Duration.seconds(timeoutSeconds),
        maxOutputBytes: 8 * 1024 * 1024,
      })
      .pipe(
        Effect.mapError(
          () =>
            new ReimbursementError({
              reason: "dingtalk_failed",
              detail: "钉钉组件没有响应，请稍后再试。",
            }),
        ),
        Effect.flatMap((output) => {
          const response = parseJsonOutput(output.stdout) ?? parseJsonOutput(output.stderr);
          const problem = dwsProblem(response, output);
          return problem ? Effect.fail(problem) : Effect.succeed(response);
        }),
      );

  const readPreferences = Effect.promise(async (): Promise<Preferences> => {
    try {
      const parsed = asRecord(
        Option.getOrNull(fromJson(await NodeFSP.readFile(preferencesPath, "utf8"))),
      );
      const values = asRecord(parsed?.values) ?? {};
      return {
        ...(asString(parsed?.processCode) ? { processCode: asString(parsed?.processCode)! } : {}),
        values: Object.fromEntries(
          Object.entries(values).flatMap(([key, value]) =>
            typeof value === "string" ? [[key, value]] : [],
          ),
        ),
      };
    } catch {
      return {};
    }
  });

  const writePreferences = (preferences: Preferences) =>
    Effect.promise(async () => {
      await NodeFSP.mkdir(NodePath.dirname(preferencesPath), { recursive: true });
      const temporary = `${preferencesPath}.${NodeCrypto.randomUUID()}.tmp`;
      await NodeFSP.writeFile(temporary, `${toJson(preferences)}\n`, "utf8");
      await NodeFSP.rename(temporary, preferencesPath);
    }).pipe(Effect.ignore);

  const readSecretText = (name: string) =>
    secrets.get(name).pipe(
      Effect.map((value) =>
        Option.isSome(value) ? new TextDecoder().decode(value.value).trim() || null : null,
      ),
      Effect.orElseSucceed(() => null),
    );
  const readSavedBankAccount = readSecretText(BANK_ACCOUNT_SECRET);

  const formSchemaOf = (connector: DesktopBackendConnector, processCode: string) =>
    runDws(connector, ["oa", "approval", "form-schema", "--process-code", processCode]).pipe(
      Effect.map((response) => asRecord(payloadOf(response))),
    );

  /**
   * The 报销审批 template and who the employee is. The three DingTalk reads run side by side:
   * the template FD used before is read while the search confirms it is still the employee's.
   */
  const loadForm = Effect.fn("Reimbursement.loadForm")(function* (
    connector: DesktopBackendConnector,
    options: { readonly maxAgeMs: number },
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (formCache && now - formCache.loadedAt <= options.maxAgeMs) return formCache;
    const preferences = yield* readPreferences;
    const remembered = preferences.processCode ?? null;
    const [search, rememberedSchema, selfResponse] = yield* Effect.all(
      [
        runDws(connector, ["oa", "+search-forms", "--query", "报销"]),
        remembered
          ? formSchemaOf(connector, remembered).pipe(Effect.option)
          : Effect.succeed(Option.none()),
        runDws(connector, ["contact", "user", "get-self"]),
      ],
      { concurrency: "unbounded" },
    );
    const forms = asArray(asRecord(payloadOf(search))?.forms).flatMap((entry) => {
      const record = asRecord(entry);
      const processCode = asString(record?.processCode);
      const name = asString(record?.name);
      return processCode && name ? [{ processCode, name }] : [];
    });
    const chosen =
      forms.find((form) => form.processCode === remembered) ??
      forms.find((form) => form.name === REIMBURSEMENT_TEMPLATE_NAME);
    if (!chosen) {
      return yield* new ReimbursementError({
        reason: "dingtalk_failed",
        detail: `你的钉钉里没有找到「${REIMBURSEMENT_TEMPLATE_NAME}」模板。`,
      });
    }
    const schema =
      chosen.processCode === remembered && Option.isSome(rememberedSchema)
        ? rememberedSchema.value
        : yield* formSchemaOf(connector, chosen.processCode);
    const parsed = parseReimbursementSchema(asString(schema?.content) ?? "");
    const self = departmentsOf(payloadOf(selfResponse));
    if (chosen.processCode !== remembered) {
      yield* writePreferences({ ...preferences, processCode: chosen.processCode });
    }
    formCache = {
      loadedAt: now,
      processCode: chosen.processCode,
      processName: asString(schema?.processName) ?? chosen.name,
      parsed,
      applicantName: self.name,
      departments: self.departments,
    };
    return formCache;
  });

  /** The template as a claim shows it, or why a claim cannot be started. */
  const readForm = Effect.fn("Reimbursement.readForm")(function* (
    connector: DesktopBackendConnector,
  ) {
    const loaded = yield* loadForm(connector, { maxAgeMs: FORM_FRESH_MS });
    const { parsed } = loaded;
    if (parsed.blockers.length > 0 || !parsed.table || !parsed.attachmentLabel) {
      return {
        status: "unavailable" as const,
        reason: "template_unsupported" as const,
        message: `这个报销模板暂时不能从 FD 提交，请在钉钉里填写：\n${parsed.blockers.join("\n")}`,
      };
    }
    if (loaded.departments.length === 0) {
      return {
        status: "unavailable" as const,
        reason: "dingtalk_failed" as const,
        message: "读不到你在钉钉里的部门，请稍后再试。",
      };
    }
    const preferences = yield* readPreferences;
    const remembered = parsed.fields.flatMap((field) => {
      const value = preferences.values?.[field.label];
      if (!value) return [];
      if (field.kind === "select" && field.options.includes(value)) {
        return [{ label: field.label, value }];
      }
      return field.role === "bank_name" ? [{ label: field.label, value }] : [];
    });
    const savedAccount = yield* readSavedBankAccount;
    const form: ReimbursementForm = {
      processCode: loaded.processCode,
      processName: loaded.processName,
      applicantName: loaded.applicantName,
      departments: loaded.departments,
      fields: parsed.fields,
      table: parsed.table,
      attachmentLabel: parsed.attachmentLabel,
      remembered,
      savedBankAccount: savedAccount ? maskAccount(savedAccount) : null,
    };
    return { status: "ready" as const, form, savedAccount };
  });

  const getStored = (threadId: ThreadId) => Effect.promise(() => store.get(threadId));
  const requireStored = (threadId: ThreadId) =>
    getStored(threadId).pipe(
      Effect.flatMap((stored) =>
        stored
          ? Effect.succeed(stored)
          : Effect.fail(new ReimbursementError({ reason: "no_claim", detail: NO_CLAIM })),
      ),
    );
  const putStored = (stored: StoredClaim) => Effect.promise(() => store.put(stored));

  const sweepIfDue = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - lastSweepAt < SWEEP_INTERVAL_MS) return;
    lastSweepAt = now;
    yield* Effect.promise(() => store.sweep(now)).pipe(Effect.ignore, Effect.forkDetach);
  });

  const start: ReimbursementService["Service"]["start"] = (threadId) =>
    Effect.gen(function* () {
      yield* sweepIfDue;
      const existing = yield* getStored(threadId);
      if (existing) return { status: "ready" as const, claim: existing.claim };
      const connector = yield* dingtalkConnector();
      const result = yield* readForm(connector);
      if (result.status !== "ready") return result;
      const now = yield* Clock.currentTimeMillis;
      const bankAccount: ReimbursementBankAccount | null = result.savedAccount
        ? { masked: maskAccount(result.savedAccount), source: "saved" }
        : null;
      return yield* withLock(
        Effect.gen(function* () {
          const raced = yield* getStored(threadId);
          if (raced) return { status: "ready" as const, claim: raced.claim };
          const claim = createClaim({ threadId, form: result.form, bankAccount, now });
          yield* putStored({ claim, employeeAmounts: [] });
          return { status: "ready" as const, claim };
        }),
      );
    }).pipe(
      Effect.catch((error: ReimbursementError) =>
        Effect.succeed({
          status: "unavailable" as const,
          reason:
            error.reason === "not_connected"
              ? ("not_connected" as const)
              : error.detail.includes("没有找到")
                ? ("template_missing" as const)
                : ("dingtalk_failed" as const),
          message: error.detail,
        }),
      ),
      Effect.withSpan("Reimbursement.start"),
    );

  const discard: ReimbursementService["Service"]["discard"] = (threadId) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* getStored(threadId);
        if (stored?.claim.submitting) {
          return yield* new ReimbursementError({
            reason: "invalid_draft",
            detail: "这张报销单正在提交，请稍等。",
          });
        }
        yield* Effect.promise(() => store.delete(threadId));
        const secret = claimBankAccountSecret(threadId);
        if (secret) yield* secrets.remove(secret).pipe(Effect.ignore);
      }),
    ).pipe(Effect.withSpan("Reimbursement.discard"));

  const analyzeFile = (
    path: string,
    name: string,
    kind: ReimbursementClaimFile["kind"],
    categoryOptions: ReadonlyArray<string>,
  ): Effect.Effect<{
    readonly invoice: ReimbursementInvoice | null;
    readonly note: string | null;
  }> =>
    Effect.promise(async () => {
      if (kind === "image") return { invoice: null, note: IMAGE_NOTE };
      try {
        const bytes = await NodeFSP.readFile(path);
        if (!looksLikePdf(bytes)) return { invoice: null, note: "这不是有效的 PDF 文件。" };
        const document = parseInvoiceText(await readPdfLayoutText(bytes), name);
        if (!document) {
          return { invoice: null, note: "没认出发票金额：要报销的话点「添加一行」填写金额" };
        }
        const invoice: ReimbursementInvoice = {
          kind: document.kind,
          title: document.title,
          invoiceNumber: document.invoiceNumber,
          issueDate: document.issueDate,
          seller: document.seller,
          buyer: document.buyer,
          items: document.items.slice(0, 10),
          servicePeriod: document.servicePeriod,
          amount: document.amount,
          amountVerified: document.amountVerified,
          suggestedCategory: suggestCategory(document, categoryOptions),
        };
        const note = !invoice.amount
          ? "没认出发票金额：请在对应行填写金额"
          : invoice.amount.currency !== "CNY"
            ? "外币发票：请填写实际扣款的人民币金额"
            : !invoice.amountVerified
              ? "金额和大写没对上：请核对这一行的金额"
              : null;
        return { invoice, note };
      } catch {
        return { invoice: null, note: "PDF 读不出文字：要报销的话点「添加一行」填写金额" };
      }
    });

  const addFiles: ReimbursementService["Service"]["addFiles"] = (input) =>
    Effect.gen(function* () {
      const before = yield* requireStored(input.threadId);
      const categoryOptions = before.claim.form.table.categoryOptions;
      const imported: Array<{ file: ReimbursementClaimFile; path: string }> = [];
      const removeImported = Effect.promise(() =>
        Promise.all(imported.map((entry) => NodeFSP.rm(entry.path, { force: true }))),
      );
      for (const file of input.files) {
        const kind = fileKindOf(file.name);
        const pending =
          parseThreadSegmentFromAttachmentId(file.attachmentId) ===
          PENDING_ATTACHMENT_THREAD_SEGMENT
            ? resolveAttachmentPathById({
                attachmentsDir: config.attachmentsDir,
                attachmentId: file.attachmentId,
              })
            : null;
        if (!kind || !pending) {
          yield* removeImported;
          return yield* new ReimbursementError({
            reason: "file_missing",
            detail: !kind
              ? `「${file.name}」不是 PDF 或图片，不能作为报销附件。`
              : `「${file.name}」没有上传成功，请重新添加。`,
          });
        }
        const copied = yield* Effect.tryPromise({
          try: () => store.importFile(input.threadId, pending),
          catch: () =>
            new ReimbursementError({
              reason: "file_missing",
              detail: `「${file.name}」保存失败，请重新添加。`,
            }),
        }).pipe(Effect.tapError(() => removeImported));
        const analyzed = yield* analyzeFile(copied.path, file.name, kind, categoryOptions);
        imported.push({
          path: copied.path,
          file: { id: copied.id, name: file.name, kind, ...analyzed },
        });
        // The copy is the claim's now; the upload would only wait a day to expire.
        yield* Effect.promise(() => NodeFSP.rm(pending, { force: true }).catch(() => undefined));
      }
      const now = yield* Clock.currentTimeMillis;
      yield* withLock(
        Effect.gen(function* () {
          const stored = yield* requireStored(input.threadId);
          const result = addClaimFiles(
            stored.claim,
            imported.map((entry) => entry.file),
            { now, newId },
          );
          if (!result.ok) return yield* refusal(result.problems);
          yield* putStored({ ...stored, claim: result.claim });
        }),
      ).pipe(Effect.tapError(() => removeImported));
    }).pipe(Effect.withSpan("Reimbursement.addFiles"));

  const edit: ReimbursementService["Service"]["edit"] = (input) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* requireStored(input.threadId);
        const now = yield* Clock.currentTimeMillis;
        const result = applyEmployeeEdits(stored.claim, input.edits, {
          now,
          newId,
          maskAccount,
        });
        if (!result.ok) return yield* refusal(result.problems);
        if (result.bankAccount) {
          const secret = claimBankAccountSecret(input.threadId);
          if (!secret) return yield* refusal(["这个任务不能保存银行账号。"]);
          yield* secrets
            .set(secret, new TextEncoder().encode(result.bankAccount))
            .pipe(Effect.mapError(() => refusal(["银行账号没有保存成功，请再试一次。"])));
        }
        if (result.claim === stored.claim) return;
        const next = { ...stored, claim: result.claim };
        yield* putStored(next);
        if (input.edits.some((entry) => entry.type === "remove_file")) {
          yield* Effect.promise(() => store.pruneFiles(next));
        }
      }),
    ).pipe(Effect.withSpan("Reimbursement.edit"));

  const listRelated: ReimbursementService["Service"]["listRelated"] = () =>
    Effect.gen(function* () {
      const connector = yield* dingtalkConnector();
      const loaded = yield* loadForm(connector, { maxAgeMs: Number.POSITIVE_INFINITY });
      const now = yield* Clock.currentTimeMillis;
      const start = DateTime.formatIso(DateTime.makeUnsafe(now - RELATED_WINDOW_DAYS * 86_400_000));
      const end = DateTime.formatIso(DateTime.makeUnsafe(now));
      const instances: ReimbursementRelatedInstance[] = [];
      for (const template of loaded.parsed.relateTemplates) {
        const listed = payloadOf(
          yield* runDws(connector, [
            "oa",
            "approval",
            "list-initiated",
            "--process-code",
            template.id,
            "--start",
            start,
            "--end",
            end,
            "--cursor",
            "0",
            "--limit",
            "20",
          ]),
        );
        for (const entry of asArray(asRecord(listed)?.processInstanceList)) {
          const record = asRecord(entry);
          const processInstanceId = asString(record?.processInstanceId);
          const status = record ? relatedStatus(record) : null;
          if (!record || !processInstanceId || !status) continue;
          instances.push({
            processInstanceId,
            title: (asString(record.processInstanceTitle) ?? template.name).slice(0, 200),
            templateName: template.name,
            createdAt: Number(record.processInstanceCreateTime) || 0,
            status,
          });
        }
      }
      instances.sort((left, right) => right.createdAt - left.createdAt);
      return { instances: instances.slice(0, 60) };
    }).pipe(Effect.withSpan("Reimbursement.listRelated"));

  /** The full bank account the claim uses: the one typed for it, or the saved one. */
  const bankAccountOf = (claim: ReimbursementClaim) => {
    if (!claim.bankAccount) return Effect.succeed(null);
    if (claim.bankAccount.source === "saved") return readSavedBankAccount;
    const secret = claimBankAccountSecret(claim.threadId);
    return secret ? readSecretText(secret) : Effect.succeed(null);
  };

  /** Everything DingTalk needs for the claim, checked against the template as it is now. */
  const prepare = Effect.fn("Reimbursement.prepare")(function* (
    connector: DesktopBackendConnector,
    claim: ReimbursementClaim,
  ) {
    if (claim.problems.length > 0) return yield* refusal(claim.problems);
    const loaded = yield* loadForm(connector, { maxAgeMs: Number.POSITIVE_INFINITY });
    if (loaded.processCode !== claim.form.processCode) {
      return yield* new ReimbursementError({
        reason: "invalid_draft",
        detail: "钉钉里的报销模板已经更新，请新建任务重新填写这张报销单。",
      });
    }
    const draft = draftOf(claim);
    const account = yield* bankAccountOf(claim);
    const accountField = loaded.parsed.fields.find((field) => field.role === "bank_account");
    if (claim.bankAccount && !account) {
      return yield* refusal(["找不到这张报销单的银行账号，请在报销单里重新填写。"]);
    }
    const values = new Map(draft.values.map((entry) => [entry.label, entry.value.trim()]));
    if (accountField && account) values.set(accountField.label, account);
    const problems = [
      ...validateDraft(
        loaded.parsed,
        {
          ...draft,
          values: [...values].map(([label, value]) => ({ label, value })),
        },
        { savedBankAccount: false },
      ),
      ...(loaded.departments.some((department) => department.id === draft.deptId)
        ? []
        : ["请选择提交部门。"]),
    ];
    if (problems.length > 0) return yield* refusal(problems);
    const paths: Array<{
      readonly file: ReimbursementDraft["files"][number];
      readonly path: string;
    }> = [];
    for (const file of draft.files) {
      const path = yield* Effect.promise(() => store.filePath(claim.threadId, file.attachmentId));
      if (!path) {
        return yield* new ReimbursementError({
          reason: "file_missing",
          detail: `「${file.name}」找不到了，请删掉后重新添加。`,
        });
      }
      paths.push({ file, path });
    }
    return { loaded, draft, values: values as ReadonlyMap<string, string>, paths };
  });

  const requestTooLong = (length: number, fileCount: number) =>
    length + fileCount * 220 > MAX_REQUEST_LENGTH
      ? new ReimbursementError({
          reason: "invalid_draft",
          detail: "这张报销单内容太多，请减少明细行或缩短费用明细，或者分成两张提交。",
        })
      : null;

  const review: ReimbursementService["Service"]["review"] = (threadId, requestedBy) =>
    Effect.gen(function* () {
      const { claim } = yield* requireStored(threadId);
      if (claim.submission && !claim.submission.dryRun) {
        return yield* new ReimbursementError({
          reason: "already_submitted",
          detail: "这张报销单已经提交到钉钉了。",
        });
      }
      if (claim.submitting) return yield* refusal(["这张报销单正在提交，请稍等。"]);
      const connector = yield* dingtalkConnector();
      const { loaded, draft, values } = yield* prepare(connector, claim);
      const request = buildCreateRequest({
        processCode: loaded.processCode,
        deptId: Number(draft.deptId),
        form: loaded.parsed,
        values,
        rows: draft.rows,
        attachments: [],
        route: [],
      });
      const tooLong = requestTooLong(toJson(request).length, draft.files.length);
      if (tooLong) return yield* tooLong;
      const route = parseForecastRoute(
        payloadOf(
          yield* runDws(connector, [
            "oa",
            "approval",
            "forecast-process",
            "--request",
            toJson(forecastRequest(request)),
          ]),
        ),
      );
      if (route.length === 0) {
        return yield* new ReimbursementError({
          reason: "dingtalk_failed",
          detail: "钉钉没有返回审批流程，请稍后再试。",
        });
      }
      const unset = route.find(
        (node) => node.selectionRequired && (node.selection?.userIds.length ?? 0) === 0,
      );
      if (unset) {
        return yield* new ReimbursementError({
          reason: "invalid_draft",
          detail: `审批流程里的「${unset.name}」需要你自己选人，FD 暂不支持，请在钉钉里提交这张报销单。`,
        });
      }
      const digest = claimDigest(draft, claim);
      const now = yield* Clock.currentTimeMillis;
      yield* withLock(
        Effect.gen(function* () {
          const stored = yield* requireStored(threadId);
          if (stored.claim.version !== claim.version) {
            return yield* new ReimbursementError({
              reason: "stale_confirmation",
              detail: "报销单刚刚又改过了，请再检查一次。",
            });
          }
          routes.set(digest, route);
          yield* putStored({
            ...stored,
            claim: {
              ...stored.claim,
              review: {
                route: route.map(({ name, kind, people }) => ({ name, kind, people })),
                ...totalOf(draft.rows),
                digest,
                warnings: previewWarnings(loaded.parsed, draft),
                version: claim.version,
                requestedBy,
                at: now,
              },
              submitFailure: null,
            },
          });
        }),
      );
    }).pipe(Effect.withSpan("Reimbursement.review"));

  const uploadAttachment = (
    connector: DesktopBackendConnector,
    file: { readonly name: string },
    filePath: string,
  ) =>
    runDws(
      connector,
      ["oa", "approval", "attachment", "upload", "--file", filePath, "--file-name", file.name],
      180,
    ).pipe(
      Effect.flatMap((response) => {
        const found = findRecord(response, (record) => "fileId" in record && "spaceId" in record);
        const attachment: AttachmentValue | null = found
          ? {
              spaceId: asString(found.spaceId) ?? "",
              fileName: asString(found.fileName) ?? file.name,
              fileSize: asString(found.fileSize) ?? "",
              fileType: asString(found.fileType) ?? "",
              fileId: asString(found.fileId) ?? "",
            }
          : null;
        return attachment?.spaceId && attachment.fileId
          ? Effect.succeed(attachment)
          : Effect.fail(
              new ReimbursementError({
                reason: "dingtalk_failed",
                detail: `附件「${file.name}」上传后钉钉没有返回文件信息。`,
              }),
            );
      }),
      Effect.mapError(
        (error) =>
          new ReimbursementError({
            reason: error.reason,
            detail: `附件「${file.name}」上传失败：${error.detail}`,
          }),
      ),
    );

  /** After a submit: remember the choices and the bank account for the next claim. */
  const remember = (
    form: ParsedReimbursementForm,
    processCode: string,
    values: ReadonlyMap<string, string>,
  ) =>
    Effect.gen(function* () {
      const remembered: Record<string, string> = {};
      for (const field of form.fields) {
        const value = values.get(field.label)?.trim();
        if (value && (field.kind === "select" || field.role === "bank_name")) {
          remembered[field.label] = value;
        }
      }
      yield* writePreferences({ processCode, values: remembered });
      const accountField = form.fields.find((field) => field.role === "bank_account");
      const account = accountField ? values.get(accountField.label)?.replace(/\s+/g, "") : null;
      if (account) {
        yield* secrets
          .set(BANK_ACCOUNT_SECRET, new TextEncoder().encode(account))
          .pipe(Effect.ignore);
      }
    });

  /** Updates the stored claim under the lock, whatever happened to it meanwhile. */
  const updateClaim = (
    threadId: ThreadId,
    change: (claim: ReimbursementClaim) => ReimbursementClaim,
  ) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* getStored(threadId);
        if (stored) yield* putStored({ ...stored, claim: change(stored.claim) });
      }),
    );

  /**
   * After DingTalk answered a create with an error: whether it made the 报销单 anyway. Looks
   * for one this employee started from the template since FD sent it. One found is taken as
   * this claim's; none means it is safe to submit again; anything else cannot be told apart.
   */
  const findCreated = (
    connector: DesktopBackendConnector,
    processCode: string,
    sentAt: number,
  ): Effect.Effect<
    | { readonly status: "created"; readonly processInstanceId: string }
    | { readonly status: "none" | "unknown" }
  > =>
    Effect.gen(function* () {
      yield* Effect.sleep(CREATED_CHECK_DELAY);
      const now = yield* Clock.currentTimeMillis;
      const since = sentAt - CREATED_CHECK_SLACK_MS;
      const listed = payloadOf(
        yield* runDws(connector, [
          "oa",
          "approval",
          "list-initiated",
          "--process-code",
          processCode,
          "--start",
          DateTime.formatIso(DateTime.makeUnsafe(since)),
          "--end",
          DateTime.formatIso(DateTime.makeUnsafe(now + 60_000)),
          "--cursor",
          "0",
          "--limit",
          "20",
        ]),
      );
      const list = asRecord(listed)?.processInstanceList;
      if (!Array.isArray(list)) return { status: "unknown" as const };
      const ids = list.flatMap((entry) => {
        const record = asRecord(entry);
        const id = asString(record?.processInstanceId);
        const createdAt = Number(record?.processInstanceCreateTime) || 0;
        return id && (createdAt === 0 || createdAt >= since) ? [id] : [];
      });
      if (ids.length === 0) return { status: "none" as const };
      if (ids.length === 1) return { status: "created" as const, processInstanceId: ids[0]! };
      return { status: "unknown" as const };
    }).pipe(Effect.orElseSucceed(() => ({ status: "unknown" as const })));

  /** Ends a submit DingTalk was asked to create: the reason stays on the claim. */
  const failSubmit = (
    threadId: ThreadId,
    error: ReimbursementError,
    inDingTalk: "none" | "unknown",
    note: string | null,
  ) =>
    Effect.gen(function* () {
      const detail = note ? `${error.detail}\n${note}` : error.detail;
      const at = yield* Clock.currentTimeMillis;
      yield* updateClaim(threadId, (current) => ({
        ...current,
        submitting: false,
        review: null,
        submitFailure: { message: detail, inDingTalk, at },
      }));
      return yield* new ReimbursementError({ reason: error.reason, detail });
    });

  const submit: ReimbursementService["Service"]["submit"] = (input) =>
    Effect.gen(function* () {
      const { threadId, digest } = input;
      const now = yield* Clock.currentTimeMillis;
      // Check and claim in one step under the lock, so two clicks cannot both submit.
      const { claim, route } = yield* withLock(
        Effect.gen(function* () {
          const stored = yield* requireStored(threadId);
          const current = stored.claim;
          if (current.submission && !current.submission.dryRun) {
            return yield* new ReimbursementError({
              reason: "already_submitted",
              detail: "这张报销单已经提交过了。",
            });
          }
          if (current.submitting) {
            return yield* new ReimbursementError({
              reason: "already_submitted",
              detail: "这张报销单正在提交，请稍等。",
            });
          }
          const checked = current.review;
          const checkedRoute = routes.get(digest);
          if (
            !checked ||
            checked.digest !== digest ||
            checked.version !== current.version ||
            !checkedRoute ||
            now - checked.at > CONFIRMATION_TTL_MS
          ) {
            return yield* new ReimbursementError({
              reason: "stale_confirmation",
              detail: "报销单和检查时不一样了，或者检查已超过 30 分钟，请重新点「检查并提交」。",
            });
          }
          const next = { ...current, submitting: true };
          yield* putStored({ ...stored, claim: next });
          return { claim: next, route: checkedRoute };
        }),
      );
      // Until DingTalk is asked to create the 审批, a failure leaves the check usable.
      const release = updateClaim(threadId, (current) => ({ ...current, submitting: false }));

      const connector = yield* dingtalkConnector().pipe(Effect.tapError(() => release));
      const { loaded, draft, values, paths } = yield* prepare(connector, claim).pipe(
        Effect.tapError(() => release),
      );
      if (claimDigest(draft, claim) !== digest) {
        yield* release;
        return yield* new ReimbursementError({
          reason: "stale_confirmation",
          detail: "报销单和检查时不一样了，请重新点「检查并提交」。",
        });
      }
      const dryRun = hostEnvironment[REIMBURSEMENT_DRY_RUN_ENV] === "1";
      const attachments: AttachmentValue[] = [];
      for (const { file, path } of paths) {
        if (dryRun) {
          const size = yield* Effect.promise(() => NodeFSP.stat(path).then((stat) => stat.size));
          attachments.push({
            spaceId: "dry-run",
            fileName: file.name,
            fileSize: String(size),
            fileType: NodePath.extname(file.name).slice(1).toLowerCase(),
            fileId: "dry-run",
          });
          continue;
        }
        attachments.push(
          yield* uploadAttachment(connector, file, path).pipe(Effect.tapError(() => release)),
        );
      }
      const request = buildCreateRequest({
        processCode: loaded.processCode,
        deptId: Number(draft.deptId),
        form: loaded.parsed,
        values,
        rows: draft.rows,
        attachments,
        route,
      });
      routes.delete(digest);
      const sentAt = yield* Clock.currentTimeMillis;
      const { created, createdAnyway } = yield* runDws(
        connector,
        [
          "oa",
          "approval",
          "create-instance",
          "--request",
          toJson(request),
          dryRun ? "--dry-run" : "--yes",
        ],
        120,
      ).pipe(
        Effect.map((response) => ({ created: response, createdAnyway: false })),
        // DingTalk may have created it anyway: look before telling the employee anything,
        // and never offer the same check again.
        Effect.catch((error: ReimbursementError) =>
          dryRun || error.reason === "not_connected"
            ? failSubmit(threadId, error, "none", null)
            : findCreated(connector, loaded.processCode, sentAt).pipe(
                Effect.flatMap((found) =>
                  found.status === "created"
                    ? Effect.succeed({
                        created: { processInstanceId: found.processInstanceId } as unknown,
                        createdAnyway: true,
                      })
                    : failSubmit(
                        threadId,
                        error,
                        found.status,
                        found.status === "none" ? NOT_CREATED : MAYBE_SUBMITTED,
                      ),
                ),
              ),
        ),
      );
      if (!dryRun) yield* remember(loaded.parsed, loaded.processCode, values);

      const rowsExpected = draft.rows.length;
      const attachmentsExpected = attachments.length;
      let result: ReimbursementSubmitResult;
      if (dryRun) {
        result = {
          processInstanceId: null,
          title: null,
          dryRun: true,
          verification: {
            rowsExpected,
            rowsWithAmount: rowsExpected,
            attachmentsExpected,
            attachmentsSaved: attachmentsExpected,
          },
          warnings: ["这是预演：钉钉只检查了内容，没有真的提交。"],
        };
      } else {
        const warnings: string[] = createdAnyway ? [CREATED_ANYWAY] : [];
        const idRecord = findRecord(
          created,
          (record) => asString(record.processInstanceId) !== null,
        );
        const processInstanceId =
          asString(idRecord?.processInstanceId) ?? asString(payloadOf(created)) ?? null;
        let title: string | null = null;
        let saved = { rowsWithAmount: 0, attachmentsSaved: 0 };
        if (!processInstanceId) {
          warnings.push("钉钉没有返回审批单号，请到钉钉「我发起的」里确认这张报销单。");
        } else {
          const detail = yield* runDws(connector, [
            "oa",
            "approval",
            "detail",
            "--instance-id",
            processInstanceId,
          ]).pipe(Effect.option);
          if (Option.isNone(detail)) {
            warnings.push("报销单已经提交，但 FD 暂时读不回内容，请到钉钉里看一下。");
          } else {
            const detailResult = payloadOf(detail.value);
            title = asString(asRecord(detailResult)?.title);
            saved = checkSavedInstance(detailResult, loaded.parsed);
            if (saved.rowsWithAmount < rowsExpected) {
              warnings.push(
                "钉钉里这张报销单的金额没有全部保存下来，请在钉钉里打开核对；如有问题可在钉钉里撤销后重新提交。",
              );
            }
            if (saved.attachmentsSaved < attachmentsExpected) {
              warnings.push("钉钉里这张报销单的附件少了，请在钉钉里打开核对。");
            }
          }
        }
        result = {
          processInstanceId,
          title,
          dryRun: false,
          verification: {
            rowsExpected,
            rowsWithAmount: saved.rowsWithAmount,
            attachmentsExpected,
            attachmentsSaved: saved.attachmentsSaved,
          },
          warnings,
        };
      }
      const at = yield* Clock.currentTimeMillis;
      yield* updateClaim(threadId, (current) => ({
        ...current,
        submitting: false,
        review: null,
        submission: { ...result, at },
        submitFailure: null,
      }));
      return result;
    }).pipe(Effect.withSpan("Reimbursement.submit"));

  const claimEvents: ReimbursementService["Service"]["claimEvents"] = (threadId) =>
    Stream.callback<ReimbursementClaimEvent>((queue) =>
      Effect.acquireRelease(
        Effect.gen(function* () {
          const unsubscribe = store.subscribe(threadId, (stored) => {
            Queue.offerUnsafe(queue, { claim: stored?.claim ?? null });
          });
          const current = yield* getStored(threadId);
          Queue.offerUnsafe(queue, { claim: current?.claim ?? null });
          return unsubscribe;
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    );

  const observeEmployeeMessage: ReimbursementService["Service"]["observeEmployeeMessage"] = (
    threadId,
    text,
  ) =>
    withLock(
      Effect.gen(function* () {
        const stored = yield* getStored(threadId);
        if (!stored) return;
        const amounts = rememberEmployeeAmounts(stored, text);
        if (amounts) yield* putStored({ ...stored, employeeAmounts: amounts });
      }),
    ).pipe(Effect.ignore);

  const readForAssistant = (threadId: ThreadId) =>
    getStored(threadId).pipe(
      Effect.map((stored) => (stored ? JSON.stringify(claimForAssistant(stored.claim)) : NO_CLAIM)),
    );

  const executeTool = (
    threadId: ThreadId,
    tool: string,
    argumentsValue: unknown,
  ): Effect.Effect<{ readonly success: boolean; readonly text: string }> => {
    switch (tool) {
      case REIMBURSEMENT_READ_TOOL:
        return readForAssistant(threadId).pipe(Effect.map((text) => ({ success: true, text })));
      case REIMBURSEMENT_UPDATE_TOOL: {
        const update = parseAssistantUpdate(argumentsValue);
        if (!update) {
          return Effect.succeed({ success: false, text: "参数要是一个对象。" });
        }
        return withLock(
          Effect.gen(function* () {
            const stored = yield* getStored(threadId);
            if (!stored) return { success: false, text: NO_CLAIM };
            const now = yield* Clock.currentTimeMillis;
            const result = applyAssistantUpdate(stored, update, { now, newId });
            if (!result.ok) {
              return {
                success: false,
                text: `没有修改，原因：\n${result.problems.map((problem) => `- ${problem}`).join("\n")}`,
              };
            }
            yield* putStored({ ...stored, claim: result.claim });
            return {
              success: true,
              text: `已更新，员工在右边能看到标黄的改动。现在的报销单：\n${JSON.stringify(claimForAssistant(result.claim))}`,
            };
          }),
        );
      }
      case REIMBURSEMENT_REVIEW_TOOL:
        return review(threadId, "assistant").pipe(
          Effect.flatMap(() => getStored(threadId)),
          Effect.map((stored) => {
            const checked = stored?.claim.review;
            if (!checked) return { success: false, text: "检查没有完成，请稍后再试。" };
            const route = checked.route
              .map(
                (node) =>
                  `${node.kind === "notifier" ? "抄送" : "审批"} ${node.name}：${node.people.join("、") || "（钉钉自动选人）"}`,
              )
              .join("；");
            return {
              success: true,
              text: [
                `检查通过，确认卡已显示在报销单底部。合计 ¥${checked.total}（${checked.totalInWords}）。`,
                `审批流程：${route}。`,
                ...checked.warnings.map((warning) => `提醒：${warning}`),
                "请告诉员工：在右边核对后点「确认提交」才会提交到钉钉。你不能替员工提交。",
              ].join("\n"),
            };
          }),
          Effect.catch((error: ReimbursementError) =>
            Effect.succeed({ success: false, text: `还不能提交：\n${error.detail}` }),
          ),
        );
      default:
        return Effect.succeed({ success: false, text: `没有 ${tool} 这个工具。` });
    }
  };

  const toolNames = new Set(REIMBURSEMENT_TOOL_SPECS.map((tool) => tool.name));
  const agentRuntime: ReimbursementService["Service"]["agentRuntime"] = (threadId) =>
    getStored(threadId).pipe(
      Effect.map((stored) =>
        stored
          ? Option.some<ReimbursementAgentRuntime>({
              developerInstructions: REIMBURSEMENT_DEVELOPER_INSTRUCTIONS,
              tools: REIMBURSEMENT_TOOL_SPECS,
              handles: (tool) => toolNames.has(tool),
              execute: (tool, argumentsValue) => executeTool(threadId, tool, argumentsValue),
            })
          : Option.none(),
      ),
    );

  return ReimbursementService.of({
    start,
    discard,
    addFiles,
    edit,
    listRelated,
    review,
    submit,
    claimEvents,
    agentRuntime,
    observeEmployeeMessage,
  });
});

export const layer = Layer.effect(ReimbursementService, make);

const notConnected = () =>
  Effect.fail(new ReimbursementError({ reason: "not_connected", detail: NOT_CONNECTED }));

/** For server tests that do not exercise 报销. */
export const layerTest = Layer.succeed(
  ReimbursementService,
  ReimbursementService.of({
    start: () =>
      Effect.succeed({ status: "unavailable", reason: "not_connected", message: NOT_CONNECTED }),
    discard: () => Effect.void,
    addFiles: notConnected,
    edit: notConnected,
    listRelated: () => Effect.succeed({ instances: [] }),
    review: notConnected,
    submit: notConnected,
    claimEvents: () => Stream.make({ claim: null }),
    agentRuntime: () => Effect.succeed(Option.none()),
    observeEmployeeMessage: () => Effect.void,
  }),
);
