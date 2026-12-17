/**
 * The 报销单 of one task, as pure functions: how it starts, how the employee's
 * edits and the AI's updates change it, what is still missing, and the draft it
 * becomes for DingTalk.
 *
 * The AI may fill in categories, details and header fields. It never invents an
 * amount: amounts come from the invoice (read by FD), from the employee typing in
 * the 报销单, or from a number the employee wrote in the conversation.
 *
 * @module ReimbursementClaim
 */
import {
  REIMBURSEMENT_MAX_DETAIL_LENGTH,
  REIMBURSEMENT_MAX_FILES,
  REIMBURSEMENT_MAX_ROWS,
  type ReimbursementBankAccount,
  type ReimbursementClaim,
  type ReimbursementClaimEdit,
  type ReimbursementClaimFile,
  type ReimbursementClaimRow,
  type ReimbursementDraft,
  type ReimbursementForm,
  type ReimbursementInvoice,
  type ThreadId,
} from "@t3tools/contracts";

import {
  type GroupedInvoice,
  groupedDetail,
  isGroupedCategory,
} from "./ReimbursementDetailFormats.ts";

const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/;
const MAX_EMPLOYEE_AMOUNTS = 200;
const MAX_VALUE_LENGTH = 200;

const CURRENCY_SIGNS: Readonly<Record<string, string>> = {
  USD: "US$",
  EUR: "€",
  GBP: "£",
  JPY: "JP¥",
  HKD: "HK$",
  EGP: "E£",
};

/** The 报销单 as it is kept on disk: the claim plus what only the server needs. */
export interface StoredClaim {
  readonly claim: ReimbursementClaim;
  /** Amounts the employee wrote in the conversation, normalized ("356.2"). */
  readonly employeeAmounts: ReadonlyArray<string>;
}

export interface ClaimRefusal {
  readonly ok: false;
  readonly problems: ReadonlyArray<string>;
}

export type ClaimChangeResult =
  | { readonly ok: true; readonly claim: ReimbursementClaim }
  | ClaimRefusal;

/** Accepts what people type ("1,234.5", "¥ 80", "80元"); null when it is not an amount above 0. */
export function normalizeAmountInput(input: string): string | null {
  const cleaned = input.replace(/[,，\s¥￥元]/g, "");
  if (!AMOUNT_PATTERN.test(cleaned) || !(Number(cleaned) > 0)) return null;
  return String(Number(cleaned));
}

/**
 * Every amount-like number in a message the employee sent, normalized: "扣了 356.20，
 * 3 个人" gives ["356.2", "3"]. Pieces of dates count too ("12 月 9 日" gives "12" and
 * "9"); a number only matters once the AI puts it into a row, where it shows as
 * "对话中提供" for the employee to check. Card numbers are too long to pass.
 */
export function amountsInText(text: string): ReadonlyArray<string> {
  const found = new Set<string>();
  for (const match of text.replace(/[,，](?=\d{3}\b)/g, "").matchAll(/\d+(?:\.\d+)?/g)) {
    const normalized = normalizeAmountInput(match[0]);
    if (normalized) found.add(normalized);
  }
  return [...found];
}

/** Adds the amounts in a message to what the employee has said, newest last. */
export function rememberEmployeeAmounts(
  stored: StoredClaim,
  text: string,
): ReadonlyArray<string> | null {
  const amounts = amountsInText(text);
  if (amounts.length === 0) return null;
  const merged = [
    ...stored.employeeAmounts.filter((amount) => !amounts.includes(amount)),
    ...amounts,
  ];
  return merged.slice(-MAX_EMPLOYEE_AMOUNTS);
}

export function describeInvoiceAmount(invoice: ReimbursementInvoice): string | null {
  if (!invoice.amount) return null;
  const value = Number(invoice.amount.value);
  const shown = Number.isFinite(value)
    ? value.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
        useGrouping: false,
      })
    : invoice.amount.value;
  return invoice.amount.currency === "CNY"
    ? `¥${shown}`
    : `${CURRENCY_SIGNS[invoice.amount.currency] ?? `${invoice.amount.currency} `}${shown}`;
}

