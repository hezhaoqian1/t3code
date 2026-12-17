import { describe, expect, it } from "@effect/vitest";

import {
  formatCents,
  formatDateRange,
  groupedDetail,
  isGroupedCategory,
} from "./ReimbursementDetailFormats.ts";

describe("ReimbursementDetailFormats", () => {
  it("merges only 业务招待费, 办公用品 and 采购用品", () => {
    expect(["业务招待费", "办公用品", "采购用品"].every(isGroupedCategory)).toBe(true);
    expect(["交通费", "其他", ""].some(isGroupedCategory)).toBe(false);
  });

  it("writes amounts without trailing zeros or separators", () => {
    expect(formatCents(12240)).toBe("122.4");
    expect(formatCents(70819)).toBe("708.19");
    expect(formatCents(390)).toBe("3.9");
    expect(formatCents(5)).toBe("0.05");
    expect(formatCents(123456700)).toBe("1234567");
  });

  it("writes the invoices' dates as a range", () => {
    expect(formatDateRange(["2026-12-13", "2026-12-07", "2026-12-10"])).toBe("2026.12.7-12.13");
    expect(formatDateRange(["2026-12-07", "2026-12-07"])).toBe("2026.12.7");
    expect(formatDateRange(["2026-12-28", "2027-01-03"])).toBe("2026.12.28-2027.1.3");
    expect(formatDateRange([null, "bad"])).toBe("");
  });

  it("writes 业务招待费 in the company's format", () => {
    expect(
      groupedDetail("业务招待费", [
        { payee: "示例甲餐饮有限公司", cents: 12240, issueDate: "2026-12-07" },
        { payee: "示例乙餐饮服务有限公司", cents: 29660, issueDate: "2026-12-13" },
        { payee: "示例丙科技有限公司", cents: 390, issueDate: "2026-12-09" },
      ]),
    ).toBe(
      [
        "2026.12.7-12.13，上海业务招待客户详情如下：",
        "",
        "示例甲餐饮有限公司：¥122.4",
        "示例乙餐饮服务有限公司：¥296.6",
        "示例丙科技有限公司：¥3.9",
        "",
        "总计：422.9",
        "所在部门",
        "人事行政部-人事行政岗",
      ].join("\n"),
    );
  });

  it("writes 办公用品 and 采购用品 with only the total changing", () => {
    const invoices = [
      { payee: "示例文具店", cents: 5000, issueDate: "2026-12-01" },
      { payee: "示例超市", cents: 2680, issueDate: "2026-12-02" },
    ];
    expect(groupedDetail("办公用品", invoices)).toBe("上海职场消耗品采购报销：￥76.8");
    expect(groupedDetail("采购用品", invoices)).toBe("上海职场消耗品采购报销：￥76.8");
    expect(groupedDetail("交通费", invoices)).toBeNull();
  });
});
