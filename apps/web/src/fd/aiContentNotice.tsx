import { SparklesIcon } from "lucide-react";

// Explicit label for AI-generated text (《人工智能生成合成内容标识办法》). The
// algorithm filing's self-assessment report shows this line; keep the wording
// in step with the web workspace (apps/fd-workspace in the FD gateway repo).
export const AI_GENERATED_NOTICE = "内容由AI生成，仅供参考，请核实后使用";

// Public notice served by the FD gateway's web workspace.
export const FD_PRIVACY_NOTICE_URL = "https://ai-api.fdsure.com/privacy";
export const FD_PRIVACY_NOTICE_TITLE = "《方德 AI 工作台使用告知与隐私说明》";

export function AiGeneratedNotice() {
  return (
    <p
      data-ai-generated-notice="true"
      className="mt-1 flex items-center gap-1 text-[11px] leading-5 text-muted-foreground/80"
    >
      <SparklesIcon aria-hidden="true" className="size-3 shrink-0" />
      {AI_GENERATED_NOTICE}
    </p>
  );
}

// Electron routes window.open to the system browser (DesktopWindow's window
// open handler); a plain browser opens a new tab.
export function openFdPrivacyNotice() {
  window.open(FD_PRIVACY_NOTICE_URL, "_blank", "noopener,noreferrer");
}
