/**
 * Reads the fields an expense claim needs from the text layer of an invoice PDF:
 * Chinese 电子发票 (全电/数电 and older 增值税电子发票) and overseas invoices or receipts
 * such as SaaS billing. Pure functions over extracted text; nothing here touches a file.
 */

export type InvoiceKind = "cn_invoice" | "foreign_invoice" | "foreign_receipt";

export interface InvoiceAmount {
  /** ISO 4217 code when the symbol is unambiguous, otherwise the symbol as printed. */
  readonly currency: string;
  /** Two decimals, no thousands separators, e.g. "4736.84". */
  readonly value: string;
}

export interface InvoiceDocument {
  readonly kind: InvoiceKind;
  readonly title: string | null;
  readonly invoiceNumber: string | null;
  /** YYYY-MM-DD. */
  readonly issueDate: string | null;
  readonly seller: string | null;
  readonly buyer: string | null;
  /** Goods or service names, e.g. 信息技术服务费. */
  readonly items: ReadonlyArray<string>;
  /** The tax classification between the asterisks, e.g. 运输服务. */
  readonly taxCategories: ReadonlyArray<string>;
  /** Subscription period as printed, e.g. "Nov 9-Dec 9, 2026". */
  readonly servicePeriod: string | null;
  readonly amount: InvoiceAmount | null;
  /** True when the uppercase Chinese total and the numeric total agree. */
  readonly amountVerified: boolean;
}

const UPPERCASE_DIGITS: Readonly<Record<string, number>> = {
  零: 0,
  〇: 0,
  壹: 1,
  贰: 2,
  叁: 3,
  肆: 4,
  伍: 5,
  陆: 6,
  柒: 7,
  捌: 8,
  玖: 9,
};
const UPPERCASE_UNITS: Readonly<Record<string, number>> = { 拾: 10, 佰: 100, 仟: 1000 };

/** Converts 伍佰圆整 or 壹万贰仟零伍拾圆叁角肆分 to a number; null when it is not an amount. */
export function chineseUppercaseAmount(text: string): number | null {
  const trimmed = text.replace(/\s+/g, "");
  const match =
    /^([零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿]*)[圆元]?(?:([零壹贰叁肆伍陆柒捌玖])角)?(?:([零壹贰叁肆伍陆柒捌玖])分)?[整正]?$/.exec(
      trimmed,
    );
  if (!match || trimmed.length === 0 || !/[圆元角分]/.test(trimmed)) return null;
  const integerText = match[1] ?? "";
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const character of integerText) {
    if (character in UPPERCASE_DIGITS) {
      digit = UPPERCASE_DIGITS[character]!;
    } else if (character in UPPERCASE_UNITS) {
      section += (digit === 0 && character === "拾" ? 1 : digit) * UPPERCASE_UNITS[character]!;
      digit = 0;
    } else if (character === "万") {
      total += (section + digit) * 10_000;
      section = 0;
      digit = 0;
    } else if (character === "亿") {
      total = (total + section + digit) * 100_000_000;
      section = 0;
      digit = 0;
    }
  }
  total += section + digit;
  const jiao = match[2] ? UPPERCASE_DIGITS[match[2]]! : 0;
  const fen = match[3] ? UPPERCASE_DIGITS[match[3]]! : 0;
  return Math.round((total + jiao / 10 + fen / 100) * 100) / 100;
}

