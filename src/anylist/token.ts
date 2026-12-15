// Reads the account id from an AnyList access token.
//
// anylist 0.8.6 sends `userId` on every list and meal write, but never sets
// `uid` itself. Recipe and meal writes then fail to persist. The token is a
// JWT whose `sub` claim is that id. We do not verify the signature: the token
// came from AnyList's own login response.

export function userIdFromAccessToken(token: unknown): string | undefined {
  if (typeof token !== 'string') return undefined;
  const payload = token.split('.')[1];
  if (!payload) return undefined;

  try {
    const json = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { sub?: unknown };
    return typeof json.sub === 'string' && json.sub.length > 0 ? json.sub : undefined;
  } catch {
    return undefined;
  }
}
