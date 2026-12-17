import { ThreadId, type ReimbursementClaim } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  changedByAssistant,
  claimStage,
  claimSummary,
  claimTotal,
  confirmLines,
  describeClaimFile,
  fileTypeOf,
  formatYuan,
  normalizeAmountInput,
  routeNodeLabel,
  shownAmount,
} from "./claimView";

const CLAIM: ReimbursementClaim = {
  threadId: ThreadId.make("thread-1"),
  version: 3,
  createdAt: 0,
  updatedAt: 0,
  form: {
    processCode: "PROC-EXAMPLE",
    processName: "报销审批",
    applicantName: "张三",
    departments: [{ id: "42", name: "示例部门" }],
    fields: [
      { label: "报销人", kind: "text", role: "applicant", required: true, options: [] },
      { label: "报销主体", kind: "select", role: "other", required: true, options: ["示例公司"] },
      { label: "收款方银行帐号", kind: "text", role: "bank_account", required: true, options: [] },
      { label: "备注", kind: "textarea", role: "other", required: false, options: [] },
      { label: "关联审批表", kind: "relate", role: "other", required: false, options: [] },
    ],
    table: {
      label: "报销明细",
      amountLabel: "报销金额(元)",
      categoryLabel: "报销类别",
      categoryOptions: ["交通费"],
      detailLabel: "费用明细",
      note: null,
    },
    attachmentLabel: "附件",
    remembered: [],
    savedBankAccount: null,
  },
  deptId: "42",
  values: [
    { label: "报销人", value: "张三" },
    { label: "报销主体", value: "示例公司" },
    { label: "关联审批表", value: "inst-9" },
  ],
  bankAccount: { masked: "6222 **** 2222", source: "saved" },
  files: [],
  rows: [
    {
      id: "r1",
      amount: "123.5",
      amountSource: "invoice",
      category: "交通费",
      categoryByEmployee: false,
      detail: "",
      fileId: null,
      groupFileIds: [],
      foreignAmount: null,
      invoiceNumber: null,
    },
    {
      id: "r2",
      amount: "",
      amountSource: null,
      category: "",
      categoryByEmployee: false,
      detail: "",
      fileId: null,
      groupFileIds: [],
      foreignAmount: "US$50.00",
      invoiceNumber: null,
    },
  ],
  problems: [],
  lastChange: { by: "assistant", rowIds: ["r1"], labels: ["备注"], at: 1 },
  review: null,
  submission: null,
  submitting: false,
  submitFailure: null,
};

describe("claimView", () => {
  it("accepts PDFs and pictures only", () => {
    expect(fileTypeOf({ name: "a.PDF", type: "" })).toBe("document");
    expect(fileTypeOf({ name: "a.jpeg", type: "image/jpeg" })).toBe("image");
    expect(fileTypeOf({ name: "a.svg", type: "image/svg+xml" })).toBeNull();
    expect(fileTypeOf({ name: "a.docx", type: "application/msword" })).toBeNull();
  });

  it("reads amounts the way the local service does", () => {
    expect(normalizeAmountInput("1,234.50")).toBe("1234.5");
    // Shown the way DingTalk keeps it: no thousands separator.
    expect(formatYuan(4175)).toBe("4175.00");
    expect(shownAmount("12345.6")).toBe("12345.60");
    expect(normalizeAmountInput("¥80元")).toBe("80");
    expect(normalizeAmountInput("0")).toBeNull();
  });

  it("totals to the fen and counts rows still waiting for an amount", () => {
    expect(claimTotal([{ amount: "0.1" }, { amount: "0.2" }, { amount: "" }])).toEqual({
      total: 0.3,
      missing: 1,
    });
    expect(claimSummary(CLAIM)).toBe("2 行明细，合计 ¥123.50，还有 1 行待填金额");
  });

  it("describes files in one short line", () => {
    const invoice = {
      kind: "cn_invoice" as const,
      title: null,
      invoiceNumber: "1",
      issueDate: "2026-12-08",
      seller: null,
      buyer: null,
      items: [],
      servicePeriod: null,
      amount: { currency: "CNY", value: "123.50" },
      amountVerified: true,
      suggestedCategory: null,
    };
    const base = { id: "f", name: "a.pdf", kind: "pdf" as const, note: null };
    expect(describeClaimFile({ ...base, invoice })).toBe("¥123.50 · 12-08");
    expect(
      describeClaimFile({
        ...base,
        invoice: { ...invoice, amount: { currency: "USD", value: "50" } },
        note: "外币发票：请填写实际扣款的人民币金额",
      }),
    ).toBe("外币 US$50.00 · 12-08 · 外币发票：请填写实际扣款的人民币金额");
    expect(describeClaimFile({ ...base, kind: "image", invoice: null })).toBe("图片");
  });

  it("highlights only what the AI changed last", () => {
    expect(changedByAssistant(CLAIM, { rowId: "r1" })).toBe(true);
    expect(changedByAssistant(CLAIM, { rowId: "r2" })).toBe(false);
    expect(changedByAssistant(CLAIM, { label: "备注" })).toBe(true);
    const byEmployee = { ...CLAIM, lastChange: { ...CLAIM.lastChange!, by: "employee" as const } };
    expect(changedByAssistant(byEmployee, { rowId: "r1" })).toBe(false);
  });

  it("knows when a check still matches the claim", () => {
    const review = {
      route: [],
      total: "1",
      totalInWords: "壹元整",
      digest: "d",
      warnings: [],
      version: 3,
      requestedBy: "assistant" as const,
      at: 1,
    };
    expect(claimStage(CLAIM)).toBe("editing");
    expect(claimStage({ ...CLAIM, review })).toBe("checked");
    expect(claimStage({ ...CLAIM, review: { ...review, version: 2 } })).toBe("editing");
    expect(claimStage({ ...CLAIM, submitting: true })).toBe("submitting");
  });

  it("shows the confirm card's lines without the applicant and with the account masked", () => {
    expect(confirmLines(CLAIM)).toEqual([
      ["提交部门", "示例部门"],
      ["报销主体", "示例公司"],
      ["收款方银行帐号", "6222 **** 2222"],
      ["关联审批表", "已关联"],
    ]);
    expect(routeNodeLabel({ name: "抄送人", kind: "notifier", people: ["王五"] })).toBe(
      "抄送人 · 王五",
    );
    expect(routeNodeLabel({ name: "财务", kind: "notifier", people: [] })).toBe("抄送 · 财务");
  });
});
