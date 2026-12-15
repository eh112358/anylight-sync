// Prints the Skylight frames on an account.
//
// Usage (from the repo, with .env filled in):
//   npm run list-frames
//
// The service also prints this list when it starts. Use that log line if you
// would rather not run Node on the NAS.

import { SkylightClient, describeFrames } from '../skylight/client.js';
import { loadDotEnv } from '../utils/dotenv.js';

async function main(): Promise<void> {
  loadDotEnv();

  const email = process.env['SKYLIGHT_EMAIL'];
  const password = process.env['SKYLIGHT_PASSWORD'];
  if (!email || !password) {
    console.error('Set SKYLIGHT_EMAIL and SKYLIGHT_PASSWORD in .env or the environment.');
    process.exit(1);
  }

  const client = new SkylightClient(email, password, '', {
    tokenPath: '.skylight-tokens.json',
    loginCodePath: '.skylight-login-code',
  });
  await client.login();
  const frames = await client.listFrames();

  if (frames.length === 0) {
    console.error('No Skylight frames found on this account.');
    process.exit(1);
  }

  console.log('Set SKYLIGHT_FRAME_ID to one of these ids:');
  for (const frame of frames) {
    console.log(describeFrames([frame]));
  }
  if (frames.length === 1) {
    console.log('This account has one frame. You can leave SKYLIGHT_FRAME_ID blank and the service will use it.');
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
