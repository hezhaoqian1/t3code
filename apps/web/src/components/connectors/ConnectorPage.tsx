import {
  CheckCircle2Icon,
  ExternalLinkIcon,
  LoaderIcon,
  PlugZapIcon,
  ReceiptTextIcon,
  SearchIcon,
} from "lucide-react";
import { useNavigate } from "@tanstack/react-router";
import { useCallback, useState, type ReactNode } from "react";
import type { FdConnectorId, FdConnectorState } from "@t3tools/contracts";

import { useReimbursementLauncher } from "../../reimbursement/reimbursementLaunch";
import { isConnectorConnected, useConnectorState } from "../../state/connectors";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { ScrollArea } from "../ui/scroll-area";
import { WindowDragStrip } from "../WindowDragStrip";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";

export type ConnectorSurface = "page" | "settings";

interface ConnectorDescriptor {
  readonly id: FdConnectorId;
  readonly name: string;
  /**
   * What an employee can ask for once connected, in everyday words. Cards show this
   * only until the connector is connected; after that they show just the account.
   */
  readonly summary: string;
  readonly logo: () => ReactNode;
}

function FeishuConnectorLogo() {
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-br from-cyan-50 via-white to-indigo-50 shadow-sm ring-1 ring-black/5 dark:from-cyan-950/60 dark:via-background dark:to-indigo-950/60">
      <span className="absolute left-3 top-2.5 size-4 rounded-full bg-cyan-500" />
      <span className="absolute right-2.5 top-3 size-4 rounded-full bg-blue-600" />
      <span className="absolute bottom-2.5 left-3.5 size-4 rounded-full bg-emerald-500" />
      <span className="relative size-4 rotate-45 rounded-sm bg-white/95 shadow-sm" />
    </span>
  );
}

function DingtalkConnectorLogo() {
  return (
    <span className="relative flex size-10 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-gradient-to-br from-sky-500 to-blue-700 shadow-sm ring-1 ring-black/5">
      <svg viewBox="0 0 24 24" className="size-5 text-white" aria-hidden>
        <path
          fill="currentColor"
          d="M5 6.5c4.6 1.3 9.3 1.9 14 1.5-1.2 2.4-3 4-5.2 5l2.7.2-6.3 6.3 1.5-4.4-3.6-.4 2.4-1.6C8.3 12 6.2 9.6 5 6.5Z"
        />
      </svg>
    </span>
  );
}

const CONNECTORS: ReadonlyArray<ConnectorDescriptor> = [
  {
    id: "feishu",
    name: "飞书",
    summary: "连接后，FD AI 可以帮你处理飞书文档、表格、日程和消息。",
    logo: FeishuConnectorLogo,
  },
  {
    id: "dingtalk",
    name: "钉钉",
    summary: "连接后，FD AI 可以帮你查审批、处理日程和待办。",
    logo: DingtalkConnectorLogo,
  },
];

function authLabel(descriptor: ConnectorDescriptor, state: FdConnectorState): string {
  // The progress text itself goes on its own line under the card.
  if (state.busy) return "处理中…";
  if (!state.enabled) return "未启用";
  if (state.authState === "authenticated") return "已连接";
  if (state.authState === "not_configured") return `需要创建/绑定${descriptor.name}应用`;
  if (state.authState === "not_authenticated") return `需要授权${descriptor.name}账号`;
  if (state.authState === "failed") return "连接失败";
  return "待检测";
}

function ConnectorBadge({
  descriptor,
  state,
}: {
  readonly descriptor: ConnectorDescriptor;
  readonly state: FdConnectorState;
}) {
  const connected = isConnectorConnected(state);
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium",
        connected
          ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-300"
          : "border-border bg-muted/50 text-muted-foreground",
      )}
    >
      {state.busy ? (
        <LoaderIcon className="size-3 animate-spin" />
      ) : connected ? (
        <CheckCircle2Icon className="size-3" />
      ) : (
        <PlugZapIcon className="size-3" />
      )}
      {authLabel(descriptor, state)}
    </span>
  );
}

function useConnectorActions(descriptor: ConnectorDescriptor) {
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const { id, name } = descriptor;

  const runAction = useCallback((label: string, action: () => Promise<unknown>) => {
    setPendingAction(label);
    void action()
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: `${label}失败`,
            description: error instanceof Error ? error.message : "请稍后重试。",
          }),
        );
      })
      .finally(() => setPendingAction(null));
  }, []);

  const connectLabel = `连接${name}`;
  const disconnectLabel = `断开${name}`;

  const handleConnect = useCallback(() => {
    if (!bridge?.connectConnector) return;
    runAction(connectLabel, () => bridge.connectConnector!(id));
  }, [bridge, connectLabel, id, runAction]);

  const handleRefresh = useCallback(() => {
    if (!bridge?.refreshConnector) return;
    runAction(`刷新${name}连接器`, () => bridge.refreshConnector!(id));
  }, [bridge, id, name, runAction]);

  const handleDisconnect = useCallback(() => {
    if (!bridge?.disconnectConnector) return;
    runAction(disconnectLabel, () => bridge.disconnectConnector!(id));
  }, [bridge, disconnectLabel, id, runAction]);

  const handleEnabledChange = useCallback(
    (enabled: boolean) => {
      if (!bridge?.setConnectorEnabled) return;
      runAction(enabled ? `启用${name}连接器` : `停用${name}连接器`, () =>
        bridge.setConnectorEnabled!({ id, enabled }),
      );
    },
    [bridge, id, name, runAction],
  );

  return {
    desktopAvailable: Boolean(bridge?.getConnectorState),
    connectLabel,
    disconnectLabel,
    handleConnect,
    handleDisconnect,
    handleEnabledChange,
    handleRefresh,
    pendingAction,
  };
}

