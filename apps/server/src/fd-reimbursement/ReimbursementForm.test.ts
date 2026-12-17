import { describe, expect, it } from "@effect/vitest";

import {
  buildCreateRequest,
  checkSavedInstance,
  forecastRequest,
  maskAccount,
  normalizeAmount,
  parseForecastRoute,
  parseReimbursementSchema,
  totalOf,
  validateDraft,
} from "./ReimbursementForm.ts";
import { SAMPLE_SCHEMA } from "./ReimbursementForm.fixture.ts";

const form = parseReimbursementSchema(JSON.stringify(SAMPLE_SCHEMA));

const draft = {
  values: [
    { label: "报销人", value: "张三" },
    { label: "报销主体", value: "示例公司甲" },
    { label: "费用性质", value: "日常报销" },
    { label: "收款方开户行", value: "示例银行" },
    { label: "收款方银行帐号", value: "6222000011112222" },
  ],
  rows: [
    { amount: "35.5", category: "交通费", detail: "客户拜访打车" },
    { amount: "200", category: "业务招待费", detail: "3月5日 示例餐厅 招待客户两人 商谈续约" },
  ],
  files: [{ attachmentId: "pending-1", name: "发票.pdf" }],
};

describe("parseReimbursementSchema", () => {
  it("reads the fields, the expense table and the attachment field", () => {
    expect(form.blockers).toEqual([]);
    expect(
      form.fields.map((field) => [field.label, field.kind, field.role, field.required]),
    ).toEqual([
      ["报销人", "text", "applicant", true],
      ["报销主体", "select", "other", true],
      ["费用性质", "select", "other", true],
      ["收款方开户行", "text", "bank_name", true],
      ["收款方银行帐号", "text", "bank_account", true],
      ["关联审批表", "relate", "other", false],
    ]);
    expect(form.table).toEqual({
      label: "报销明细",
      amountLabel: "报销金额(元)",
      categoryLabel: "报销类别",
      categoryOptions: ["交通费", "业务招待费", "其他"],
      detailLabel: "费用明细",
      note: "注：业务招待费请写明时间、地点、人物及事由。",
    });
    expect(form.attachmentLabel).toBe("附件");
    expect(form.relateTemplates).toEqual([{ id: "PROC-EXAMPLE-LOAN", name: "现金预借" }]);
  });

  it("blocks a template with a required field FD cannot fill", () => {
    const schema = {
      ...SAMPLE_SCHEMA,
      items: [
        ...SAMPLE_SCHEMA.items,
        { componentName: "SignatureField", props: { label: "手写签名", required: true } },
      ],
    };
    expect(parseReimbursementSchema(JSON.stringify(schema)).blockers).toEqual([
      "必填项「手写签名」暂不支持从 FD 填写。",
    ]);
  });

  it("blocks unreadable content", () => {
    expect(parseReimbursementSchema("not json").blockers).toEqual(["读不到报销模板的字段。"]);
  });
});

describe("validateDraft", () => {
  it("accepts a complete draft", () => {
    expect(validateDraft(form, draft, { savedBankAccount: false })).toEqual([]);
  });

  it("names every missing or invalid value", () => {
    const problems = validateDraft(
      form,
      {
        values: [{ label: "报销主体", value: "不存在的公司" }],
        rows: [{ amount: "0", category: "", detail: " " }],
        files: [],
      },
      { savedBankAccount: false },
    );
    expect(problems).toEqual([
      "请填写「报销人」。",
      "「报销主体」的选项「不存在的公司」不在模板里。",
      "请填写「费用性质」。",
      "请填写「收款方开户行」。",
      "请填写「收款方银行帐号」。",
      "第 1 行的金额要大于 0。",
      "第 1 行请选择「报销类别」。",
      "第 1 行请填写「费用明细」。",
      "请至少添加一个附件（发票或凭证）。",
    ]);
  });

  it("lets a saved bank account stand in for a blank one", () => {
    const values = draft.values.map((entry) =>
      entry.label === "收款方银行帐号" ? { ...entry, value: "" } : entry,
    );
    expect(validateDraft(form, { ...draft, values }, { savedBankAccount: true })).toEqual([]);
  });
});

