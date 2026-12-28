import { initLanguage, onLanguageChange, setDocumentLanguage, t } from '../shared/i18n';
import { api, sendInternal } from '../shared/api';
import { appSupportsClip, validateClip } from '../shared/clip';
import { icons, prismMark } from '../shared/icons';
import { type MediaItem, type StreamFamily, groupStreams, humanSize, variantLabel } from '../shared/media';
import type { ActionResult, ConnectionInfo, PopupState } from '../shared/messages';
import type {
  PageMediaItem,
  PageScanResult,
  VideoFormatChoice,
  VideoQualityChoice,
} from '../shared/page-scan';
import type { BatchKind, ClipRange } from '../shared/protocol';

setDocumentLanguage();

const app = document.getElementById('app')!;
let tabId = -1;
let state: PopupState | null = null;
let busy = false;
let activeTab: 'media' | 'page' = 'media';

/** The rendition picked in each stream's row (by family key); the best one otherwise. */
const chosen = new Map<string, string>();
/** Per-media-item clip draft state (by MediaItem.key). */
interface ClipDraft {
  start: string;
  end: string;
  exact: boolean;
  error?: string;
}
const clipDrafts = new Map<string, ClipDraft>();

/** Page tab state. */
let pageScan: PageScanResult | null = null;
let pageLoading = false;
let deepScanning = false;
let pageFilter: 'all' | 'video' | 'image' = 'all';
const pageSelected = new Set<string>();
let pageFormat: VideoFormatChoice = 'best';
let pageQuality: VideoQualityChoice = 0;
let pageUseFolder = false;
let pageStatusNote = '';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function toast(text: string, bad = false): void {
  let el = document.querySelector<HTMLDivElement>('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast glass';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.classList.add('show');
  clearTimeout(Number(el.dataset.timer));
  el.dataset.timer = String(setTimeout(() => el!.classList.remove('show'), 2200));
}

function chip(c: ConnectionInfo): string {
  if (c.state === 'connected') return `<span class="chip ok" id="conn" data-state="connected"><span class="dot"></span>${t('connected')}${c.appVersion ? ` · v${esc(c.appVersion)}` : ''}</span>`;
  if (c.state === 'unknown') return `<span class="chip unknown" id="conn" data-state="unknown"><span class="dot"></span>${t('checking')}</span>`;
  return `<span class="chip bad" id="conn" data-state="${c.state}"><span class="dot"></span>${t('notConnected')}</span>`;
}

function alertCard(c: ConnectionInfo): string {
  if (c.state === 'connected' || c.state === 'unknown') return '';
  const missing = c.state === 'host_missing';
  const title = missing ? t('integrationMissing') : t('prismUnreachable');
  const hint = missing ? t('repairHint') : t('startOrRepairHint');
  return `<section class="alert glass" id="fix">
    <span class="ic">${icons.alert(18)}</span><b>${title}</b>
    <p>${hint}${c.error ? `<br><span class="small">${esc(t('details', c.error))}</span>` : ''}</p>
    <div class="actions">
      ${missing ? '' : `<button class="btn primary" data-act="launch">${icons.external(14)}${t('startPrism')}</button>`}
      <button class="btn" data-act="retry">${icons.refresh(14)}${t('retry')}</button>
    </div>
  </section>`;
}

function kindIcon(m: MediaItem): string {
  if (m.kind === 'audio') return icons.audio(16);
  if (m.kind === 'hls' || m.kind === 'dash') return icons.stream(16);
  return icons.film(16);
}

function mediaMeta(m: MediaItem, picker = false): string {
  const kind = m.kind === 'hls' ? 'HLS' : m.kind === 'dash' ? 'DASH' : m.mime || (m.kind === 'audio' ? t('audio') : t('video'));
  return picker ? kind : [kind, m.quality, humanSize(m.size)].filter(Boolean).join(' · ');
}

function chosenOf(g: StreamFamily): MediaItem {
  return g.ordered.find((m) => m.key === chosen.get(g.key)) ?? g.primary;
}

function getClipDraft(key: string): ClipDraft {
  let d = clipDrafts.get(key);
  if (!d) {
    d = { start: '', end: '', exact: false };
    clipDrafts.set(key, d);
  }
  return d;
}

/** One row per stream (#230); a stream seen in several qualities gets a picker. Includes clip inputs. */
function mediaRow(g: StreamFamily, clipOk: boolean): string {
  const m = chosenOf(g);
  const picker =
    g.ordered.length > 1
      ? `<select class="variant" data-fam="${esc(g.key)}" aria-label="${esc(t('quality'))}" title="${esc(t('quality'))}">${g.ordered
          .map((v) => `<option value="${esc(v.key)}"${v === m ? ' selected' : ''}>${esc([variantLabel(v), humanSize(v.size)].filter(Boolean).join(' · '))}</option>`)
          .join('')}</select>`
      : '';
  const draft = getClipDraft(m.key);
  const dis = clipOk ? '' : ' disabled';
  return `<div class="media-card" data-key="${esc(m.key)}">
    <div class="media">
      <span class="kind">${kindIcon(m)}</span>
      <span class="tx"><span class="name" title="${esc(m.url)}">${esc(m.name)}</span><span class="meta${picker ? ' has-variant' : ''}"><span>${esc(mediaMeta(m, !!picker))}</span>${picker}</span></span>
      <button class="btn" data-act="media" data-key="${esc(m.key)}">${icons.download(14)}${t('download')}</button>
    </div>
    <div class="media-clip${clipOk ? '' : ' disabled'}">
      <span>Clip:</span>
      <input class="media-clip-in" type="text" data-clip-key="${esc(m.key)}" data-clip-field="start" value="${esc(draft.start)}" placeholder="0:00" aria-label="Clip start"${dis}>
      <span>to</span>
      <input class="media-clip-in" type="text" data-clip-key="${esc(m.key)}" data-clip-field="end" value="${esc(draft.end)}" placeholder="1:30" aria-label="Clip end"${dis}>
      <label class="media-clip-exact"><input type="checkbox" data-clip-key="${esc(m.key)}" data-clip-field="exact"${draft.exact ? ' checked' : ''}${dis}>Exact cut (slower)</label>
      ${draft.error ? `<span class="media-clip-err">${esc(draft.error)}</span>` : ''}
      ${clipOk ? '' : '<span class="media-clip-hint">Update Prism to enable clip downloads.</span>'}
    </div>
  </div>`;
}

function mediaSection(media: MediaItem[]): string {
  const groups = groupStreams(media);
  const clipOk = appSupportsClip(state?.connection.capabilities);
  return `<h2>${t('mediaOnPage')} <span class="count" id="media-count">${groups.length}</span>${
    groups.length ? `<span class="spacer"></span><button class="btn ghost small" data-act="clear" title="${esc(t('clearMediaHint'))}">${t('clearMedia')}</button>` : ''
  }</h2>
      <div class="list" id="media">${
        groups.length ? groups.map((g) => mediaRow(g, clipOk)).join('') : `<div class="empty"><b>${t('noMedia')}</b>${t('playMediaHint')}</div>`
      }</div>`;
}

function filteredPageItems(): PageMediaItem[] {
  const all = pageScan?.items ?? [];
  if (pageFilter === 'all') return all;
  return all.filter((it) => it.kind === pageFilter);
}

function pageTabContent(): string {
  const all = pageScan?.items ?? [];
  const videoCount = all.filter((i) => i.kind === 'video').length;
  const imageCount = all.filter((i) => i.kind === 'image').length;
  const shown = filteredPageItems();
  const selectedCount = all.filter((i) => pageSelected.has(i.key)).length;

  const listHtml = pageLoading
    ? `<div class="empty"><b>Scanning page…</b>Checking frames, streams and lazy media.</div>`
    : !shown.length
      ? `<div class="empty"><b>No ${pageFilter === 'all' ? 'media' : pageFilter + 's'} found</b>Try Rescan or Deep Scan to load lazy content.</div>`
      : shown
          .map((it) => {
            const checked = pageSelected.has(it.key) ? ' checked' : '';
            const thumb = it.thumbnail
              ? `<img src="${esc(it.thumbnail)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
              : it.kind === 'image'
                ? icons.image(16)
                : icons.film(16);
            const metaParts = [
              it.kind === 'image' ? 'Image' : it.streamKind === 'hls' ? 'HLS' : it.streamKind === 'dash' ? 'DASH' : it.source === 'site' ? 'Site video' : 'Video',
              it.quality,
              humanSize(it.size),
            ].filter(Boolean);
            return `<label class="page-item" title="${esc(it.url)}">
              <input type="checkbox" data-page-check="${esc(it.key)}"${checked}>
              <span class="page-thumb">${thumb}</span>
              <span class="tx">
                <span class="name">${esc(it.text || it.name)}</span>
                <span class="meta">${esc(metaParts.join(' · '))}</span>
              </span>
            </label>`;
          })
          .join('');

  return `<section class="section glass page-panel" id="page-section">
    <div class="page-toolbar">
      <div class="page-filters" role="group" aria-label="Filter page media">
        <button class="pill-btn${pageFilter === 'all' ? ' active' : ''}" data-act="pageFilter" data-filter="all">All ${all.length}</button>
        <button class="pill-btn${pageFilter === 'video' ? ' active' : ''}" data-act="pageFilter" data-filter="video">Videos ${videoCount}</button>
        <button class="pill-btn${pageFilter === 'image' ? ' active' : ''}" data-act="pageFilter" data-filter="image">Images ${imageCount}</button>
      </div>
      <span class="spacer"></span>
      <button class="btn" data-act="pageRescan"${deepScanning ? ' disabled' : ''}>${icons.refresh(12)}Rescan</button>
      ${
        deepScanning
          ? `<button class="btn" data-act="pageStopDeep">Stop</button>`
          : `<button class="btn" data-act="pageDeepScan"${pageLoading ? ' disabled' : ''}>Deep Scan</button>`
      }
    </div>
    <div class="page-select-row">
      <button class="btn ghost" data-act="pageSelectAll">Select all</button>
      <button class="btn ghost" data-act="pageSelectNone">Select none</button>
      <span class="spacer"></span>
      ${pageStatusNote ? `<span class="page-status">${esc(pageStatusNote)}</span>` : ''}
    </div>
    <div class="page-list" id="page-list">${listHtml}</div>
    <div class="page-opts">
      <label class="page-opt">Video format
        <select id="page-format">
          <option value="best"${pageFormat === 'best' ? ' selected' : ''}>Best</option>
          <option value="mp4"${pageFormat === 'mp4' ? ' selected' : ''}>MP4</option>
          <option value="mkv"${pageFormat === 'mkv' ? ' selected' : ''}>MKV</option>
          <option value="webm"${pageFormat === 'webm' ? ' selected' : ''}>WEBM</option>
          <option value="mp3"${pageFormat === 'mp3' ? ' selected' : ''}>MP3 (audio)</option>
        </select>
      </label>
      <label class="page-opt">Video quality
        <select id="page-quality">
          <option value="0"${pageQuality === 0 ? ' selected' : ''}>Best</option>
          <option value="2160"${pageQuality === 2160 ? ' selected' : ''}>2160p (4K)</option>
          <option value="1440"${pageQuality === 1440 ? ' selected' : ''}>1440p</option>
          <option value="1080"${pageQuality === 1080 ? ' selected' : ''}>1080p</option>
          <option value="720"${pageQuality === 720 ? ' selected' : ''}>720p</option>
          <option value="480"${pageQuality === 480 ? ' selected' : ''}>480p</option>
          <option value="360"${pageQuality === 360 ? ' selected' : ''}>360p</option>
        </select>
      </label>
    </div>
    <label class="page-folder">
      <input type="checkbox" id="page-folder"${pageUseFolder ? ' checked' : ''}>
      Save this page's files in their own folder
    </label>
    <div class="page-actions">
      <button class="btn primary" data-act="pageDownloadSelected"${selectedCount === 0 ? ' disabled' : ''}>Download selected (${selectedCount})</button>
      <button class="btn" data-act="pageDownloadAll"${all.length === 0 ? ' disabled' : ''}>Download everything</button>
    </div>
  </section>`;
}

function render(): void {
  if (!state) return;
  const { connection, media, state: st } = state;
  const capturing = st.settings.captureEnabled && !st.paused;
  const pageCount = pageScan?.items.length;
  app.innerHTML = `
    <header class="top">
      <span class="tile">${prismMark(24)}</span>
      <div class="brand"><b>Prism</b><span class="muted">${t('downloadManager')}</span></div>
      ${chip(connection)}
    </header>
    ${alertCard(connection)}
    <nav class="tabs glass" role="tablist">
      <button class="tab${activeTab === 'media' ? ' active' : ''}" role="tab" aria-selected="${activeTab === 'media'}" data-act="tab" data-tab="media">${t('mediaOnPage')}</button>
      <button class="tab${activeTab === 'page' ? ' active' : ''}" role="tab" aria-selected="${activeTab === 'page'}" data-act="tab" data-tab="page">Page${pageCount !== undefined ? ` (${pageCount})` : ''}</button>
    </nav>
    ${
      activeTab === 'media'
        ? `<section class="row glass">
            <div class="tx"><b>${t('captureDownloads')}</b><span>${
              !st.settings.captureEnabled ? t('disabledInSettings') : st.paused ? t('capturePaused') : t('matchingOpenInPrism')
            }</span></div>
            <label class="switch" title="${t('pauseCapture')}"><input type="checkbox" id="capture" ${capturing ? 'checked' : ''} ${
              st.settings.captureEnabled ? '' : 'disabled'
            } aria-label="${t('captureDownloads')}"><span></span></label>
          </section>
          <section class="section glass" id="media-section">${mediaSection(media)}</section>
          <section class="grab">
            <button class="btn" data-act="collect" data-mode="links">${icons.link(18)}${t('allLinks')}</button>
            <button class="btn" data-act="collect" data-mode="images">${icons.image(18)}${t('allImages')}</button>
            <button class="btn" data-act="collect" data-mode="videos">${icons.film(18)}${t('allVideos')}</button>
          </section>`
        : pageTabContent()
    }
    <footer class="foot">
      <button class="btn ghost" data-act="open">${prismMark(16)}${t('openPrism')}</button>
      <span class="spacer"></span>
      <button class="btn ghost icon" data-act="options" title="${t('options')}" aria-label="${t('options')}">${icons.gear(16)}</button>
    </footer>`;
}

async function load(): Promise<void> {
  const s = await sendInternal<PopupState>({ kind: 'popupState', tabId });
  if (s) {
    state = s;
    render();
  }
}

async function runPageScan(): Promise<void> {
  pageLoading = true;
  pageStatusNote = '';
  render();
  try {
    const res = await sendInternal<PageScanResult>({ kind: 'scanPage', tabId });
    if (res) {
      pageScan = res;
      const validKeys = new Set(res.items.map((i) => i.key));
      for (const k of [...pageSelected]) {
        if (!validKeys.has(k)) pageSelected.delete(k);
      }
      pageStatusNote = `${res.items.length} found (${res.frames} frame${res.frames === 1 ? '' : 's'})`;
    }
  } catch (e) {
    toast((e as Error).message || 'Scan failed', true);
  } finally {
    pageLoading = false;
    render();
  }
}

async function runDeepScan(): Promise<void> {
  if (deepScanning) return;
  deepScanning = true;
  pageStatusNote = 'Scrolling…';
  render();
  try {
    const res = await sendInternal<PageScanResult>({ kind: 'deepScanPage', tabId });
    if (res) {
      pageScan = res;
      const ds = res.deepScan;
      if (ds?.stopped) pageStatusNote = `Stopped (${ds.steps} steps)`;
      else if (ds?.limitReached) pageStatusNote = `Limit reached (${ds.steps} steps)`;
      else pageStatusNote = `Done (${ds?.steps ?? 0} steps)`;
    }
  } catch (e) {
    toast((e as Error).message || 'Deep scan failed', true);
  } finally {
    deepScanning = false;
    render();
  }
}

/** Only the media list again: the rest of the popup (and what has focus there) stays. */
function renderMedia(): void {
  const section = document.getElementById('media-section');
  if (!state || !section) return render();
  section.innerHTML = mediaSection(state.media);
}

/** The page found more media, or moved on: the list follows (several arrivals, one refresh). */
let followTimer: ReturnType<typeof setTimeout> | undefined;
function follow(): void {
  clearTimeout(followTimer);
  followTimer = setTimeout(async () => {
    // Don't re-render while typing a clip timestamp or choosing a quality.
    const active = document.activeElement;
    if (active instanceof HTMLSelectElement || active instanceof HTMLInputElement) return follow();
    const s = await sendInternal<PopupState>({ kind: 'popupState', tabId });
    if (!s || !state) return;
    state.media = s.media;
    if (activeTab === 'media') renderMedia();
  }, 700);
}

async function refreshStatus(): Promise<void> {
  const c = await sendInternal<ConnectionInfo>({ kind: 'refreshStatus' });
  if (c && state) {
    state.connection = c;
    render();
  }
}

async function sendPageDownload(items: PageMediaItem[]): Promise<void> {
  if (!items.length || !pageScan) return;
  const r = await sendInternal<ActionResult>({
    kind: 'downloadPageItems',
    tabId,
    pageUrl: pageScan.pageUrl,
    title: pageScan.title,
    items,
    format: pageFormat,
    quality: pageQuality,
    useFolder: pageUseFolder,
  });
  if (r?.ok) toast(r.count === 1 ? t('sentOne') : t('sentMany', String(r.count ?? items.length)));
  else toast(r?.error ?? t('somethingWentWrong'), true);
}

async function act(el: HTMLElement): Promise<void> {
  const a = el.dataset.act;
  if (a === 'tab') {
    const next = el.dataset.tab as 'media' | 'page';
    if (next === activeTab) return;
    activeTab = next;
    render();
    if (activeTab === 'page' && !pageScan && !pageLoading) void runPageScan();
    return;
  }
  if (a === 'pageFilter') {
    pageFilter = el.dataset.filter as 'all' | 'video' | 'image';
    render();
    return;
  }
  if (a === 'pageSelectAll') {
    for (const it of filteredPageItems()) pageSelected.add(it.key);
    render();
    return;
  }
  if (a === 'pageSelectNone') {
    for (const it of filteredPageItems()) pageSelected.delete(it.key);
    render();
    return;
  }
  if (a === 'pageRescan') {
    void runPageScan();
    return;
  }
  if (a === 'pageDeepScan') {
    void runDeepScan();
    return;
  }
  if (a === 'pageStopDeep') {
    pageStatusNote = 'Stopping…';
    render();
    await sendInternal({ kind: 'stopDeepScan', tabId });
    return;
  }
  if (a === 'options') {
    await api.runtime.openOptionsPage();
    return;
  }
  if (busy) return;
  busy = true;
  (el as HTMLButtonElement).disabled = true;
  try {
    let r: ActionResult | undefined;
    switch (a) {
      case 'media': {
        const key = el.dataset.key!;
        const clipOk = appSupportsClip(state?.connection.capabilities);
        const draft = getClipDraft(key);
        let clip: ClipRange | undefined;
        if (clipOk) {
          const check = validateClip(draft.start, draft.end, draft.exact);
          if (!check.ok) {
            draft.error = check.error;
            renderMedia();
            return;
          }
          draft.error = undefined;
          clip = check.clip;
        }
        r = await sendInternal<ActionResult>({
          kind: 'downloadMedia',
          tabId,
          key,
          ...(clip ? { clip } : {}),
        });
        if (r?.ok) toast(t('sentToPrism'));
        break;
      }
      case 'clear':
        r = await sendInternal<ActionResult>({ kind: 'clearMedia', tabId });
        if (r?.ok && state) {
          state.media = [];
          chosen.clear();
          clipDrafts.clear();
          renderMedia();
        }
        break;
      case 'collect':
        r = await sendInternal<ActionResult>({ kind: 'collect', tabId, mode: el.dataset.mode as BatchKind });
        if (r?.ok) toast(r.count === 1 ? t('sentOne') : r.count ? t('sentMany', String(r.count)) : t('nothingFound'));
        break;
      case 'pageDownloadSelected': {
        const selected = (pageScan?.items ?? []).filter((i) => pageSelected.has(i.key));
        await sendPageDownload(selected);
        r = { ok: true };
        break;
      }
      case 'pageDownloadAll': {
        await sendPageDownload(pageScan?.items ?? []);
        r = { ok: true };
        break;
      }
      case 'open':
      case 'launch':
        r = await sendInternal<ActionResult>({ kind: 'openApp', page: 'main' });
        if (r?.ok) {
          if (a === 'open') window.close();
          else await refreshStatus();
        }
        break;
      case 'retry':
        await refreshStatus();
        r = { ok: true };
        break;
    }
    if (r && !r.ok) toast(r.error ?? t('somethingWentWrong'), true);
    if (!r) toast(t('extensionRestarting'), true);
  } finally {
    busy = false;
    (el as HTMLButtonElement).disabled = false;
    if (a !== 'retry' && a !== 'launch' && a !== 'pageDownloadSelected' && a !== 'pageDownloadAll') {
      void refreshStatus();
    }
  }
}

app.addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-act]');
  if (el) void act(el);
});
app.addEventListener('input', (e) => {
  const target = e.target as HTMLInputElement;
  const key = target.dataset?.clipKey;
  const field = target.dataset?.clipField;
  if (key && (field === 'start' || field === 'end')) {
    const draft = getClipDraft(key);
    draft[field] = target.value;
    draft.error = undefined;
    const err = target.closest('.media-clip')?.querySelector('.media-clip-err');
    err?.remove();
  }
});
app.addEventListener('change', async (e) => {
  const target = e.target as HTMLInputElement;
  if (target instanceof HTMLSelectElement && target.dataset.fam) {
    chosen.set(target.dataset.fam, target.value);
    renderMedia();
    return;
  }
  const clipKey = target.dataset?.clipKey;
  if (clipKey && target.dataset.clipField === 'exact') {
    getClipDraft(clipKey).exact = target.checked;
    return;
  }
  const pageKey = target.dataset?.pageCheck;
  if (pageKey) {
    if (target.checked) pageSelected.add(pageKey);
    else pageSelected.delete(pageKey);
    const btn = document.querySelector<HTMLButtonElement>('[data-act="pageDownloadSelected"]');
    if (btn) {
      const n = (pageScan?.items ?? []).filter((i) => pageSelected.has(i.key)).length;
      btn.textContent = `Download selected (${n})`;
      btn.disabled = n === 0;
    }
    return;
  }
  if (target.id === 'page-format') {
    pageFormat = target.value as VideoFormatChoice;
    return;
  }
  if (target.id === 'page-quality') {
    pageQuality = Number(target.value) as VideoQualityChoice;
    return;
  }
  if (target.id === 'page-folder') {
    pageUseFolder = target.checked;
    return;
  }
  if (target.id === 'capture') {
    await sendInternal({ kind: 'setPaused', paused: !target.checked });
    await load();
  }
});

api.runtime.onMessage.addListener((msg: { kind?: string; tabId?: number }) => {
  if (msg?.kind === 'mediaChanged' && msg.tabId === tabId) follow();
  return false;
});

onLanguageChange(() => {
  setDocumentLanguage();
  if (state) render();
});

(async () => {
  await initLanguage();
  setDocumentLanguage();
  const q = new URLSearchParams(location.search).get('tabId');
  if (q) tabId = Number(q);
  else {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    tabId = tab?.id ?? -1;
  }
  await load();
  await refreshStatus();
})();