function ConnectorControls({
  descriptor,
  state,
  compact = false,
}: {
  readonly descriptor: ConnectorDescriptor;
  readonly state: FdConnectorState;
  readonly compact?: boolean;
}) {
  const {
    desktopAvailable,
    connectLabel,
    disconnectLabel,
    handleConnect,
    handleDisconnect,
    handleEnabledChange,
    handleRefresh,
    pendingAction,
  } = useConnectorActions(descriptor);
  const busy = state.busy || pendingAction !== null;
  const connected = state.enabled && state.authState === "authenticated";
  const disconnectBusy = pendingAction === disconnectLabel;

  return (
    <div
      className={cn(
        "flex shrink-0 flex-nowrap items-center gap-2",
        compact ? "justify-end" : "justify-start sm:justify-end",
      )}
    >
      {descriptor.id === "dingtalk" && isConnectorConnected(state) && !busy ? (
        <ReimbursementButton />
      ) : null}
      <Switch
        checked={state.enabled}
        disabled={!desktopAvailable || busy}
        aria-label={`启用${descriptor.name}连接器`}
        onCheckedChange={handleEnabledChange}
      />
      <Button
        size="xs"
        variant={connected ? "outline" : "default"}
        disabled={!desktopAvailable || busy}
        onClick={handleConnect}
      >
        {busy && pendingAction === connectLabel ? (
          <LoaderIcon className="size-3 animate-spin" />
        ) : null}
        {connected ? "切换账号" : "连接"}
      </Button>
      <Button
        size="xs"
        variant="outline"
        disabled={!desktopAvailable || busy}
        onClick={handleRefresh}
      >
        刷新
      </Button>
      <Button
        size="xs"
        variant="ghost"
        disabled={!desktopAvailable || disconnectBusy || (!state.enabled && !state.busy)}
        onClick={handleDisconnect}
      >
        {disconnectBusy ? <LoaderIcon className="size-3 animate-spin" /> : null}
        {state.busy ? "取消授权" : "断开"}
      </Button>
    </div>
  );
}

/** 钉钉 only: opens a new 钉钉报销 task, the same flow as picking it in 「FD Skills」. */
function ReimbursementButton() {
  const launch = useReimbursementLauncher();
  return (
    <Button
      size="xs"
      variant="default"
      title="新建一个报销任务：拖入发票，AI 帮你整理好再提交"
      onClick={() => void launch(null)}
    >
      <ReceiptTextIcon className="size-3" />
      报销
    </Button>
  );
}

/** The one line under a connector's name: who is connected, or what connecting is for. */
function connectorHeadline(descriptor: ConnectorDescriptor, state: FdConnectorState): string {
  return state.enabled && state.authState === "authenticated" && state.accountLabel
    ? `当前账号：${state.accountLabel}`
    : descriptor.summary;
}

/** Only what needs the employee's attention right now: a sign-in link, progress or an error. */
function ConnectorStatusDetails({
  descriptor,
  state,
  className,
}: {
  readonly descriptor: ConnectorDescriptor;
  readonly state: FdConnectorState;
  readonly className?: string;
}) {
  const desktopAvailable =
    typeof window !== "undefined" && Boolean(window.desktopBridge?.getConnectorState);
  const verificationUrl = state.authAction?.verificationUrl;
  if (!verificationUrl && !state.message && !state.lastError && desktopAvailable) return null;

  return (
    <div className={cn("space-y-1 text-xs text-muted-foreground", className)}>
      {verificationUrl ? (
        <a
          className="inline-flex items-center gap-1 text-primary underline-offset-4 hover:underline"
          href={verificationUrl}
          target="_blank"
          rel="noreferrer"
        >
          打开{descriptor.name}授权页面
          <ExternalLinkIcon className="size-3" />
        </a>
      ) : null}
      {state.message ? <div>{state.message}</div> : null}
      {state.lastError ? (
        <div className="text-destructive">上次操作未完成：{state.lastError}</div>
      ) : null}
      {!desktopAvailable ? <div>网页版暂不支持本地连接器，请使用 FD AI 桌面端。</div> : null}
    </div>
  );
}