/** 500 → 伍佰元整, 4175.5 → 肆仟壹佰柒拾伍元伍角, as DingTalk prints totals. */
export function amountInChineseWords(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "";
  const fenTotal = Math.round(value * 100);
  const integer = Math.floor(fenTotal / 100);
  const jiao = Math.floor(fenTotal / 10) % 10;
  const fen = fenTotal % 10;
  const digits = "零壹贰叁肆伍陆柒捌玖";
  const units = ["", "拾", "佰", "仟"];
  const groupUnits = ["", "万", "亿", "万"];
  let words = "";
  if (integer > 0) {
    const text = String(integer);
    let zeroPending = false;
    for (let index = 0; index < text.length; index += 1) {
      const position = text.length - 1 - index;
      const digit = Number(text[index]);
      if (digit === 0) {
        zeroPending = true;
      } else {
        if (zeroPending) words += "零";
        zeroPending = false;
        words += digits[digit]! + units[position % 4]!;
      }
      // Close a 4-digit group with 万/亿 when it holds any non-zero digit.
      if (position % 4 === 0 && position > 0) {
        if (/[1-9]/.test(text.slice(Math.max(0, index - 3), index + 1))) {
          words += groupUnits[position / 4]!;
        }
      }
    }
    words += "元";
  } else if (jiao === 0 && fen === 0) {
    words = "零元";
  }
  if (jiao === 0 && fen === 0) return `${words}整`;
  if (jiao > 0) words += `${digits[jiao]!}角`;
  else if (integer > 0) words += "零";
  if (fen > 0) words += `${digits[fen]!}分`;
  return words;
}

const FOREIGN_CURRENCIES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^US\$/i, "USD"],
  [/^HK\$/i, "HKD"],
  [/^S\$/i, "SGD"],
  [/^A\$/i, "AUD"],
  [/^C\$/i, "CAD"],
  [/^E£/, "EGP"],
  [/^£/, "GBP"],
  [/^€/, "EUR"],
  [/^\$/, "USD"],
  [/^[¥￥]/, "¥"],
];

const AMOUNT_TOKEN =
  /(US\$|HK\$|S\$|A\$|C\$|E£|£|€|\$|[¥￥]|USD|EUR|GBP|JPY|HKD|SGD|AUD|CAD|EGP|CNY|RMB)\s?(-?[\d,]+(?:\.\d{1,2})?)/;

function normalizeAmount(raw: string): string | null {
  const value = Number(raw.replaceAll(",", ""));
  return Number.isFinite(value) ? value.toFixed(2) : null;
}

function currencyOf(token: string): string {
  if (/^[A-Z]{3}$/.test(token)) return token === "RMB" ? "CNY" : token;
  for (const [pattern, code] of FOREIGN_CURRENCIES) {
    if (pattern.test(token)) return code;
  }
  return token;
}

const MONTHS: ReadonlyArray<string> = [
  "jan",
  "feb",
  "mar",
  "apr",
  "may",
  "jun",
  "jul",
  "aug",
  "sep",
  "oct",
  "nov",
  "dec",
];