describe("buildCreateRequest", () => {
  const route = parseForecastRoute({
    workflowActivityRuleVOs: [
      {
        activityName: "主管",
        activityActioners: [{ name: "李四", emplId: "u-1" }],
        workflowActor: { actorType: "approver", actorKey: "manager" },
      },
      {
        activityName: "抄送人",
        targetSelect: true,
        activityActioners: [
          { name: "王五", emplId: "u-2" },
          { name: "赵六", emplId: "u-3" },
        ],
        workflowActor: { actorType: "notifier", actorKey: "manual_cc", required: false },
      },
    ],
  });

  it("reads the route, keeping a self-select node's default people", () => {
    expect(route).toEqual([
      {
        name: "主管",
        kind: "approver",
        people: ["李四"],
        selection: null,
        selectionRequired: false,
      },
      {
        name: "抄送人",
        kind: "notifier",
        people: ["王五", "赵六"],
        selection: { actorKey: "manual_cc", userIds: ["u-2", "u-3"] },
        selectionRequired: false,
      },
    ]);
  });

  it("writes the table and attachments as the JSON strings DingTalk expects", () => {
    const attachment = {
      spaceId: "s-1",
      fileName: "发票.pdf",
      fileSize: "1024",
      fileType: "pdf",
      fileId: "f-1",
    };
    const request = buildCreateRequest({
      processCode: "PROC-EXAMPLE",
      deptId: 42,
      form,
      values: new Map([
        ...draft.values.map((entry) => [entry.label, entry.value] as const),
        ["关联审批表", ""],
        ["不在模板里的字段", "丢弃"],
      ]),
      rows: draft.rows,
      attachments: [attachment],
      route,
    });
    expect(request.processCode).toBe("PROC-EXAMPLE");
    expect(request.deptId).toBe(42);
    expect(request.formComponentValues.map((entry) => entry.name)).toEqual([
      "报销人",
      "报销主体",
      "费用性质",
      "收款方开户行",
      "收款方银行帐号",
      "报销明细",
      "附件",
    ]);
    const table = request.formComponentValues.find((entry) => entry.name === "报销明细")!;
    expect(JSON.parse(table.value)).toEqual([
      [
        { name: "报销金额(元)", value: "35.50" },
        { name: "报销类别", value: "交通费" },
        { name: "费用明细", value: "客户拜访打车" },
      ],
      [
        { name: "报销金额(元)", value: "200" },
        { name: "报销类别", value: "业务招待费" },
        { name: "费用明细", value: "3月5日 示例餐厅 招待客户两人 商谈续约" },
      ],
    ]);
    const files = request.formComponentValues.find((entry) => entry.name === "附件")!;
    expect(JSON.parse(files.value)).toEqual([attachment]);
    expect(request.targetSelectActioners).toEqual([
      { actionerKey: "manual_cc", actionerStaffIds: ["u-2", "u-3"] },
    ]);
    // The route preview takes the same values one array deeper.
    expect(forecastRequest(request)).toEqual({
      processCode: "PROC-EXAMPLE",
      deptId: 42,
      formComponentValues: [request.formComponentValues],
    });
  });
});

describe("checkSavedInstance", () => {
  it("counts rows that kept an amount and saved attachments", () => {
    const detail = {
      formValueVOS: [
        {
          name: "报销明细",
          value: JSON.stringify([
            { rowValue: [{ label: "报销金额(元)", value: "35.5" }] },
            { rowValue: [{ label: "报销金额(元)", value: "" }] },
          ]),
        },
        { name: "附件", value: JSON.stringify([{ fileId: "f-1" }, { fileId: "f-2" }]) },
      ],
    };
    expect(checkSavedInstance(detail, form)).toEqual({ rowsWithAmount: 1, attachmentsSaved: 2 });
    expect(checkSavedInstance({}, form)).toEqual({ rowsWithAmount: 0, attachmentsSaved: 0 });
  });
});

describe("amounts and masking", () => {
  it("sums to the fen and writes the total in words", () => {
    expect(totalOf([{ amount: "0.1" }, { amount: "0.2" }, { amount: "4175" }])).toEqual({
      total: "4175.30",
      totalInWords: "肆仟壹佰柒拾伍元叁角",
    });
  });

  it("normalizes amounts to at most two decimals", () => {
    expect(normalizeAmount("675")).toBe("675");
    expect(normalizeAmount("12.5")).toBe("12.50");
  });

  it("masks all but the ends of a bank account", () => {
    expect(maskAccount("6222 0000 1111 2222")).toBe("6222 **** 2222");
    expect(maskAccount("1234")).toBe("****");
  });
});