/** Starting header values: the applicant, what the last claim used, single-option selects. */
export function initialValues(form: ReimbursementForm): ReadonlyArray<{
  readonly label: string;
  readonly value: string;
}> {
  return form.fields.flatMap((field) => {
    if (field.role === "bank_account") return [];
    const remembered = form.remembered.find((entry) => entry.label === field.label)?.value;
    if (field.role === "applicant" && form.applicantName) {
      return [{ label: field.label, value: form.applicantName }];
    }
    if (remembered) return [{ label: field.label, value: remembered }];
    if (field.kind === "select" && field.options.length === 1) {
      return [{ label: field.label, value: field.options[0]! }];
    }
    return [];
  });
}

export function createClaim(input: {
  readonly threadId: ThreadId;
  readonly form: ReimbursementForm;
  readonly bankAccount: ReimbursementBankAccount | null;
  readonly now: number;
}): ReimbursementClaim {
  return withProblems({
    threadId: input.threadId,
    version: 1,
    createdAt: input.now,
    updatedAt: input.now,
    form: input.form,
    deptId: input.form.departments[0]?.id ?? "",
    values: initialValues(input.form),
    bankAccount: input.bankAccount,
    files: [],
    rows: [],
    problems: [],
    lastChange: null,
    review: null,
    submission: null,
    submitting: false,
    submitFailure: null,
  });
}

/** What still has to be filled in before the claim can be checked, in the employee's words. */
export function claimProblems(claim: ReimbursementClaim): ReadonlyArray<string> {
  const { form } = claim;
  const problems: string[] = [];
  if (!form.departments.some((department) => department.id === claim.deptId)) {
    problems.push("请选择提交部门");
  }
  for (const field of form.fields) {
    if (!field.required) continue;
    if (field.role === "bank_account") {
      if (!claim.bankAccount) problems.push(`请填写「${field.label}」`);
      continue;
    }
    if (!valueOf(claim, field.label)) problems.push(`请填写「${field.label}」`);
  }
  if (claim.rows.length === 0) problems.push("请至少添加一行报销明细");
  claim.rows.forEach((row, index) => {
    const at = `第 ${String(index + 1)} 行`;
    if (!normalizeAmountInput(row.amount)) problems.push(`${at}还没有金额`);
    if (form.table.categoryLabel && !form.table.categoryOptions.includes(row.category)) {
      problems.push(`${at}请选择「${form.table.categoryLabel}」`);
    }
    if (form.table.detailLabel && !row.detail.trim()) {
      problems.push(`${at}请填写「${form.table.detailLabel}」`);
    }
  });
  if (claim.files.length === 0) problems.push(`请添加「${form.attachmentLabel}」（发票或凭证）`);
  return problems;
}

export function withProblems(claim: ReimbursementClaim): ReimbursementClaim {
  return { ...claim, problems: claimProblems(claim) };
}

function valueOf(claim: ReimbursementClaim, label: string): string {
  return claim.values.find((entry) => entry.label === label)?.value.trim() ?? "";
}

function setValue(
  values: ReimbursementClaim["values"],
  label: string,
  value: string,
): ReimbursementClaim["values"] {
  const trimmed = value.trim();
  const rest = values.filter((entry) => entry.label !== label);
  return trimmed ? [...rest, { label, value: trimmed }] : rest;
}

/**
 * The row an invoice suggests, or null when the file only backs up a row that is
 * already there (a receipt for an invoice already read). Amounts in 元 are taken
 * as read; other currencies leave the 元 amount for the employee.
 */
export function rowFromInvoice(input: {
  readonly id: string;
  readonly file: ReimbursementClaimFile;
  /** Invoice numbers that already have a row, merged rows' invoices included. */
  readonly taken: ReadonlySet<string>;
  readonly categoryOptions: ReadonlyArray<string>;
}): ReimbursementClaimRow | null {
  const invoice = input.file.invoice;
  if (!invoice) return null;
  if (invoice.invoiceNumber && input.taken.has(invoice.invoiceNumber)) return null;
  const yuan =
    invoice.amount?.currency === "CNY" && invoice.amountVerified
      ? normalizeAmountInput(invoice.amount.value)
      : null;
  const foreignAmount =
    invoice.amount && invoice.amount.currency !== "CNY" ? describeInvoiceAmount(invoice) : null;
  const purpose = invoice.items.length > 0 ? invoice.items.join("、") : (invoice.seller ?? "");
  const category =
    invoice.suggestedCategory && input.categoryOptions.includes(invoice.suggestedCategory)
      ? invoice.suggestedCategory
      : "";
  const detail = [
    purpose ? `费用事由：${purpose}` : null,
    invoice.issueDate ? `发生时间：${invoice.issueDate}` : null,
    invoice.servicePeriod ? `服务期间：${invoice.servicePeriod}` : null,
    foreignAmount ? `外币金额：${foreignAmount}` : null,
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, REIMBURSEMENT_MAX_DETAIL_LENGTH);
  return {
    id: input.id,
    amount: yuan ?? "",
    amountSource: yuan ? "invoice" : null,
    category,
    categoryByEmployee: false,
    detail,
    fileId: input.file.id,
    groupFileIds: [],
    foreignAmount,
    invoiceNumber: invoice.invoiceNumber,
  };
}

