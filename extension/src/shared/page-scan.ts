import type { StreamKind } from './protocol';

export type PageItemKind = 'image' | 'video';
export type PageItemSource = 'sniffed' | 'dom' | 'site';

export interface PageMediaItem {
  key: string;
  url: string;
  kind: PageItemKind;
  source: PageItemSource;
  streamKind?: StreamKind;
  name: string;
  thumbnail?: string;
  text?: string;
  mime?: string;
  size?: number;
  quality?: string;
  headers?: Record<string, string>;
  frameUrl?: string;
}

export interface PageScanResult {
  pageUrl: string;
  title: string;
  items: PageMediaItem[];
  frames: number;
  deepScan?: {
    steps: number;
    stopped: boolean;
    limitReached: boolean;
  };
}

export type VideoFormatChoice = 'best' | 'mp4' | 'mkv' | 'webm' | 'mp3';
export type VideoQualityChoice = 0 | 2160 | 1440 | 1080 | 720 | 480 | 360;

export const DEEP_SCAN_DEFAULTS = {
  maxSteps: 20,
  stepDelayMs: 550,
  maxDurationMs: 25_000,
} as const;

/** Normalized key for de-duplicating page images and videos. */
export function canonicalPageMediaUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    for (const p of ['range', 'bytes', 'rn', 'rbuf', 'bytestart', 'byteend', '_']) {
      u.searchParams.delete(p);
    }
    return u.toString();
  } catch {
    return url.trim();
  }
}

/** Pick the highest-resolution candidate URL from an HTML `srcset` attribute. */
export function largestFromSrcset(srcset: string | null | undefined): string | null {
  if (!srcset) return null;
  let best: string | null = null;
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const u = tokens[0];
    if (!u) continue;
    const desc = tokens[1] ?? '';
    const num = parseFloat(desc);
    const score = Number.isFinite(num) ? (desc.endsWith('x') ? num * 1000 : num) : 0;
    if (score > bestScore) {
      bestScore = score;
      best = u;
    }
  }
  return best;
}

const SOURCE_RANK: Record<PageItemSource, number> = {
  sniffed: 3,
  site: 2,
  dom: 1,
};

/**
 * De-duplicate page media items by canonical URL while preserving the richest metadata
 * (size, headers, thumbnail, quality, MIME, streamKind, text).
 */
export function dedupePageItems(items: PageMediaItem[]): PageMediaItem[] {
  const byKey = new Map<string, PageMediaItem>();
  const order: string[] = [];

  for (const raw of items) {
    const key = canonicalPageMediaUrl(raw.url);
    const item: PageMediaItem = { ...raw, key };
    const prev = byKey.get(key);
    if (!prev) {
      byKey.set(key, item);
      order.push(key);
      continue;
    }
    const preferNew =
      SOURCE_RANK[item.source] > SOURCE_RANK[prev.source] ||
      (SOURCE_RANK[item.source] === SOURCE_RANK[prev.source] &&
        (item.streamKind === 'hls' || item.streamKind === 'dash') &&
        prev.streamKind !== 'hls' &&
        prev.streamKind !== 'dash');
    const primary = preferNew ? item : prev;
    const secondary = preferNew ? prev : item;
    byKey.set(key, {
      ...primary,
      name: primary.name || secondary.name,
      thumbnail: primary.thumbnail ?? secondary.thumbnail,
      text: primary.text ?? secondary.text,
      mime: primary.mime ?? secondary.mime,
      size: Math.max(primary.size ?? 0, secondary.size ?? 0) || undefined,
      quality: primary.quality ?? secondary.quality,
      headers: primary.headers ?? secondary.headers,
      frameUrl: primary.frameUrl ?? secondary.frameUrl,
      streamKind: primary.streamKind ?? secondary.streamKind,
    });
  }

  return order.map((k) => byKey.get(k)!);
}

/** Suggest a folder label from the page title or hostname (the app sanitizes authoritatively). */
export function pageFolderLabel(title: string | undefined, pageUrl: string): string {
  const trimmed = (title ?? '').replace(/\s+/g, ' ').trim();
  if (trimmed) return trimmed.slice(0, 80);
  try {
    return new URL(pageUrl).hostname || 'page';
  } catch {
    return 'page';
  }
}
