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
  /** 该页渲染时的视口缩放，供文本层几何校正使用 */
  viewportScale?: number;
  /** PDF 文本项宽度（PDF 单位），与 TextLayer 生成的非空 span 一一对应 */
  textWidths?: number[];
}

/**
 * 用 PDF 文本项的真实几何宽度校正文本层的 --scale-x。
 *
 * PDF.js 在 TextLayer.render() 时用 canvas 的 ctx.measureText 估算缩放；当同一字族在
 * canvas 与 CSS 元素上被浏览器解析成不同字体（Windows 上的 sans-serif 常见），或字体
 * 异步加载完成后才生效，文本层宽度就与 canvas 上的字形不符，生词高亮会逐字漂移。
 * 这里改用与 canvas 字形同源的 PDF 文本项宽度反推缩放，与字体解析彻底解耦。
 */
function calibrateTextLayer(p: PageEntry): void {
  const scale = p.viewportScale;
  const widths = p.textWidths;
  if (!scale || !widths?.length) return;
  const spans = [...p.layer.children].filter((el): el is HTMLSpanElement => el.tagName === 'SPAN');
  const minFont = parseFloat(p.layer.style.getPropertyValue('--min-font-size')) || 1;
  const n = Math.min(spans.length, widths.length);
  for (let i = 0; i < n; i++) {
    const sp = spans[i];
    const width = widths[i];
    if (!sp || typeof width !== 'number' || !(width > 0) || sp.style.getPropertyValue('--rotate')) continue;
    // offsetWidth 是布局宽度，不含 transform，恰好对应 PDF.js 缩放公式里的文本宽度
    const layoutWidth = sp.offsetWidth;
    if (!layoutWidth) continue;
    const desired = (width * scale * minFont) / layoutWidth;
    const current = parseFloat(sp.style.getPropertyValue('--scale-x')) || 1;
    if (Math.abs(desired / current - 1) > 0.004) sp.style.setProperty('--scale-x', String(desired));
  }
}

/**
 * 按 PDF 文本项的真实几何绘制高亮覆盖层。
 * 文本层用近似字体 + scaleX 压缩来贴近字形，行内靠后的词会累积偏差；这里把词映射回
 * 文本项的真实宽度上，并按字形高度收紧色块，使高亮与 canvas 上的字精确对齐。
 * 文本层里的 hnw-w 仍保留，用于悬停查词、熟词/生词本等交互。
 */
interface InkCache { w: number; h: number; data: Uint8ClampedArray }
const inkCache = new WeakMap<HTMLCanvasElement, InkCache>();
/** 读取已渲染画布的像素（按画布尺寸缓存），用于把色块边界吸附到真实字形墨迹 */
function canvasInk(canvas: HTMLCanvasElement): InkCache | null {
  const cached = inkCache.get(canvas);
  if (cached && cached.w === canvas.width && cached.h === canvas.height) return cached;
  try {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const entry: InkCache = { w: canvas.width, h: canvas.height, data: img.data };
    inkCache.set(canvas, entry);
    return entry;
  } catch { return null; }
}

interface InkSnap { left: number; right: number }
interface InkRun { l: number; r: number }

function lumOf(d: Uint8ClampedArray, p: number): number {
  return 0.299 * (d[p] ?? 255) + 0.587 * (d[p + 1] ?? 255) + 0.114 * (d[p + 2] ?? 255);
}

/**
 * 把词的预测区间吸附到画布上真实字形的墨迹范围（返回 CSS px，相对 holder）。
 *
 * 不能简单地向左/右各搜 ±9px 找第一列墨迹：词间空格只有 3~10px，搜索窗几乎必然先碰到
 * 相邻词的笔画，色块就会跨过空格盖到邻词上——表现正是“高亮比单词实际宽度宽一截”。
 * 这里改为按像素结构定位目标词：
 * 1) 在行的字带内取偏宽松的墨迹列（含抗锯齿边缘），相邻字母的灰边会把字内小空隙连起来；
 * 2) 按列间空隙聚簇：字内空隙（小）合并，词间空格（大）切开；
 * 3) 剥离贴在词两端的标点（句点/逗号/引号等：矮、窄、重心只在字带顶部或底部）；
 * 4) 取与预测区间重叠最多的簇，再用严格阈值定左右边界，并用极小的呼吸边。
 */
