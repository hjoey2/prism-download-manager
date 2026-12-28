import type { ClipRange } from './protocol';

/**
 * Parse a user-typed clip timestamp into seconds.
 * Accepts seconds (`83`, `83.5`), `mm:ss` (`1:23`, `90:00`), or `hh:mm:ss` (`1:02:03.5`).
 * Minutes and seconds after a colon must be strictly below 60.
 */
export function parseTime(input: string): number | null {
  const s = input.trim();
  if (!s) return null;
  const parts = s.split(':');
  if (parts.length > 3) return null;
  let total = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    const last = i + 1 === parts.length;
    if (!part) return null;
    if (!/^\d+(?:\.\d+)?$/.test(part)) return null;
    if (!last && part.includes('.')) return null;
    const v = Number(part);
    if (!Number.isFinite(v) || v < 0) return null;
    if (i > 0 && v >= 60) return null;
    total = total * 60 + v;
  }
  return Number.isFinite(total) ? total : null;
}

/** Format seconds as `m:ss` or `h:mm:ss`. */
export function formatTime(seconds: number): string {
  const t = Math.max(0, Math.round(seconds));
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const s = t % 60;
  const ss = String(s).padStart(2, '0');
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  return `${m}:${ss}`;
}

export type ClipValidation =
  | { ok: true; clip?: ClipRange }
  | { ok: false; error: string };

/**
 * Validate optional clip inputs against `0 <= start < end <= duration` (when duration is known).
 * Empty start and end mean "no clip" (download the full video).
 */
export function validateClip(
  startRaw: string,
  endRaw: string,
  exact: boolean,
  duration?: number,
): ClipValidation {
  const sTrim = startRaw.trim();
  const eTrim = endRaw.trim();
  if (!sTrim && !eTrim) return { ok: true };
  if (!sTrim || !eTrim) return { ok: false, error: 'Enter both start and end times' };
  const start = parseTime(sTrim);
  const end = parseTime(eTrim);
  if (start === null || end === null) {
    return { ok: false, error: 'Use seconds, mm:ss, or hh:mm:ss' };
  }
  if (start < 0 || end <= start) {
    return { ok: false, error: 'Start must be >= 0 and less than end' };
  }
  if (duration !== undefined && Number.isFinite(duration) && duration > 0 && end > duration + 1e-6) {
    return { ok: false, error: `End exceeds duration (${formatTime(duration)})` };
  }
  return { ok: true, clip: exact ? { start, end, exact: true } : { start, end } };
}

/** True when the connected Prism app advertises clip download support. */
export function appSupportsClip(capabilities?: readonly string[]): boolean {
  return Array.isArray(capabilities) && capabilities.includes('clip');
}