/** Invoice numbers that have a row already: ordinary rows' and merged rows' invoices. */
function takenInvoiceNumbers(
  rows: ReadonlyArray<ReimbursementClaimRow>,
  files: ReadonlyArray<ReimbursementClaimFile>,
): Set<string> {
  const byId = new Map(files.map((file) => [file.id, file]));
  const taken = new Set<string>();
  for (const row of rows) {
    if (row.invoiceNumber) taken.add(row.invoiceNumber);
    for (const fileId of row.groupFileIds) {
      const number = byId.get(fileId)?.invoice?.invoiceNumber;
      if (number) taken.add(number);
    }
  }
  return taken;
}

/** The invoice's amount in 分 when FD read it in 元, else null. */
function invoiceCents(file: ReimbursementClaimFile | undefined): number | null {
  const invoice = file?.invoice;
  if (!invoice?.amount || invoice.amount.currency !== "CNY" || !invoice.amountVerified) {
    return null;
  }
  const yuan = normalizeAmountInput(invoice.amount.value);
  return yuan ? Math.round(Number(yuan) * 100) : null;
}

function groupedInvoice(file: ReimbursementClaimFile, cents: number): GroupedInvoice {
  const invoice = file.invoice;
  return {
    payee: invoice?.seller ?? invoice?.title ?? file.name.replace(/\.[^.]+$/, ""),
    cents,
    issueDate: invoice?.issueDate ?? null,
  };
}

const sameIds = (left: ReadonlyArray<string>, right: ReadonlyArray<string>) =>
  left.length === right.length && left.every((id, index) => id === right[index]);

/**
 * Keeps 业务招待费, 办公用品 and 采购用品 in one row per category. Their invoices (read in
 * 元, amount untouched) merge into the category's first row: its amount is their total
 * and its 费用明细 the company's format, written again whenever its invoices or category
 * change and otherwise left as the employee edited it. A merged row moved to another
 * category splits back into one row per invoice. Rows without such an invoice stay as
 * they are.
 */
