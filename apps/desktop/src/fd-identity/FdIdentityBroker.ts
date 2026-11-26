import type {
  FdAccountLoginInput,
  FdAccountLoginResult,
  FdAccountLogoutResult,
  FdAccountReloadResult,
  FdAccountState,
  FdRetryRevocationResult,
  FdUsageSummary,
} from "@t3tools/contracts";
import type { FdServerRuntimeCredentialProjection } from "@t3tools/contracts/fd/runtime-credentials";
import {
  FD_RUNTIME_DEFAULT_MODEL,
  FD_RUNTIME_MODELS,
} from "@t3tools/contracts/fd/runtime-credentials";

import {
  CredentialVault,
  CredentialVaultCorruptError,
  MAX_PENDING_FD_REVOCATIONS,
  SecureStorageUnavailableError,
  type PendingFdRevocation,
  type StoredFdCredentials,
  type StoredFdVaultState,
} from "./CredentialVault.ts";
import {
  NewApiClient,
  NewApiClientError,
  desktopRuntimeTokenName,
  type NewApiAuthSession,
} from "./NewApiClient.ts";

const REVOCATION_MESSAGE = "远程退出尚未完成，请联网后重试。当前设备已停止访问企业 AI。";
const STORAGE_MESSAGE = "系统安全存储不可用，请解锁系统凭据后重试。";
const VALIDATION_MESSAGE = "正在连接企业账号，网络恢复后会自动进入，无需重新登录。";
const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
/**
 * Refresh while five minutes of the 15-minute access token remain, as Codex,
 * MSAL and t3code do. Refreshing in its last 30 seconds left one attempt
 * before expiry, so a single dropped request used to end the session.
 */
export const FD_REFRESH_AHEAD_SECONDS = 300;
/** Extra checks after a check could not reach the service; the regular interval continues after them. */
export const FD_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 20_000];

export interface FdCredentialPublisher {
  set(credentials: Omit<FdServerRuntimeCredentialProjection, "newApiOrigin">): Promise<void>;
  clear(reason: string): Promise<void>;
}

export class FdIdentityBroker {
  readonly #vault: CredentialVault;
  readonly #client: NewApiClient;
  readonly #publisher: FdCredentialPublisher;
  readonly #listeners = new Set<(state: FdAccountState) => void>();
  #vaultState: StoredFdVaultState = { active: null, pendingRevocations: [] };
  #state: FdAccountState = { status: "checking" };
  #operation: Promise<unknown> = Promise.resolve();
  #refreshFlight: Promise<FdAccountReloadResult> | undefined;
  #refreshTimer: ReturnType<typeof setInterval> | undefined;
  readonly #refreshIntervalMs: number;
  readonly #retryDelaysMs: readonly number[];
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryAttempt = 0;
  #generation = 0;
  #disposed = false;
  #disposeFlight: Promise<void> | undefined;

  constructor(options: {
    vault: CredentialVault;
    client: NewApiClient;
    publisher: FdCredentialPublisher;
    refreshIntervalMs?: number;
    retryDelaysMs?: readonly number[];
  }) {
    this.#vault = options.vault;
    this.#client = options.client;
    this.#publisher = options.publisher;
    this.#refreshIntervalMs = options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
    this.#retryDelaysMs = options.retryDelaysMs ?? FD_RETRY_DELAYS_MS;
  }

