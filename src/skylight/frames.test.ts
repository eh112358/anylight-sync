import assert from 'node:assert/strict';
import test from 'node:test';
import { chooseFrame, type SkylightFrame } from './frames.js';

const frames: SkylightFrame[] = [
  { id: '111', name: 'Kitchen' },
  { id: '222', name: 'Office' },
];

test('chooseFrame uses the only frame when no id was configured', () => {
  assert.deepEqual(chooseFrame([{ id: '111', name: 'Kitchen' }], ''), { id: '111', name: 'Kitchen' });
});

test('chooseFrame requires an id when the account has several frames', () => {
  assert.throws(() => chooseFrame(frames, ''), /SKYLIGHT_FRAME_ID/);
  assert.deepEqual(chooseFrame(frames, '222'), { id: '222', name: 'Office' });
});

test('chooseFrame rejects an id that is not on the account', () => {
  assert.throws(() => chooseFrame(frames, '999'), /999/);
  assert.throws(() => chooseFrame([], ''), /No Skylight frames/);
});
