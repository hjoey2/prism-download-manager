/**
 * "Download all links / images / videos / selection links" — collects URLs in
 * every frame with `scripting.executeScript` and sends one `batch` message.
 */
import { api } from '../shared/api';
import {
  DEEP_SCAN_DEFAULTS,
  type PageMediaItem,
  type PageScanResult,
  type VideoFormatChoice,
  type VideoQualityChoice,
  dedupePageItems,
  pageFolderLabel,
} from '../shared/page-scan';
import type { BatchItem, BatchKind, BatchRequest, VideoRequest } from '../shared/protocol';
import { filenameFromUrl, isVideoSite } from '../shared/rules';
import { actionTimeout, cookieCache, tabInfo, userAgent } from './context';
import { native } from './native';
import { getTabMedia } from './sniffer';
import { getState } from './state';

export interface CollectedItem {
  url: string;
  kind: 'link' | 'image' | 'video' | 'audio';
  text?: string;
}

export interface CollectResult {
  pageUrl: string;
  title: string;
  items: CollectedItem[];
}

/**
 * Runs inside the page (serialized by executeScript): must be self-contained.
 */
export function collectInPage(mode: BatchKind): CollectResult {
  const out: CollectedItem[] = [];
  const seen = new Set<string>();
  const add = (raw: string | null | undefined, kind: CollectedItem['kind'], text?: string | null) => {
    if (!raw) return;
    let abs: string;
    try {
      abs = new URL(raw, document.baseURI).href;
    } catch {
      return;
    }
    if (!/^(https?|ftp):/i.test(abs)) return;
    abs = abs.replace(/#.*$/, '');
    if (seen.has(abs)) return;
    seen.add(abs);
    const t = (text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
    out.push(t ? { url: abs, kind, text: t } : { url: abs, kind });
  };
  const largestFromSrcset = (srcset: string | null): string | null => {
    if (!srcset) return null;
    let best: string | null = null;
    let bestW = -1;
    for (const part of srcset.split(',')) {
      const [u, d] = part.trim().split(/\s+/);
      if (!u) continue;
      const w = d ? parseFloat(d) * (d.endsWith('x') ? 1000 : 1) : 0;
      if (w > bestW) {
        bestW = w;
        best = u;
      }
    }
    return best;
  };
  const videoExt = /\.(mp4|m4v|webm|mkv|mov|avi|wmv|flv|ogv|3gp|m3u8|mpd)(\?|$)/i;
  const audioExt = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|wma)(\?|$)/i;
  const imageExt = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?|ico|heic)(\?|$)/i;

  if (mode === 'links' || mode === 'selection') {
    const sel = window.getSelection();
    const ranges: Range[] = [];
    if (mode === 'selection' && sel) for (let i = 0; i < sel.rangeCount; i++) ranges.push(sel.getRangeAt(i));
    const inSelection = (n: Node) => ranges.some((r) => r.intersectsNode(n));
    document.querySelectorAll<HTMLAnchorElement | HTMLAreaElement>('a[href], area[href]').forEach((a) => {
      if (mode === 'selection' && !inSelection(a)) return;
      add(a.href, 'link', a.textContent || a.getAttribute('title'));
    });
    if (mode === 'selection' && sel) {
      // Plain-text URLs inside the selection.
      for (const m of sel.toString().matchAll(/\b(?:https?|ftp):\/\/[^\s<>"'()]+/gi)) add(m[0].replace(/[.,;:!?]+$/, ''), 'link');
    }
  }
  if (mode === 'images') {
    document.querySelectorAll('img').forEach((img) => {
      add(largestFromSrcset(img.getAttribute('srcset')) || img.currentSrc || img.src || img.getAttribute('data-src'), 'image', img.alt);
      if (img.currentSrc && img.currentSrc !== img.src) add(img.src, 'image', img.alt);
    });
    document.querySelectorAll('picture source[srcset]').forEach((s) => add(largestFromSrcset(s.getAttribute('srcset')), 'image'));
    document.querySelectorAll<HTMLInputElement>('input[type=image][src]').forEach((i) => add(i.src, 'image', i.alt));
    document.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
      if (imageExt.test(a.pathname)) add(a.href, 'image', a.textContent);
    });
  }
  if (mode === 'videos') {
    document.querySelectorAll<HTMLMediaElement>('video, audio').forEach((m) => {
      const kind = m.tagName === 'AUDIO' ? 'audio' : 'video';
      if (m.currentSrc && !m.currentSrc.startsWith('blob:')) add(m.currentSrc, kind, document.title);
      if (m.getAttribute('src')) add(m.getAttribute('src'), kind, document.title);
      m.querySelectorAll('source[src]').forEach((s) => add(s.getAttribute('src'), kind, document.title));
    });
    document.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
      if (videoExt.test(a.pathname)) add(a.href, 'video', a.textContent);
      else if (audioExt.test(a.pathname)) add(a.href, 'audio', a.textContent);
    });
    document.querySelectorAll<HTMLEmbedElement | HTMLObjectElement>('embed[src], object[data]').forEach((e) => {
      const u = e.getAttribute('src') ?? e.getAttribute('data');
      if (u && videoExt.test(u)) add(u, 'video');
    });
  }
  return { pageUrl: location.href, title: document.title, items: out };
}

