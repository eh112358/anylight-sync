// HTTP client for the Skylight API.
//
// Signs in with the OAuth authorization-code flow, caches the rotated refresh
// token on disk, and sends Bearer tokens. A 401 refreshes once and retries.
// If Skylight emails a login code, login waits for that code to be written to
// a file on the data volume so the container does not have to be restarted.

import fs from 'node:fs/promises';
import { logger } from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';
import {
  InvalidVerificationCodeError,
  loginWithPassword,
  refreshAccessToken,
  SKYLIGHT_API_VERSION,
  SKYLIGHT_ORIGIN,
  VerificationCodeRequiredError,
  type SkylightTokens,
} from './auth.js';
import { formatFrame, type SkylightFrame } from './frames.js';

const API_USER_AGENT = 'SkylightMobile (web)';
const LOGIN_CODE_WAIT_MS = 15 * 60 * 1000;

export class SkylightApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'SkylightApiError';
  }
}

const MAX_RETRY_AFTER_MS = 60_000;

export function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }

  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.min(Math.max(0, dateMs - Date.now()), MAX_RETRY_AFTER_MS);
}

function isRateLimited(error: unknown): boolean {
  return error instanceof SkylightApiError && error.status === 429;
}

function isRetryableIdempotentError(error: unknown): boolean {
  if (error instanceof SkylightApiError) {
    return error.status === 429 || error.status >= 500;
  }
  return true;
}

function retryDelayMs(error: unknown, _attempt: number, backoffMs: number): number | undefined {
  if (error instanceof SkylightApiError && error.retryAfterMs !== undefined) {
    return error.retryAfterMs;
  }
  return backoffMs;
}

interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface SkylightClientOptions {
  fetchImpl?: typeof fetch;
  tokenPath?: string;
  loginCodePath?: string;
  /** Used when the token file is empty. Skylight rotates this value on first use. */
  refreshToken?: string;
  /** How long to wait for an emailed login code. Defaults to 15 minutes. */
  loginCodeWaitMs?: number;
  /** How often to re-read the login code file. Defaults to 5 seconds. */
  loginCodePollMs?: number;
  /** Called while waiting so a liveness heartbeat can stay fresh. */
  onWaitingForLoginCode?: () => void;
}