export function regroupRows(
  before: ReadonlyArray<ReimbursementClaimRow>,
  rows: ReadonlyArray<ReimbursementClaimRow>,
  files: ReadonlyArray<ReimbursementClaimFile>,
  categoryOptions: ReadonlyArray<string>,
): ReimbursementClaimRow[] {
  const byId = new Map(files.map((file) => [file.id, file]));
  const mergeable = (fileId: string) => invoiceCents(byId.get(fileId)) !== null;

  const expanded: ReimbursementClaimRow[] = [];
  for (const row of rows) {
    if (row.groupFileIds.length === 0) {
      expanded.push(row);
      continue;
    }
    const present = row.groupFileIds.filter((fileId) => byId.has(fileId));
    // A merged row whose invoices were all removed goes with them.
    if (present.length === 0) continue;
    if (isGroupedCategory(row.category)) {
      expanded.push({ ...row, groupFileIds: present });
      continue;
    }
    for (const [index, fileId] of present.entries()) {
      const split = rowFromInvoice({
        id: index === 0 ? row.id : `${row.id}-${fileId}`,
        file: byId.get(fileId)!,
        taken: new Set(),
        categoryOptions,
      });
      if (split) {
        expanded.push({
          ...split,
          category: row.category,
          categoryByEmployee: row.categoryByEmployee,
        });
      }
    }
  }

  const merged: ReimbursementClaimRow[] = [];
  const headOf = new Map<string, number>();
  for (const row of expanded) {
    const members = !isGroupedCategory(row.category)
      ? null
      : row.groupFileIds.length > 0
        ? row.groupFileIds.filter(mergeable)
        : row.fileId && row.amountSource === "invoice" && mergeable(row.fileId)
          ? [row.fileId]
          : null;
    if (members === null) {
      merged.push(row);
      continue;
    }
    // A merged row whose invoices were all removed goes with them.
    if (members.length === 0) continue;
    const at = headOf.get(row.category);
    if (at === undefined) {
      headOf.set(row.category, merged.length);
      merged.push({ ...row, groupFileIds: members });
      continue;
    }
    const head = merged[at]!;
    merged[at] = {
      ...head,
      groupFileIds: [
        ...head.groupFileIds,
        ...members.filter((fileId) => !head.groupFileIds.includes(fileId)),
      ],
      categoryByEmployee: head.categoryByEmployee || row.categoryByEmployee,
    };
  }

  const previous = new Map(before.map((row) => [row.id, row]));
  return merged.map((row) => {
    if (row.groupFileIds.length === 0) return row;
    const invoices = row.groupFileIds.map((fileId) => {
      const file = byId.get(fileId)!;
      return groupedInvoice(file, invoiceCents(file)!);
    });
    const cents = invoices.reduce((sum, invoice) => sum + invoice.cents, 0);
    const prior = previous.get(row.id);
    const unchanged =
      prior !== undefined &&
      prior.category === row.category &&
      sameIds(prior.groupFileIds, row.groupFileIds);
    return {
      ...row,
      amount: normalizeAmountInput((cents / 100).toFixed(2)) ?? "",
      amountSource: "invoice" as const,
      fileId: row.groupFileIds[0]!,
      foreignAmount: null,
      invoiceNumber: null,
      detail: unchanged
        ? row.detail
        : (groupedDetail(row.category, invoices) ?? row.detail).slice(
            0,
            REIMBURSEMENT_MAX_DETAIL_LENGTH,
          ),
    };
  });
}

/** Adds files (in the order given) and the rows their invoices suggest. */
export function addFiles(
  claim: ReimbursementClaim,
  files: ReadonlyArray<ReimbursementClaimFile>,
  context: { readonly now: number; readonly newId: () => string },
): ClaimChangeResult {
  const blocked = changeBlocked(claim);
  if (blocked) return blocked;
  if (claim.files.length + files.length > REIMBURSEMENT_MAX_FILES) {
    return {
      ok: false,
      problems: [`一张报销单最多 ${String(REIMBURSEMENT_MAX_FILES)} 个附件，请分成两张提交。`],
    };
  }
  const rows = [...claim.rows];
  const taken = takenInvoiceNumbers(claim.rows, claim.files);
  const added: string[] = [];
  for (const file of files) {
    if (rows.length >= REIMBURSEMENT_MAX_ROWS) break;
    const row = rowFromInvoice({
      id: context.newId(),
      file,
      taken,
      categoryOptions: claim.form.table.categoryOptions,
    });
    if (row) {
      rows.push(row);
      added.push(row.id);
      if (row.invoiceNumber) taken.add(row.invoiceNumber);
    }
  }
  return {
    ok: true,
    claim: changed(claim, { files: [...claim.files, ...files], rows }, context.now, {
      by: "employee",
      rowIds: added,
      labels: [],
    }),
  };
}

function changeBlocked(claim: ReimbursementClaim): ClaimRefusal | null {
  if (claim.submission && !claim.submission.dryRun) {
    return {
      ok: false,
      problems: ["这张报销单已经提交到钉钉了，不能再改。要再报一笔请新建任务。"],
    };
  }
  if (claim.submitting) {
    return { ok: false, problems: ["这张报销单正在提交，请稍等。"] };
  }
  return null;
}

function changed(
  claim: ReimbursementClaim,
  patch: Partial<ReimbursementClaim>,
  now: number,
  change: {
    readonly by: "employee" | "assistant";
    readonly rowIds: ReadonlyArray<string>;
    readonly labels: ReadonlyArray<string>;
  },
): ReimbursementClaim {
  const files = patch.files ?? claim.files;
  return withProblems({
    ...claim,
    ...patch,
    rows: regroupRows(
      claim.rows,
      patch.rows ?? claim.rows,
      files,
      claim.form.table.categoryOptions,
    ),
    version: claim.version + 1,
    updatedAt: now,
    lastChange: { ...change, at: now },
    // A check is only good for the exact claim it looked at.
    review: null,
    submission: claim.submission?.dryRun ? null : claim.submission,
  });
}