function snapWordInk(ink: InkCache, dpr: number, fontSize: number, spanTop: number, predL: number, predR: number): InkSnap | null {
  const bandTop = Math.max(0, Math.floor((spanTop + fontSize * 0.10) * dpr));
  const bandBot = Math.min(ink.h, Math.ceil((spanTop + fontSize * 0.94) * dpr));
  const bandH = bandBot - bandTop;
  const em = fontSize * dpr;
  const winL = Math.max(0, Math.floor(predL * dpr - em * 1.15));
  const winR = Math.min(ink.w - 1, Math.ceil(predR * dpr + em * 1.15));
  const n = winR - winL + 1;
  if (bandH < 4 || n < 4) return null;
  const W = ink.w;
  const d = ink.data;

  const soft = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const x = winL + i;
    for (let y = bandTop; y < bandBot; y++) {
      const p = (y * W + x) * 4;
      if ((d[p + 3] ?? 0) > 90 && lumOf(d, p) < 190) { soft[i] = 1; break; }
    }
  }
  const runs: InkRun[] = [];
  let st = -1;
  for (let i = 0; i <= n; i++) {
    if (i < n && soft[i]) { if (st < 0) st = i; }
    else if (st >= 0) { runs.push({ l: st, r: i - 1 }); st = -1; }
  }
  if (!runs.length) return null;

  const isEdgePunct = (run: InkRun): boolean => {
    if (run.r - run.l + 1 > em * 0.32) return false;
    let top = -1, bot = -1;
    for (let y = bandTop; y < bandBot; y++) {
      for (let x = winL + run.l; x <= winL + run.r; x++) {
        const p = (y * W + x) * 4;
        if ((d[p + 3] ?? 0) > 120 && lumOf(d, p) < 110) { if (top < 0) top = y; bot = y; break; }
      }
    }
    if (top < 0) return false;
    const ext = (bot - top + 1) / bandH;
    const mid = ((top + bot) / 2 - bandTop) / bandH;
    return ext < 0.3 && (mid < 0.28 || mid > 0.68);
  };

  const gapMax = Math.max(1, Math.floor(em * 0.18));
  const clusters: Array<{ l: number; r: number; blocks: InkRun[] }> = [];
  for (const run of runs) {
    const last = clusters[clusters.length - 1];
    if (last && run.l - last.r - 1 <= gapMax) { last.r = run.r; last.blocks.push(run); }
    else clusters.push({ l: run.l, r: run.r, blocks: [run] });
  }
  for (const c of clusters) {
    while (c.blocks.length > 1 && isEdgePunct(c.blocks[0]!)) { c.blocks.shift(); c.l = c.blocks[0]!.l; }
    while (c.blocks.length > 1 && isEdgePunct(c.blocks[c.blocks.length - 1]!)) { c.blocks.pop(); c.r = c.blocks[c.blocks.length - 1]!.r; }
  }

  const p0 = predL * dpr - winL;
  const p1 = predR * dpr - winL;
  let best = clusters[0]!;
  let bestScore = -Infinity;
  for (const c of clusters) {
    const overlap = Math.max(0, Math.min(c.r, p1) - Math.max(c.l, p0));
    const dist = Math.abs((c.l + c.r) / 2 - (p0 + p1) / 2);
    const score = overlap * 4 - dist;
    if (score > bestScore) { bestScore = score; best = c; }
  }

  const coreCol = (x: number): boolean => {
    for (let y = bandTop; y < bandBot; y++) {
      const p = (y * W + x) * 4;
      if ((d[p + 3] ?? 0) > 120 && lumOf(d, p) < 110) return true;
    }
    return false;
  };
  let cL = -1, cR = -1;
  for (let x = winL + best.l; x <= winL + best.r; x++) if (coreCol(x)) { cL = x; break; }
  for (let x = winL + best.r; x >= winL + best.l; x--) if (coreCol(x)) { cR = x; break; }
  if (cL < 0 || cR < cL) return null;
  // 只留极小的呼吸边（合计 0.2px），避免色块比字形显宽
  return { left: cL / dpr - 0.1, right: (cR + 1) / dpr + 0.1 };
}

