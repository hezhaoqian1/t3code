// @effect-diagnostics nodeBuiltinImport:off - pdf.js resolves its data files by path.
/**
 * The text layer of an invoice PDF, one visual row per line, read with the same
 * pdf.js build and layout the server's file analysis uses.
 */
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { layoutPageText, type PdfTextItem } from "../fileAnalysis/PdfPages.ts";

/** Invoices and receipts fit on a page or two; the rest of a long PDF is not read. */
const MAX_PAGES = 6;

export function looksLikePdf(bytes: Uint8Array): boolean {
  return (
    bytes.length > 4 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46
  );
}

export async function readPdfLayoutText(bytes: Uint8Array): Promise<string> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const root = NodePath.dirname(
    NodeModule.createRequire(import.meta.url).resolve("pdfjs-dist/package.json"),
  );
  const loading = getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    cMapUrl: NodePath.join(root, "cmaps/").replaceAll("\\", "/"),
    cMapPacked: true,
    standardFontDataUrl: NodePath.join(root, "standard_fonts/").replaceAll("\\", "/"),
    wasmUrl: NodePath.join(root, "wasm/").replaceAll("\\", "/"),
  });
  const document = await loading.promise;
  try {
    const pages: string[] = [];
    for (let index = 1; index <= Math.min(document.numPages, MAX_PAGES); index += 1) {
      const page = await document.getPage(index);
      const content = await page.getTextContent();
      const items = content.items.filter(
        (item): item is typeof item & PdfTextItem => "str" in item,
      );
      pages.push(layoutPageText(items));
      page.cleanup();
    }
    return pages.join("\n");
  } finally {
    await loading.destroy();
  }
}