/**
 * Applies the employee's edits from the 报销单, all or nothing. A new bank account
 * is returned on its own: the claim keeps only its masked form.
 */
export function applyEmployeeEdits(
  claim: ReimbursementClaim,
  edits: ReadonlyArray<ReimbursementClaimEdit>,
  context: {
    readonly now: number;
    readonly newId: () => string;
    readonly maskAccount: (account: string) => string;
  },
):
  | { readonly ok: true; readonly claim: ReimbursementClaim; readonly bankAccount: string | null }
  | ClaimRefusal {
  const blocked = changeBlocked(claim);
  if (blocked) return blocked;
  const { form } = claim;
  let next: ReimbursementClaim = claim;
  let bankAccount: string | null = null;
  const rowIds = new Set<string>();
  const labels = new Set<string>();
  for (const edit of edits) {
    switch (edit.type) {
      case "set_department": {
        if (!form.departments.some((department) => department.id === edit.deptId)) {
          return { ok: false, problems: ["这个部门不在你的钉钉部门里。"] };
        }
        next = { ...next, deptId: edit.deptId };
        break;
      }
      case "set_value": {
        const field = form.fields.find((entry) => entry.label === edit.label);
        if (!field || field.role === "bank_account") {
          return { ok: false, problems: [`报销单里没有「${edit.label}」。`] };
        }
        if (field.kind === "select" && edit.value && !field.options.includes(edit.value)) {
          return { ok: false, problems: [`「${field.label}」没有「${edit.value}」这个选项。`] };
        }
        next = { ...next, values: setValue(next.values, field.label, edit.value) };
        labels.add(field.label);
        break;
      }
      case "set_bank_account": {
        const field = form.fields.find((entry) => entry.role === "bank_account");
        const digits = edit.account.replace(/[\s-]+/g, "");
        if (!field) return { ok: false, problems: ["这个报销模板没有银行账号。"] };
        if (!/^\d{8,30}$/.test(digits)) {
          return { ok: false, problems: ["银行账号应该是 8 到 30 位数字。"] };
        }
        bankAccount = digits;
        next = { ...next, bankAccount: { masked: context.maskAccount(digits), source: "entered" } };
        labels.add(field.label);
        break;
      }
      case "add_row": {
        if (next.rows.length >= REIMBURSEMENT_MAX_ROWS) {
          return {
            ok: false,
            problems: [`一张报销单最多 ${String(REIMBURSEMENT_MAX_ROWS)} 行，请分成两张提交。`],
          };
        }
        const id = context.newId();
        next = {
          ...next,
          rows: [
            ...next.rows,
            {
              id,
              amount: "",
              amountSource: null,
              category: "",
              categoryByEmployee: false,
              detail: "",
              fileId: null,
              groupFileIds: [],
              foreignAmount: null,
              invoiceNumber: null,
            },
          ],
        };
        rowIds.add(id);
        break;
      }
      case "update_row": {
        const row = next.rows.find((entry) => entry.id === edit.rowId);
        if (!row) return { ok: false, problems: ["这一行已经不在了，请刷新后再改。"] };
        let amount = row.amount;
        let amountSource = row.amountSource;
        if (
          row.groupFileIds.length > 0 &&
          edit.amount !== undefined &&
          normalizeAmountInput(edit.amount) !== row.amount
        ) {
          return {
            ok: false,
            problems: [
              `这一行是 ${String(row.groupFileIds.length)} 张发票的合计，金额按发票自动算。要改请增减发票。`,
            ],
          };
        }
        if (edit.amount !== undefined && edit.amount.trim() !== row.amount) {
          if (edit.amount.trim() === "") {
            amount = "";
            amountSource = null;
          } else {
            const normalized = normalizeAmountInput(edit.amount);
            if (!normalized)
              return { ok: false, problems: ["金额请填大于 0 的数字，最多两位小数。"] };
            amount = normalized;
            amountSource = "employee";
          }
        }
        if (
          edit.category !== undefined &&
          edit.category !== "" &&
          !form.table.categoryOptions.includes(edit.category)
        ) {
          return { ok: false, problems: [`没有「${edit.category}」这个报销类别。`] };
        }
        next = {
          ...next,
          rows: next.rows.map((entry) =>
            entry.id === row.id
              ? {
                  ...entry,
                  amount,
                  amountSource,
                  category: edit.category ?? entry.category,
                  categoryByEmployee:
                    edit.category !== undefined && edit.category !== entry.category
                      ? edit.category !== ""
                      : entry.categoryByEmployee,
                  detail: (edit.detail ?? entry.detail).slice(0, REIMBURSEMENT_MAX_DETAIL_LENGTH),
                }
              : entry,
          ),
        };
        rowIds.add(row.id);
        break;
      }
      case "remove_row": {
        next = { ...next, rows: next.rows.filter((entry) => entry.id !== edit.rowId) };
        rowIds.delete(edit.rowId);
        break;
      }
      case "remove_file": {
        next = {
          ...next,
          files: next.files.filter((entry) => entry.id !== edit.fileId),
          // A merged row loses just this invoice: regrouping recounts it.
          rows: next.rows.filter(
            (entry) => entry.fileId !== edit.fileId || entry.groupFileIds.length > 0,
          ),
        };
        break;
      }
    }
  }
  if (bankAccount === null && sameContent(claim, next)) return { ok: true, claim, bankAccount };
  const { version: _version, ...patch } = next;
  return {
    ok: true,
    bankAccount,
    claim: changed(claim, patch, context.now, {
      by: "employee",
      rowIds: [...rowIds],
      labels: [...labels],
    }),
  };
}

