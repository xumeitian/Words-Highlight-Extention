import { browser } from 'wxt/browser';
import * as pdfjsLib from 'pdfjs-dist';
import { TextLayer, type PDFDocumentProxy, type RenderTask } from 'pdfjs-dist';
import { startContentApp } from '@/content/app';
import { registerSiteSkipRule } from '@/content/engine/dom';
import { sendToBackground } from '@/core/messaging';
import { getSettings, watchSettings } from '@/core/settings/store';
import { resolveMarkStyle } from '@/core/theme/resolve';
import './viewer.css';

/**
 * 扩展内置 PDF 阅读器：Chrome 原生 PDF 查看器由浏览器内置扩展渲染，内容脚本无法读取其文本层，
 * 因此这里用 PDF.js 把 PDF 渲染为 canvas + 可选取的 textLayer，再直接复用网页版的高亮引擎与释义卡片。
 *
 * 关键点：
 * - 工具栏与提示条注册为站点跳过规则，不会被扫描出“高亮生词”
 * - PDF 文本层按绝对坐标排版，只使用悬停浮层译文（settings.pdf.inlineMode），不插入占位文本
 * - 分页按需渲染，缩放/重新打开时取消旧渲染任务并重建文本层，高亮引擎通过 MutationObserver 增量跟进
 */

pdfjsLib.GlobalWorkerOptions.workerSrc = browser.runtime.getURL('/pdfjs/pdf.worker.min.mjs' as '/');

const C_MAP_URL = browser.runtime.getURL('/pdfjs/cmaps/' as '/');
const STANDARD_FONT_URL = browser.runtime.getURL('/pdfjs/standard_fonts/' as '/');

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const titleEl = $('pdf-title') as HTMLSpanElement;
const statusEl = $('pdf-status') as HTMLSpanElement;
const bannerEl = $('pdf-banner') as HTMLDivElement;
const scrollEl = $('pdf-scroll') as HTMLElement;
const pagesEl = $('pdf-pages') as HTMLDivElement;
const emptyEl = $('pdf-empty') as HTMLDivElement;
const fileInput = $('pdf-file') as HTMLInputElement;
const zoomResetBtn = $('pdf-zoom-reset') as HTMLButtonElement;
const originalBtn = $('pdf-original') as HTMLButtonElement;

/** 工具栏与提示区域不参与生词扫描 */
registerSiteSkipRule((el) => el.classList.contains('hnw-pdf-chrome'));
/** 阅读辅助与原网页站点规则不适用于 PDF 文本层 */
void startContentApp({ pdfMode: true, pageUrl: new URL(location.href).searchParams.get('src') || undefined });

/** 更新 PDF 文本层专用兼容样式：PDF.js 的文本色为 transparent，装饰线需要显式颜色才可见 */
async function syncCompatCss(): Promise<void> {
  const settings = await getSettings();
  let style = document.getElementById('hnw-pdf-compat') as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement('style');
    style.id = 'hnw-pdf-compat';
    document.documentElement.appendChild(style);
  }
  const global = resolveMarkStyle(settings);
  const fallback = global.underlineColor || global.color || '#d97706';
  const rules = [`.pdf-page .textLayer hnw-w{text-decoration-color:${fallback}!important}`];
  for (const bookId of settings.books.enabled) {
    const s = resolveMarkStyle(settings, bookId);
    const c = s.underlineColor || s.color || fallback;
    rules.push(`.pdf-page .textLayer hnw-mark[data-book="${bookId.replace(/["\\]/g, '\\$&')}"]>hnw-w{text-decoration-color:${c}!important}`);
  }
  style.textContent = rules.join('\n');
}
void syncCompatCss();
watchSettings(() => void syncCompatCss());

// ---------------- 阅读状态与工具栏 ----------------

const hnw = globalThis as unknown as {
  __hnw?: { engine?: { matchedLemmas?: string[] } };
};

function refreshStatus(): void {
  const count = hnw.__hnw?.engine?.matchedLemmas?.length ?? 0;
  statusEl.textContent = count > 0 ? `已高亮 ${count} 个生词` : '';
}
setInterval(refreshStatus, 600);

function showBanner(message: string): void {
  bannerEl.textContent = message;
  bannerEl.hidden = false;
}
function hideBanner(): void {
  bannerEl.hidden = true;
  bannerEl.textContent = '';
}