/** Collects in the tab (all frames, or one frame) and merges the results. */
export async function collectFromTab(tabId: number, mode: BatchKind, frameId?: number): Promise<CollectResult & { frames: number }> {
  const target: chrome.scripting.InjectionTarget = frameId !== undefined ? { tabId, frameIds: [frameId] } : { tabId, allFrames: true };
  const results = await api.scripting.executeScript({ target, func: collectInPage, args: [mode] });
  const tab = await tabInfo(tabId);
  const merged: CollectResult = { pageUrl: tab?.url ?? '', title: tab?.title ?? '', items: [] };
  const seen = new Set<string>();
  let frames = 0;
  for (const r of results ?? []) {
    const res = r.result as CollectResult | undefined;
    if (!res) continue;
    frames++;
    if (r.frameId === 0 || !merged.pageUrl) {
      merged.pageUrl = res.pageUrl;
      merged.title = res.title;
    }
    for (const it of res.items) {
      if (seen.has(it.url)) continue;
      seen.add(it.url);
      merged.items.push(it);
    }
  }
  return { ...merged, frames };
}

/** Collect + send `batch`. Returns the number of items sent. */
export async function collectAndSend(tabId: number, mode: BatchKind, frameId?: number): Promise<number> {
  const res = await collectFromTab(tabId, mode, frameId);
  if (!res.items.length) return 0;
  const tab = await tabInfo(tabId);
  const incognito = !!tab?.incognito;
  const cookiesFor = cookieCache(incognito);
  const items: BatchItem[] = await Promise.all(
    res.items.map(async (it) => {
      const filename = filenameFromUrl(it.url);
      return {
        url: it.url,
        referrer: res.pageUrl,
        kind: it.kind,
        ...(filename ? { filename } : {}),
        ...(it.text ? { text: it.text } : {}),
        cookies: await cookiesFor(it.url),
      };
    }),
  );
  const msg: BatchRequest = {
    type: 'batch',
    pageUrl: res.pageUrl,
    title: res.title,
    kind: mode,
    items,
    userAgent: userAgent(),
    incognito,
  };
  await native.request(msg, { timeoutMs: actionTimeout() });
  return items.length;
}

// ---- Page tab scanner & Deep Scan -------------------------------------------

interface FramePageScan {
  pageUrl: string;
  title: string;
  items: PageMediaItem[];
}

/**
 * Self-contained DOM collector injected into every frame for the popup's Page tab.
 * Collects <video>/<source>, <img> (including srcset and lazy-loaded attributes),
 * <picture>, media links and embeds.
 */