/** True when an edit left everything DingTalk would receive as it was. */
function sameContent(left: ReimbursementClaim, right: ReimbursementClaim): boolean {
  const content = (claim: ReimbursementClaim) =>
    JSON.stringify([claim.deptId, claim.values, claim.bankAccount, claim.files, claim.rows]);
  return content(left) === content(right);
}

/** What the AI asks to change, as the `reimbursement_update` tool receives it. */
export interface AssistantUpdate {
  readonly rows?: ReadonlyArray<{
    readonly row: number;
    readonly category?: string;
    readonly detail?: string;
    readonly amount?: string;
  }>;
  readonly newRows?: ReadonlyArray<{
    readonly category?: string;
    readonly detail?: string;
    readonly amount?: string;
  }>;
  readonly fields?: ReadonlyArray<{ readonly label: string; readonly value: string }>;
  readonly department?: string;
}

/**
 * Applies the AI's update, all or nothing. It can fill in categories, details,
 * header fields and the department, and amounts only from what the employee said;
 * never the bank details, the applicant or an amount FD read from an invoice.
 */
export function applyAssistantUpdate(
  stored: StoredClaim,
  update: AssistantUpdate,
  context: { readonly now: number; readonly newId: () => string },
): ClaimChangeResult {
  const { claim } = stored;
  const blocked = changeBlocked(claim);
  if (blocked) return blocked;
  const { form } = claim;
  const problems: string[] = [];
  const rowIds = new Set<string>();
  const labels = new Set<string>();
  const said = new Set(stored.employeeAmounts);

  const checkAmount = (
    amount: string | undefined,
    where: string,
  ): { amount: string; source: "chat" } | null | undefined => {
    if (amount === undefined) return undefined;
    const normalized = normalizeAmountInput(String(amount));
    if (!normalized) {
      problems.push(`${where}的金额「${String(amount)}」不是有效的金额。`);
      return null;
    }
    if (!said.has(normalized)) {
      problems.push(
        `${where}的金额 ${normalized} 不是员工在对话里写过的数字。金额不能由你计算或换算：请员工直接告诉你实际金额，或请员工在报销单里自己填写。`,
      );
      return null;
    }
    return { amount: normalized, source: "chat" };
  };
  const checkCategory = (category: string | undefined, where: string) => {
    if (category === undefined || category === "") return;
    if (!form.table.categoryOptions.includes(category)) {
      problems.push(
        `${where}的类别「${category}」不在选项里，可选：${form.table.categoryOptions.join("、")}。`,
      );
    }
  };
  const checkDetail = (detail: string | undefined, where: string) => {
    if (detail !== undefined && detail.length > REIMBURSEMENT_MAX_DETAIL_LENGTH) {
      problems.push(
        `${where}的费用明细超过 ${String(REIMBURSEMENT_MAX_DETAIL_LENGTH)} 字，请精简。`,
      );
    }
  };

  let rows = [...claim.rows];
  for (const change of update.rows ?? []) {
    const index = Number(change.row) - 1;
    const row = Number.isInteger(index) ? rows[index] : undefined;
    const where = `第 ${String(change.row)} 行`;
    if (!row) {
      problems.push(`${where}不存在，报销单现在有 ${String(rows.length)} 行。`);
      continue;
    }
    checkCategory(change.category, where);
    checkDetail(change.detail, where);
    if (
      row.categoryByEmployee &&
      change.category !== undefined &&
      change.category !== row.category
    ) {
      problems.push(
        `${where}的类别「${row.category}」是员工自己选的，你不能改。员工想换的话，请他在报销单里自己选。`,
      );
      continue;
    }
    if (
      row.groupFileIds.length > 0 &&
      change.detail !== undefined &&
      change.detail.trim() !== row.detail
    ) {
      problems.push(
        `${where}是 ${String(row.groupFileIds.length)} 张「${row.category}」发票合成的一行，费用明细按公司固定格式自动生成，你不能改。`,
      );
      continue;
    }
    let amount: { amount: string; source: "chat" } | null | undefined;
    if (change.amount !== undefined) {
      const normalized = normalizeAmountInput(String(change.amount));
      if (row.amountSource === "invoice" && normalized !== row.amount) {
        problems.push(
          `${where}的金额是 FD 从发票上读出来的，你不能改。如果员工说发票读错了，请员工在报销单里自己改。`,
        );
        continue;
      }
      if (
        row.amountSource !== "invoice" &&
        !(row.amountSource === "employee" && normalized === row.amount)
      ) {
        amount = checkAmount(change.amount, where);
      }
    }
    if (amount === null) continue;
    rows[index] = {
      ...row,
      ...(change.category !== undefined ? { category: change.category } : {}),
      ...(change.detail !== undefined ? { detail: change.detail.trim() } : {}),
      ...(amount ? { amount: amount.amount, amountSource: amount.source } : {}),
    };
    rowIds.add(row.id);
  }
  for (const [offset, entry] of (update.newRows ?? []).entries()) {
    const where = `新加的第 ${String(offset + 1)} 行`;
    checkCategory(entry.category, where);
    checkDetail(entry.detail, where);
    const amount = checkAmount(entry.amount, where);
    if (amount === null) continue;
    if (rows.length >= REIMBURSEMENT_MAX_ROWS) {
      problems.push(`一张报销单最多 ${String(REIMBURSEMENT_MAX_ROWS)} 行。`);
      break;
    }
    const id = context.newId();
    rows = [
      ...rows,
      {
        id,
        amount: amount?.amount ?? "",
        amountSource: amount?.source ?? null,
        category: entry.category ?? "",
        categoryByEmployee: false,
        detail: (entry.detail ?? "").trim(),
        fileId: null,
        groupFileIds: [],
        foreignAmount: null,
        invoiceNumber: null,
      },
    ];
    rowIds.add(id);
  }

  let values = claim.values;
  for (const entry of update.fields ?? []) {
    const field = form.fields.find((candidate) => candidate.label === entry.label);
    if (!field) {
      problems.push(
        `报销单里没有「${entry.label}」，可填：${assistantFieldLabels(form).join("、")}。`,
      );
      continue;
    }
    if (field.role !== "other" || field.kind === "relate") {
      problems.push(`「${field.label}」只能由员工自己在报销单里填写。`);
      continue;
    }
    const value = String(entry.value ?? "").trim();
    if (field.kind === "select" && value && !field.options.includes(value)) {
      problems.push(
        `「${field.label}」没有「${value}」这个选项，可选：${field.options.join("、")}。`,
      );
      continue;
    }
    if (value.length > MAX_VALUE_LENGTH) {
      problems.push(`「${field.label}」最多 ${String(MAX_VALUE_LENGTH)} 字。`);
      continue;
    }
    values = setValue(values, field.label, value);
    labels.add(field.label);
  }

  let deptId = claim.deptId;
  if (update.department !== undefined) {
    const department = form.departments.find((entry) => entry.name === update.department);
    if (!department) {
      problems.push(
        `员工的部门里没有「${update.department}」，可选：${form.departments.map((entry) => entry.name).join("、")}。`,
      );
    } else {
      deptId = department.id;
      labels.add("提交部门");
    }
  }

  if (problems.length > 0) return { ok: false, problems };
  if (rowIds.size === 0 && labels.size === 0) {
    return { ok: false, problems: ["没有要改的内容。"] };
  }
  return {
    ok: true,
    claim: changed(claim, { rows, values, deptId }, context.now, {
      by: "assistant",
      rowIds: [...rowIds],
      labels: [...labels].filter((label) => label !== "提交部门"),
    }),
  };
}

