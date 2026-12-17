import {
  ThreadId,
  type ReimbursementClaim,
  type ReimbursementClaimFile,
  type ReimbursementForm,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import {
  addFiles,
  amountsInText,
  applyAssistantUpdate,
  applyEmployeeEdits,
  claimForAssistant,
  createClaim,
  draftOf,
  normalizeAmountInput,
  rememberEmployeeAmounts,
  type StoredClaim,
} from "./ReimbursementClaim.ts";
import { maskAccount } from "./ReimbursementForm.ts";

const FORM: ReimbursementForm = {
  processCode: "PROC-EXAMPLE",
  processName: "报销审批",
  applicantName: "张三",
  departments: [
    { id: "42", name: "示例部门" },
    { id: "43", name: "示例二部" },
  ],
  fields: [
    { label: "报销人", kind: "text", role: "applicant", required: true, options: [] },
    {
      label: "报销主体",
      kind: "select",
      role: "other",
      required: true,
      options: ["示例公司甲", "示例公司乙"],
    },
    { label: "收款方开户行", kind: "text", role: "bank_name", required: true, options: [] },
    { label: "收款方银行帐号", kind: "text", role: "bank_account", required: true, options: [] },
    { label: "备注", kind: "textarea", role: "other", required: false, options: [] },
    { label: "关联审批表", kind: "relate", role: "other", required: false, options: [] },
  ],
  table: {
    label: "报销明细",
    amountLabel: "报销金额(元)",
    categoryLabel: "报销类别",
    categoryOptions: ["交通费", "业务招待费", "其他"],
    detailLabel: "费用明细",
    note: null,
  },
  attachmentLabel: "附件",
  remembered: [{ label: "报销主体", value: "示例公司乙" }],
  savedBankAccount: null,
};

const THREAD = ThreadId.make("thread-1");

const invoiceFile = (
  id: string,
  amount: { currency: string; value: string } | null,
  options: { verified?: boolean; number?: string } = {},
): ReimbursementClaimFile => ({
  id,
  name: `${id}.pdf`,
  kind: "pdf",
  note: null,
  invoice: {
    kind: amount?.currency === "CNY" ? "cn_invoice" : "foreign_invoice",
    title: null,
    invoiceNumber: options.number ?? `NO-${id}`,
    issueDate: "2026-12-09",
    seller: "示例出行科技有限公司",
    buyer: "示例公司乙",
    items: ["旅客运输服务"],
    servicePeriod: null,
    amount,
    amountVerified: options.verified ?? true,
    suggestedCategory: "交通费",
  },
});

let ids = 0;
const context = { now: 1_000, newId: () => `id-${String((ids += 1))}`, maskAccount };

function claimWith(files: ReadonlyArray<ReimbursementClaimFile>): ReimbursementClaim {
  const result = addFiles(
    createClaim({ threadId: THREAD, form: FORM, bankAccount: null, now: 0 }),
    files,
    context,
  );
  if (!result.ok) throw new Error(result.problems.join());
  return result.claim;
}

const stored = (claim: ReimbursementClaim, said = ""): StoredClaim => ({
  claim,
  employeeAmounts: amountsInText(said),
});

describe("amounts", () => {
  it("normalizes what people type", () => {
    expect(normalizeAmountInput("1,234.50")).toBe("1234.5");
    expect(normalizeAmountInput("¥ 80元")).toBe("80");
    expect(normalizeAmountInput("0")).toBeNull();
    expect(normalizeAmountInput("12.345")).toBeNull();
    expect(normalizeAmountInput("abc")).toBeNull();
  });

  it("finds the amounts in an employee's message, not card numbers", () => {
    expect(amountsInText("扣了 356.20，我和李四陪同，一共 3 个人")).toEqual(["356.2", "3"]);
    expect(amountsInText("一共 1,234.50 元")).toEqual(["1234.5"]);
    expect(amountsInText("卡号 6222021234567890")).toEqual([]);
  });

  it("remembers new amounts once, newest last", () => {
    const claim = createClaim({ threadId: THREAD, form: FORM, bankAccount: null, now: 0 });
    expect(rememberEmployeeAmounts({ claim, employeeAmounts: ["3", "10"] }, "就 3 块")).toEqual([
      "10",
      "3",
    ]);
    expect(rememberEmployeeAmounts({ claim, employeeAmounts: [] }, "好的")).toBeNull();
  });
});

describe("createClaim", () => {
  it("starts with the applicant, remembered choices and the first department", () => {
    const claim = createClaim({ threadId: THREAD, form: FORM, bankAccount: null, now: 5 });
    expect(claim.values).toEqual([
      { label: "报销人", value: "张三" },
      { label: "报销主体", value: "示例公司乙" },
    ]);
    expect(claim.deptId).toBe("42");
    expect(claim.problems).toEqual([
      "请填写「收款方开户行」",
      "请填写「收款方银行帐号」",
      "请至少添加一行报销明细",
      "请添加「附件」（发票或凭证）",
    ]);
  });
});

describe("addFiles", () => {
  it("takes verified 元 amounts from invoices and leaves the rest to fill", () => {
    const claim = claimWith([
      invoiceFile("a", { currency: "CNY", value: "680.00" }),
      invoiceFile("b", { currency: "USD", value: "50.00" }),
      invoiceFile("c", { currency: "CNY", value: "36.00" }, { verified: false }),
      // A receipt for an invoice already read adds no second row.
      invoiceFile("d", { currency: "CNY", value: "680.00" }, { number: "NO-a" }),
    ]);
    expect(claim.rows.map((row) => [row.amount, row.amountSource, row.foreignAmount])).toEqual([
      ["680", "invoice", null],
      ["", null, "US$50.00"],
      ["", null, null],
    ]);
    expect(claim.rows[0]!.category).toBe("交通费");
    expect(claim.rows[0]!.detail).toBe("费用事由：旅客运输服务\n发生时间：2026-12-09");
  });
});

describe("applyAssistantUpdate", () => {
  it("never changes an amount read from an invoice", () => {
    const claim = claimWith([invoiceFile("a", { currency: "CNY", value: "680.00" })]);
    const result = applyAssistantUpdate(
      stored(claim, "其实是 600"),
      { rows: [{ row: 1, amount: "600" }] },
      context,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problems[0]).toContain("FD 从发票上读出来的");
    // Repeating the invoice's own amount is not a change.
    expect(
      applyAssistantUpdate(
        stored(claim),
        { rows: [{ row: 1, amount: "680.00", detail: "x" }] },
        context,
      ).ok,
    ).toBe(true);
  });

  it("fills an amount only from a number the employee wrote", () => {
    const claim = claimWith([invoiceFile("b", { currency: "USD", value: "50.00" })]);
    const converted = applyAssistantUpdate(
      stored(claim, "美元那张"),
      { rows: [{ row: 1, amount: "356.2" }] },
      context,
    );
    expect(converted.ok).toBe(false);
    const said = applyAssistantUpdate(
      stored(claim, "扣了 356.20"),
      { rows: [{ row: 1, amount: "356.20" }] },
      context,
    );
    expect(said.ok && said.claim.rows[0]).toMatchObject({ amount: "356.2", amountSource: "chat" });
    const added = applyAssistantUpdate(
      stored(claim, "还有打车 45"),
      { newRows: [{ amount: "45", category: "交通费", detail: "打车" }] },
      context,
    );
    expect(added.ok && added.claim.rows[1]).toMatchObject({
      amount: "45",
      amountSource: "chat",
      fileId: null,
    });
  });

  it("fills details, categories, allowed fields and the department", () => {
    const claim = claimWith([invoiceFile("a", { currency: "CNY", value: "680.00" })]);
    const result = applyAssistantUpdate(
      stored(claim),
      {
        rows: [{ row: 1, category: "其他", detail: "12月9日 示例客户拜访往返" }],
        fields: [
          { label: "报销主体", value: "示例公司甲" },
          { label: "备注", value: "客户来访" },
        ],
        department: "示例二部",
      },
      context,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.claim.deptId).toBe("43");
    expect(result.claim.values).toContainEqual({ label: "报销主体", value: "示例公司甲" });
    expect(result.claim.lastChange).toMatchObject({
      by: "assistant",
      rowIds: [claim.rows[0]!.id],
      labels: ["报销主体", "备注"],
    });
    expect(result.claim.version).toBe(claim.version + 1);
  });

  it("refuses bank details, the applicant, related 审批 and unknown options, all or nothing", () => {
    const claim = claimWith([invoiceFile("a", { currency: "CNY", value: "680.00" })]);
    for (const label of ["收款方银行帐号", "收款方开户行", "报销人", "关联审批表"]) {
      const result = applyAssistantUpdate(
        stored(claim),
        { fields: [{ label, value: "x" }] },
        context,
      );
      expect(result.ok).toBe(false);
    }
    const mixed = applyAssistantUpdate(
      stored(claim),
      {
        rows: [{ row: 1, detail: "好的明细" }],
        fields: [{ label: "报销主体", value: "不存在的公司" }],
      },
      context,
    );
    expect(mixed.ok).toBe(false);
    expect(
      applyAssistantUpdate(stored(claim), { rows: [{ row: 9, detail: "x" }] }, context).ok,
    ).toBe(false);
    expect(applyAssistantUpdate(stored(claim), {}, context).ok).toBe(false);
  });

  it("leaves a category the employee picked alone", () => {
    const claim = claimWith([invoiceFile("b", { currency: "USD", value: "50.00" })]);
    const rowId = claim.rows[0]!.id;
    // The invoice suggested one; the AI may still change that.
    expect(claim.rows[0]).toMatchObject({ category: "交通费", categoryByEmployee: false });
    const picked = applyEmployeeEdits(
      claim,
      [{ type: "update_row", rowId, category: "其他" }],
      context,
    );
    if (!picked.ok) throw new Error(picked.problems.join());
    expect(picked.claim.rows[0]).toMatchObject({ category: "其他", categoryByEmployee: true });
    const changed = applyAssistantUpdate(
      stored(picked.claim),
      { rows: [{ row: 1, category: "交通费" }] },
      context,
    );
    expect(changed.ok).toBe(false);
    if (!changed.ok) expect(changed.problems[0]).toContain("员工自己选的");
    // Writing the detail of that row is still fine.
    expect(
      applyAssistantUpdate(
        stored(picked.claim),
        { rows: [{ row: 1, category: "其他", detail: "云服务订阅" }] },
        context,
      ).ok,
    ).toBe(true);
    expect(JSON.stringify(claimForAssistant(picked.claim))).toContain("员工自己选的");
  });

  it("cannot change a submitted claim", () => {
    const claim = {
      ...claimWith([invoiceFile("a", { currency: "CNY", value: "680.00" })]),
      submission: {
        processInstanceId: "inst-1",
        title: null,
        dryRun: false,
        verification: {
          rowsExpected: 1,
          rowsWithAmount: 1,
          attachmentsExpected: 1,
          attachmentsSaved: 1,
        },
        warnings: [],
        at: 2,
      },
    };
    expect(
      applyAssistantUpdate(stored(claim), { rows: [{ row: 1, detail: "x" }] }, context).ok,
    ).toBe(false);
    expect(applyEmployeeEdits(claim, [{ type: "add_row" }], context).ok).toBe(false);
  });
});

describe("applyEmployeeEdits", () => {
  it("records who typed an amount and drops a check on any change", () => {
    const base = claimWith([invoiceFile("b", { currency: "USD", value: "50.00" })]);
    const checked = {
      ...base,
      review: {
        route: [],
        total: "0.00",
        totalInWords: "零元整",
        digest: "d",
        warnings: [],
        version: base.version,
        requestedBy: "employee" as const,
        at: 1,
      },
    };
    const result = applyEmployeeEdits(
      checked,
      [{ type: "update_row", rowId: base.rows[0]!.id, amount: "1,234.5" }],
      context,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.claim.rows[0]).toMatchObject({ amount: "1234.5", amountSource: "employee" });
    expect(result.claim.review).toBeNull();
    expect(result.claim.lastChange).toMatchObject({ by: "employee" });
  });

  it("leaves the claim as it was when nothing changed", () => {
    const claim = claimWith([]);
    const result = applyEmployeeEdits(
      claim,
      [{ type: "set_value", label: "报销主体", value: "示例公司乙" }],
      context,
    );
    expect(result.ok && result.claim).toBe(claim);
  });

  it("refuses options and departments the template does not have", () => {
    const claim = claimWith([]);
    expect(
      applyEmployeeEdits(claim, [{ type: "set_value", label: "报销主体", value: "别家" }], context)
        .ok,
    ).toBe(false);
    expect(applyEmployeeEdits(claim, [{ type: "set_department", deptId: "99" }], context).ok).toBe(
      false,
    );
    expect(
      applyEmployeeEdits(
        claim,
        [{ type: "set_value", label: "收款方银行帐号", value: "1" }],
        context,
      ).ok,
    ).toBe(false);
  });

  it("returns a new bank account apart from the claim, which keeps it masked", () => {
    const result = applyEmployeeEdits(
      claimWith([]),
      [{ type: "set_bank_account", account: "6222-0000-1111-2222" }],
      context,
    );
    expect(result.ok && result.bankAccount).toBe("6222000011112222");
    expect(result.ok && result.claim.bankAccount).toEqual({
      masked: "6222 **** 2222",
      source: "entered",
    });
  });
});

const mealFile = (id: string, value: string, issueDate: string, seller: string) => {
  const file = invoiceFile(id, { currency: "CNY", value });
  return {
    ...file,
    invoice: {
      ...file.invoice!,
      issueDate,
      seller,
      items: ["餐饮服务"],
      suggestedCategory: "业务招待费",
    },
  } satisfies ReimbursementClaimFile;
};

const ENTERTAINMENT_DETAIL = [
  "2026.12.7-12.13，上海业务招待客户详情如下：",
  "",
  "示例甲餐饮有限公司：¥122.4",
  "示例乙餐饮服务有限公司：¥296.6",
  "",
  "总计：419",
  "所在部门",
  "人事行政部-人事行政岗",
].join("\n");

describe("merged rows", () => {
  const meals = () =>
    claimWith([
      mealFile("m1", "122.40", "2026-12-07", "示例甲餐饮有限公司"),
      invoiceFile("t1", { currency: "CNY", value: "35.00" }),
      mealFile("m2", "296.60", "2026-12-13", "示例乙餐饮服务有限公司"),
    ]);

  it("puts 业务招待费 invoices in one row, totalled and in the company's format", () => {
    const claim = meals();
    expect(claim.rows.map((row) => [row.category, row.amount, row.groupFileIds])).toEqual([
      ["业务招待费", "419", ["m1", "m2"]],
      ["交通费", "35", []],
    ]);
    expect(claim.rows[0]).toMatchObject({
      amountSource: "invoice",
      fileId: "m1",
      detail: ENTERTAINMENT_DETAIL,
    });
    expect(draftOf(claim).rows[0]).toEqual({
      amount: "419",
      category: "业务招待费",
      detail: ENTERTAINMENT_DETAIL,
    });
    // The same invoice again adds nothing.
    const again = addFiles(
      claim,
      [mealFile("m3", "122.40", "2026-12-07", "示例甲餐饮有限公司")].map((file) => ({
        ...file,
        invoice: { ...file.invoice, invoiceNumber: "NO-m1" },
      })),
      context,
    );
    if (!again.ok) throw new Error(again.problems.join());
    expect(again.claim.rows[0]!.groupFileIds).toEqual(["m1", "m2"]);
  });

  it("merges a row the employee moves to 业务招待费, and splits one moved away", () => {
    const claim = meals();
    const joined = applyEmployeeEdits(
      claim,
      [{ type: "update_row", rowId: claim.rows[1]!.id, category: "业务招待费" }],
      context,
    );
    if (!joined.ok) throw new Error(joined.problems.join());
    expect(joined.claim.rows).toHaveLength(1);
    expect(joined.claim.rows[0]).toMatchObject({
      amount: "454",
      groupFileIds: ["m1", "m2", "t1"],
      categoryByEmployee: true,
    });
    expect(joined.claim.rows[0]!.detail).toContain("示例出行科技有限公司：¥35");
    expect(joined.claim.rows[0]!.detail).toContain("总计：454");

    const split = applyEmployeeEdits(
      joined.claim,
      [{ type: "update_row", rowId: joined.claim.rows[0]!.id, category: "其他" }],
      context,
    );
    if (!split.ok) throw new Error(split.problems.join());
    expect(split.claim.rows.map((row) => [row.category, row.amount, row.fileId])).toEqual([
      ["其他", "122.4", "m1"],
      ["其他", "296.6", "m2"],
      ["其他", "35", "t1"],
    ]);
    expect(split.claim.rows.every((row) => row.groupFileIds.length === 0)).toBe(true);
    expect(split.claim.rows[0]!.detail).toBe("费用事由：餐饮服务\n发生时间：2026-12-07");
  });

  it("recounts when an invoice is removed, and drops the row with the last one", () => {
    const claim = meals();
    const fewer = applyEmployeeEdits(claim, [{ type: "remove_file", fileId: "m1" }], context);
    if (!fewer.ok) throw new Error(fewer.problems.join());
    expect(fewer.claim.rows[0]).toMatchObject({
      amount: "296.6",
      fileId: "m2",
      groupFileIds: ["m2"],
    });
    expect(fewer.claim.rows[0]!.detail).toContain("2026.12.13，上海业务招待客户详情如下");
    const none = applyEmployeeEdits(fewer.claim, [{ type: "remove_file", fileId: "m2" }], context);
    if (!none.ok) throw new Error(none.problems.join());
    expect(none.claim.rows.map((row) => row.category)).toEqual(["交通费"]);
  });

  it("keeps the employee's wording until the invoices change; nobody types the total", () => {
    const claim = meals();
    const rowId = claim.rows[0]!.id;
    const worded = applyEmployeeEdits(
      claim,
      [{ type: "update_row", rowId, detail: "改过的说明" }],
      context,
    );
    if (!worded.ok) throw new Error(worded.problems.join());
    expect(worded.claim.rows[0]!.detail).toBe("改过的说明");
    const retyped = applyEmployeeEdits(
      worded.claim,
      [{ type: "update_row", rowId, amount: "500" }],
      context,
    );
    expect(retyped.ok).toBe(false);
    const byAssistant = applyAssistantUpdate(
      stored(worded.claim),
      { rows: [{ row: 1, detail: "AI 写的说明" }] },
      context,
    );
    expect(byAssistant.ok).toBe(false);
    const more = addFiles(
      worded.claim,
      [mealFile("m4", "10.00", "2026-12-10", "示例丁餐饮有限公司")],
      context,
    );
    if (!more.ok) throw new Error(more.problems.join());
    expect(more.claim.rows[0]!.amount).toBe("429");
    expect(more.claim.rows[0]!.detail).toContain("示例丁餐饮有限公司：¥10");
  });

  it("leaves out invoices whose 元 amount is not read, or was typed over", () => {
    const claim = claimWith([
      mealFile("m1", "122.40", "2026-12-07", "示例甲餐饮有限公司"),
      {
        ...mealFile("m2", "50.00", "2026-12-08", "示例乙餐饮服务有限公司"),
        invoice: {
          ...mealFile("m2", "50.00", "2026-12-08", "示例乙餐饮服务有限公司").invoice,
          amountVerified: false,
        },
      },
    ]);
    expect(claim.rows.map((row) => [row.amount, row.groupFileIds])).toEqual([
      ["122.4", ["m1"]],
      ["", []],
    ]);
  });
});

describe("draftOf and claimForAssistant", () => {
  it("builds the DingTalk draft and an AI view without the account", () => {
    const claim = {
      ...claimWith([invoiceFile("a", { currency: "CNY", value: "680.00" })]),
      bankAccount: { masked: "6222 **** 2222", source: "saved" as const },
    };
    expect(draftOf(claim)).toEqual({
      processCode: "PROC-EXAMPLE",
      deptId: "42",
      values: claim.values,
      rows: [
        {
          amount: "680",
          category: "交通费",
          detail: "费用事由：旅客运输服务\n发生时间：2026-12-09",
        },
      ],
      files: [{ attachmentId: "a", name: "a.pdf" }],
    });
    const view = JSON.stringify(claimForAssistant(claim));
    expect(view).toContain("6222 **** 2222");
    expect(view).toContain("发票（不能改）");
    expect(view).toContain("示例出行科技有限公司");
  });
});
