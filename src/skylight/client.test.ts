import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SKYLIGHT_API_VERSION, SKYLIGHT_ORIGIN } from './auth.js';
import { SkylightClient } from './client.js';

test('API calls use a Bearer token and the current Skylight API version', async () => {
  let apiAuthorization = '';
  let apiVersion = '';

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith('/auth/session/new')) {
      return new Response('<input type="hidden" name="authenticity_token" value="form-token" />', { status: 200 });
    }
    if (url.endsWith('/auth/session')) {
      return new Response(null, { status: 302, headers: { location: `${SKYLIGHT_ORIGIN}/auth/session/success` } });
    }
    if (url.includes('/oauth/authorize')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://ourskylight.com/welcome?code=auth-code' },
      });
    }
    if (url.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 }), {
        status: 200,
      });
    }
    if (url.endsWith('/api/frames')) {
      apiAuthorization = headers.get('authorization') ?? '';
      apiVersion = headers.get('skylight-api-version') ?? '';
      assert.equal(url.includes('/api/sessions'), false);
      return new Response(JSON.stringify({
        data: [{ id: '5455113', type: 'frame', attributes: { name: 'Kitchen' } }],
      }), { status: 200 });
    }
    return new Response(`unexpected ${url}`, { status: 500 });
  };

  const client = new SkylightClient('person@example.com', 'secret', '', { fetchImpl });
  await client.login();
  const frames = await client.listFrames();

  assert.equal(apiAuthorization, 'Bearer access-1');
  assert.equal(apiVersion, SKYLIGHT_API_VERSION);
  assert.deepEqual(frames, [{ id: '5455113', name: 'Kitchen' }]);
});

test('login waits for an emailed code file and keeps the wait callback running', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anylight-login-code-'));
  const loginCodePath = join(dir, 'skylight-login-code');
  let waitingCalls = 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/auth/session/new')) {
      return new Response('<input type="hidden" name="authenticity_token" value="form-token" />', { status: 200 });
    }
    if (url.endsWith('/auth/session')) {
      return new Response(null, {
        status: 302,
        headers: { location: `${SKYLIGHT_ORIGIN}/auth/mfa_challenge/start` },
      });
    }
    if (url.includes('/auth/mfa_challenge/start') || url.endsWith('/auth/mfa_challenge/new')) {
      return new Response('<input type="hidden" name="authenticity_token" value="mfa-token" />', { status: 200 });
    }
    if (url.endsWith('/auth/mfa_challenge') && (init?.method ?? 'GET') === 'POST') {
      return new Response(null, {
        status: 302,
        headers: { location: `${SKYLIGHT_ORIGIN}/auth/session/success` },
      });
    }
    if (url.includes('/oauth/authorize')) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://ourskylight.com/welcome?code=auth-code' },
      });
    }
    if (url.endsWith('/oauth/token')) {
      return new Response(JSON.stringify({ access_token: 'access-mfa', refresh_token: 'refresh-mfa', expires_in: 3600 }), {
        status: 200,
      });
    }
    return new Response(`unexpected ${url}`, { status: 500 });
  };

  const client = new SkylightClient('person@example.com', 'secret', '', {
    fetchImpl,
    loginCodePath,
    loginCodeWaitMs: 2_000,
    loginCodePollMs: 20,
    onWaitingForLoginCode: () => {
      waitingCalls += 1;
      if (waitingCalls === 2) writeFileSync(loginCodePath, '123456\n');
    },
  });

  try {
    await client.login();
    assert.ok(waitingCalls >= 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