function scanPageMediaInFrame(): FramePageScan {
  const out: PageMediaItem[] = [];
  const seen = new Set<string>();
  const videoExt = /\.(mp4|m4v|webm|mkv|mov|avi|wmv|flv|ogv|3gp|m3u8|mpd)(\?|$)/i;
  const imageExt = /\.(jpe?g|png|gif|webp|avif|bmp|svg|tiff?|ico|heic)(\?|$)/i;

  const largestSrcset = (srcset: string | null | undefined): string | null => {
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
  };

  const nameOf = (url: string, fallback: string): string => {
    try {
      const u = new URL(url);
      const last = decodeURIComponent(u.pathname.split('/').pop() || '');
      if (last && last.length <= 80) return last;
      if (last) return last.slice(0, 77) + '…';
      return u.hostname || fallback;
    } catch {
      return fallback;
    }
  };

  const streamKindOf = (url: string, mime?: string): 'hls' | 'dash' | 'direct' => {
    const lowerUrl = url.toLowerCase();
    const lowerMime = (mime ?? '').toLowerCase();
    if (lowerMime.includes('mpegurl') || /\.m3u8(\?|$)/.test(lowerUrl)) return 'hls';
    if (lowerMime.includes('dash+xml') || /\.mpd(\?|$)/.test(lowerUrl)) return 'dash';
    return 'direct';
  };

  const add = (
    raw: string | null | undefined,
    kind: 'image' | 'video',
    opts?: { text?: string | null; thumbnail?: string | null; mime?: string | null },
  ) => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return;
    let abs: string;
    try {
      abs = new URL(trimmed, document.baseURI).href;
    } catch {
      return;
    }
    if (!/^https?:/i.test(abs)) return;
    abs = abs.replace(/#.*$/, '');
    if (seen.has(abs)) return;
    seen.add(abs);
    const text = (opts?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 160) || undefined;
    let thumbnail: string | undefined;
    if (opts?.thumbnail) {
      try {
        const t = new URL(opts.thumbnail, document.baseURI).href;
        if (/^https?:/i.test(t)) thumbnail = t;
      } catch {
        /* ignore bad poster */
      }
    } else if (kind === 'image') {
      thumbnail = abs;
    }
    const mime = opts?.mime ? opts.mime.split(';')[0]!.trim() : undefined;
    out.push({
      key: abs,
      url: abs,
      kind,
      source: 'dom',
      ...(kind === 'video' ? { streamKind: streamKindOf(abs, mime) } : {}),
      name: nameOf(abs, kind === 'image' ? 'image' : 'video'),
      ...(thumbnail ? { thumbnail } : {}),
      ...(text ? { text } : {}),
      ...(mime ? { mime } : {}),
      frameUrl: location.href,
    });
  };

  // <video> and <source>
  document.querySelectorAll('video').forEach((v) => {
    const poster = v.getAttribute('poster');
    const title = v.getAttribute('aria-label') || v.getAttribute('title') || document.title;
    add(v.currentSrc, 'video', { thumbnail: poster, text: title });
    add(v.getAttribute('src'), 'video', { thumbnail: poster, text: title });
    v.querySelectorAll('source').forEach((s) => {
      add(s.getAttribute('src'), 'video', { thumbnail: poster, text: title, mime: s.getAttribute('type') });
    });
    const dataSources = v.getAttribute('data-sources');
    if (dataSources) {
      try {
        const list = JSON.parse(dataSources);
        if (Array.isArray(list)) {
          for (const entry of list) {
            if (entry && typeof entry === 'object') {
              const e = entry as { src?: unknown; type?: unknown };
              if (typeof e.src === 'string') {
                add(e.src, 'video', {
                  thumbnail: poster,
                  text: title,
                  mime: typeof e.type === 'string' ? e.type : undefined,
                });
              }
            }
          }
        }
      } catch {
        /* ignore invalid JSON */
      }
    }
  });

  // <img> including srcset and lazy-loaded attributes
  document.querySelectorAll('img').forEach((img) => {
    const best =
      largestSrcset(img.getAttribute('srcset')) ||
      largestSrcset(img.getAttribute('data-srcset')) ||
      largestSrcset(img.getAttribute('data-lazy-srcset')) ||
      img.getAttribute('data-src') ||
      img.getAttribute('data-original') ||
      img.getAttribute('data-lazy-src') ||
      img.getAttribute('data-url') ||
      img.currentSrc ||
      img.getAttribute('src');
    add(best, 'image', { text: img.alt || img.title });
    if (img.currentSrc && img.currentSrc !== best) {
      add(img.currentSrc, 'image', { text: img.alt || img.title });
    }
  });

  // <picture> <source>
  document.querySelectorAll('picture source').forEach((s) => {
    const best = largestSrcset(s.getAttribute('srcset')) || largestSrcset(s.getAttribute('data-srcset'));
    add(best, 'image', { mime: s.getAttribute('type') });
  });

  // <input type="image">
  document.querySelectorAll<HTMLInputElement>('input[type=image][src]').forEach((i) => {
    add(i.src, 'image', { text: i.alt });
  });

  // Links pointing directly to images or videos
  document.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((a) => {
    if (imageExt.test(a.pathname)) add(a.href, 'image', { text: a.textContent });
    else if (videoExt.test(a.pathname)) add(a.href, 'video', { text: a.textContent });
  });

  // Embeds pointing to videos
  document.querySelectorAll<HTMLEmbedElement | HTMLObjectElement>('embed[src], object[data]').forEach((e) => {
    const u = e.getAttribute('src') ?? e.getAttribute('data');
    if (u && videoExt.test(u)) add(u, 'video');
  });

  return { pageUrl: location.href, title: document.title, items: out };
}