let overlaySeq = 0;
let measureCanvas: HTMLCanvasElement | null = null;
async function refreshPdfOverlay(): Promise<void> {
  const seq = ++overlaySeq;
  const settings = await getSettings();
  if (seq !== overlaySeq) return;
  measureCanvas ??= document.createElement('canvas');
  const ctx = measureCanvas.getContext('2d');
  if (!ctx) return;
  for (const p of pages) {
    if (!p.rendered || !p.viewportScale || !p.textWidths) continue;
    let ov = p.holder.querySelector<HTMLDivElement>('.hnw-pdf-overlay');
    if (!ov) {
      ov = document.createElement('div');
      ov.className = 'hnw-pdf-overlay';
      p.holder.appendChild(ov);
    }
    const spans = [...p.layer.children].filter((el): el is HTMLSpanElement => el.tagName === 'SPAN');
    const holderRect = p.holder.getBoundingClientRect();
    const ink = canvasInk(p.canvas);
    const dpr = p.canvas.width / (parseFloat(p.canvas.style.width) || 1);
    const frag = document.createDocumentFragment();
    for (const mark of p.layer.querySelectorAll('hnw-mark')) {
      const word = mark.querySelector('hnw-w');
      if (!word) continue;
      const span = word.closest('.textLayer span') as HTMLSpanElement | null;
      if (!span || span.style.getPropertyValue('--rotate')) continue;
      const idx = spans.indexOf(span);
      const itemWidth = p.textWidths[idx];
      if (idx < 0 || typeof itemWidth !== 'number' || !(itemWidth > 0)) continue;
      // 词在 span 原始文本中的字符区间
      const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
      let off = 0, start = -1, end = -1, node: Node | null;
      while ((node = walker.nextNode())) {
        const text = node.nodeValue ?? '';
        if (word.contains(node)) { start = off; end = off + text.length; break; }
        off += text.length;
      }
      if (start < 0) continue;
      const cs = getComputedStyle(span);
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const chars = [...(span.textContent ?? '')];
      let total = 0;
      const cw = chars.map((c) => { const v = ctx.measureText(c).width; total += v; return v; });
      if (!total) continue;
      let before = 0, upto = 0;
      for (let i = 0; i < Math.min(start, cw.length); i++) before += cw[i] ?? 0;
      for (let i = 0; i < Math.min(end, cw.length); i++) upto += cw[i] ?? 0;
      const lineWidth = itemWidth * p.viewportScale;
      const x0 = (before / total) * lineWidth;
      const x1 = (upto / total) * lineWidth;
      const sr = span.getBoundingClientRect();
      const fontSize = parseFloat(cs.fontSize) || 16;
      const spanLeft = sr.left - holderRect.left;
      const spanTop = sr.top - holderRect.top;
      let boxLeft = spanLeft + x0;
      let boxRight = spanLeft + x1;
      // 像素级校准：把预测区间吸附到画布上该词真实字形的墨迹范围，消除近似字体造成的逐字漂移
      if (ink && dpr > 0) {
        const snap = snapWordInk(ink, dpr, fontSize, spanTop, boxLeft, boxRight);
        if (snap) { boxLeft = snap.left; boxRight = snap.right; }
      }
      const book = mark.getAttribute('data-book') ?? undefined;
      const style = resolveMarkStyle(settings, book as Parameters<typeof resolveMarkStyle>[1]);
      const el = document.createElement('div');
      el.style.left = `${boxLeft}px`;
      el.style.top = `${spanTop + fontSize * 0.14}px`;
      el.style.width = `${Math.max(3, boxRight - boxLeft)}px`;
      el.style.height = `${fontSize * 0.72}px`;
      if (style.background) el.style.backgroundColor = style.background;
      if (!style.background || style.underline !== 'none') {
        const color = style.underlineColor || style.color || '#d97706';
        el.style.borderBottom = `${Math.max(1.5, fontSize * 0.06)}px ${style.underline === 'wavy' ? 'dashed' : 'solid'} ${color}`;
      }
      frag.appendChild(el);
    }
    ov.replaceChildren(frag);
  }
}

/** 高亮引擎会往文本层里插入/移除 hnw-mark；变更后重新校正并刷新覆盖层 */
let calibrateObserver: MutationObserver | null = null;
let calibrateTimer: ReturnType<typeof setTimeout> | undefined;
function watchTextLayerMutations(): void {
  if (calibrateObserver) return;
  calibrateObserver = new MutationObserver((records) => {
    // 覆盖层自身的更新不触发再次刷新，避免循环
    if (records.every((r) => (r.target as Element)?.closest?.('.hnw-pdf-overlay'))) return;
    clearTimeout(calibrateTimer);
    calibrateTimer = setTimeout(() => {
      for (const entry of pages) if (entry.rendered) calibrateTextLayer(entry);
      void refreshPdfOverlay();
    }, 60);
  });
  calibrateObserver.observe(pagesEl, { childList: true, subtree: true });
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
    // 一次性取回完整 textContent：既供 TextLayer 使用，也用其几何宽度校正缩放
    const textContent = await page.getTextContent();
    if (myGen !== generation || cancelled) return;
    const textLayer = new TextLayer({
      textContentSource: textContent,
      container: p.layer,
      viewport,
    });
    // 必须先等画布渲染完成：PDF 字体由画布流程异步加载，TextLayer 若在字体就绪前
    // 用 fallback 字体测量文本，--scale-x 与逐字宽度分布都会偏离真实字形，高亮随之漂移。
    await renderTask.promise;
    await document.fonts.ready;
    await textLayer.render();
    if (myGen === generation && !cancelled) {
      const textItems = textContent.items as unknown as Array<{ str?: string; width?: number }>;
      p.viewportScale = viewport.scale;
      p.textWidths = textItems.filter((it) => typeof it.str === 'string' && it.str !== '').map((it) => it.width ?? 0);
      p.rendered = true;
      calibrateTextLayer(p);
      // 嵌入字体可能异步就绪，就绪后文本的实际宽度会变，需再校正一次
      void document.fonts.ready.then(() => {
        if (myGen === generation && !cancelled) calibrateTextLayer(p);
      });
    }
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

watchTextLayerMutations();
const initialSrc = new URL(location.href).searchParams.get('src');
if (initialSrc) void loadFromUrl(initialSrc);
else emptyEl.hidden = false;