  initialize(): Promise<void> {
    return this.#serialize(async () => {
      try {
        this.#vaultState = await this.#vault.load();
        if (await this.#vault.hasRevocationIntent()) {
          const interruptedActive = this.#vaultState.active;
          this.#vaultState = {
            active: null,
            pendingRevocations:
              interruptedActive === null
                ? this.#vaultState.pendingRevocations
                : enqueuePendingRevocation(
                    this.#vaultState.pendingRevocations,
                    toPendingRevocation(interruptedActive),
                  ),
          };
          await this.#vault.save(this.#vaultState);
          await this.#vault.clearRevocationIntent();
        }
      } catch {
        await this.#clearProjection("secure-storage-unavailable");
        this.#setState({ status: "credentials_unavailable", message: STORAGE_MESSAGE });
        return;
      }
      const active = this.#vaultState.active;
      if (!active) {
        await this.#clearProjection("anonymous");
        this.#setState({ status: "anonymous" });
        return;
      }
      await this.#refreshActive("bootstrap");
      this.#startPeriodicRefresh();
    });
  }

  getState(): FdAccountState {
    return structuredClone(this.#state);
  }

  subscribe(listener: (state: FdAccountState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  reload(): Promise<FdAccountReloadResult> {
    if (this.#refreshFlight) return this.#refreshFlight;
    const flight = this.#serialize(async () => {
      if (!this.#vaultState.active) {
        this.#setState({ status: "anonymous" });
        return { state: this.getState() };
      }
      await this.#refreshActive("reload");
      return { state: this.getState() };
    });
    this.#refreshFlight = flight;
    void flight
      .finally(() => {
        if (this.#refreshFlight === flight) this.#refreshFlight = undefined;
      })
      .catch(() => undefined);
    return flight;
  }

  getUsageSummary(): Promise<FdUsageSummary> {
    return this.#serialize(async () => {
      const active = this.#vaultState.active;
      if (!active || this.#state.status !== "authenticated") {
        throw new NewApiClientError("account_unavailable", "请先登录员工账号");
      }
      return this.#client.getUsageSummary(active);
    });
  }

  dispose(): Promise<void> {
    if (this.#disposeFlight) return this.#disposeFlight;
    this.#disposed = true;
    if (this.#refreshTimer) clearInterval(this.#refreshTimer);
    this.#refreshTimer = undefined;
    this.#cancelRetry();
    this.#disposeFlight = this.#drainOperations();
    return this.#disposeFlight;
  }

  login(input: FdAccountLoginInput): Promise<FdAccountLoginResult> {
    return this.#serialize(async () => {
      this.#cancelRetry();
      let previousPendingRevocations = [...this.#vaultState.pendingRevocations];
      const previousActive = this.#vaultState.active;
      if (previousActive) {
        await this.#clearProjection("login-replace");
        this.#vaultState = {
          active: null,
          pendingRevocations: enqueuePendingRevocation(
            previousPendingRevocations,
            toPendingRevocation(previousActive),
          ),
        };
        await this.#vault.save(this.#vaultState);
        previousPendingRevocations = [...this.#vaultState.pendingRevocations];
      }
      let pending: PendingFdRevocation | undefined;
      try {
        const deviceId = await this.#vault.deviceId();
        const runtimeTokenName = desktopRuntimeTokenName(deviceId);
        await this.#vault.save(this.#vaultState);
        const auth = await this.#client.authenticate(input.username.trim(), input.password);
        pending = toPendingRevocationFromAuth(auth, runtimeTokenName);
        const pendingState: StoredFdVaultState = {
          active: null,
          pendingRevocations: enqueuePendingRevocation(previousPendingRevocations, pending),
        };
        await this.#vault.save(pendingState);
        this.#vaultState = pendingState;
        const runtime = await this.#client.provisionRuntimeToken(auth, runtimeTokenName);
        let credentials: StoredFdCredentials = {
          ...auth,
          runtimeTokenId: runtime.id,
          runtimeApiKey: runtime.key,
          runtimeTokenName,
        };
        credentials = await this.#client.validate(credentials);
        pending = toPendingRevocation(credentials);
        const validatedPendingState: StoredFdVaultState = {
          active: null,
          pendingRevocations: enqueuePendingRevocation(previousPendingRevocations, pending),
        };
        await this.#vault.save(validatedPendingState);
        this.#vaultState = validatedPendingState;
        await this.#publishProjection(credentials);
        const activeState: StoredFdVaultState = {
          active: credentials,
          pendingRevocations: previousPendingRevocations,
        };
        await this.#vault.save(activeState);
        this.#vaultState = activeState;
        this.#setState(this.#authenticatedState(credentials));
        this.#startPeriodicRefresh();
        // Cleanup is deliberately detached from the login response. It must never
        // turn a transient remote cleanup failure into an unhandled rejection that
        // can terminate Electron after the user starts sending messages.
        void this.#retryPendingRevocationsInBackground().catch(() => undefined);
        return {
          ok: true,
          state: this.getState() as Extract<FdAccountState, { status: "authenticated" }>,
        };
      } catch (error) {
        await this.#clearProjection("login-failed").catch(() => undefined);
        if (!pending) {
          this.#setState({ status: "anonymous" });
          return { ...loginFailure(error), state: this.getState() };
        }
        const pendingState: StoredFdVaultState = {
          active: null,
          pendingRevocations: enqueuePendingRevocation(
            this.#vaultState.pendingRevocations,
            pending,
          ),
        };
        try {
          await this.#vault.save(pendingState);
          this.#vaultState = pendingState;
          this.#setRevocationPending();
          await this.#completePendingRevocation(pending);
        } catch {
          this.#setState({ status: "credentials_unavailable", message: STORAGE_MESSAGE });
        }
        return { ...loginFailure(error), state: this.getState() };
      }
    });
  }

  logout(): Promise<FdAccountLogoutResult> {
    return this.#serialize(async () => {
      this.#cancelRetry();
      const active = this.#vaultState.active;
      if (!active) {
        if (this.#vaultState.pendingRevocations.length > 0) {
          this.#setRevocationPending();
          return { completed: true, state: this.#nonAuthenticatedState() };
        }
        this.#setState({ status: "anonymous" });
        return { completed: true, state: { status: "anonymous" } };
      }

      const pending = toPendingRevocation(active);
      try {
        await this.#vault.markRevocationIntent();
      } catch {
        return {
          completed: false,
          code: "revocation_intent_unavailable",
          message: "无法安全记录退出操作，账号仍保持登录，请解锁系统凭据后重试。",
          state: this.#authenticatedState(active),
        };
      }

      await this.#clearProjection("logout");
      this.#vaultState = { active: null, pendingRevocations: [pending] };
      this.#setRevocationPending();
      try {
        await this.#vault.save(this.#vaultState);
        await this.#vault.clearRevocationIntent();
      } catch {
        this.#setState({ status: "credentials_unavailable", message: STORAGE_MESSAGE });
        return { completed: true, state: this.#nonAuthenticatedState() };
      }
      await this.#completePendingRevocation(pending);
      return { completed: true, state: this.#nonAuthenticatedState() };
    });
  }

  retryRevocation(): Promise<FdRetryRevocationResult> {
    return this.#serialize(async () => {
      await this.#clearProjection("retry-revocation");
      if (this.#vaultState.pendingRevocations.length === 0) {
        this.#setState({ status: "anonymous" });
        return { completed: true, state: { status: "anonymous" } };
      }
      try {
        await this.#vault.save(this.#vaultState);
        await this.#vault.clearRevocationIntent();
      } catch {
        this.#setState({ status: "credentials_unavailable", message: STORAGE_MESSAGE });
        return { completed: false, state: this.#nonAuthenticatedState() };
      }
      while (this.#vaultState.pendingRevocations.length > 0) {
        const pending = this.#vaultState.pendingRevocations[0];
        if (!pending || !(await this.#completePendingRevocation(pending))) break;
      }
      return {
        completed: this.#vaultState.pendingRevocations.length === 0,
        state: this.getState() as FdRetryRevocationResult["state"],
      };
    });
  }

  async #completePendingRevocation(pending: PendingFdRevocation): Promise<boolean> {
    try {
      let current = pending;
      const active = this.#vaultState.active;
      const remaining = this.#vaultState.pendingRevocations.slice(1);
      if (!current.tokensRevoked) {
        current = await this.#client.refreshPendingRevocation(current);
        if (current !== pending) {
          this.#vaultState = { active, pendingRevocations: [current, ...remaining] };
          await this.#vault.save(this.#vaultState);
        }
        const activeForRevocation = this.#vaultState.active;
        const legacyRevocationWouldMatchActiveToken =
          current.runtimeTokenId === undefined &&
          activeForRevocation !== null &&
          activeForRevocation.user.id === current.userId &&
          activeForRevocation.runtimeTokenName === current.runtimeTokenName;
        const exactRevocationWouldMatchActiveToken =
          current.runtimeTokenId !== undefined &&
          activeForRevocation !== null &&
          activeForRevocation.runtimeTokenId === current.runtimeTokenId;
        if (!legacyRevocationWouldMatchActiveToken && !exactRevocationWouldMatchActiveToken) {
          await this.#client.revokeRuntimeTokens({
            accessToken: current.accessToken,
            runtimeTokenName: current.runtimeTokenName,
            ...(current.runtimeTokenId === undefined
              ? {}
              : { runtimeTokenId: current.runtimeTokenId }),
          });
        }
        current = { ...current, tokensRevoked: true };
        this.#vaultState = { active, pendingRevocations: [current, ...remaining] };
        await this.#vault.save(this.#vaultState);
      }
      await this.#client.logoutSession(current, async (refreshed) => {
        current = refreshed;
        this.#vaultState = { active, pendingRevocations: [current, ...remaining] };
        await this.#vault.save(this.#vaultState);
      });
      const completedState: StoredFdVaultState = {
        active,
        pendingRevocations: remaining,
      };
      await this.#vault.save(completedState);
      this.#vaultState = completedState;
      if (remaining.length === 0) {
        this.#setState(active ? this.#authenticatedState(active) : { status: "anonymous" });
      } else if (!active) {
        this.#setRevocationPending();
      }
      return true;
    } catch {
      if (this.#vaultState.active)
        this.#setState(this.#authenticatedState(this.#vaultState.active));
      else this.#setRevocationPending();
      return false;
    }
  }

  #retryPendingRevocationsInBackground(): Promise<void> {
    if (this.#vaultState.pendingRevocations.length === 0) return Promise.resolve();
    return this.#serialize(async () => {
      while (this.#vaultState.pendingRevocations.length > 0) {
        const pending = this.#vaultState.pendingRevocations[0];
        if (!pending || !(await this.#completePendingRevocation(pending))) break;
      }
    });
  }

  async #publishProjection(credentials: StoredFdCredentials): Promise<void> {
    this.#generation += 1;
    await this.#publisher.set({
      userId: credentials.user.id,
      runtimeTokenId: credentials.runtimeTokenId,
      runtimeApiKey: credentials.runtimeApiKey,
      accessToken: credentials.accessToken,
      accessExpiresAt: credentials.accessExpiresAt,
      policy: {
        version: 1,
        capability: "general_assistant",
        model: FD_RUNTIME_DEFAULT_MODEL,
        models: FD_RUNTIME_MODELS,
        expiresAt: credentials.accessExpiresAt,
      },
      generation: this.#generation,
    });
  }

  async #refreshActive(reason: string): Promise<void> {
    const active = this.#vaultState.active;
    if (!active) return;
    try {
      let current = active;
      // @effect-diagnostics globalDate:off
      if (current.accessExpiresAt <= Math.floor(Date.now() / 1_000) + FD_REFRESH_AHEAD_SECONDS) {
        current = await this.#client.refresh(current);
        // The gateway has already retired the old refresh cookie. Store the
        // new one before any other request can fail; otherwise the next check
        // presents the retired cookie again. Codex hit the same bug
        // (openai/codex#62688).
        await this.#saveActive(current);
      }
      const validated = await this.#client.validate(current);
      await this.#saveActive(validated);
      await this.#publishProjection(validated);
      this.#cancelRetry();
      this.#setState(this.#authenticatedState(validated));
    } catch (error) {
      if (error instanceof NewApiClientError && error.code === "service_unavailable") {
        // Not reaching the service says nothing about the account: the
        // network dropped, the laptop just woke up, or the VPN is
        // reconnecting. Codex, AppAuth and MSAL keep the session and retry;
        // only a definite answer from the gateway signs the employee out.
        // An employee who was signed in stays signed in, even after the
        // access token expires, because the gateway still checks every
        // request. Startup stays strict: stored credentials are never
        // published before one check succeeds, so the app shows that it is
        // reconnecting and enters by itself once a retry succeeds.
        this.#scheduleRetry();
        if (reason !== "bootstrap" && this.#state.status === "authenticated") return;
        await this.#clearProjection(`${reason}-validation-failed`);
        this.#setState({ status: "credentials_unavailable", message: VALIDATION_MESSAGE });
        return;
      }
      this.#cancelRetry();
      await this.#clearProjection(`${reason}-validation-failed`);
      if (error instanceof NewApiClientError && error.code === "account_unavailable") {
        try {
          const pendingState: StoredFdVaultState = {
            active: null,
            pendingRevocations: enqueuePendingRevocation(
              this.#vaultState.pendingRevocations,
              toPendingRevocation(this.#vaultState.active ?? active),
            ),
          };
          await this.#vault.save(pendingState);
          this.#vaultState = pendingState;
          this.#setState({
            status: "revocation_pending",
            message: error.message,
            retryAllowed: true,
          });
        } catch {
          this.#setState({ status: "credentials_unavailable", message: STORAGE_MESSAGE });
        }
        return;
      }
      this.#setState({
        status: "credentials_unavailable",
        message: VALIDATION_MESSAGE,
      });
    }
  }

  async #saveActive(credentials: StoredFdCredentials): Promise<void> {
    const nextState = { ...this.#vaultState, active: credentials };
    await this.#vault.save(nextState);
    this.#vaultState = nextState;
  }

  /** Checks again soon after a check could not reach the service, backing off. */
  #scheduleRetry(): void {
    if (this.#disposed || this.#retryTimer) return;
    // After the last quick retry the regular interval keeps checking.
    const delay = this.#retryDelaysMs[this.#retryAttempt];
    if (delay === undefined) return;
    this.#retryAttempt += 1;
    // @effect-diagnostics globalTimers:off
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (!this.#disposed && this.#vaultState.active) {
        void this.reload().catch(() => undefined);
      }
    }, delay);
    this.#retryTimer.unref?.();
  }

  #cancelRetry(): void {
    if (this.#retryTimer) clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#retryAttempt = 0;
  }

  #authenticatedState(
    credentials: StoredFdCredentials,
  ): Extract<FdAccountState, { status: "authenticated" }> {
    return {
      status: "authenticated",
      policyVersion: 1,
      profile: credentials.user,
      capabilities: { generalAssistant: true },
      expiresAt: credentials.accessExpiresAt,
    };
  }

  #nonAuthenticatedState(): Exclude<FdAccountState, { status: "checking" | "authenticated" }> {
    const state = this.getState();
    if (state.status === "checking" || state.status === "authenticated") {
      return { status: "credentials_unavailable", message: STORAGE_MESSAGE };
    }
    return state;
  }

  #startPeriodicRefresh(): void {
    if (this.#disposed || this.#refreshIntervalMs <= 0 || this.#refreshTimer) return;
    // @effect-diagnostics globalTimers:off
    this.#refreshTimer = setInterval(() => {
      if (!this.#disposed && this.#vaultState.active) {
        void this.reload().catch(() => undefined);
      }
    }, this.#refreshIntervalMs);
    this.#refreshTimer.unref?.();
  }

  async #clearProjection(reason: string): Promise<void> {
    this.#generation += 1;
    await this.#publisher.clear(reason);
  }

  #setRevocationPending(): void {
    this.#setState({
      status: "revocation_pending",
      message: REVOCATION_MESSAGE,
      retryAllowed: true,
    });
  }

  #setState(state: FdAccountState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(this.getState());
  }

  #serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#operation.then(operation, operation);
    this.#operation = next.catch(() => undefined);
    return next;
  }

  async #drainOperations(): Promise<void> {
    while (true) {
      const operation = this.#operation;
      await operation;
      if (operation === this.#operation) {
        this.#listeners.clear();
        return;
      }
    }
  }
}