function openSettings(): void {
  void sendToBackground('openOptions', { hash: 'more' }).catch(() => {
    void browser.tabs.create({ url: browser.runtime.getURL('/options.html#more' as '/') });
  });
}

function pickLocalFile(): void {
  fileInput.value = '';
  fileInput.click();
}

$('pdf-open').addEventListener('click', pickLocalFile);
$('pdf-empty-open').addEventListener('click', pickLocalFile);
$('pdf-settings').addEventListener('click', openSettings);
$('pdf-empty-settings').addEventListener('click', openSettings);
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) void loadLocalFile(file);
});

// 拖拽本地 PDF 到页面直接打开
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file && (file.type === 'application/pdf' || /\.pdf$/i.test(file.name))) void loadLocalFile(file);
});

// ---------------- PDF 加载与分页渲染 ----------------

interface PageEntry {
  num: number;
  holder: HTMLDivElement;
  canvas: HTMLCanvasElement;
  layer: HTMLDivElement;
  rendered: boolean;
  busy: boolean;
  cancel?: () => void;
}

let doc: PDFDocumentProxy | null = null;
let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
let pages: PageEntry[] = [];
let sourceUrl = '';
let sourceName = '';
let generation = 0;
let scale = 1;
let fitWidth = true;
let pageObserver: IntersectionObserver | null = null;

function currentScale(): number {
  return scale;
}

function updateZoomLabel(): void {
  zoomResetBtn.textContent = `${Math.round(currentScale() * 100)}%`;
}

async function computeFitScale(): Promise<number> {
  if (!doc) return 1;
  const page = await doc.getPage(1);
  const base = page.getViewport({ scale: 1 });
  const avail = Math.max(320, scrollEl.clientWidth - 36);
  return Math.min(2.5, Math.max(0.5, avail / base.width));
}

async function applyZoom(mode: 'fit' | 'in' | 'out' | 'reset'): Promise<void> {
  if (!doc) return;
  if (mode === 'fit') {
    fitWidth = true;
    scale = await computeFitScale();
  } else {
    fitWidth = false;
    const step = 0.15;
    if (mode === 'reset') scale = await computeFitScale();
    else if (mode === 'in') scale = Math.min(3, currentScale() + step);
    else scale = Math.max(0.4, currentScale() - step);
  }
  updateZoomLabel();
  await rerenderAll();
}

$('pdf-zoom-in').addEventListener('click', () => void applyZoom('in'));
$('pdf-zoom-out').addEventListener('click', () => void applyZoom('out'));
$('pdf-zoom-reset').addEventListener('click', () => void applyZoom('reset'));
$('pdf-fit').addEventListener('click', () => void applyZoom('fit'));

originalBtn.addEventListener('click', () => {
  if (sourceUrl) void browser.tabs.create({ url: sourceUrl });
});

let resizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  if (!fitWidth || !doc) return;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => void applyZoom('fit'), 250);
});

function resetPages(): void {
  pageObserver?.disconnect();
  pageObserver = null;
  for (const p of pages) p.cancel?.();
  pages = [];
  pagesEl.textContent = '';
}

async function rerenderAll(): Promise<void> {
  const myGen = ++generation;
  resetPages();
  if (!doc || myGen !== generation) return;
  createPagePlaceholders(doc.numPages);
  observePages(myGen);
}

function createPagePlaceholders(numPages: number): void {
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= numPages; i++) {
    const holder = document.createElement('div');
    holder.className = 'pdf-page';
    holder.dataset.page = String(i);
    holder.style.minWidth = '320px';
    holder.style.minHeight = '320px';
    const canvas = document.createElement('canvas');
    const layer = document.createElement('div');
    layer.className = 'textLayer';
    holder.append(canvas, layer);
    frag.appendChild(holder);
    pages.push({ num: i, holder, canvas, layer, rendered: false, busy: false });
  }
  pagesEl.appendChild(frag);
}

function observePages(myGen: number): void {
  if (typeof IntersectionObserver === 'undefined') {
    for (const p of pages.slice(0, 3)) void renderPage(p, myGen);
    return;
  }
  pageObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const num = Number((entry.target as HTMLElement).dataset.page);
      const entryObj = pages[num - 1];
      pageObserver?.unobserve(entry.target);
      if (entryObj) void renderPage(entryObj, myGen);
    }
  }, { root: scrollEl, rootMargin: '900px 0px', threshold: 0 });
  for (const p of pages) pageObserver.observe(p.holder);
}

