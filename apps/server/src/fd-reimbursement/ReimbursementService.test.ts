// @effect-diagnostics nodeBuiltinImport:off
// @effect-diagnostics preferSchemaOverJson:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import { HostProcessEnvironment } from "@t3tools/shared/hostProcess";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { ProcessRunner, type ProcessRunInput, type ProcessRunOutput } from "../processRunner.ts";
import { makeTextPdf, SAMPLE_SCHEMA } from "./ReimbursementForm.fixture.ts";
import * as ReimbursementService from "./ReimbursementService.ts";

type Reply = unknown | { readonly exitCode: number; readonly body: unknown };

interface FakeDws {
  readonly calls: Array<ReadonlyArray<string>>;
  readonly replies: Map<string, (args: ReadonlyArray<string>) => Reply>;
}

const ROUTE = {
  workflowActivityRuleVOs: [
    {
      activityName: "主管",
      activityActioners: [{ name: "李四", emplId: "u-1" }],
      workflowActor: { actorType: "approver", actorKey: "manager" },
    },
    {
      activityName: "抄送人",
      targetSelect: true,
      activityActioners: [{ name: "王五", emplId: "u-2" }],
      workflowActor: { actorType: "notifier", actorKey: "manual_cc", required: false },
    },
  ],
};

const savedDetail = (amounts: ReadonlyArray<string>, files: number) => ({
  success: true,
  result: {
    title: "张三提交的报销审批",
    formValueVOS: [
      {
        name: "报销明细",
        value: JSON.stringify(
          amounts.map((value) => ({ rowValue: [{ label: "报销金额(元)", value }] })),
        ),
      },
      { name: "附件", value: JSON.stringify(Array.from({ length: files }, (_, i) => ({ i }))) },
    ],
  },
});

function fakeDws(): FakeDws {
  let uploads = 0;
  const replies = new Map<string, (args: ReadonlyArray<string>) => Reply>([
    [
      "+search-forms",
      () => ({
        ok: true,
        data: {
          forms: [
            { name: "差旅费报销", processCode: "PROC-TRIP" },
            { name: "报销审批", processCode: "PROC-EXAMPLE" },
          ],
        },
      }),
    ],
    [
      "form-schema",
      () => ({
        success: true,
        result: {
          processCode: "PROC-EXAMPLE",
          processName: "报销审批",
          content: JSON.stringify(SAMPLE_SCHEMA),
        },
      }),
    ],
    [
      "get-self",
      () => ({
        success: true,
        result: [
          {
            orgEmployeeModel: {
              orgUserName: "张三",
              depts: [{ deptId: 42, deptName: "示例部门" }],
            },
          },
        ],
      }),
    ],
    ["forecast-process", () => ({ success: true, result: ROUTE })],
    [
      "upload",
      (args) => {
        uploads += 1;
        return {
          ok: true,
          data: {
            spaceId: "space-1",
            fileId: `file-${String(uploads)}`,
            fileName: args[args.indexOf("--file-name") + 1],
            fileSize: "10",
            fileType: "pdf",
          },
        };
      },
    ],
    [
      "create-instance",
      (args) =>
        args.includes("--dry-run")
          ? { dry_run: true, executed: false, tool: "start_process_instance" }
          : { success: true, result: { processInstanceId: "inst-1" } },
    ],
    ["detail", () => savedDetail(["35.50", "200"], 1)],
    [
      "list-initiated",
      () => ({
        success: true,
        result: {
          processInstanceList: [
            {
              processInstanceId: "loan-1",
              processInstanceTitle: "张三提交的现金预借",
              processInstanceCreateTime: 2,
              processInstanceStatus: "COMPLETED",
              processInstanceResult: "agree",
            },
            {
              processInstanceId: "loan-2",
              processInstanceTitle: "张三提交的现金预借",
              processInstanceCreateTime: 1,
              processInstanceStatus: "TERMINATED",
              processInstanceResult: "",
            },
          ],
        },
      }),
    ],
  ]);
  return { calls: [], replies };
}