/** Header fields the AI may fill in. */
export function assistantFieldLabels(form: ReimbursementForm): ReadonlyArray<string> {
  return form.fields
    .filter((field) => field.role === "other" && field.kind !== "relate")
    .map((field) => field.label);
}

/** The draft DingTalk checks and receives; call only when the claim has no problems. */
export function draftOf(claim: ReimbursementClaim): ReimbursementDraft {
  return {
    processCode: claim.form.processCode,
    deptId: claim.deptId,
    values: claim.values.map((entry) => ({ label: entry.label, value: entry.value })),
    rows: claim.rows.map((row) => ({
      amount: row.amount,
      category: row.category,
      detail: row.detail.trim(),
    })),
    files: claim.files.map((file) => ({ attachmentId: file.id, name: file.name })),
  };
}

/**
 * The claim as the AI sees it: everything it needs to fill in details, with the
 * bank account masked and file contents reduced to what FD read from them.
 */
export function claimForAssistant(claim: ReimbursementClaim): unknown {
  const { form } = claim;
  const files = new Map(claim.files.map((file) => [file.id, file]));
  return {
    状态: claim.submission
      ? claim.submission.dryRun
        ? "预演过（没有真的提交）"
        : "已提交到钉钉，不能再改"
      : claim.submitting
        ? "正在提交"
        : claim.review
          ? "已检查，等员工点「确认提交」"
          : claim.submitFailure
            ? `填写中（上次提交没成功：${claim.submitFailure.message}）`
            : "填写中",
    模板: form.processName,
    报销人: form.applicantName,
    提交部门: form.departments.find((entry) => entry.id === claim.deptId)?.name ?? "未选",
    可选部门: form.departments.map((entry) => entry.name),
    表头: form.fields.map((field) => ({
      名称: field.label,
      必填: field.required,
      ...(field.kind === "select" ? { 选项: field.options } : {}),
      值:
        field.role === "bank_account"
          ? (claim.bankAccount?.masked ?? "")
          : field.kind === "relate"
            ? valueOf(claim, field.label)
              ? "已关联"
              : "未关联"
            : valueOf(claim, field.label),
      你能否填写: field.role === "other" && field.kind !== "relate",
    })),
    明细表: {
      名称: form.table.label,
      类别选项: form.table.categoryOptions,
      模板提示: form.table.note,
    },
    明细: claim.rows.map((row, index) => {
      const file = row.fileId ? files.get(row.fileId) : undefined;
      return {
        行: index + 1,
        金额元: row.amount || "待填",
        金额来源:
          row.amountSource === "invoice"
            ? "发票（不能改）"
            : row.amountSource === "employee"
              ? "员工在报销单里填写"
              : row.amountSource === "chat"
                ? "员工在对话里提供"
                : "还没有",
        类别: row.category
          ? row.categoryByEmployee
            ? `${row.category}（员工自己选的，不能改）`
            : row.category
          : "未选",
        费用明细:
          row.groupFileIds.length > 0
            ? `${row.detail}\n（按公司固定格式自动生成，不能改）`
            : row.detail,
        ...(row.foreignAmount ? { 发票原币金额: row.foreignAmount } : {}),
        ...(row.groupFileIds.length > 0
          ? {
              合并的发票: row.groupFileIds.map((fileId) => files.get(fileId)?.name ?? fileId),
              说明: "同类发票合成的一行，金额是这些发票的合计（不能改）",
            }
          : file
            ? { 附件: file.name }
            : {}),
      };
    }),
    附件: claim.files.map((file) => ({
      文件名: file.name,
      ...(file.invoice
        ? {
            发票: {
              类型:
                file.invoice.kind === "cn_invoice"
                  ? "国内发票"
                  : file.invoice.kind === "foreign_invoice"
                    ? "境外发票"
                    : "付款收据",
              开票日期: file.invoice.issueDate,
              销售方: file.invoice.seller,
              购买方: file.invoice.buyer,
              项目: file.invoice.items,
              服务期间: file.invoice.servicePeriod,
              金额: describeInvoiceAmount(file.invoice),
            },
          }
        : { 说明: file.note ?? "图片，FD 不读内容" }),
    })),
    还缺: claim.problems,
  };
}