async function renderPage(p: PageEntry, myGen: number): Promise<void> {
  if (!doc || p.rendered || p.busy || myGen !== generation) return;
  p.busy = true;
  let cancelled = false;
  const cancel = () => { cancelled = true; renderTask?.cancel(); };
  p.cancel = cancel;
  let renderTask: RenderTask | undefined;
  try {
    const page = await doc.getPage(p.num);
    if (myGen !== generation || cancelled) return;
    const viewport = page.getViewport({ scale: currentScale() });
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    p.holder.style.width = `${viewport.width}px`;
    p.holder.style.height = `${viewport.height}px`;
    p.holder.style.minHeight = '0';
    p.holder.style.minWidth = '0';
    p.canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
    p.canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
    p.canvas.style.width = `${viewport.width}px`;
    p.canvas.style.height = `${viewport.height}px`;
    p.layer.style.setProperty('--total-scale-factor', String(viewport.scale));

    renderTask = page.render({
      canvas: p.canvas,
      viewport,
      transform: dpr === 1 ? undefined : [dpr, 0, 0, dpr, 0, 0],
    });
    const textLayer = new TextLayer({
      textContentSource: page.streamTextContent(),
      container: p.layer,
      viewport,
    });
    await Promise.all([renderTask.promise, textLayer.render()]);
    if (myGen === generation && !cancelled) p.rendered = true;
  } catch (e) {
    if (!cancelled && myGen === generation) {
      console.warn('[hnw] PDF 页面渲染失败', p.num, e);
    }
  } finally {
    p.busy = false;
    if (p.rendered) p.cancel = undefined;
  }
}

async function loadDocument(data: Uint8Array, displayName: string, originalUrl = ''): Promise<void> {
  const myGen = ++generation;
  resetPages();
  hideBanner();
  emptyEl.hidden = true;
  void loadingTask?.destroy().catch(() => {});
  loadingTask = null;
  doc = null;
  sourceUrl = originalUrl;
  sourceName = displayName;
  titleEl.textContent = displayName;
  titleEl.title = displayName;
  originalBtn.hidden = !originalUrl;
  statusEl.textContent = '正在加载 PDF…';

  try {
    const task = pdfjsLib.getDocument({
      data,
      cMapUrl: C_MAP_URL,
      cMapPacked: true,
      standardFontDataUrl: STANDARD_FONT_URL,
    });
    loadingTask = task;
    const pdf = await task.promise;
    if (myGen !== generation) { void task.destroy(); return; }
    doc = pdf;
    if (fitWidth) scale = await computeFitScale();
    if (myGen !== generation) return;
    updateZoomLabel();
    createPagePlaceholders(pdf.numPages);
    observePages(myGen);
    refreshStatus();
  } catch (e) {
    if (myGen !== generation) return;
    doc = null;
    emptyEl.hidden = false;
    statusEl.textContent = '';
    showBanner(`无法读取 PDF：${e instanceof Error ? e.message : String(e)}。若这是本地文件或需要登录的文档，请点“打开本地 PDF”选择文件。`);
  }
}

async function loadLocalFile(file: File): Promise<void> {
  try {
    const buf = await file.arrayBuffer();
    await loadDocument(new Uint8Array(buf), file.name);
  } catch (e) {
    showBanner(`读取本地文件失败：${e instanceof Error ? e.message : String(e)}`);
  }
}

async function loadFromUrl(url: string): Promise<void> {
  let name = url;
  try {
    const u = new URL(url);
    name = decodeURIComponent(u.pathname.split('/').pop() || u.hostname);
  } catch { /* 保留原始字符串 */ }
  try {
    // 扩展页面持 host 权限，直接取字节可避开 worker 的跨域限制；credentials:include 便于读取需登录的 PDF
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    await loadDocument(bytes, name, url);
  } catch (e) {
    doc = null;
    emptyEl.hidden = false;
    statusEl.textContent = '';
    showBanner(
      `无法直接获取该 PDF（${e instanceof Error ? e.message : String(e)}）。` +
      (url.startsWith('file://')
        ? ' 请在扩展详情中开启“允许访问文件 URL”，或点“打开本地 PDF”手动选择文件。'
        : ' 可能需要登录，或站点限制了访问；可先把 PDF 下载到本地再点“打开本地 PDF”。'),
    );
  }
}

const initialSrc = new URL(location.href).searchParams.get('src');
if (initialSrc) void loadFromUrl(initialSrc);
else emptyEl.hidden = false;
