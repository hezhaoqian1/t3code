import { describe, expect, it } from "@effect/vitest";

import {
  amountInChineseWords,
  chineseUppercaseAmount,
  parseInvoiceText,
  suggestCategory,
} from "./InvoiceText.ts";

/** Text as `layoutPageText` lays out a 数电票: rows, cells joined by " | ". All names are made up. */
const CN_INVOICE = [
  "电子发票（普通发票） | 发票号码：26310000000000001234",
  "开票日期：2026年03月05日",
  "购 | 名称：示例科技有限公司 | 销 | 名称：上海示例 信息服务有限公司",
  "买 | 统一社会信用代码/纳税人识别号：91310000MA1EXAMPLE | 售 | 统一社会信用代码/纳税人识别号：91310000MA2EXAMPLE",
  "项目名称 | 规格型号 | 单位 | 数量 | 单价 | 金额 | 税率/征收率 | 税额",
  "*信息技术服务*软件 | 1 | 99.01 | 99.01 | 1% | 0.99",
  "订阅费",
  "合 | 计 | ¥99.01 | ¥0.99",
  "价税合计（大写） | 壹佰圆整 | （小写）¥100.00",
  "开票人：示例",
].join("\n");

const FOREIGN_INVOICE = [
  "Invoice",
  "Invoice number | ABCD1234\u00000002",
  "Date of issue | March 2, 2026",
  "Date due | March 2, 2026",
  "Example Cloud, Inc. | Bill to",
  "1 Example Street | Sample Co.",
  "Description | Qty | Unit price | Amount",
  "Team Plan (per seat) | 2 | $25.00 | $50.00",
  "Mar 2\u0000Apr 2, 2026",
  "Subtotal | $50.00",
  "Total | $50.00",
  "Amount due | $50.00 USD",
].join("\n");

describe("parseInvoiceText", () => {
  it("reads a Chinese e-invoice laid out by rows", () => {
    expect(parseInvoiceText(CN_INVOICE, "invoice.pdf")).toEqual({
      kind: "cn_invoice",
      title: "电子发票（普通发票）",
      invoiceNumber: "26310000000000001234",
      issueDate: "2026-03-05",
      buyer: "示例科技有限公司",
      // pdf.js splits CJK words into spaced pieces; they are joined back.
      seller: "上海示例信息服务有限公司",
      items: ["软件订阅费"],
      taxCategories: ["信息技术服务"],
      servicePeriod: null,
      amount: { currency: "CNY", value: "100.00" },
      amountVerified: true,
    });
  });

  it("keeps the printed total but marks it unverified when the 大写 amount disagrees", () => {
    const text = CN_INVOICE.replace("（小写）¥100.00", "（小写）¥120.00");
    const parsed = parseInvoiceText(text);
    expect(parsed?.amount).toEqual({ currency: "CNY", value: "120.00" });
    expect(parsed?.amountVerified).toBe(false);
  });

  it("takes a masked invoice number from the 数电票 file name", () => {
    const text = CN_INVOICE.replace("26310000000000001234", "****************1234");
    expect(parseInvoiceText(text, "dzfp_26310000000000005678_示例.pdf")?.invoiceNumber).toBe(
      "26310000000000005678",
    );
  });

  it("reads an overseas invoice and turns pdf.js dash placeholders back into dashes", () => {
    expect(parseInvoiceText(FOREIGN_INVOICE)).toEqual({
      kind: "foreign_invoice",
      title: "Invoice",
      invoiceNumber: "ABCD1234-0002",
      issueDate: "2026-03-02",
      seller: "Example Cloud, Inc.",
      buyer: null,
      items: ["Team Plan (per seat)"],
      taxCategories: [],
      servicePeriod: "Mar 2-Apr 2, 2026",
      amount: { currency: "USD", value: "50.00" },
      amountVerified: false,
    });
  });

  it("tells a receipt from an invoice", () => {
    const receipt = [
      "Receipt",
      "Invoice number | ABCD1234\u00000002",
      "Receipt number | 1234\u00005678",
      "Date paid | March 2, 2026",
      "Example Cloud, Inc.",
      "Description | Qty | Unit price | Amount",
      "Team Plan (per seat) | 2 | €25.00 | €50.00",
      "Total | €50.00",
      "Amount paid | €50.00",
    ].join("\n");
    const parsed = parseInvoiceText(receipt);
    expect(parsed?.kind).toBe("foreign_receipt");
    expect(parsed?.issueDate).toBe("2026-03-02");
    expect(parsed?.amount).toEqual({ currency: "EUR", value: "50.00" });
  });

  it("returns null for a document that is not an invoice", () => {
    expect(parseInvoiceText("会议纪要\n参会人 | 示例\n议题：季度计划")).toBeNull();
    expect(parseInvoiceText("")).toBeNull();
  });
});

describe("amounts in Chinese words", () => {
  it.each([
    [500, "伍佰元整"],
    [4175, "肆仟壹佰柒拾伍元整"],
    [4175.5, "肆仟壹佰柒拾伍元伍角"],
    [100001, "壹拾万零壹元整"],
    [1010, "壹仟零壹拾元整"],
    [0.01, "壹分"],
    [120000000.3, "壹亿贰仟万元叁角"],
  ])("writes %s as %s", (value, words) => {
    expect(amountInChineseWords(value)).toBe(words);
  });

  it.each([
    ["伍佰圆整", 500],
    ["壹万贰仟零伍拾圆叁角肆分", 12050.34],
    ["拾元整", 10],
  ])("reads %s as %s", (words, value) => {
    expect(chineseUppercaseAmount(words)).toBe(value);
  });
});

describe("suggestCategory", () => {
  const options = ["交通费", "快递费", "办公用品", "业务招待费", "其他"];

  it("maps the tax classification to the template's category", () => {
    expect(
      suggestCategory(
        { taxCategories: ["运输服务"], items: ["客运服务费"], seller: null },
        options,
      ),
    ).toBe("交通费");
    expect(
      suggestCategory({ taxCategories: ["餐饮服务"], items: ["餐费"], seller: null }, options),
    ).toBe("业务招待费");
  });

  it("does not guess 其他 when nothing matches: the employee picks", () => {
    const document = { taxCategories: ["信息技术服务"], items: ["软件"], seller: null };
    expect(suggestCategory(document, options)).toBeNull();
    expect(suggestCategory(document, ["交通费"])).toBeNull();
  });
});
