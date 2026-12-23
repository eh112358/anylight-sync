import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SKYLIGHT_API_VERSION, SKYLIGHT_ORIGIN } from './auth.js';
import { parseRetryAfterMs, SkylightClient } from './client.js';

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

function loginFetch(handler: (url: string, init?: RequestInit) => Promise<Response> | Response): typeof fetch {
  return async (input, init) => {
    const url = String(input);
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
    return handler(url, init);
  };
}

test('parseRetryAfterMs reads seconds and caps long waits', () => {
  assert.equal(parseRetryAfterMs('2'), 2000);
  assert.equal(parseRetryAfterMs('120'), 60_000);
  assert.equal(parseRetryAfterMs(null), undefined);
});

test('POST does not retry a network failure that may have created the item', async () => {
  let posts = 0;
  const client = new SkylightClient('person@example.com', 'secret', 'frame-1', {
    fetchImpl: loginFetch(async (url, init) => {
      if ((init?.method ?? 'GET') === 'POST' && url.includes('/list_items')) {
        posts += 1;
        throw new Error('socket hang up');
      }
      return new Response('unexpected', { status: 500 });
    }),
  });
  await client.login();
  await assert.rejects(() => client.post('/api/frames/{frameId}/lists/1/list_items', { label: 'Milk' }), /socket hang up/);
  assert.equal(posts, 1);
});

test('POST retries a 429 and honors Retry-After', async () => {
  let posts = 0;
  const client = new SkylightClient('person@example.com', 'secret', 'frame-1', {
    fetchImpl: loginFetch(async (url, init) => {
      if ((init?.method ?? 'GET') === 'POST' && url.includes('/list_items')) {
        posts += 1;
        if (posts === 1) {
          return new Response('slow down', { status: 429, headers: { 'Retry-After': '0' } });
        }
        return new Response(JSON.stringify({ data: { id: 'si-1' } }), { status: 200 });
      }
      return new Response('unexpected', { status: 500 });
    }),
  });
  await client.login();
  const created = await client.post<{ data: { id: string } }>(
    '/api/frames/{frameId}/lists/1/list_items',
    { label: 'Milk' }
  );
  assert.equal(created.data.id, 'si-1');
  assert.equal(posts, 2);
});

test('GET does not retry a 404', async () => {
  let gets = 0;
  const client = new SkylightClient('person@example.com', 'secret', 'frame-1', {
    fetchImpl: loginFetch(async (url) => {
      if (url.includes('/lists')) {
        gets += 1;
        return new Response('missing', { status: 404 });
      }
      return new Response('unexpected', { status: 500 });
    }),
  });
  await client.login();
  await assert.rejects(() => client.get('/api/frames/{frameId}/lists'), /404/);
  assert.equal(gets, 1);
});