function commandOf(args: ReadonlyArray<string>): string {
  if (args.includes("upload")) return "upload";
  return (
    args.find((arg) =>
      /^(\+search-forms|form-schema|get-self|forecast-process|create-instance|detail|list-initiated)$/.test(
        arg,
      ),
    ) ?? args.join(" ")
  );
}

const runnerLayer = (dws: FakeDws) =>
  Layer.succeed(
    ProcessRunner,
    ProcessRunner.of({
      run: (input: ProcessRunInput) =>
        Effect.sync((): ProcessRunOutput => {
          dws.calls.push(input.args);
          const reply = dws.replies.get(commandOf(input.args))?.(input.args) ?? {
            error: { category: "internal", message: "unexpected command" },
          };
          const shaped =
            typeof reply === "object" && reply !== null && "exitCode" in reply
              ? (reply as { exitCode: number; body: unknown })
              : { exitCode: 0, body: reply };
          return {
            stdout: JSON.stringify(shaped.body),
            stderr: "",
            code: shaped.exitCode as ProcessRunOutput["code"],
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
          };
        }),
    }),
  );

function harness(
  options: { readonly connected?: boolean; readonly environment?: NodeJS.ProcessEnv } = {},
) {
  const dws = fakeDws();
  const connectorRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-reimbursement-dws-"));
  const statePath = NodePath.join(connectorRoot, "connector-state.json");
  NodeFS.writeFileSync(statePath, JSON.stringify({ enabled: options.connected ?? true }));
  const configLayer = Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const base = yield* ServerConfig.ServerConfig;
      return {
        ...base,
        fdConnectors: [
          {
            id: "dingtalk" as const,
            skillsRoot: connectorRoot,
            binPath: connectorRoot,
            configDir: NodePath.join(connectorRoot, "config"),
            statePath,
          },
        ],
      };
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-reimbursement-" })));
  const layer = ReimbursementService.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(Layer.succeed(HostProcessEnvironment, options.environment ?? {})),
    Layer.provide(runnerLayer(dws)),
    Layer.provideMerge(configLayer),
    Layer.provideMerge(NodeServices.layer),
  );
  return { dws, layer };
}

/** Puts a pending upload where the attachment store keeps it and returns its id. */
const addUpload = (extension: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const attachmentId = `pending-${NodeCrypto.randomUUID()}`;
    NodeFS.mkdirSync(config.attachmentsDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(config.attachmentsDir, `${attachmentId}${extension}`),
      bytes,
    );
    return attachmentId;
  });

const FOREIGN_INVOICE = makeTextPdf([
  ["Invoice"],
  ["Invoice number", "ABCD1234-0002"],
  ["Date of issue", "March 2, 2026"],
  ["Example Cloud, Inc."],
  ["Description", "Amount"],
  ["Team Plan (per seat)", "$50.00"],
  ["Total", "$50.00"],
  ["Amount due", "$50.00"],
]);

const THREAD = ThreadId.make("thread-reimbursement-1");
const OTHER_THREAD = ThreadId.make("thread-reimbursement-2");

const created = (dws: FakeDws) => dws.calls.filter((args) => args.includes("create-instance"));

/**
 * Submits, moving the test clock along so FD's wait before it looks in DingTalk after a
 * failed create passes.
 */
const submitThroughCheck = (
  service: ReimbursementService.ReimbursementService["Service"],
  digest: string,
) =>
  Effect.gen(function* () {
    const fiber = yield* service
      .submit({ threadId: THREAD, digest })
      .pipe(Effect.exit, Effect.forkChild);
    for (let tick = 0; tick < 200 && fiber.pollUnsafe() === undefined; tick++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
      yield* TestClock.adjust("1 second");
    }
    return yield* Fiber.join(fiber);
  });

