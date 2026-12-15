// Skylight sign-in.
//
// POST /api/sessions (Basic userId:token) now answers 401 with
// "This version of Skylight is no longer supported." The current app signs in
// through a Rails session, then an OAuth authorization-code grant with PKCE,
// and calls the API with Authorization: Bearer.
//
// Confirmed against public client notes (chrischall/skylight-mcp,
// oliverames/skylight-bridge) and an unauthenticated probe on 2026-12-15:
// /auth/session/new returns the login form, /api/frames exists and rejects a
// missing token, and /api/sessions refuses the old client.

import { createHash, randomBytes, randomUUID } from 'node:crypto';

export const SKYLIGHT_ORIGIN = 'https://app.ourskylight.com';
export const SKYLIGHT_API_VERSION = '2026-05-01';
export const OAUTH_CLIENT_ID = 'skylight-mobile';
const OAUTH_SCOPE = 'everything';
const OAUTH_REDIRECT_URI = 'https://ourskylight.com/welcome';
const LOGIN_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36';

const DEVICE_PARAMS = {
  skylight_api_client_device_platform: 'web',
  skylight_api_client_device_name: 'anylight-sync',
  skylight_api_client_device_os_version: 'unknown',
  skylight_api_client_device_app_version: 'unknown',
  skylight_api_client_device_hardware: 'unknown',
  source: 'js-mobile',
} as const;

export interface SkylightTokens {
  accessToken: string;
  refreshToken: string;
  expiresInMs: number;
}

export class VerificationCodeRequiredError extends Error {
  constructor(readonly submit: (code: string) => Promise<SkylightTokens>) {
    super('Skylight emailed a 6-digit login code');
    this.name = 'VerificationCodeRequiredError';
  }
}

export class InvalidVerificationCodeError extends Error {
  constructor() {
    super('Skylight rejected that login code');
    this.name = 'InvalidVerificationCodeError';
  }
}

class CookieJar {
  private readonly cookies = new Map<string, string>();

