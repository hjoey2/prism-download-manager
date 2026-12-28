import { describe, expect, it } from 'vitest';
import { appSupportsClip, formatTime, parseTime, validateClip } from '../src/shared/clip';

describe('clip time parsing', () => {
  it('parses seconds, mm:ss, hh:mm:ss, and fractional seconds', () => {
    expect(parseTime('0')).toBe(0);
    expect(parseTime('83')).toBe(83);
    expect(parseTime('12.5')).toBe(12.5);
    expect(parseTime('1:23')).toBe(83);
    expect(parseTime('01:23')).toBe(83);
    expect(parseTime('90:00')).toBe(5400);
    expect(parseTime(' 1:02:03 ')).toBe(3723);
    expect(parseTime('1:02:03.25')).toBe(3723.25);
    expect(parseTime('0:00')).toBe(0);
  });

  it('rejects malformed or out-of-range clock strings', () => {
    for (const bad of ['', ' ', '1:', ':23', '1:60', '1:75', '1:2:3:4', '-5', '1,5', '1.2:00', '1:23.', 'abc', '1m23s']) {
      expect(parseTime(bad), bad).toBeNull();
    }
  });

  it('formats seconds as m:ss or h:mm:ss', () => {
    expect(formatTime(0)).toBe('0:00');
    expect(formatTime(83)).toBe('1:23');
    expect(formatTime(3723)).toBe('1:02:03');
    expect(formatTime(-5)).toBe('0:00');
  });
});

describe('validateClip', () => {
  it('allows empty start and end (full video)', () => {
    expect(validateClip('', '', false)).toEqual({ ok: true });
    expect(validateClip('  ', '', true, 120)).toEqual({ ok: true });
  });

  it('rejects partial, reversed, invalid, or over-duration ranges', () => {
    expect(validateClip('10', '', false).ok).toBe(false);
    expect(validateClip('', '20', false).ok).toBe(false);
    expect(validateClip('abc', '20', false).ok).toBe(false);
    expect(validateClip('20', '20', false).ok).toBe(false);
    expect(validateClip('30', '10', false).ok).toBe(false);
    expect(validateClip('0:10', '2:00', false, 90).ok).toBe(false);
  });

  it('returns valid ClipRange with optional exact flag', () => {
    expect(validateClip('1:23', '2:45', false, 200)).toEqual({
      ok: true,
      clip: { start: 83, end: 165 },
    });
    expect(validateClip('0', '10.5', true, 10.5)).toEqual({
      ok: true,
      clip: { start: 0, end: 10.5, exact: true },
    });
  });
});

describe('appSupportsClip', () => {
  it('checks the optional capabilities array', () => {
    expect(appSupportsClip(undefined)).toBe(false);
    expect(appSupportsClip([])).toBe(false);
    expect(appSupportsClip(['other'])).toBe(false);
    expect(appSupportsClip(['clip'])).toBe(true);
    expect(appSupportsClip(['foo', 'clip'])).toBe(true);
  });
});