const listed = (instances: ReadonlyArray<{ id: string; createdAt: number }>) => () => ({
  success: true,
  result: {
    processInstanceList: instances.map(({ id, createdAt }) => ({
      processInstanceId: id,
      processInstanceTitle: "张三提交的报销审批",
      processInstanceCreateTime: createdAt,
      processInstanceStatus: "RUNNING",
      processInstanceResult: "",
    })),
  },
});

const startClaim = (
  service: ReimbursementService.ReimbursementService["Service"],
  threadId = THREAD,
) =>
  service.start(threadId).pipe(
    Effect.map((result) => {
      if (result.status !== "ready") throw new Error(`claim not ready: ${result.message}`);
      return result.claim;
    }),
  );

const currentClaim = (
  service: ReimbursementService.ReimbursementService["Service"],
  threadId = THREAD,
) =>
  service.claimEvents(threadId).pipe(
    Stream.take(1),
    Stream.runHead,
    Effect.map((event) => Option.getOrThrow(event).claim),
  );

/**
 * A claim ready to check: the foreign invoice (amount from the conversation via the
 * AI), a hand-added taxi row, header fields and a bank account typed for it.
 */
const fillClaim = (service: ReimbursementService.ReimbursementService["Service"]) =>
  Effect.gen(function* () {
    yield* startClaim(service);
    const invoice = yield* addUpload(".pdf", FOREIGN_INVOICE);
    yield* service.addFiles({
      threadId: THREAD,
      files: [{ attachmentId: invoice, name: "invoice.pdf" }],
    });
    yield* service.observeEmployeeMessage(THREAD, "云服务那张实际扣了 356.20 元");
    const runtime = Option.getOrThrow(yield* service.agentRuntime(THREAD));
    const update = yield* runtime.execute("reimbursement_update", {
      rows: [
        { row: 1, amount: "356.20", category: "其他", detail: "2026年3月 团队协作软件订阅费" },
      ],
      fields: [
        { label: "报销主体", value: "示例公司甲" },
        { label: "费用性质", value: "日常报销" },
      ],
    });
    expect(update.success).toBe(true);
    const claim = yield* currentClaim(service);
    yield* service.edit({
      threadId: THREAD,
      edits: [
        { type: "add_row" },
        { type: "set_value", label: "收款方开户行", value: "示例银行" },
        { type: "set_bank_account", account: "6222 0000 1111 2222" },
      ],
    });
    const added = (yield* currentClaim(service))!.rows.at(-1)!;
    yield* service.edit({
      threadId: THREAD,
      edits: [
        {
          type: "update_row",
          rowId: added.id,
          amount: "35.5",
          category: "交通费",
          detail: "3月5日 客户拜访打车",
        },
      ],
    });
    expect(claim?.rows[0]).toMatchObject({ amount: "356.2", amountSource: "chat" });
    return (yield* currentClaim(service))!;
  });