function toPendingRevocation(credentials: StoredFdCredentials): PendingFdRevocation {
  return {
    userId: credentials.user.id,
    runtimeTokenId: credentials.runtimeTokenId,
    accessToken: credentials.accessToken,
    accessExpiresAt: credentials.accessExpiresAt,
    sessionId: credentials.sessionId,
    refreshCookie: credentials.refreshCookie,
    runtimeTokenName: credentials.runtimeTokenName,
    tokensRevoked: false,
  };
}

function toPendingRevocationFromAuth(
  auth: NewApiAuthSession,
  runtimeTokenName: string,
): PendingFdRevocation {
  return {
    userId: auth.user.id,
    accessToken: auth.accessToken,
    accessExpiresAt: auth.accessExpiresAt,
    sessionId: auth.sessionId,
    refreshCookie: auth.refreshCookie,
    runtimeTokenName,
    tokensRevoked: false,
  };
}

function enqueuePendingRevocation(
  existing: readonly PendingFdRevocation[],
  pending: PendingFdRevocation,
): readonly PendingFdRevocation[] {
  const existingIndex = existing.findIndex(
    (entry) =>
      entry.userId === pending.userId && entry.runtimeTokenName === pending.runtimeTokenName,
  );
  if (existingIndex >= 0) {
    return existing.map((entry, index) => (index === existingIndex ? pending : entry));
  }
  if (existing.length >= MAX_PENDING_FD_REVOCATIONS) {
    throw new CredentialVaultCorruptError();
  }
  return [...existing, pending];
}

function loginFailure(error: unknown): Extract<FdAccountLoginResult, { readonly ok: false }> {
  if (error instanceof SecureStorageUnavailableError) {
    return { ok: false, code: "secure_storage_unavailable", message: STORAGE_MESSAGE };
  }
  if (error instanceof NewApiClientError) {
    return { ok: false, code: error.code, message: error.message };
  }
  return {
    ok: false,
    code: "service_unavailable",
    message: "企业 AI 服务暂时不可用，请稍后重试。",
  };
}
