/**
 * How the 报销单 of a 钉钉报销 task reads on screen. Pure: the claim itself lives in
 * the local service, which checks every change.
 *
 * @module reimbursement/claimView
 */
import type {
  ReimbursementClaim,
  ReimbursementClaimFile,
  ReimbursementClaimRow,
  ReimbursementInvoice,
  ReimbursementRouteNode,
} from "@t3tools/contracts";

export const MAX_FILE_BYTES = { image: 10 * 1024 * 1024, document: 25 * 1024 * 1024 } as const;

/** What a 报销 task sends when the employee leaves the box empty. */
export const DEFAULT_REIMBURSEMENT_PROMPT = "请看看我的发票，帮我把报销单整理好。";

const AMOUNT_PATTERN = /^(?:0|[1-9]\d{0,9})(?:\.\d{1,2})?$/;
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp|bmp|heic)$/i;

/** PDFs and pictures only: the 附件 the template accepts and FD can read. */
export function fileTypeOf(file: { readonly name: string; readonly type: string }) {
  if (file.type === "application/pdf" || /\.pdf$/i.test(file.name)) return "document" as const;
  if (IMAGE_NAME.test(file.name)) return "image" as const;
  return null;
}

/** Accepts what people type ("1,234.5", "¥ 80", "80元"); null when it is not an amount. */
export function normalizeAmountInput(input: string): string | null {
  const cleaned = input.replace(/[,，\s¥￥元]/g, "");
  if (!AMOUNT_PATTERN.test(cleaned) || !(Number(cleaned) > 0)) return null;
  return String(Number(cleaned));
}

/** "4175.00": two decimals and no thousands separator, the way DingTalk keeps it. */
export function formatYuan(value: number): string {
  return value.toLocaleString("zh-CN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
    useGrouping: false,
  });
}

/** The amount column as shown: "680.00", or "" while it waits for one. */
export function shownAmount(amount: string): string {
  const value = Number(amount);
  return amount !== "" && Number.isFinite(value) ? formatYuan(value) : "";
}

/** Total of the rows that have an amount, to the fen, and how many still need one. */
export function claimTotal(rows: ReadonlyArray<Pick<ReimbursementClaimRow, "amount">>) {
  let fen = 0;
  let missing = 0;
  for (const row of rows) {
    const amount = normalizeAmountInput(row.amount);
    if (amount) fen += Math.round(Number(amount) * 100);
    else missing += 1;
  }
  return { total: fen / 100, missing };
}

const CURRENCY_SIGNS: Readonly<Record<string, string>> = {
  USD: "US$",
  EUR: "€",
  GBP: "£",
  JPY: "JP¥",
  HKD: "HK$",
  EGP: "E£",
};

export function describeInvoiceAmount(invoice: ReimbursementInvoice): string | null {
  if (!invoice.amount) return null;
  const value = Number(invoice.amount.value);
  const shown = Number.isFinite(value) ? formatYuan(value) : invoice.amount.value;
  return invoice.amount.currency === "CNY"
    ? `¥${shown}`
    : `外币 ${CURRENCY_SIGNS[invoice.amount.currency] ?? `${invoice.amount.currency} `}${shown}`;
}

/** The short line under a file: "¥680.00 · 12-09", or what to do about it. */
export function describeClaimFile(file: ReimbursementClaimFile): string {
  const invoice = file.invoice;
  const read = invoice
    ? [describeInvoiceAmount(invoice), invoice.issueDate?.slice(5) ?? null]
        .filter(Boolean)
        .join(" · ")
    : "";
  if (file.note) return read ? `${read} · ${file.note}` : file.note;
  return read || (file.kind === "image" ? "图片" : "PDF");
}

export function amountSourceLabel(row: ReimbursementClaimRow): string | null {
  switch (row.amountSource) {
    case "invoice":
      return "发票";
    case "chat":
      return "对话中提供";
    default:
      return null;
  }
}

/** "主管 · 李四", "抄送 · 王五". */
export function routeNodeLabel(node: ReimbursementRouteNode): string {
  const name =
    node.kind === "notifier" && !node.name.includes("抄送") ? `抄送 · ${node.name}` : node.name;
  return node.people.length > 0 ? `${name} · ${node.people.join("、")}` : name;
}

export type ClaimStage = "editing" | "checked" | "submitting" | "submitted" | "dry_run";

export function claimStage(claim: ReimbursementClaim): ClaimStage {
  if (claim.submitting) return "submitting";
  if (claim.submission) return claim.submission.dryRun ? "dry_run" : "submitted";
  if (claim.review && claim.review.version === claim.version) return "checked";
  return "editing";
}

/** Whether the AI's last change touched this row or field: it is shown highlighted. */
export function changedByAssistant(
  claim: ReimbursementClaim,
  target: { readonly rowId: string } | { readonly label: string },
): boolean {
  const change = claim.lastChange;
  if (change?.by !== "assistant") return false;
  return "rowId" in target
    ? change.rowIds.includes(target.rowId)
    : change.labels.includes(target.label);
}

/** "已读出 3 行，合计 ¥839.50，还有 1 行待填". */
export function claimSummary(claim: ReimbursementClaim): string {
  if (claim.rows.length === 0) {
    return claim.files.length > 0 ? "还没有报销明细" : "拖入发票后，这里会列出报销明细";
  }
  const { total, missing } = claimTotal(claim.rows);
  const filled = claim.rows.length - missing;
  const parts = [`${String(claim.rows.length)} 行明细`];
  if (filled > 0) parts.push(`合计 ¥${formatYuan(total)}`);
  if (missing > 0) parts.push(`还有 ${String(missing)} 行待填金额`);
  return parts.join("，");
}

/** The header lines of the confirm card, in the template's order, without empty ones. */
export function confirmLines(claim: ReimbursementClaim): Array<readonly [string, string]> {
  const lines: Array<readonly [string, string]> = [];
  const department = claim.form.departments.find((entry) => entry.id === claim.deptId);
  if (department) lines.push(["提交部门", department.name]);
  for (const field of claim.form.fields) {
    if (field.role === "applicant") continue;
    if (field.role === "bank_account") {
      if (claim.bankAccount) lines.push([field.label, claim.bankAccount.masked]);
      continue;
    }
    const value = claim.values.find((entry) => entry.label === field.label)?.value ?? "";
    if (!value) continue;
    lines.push([field.label, field.kind === "relate" ? "已关联" : value]);
  }
  return lines;
}
