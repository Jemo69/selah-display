import { beforeEach, describe, expect, it } from 'vitest';
import {
  OBS_DOCK_PIN_LENGTH,
  __resetObsDockPairingForTests,
  getObsDockPairingSnapshot,
  issueObsDockPin,
  isObsDockPinShapeValid,
  normalizeObsDockPin,
  verifyObsDockPin,
} from '../server/auth/obsDockPairing.js';

describe('OBS dock PIN pairing', () => {
  beforeEach(() => __resetObsDockPairingForTests());

  it('issues a shaped PIN and consumes it on the first verify', () => {
    const issued = issueObsDockPin({ deviceLabel: 'obs' });
    expect(issued.pin).toHaveLength(OBS_DOCK_PIN_LENGTH);
    expect(isObsDockPinShapeValid(issued.pin)).toBe(true);
    expect(getObsDockPairingSnapshot().activePins).toBe(1);

    const first = verifyObsDockPin(issued.pin, { ip: '127.0.0.1', deviceId: 'dev-1' });
    expect(first).toMatchObject({ ok: true, pinId: issued.pinId });

    // A PIN is single-use: replaying it must fail.
    const replay = verifyObsDockPin(issued.pin, { ip: '127.0.0.1', deviceId: 'dev-2' });
    expect(replay.ok).toBe(false);
    expect(replay.error).toMatch(/Invalid or expired/);
  });

  it('rejects a malformed PIN without matching any issued PIN', () => {
    issueObsDockPin();
    const result = verifyObsDockPin('12', { ip: '127.0.0.1', deviceId: 'dev-3' });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Invalid or expired/);
  });

  it('normalizes spaces and dashes', () => {
    expect(normalizeObsDockPin(' 123 456 ')).toBe('123456');
    expect(normalizeObsDockPin('123-456')).toBe('123456');
  });
});
