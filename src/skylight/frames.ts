// Picks which household frame to sync.
//
// GET /api/frames lists them after login, so a traffic proxy is not required.
// One frame can be selected automatically. More than one needs SKYLIGHT_FRAME_ID.

export interface SkylightFrame {
  id: string;
  name: string | null;
}

export function formatFrame(frame: SkylightFrame): string {
  return frame.name ? `${frame.id} (${frame.name})` : frame.id;
}

export function chooseFrame(frames: SkylightFrame[], requestedId: string): SkylightFrame {
  if (frames.length === 0) {
    throw new Error('No Skylight frames found on this account.');
  }

  const requested = requestedId.trim();
  if (requested) {
    const match = frames.find((frame) => frame.id === requested);
    if (!match) {
      const available = frames.map(formatFrame).join(', ');
      throw new Error(
        `SKYLIGHT_FRAME_ID "${requested}" is not on this account. Available frames: ${available}`
      );
    }
    return match;
  }

  if (frames.length === 1) return frames[0];

  const available = frames.map(formatFrame).join(', ');
  throw new Error(
    `This account has more than one Skylight frame. Set SKYLIGHT_FRAME_ID to one of: ${available}`
  );
}