export class SkylightClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private accessExpiresAt = 0;
  private frameId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenPath: string | undefined;
  private readonly loginCodePath: string | undefined;

  constructor(
    private readonly email: string,
    private readonly password: string,
    frameId: string,
    private readonly options: SkylightClientOptions = {}
  ) {
    this.frameId = frameId;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.tokenPath = options.tokenPath;
    this.loginCodePath = options.loginCodePath;
    if (options.refreshToken) this.refreshToken = options.refreshToken;
  }

  setFrameId(frameId: string): void {
    this.frameId = frameId;
  }

  async login(options?: { force?: boolean }): Promise<void> {
    if (!options?.force && this.accessToken && Date.now() < this.accessExpiresAt - 60_000) {
      return;
    }

    if (!options?.force) {
      const stored = await this.readStoredTokens();
      if (stored?.accessToken && stored.expiresAt > Date.now() + 60_000) {
        this.accessToken = stored.accessToken;
        this.refreshToken = stored.refreshToken;
        this.accessExpiresAt = stored.expiresAt;
        logger.info('Reusing cached Skylight access token');
        return;
      }
      if (stored?.refreshToken) this.refreshToken = stored.refreshToken;
    }

    if (this.refreshToken) {
      try {
        const refreshed = await refreshAccessToken(this.refreshToken, this.fetchImpl);
        await this.remember(refreshed);
        logger.info('Refreshed Skylight access token');
        return;
      } catch (error) {
        logger.warn('Skylight refresh token was rejected — signing in with the password', {
          error: error instanceof Error ? error.message : String(error),
        });
        this.refreshToken = null;
      }
    }

    logger.info('Logging in to Skylight');
    try {
      await this.remember(await loginWithPassword({
        email: this.email,
        password: this.password,
        fetchImpl: this.fetchImpl,
      }));
    } catch (error) {
      if (!(error instanceof VerificationCodeRequiredError)) throw error;
      await this.remember(await this.finishVerification(error));
    }
    logger.info('Skylight login successful');
  }

  async listFrames(): Promise<SkylightFrame[]> {
    const response = await this.get<{
      data?: Array<{ id: string; attributes?: { name?: string } }>;
    }>('/api/frames');
    return (response.data ?? []).map((frame) => ({
      id: frame.id,
      name: frame.attributes?.name ?? null,
    }));
  }

  async request<T>(path: string, options: RequestInit = {}, retried = false): Promise<T> {
    if (!this.accessToken || Date.now() >= this.accessExpiresAt - 60_000) {
      await this.login();
    }

    const url = `${SKYLIGHT_ORIGIN}${path.replace('{frameId}', this.frameId)}`;
    logger.debug('Skylight API request', { method: options.method ?? 'GET', url });

    const response = await this.fetchImpl(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'Skylight-Api-Version': SKYLIGHT_API_VERSION,
        'User-Agent': API_USER_AGENT,
        ...(options.headers ?? {}),
      },
    });

    if (response.status === 401 && !retried) {
      logger.warn('Skylight returned 401 — refreshing credentials');
      this.accessToken = null;
      await this.login({ force: true });
      return this.request<T>(path, options, true);
    }

    if (response.status === 204) return undefined as T;

    const text = await response.text();
    if (!response.ok) {
      throw new SkylightApiError(
        `Skylight API error: ${response.status} ${options.method ?? 'GET'} ${url} — ${text.slice(0, 500)}`,
        response.status,
        parseRetryAfterMs(response.headers.get('retry-after'))
      );
    }
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  get<T>(path: string, params?: Record<string, string>): Promise<T> {
    const fullPath = params ? `${path}?${new URLSearchParams(params)}` : path;
    return withRetry(() => this.request<T>(fullPath, { method: 'GET' }), {
      operationName: `GET ${path}`,
      shouldRetry: isRetryableIdempotentError,
      retryDelayMs,
    });
  }

  post<T>(path: string, body: unknown): Promise<T> {
    // Creates are not idempotent. Retry only when Skylight rejected the
    // request with 429, which means the item was not created.
    return withRetry(
      () => this.request<T>(path, { method: 'POST', body: JSON.stringify(body) }),
      {
        operationName: `POST ${path}`,
        maxAttempts: 3,
        shouldRetry: isRateLimited,
        retryDelayMs,
      }
    );
  }

  put<T>(path: string, body: unknown): Promise<T> {
    return withRetry(
      () => this.request<T>(path, { method: 'PUT', body: JSON.stringify(body) }),
      {
        operationName: `PUT ${path}`,
        maxAttempts: 2,
        shouldRetry: isRetryableIdempotentError,
        retryDelayMs,
      }
    );
  }

  patch<T>(path: string, body: unknown): Promise<T> {
    return withRetry(
      () => this.request<T>(path, { method: 'PATCH', body: JSON.stringify(body) }),
      {
        operationName: `PATCH ${path}`,
        maxAttempts: 2,
        shouldRetry: isRetryableIdempotentError,
        retryDelayMs,
      }
    );
  }

  delete(path: string, body?: unknown): Promise<void> {
    return withRetry(
      () => this.request<void>(path, {
        method: 'DELETE',
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      {
        operationName: `DELETE ${path}`,
        maxAttempts: 2,
        shouldRetry: isRetryableIdempotentError,
        retryDelayMs,
      }
    );
  }

  private async finishVerification(error: VerificationCodeRequiredError): Promise<SkylightTokens> {
    const file = this.loginCodePath;
    logger.warn(
      'Skylight emailed a 6-digit login code. Write just that code to the file below. ' +
        'This process will keep waiting, so the container does not need to restart.',
      { file: file ?? '(no login code file configured)' }
    );

    const waitMs = this.options.loginCodeWaitMs ?? LOGIN_CODE_WAIT_MS;
    const pollMs = this.options.loginCodePollMs ?? 5_000;
    const deadline = Date.now() + waitMs;
    let lastLog = Date.now();
    while (Date.now() < deadline) {
      this.options.onWaitingForLoginCode?.();
      const code = await this.takeLoginCode();
      if (code) {
        try {
          return await error.submit(code);
        } catch (submitError) {
          if (!(submitError instanceof InvalidVerificationCodeError)) throw submitError;
          logger.warn('Skylight rejected that login code. Write the latest code to the file and leave the service running.', {
            file,
          });
        }
      } else if (Date.now() - lastLog >= 30_000) {
        logger.warn('Still waiting for the Skylight login code', { file });
        lastLog = Date.now();
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    throw new Error(
      file
        ? `No valid Skylight login code appeared in ${file} within 15 minutes.`
        : 'Skylight emailed a login code, and no login code file is configured.'
    );
  }

  private async takeLoginCode(): Promise<string | undefined> {
    const fromEnv = process.env['SKYLIGHT_LOGIN_CODE']?.trim();
    if (fromEnv && /^\d{6}$/.test(fromEnv)) {
      delete process.env['SKYLIGHT_LOGIN_CODE'];
      return fromEnv;
    }
    if (!this.loginCodePath) return undefined;

    try {
      const code = (await fs.readFile(this.loginCodePath, 'utf8')).trim();
      if (!/^\d{6}$/.test(code)) return undefined;
      await fs.unlink(this.loginCodePath).catch(() => undefined);
      return code;
    } catch {
      return undefined;
    }
  }

  private async remember(tokens: SkylightTokens): Promise<void> {
    this.accessToken = tokens.accessToken;
    this.refreshToken = tokens.refreshToken;
    this.accessExpiresAt = Date.now() + tokens.expiresInMs;
    if (!this.tokenPath) return;

    const stored: StoredTokens = {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: this.accessExpiresAt,
    };
    try {
      await fs.writeFile(this.tokenPath, JSON.stringify(stored), { mode: 0o600 });
      await fs.chmod(this.tokenPath, 0o600);
    } catch (error) {
      logger.warn('Could not save the Skylight token file. The next start will sign in again.', {
        path: this.tokenPath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async readStoredTokens(): Promise<StoredTokens | null> {
    if (this.tokenPath) {
      try {
        const parsed = JSON.parse(await fs.readFile(this.tokenPath, 'utf8')) as Partial<StoredTokens>;
        if (typeof parsed.refreshToken === 'string' && parsed.refreshToken.length > 0) {
          return {
            accessToken: typeof parsed.accessToken === 'string' ? parsed.accessToken : '',
            refreshToken: parsed.refreshToken,
            expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : 0,
          };
        }
      } catch {
        // Missing or unreadable file. Fall through to the env seed.
      }
    }

    const seeded = this.options.refreshToken?.trim() || process.env['SKYLIGHT_REFRESH_TOKEN']?.trim();
    if (!seeded) return null;
    return { accessToken: '', refreshToken: seeded, expiresAt: 0 };
  }
}

export function describeFrames(frames: SkylightFrame[]): string {
  return frames.map(formatFrame).join(', ');
}
