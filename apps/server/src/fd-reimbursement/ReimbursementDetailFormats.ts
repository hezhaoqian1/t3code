/**
 * 费用明细 the company always writes the same way. Invoices of these 报销类别 go in one
 * row: its amount is their total and its 费用明细 follows the format below, where only
 * the dates, the invoices and the total change. The fixed wording is the company's own
 * and the same whoever submits.
 *
 * @module fd-reimbursement/ReimbursementDetailFormats
 */

/** One invoice in a merged row: whom it was paid to, how much, and when. */
export interface GroupedInvoice {
  /** The invoice's seller (餐饮公司, 商店…), else its title or file name. */
  readonly payee: string;
  /** 元 in 分, as read from the invoice. */
  readonly cents: number;
  /** YYYY-MM-DD, the invoice's 开票日期. */
  readonly issueDate: string | null;
}

const ENTERTAINMENT = "业务招待费";
const SUPPLIES: ReadonlySet<string> = new Set(["办公用品", "采购用品"]);

/** Whether invoices of this 报销类别 are merged into one row with a fixed 费用明细. */
export function isGroupedCategory(category: string): boolean {
  return category === ENTERTAINMENT || SUPPLIES.has(category);
}

/** 分 as the company writes amounts: "122.4", "708.19", "500". */
export function formatCents(cents: number): string {
  const yuan = Math.floor(cents / 100);
  const fraction = cents % 100;
  if (fraction === 0) return String(yuan);
  return fraction % 10 === 0
    ? `${String(yuan)}.${String(fraction / 10)}`
    : `${String(yuan)}.${String(fraction).padStart(2, "0")}`;
}

/** The invoices' dates as the company writes them: "2026.12.7-12.13"; "" without any. */
export function formatDateRange(dates: ReadonlyArray<string | null>): string {
  const parsed = dates
    .flatMap((date) => {
      const match = date ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(date) : null;
      return match ? [[Number(match[1]), Number(match[2]), Number(match[3])] as const] : [];
    })
    .toSorted((left, right) => left[0] - right[0] || left[1] - right[1] || left[2] - right[2]);
  const first = parsed[0];
  const last = parsed.at(-1);
  if (!first || !last) return "";
  const start = `${String(first[0])}.${String(first[1])}.${String(first[2])}`;
  if (first.join() === last.join()) return start;
  return first[0] === last[0]
    ? `${start}-${String(last[1])}.${String(last[2])}`
    : `${start}-${String(last[0])}.${String(last[1])}.${String(last[2])}`;
}

/** The 费用明细 of a merged row of this category, or null for an ordinary category. */
export function groupedDetail(
  category: string,
  invoices: ReadonlyArray<GroupedInvoice>,
): string | null {
  const total = formatCents(invoices.reduce((sum, invoice) => sum + invoice.cents, 0));
  if (category === ENTERTAINMENT) {
    const dates = formatDateRange(invoices.map((invoice) => invoice.issueDate));
    return [
      `${dates ? `${dates}，` : ""}上海业务招待客户详情如下：`,
      "",
      ...invoices.map((invoice) => `${invoice.payee}：¥${formatCents(invoice.cents)}`),
      "",
      `总计：${total}`,
      "所在部门",
      "人事行政部-人事行政岗",
    ].join("\n");
  }
  if (SUPPLIES.has(category)) return `上海职场消耗品采购报销：￥${total}`;
  return null;
}
