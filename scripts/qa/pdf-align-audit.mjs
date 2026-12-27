/**
 * PDF 文本层高亮对齐审计：
 * 生成指定字体/字号的 PDF，构建产物作为静态站点打开，注入最小扩展 API 桩，
 * 然后比较 textLayer span / hnw-w 的 DOM 矩形与 canvas 上真实字形墨迹的像素位置。
 *
 * 用法：FONT=Times-Roman SIZE=12 SCALE=1 node scripts/qa/pdf-align-audit.mjs [产物目录]
 * FONT 可选 Helvetica / Times-Roman / Courier；SCALE 模拟阅读器缩放。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] || '.output/chrome-mv3');
if (!existsSync(join(root, 'pdf-viewer.html'))) throw new Error(`未找到 ${join(root, 'pdf-viewer.html')}，请先 npm run build`);
const FONT = process.env.FONT || 'Helvetica';
const SIZE = Number(process.env.SIZE || 14);

function makePdf(lines, font, size) {
  const content = ['BT', `/F1 ${size} Tf`, '56 720 Td', ...lines.flatMap((line, i) => [
    i === 0 ? '' : '0 -26 Td', `(${line.replace(/[()\\]/g, '\\$&')}) Tj`,
  ]), 'ET'].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    `<< /Type /Font /Subtype /Type1 /BaseFont /${font} >>`,
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => { offsets.push(Buffer.byteLength(pdf)); pdf += `${i + 1} 0 obj\n${body}\nendobj\n`; });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const pdfBytes = process.env.PDF_FILE
  ? readFileSync(resolve(process.env.PDF_FILE))
  : makePdf([
    'The remarkable scholar demonstrated extraordinary persistence in pursuing experimental knowledge.',
    'Curiosity and rigorous methodology transformed the obscure hypothesis into a widely accepted theory.',
    'Researchers examined the subtle phenomenon with meticulous caution and documented every observation.',
  ], FONT, SIZE);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf',
};
const server = createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  if (urlPath === '/sample.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBytes.length });
    res.end(pdfBytes); return;
  }
  const file = join(root, urlPath === '/' ? 'pdf-viewer.html' : urlPath);
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: 1 });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 300)));
  await page.addInitScript((origin) => {
    const store = {};
    const noopEvent = { addListener() {}, removeListener() {}, hasListener() { return false; } };
    const api = {
      runtime: {
        id: 'pdf-align-test', getURL: (p) => origin + '/' + String(p).replace(/^\//, ''),
        getManifest: () => ({ version: '3.2.0', name: 'PDF 生词高亮阅读器' }),
        sendMessage: async (msg) => {
          const type = msg?.type;
          const result = type === 'getWordState' ? { collected: false, collectedIn: [], known: false }
            : type === 'previewWordAction' ? { action: 'add', lemma: '', write: [], remove: [], needsConfirm: false }
              : type === 'tts' ? { spoken: false } : {};
          return { ok: true, result };
        },
        onMessage: noopEvent, onInstalled: noopEvent, onStartup: noopEvent, lastError: null,
      },
      storage: {
        local: { get: async (keys) => { const out = {}; const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(store); for (const k of list) if (k in store) out[k] = store[k]; return out; }, set: async (o) => Object.assign(store, o), remove: async () => {} },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async () => ({}), set: async () => {}, remove: async () => {}, getBytesInUse: async () => 0 },
        onChanged: noopEvent,
      },
      tabs: { create: async () => ({}), update: async () => ({}), sendMessage: async () => ({ ok: true, result: {} }) },
      i18n: { getMessage: (k) => k },
    };
    globalThis.browser = api; globalThis.chrome = api;
  }, base);

  await page.goto(`${base}/pdf-viewer.html?src=${encodeURIComponent(`${base}/sample.pdf`)}`, { waitUntil: 'domcontentloaded' });
  if (process.env.BREAK_FONT === '1') {
    // 模拟 PDF.js canvas 测量字体与 CSS 实际字体不一致（嵌入字体/特殊字族场景）
    await page.addStyleTag({ content: '.textLayer span[style*="font-family: sans-serif"]{font-family:"Segoe UI",sans-serif!important}' });
  }
  await page.waitForSelector('hnw-mark', { timeout: 25000 });
  await page.waitForTimeout(800);

  const report = await page.evaluate(() => {
    const canvas = document.querySelector('.pdf-page canvas');
    const holder = document.querySelector('.pdf-page');
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const dpr = canvas.width / parseFloat(canvas.style.width);
    const pageBox = holder.getBoundingClientRect();
    const dark = (x, y) => {
      if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return false;
      const i = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
      return img.data[i + 3] > 120 && img.data[i] < 100 && img.data[i + 1] < 100 && img.data[i + 2] < 100;
    };
    // 把 CSS 像素（相对 holder）转为 canvas 像素
    const px = (v) => v * dpr;
    const css = (v) => v / dpr;
    const rel = (el) => { const r = el.getBoundingClientRect(); return { x: r.x - pageBox.x, y: r.y - pageBox.y, w: r.width, h: r.height, right: r.right - pageBox.x }; };

    const spans = [...document.querySelectorAll('.textLayer span')].map((sp) => {
      const r = rel(sp);
      const cs = getComputedStyle(sp);
      const y0 = Math.max(0, Math.floor(px(r.y)) - 2), y1 = Math.min(canvas.height, Math.ceil(px(r.y + r.h)) + 2);
      let minX = Infinity, maxX = -1;
      for (let y = y0; y < y1; y++) for (let x = 0; x < canvas.width; x++) if (dark(x, y)) { if (x < minX) minX = x; if (x > maxX) maxX = x; }
      return {
        text: sp.textContent.slice(0, 60), domX: +r.x.toFixed(1), domRight: +r.right.toFixed(1), domW: +r.w.toFixed(1),
        offsetWidth: sp.offsetWidth, leftPct: sp.style.left, topPct: sp.style.top,
        minFont: cs.getPropertyValue('--min-font-size').trim(), totalScale: cs.getPropertyValue('--total-scale-factor').trim(),
        inkX: maxX < 0 ? null : +css(minX).toFixed(1), inkRight: maxX < 0 ? null : +css(maxX).toFixed(1),
        fontFamily: cs.fontFamily, fontSize: cs.fontSize, scaleX: cs.getPropertyValue('--scale-x').trim(),
      };
    });

    const marks = [...document.querySelectorAll('hnw-mark')];
    const overlayDivs = [...document.querySelectorAll('.hnw-pdf-overlay > div')];
    const useOverlay = overlayDivs.length > 0;
    const nodes = useOverlay ? overlayDivs : marks.map((m) => m.querySelector('hnw-w'));
    const words = nodes.map((node, i) => {
      if (!node) return null;
      const label = useOverlay ? marks[i]?.querySelector('hnw-w')?.textContent : node.textContent;
      const r = rel(node);
      const y0 = Math.max(0, Math.floor(px(r.y)) - 2), y1 = Math.min(canvas.height, Math.ceil(px(r.y + r.h)) + 2);
      const x0 = Math.max(0, Math.floor(px(r.x)) - 60), x1 = Math.min(canvas.width, Math.ceil(px(r.right)) + 60);
      // 收集窗口内所有墨迹列，按连续段分组，找与词左边缘最近的段起点
      const cols = [];
      for (let x = x0; x < x1; x++) { let hit = false; for (let y = y0; y < y1; y++) if (dark(x, y)) { hit = true; break; } cols.push(hit); }
      const blocks = [];
      let start = -1;
      for (let i = 0; i <= cols.length; i++) {
        if (i < cols.length && cols[i]) { if (start < 0) start = i; }
        else if (start >= 0) { blocks.push([css(x0 + start), css(x0 + i - 1)]); start = -1; }
      }
      const nearest = blocks.reduce((best, b) => (!best || Math.abs(b[0] - r.x) < Math.abs(best[0] - r.x) ? b : best), null);
      // 垂直：在词的 x 范围内扫描墨迹行范围（上下各扩 12 CSS px）
      const vx0 = Math.max(0, Math.floor(px(r.x))), vx1 = Math.min(canvas.width, Math.ceil(px(r.right)));
      const vy0 = Math.max(0, Math.floor(px(r.y)) - Math.round(12 * dpr)), vy1 = Math.min(canvas.height, Math.ceil(px(r.y + r.h)) + Math.round(12 * dpr));
      let inkTop = -1, inkBottom = -1;
      for (let y = vy0; y < vy1; y++) for (let x = vx0; x < vx1; x++) if (dark(x, y)) { if (inkTop < 0) inkTop = y; inkBottom = y; break; }
      return {
        word: label, x: +r.x.toFixed(1), right: +r.right.toFixed(1), w: +r.w.toFixed(1), y: +r.y.toFixed(1), h: +r.h.toFixed(1),
        inkStart: nearest ? +nearest[0].toFixed(1) : null, dx: nearest ? +(nearest[0] - r.x).toFixed(1) : null,
        inkEnd: nearest ? +nearest[1].toFixed(1) : null,
        inkTop: inkTop < 0 ? null : +css(inkTop).toFixed(1), inkBottom: inkBottom < 0 ? null : +css(inkBottom).toFixed(1),
        dyTop: inkTop < 0 ? null : +(css(inkTop) - r.y).toFixed(1),
      };
    }).filter(Boolean);
    return { dpr, canvasCssWidth: canvas.style.width, holderViewport: { x: pageBox.x, y: pageBox.y }, spans, words };
  });
  console.log(`FONT=${FONT} SIZE=${SIZE} dpr=${report.dpr} canvas=${report.canvasCssWidth}`);
  console.log('SPANS:', JSON.stringify(report.spans, null, 1));
  console.log('WORDS:', JSON.stringify(report.words, null, 1));
  if (process.env.SHOT === '1' && report.words.length) {
    const w = report.words[0];
    await page.screenshot({ path: resolve(root, '..', 'align-shot.png'), fullPage: false });
    await page.screenshot({
      path: resolve(root, '..', 'align-crop.png'),
      clip: {
        x: Math.max(0, report.holderViewport.x + w.x - 60),
        y: Math.max(0, report.holderViewport.y + w.y - 30),
        width: Math.min(900, w.w + 160), height: w.h + 60,
      },
    });
    console.log('SHOT saved for word:', w.word, w.x, w.y, w.w, w.h);
  }
  const dxs = report.words.map((w) => w.dx).filter((x) => x !== null);
  const dys = report.words.map((w) => w.dyTop).filter((x) => x !== null);
  if (dxs.length) console.log('DX min/max/avg:', Math.min(...dxs), Math.max(...dxs), +(dxs.reduce((a, b) => a + b, 0) / dxs.length).toFixed(2));
  if (dys.length) console.log('DY(top) min/max/avg:', Math.min(...dys), Math.max(...dys), +(dys.reduce((a, b) => a + b, 0) / dys.length).toFixed(2));
} finally {
  await browser.close();
  server.close();
}
