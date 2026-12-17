import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { type FdTaskRuntime, withFdTaskRuntime } from "./FdCodexAdapter.ts";

const task: FdTaskRuntime = {
  developerInstructions: "<task>报销</task>",
  tools: [
    {
      name: "reimbursement_read",
      description: "读报销单",
      inputSchema: { type: "object", properties: {} },
    },
  ],
  handles: (tool) => tool === "reimbursement_read",
  execute: (tool) => Effect.succeed({ success: true, text: `ran ${tool}` }),
};

const call = (tool: string) => ({
  threadId: "provider-thread",
  turnId: "turn-1",
  callId: "call-1",
  tool,
  arguments: {},
});

describe("withFdTaskRuntime", () => {
  it("leaves a session without a task as it was", () => {
    const runtime = { developerInstructions: "base" };
    expect(withFdTaskRuntime(runtime, undefined)).toBe(runtime);
  });

  it.effect("adds the task's instructions and tools and routes their calls to it", () =>
    Effect.gen(function* () {
      const merged = withFdTaskRuntime(
        {
          developerInstructions: "<fd_connector/>",
          dynamicTools: [
            {
              type: "function",
              name: "read_pdf_pages",
              description: "读 PDF",
              inputSchema: { type: "object" },
            },
          ],
          dynamicToolExecutor: (request) =>
            Effect.succeed({
              success: true,
              contentItems: [{ type: "inputText", text: `document ${request.tool}` }],
            }),
        },
        task,
      );
      expect(merged.developerInstructions).toBe("<fd_connector/>\n\n<task>报销</task>");
      expect(merged.dynamicTools?.map((tool) => tool.name)).toEqual([
        "read_pdf_pages",
        "reimbursement_read",
      ]);
      const taskCall = yield* merged.dynamicToolExecutor!(call("reimbursement_read"));
      expect(taskCall.contentItems).toEqual([
        { type: "inputText", text: "ran reimbursement_read" },
      ]);
      const documentCall = yield* merged.dynamicToolExecutor!(call("read_pdf_pages"));
      expect(documentCall.contentItems).toEqual([
        { type: "inputText", text: "document read_pdf_pages" },
      ]);
    }),
  );

  it.effect("refuses tools nobody offers when the session had no executor", () =>
    Effect.gen(function* () {
      const merged = withFdTaskRuntime({}, task);
      expect(merged.developerInstructions).toBe("<task>报销</task>");
      const result = yield* merged.dynamicToolExecutor!(call("unknown_tool"));
      expect(result.success).toBe(false);
    }),
  );
});
