import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  extractAuthenticityToken,
  loginWithPassword,
  SKYLIGHT_ORIGIN,
  VerificationCodeRequiredError,
} from './auth.js';

const LOGIN_HTML = `
  <html><head>
    <meta name="csrf-token" content="meta-token" />
  </head><body>
    <input type="hidden" name="authenticity_token" value="form-token" />
  </body></html>
`;

test('extractAuthenticityToken prefers the login form token', () => {
  assert.equal(extractAuthenticityToken(LOGIN_HTML), 'form-token');
  assert.equal(
    extractAuthenticityToken('<meta content="only-meta" name="csrf-token">'),
    'only-meta'
  );
});

test('loginWithPassword completes the OAuth code flow and never calls /api/sessions', async () => {
  const calls: Array<{ url: string; method: string; headers: Headers; body?: string }> = [];

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string'
      ? init.body
      : init?.body instanceof URLSearchParams
        ? init.body.toString()
        : undefined;
    calls.push({ url, method, headers, body });
    assert.equal(url.includes('/api/sessions'), false);

    if (url.endsWith('/auth/session/new')) {
      const responseHeaders = new Headers({ 'Content-Type': 'text/html' });
      responseHeaders.append('set-cookie', '_skylight_cloud_session=session-cookie; path=/; HttpOnly');
      return new Response(LOGIN_HTML, { status: 200, headers: responseHeaders });
    }

    if (url.endsWith('/auth/session')) {
      assert.match(headers.get('cookie') ?? '', /_skylight_cloud_session=session-cookie/);
      const params = new URLSearchParams(body);
      assert.equal(params.get('authenticity_token'), 'form-token');
      assert.equal(params.get('email'), 'person@example.com');
      return new Response(null, {
        status: 302,
        headers: { location: `${SKYLIGHT_ORIGIN}/auth/session/success` },
      });
    }

    if (url.includes('/oauth/authorize')) {
      const authorize = new URL(url);
      assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
      assert.equal(authorize.searchParams.get('client_id'), 'skylight-mobile');
      return new Response(null, {
        status: 302,
        headers: { location: `https://ourskylight.com/welcome?code=auth-code&state=ignored` },
      });
    }

    if (url.endsWith('/oauth/token')) {
      const params = new URLSearchParams(body);
      assert.equal(params.get('grant_type'), 'authorization_code');
      assert.equal(params.get('code'), 'auth-code');
      const verifier = params.get('code_verifier') ?? '';
      const expected = createHash('sha256').update(verifier).digest('base64url');
      assert.equal(new URL(calls.find((call) => call.url.includes('/oauth/authorize'))!.url).searchParams.get('code_challenge'), expected);
      return new Response(JSON.stringify({
        access_token: 'access-1',
        refresh_token: 'refresh-1',
        expires_in: 3600,
        token_type: 'Bearer',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    return new Response('unexpected', { status: 500 });
  };

  const tokens = await loginWithPassword({
    email: 'person@example.com',
    password: 'secret',
    fetchImpl,
  });

  assert.deepEqual(tokens, {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expiresInMs: 3_600_000,
  });
  assert.deepEqual(calls.map((call) => new URL(call.url).pathname), [
    '/auth/session/new',
    '/auth/session',
    '/oauth/authorize',
    '/oauth/token',
  ]);
});

test('loginWithPassword reports an emailed code instead of treating it as success', async () => {
  const fetchImpl: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/auth/session/new')) {
      return new Response(LOGIN_HTML, { status: 200 });
    }
    if (url.endsWith('/auth/session')) {
      return new Response(null, {
        status: 302,
        headers: { location: `${SKYLIGHT_ORIGIN}/auth/mfa_challenge/start` },
      });
    }
    if (url.includes('/auth/mfa_challenge')) {
      return new Response('<input type="hidden" name="authenticity_token" value="mfa-token" />', {
        status: 200,
      });
    }
    return new Response('unexpected', { status: 500 });
  };

  await assert.rejects(
    () => loginWithPassword({ email: 'person@example.com', password: 'secret', fetchImpl }),
    (error: unknown) => error instanceof VerificationCodeRequiredError
  );
});