function isoDate(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31 || year < 1990 || year > 2100) return null;
  return `${String(year)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function chineseDate(text: string): string | null {
  const match = /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日/.exec(text);
  return match ? isoDate(Number(match[1]), Number(match[2]), Number(match[3])) : null;
}

function englishDate(text: string): string | null {
  const named = /\b([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/.exec(text);
  if (named) {
    const month = MONTHS.indexOf(named[1]!.slice(0, 3).toLowerCase()) + 1;
    if (month > 0) return isoDate(Number(named[3]), month, Number(named[2]));
  }
  const numeric = /\b(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\b/.exec(text);
  return numeric ? isoDate(Number(numeric[1]), Number(numeric[2]), Number(numeric[3])) : null;
}

/**
 * Text as `layoutPageText` lays it out: one visual row per line, cells joined by " | ".
 * pdf.js maps some dashes to U+0000, and CJK words can come apart into spaced pieces.
 */
function normalize(text: string): string {
  return (
    text
      // oxlint-disable-next-line no-control-regex -- pdf.js emits U+0000 for some dashes.
      .replace(/\u0000/g, "-")
      // oxlint-disable-next-line no-control-regex -- other control characters carry nothing.
      .replace(/[\u0001-\u0008\u000b\u000c\u000e-\u001f]/g, "")
      .replace(/([\u4e00-\u9fa5（）])[ \t]+(?=[\u4e00-\u9fa5（）])/g, "$1")
  );
}

function rows(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) =>
      line
        .split(" | ")
        .map((cell) => cell.replace(/\s+/g, " ").trim())
        .filter(Boolean),
    )
    .filter((cells) => cells.length > 0);
}

function chineseTotal(text: string): {
  readonly amount: InvoiceAmount | null;
  readonly verified: boolean;
} {
  const pair =
    /([零〇壹贰叁肆伍陆柒捌玖拾佰仟万亿圆元角分整正]{2,})[\s|]*[（(]小写[)）]\s*[¥￥]?\s*([\d,]+\.\d{1,2})/.exec(
      text,
    );
  if (pair) {
    const value = normalizeAmount(pair[2]!);
    const words = chineseUppercaseAmount(pair[1]!);
    if (value) {
      return {
        amount: { currency: "CNY", value },
        verified: words !== null && Math.abs(words - Number(value)) < 0.005,
      };
    }
  }
  const labelled =
    /[（(]小写[)）]\s*[¥￥]?\s*([\d,]+\.\d{1,2})/.exec(text) ??
    /价税合计[^\n¥￥\d]{0,40}[¥￥]\s*([\d,]+\.\d{1,2})/.exec(text);
  const value = labelled ? normalizeAmount(labelled[1]!) : null;
  return { amount: value ? { currency: "CNY", value } : null, verified: false };
}

function parseChineseInvoice(text: string, fileName: string): InvoiceDocument | null {
  if (!/发票/.test(text) || !/(价税合计|[（(]小写[)）])/.test(text)) return null;
  const table = rows(text);
  const title =
    /电子发票[（(][^）)]{2,12}[)）]/.exec(text)?.[0] ??
    /(增值税)?(电子)?(普通|专用)发票/.exec(text)?.[0] ??
    "发票";
  const fileNumber = /(?:^|[_-])(\d{20})(?:[_.-]|$)/.exec(fileName)?.[1];
  // Buyer first, seller second, as both layouts print them.
  const names = [...text.matchAll(/名称[:：]\s*([^|\n]+)/g)]
    .map((match) => match[1]!.trim())
    .filter(Boolean);
  const items: string[] = [];
  const taxCategories: string[] = [];
  table.forEach((cells, index) => {
    const match = /^\*([^*]{1,30})\*(.*)$/.exec(cells[0]!);
    if (!match) return;
    let name = match[2]!.trim();
    const next = table[index + 1];
    // A long item name wraps onto the next row of its table cell.
    if (next?.length === 1 && /^[\u4e00-\u9fa5（）()·]{1,12}$/.test(next[0]!)) name += next[0];
    if (!taxCategories.includes(match[1]!)) taxCategories.push(match[1]!);
    if (name && !items.includes(name)) items.push(name);
  });
  const total = chineseTotal(text);
  return {
    kind: "cn_invoice",
    title,
    invoiceNumber: /发票号码[:：]?\s*(\d{8,20})/.exec(text)?.[1] ?? fileNumber ?? null,
    issueDate: chineseDate(/开票日期[:：]?[^\n]*/.exec(text)?.[0] ?? text),
    seller: names[1] ?? null,
    buyer: names[0] ?? null,
    items,
    taxCategories,
    servicePeriod: null,
    amount: total.amount,
    amountVerified: total.verified,
  };
}

function cellAfter(table: ReadonlyArray<ReadonlyArray<string>>, label: RegExp): string | null {
  for (const cells of table) {
    if (label.test(cells[0]!) && cells[1]) return cells[1];
  }
  return null;
}

function foreignTotal(table: ReadonlyArray<ReadonlyArray<string>>): InvoiceAmount | null {
  for (const label of [/^amount due$/i, /^total$/i, /^amount paid$/i, /^total\b/i]) {
    for (const cells of table) {
      if (!label.test(cells[0]!)) continue;
      const match = AMOUNT_TOKEN.exec(cells.slice(1).join(" "));
      const value = match ? normalizeAmount(match[2]!) : null;
      if (match && value) return { currency: currencyOf(match[1]!), value };
    }
  }
  return null;
}

function parseForeignInvoice(text: string): InvoiceDocument | null {
  const table = rows(text);
  const heads = table.map((cells) => cells[0]!);
  const isReceipt = heads.some((head) => /^(receipt|receipt number)$/i.test(head));
  const isInvoice = heads.some((head) => /^((tax )?invoice|invoice number)$/i.test(head));
  if (!isReceipt && !isInvoice) return null;
  const amount = foreignTotal(table);
  if (!amount) return null;
  const seller =
    table
      .flat()
      .find((cell) =>
        /\b(LLC|L\.L\.C\.|Inc\.?|Ltd\.?|Limited|GmbH|Corp\.?|Corporation|PBC|Pte\.? Ltd\.?|S\.A\.|B\.V\.)$/i.test(
          cell,
        ),
      ) ?? null;
  const descriptionIndex = heads.findIndex((head) => /^description$/i.test(head));
  const item = descriptionIndex >= 0 ? (table[descriptionIndex + 1]?.[0] ?? null) : null;
  const periodRow = descriptionIndex >= 0 ? table[descriptionIndex + 2]?.[0] : undefined;
  const number = cellAfter(table, /^invoice number$/i);
  return {
    kind: isReceipt ? "foreign_receipt" : "foreign_invoice",
    title: isReceipt ? "Receipt" : "Invoice",
    invoiceNumber: number ? number.replace(/\s+/g, "-") : null,
    issueDate: englishDate(
      cellAfter(table, /^(date of issue|date paid|invoice date|issue date|date)$/i) ?? "",
    ),
    seller,
    buyer: null,
    items: item ? [item] : [],
    taxCategories: [],
    servicePeriod:
      periodRow &&
      /^[A-Za-z]{3,9}\.? \d{1,2}\s*-\s*[A-Za-z]{3,9}\.? \d{1,2},? \d{4}$/.test(periodRow)
        ? periodRow
        : null,
    amount,
    amountVerified: false,
  };
}

/**
 * Recognizes an invoice or receipt in the text `layoutPageText` extracted from a PDF;
 * null for any other document.
 */
export function parseInvoiceText(text: string, fileName = ""): InvoiceDocument | null {
  const normalized = normalize(text);
  return parseChineseInvoice(normalized, fileName) ?? parseForeignInvoice(normalized);
}

const CATEGORY_KEYWORDS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  [
    "交通费",
    [
      "运输服务",
      "客运",
      "旅客运输",
      "出租",
      "网约车",
      "打车",
      "滴滴",
      "高德",
      "机票",
      "航空",
      "铁路",
      "火车",
      "高铁",
      "停车",
      "通行费",
      "过路",
      "汽油",
      "加油",
    ],
  ],
  ["快递费", ["快递", "邮政", "收派", "物流", "顺丰", "中通", "圆通", "韵达", "申通"]],
  ["办公用品", ["办公用品", "文具", "纸制品", "办公设备", "计算机配套", "墨盒", "硒鼓", "打印纸"]],
  ["咨询服务费", ["咨询服务", "咨询费"]],
  ["广告费", ["广告"]],
  ["业务招待费", ["餐饮服务", "餐饮", "餐费"]],
];

/**
 * Picks the 报销类别 option that matches the invoice, using only the options the
 * form offers; null when nothing fits and the form has no catch-all option.
 */
export function suggestCategory(
  document: Pick<InvoiceDocument, "items" | "taxCategories" | "seller">,
  options: ReadonlyArray<string>,
): string | null {
  const haystack = [...document.taxCategories, ...document.items, document.seller ?? ""].join(" ");
  for (const [option, keywords] of CATEGORY_KEYWORDS) {
    if (options.includes(option) && keywords.some((keyword) => haystack.includes(keyword))) {
      return option;
    }
  }
  // No guess when nothing matches: the employee picks, or the AI asks.
  return null;
}