/** Collect videos and images across all frames + sniffed streams, de-duplicated. */
export async function scanPage(tabId: number): Promise<PageScanResult> {
  const [tab, st, sniffed, results] = await Promise.all([
    tabInfo(tabId),
    getState(),
    getTabMedia(tabId),
    api.scripting.executeScript({ target: { tabId, allFrames: true }, func: scanPageMediaInFrame }),
  ]);
  let pageUrl = tab?.url ?? '';
  let title = tab?.title ?? '';
  const items: PageMediaItem[] = [];
  let frames = 0;

  for (const r of results ?? []) {
    const res = r.result as FramePageScan | undefined;
    if (!res) continue;
    frames++;
    if (r.frameId === 0 || !pageUrl) {
      pageUrl = res.pageUrl;
      title = res.title;
    }
    for (const it of res.items) items.push(it);
  }

  for (const m of sniffed) {
    if (m.kind === 'segment' || m.kind === 'audio') continue;
    items.push({
      key: m.key,
      url: m.url,
      kind: 'video',
      source: 'sniffed',
      streamKind: m.streamKind,
      name: m.name,
      ...(m.mime ? { mime: m.mime } : {}),
      ...(m.size ? { size: m.size } : {}),
      ...(m.quality ? { quality: m.quality } : {}),
      ...(m.headers ? { headers: m.headers } : {}),
      ...(m.frameUrl ? { frameUrl: m.frameUrl } : {}),
    });
  }

  if (pageUrl && isVideoSite(pageUrl, st.settings.videoSites)) {
    const hasSiteItem = items.some((i) => i.url === pageUrl);
    if (!hasSiteItem) {
      items.unshift({
        key: pageUrl,
        url: pageUrl,
        kind: 'video',
        source: 'site',
        name: title || 'Page video',
        text: title || undefined,
      });
    }
  }

  return {
    pageUrl,
    title,
    items: dedupePageItems(items),
    frames,
  };
}

const deepScanCancel = new Map<number, boolean>();

export function stopDeepScan(tabId: number): void {
  deepScanCancel.set(tabId, true);
}

/** Auto-scroll the page in steps to trigger lazy-loaded media, respecting hard limits and Stop. */
export async function deepScanPage(
  tabId: number,
  maxSteps: number = DEEP_SCAN_DEFAULTS.maxSteps,
  maxDurationMs: number = DEEP_SCAN_DEFAULTS.maxDurationMs,
): Promise<PageScanResult> {
  deepScanCancel.set(tabId, false);
  const start = Date.now();
  const limitSteps = Math.max(1, Math.min(maxSteps, 50));
  const limitMs = Math.max(1000, Math.min(maxDurationMs, 60_000));
  let steps = 0;
  let stopped = false;
  let limitReached = false;

  try {
    while (steps < limitSteps) {
      if (deepScanCancel.get(tabId)) {
        stopped = true;
        break;
      }
      if (Date.now() - start >= limitMs) {
        limitReached = true;
        break;
      }
      const [res] = await api.scripting.executeScript({
        target: { tabId },
        func: () => {
          const doc = document.scrollingElement || document.documentElement;
          const prevY = window.scrollY;
          const maxY = Math.max(0, doc.scrollHeight - window.innerHeight);
          const nextY = Math.min(maxY, prevY + Math.max(500, Math.floor(window.innerHeight * 0.85)));
          window.scrollTo({ top: nextY, behavior: 'instant' as ScrollBehavior });
          return { atBottom: nextY >= maxY && prevY >= maxY, prevY, nextY };
        },
      });
      steps++;
      await new Promise((r) => setTimeout(r, DEEP_SCAN_DEFAULTS.stepDelayMs));
      const state = res?.result as { atBottom?: boolean } | undefined;
      if (state?.atBottom) {
        break;
      }
    }
    if (!stopped && steps >= limitSteps) {
      limitReached = true;
    }
    // Return to top gently so the page isn't stranded at the bottom.
    await api.scripting
      .executeScript({
        target: { tabId },
        func: () => window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior }),
      })
      .catch(() => {});
  } finally {
    deepScanCancel.delete(tabId);
  }

  const scan = await scanPage(tabId);
  return {
    ...scan,
    deepScan: { steps, stopped, limitReached },
  };
}