  absorb(headers: Headers): void {
    const raw = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
    for (const entry of raw) {
      const pair = entry.split(';')[0] ?? '';
      const equalsIndex = pair.indexOf('=');
      if (equalsIndex <= 0) continue;
      const name = pair.slice(0, equalsIndex).trim();
      const value = pair.slice(equalsIndex + 1).trim();
      if (!value) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  header(): string | undefined {
    if (this.cookies.size === 0) return undefined;
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }
}

export function extractAuthenticityToken(html: string): string | undefined {
  const form =
    html.match(/<input[^>]*name\s*=\s*["']authenticity_token["'][^>]*value\s*=\s*["']([^"']+)["']/i) ??
    html.match(/<input[^>]*value\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']authenticity_token["']/i);
  if (form?.[1]) return form[1];

  const meta =
    html.match(/<meta[^>]*name\s*=\s*["']csrf-token["'][^>]*content\s*=\s*["']([^"']+)["']/i) ??
    html.match(/<meta[^>]*content\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']csrf-token["']/i);
  return meta?.[1];
}

function redirectPath(response: Response, requestUrl: string): string | null {
  if (response.status < 300 || response.status >= 400) return null;
  const location = response.headers.get('location');
  if (!location) return null;

  let destination: URL;
  try {
    destination = new URL(location, requestUrl);
  } catch {
    throw new Error('Skylight login failed: unsafe redirect');
  }

  const origin = new URL(SKYLIGHT_ORIGIN);
  const callback = new URL(OAUTH_REDIRECT_URI);
  const isCallback = destination.origin === callback.origin && destination.pathname === callback.pathname;
  const isAuthOrigin = destination.origin === origin.origin;
  if (destination.username || destination.password || (!isCallback && !isAuthOrigin)) {
    throw new Error('Skylight login failed: unsafe redirect');
  }
  return `${destination.pathname}${destination.search}`;
}

async function readTokenResponse(response: Response): Promise<SkylightTokens> {
  const text = await response.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Skylight token request failed (HTTP ${response.status})`);
  }
  if (!response.ok) {
    throw new Error(`Skylight token request failed (HTTP ${response.status})`);
  }

  const record = json as { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown };
  if (typeof record.access_token !== 'string' || record.access_token.length === 0) {
    throw new Error('Skylight token response did not include an access_token');
  }

  const expiresInSec = typeof record.expires_in === 'number' ? record.expires_in : 86_400;
  return {
    accessToken: record.access_token,
    refreshToken: typeof record.refresh_token === 'string' ? record.refresh_token : '',
    expiresInMs: expiresInSec * 1000,
  };
}

export async function refreshAccessToken(
  refreshToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<SkylightTokens> {
  const response = await fetchImpl(`${SKYLIGHT_ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: OAUTH_CLIENT_ID,
    }),
  });
  return readTokenResponse(response);
}

export async function loginWithPassword(options: {
  email: string;
  password: string;
  fetchImpl?: typeof fetch;
}): Promise<SkylightTokens> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const jar = new CookieJar();

  const buildHeaders = (extra: Record<string, string> = {}): Record<string, string> => {
    const cookie = jar.header();
    return {
      'User-Agent': LOGIN_USER_AGENT,
      ...(cookie ? { Cookie: cookie } : {}),
      ...extra,
    };
  };

  const loginPageUrl = `${SKYLIGHT_ORIGIN}/auth/session/new`;
  const loginPage = await fetchImpl(loginPageUrl, { redirect: 'manual', headers: buildHeaders() });
  jar.absorb(loginPage.headers);
  const html = await loginPage.text();
  const authenticityToken = extractAuthenticityToken(html);
  if (!loginPage.ok || !authenticityToken) {
    throw new Error(
      `Skylight login failed: the login page did not include a form token (HTTP ${loginPage.status}).`
    );
  }

  const sessionUrl = `${SKYLIGHT_ORIGIN}/auth/session`;
  const session = await fetchImpl(sessionUrl, {
    method: 'POST',
    redirect: 'manual',
    headers: buildHeaders({
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: SKYLIGHT_ORIGIN,
      Referer: loginPageUrl,
    }),
    body: new URLSearchParams({
      authenticity_token: authenticityToken,
      email: options.email,
      password: options.password,
    }),
  });
  jar.absorb(session.headers);

  const sessionPath = redirectPath(session, sessionUrl);
  if (sessionPath?.startsWith('/auth/session/new')) {
    throw new Error('Skylight login failed. Check SKYLIGHT_EMAIL and SKYLIGHT_PASSWORD.');
  }
  if (sessionPath === '/auth/session/success' || sessionPath?.startsWith('/auth/session/success?')) {
    return finishLogin(fetchImpl, jar, buildHeaders);
  }
  if (sessionPath?.startsWith('/auth/mfa_challenge')) {
    const location = session.headers.get('location');
    if (!location) throw new Error('Skylight login failed: verification redirect had no location');
    const submit = await openVerification(fetchImpl, jar, buildHeaders, new URL(location, sessionUrl).href);
    throw new VerificationCodeRequiredError(submit);
  }

  if (sessionPath === null && session.status === 200) {
    const body = await session.text();
    if (/name\s*=\s*["']password["']/i.test(body)) {
      throw new Error('Skylight login failed. Check SKYLIGHT_EMAIL and SKYLIGHT_PASSWORD.');
    }
  }

  throw new Error(
    `Skylight login did not finish after the password step (HTTP ${session.status}). ` +
      'The sign-in page may have added a step this service does not handle.'
  );
}

async function openVerification(
  fetchImpl: typeof fetch,
  jar: CookieJar,
  buildHeaders: (extra?: Record<string, string>) => Record<string, string>,
  startUrl: string
): Promise<(code: string) => Promise<SkylightTokens>> {
  let formToken = await loadVerificationForm(fetchImpl, jar, buildHeaders, startUrl);

  return async (code: string) => {
    const trimmed = code.replace(/\s+/g, '');
    if (!/^\d{6}$/.test(trimmed)) {
      throw new InvalidVerificationCodeError();
    }

    const response = await fetchImpl(`${SKYLIGHT_ORIGIN}/auth/mfa_challenge`, {
      method: 'POST',
      redirect: 'manual',
      headers: buildHeaders({
        'Content-Type': 'application/x-www-form-urlencoded',
        Origin: SKYLIGHT_ORIGIN,
        Referer: `${SKYLIGHT_ORIGIN}/auth/mfa_challenge/new`,
      }),
      body: new URLSearchParams({ authenticity_token: formToken, code: trimmed }),
    });
    jar.absorb(response.headers);

    const path = redirectPath(response, `${SKYLIGHT_ORIGIN}/auth/mfa_challenge`);
    if (path === '/auth/session/success' || path?.startsWith('/auth/session/success?')) {
      return finishLogin(fetchImpl, jar, buildHeaders);
    }
    if (path?.startsWith('/auth/mfa_challenge')) {
      formToken = await loadVerificationForm(fetchImpl, jar, buildHeaders, new URL(path, SKYLIGHT_ORIGIN).href);
      throw new InvalidVerificationCodeError();
    }
    throw new Error(`Skylight did not accept the login code (HTTP ${response.status}).`);
  };
}

async function loadVerificationForm(
  fetchImpl: typeof fetch,
  jar: CookieJar,
  buildHeaders: (extra?: Record<string, string>) => Record<string, string>,
  url: string
): Promise<string> {
  let next = url;
  for (let hop = 0; hop < 4; hop++) {
    const response = await fetchImpl(next, { redirect: 'manual', headers: buildHeaders() });
    jar.absorb(response.headers);
    const path = redirectPath(response, next);
    if (path === null) {
      const html = await response.text();
      const token = extractAuthenticityToken(html);
      if (!token) {
        throw new Error(`Skylight login code form did not include a form token (HTTP ${response.status}).`);
      }
      return token;
    }
    const location = response.headers.get('location');
    if (!location) throw new Error('Skylight login failed: verification redirect had no location');
    next = new URL(location, next).href;
  }
  throw new Error('Skylight login failed: too many redirects loading the verification form.');
}

async function finishLogin(
  fetchImpl: typeof fetch,
  jar: CookieJar,
  buildHeaders: (extra?: Record<string, string>) => Record<string, string>
): Promise<SkylightTokens> {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  let nextUrl: string =
    `${SKYLIGHT_ORIGIN}/oauth/authorize?client_id=${OAUTH_CLIENT_ID}` +
    `&response_type=code&scope=${encodeURIComponent(OAUTH_SCOPE)}` +
    `&redirect_uri=${encodeURIComponent(OAUTH_REDIRECT_URI)}` +
    `&code_challenge=${challenge}&code_challenge_method=S256`;

  let code: string | null = null;
  let lastStatus = 0;
  for (let hop = 0; hop < 4; hop++) {
    const requestUrl: string = nextUrl;
    const response: Response = await fetchImpl(requestUrl, { redirect: 'manual', headers: buildHeaders() });
    jar.absorb(response.headers);
    lastStatus = response.status;
    const location: string | null = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) break;

    const destination: URL = new URL(location, requestUrl);
    const callback = new URL(OAUTH_REDIRECT_URI);
    if (destination.origin === callback.origin && destination.pathname === callback.pathname) {
      code = destination.searchParams.get('code');
      break;
    }
    if (destination.origin !== new URL(SKYLIGHT_ORIGIN).origin || destination.username || destination.password) {
      throw new Error('Skylight login failed: unsafe authorization redirect');
    }
    nextUrl = destination.href;
  }

  if (!code) {
    throw new Error(
      `Skylight login failed: no authorization code was returned (HTTP ${lastStatus}). ` +
        'The OAuth sign-in steps may have changed.'
    );
  }

  const response = await fetchImpl(`${SKYLIGHT_ORIGIN}/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: OAUTH_CLIENT_ID,
      scope: OAUTH_SCOPE,
      redirect_uri: OAUTH_REDIRECT_URI,
      code,
      code_verifier: verifier,
      skylight_api_client_device_fingerprint: randomUUID(),
      ...DEVICE_PARAMS,
    }),
  });
  return readTokenResponse(response);
}
