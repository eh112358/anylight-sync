import assert from 'node:assert/strict';
import test from 'node:test';
import { userIdFromAccessToken } from './token.js';

function jwt(payload: unknown): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `header.${body}.signature`;
}

test('userIdFromAccessToken reads the sub claim', () => {
  assert.equal(userIdFromAccessToken(jwt({ sub: 'user-123' })), 'user-123');
});

test('userIdFromAccessToken ignores tokens without a subject', () => {
  assert.equal(userIdFromAccessToken(jwt({ email: 'a@b.c' })), undefined);
  assert.equal(userIdFromAccessToken('not-a-jwt'), undefined);
  assert.equal(userIdFromAccessToken(undefined), undefined);
});
