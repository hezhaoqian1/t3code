/** Made-up DingTalk data for the 报销 tests: no real names, accounts or ids. */

const option = (value: string) => ({ key: value, value });

/** Shaped like `form-schema`'s content for DingTalk's built-in 报销 template; values are made up. */
export const SAMPLE_SCHEMA = {
  title: "报销审批",
  items: [
    { componentName: "TextField", props: { label: "报销人", required: true } },
    {
      componentName: "DDSelectField",
      props: {
        label: "报销主体",
        required: true,
        options: [option("示例公司甲"), option("示例公司乙")],
      },
    },
    {
      componentName: "DDSelectField",
      props: {
        label: "费用性质",
        required: true,
        options: [option("日常报销"), option("业务报销")],
      },
    },
    { componentName: "TextField", props: { label: "收款方开户行", required: true } },
    { componentName: "TextField", props: { label: "收款方银行帐号", required: true } },
    {
      componentName: "TableField",
      props: { label: "报销明细", required: true },
      children: [
        { componentName: "CalculateField", props: { label: "报销金额(元)", required: true } },
        {
          componentName: "DDSelectField",
          props: {
            label: "报销类别",
            required: true,
            options: [option("交通费"), option("业务招待费"), option("其他")],
          },
        },
        { componentName: "TextareaField", props: { label: "费用明细", required: true } },
        {
          componentName: "TextNote",
          props: { content: "注：业务招待费请写明时间、地点、人物及事由。" },
        },
      ],
    },
    { componentName: "DDPhotoField", props: { label: "图片" } },
    { componentName: "DDAttachment", props: { label: "附件", required: true } },
    {
      componentName: "RelateField",
      props: {
        label: "关联审批表",
        availableTemplates: [{ id: "PROC-EXAMPLE-LOAN", name: "现金预借" }],
      },
    },
  ],
};

/**
 * A one-page PDF whose rows sit 20pt apart and whose cells sit 220pt apart, so
 * `layoutPageText` reads them back as "cell | cell" rows. Latin text only.
 */
export function makeTextPdf(rows: ReadonlyArray<ReadonlyArray<string>>): Uint8Array {
  const escape = (text: string) => text.replace(/[\\()]/g, (match) => `\\${match}`);
  const operations = rows
    .flatMap((cells, row) =>
      cells.map(
        (cell, column) =>
          `BT /F1 10 Tf ${String(40 + column * 220)} ${String(780 - row * 20)} Td (${escape(cell)}) Tj ET`,
      ),
    )
    .join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${String(operations.length)} >>\nstream\n${operations}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${String(index + 1)} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${String(objects.length + 1)} /Root 1 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}