describe("ReimbursementService", () => {
  it.effect("asks the employee to connect 钉钉 first", () => {
    const { dws, layer } = harness({ connected: false });
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      expect(yield* service.start(THREAD)).toMatchObject({
        status: "unavailable",
        reason: "not_connected",
      });
      expect(dws.calls).toEqual([]);
      expect(yield* currentClaim(service)).toBeNull();
      expect(Option.isNone(yield* service.agentRuntime(THREAD))).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("opens one 报销单 per task from the 报销审批 template", () => {
    const { dws, layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      const claim = yield* startClaim(service);
      expect(claim).toMatchObject({
        threadId: THREAD,
        version: 1,
        deptId: "42",
        values: [{ label: "报销人", value: "张三" }],
        bankAccount: null,
        files: [],
        rows: [],
        review: null,
        submission: null,
      });
      expect(claim.form).toMatchObject({
        processCode: "PROC-EXAMPLE",
        applicantName: "张三",
        departments: [{ id: "42", name: "示例部门" }],
      });
      expect(claim.problems).toContain("请至少添加一行报销明细");
      // Every call runs in the connector's own login, never the machine-wide one.
      expect(dws.calls.every((args) => args.at(-2) === "--format" && args.at(-1) === "json")).toBe(
        true,
      );
      const calls = dws.calls.length;
      expect(yield* startClaim(service)).toEqual(claim);
      expect(dws.calls).toHaveLength(calls);
    }).pipe(Effect.provide(layer));
  });

  it.effect("reuses the template for 10 minutes and reads it beside the employee", () => {
    const { dws, layer } = harness();
    const count = (command: string) =>
      dws.calls.filter((args) => commandOf(args) === command).length;
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* startClaim(service);
      expect([count("+search-forms"), count("form-schema"), count("get-self")]).toEqual([1, 1, 1]);
      // 「再报一笔」 right after: nothing is read again.
      yield* startClaim(service, ThreadId.make("thread-second"));
      expect(count("+search-forms")).toBe(1);
      yield* TestClock.adjust("11 minutes");
      yield* startClaim(service, ThreadId.make("thread-third"));
      // Read again, and the template FD used before is fetched while the search runs.
      expect([count("+search-forms"), count("form-schema"), count("get-self")]).toEqual([2, 2, 2]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("never falls back to a template that only resembles 报销审批", () => {
    const { dws, layer } = harness();
    dws.replies.set("+search-forms", () => ({
      ok: true,
      data: { forms: [{ name: "差旅费报销", processCode: "PROC-TRIP" }] },
    }));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      expect(yield* service.start(THREAD)).toMatchObject({
        status: "unavailable",
        reason: "template_missing",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("reports a signed-out dws as not connected", () => {
    const { dws, layer } = harness();
    dws.replies.set("+search-forms", () => ({
      exitCode: 1,
      body: { error: { category: "auth", message: "未登录，请先执行 dws auth login" } },
    }));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      expect(yield* service.start(THREAD)).toMatchObject({
        status: "unavailable",
        reason: "not_connected",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps added files in the task and reads invoices into rows", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const service = yield* ReimbursementService.ReimbursementService;
      yield* startClaim(service);
      const invoice = yield* addUpload(".pdf", FOREIGN_INVOICE);
      const photo = yield* addUpload(".png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
      const broken = yield* addUpload(".pdf", new TextEncoder().encode("not a pdf"));
      yield* service.addFiles({
        threadId: THREAD,
        files: [
          { attachmentId: invoice, name: "invoice.pdf" },
          { attachmentId: photo, name: "截图.png" },
          { attachmentId: broken, name: "坏文件.pdf" },
        ],
      });
      const claim = (yield* currentClaim(service))!;
      expect(claim.files.map((file) => [file.name, file.kind, file.note])).toEqual([
        ["invoice.pdf", "pdf", "外币发票：请填写实际扣款的人民币金额"],
        ["截图.png", "image", "图片：要报销的话点「添加一行」填写金额"],
        ["坏文件.pdf", "pdf", "这不是有效的 PDF 文件。"],
      ]);
      expect(claim.files[0]!.invoice).toMatchObject({
        kind: "foreign_invoice",
        issueDate: "2026-03-02",
        amount: { currency: "USD", value: "50.00" },
      });
      expect(claim.rows).toEqual([
        {
          id: claim.rows[0]!.id,
          amount: "",
          amountSource: null,
          category: "",
          categoryByEmployee: false,
          detail: "费用事由：Team Plan (per seat)\n发生时间：2026-03-02\n外币金额：US$50.00",
          fileId: claim.files[0]!.id,
          groupFileIds: [],
          foreignAmount: "US$50.00",
          invoiceNumber: "ABCD1234-0002",
        },
      ]);
      expect(claim.lastChange).toMatchObject({ by: "employee", rowIds: [claim.rows[0]!.id] });
      // The uploads moved into the claim: nothing is left to expire in the upload area.
      expect(
        NodeFS.readdirSync(config.attachmentsDir).filter((name) => name.startsWith("pending-")),
      ).toEqual([]);

      const notPending = yield* Effect.flip(
        service.addFiles({
          threadId: THREAD,
          files: [{ attachmentId: "thread-x-00000000-0000-4000-8000-000000000000", name: "a.pdf" }],
        }),
      );
      expect(notPending.reason).toBe("file_missing");
      const wrongType = yield* addUpload(".pdf", FOREIGN_INVOICE);
      const notInvoice = yield* Effect.flip(
        service.addFiles({
          threadId: THREAD,
          files: [{ attachmentId: wrongType, name: "表格.xlsx" }],
        }),
      );
      expect(notInvoice.detail).toContain("不是 PDF 或图片");

      // Removing a file removes the rows read from it.
      yield* service.edit({
        threadId: THREAD,
        edits: [{ type: "remove_file", fileId: claim.files[0]!.id }],
      });
      const after = (yield* currentClaim(service))!;
      expect(after.files.map((file) => file.name)).toEqual(["截图.png", "坏文件.pdf"]);
      expect(after.rows).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps the bank account out of the claim, the page and the AI", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* startClaim(service);
      yield* service.edit({
        threadId: THREAD,
        edits: [{ type: "set_bank_account", account: "6222 0000 1111 2222" }],
      });
      const claim = (yield* currentClaim(service))!;
      expect(claim.bankAccount).toEqual({ masked: "6222 **** 2222", source: "entered" });
      expect(JSON.stringify(claim)).not.toContain("622200001111");
      const runtime = Option.getOrThrow(yield* service.agentRuntime(THREAD));
      const read = yield* runtime.execute("reimbursement_read", {});
      expect(read.text).toContain("6222 **** 2222");
      expect(read.text).not.toContain("622200001111");

      const refused = yield* runtime.execute("reimbursement_update", {
        fields: [{ label: "收款方银行帐号", value: "6222000011113333" }],
      });
      expect(refused).toMatchObject({ success: false });
      expect(refused.text).toContain("只能由员工自己在报销单里填写");
      const invalid = yield* Effect.flip(
        service.edit({ threadId: THREAD, edits: [{ type: "set_bank_account", account: "12ab" }] }),
      );
      expect(invalid.reason).toBe("invalid_draft");
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets the AI use only amounts the employee wrote in the conversation", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      expect(Option.isNone(yield* service.agentRuntime(THREAD))).toBe(true);
      yield* startClaim(service);
      const invoice = yield* addUpload(".pdf", FOREIGN_INVOICE);
      yield* service.addFiles({
        threadId: THREAD,
        files: [{ attachmentId: invoice, name: "invoice.pdf" }],
      });
      const runtime = Option.getOrThrow(yield* service.agentRuntime(THREAD));
      expect(runtime.tools.map((tool) => tool.name)).toEqual([
        "reimbursement_read",
        "reimbursement_update",
        "reimbursement_request_review",
      ]);
      expect(runtime.developerInstructions).toContain("你不能提交报销单");

      // $50 at some exchange rate is the AI's guess, not the employee's number.
      const guessed = yield* runtime.execute("reimbursement_update", {
        rows: [{ row: 1, amount: "356" }],
      });
      expect(guessed.success).toBe(false);
      expect(guessed.text).toContain("不是员工在对话里写过的数字");
      expect((yield* currentClaim(service))!.rows[0]!.amount).toBe("");

      yield* service.observeEmployeeMessage(THREAD, "实际扣了 356.20，地点就写示例餐厅");
      const filled = yield* runtime.execute("reimbursement_update", {
        rows: [{ row: 1, amount: "356.20", category: "其他", detail: "云服务订阅" }],
      });
      expect(filled.success).toBe(true);
      const claim = (yield* currentClaim(service))!;
      expect(claim.rows[0]).toMatchObject({
        amount: "356.2",
        amountSource: "chat",
        detail: "云服务订阅",
      });
      expect(claim.lastChange).toMatchObject({ by: "assistant", rowIds: [claim.rows[0]!.id] });

      const badCategory = yield* runtime.execute("reimbursement_update", {
        rows: [{ row: 1, category: "餐费" }],
        new_rows: [{ category: "交通费", detail: "打车" }],
      });
      expect(badCategory.success).toBe(false);
      // All or nothing: the valid new row was not added either.
      expect((yield* currentClaim(service))!.rows).toHaveLength(1);
      const noTool = yield* runtime.execute("reimbursement_submit", {});
      expect(noTool.success).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "checks with DingTalk, then submits exactly once on the employee's confirmation",
    () => {
      const { dws, layer } = harness();
      return Effect.gen(function* () {
        const service = yield* ReimbursementService.ReimbursementService;
        const filled = yield* fillClaim(service);
        expect(filled.problems).toEqual([]);
        const runtime = Option.getOrThrow(yield* service.agentRuntime(THREAD));
        const asked = yield* runtime.execute("reimbursement_request_review", {});
        expect(asked.success).toBe(true);
        expect(asked.text).toContain("合计 ¥391.70（叁佰玖拾壹元柒角）");
        expect(asked.text).toContain("你不能替员工提交");
        const checked = (yield* currentClaim(service))!;
        expect(checked.review).toMatchObject({
          route: [
            { name: "主管", kind: "approver", people: ["李四"] },
            { name: "抄送人", kind: "notifier", people: ["王五"] },
          ],
          total: "391.70",
          version: filled.version,
          requestedBy: "assistant",
        });
        expect(created(dws)).toEqual([]);

        const result = yield* service.submit({ threadId: THREAD, digest: checked.review!.digest });
        expect(result).toEqual({
          processInstanceId: "inst-1",
          title: "张三提交的报销审批",
          dryRun: false,
          verification: {
            rowsExpected: 2,
            rowsWithAmount: 2,
            attachmentsExpected: 1,
            attachmentsSaved: 1,
          },
          warnings: [],
        });
        const [create] = created(dws);
        expect(create).toContain("--yes");
        const request = JSON.parse(create![create!.indexOf("--request") + 1]!) as {
          deptId: number;
          formComponentValues: Array<{ name: string; value: string }>;
          targetSelectActioners: unknown;
        };
        expect(request.deptId).toBe(42);
        expect(request.targetSelectActioners).toEqual([
          { actionerKey: "manual_cc", actionerStaffIds: ["u-2"] },
        ]);
        const values = new Map(
          request.formComponentValues.map((entry) => [entry.name, entry.value]),
        );
        expect(values.get("收款方银行帐号")).toBe("6222000011112222");
        expect(JSON.parse(values.get("报销明细")!)).toEqual([
          [
            { name: "报销金额(元)", value: "356.20" },
            { name: "报销类别", value: "其他" },
            { name: "费用明细", value: "2026年3月 团队协作软件订阅费" },
          ],
          [
            { name: "报销金额(元)", value: "35.50" },
            { name: "报销类别", value: "交通费" },
            { name: "费用明细", value: "3月5日 客户拜访打车" },
          ],
        ]);
        expect(JSON.parse(values.get("附件")!)).toEqual([
          {
            spaceId: "space-1",
            fileName: "invoice.pdf",
            fileSize: "10",
            fileType: "pdf",
            fileId: "file-1",
          },
        ]);

        const done = (yield* currentClaim(service))!;
        expect(done.submission).toMatchObject({ processInstanceId: "inst-1", dryRun: false });
        expect(done.submitting).toBe(false);
        const again = yield* Effect.flip(
          service.submit({ threadId: THREAD, digest: checked.review!.digest }),
        );
        expect(again.reason).toBe("already_submitted");
        const locked = yield* Effect.flip(
          service.edit({ threadId: THREAD, edits: [{ type: "add_row" }] }),
        );
        expect(locked.detail).toContain("已经提交到钉钉");
        expect(created(dws)).toHaveLength(1);

        // The next 报销单 starts from what this one used, with the account masked.
        const next = yield* startClaim(service, OTHER_THREAD);
        expect(next.values).toEqual([
          { label: "报销人", value: "张三" },
          { label: "报销主体", value: "示例公司甲" },
          { label: "费用性质", value: "日常报销" },
          { label: "收款方开户行", value: "示例银行" },
        ]);
        expect(next.bankAccount).toEqual({ masked: "6222 **** 2222", source: "saved" });
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("drops the check when the 报销单 changes after it", () => {
    const { dws, layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      const filled = yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      yield* service.edit({
        threadId: THREAD,
        edits: [{ type: "update_row", rowId: filled.rows[1]!.id, amount: "3550" }],
      });
      expect((yield* currentClaim(service))!.review).toBeNull();
      const error = yield* Effect.flip(service.submit({ threadId: THREAD, digest }));
      expect(error.reason).toBe("stale_confirmation");
      expect(dws.calls.some((args) => args.includes("upload"))).toBe(false);
      expect(created(dws)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses to check a 报销单 that still misses something", () => {
    const { dws, layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* startClaim(service);
      const runtime = Option.getOrThrow(yield* service.agentRuntime(THREAD));
      const asked = yield* runtime.execute("reimbursement_request_review", {});
      expect(asked.success).toBe(false);
      expect(asked.text).toContain("请至少添加一行报销明细");
      expect(dws.calls.some((args) => args.includes("forecast-process"))).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not retry when DingTalk rejects the claim, and says nothing was made", () => {
    const { dws, layer } = harness();
    dws.replies.set("create-instance", () => ({ success: false, errorMsg: "表单校验失败" }));
    dws.replies.set("list-initiated", listed([]));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      const exit = yield* submitThroughCheck(service, digest);
      const error = Option.getOrThrow(Exit.findErrorOption(exit));
      expect(error.reason).toBe("dingtalk_failed");
      expect(error.detail).toContain("表单校验失败");
      expect(error.detail).toContain("没有生成这张报销单");
      const claim = (yield* currentClaim(service))!;
      expect(claim).toMatchObject({ review: null, submitting: false, submission: null });
      // The confirm card is gone: the reason stays on the claim, for the page and the AI.
      expect(claim.submitFailure).toMatchObject({ inDingTalk: "none", message: error.detail });
      const again = yield* Effect.flip(service.submit({ threadId: THREAD, digest }));
      expect(again.reason).toBe("stale_confirmation");
      expect(created(dws)).toHaveLength(1);
      // A new check starts over.
      yield* service.review(THREAD, "employee");
      expect((yield* currentClaim(service))!.submitFailure).toBeNull();
    }).pipe(Effect.provide(layer));
  });

  it.effect("takes the 报销单 DingTalk made despite answering with a timeout", () => {
    const { dws, layer } = harness();
    dws.replies.set("create-instance", () => ({
      exitCode: 1,
      body: { error: { category: "api", reason: "request_timeout", message: "request timeout" } },
    }));
    dws.replies.set("list-initiated", listed([{ id: "inst-9", createdAt: 5 }]));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      const exit = yield* submitThroughCheck(service, digest);
      expect(Exit.isSuccess(exit)).toBe(true);
      const result = Exit.isSuccess(exit) ? exit.value : null;
      expect(result?.processInstanceId).toBe("inst-9");
      expect(result?.warnings.join("\n")).toContain("不要重复提交");
      const claim = (yield* currentClaim(service))!;
      expect(claim.submission?.processInstanceId).toBe("inst-9");
      expect(claim.submitFailure).toBeNull();
      expect(created(dws)).toHaveLength(1);
      expect(dws.calls.some((args) => args.includes("detail") && args.includes("inst-9"))).toBe(
        true,
      );
    }).pipe(Effect.provide(layer));
  });

  it.effect("says a timeout in plain words, and that it cannot tell when the check fails", () => {
    const { dws, layer } = harness();
    dws.replies.set("create-instance", () => ({
      exitCode: 1,
      body: { error: { category: "api", reason: "request_timeout", message: "request timeout" } },
    }));
    dws.replies.set("list-initiated", () => ({
      exitCode: 1,
      body: { error: { category: "api", message: "服务繁忙" } },
    }));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      const exit = yield* submitThroughCheck(service, digest);
      const error = Option.getOrThrow(Exit.findErrorOption(exit));
      expect(error.detail).toContain("钉钉那边处理超时了");
      expect(error.detail).not.toContain("request timeout");
      expect(error.detail).toContain("我发起的");
      expect((yield* currentClaim(service))!.submitFailure).toMatchObject({
        inDingTalk: "unknown",
      });
    }).pipe(Effect.provide(layer));
  });

  it.effect("lets the employee retry when an upload fails before anything was created", () => {
    const { dws, layer } = harness();
    let failUpload = true;
    const upload = dws.replies.get("upload")!;
    dws.replies.set("upload", (args) =>
      failUpload ? { exitCode: 1, body: { error: { message: "网络超时" } } } : upload(args),
    );
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      const error = yield* Effect.flip(service.submit({ threadId: THREAD, digest }));
      expect(error.detail).toContain("附件「invoice.pdf」上传失败");
      expect(created(dws)).toEqual([]);
      expect((yield* currentClaim(service))!.submitting).toBe(false);
      failUpload = false;
      const result = yield* service.submit({ threadId: THREAD, digest });
      expect(result.processInstanceId).toBe("inst-1");
    }).pipe(Effect.provide(layer));
  });

  it.effect("warns when DingTalk did not keep every amount", () => {
    const { dws, layer } = harness();
    dws.replies.set("detail", () => savedDetail(["356.20", ""], 1));
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* fillClaim(service);
      yield* service.review(THREAD, "employee");
      const { digest } = (yield* currentClaim(service))!.review!;
      const result = yield* service.submit({ threadId: THREAD, digest });
      expect(result.verification.rowsWithAmount).toBe(1);
      expect(result.warnings[0]).toContain("金额没有全部保存下来");
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "in dry-run mode asks DingTalk to check the claim without uploading or creating",
    () => {
      const { dws, layer } = harness({
        environment: { [ReimbursementService.REIMBURSEMENT_DRY_RUN_ENV]: "1" },
      });
      return Effect.gen(function* () {
        const service = yield* ReimbursementService.ReimbursementService;
        yield* fillClaim(service);
        yield* service.review(THREAD, "employee");
        const { digest } = (yield* currentClaim(service))!.review!;
        const result = yield* service.submit({ threadId: THREAD, digest });
        expect(result.dryRun).toBe(true);
        expect(dws.calls.some((args) => args.includes("upload"))).toBe(false);
        const [create] = created(dws);
        expect(create).toContain("--dry-run");
        expect(create).not.toContain("--yes");
        // A rehearsal leaves the 报销单 editable.
        yield* service.edit({ threadId: THREAD, edits: [{ type: "add_row" }] });
        expect((yield* currentClaim(service))!.submission).toBeNull();
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("lists the employee's own approved or running related 审批", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      const { instances } = yield* service.listRelated(THREAD);
      expect(instances).toEqual([
        {
          processInstanceId: "loan-1",
          title: "张三提交的现金预借",
          templateName: "现金预借",
          createdAt: 2,
          status: "已通过",
        },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.live("streams the 报销单 now and after each change, and discards it", () => {
    const { layer } = harness();
    return Effect.gen(function* () {
      const service = yield* ReimbursementService.ReimbursementService;
      yield* startClaim(service);
      const events = yield* service
        .claimEvents(THREAD)
        .pipe(Stream.take(3), Stream.runCollect, Effect.forkChild);
      yield* Effect.sleep("20 millis");
      yield* service.edit({ threadId: THREAD, edits: [{ type: "add_row" }] });
      yield* service.discard(THREAD);
      const collected = [...(yield* Fiber.join(events))];
      expect(collected.map((event) => event.claim?.rows.length ?? null)).toEqual([0, 1, null]);
      expect(Option.isNone(yield* service.agentRuntime(THREAD))).toBe(true);
    }).pipe(Effect.provide(layer));
  });
});
