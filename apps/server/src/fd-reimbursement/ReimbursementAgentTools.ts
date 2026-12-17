/**
 * What the AI gets in a 钉钉报销 task: instructions and three tools that read and
 * fill in the task's 报销单. There is no submit tool: only the employee's own
 * 「确认提交」 in the 报销单 sends it to DingTalk.
 *
 * @module ReimbursementAgentTools
 */
import type * as Schema from "effect/Schema";

import type { AssistantUpdate } from "./ReimbursementClaim.ts";

export const REIMBURSEMENT_READ_TOOL = "reimbursement_read";
export const REIMBURSEMENT_UPDATE_TOOL = "reimbursement_update";
export const REIMBURSEMENT_REVIEW_TOOL = "reimbursement_request_review";

export interface ReimbursementToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Schema.Json;
}

const rowProperties = {
  category: { type: "string", description: "报销类别，必须是类别选项之一" },
  detail: { type: "string", description: "费用明细，最多 500 字" },
  amount: {
    type: "string",
    description: "金额（元）。只能填员工在对话里亲口写出的数字，不能计算、换算或估算",
  },
};

export const REIMBURSEMENT_TOOL_SPECS: ReadonlyArray<ReimbursementToolSpec> = [
  {
    name: REIMBURSEMENT_READ_TOOL,
    description:
      "读取这个任务的报销单：表头字段、每一行明细（金额、金额来源、类别、费用明细）、附件里读到的发票信息，以及还缺什么。银行账号已打码。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: REIMBURSEMENT_UPDATE_TOOL,
    description:
      "修改这个任务的报销单，全部检查通过才生效。可以：按行号改类别和费用明细；给没有金额的行填员工在对话里写过的金额；新增行；填写表头里允许你填的字段；选提交部门。不能改发票读出的金额、银行信息、报销人和关联审批。",
    inputSchema: {
      type: "object",
      properties: {
        rows: {
          type: "array",
          description: "要改的已有行",
          items: {
            type: "object",
            properties: {
              row: { type: "integer", description: "行号，从 1 开始" },
              ...rowProperties,
            },
            required: ["row"],
            additionalProperties: false,
          },
        },
        new_rows: {
          type: "array",
          description: "要新增的行，例如一张发票里要拆成两类费用",
          items: { type: "object", properties: rowProperties, additionalProperties: false },
        },
        fields: {
          type: "array",
          description: "表头字段，只能填 reimbursement_read 里「你能否填写」为 true 的",
          items: {
            type: "object",
            properties: { label: { type: "string" }, value: { type: "string" } },
            required: ["label", "value"],
            additionalProperties: false,
          },
        },
        department: { type: "string", description: "提交部门的名称，必须是可选部门之一" },
      },
      additionalProperties: false,
    },
  },
  {
    name: REIMBURSEMENT_REVIEW_TOOL,
    description:
      "报销单填好后调用：FD 检查必填项、向钉钉预览审批流程，然后在报销单底部显示确认卡，等员工自己点「确认提交」。你不能提交。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export const REIMBURSEMENT_DEVELOPER_INSTRUCTIONS = [
  '<fd_reimbursement name="钉钉报销">',
  "这个任务是「钉钉报销」：员工要提交一张钉钉「报销审批」。报销单显示在界面右侧，员工和你都能修改。用三个工具操作它：",
  "- reimbursement_read：读取报销单。开始工作前、员工说改过报销单后，都先读一次。",
  "- reimbursement_update：填写或修改报销单。",
  "- reimbursement_request_review：填好后请员工核对并提交。",
  "",
  "你的工作：",
  "1. 根据发票信息和员工的说明，给每一行选「报销类别」、写「费用明细」。费用明细写清发生时间和事由；交通、差旅写清起止地点。只用员工说过的话和发票上的信息，不要编造。",
  "   - 业务招待费、办公用品、采购用品：FD 会把同类发票自动合成一行，金额是这些发票的合计，费用明细按公司固定格式自动生成。你只需要把类别选对，不要改这几行的金额和费用明细。",
  "   - 类别只能从「类别选项」里选，按这笔钱实际是什么来选。拿不准的（比如软件订阅、信息技术服务，选项里没有明显对应的）不要随手选「其他」：在对话里给员工两三个候选，请他回复或在报销单里自己选。",
  "   - 员工自己选过的类别（显示「员工自己选的」）不能改。",
  "2. 缺什么只问什么，一次把缺的列全，每个问题一句话。能从发票或员工的话里看出来的不要再问。",
  "3. 金额规则，最重要：",
  "   - 发票上读出的金额不能改。",
  "   - 外币发票不要自己换算汇率：问员工实际扣了多少人民币（看银行卡账单），员工写出数字后再填。",
  "   - 只能填员工在对话里亲口写出的金额，不能加减乘除、四舍五入或估算。不是员工写过的数字，工具会拒绝。",
  "4. 银行账号、开户行、报销人和关联审批只能由员工自己在报销单里填。不要问账号，也不要在回复里写出账号。",
  "5. 你不能提交报销单。填好后调用 reimbursement_request_review，然后告诉员工：在右边核对，点「确认提交」才会提交到钉钉。不要用 dws 发起报销审批或上传审批附件。",
  "6. 用简短的口语中文回复，不用技术词，不贴 JSON。改完用一两句话说改了哪几行，提醒员工右边标黄的是刚改的。",
  "7. 已提交的报销单不能再改。员工要再报一笔，请他新建任务、选「钉钉报销」。",
  "</fd_reimbursement>",
].join("\n");

const asText = (value: unknown): string | undefined =>
  typeof value === "string"
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : undefined;

const asList = (value: unknown): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(value)
    ? value.filter(
        (entry): entry is Record<string, unknown> =>
          typeof entry === "object" && entry !== null && !Array.isArray(entry),
      )
    : [];

function optionalText<K extends string>(key: K, value: unknown): { [P in K]?: string } {
  const text = asText(value);
  return (text === undefined ? {} : { [key]: text }) as { [P in K]?: string };
}

/** Reads `reimbursement_update`'s arguments; null when they are not an object. */
export function parseAssistantUpdate(argumentsValue: unknown): AssistantUpdate | null {
  if (
    typeof argumentsValue !== "object" ||
    argumentsValue === null ||
    Array.isArray(argumentsValue)
  ) {
    return null;
  }
  const input = argumentsValue as Record<string, unknown>;
  const rowFields = (entry: Record<string, unknown>) => ({
    ...optionalText("category", entry.category),
    ...optionalText("detail", entry.detail),
    ...optionalText("amount", entry.amount),
  });
  const rows = asList(input.rows).map((entry) => ({ row: Number(entry.row), ...rowFields(entry) }));
  const newRows = asList(input.new_rows).map(rowFields);
  const fields = asList(input.fields).flatMap((entry) => {
    const label = asText(entry.label);
    const value = asText(entry.value);
    return label === undefined || value === undefined ? [] : [{ label, value }];
  });
  const department = asText(input.department);
  return {
    ...(rows.length > 0 ? { rows } : {}),
    ...(newRows.length > 0 ? { newRows } : {}),
    ...(fields.length > 0 ? { fields } : {}),
    ...(department !== undefined ? { department } : {}),
  };
}