export function ConnectorCard({
  descriptor,
  surface,
}: {
  readonly descriptor: ConnectorDescriptor;
  readonly surface: ConnectorSurface;
}) {
  const state = useConnectorState(descriptor.id);
  const connected = isConnectorConnected(state);
  const Logo = descriptor.logo;

  if (surface === "settings") {
    return (
      <div className="rounded-xl px-3 py-3 sm:px-4">
        <div className="flex flex-col gap-3 sm:grid sm:grid-cols-[minmax(0,1fr)_minmax(10rem,auto)] sm:items-center sm:gap-8">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-h-5 items-center gap-1.5">
              <h3 className="inline-flex items-center gap-2 text-sm font-medium tracking-[-0.005em] text-foreground">
                {descriptor.name}
                <ConnectorBadge descriptor={descriptor} state={state} />
              </h3>
            </div>
            <p className="max-w-xl text-[13px] leading-[1.45] text-muted-foreground/80">
              {connectorHeadline(descriptor, state)}
            </p>
            <ConnectorStatusDetails descriptor={descriptor} state={state} />
          </div>
          <ConnectorControls descriptor={descriptor} state={state} compact />
        </div>
      </div>
    );
  }

  return (
    <article className="overflow-hidden rounded-lg border border-border/70 bg-card text-card-foreground shadow-sm">
      <div className="flex flex-col gap-5 p-5 sm:flex-row sm:items-start sm:justify-between sm:p-6">
        <div className="flex min-w-0 gap-4">
          <Logo />
          <div className="min-w-0 space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-semibold tracking-[-0.025em] text-foreground">
                {descriptor.name}
              </h2>
              <span
                className={cn(
                  "size-2 rounded-full",
                  connected ? "bg-emerald-500" : "bg-muted-foreground/35",
                )}
                aria-hidden
              />
              <ConnectorBadge descriptor={descriptor} state={state} />
            </div>
            <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
              {connectorHeadline(descriptor, state)}
            </p>
          </div>
        </div>
        <ConnectorControls descriptor={descriptor} state={state} />
      </div>
      <ConnectorStatusDetails descriptor={descriptor} state={state} className="px-5 pb-5 sm:px-6" />
    </article>
  );
}

export function ConnectorsPage() {
  // The page has no title bar: its top padding and header drag the frameless
  // window (buttons inside stay clickable).
  return (
    <div className="relative h-full">
      <WindowDragStrip className="h-6" />
      <ScrollArea className="h-full">
        <main className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-5 py-6 sm:px-8 sm:py-8">
          <header className="drag-region flex flex-col gap-2">
            <div className="inline-flex w-fit items-center gap-2 rounded-full border border-border bg-muted/40 px-3 py-1 text-xs font-medium text-muted-foreground">
              <PlugZapIcon className="size-3.5" />
              连接器
            </div>
            <div className="space-y-1">
              <h1 className="text-2xl font-semibold tracking-[-0.035em] text-foreground">
                连接你的工作应用
              </h1>
              <p className="max-w-2xl text-sm leading-6 text-muted-foreground">
                连接后，在任务里直接说要做什么，FD AI 会用你自己的账号去处理。
              </p>
            </div>
          </header>

          <div className="flex max-w-md items-center gap-2 rounded-lg border border-border bg-background px-3 py-2 shadow-sm">
            <SearchIcon className="size-4 shrink-0 text-muted-foreground" />
            <Input
              nativeInput
              unstyled
              readOnly
              value=""
              placeholder="搜索连接器"
              aria-label="搜索连接器"
              className="min-w-0 flex-1 [&_[data-slot=input]]:h-auto [&_[data-slot=input]]:p-0 [&_[data-slot=input]]:text-sm [&_[data-slot=input]]:placeholder:text-muted-foreground"
            />
          </div>

          <section className="grid gap-4">
            {CONNECTORS.map((descriptor) => (
              <ConnectorCard key={descriptor.id} descriptor={descriptor} surface="page" />
            ))}
            <div className="rounded-lg border border-dashed border-border/80 p-6 text-sm text-muted-foreground">
              更多连接器会按企业授权逐步出现。
            </div>
          </section>
        </main>
      </ScrollArea>
    </div>
  );
}

export function ConnectorSettingsPanel() {
  const navigate = useNavigate();

  return (
    <div className="settings-page-scroll-fade scrollbar-gutter-both flex-1 overflow-y-auto px-4 pt-10 pb-7 sm:px-8 sm:pt-12 sm:pb-10">
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-6">
        <section className="space-y-3" id="connectors" tabIndex={-1}>
          <div className="flex min-h-8 items-center justify-between gap-4 px-3 sm:px-4">
            <h2 className="flex items-center gap-2 text-lg font-semibold tracking-[-0.025em] text-foreground">
              <PlugZapIcon className="size-5 text-muted-foreground" />
              连接器
            </h2>
            <Button
              size="xs"
              variant="outline"
              onClick={() => void navigate({ to: "/connectors" })}
            >
              打开连接器中心
              <ExternalLinkIcon className="size-3" />
            </Button>
          </div>
          <div className="relative space-y-1 overflow-visible text-foreground">
            {CONNECTORS.map((descriptor) => (
              <ConnectorCard key={descriptor.id} descriptor={descriptor} surface="settings" />
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
