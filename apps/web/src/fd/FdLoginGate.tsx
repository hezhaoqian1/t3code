import { EyeIcon, EyeOffIcon, LoaderCircleIcon, LogInIcon, RotateCcwIcon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

import fdsureWordmark from "../assets/fdsure-wordmark.png";
import { BootSplashScreen, BrandMark } from "../components/BootSplash";
import { Button } from "../components/ui/button";
import { WindowDragStrip } from "../components/WindowDragStrip";
import { Input } from "../components/ui/input";
import { Label } from "../components/ui/label";
import { FD_PRIVACY_NOTICE_TITLE, FD_PRIVACY_NOTICE_URL } from "./aiContentNotice";
import { useFdAccount } from "./FdAccountProvider";

export function FdLoginGate({ children }: { readonly children: ReactNode }) {
  const account = useFdAccount();

  if (account.state.status === "authenticated") return children;
  if (account.state.status === "checking") return <FdAccountChecking />;
  return <FdLoginScreen />;
}

// Same loading screen as the startup stages before it, so checking the saved
// account doesn't flash a different screen between them.
function FdAccountChecking() {
  return (
    <>
      <span className="sr-only">正在检查账号</span>
      <BootSplashScreen />
    </>
  );
}

function FdLoginScreen() {
  const account = useFdAccount();
  // The saved login still exists and the app keeps retrying in the
  // background, so reconnecting comes first: typing the password again would
  // only start a new session.
  const reconnecting = account.state.status === "credentials_unavailable";
  const stateMessage =
    account.state.status === "credentials_unavailable" ||
    account.state.status === "revocation_pending"
      ? account.state.message
      : null;
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    account.clearError();
    const normalizedUsername = username.trim();
    if (normalizedUsername.length === 0 || password.length === 0) {
      setValidationError("请输入账号和密码。");
      return;
    }
    setValidationError(null);
    if (await account.login({ username: normalizedUsername, password })) setPassword("");
  };

  return (
    <main className="relative flex min-h-screen items-center justify-center bg-background px-5 py-10 text-foreground">
      <WindowDragStrip />
      <section className="w-full max-w-sm" aria-labelledby="fd-login-title">
        <header className="mb-8 flex items-center gap-3">
          <BrandMark className="size-11" />
          <div className="min-w-0">
            <img
              className="h-5 max-w-36 object-contain object-left dark:brightness-0 dark:invert"
              src={fdsureWordmark}
              alt="方德"
            />
            <h1 id="fd-login-title" className="mt-1 text-lg font-semibold">
              方德 AI
            </h1>
          </div>
        </header>

        <form className="space-y-4" onSubmit={(event) => void submit(event)}>
          <div className="space-y-1.5">
            <Label htmlFor="fd-account-username">员工账号</Label>
            <Input
              id="fd-account-username"
              nativeInput
              autoComplete="username"
              value={username}
              onChange={(event) => setUsername(event.currentTarget.value)}
              disabled={account.busy !== null}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="fd-account-password">密码</Label>
            <div className="relative">
              <Input
                id="fd-account-password"
                nativeInput
                className="pr-10"
                type={showPassword ? "text" : "password"}
                autoComplete="current-password"
                value={password}
                onChange={(event) => setPassword(event.currentTarget.value)}
                disabled={account.busy !== null}
              />
              <Button
                className="absolute top-1/2 right-1 -translate-y-1/2"
                size="icon-xs"
                variant="ghost"
                type="button"
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
                onClick={() => setShowPassword((visible) => !visible)}
              >
                {showPassword ? <EyeOffIcon /> : <EyeIcon />}
              </Button>
            </div>
          </div>
          {(validationError ?? account.error ?? stateMessage) ? (
            <p
              className={
                reconnecting && !validationError && !account.error
                  ? "text-sm leading-5 text-muted-foreground"
                  : "text-sm leading-5 text-destructive"
              }
              role={reconnecting && !validationError && !account.error ? "status" : "alert"}
            >
              {validationError ?? account.error ?? stateMessage}
            </p>
          ) : null}
          {reconnecting ? (
            <Button
              className="w-full"
              size="lg"
              type="button"
              disabled={account.busy !== null}
              onClick={() => void account.reload()}
            >
              {account.busy === "reload" ? (
                <LoaderCircleIcon className="animate-spin" />
              ) : (
                <RotateCcwIcon />
              )}
              立即重新连接
            </Button>
          ) : null}
          <Button
            className="w-full"
            size="lg"
            type="submit"
            variant={reconnecting ? "outline" : "default"}
            disabled={account.busy !== null}
          >
            {account.busy === "login" ? (
              <LoaderCircleIcon className="animate-spin" />
            ) : (
              <LogInIcon />
            )}
            {reconnecting ? "使用账号密码登录" : "登录"}
          </Button>
        </form>
        <p className="mt-6 text-center text-xs leading-5 text-muted-foreground">
          登录即表示你已阅读并同意
          <a
            className="font-medium text-foreground underline decoration-dotted underline-offset-4 hover:text-primary"
            href={FD_PRIVACY_NOTICE_URL}
            target="_blank"
            rel="noreferrer"
          >
            {FD_PRIVACY_NOTICE_TITLE}
          </a>
        </p>
      </section>
    </main>
  );
}