/**
 * Send selected Page-tab items to Prism without a second selection dialog:
 * - Direct files (images and progressive videos) go via one `batch` message with `direct: true`.
 * - HLS/DASH manifests and site videos go via `video` messages with `direct: true`, queued sequentially.
 */
export async function downloadPageItems(params: {
  tabId: number;
  pageUrl: string;
  title: string;
  items: PageMediaItem[];
  format?: VideoFormatChoice;
  quality?: VideoQualityChoice;
  useFolder?: boolean;
}): Promise<number> {
  if (!params.items.length) return 0;
  const tab = await tabInfo(params.tabId);
  const incognito = !!tab?.incognito;
  const cookiesFor = cookieCache(incognito);
  const folder = params.useFolder ? pageFolderLabel(params.title, params.pageUrl) : undefined;
  const ua = userAgent();

  const directItems: PageMediaItem[] = [];
  const videoItems: PageMediaItem[] = [];
  for (const it of params.items) {
    if (it.kind === 'video' && (it.streamKind === 'hls' || it.streamKind === 'dash' || it.source === 'site')) {
      videoItems.push(it);
    } else {
      directItems.push(it);
    }
  }

  let queued = 0;

  if (directItems.length > 0) {
    const batchItems: BatchItem[] = await Promise.all(
      directItems.map(async (it) => {
        const filename = filenameFromUrl(it.url);
        return {
          url: it.url,
          referrer: it.frameUrl ?? params.pageUrl,
          kind: it.kind === 'image' ? 'image' : 'video',
          ...(filename ? { filename } : {}),
          ...(it.mime ? { mime: it.mime } : {}),
          ...(it.text ? { text: it.text } : {}),
          cookies: await cookiesFor(it.url),
        };
      }),
    );
    const msg: BatchRequest = {
      type: 'batch',
      pageUrl: params.pageUrl,
      title: params.title,
      kind: 'media',
      items: batchItems,
      userAgent: ua,
      incognito,
      direct: true,
      ...(folder ? { folder } : {}),
    };
    await native.request(msg, { timeoutMs: actionTimeout() });
    queued += batchItems.length;
  }

  const fmt = params.format && params.format !== 'best' ? params.format : undefined;
  const qual = params.quality && params.quality > 0 ? params.quality : undefined;

  for (const it of videoItems) {
    const msg: VideoRequest =
      it.source === 'site'
        ? {
            type: 'video',
            pageUrl: it.url,
            title: it.text || it.name || params.title,
            streams: [],
            direct: true,
            ...(folder ? { folder } : {}),
            ...(fmt ? { format: fmt } : {}),
            ...(qual ? { quality: qual } : {}),
            cookies: await cookiesFor(it.url),
            userAgent: ua,
            incognito,
          }
        : {
            type: 'video',
            pageUrl: it.frameUrl ?? params.pageUrl,
            title: it.text || it.name || params.title,
            streams: [
              {
                url: it.url,
                kind: it.streamKind === 'dash' ? 'dash' : 'hls',
                ...(it.mime ? { mime: it.mime } : {}),
                ...(it.size ? { size: it.size } : {}),
                ...(it.quality ? { quality: it.quality } : {}),
                ...(it.headers ? { headers: it.headers } : {}),
              },
            ],
            direct: true,
            ...(folder ? { folder } : {}),
            ...(fmt ? { format: fmt } : {}),
            ...(qual ? { quality: qual } : {}),
            cookies: await cookiesFor(it.url),
            userAgent: ua,
            incognito,
          };
    await native.request(msg, { timeoutMs: actionTimeout() });
    queued++;
  }

  return queued;
}
