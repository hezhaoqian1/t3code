import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { AI_GENERATED_NOTICE, FD_PRIVACY_NOTICE_URL, openFdPrivacyNotice } from "./aiContentNotice";

describe("AI content notice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("carries the wording the algorithm filing requires", () => {
    expect(AI_GENERATED_NOTICE).toContain("由AI生成");
    expect(FD_PRIVACY_NOTICE_URL).toBe("https://ai-api.fdsure.com/privacy");
  });

  it("opens the gateway privacy notice outside the app window", () => {
    const open = vi.fn();
    vi.stubGlobal("window", { open });

    openFdPrivacyNotice();

    expect(open).toHaveBeenCalledWith(FD_PRIVACY_NOTICE_URL, "_blank", "noopener,noreferrer");
  });
});
