/**
 * Pure helpers between DingTalk's approval API and the 报销 page: reading a template's
 * form schema, assembling the create request, and reading the route and the saved
 * instance back. Field formats follow the official dws OA guide
 * (dingtalk-misc/references/oa/oa-form-components.md).
 */
import type {
  ReimbursementDraft,
  ReimbursementField,
  ReimbursementFieldRole,
  ReimbursementRouteNode,
  ReimbursementTable,
} from "@t3tools/contracts";

import { amountInChineseWords } from "./InvoiceText.ts";

export interface RelateTemplate {
  readonly id: string;
  readonly name: string;
}

export interface ParsedReimbursementForm {
  readonly title: string;
  readonly fields: ReadonlyArray<ReimbursementField>;
  readonly table: ReimbursementTable | null;
  readonly attachmentLabel: string | null;
  readonly relateTemplates: ReadonlyArray<RelateTemplate>;
  /** Why FD cannot submit this template safely; empty when it can. */
  readonly blockers: ReadonlyArray<string>;
}

interface SchemaComponent {
  readonly componentName?: unknown;
  readonly props?: Record<string, unknown>;
  readonly children?: ReadonlyArray<SchemaComponent>;
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const asString = (value: unknown): string | null =>
  typeof value === "string" && value.trim() ? value.trim() : null;

function optionValues(props: Record<string, unknown>): string[] {
  const options = Array.isArray(props.options) ? props.options : [];
  return options.flatMap((option) => {
    const value = asString(asRecord(option)?.value);
    return value ? [value] : [];
  });
}

function fieldRole(label: string): ReimbursementFieldRole {
  if (/(报销人|申请人)/.test(label)) return "applicant";
  if (/开户行/.test(label)) return "bank_name";
  if (/(帐号|账号|卡号)/.test(label)) return "bank_account";
  return "other";
}

const TOP_LEVEL_KINDS: Readonly<Record<string, ReimbursementField["kind"]>> = {
  TextField: "text",
  NumberField: "text",
  MoneyField: "text",
  TextareaField: "textarea",
  DDSelectField: "select",
  RelateField: "relate",
};
const AMOUNT_COMPONENTS = new Set(["CalculateField", "MoneyField", "NumberField", "TextField"]);

function parseTable(
  component: SchemaComponent,
  label: string,
  blockers: string[],
): ReimbursementTable | null {
  const children = component.children ?? [];
  let amountLabel: string | null = null;
  let categoryLabel: string | null = null;
  let categoryOptions: string[] = [];
  let detailLabel: string | null = null;
  let note: string | null = null;
  for (const child of children) {
    const name = asString(child.componentName) ?? "";
    const props = asRecord(child.props) ?? {};
    const childLabel = asString(props.label);
    if (name === "TextNote") {
      note ??= asString(props.content);
      continue;
    }
    if (!childLabel) continue;
    if (!amountLabel && AMOUNT_COMPONENTS.has(name) && /金额/.test(childLabel)) {
      amountLabel = childLabel;
    } else if (!categoryLabel && name === "DDSelectField") {
      categoryLabel = childLabel;
      categoryOptions = optionValues(props);
    } else if (!detailLabel && (name === "TextareaField" || name === "TextField")) {
      detailLabel = childLabel;
    } else if (props.required === true) {
      blockers.push(`「${label}」里的必填项「${childLabel}」暂不支持从 FD 填写。`);
    }
  }
  if (!amountLabel) {
    blockers.push(`「${label}」里没有金额列。`);
    return null;
  }
  return { label, amountLabel, categoryLabel, categoryOptions, detailLabel, note };
}

/** Reads `form-schema`'s `result.content` (a JSON string) into what the page renders. */
export function parseReimbursementSchema(content: string): ParsedReimbursementForm {
  let root: Record<string, unknown> | null = null;
  try {
    root = asRecord(JSON.parse(content));
  } catch {
    root = null;
  }
  const blockers: string[] = [];
  const fields: ReimbursementField[] = [];
  const relateTemplates: RelateTemplate[] = [];
  let table: ReimbursementTable | null = null;
  let attachmentLabel: string | null = null;
  const items = Array.isArray(root?.items) ? (root.items as SchemaComponent[]) : [];
  if (items.length === 0) blockers.push("读不到报销模板的字段。");

  for (const component of items) {
    const name = asString(component.componentName) ?? "";
    const props = asRecord(component.props) ?? {};
    const label = asString(props.label);
    const required = props.required === true;
    if (name === "TextNote" || !label) continue;
    if (name === "TableField") {
      if (table) blockers.push(`模板有多个明细表（「${label}」），暂不支持。`);
      else table = parseTable(component, label, blockers);
      continue;
    }
    if (name === "DDAttachment") {
      attachmentLabel ??= label;
      continue;
    }
    const kind = TOP_LEVEL_KINDS[name];
    if (!kind) {
      if (required) blockers.push(`必填项「${label}」暂不支持从 FD 填写。`);
      continue;
    }
    if (kind === "relate") {
      const templates = Array.isArray(props.availableTemplates) ? props.availableTemplates : [];
      for (const template of templates) {
        const record = asRecord(template);
        const id = asString(record?.id);
        const templateName = asString(record?.name);
        if (id && templateName) relateTemplates.push({ id, name: templateName });
      }
    }
    fields.push({
      label,
      kind,
      role: kind === "text" ? fieldRole(label) : "other",
      required,
      options: kind === "select" ? optionValues(props) : [],
    });
  }
  if (!table && items.length > 0) blockers.push("模板没有报销明细表。");
  if (!attachmentLabel && items.length > 0) blockers.push("模板没有附件字段。");
  return {
    title: asString(root?.title) ?? "报销审批",
    fields,
    table,
    attachmentLabel,
    relateTemplates,
    blockers,
  };
}

export interface ForecastNode extends ReimbursementRouteNode {
  /** Set for a self-select node (targetSelect): who FD selects, by DingTalk userId. */
  readonly selection: { readonly actorKey: string; readonly userIds: ReadonlyArray<string> } | null;
  readonly selectionRequired: boolean;
}

/** Reads `forecast-process`'s `result.workflowActivityRuleVOs`. */
export function parseForecastRoute(result: unknown): ReadonlyArray<ForecastNode> {
  const rules = asRecord(result)?.workflowActivityRuleVOs;
  if (!Array.isArray(rules)) return [];
  return rules.flatMap((rule): ForecastNode[] => {
    const record = asRecord(rule);
    const name = asString(record?.activityName);
    if (!record || !name) return [];
    const actor = asRecord(record.workflowActor) ?? {};
    const actioners = Array.isArray(record.activityActioners) ? record.activityActioners : [];
    const people = actioners.flatMap((actioner) => {
      const label = asString(asRecord(actioner)?.name);
      return label ? [label] : [];
    });
    const userIds = actioners.flatMap((actioner) => {
      const id = asString(asRecord(actioner)?.emplId);
      return id ? [id] : [];
    });
    const actorKey = asString(actor.actorKey);
    return [
      {
        name,
        kind: actor.actorType === "notifier" ? "notifier" : "approver",
        people,
        // The template's own default people for a self-select node, as the DingTalk
        // client pre-fills them.
        selection: record.targetSelect === true && actorKey ? { actorKey, userIds } : null,
        selectionRequired: record.targetSelect === true && actor.required === true,
      },
    ];
  });
}

export interface AttachmentValue {
  readonly spaceId: string;
  readonly fileName: string;
  readonly fileSize: string;
  readonly fileType: string;
  readonly fileId: string;
}

export interface CreateRequest {
  readonly processCode: string;
  readonly deptId: number;
  readonly formComponentValues: ReadonlyArray<{ readonly name: string; readonly value: string }>;
  readonly targetSelectActioners?: ReadonlyArray<{
    readonly actionerKey: string;
    readonly actionerStaffIds: ReadonlyArray<string>;
  }>;
}

/** Problems with a draft, in words for the employee; empty when it can be submitted. */
export function validateDraft(
  form: ParsedReimbursementForm,
  draft: Pick<ReimbursementDraft, "values" | "rows" | "files">,
  options: { readonly savedBankAccount: boolean },
): ReadonlyArray<string> {
  const problems: string[] = [];
  const values = new Map(draft.values.map((entry) => [entry.label, entry.value.trim()]));
  for (const field of form.fields) {
    const value = values.get(field.label) ?? "";
    const usesSaved = field.role === "bank_account" && value === "" && options.savedBankAccount;
    if (field.required && value === "" && !usesSaved) problems.push(`请填写「${field.label}」。`);
    if (field.kind === "select" && value !== "" && !field.options.includes(value)) {
      problems.push(`「${field.label}」的选项「${value}」不在模板里。`);
    }
  }
  const table = form.table;
  if (table) {
    draft.rows.forEach((row, index) => {
      const at = `第 ${String(index + 1)} 行`;
      if (!(Number(row.amount) > 0)) problems.push(`${at}的金额要大于 0。`);
      if (table.categoryLabel && !table.categoryOptions.includes(row.category)) {
        problems.push(`${at}请选择「${table.categoryLabel}」。`);
      }
      if (table.detailLabel && row.detail.trim() === "") {
        problems.push(`${at}请填写「${table.detailLabel}」。`);
      }
    });
  }
  if (draft.files.length === 0) problems.push("请至少添加一个附件（发票或凭证）。");
  return problems;
}

/** Builds `create-instance --request`; values for fields the form lacks are dropped. */
export function buildCreateRequest(input: {
  readonly processCode: string;
  readonly deptId: number;
  readonly form: ParsedReimbursementForm;
  readonly values: ReadonlyMap<string, string>;
  readonly rows: ReimbursementDraft["rows"];
  readonly attachments: ReadonlyArray<AttachmentValue>;
  readonly route: ReadonlyArray<ForecastNode>;
}): CreateRequest {
  const formComponentValues: Array<{ name: string; value: string }> = [];
  for (const field of input.form.fields) {
    const value = input.values.get(field.label)?.trim() ?? "";
    if (value !== "") formComponentValues.push({ name: field.label, value });
  }
  const table = input.form.table;
  if (table) {
    const rows = input.rows.map((row) => [
      { name: table.amountLabel, value: normalizeAmount(row.amount) },
      ...(table.categoryLabel ? [{ name: table.categoryLabel, value: row.category }] : []),
      ...(table.detailLabel ? [{ name: table.detailLabel, value: row.detail.trim() }] : []),
    ]);
    formComponentValues.push({ name: table.label, value: JSON.stringify(rows) });
  }
  if (input.form.attachmentLabel && input.attachments.length > 0) {
    formComponentValues.push({
      name: input.form.attachmentLabel,
      value: JSON.stringify(input.attachments),
    });
  }
  const targetSelectActioners = input.route.flatMap((node) =>
    node.selection && node.selection.userIds.length > 0
      ? [{ actionerKey: node.selection.actorKey, actionerStaffIds: node.selection.userIds }]
      : [],
  );
  return {
    processCode: input.processCode,
    deptId: input.deptId,
    formComponentValues,
    ...(targetSelectActioners.length > 0 ? { targetSelectActioners } : {}),
  };
}

/** `forecast-process --request` takes the same values wrapped in one more array. */
export function forecastRequest(request: CreateRequest): unknown {
  return {
    processCode: request.processCode,
    deptId: request.deptId,
    formComponentValues: [request.formComponentValues],
  };
}

/** "675" → "675", "12.5" → "12.50": the amount as the employee typed it, two decimals at most. */
export function normalizeAmount(amount: string): string {
  const value = Number(amount);
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

/** Sum of row amounts, exact to the fen. */
export function totalOf(rows: ReadonlyArray<{ readonly amount: string }>): {
  readonly total: string;
  readonly totalInWords: string;
} {
  const fen = rows.reduce((sum, row) => sum + Math.round(Number(row.amount) * 100), 0);
  const value = fen / 100;
  return { total: value.toFixed(2), totalInWords: amountInChineseWords(value) };
}

export interface SavedInstanceCheck {
  readonly rowsWithAmount: number;
  readonly attachmentsSaved: number;
}

/** Reads `detail`'s `result.formValueVOS`: how many rows kept an amount, how many files. */
export function checkSavedInstance(
  detail: unknown,
  form: Pick<ParsedReimbursementForm, "table" | "attachmentLabel">,
): SavedInstanceCheck {
  const values = asRecord(detail)?.formValueVOS;
  let rowsWithAmount = 0;
  let attachmentsSaved = 0;
  if (!Array.isArray(values)) return { rowsWithAmount, attachmentsSaved };
  for (const entry of values) {
    const record = asRecord(entry);
    if (!record) continue;
    const parse = (): unknown => {
      try {
        return JSON.parse(String(record.value ?? ""));
      } catch {
        return null;
      }
    };
    if (form.table && record.name === form.table.label) {
      const rows = parse();
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        const cells = asRecord(row)?.rowValue;
        if (!Array.isArray(cells)) continue;
        const amount = cells.find((cell) => {
          const cellRecord = asRecord(cell);
          return (
            cellRecord?.label === form.table!.amountLabel ||
            cellRecord?.key === form.table!.amountLabel
          );
        });
        if (Number(asRecord(amount)?.value) > 0) rowsWithAmount += 1;
      }
    } else if (form.attachmentLabel && record.name === form.attachmentLabel) {
      const files = parse();
      if (Array.isArray(files)) attachmentsSaved = files.length;
    }
  }
  return { rowsWithAmount, attachmentsSaved };
}

/** Masks a bank account for display: "6222 **** 1234". */
export function maskAccount(account: string): string {
  const digits = account.replace(/\s+/g, "");
  if (digits.length <= 8) return "****";
  return `${digits.slice(0, 4)} **** ${digits.slice(-4)}`;
}
