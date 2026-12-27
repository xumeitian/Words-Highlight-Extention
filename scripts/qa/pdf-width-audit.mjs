/**
 * PDF 高亮宽度审计：把覆盖层里每个高亮色块的左右边界，与 canvas 上该词真实字形
 * 墨迹簇（按字间小间隙聚合的墨迹列）比较，量化左右各超出多少 CSS px。
 *
 * 用法：PDF_FILE=xxx.pdf DPR=1.25 node scripts/qa/pdf-width-audit.mjs [产物目录]
 * 可选 PDF_FILE 不传则用内置 Helvetica 样例；DPR 默认 1（模拟 HiDPI）。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] || '.output/chrome-mv3');
if (!existsSync(join(root, 'pdf-viewer.html'))) throw new Error(`未找到 ${join(root, 'pdf-viewer.html')}，请先 npm run build`);
const DPR = Number(process.env.DPR || 1);
const GAP_EM = Number(process.env.GAP_EM || 0.2);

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

const FONT = process.env.FONT || 'Helvetica';
const SIZE = Number(process.env.SIZE || 14);
const LINES = process.env.PUNCT === '1'
  ? [
    'The remarkable scholar demonstrated extraordinary persistence, and "experimental" knowledge (rigorous).',
    'Curiosity; rigorous methodology transformed the obscure hypothesis into a widely accepted theory!',
    "Researchers examined the subtle phenomenon—meticulous caution—and documented every observation.",
  ]
  : [
    'The remarkable scholar demonstrated extraordinary persistence in pursuing experimental knowledge.',
    'Curiosity and rigorous methodology transformed the obscure hypothesis into a widely accepted theory.',
    'Researchers examined the subtle phenomenon with meticulous caution and documented every observation.',
  ];
const pdfBytes = process.env.PDF_FILE
  ? readFileSync(resolve(process.env.PDF_FILE))
  : makePdf(LINES, FONT, SIZE);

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
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 }, deviceScaleFactor: DPR });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 300)));
  await page.addInitScript((origin) => {
    const store = {};
    const noopEvent = { addListener() {}, removeListener() {}, hasListener() { return false; } };
    const api = {
      runtime: {
        id: 'pdf-width-test', getURL: (p) => origin + '/' + String(p).replace(/^\//, ''),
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
  await page.waitForSelector('hnw-mark', { timeout: 25000 });
  await page.waitForTimeout(800);

  const words = await page.evaluate((GAP_EM) => {
    const canvas = document.querySelector('.pdf-page canvas');
    const holder = document.querySelector('.pdf-page');
    const ctx = canvas.getContext('2d');
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const dpr = canvas.width / parseFloat(canvas.style.width);
    const pageBox = holder.getBoundingClientRect();
    const dark = (x, y) => {
      if (x < 0 || y < 0 || x >= canvas.width || y >= canvas.height) return false;
      const i = (Math.floor(y) * canvas.width + Math.floor(x)) * 4;
      return img.data[i + 3] > 120 && img.data[i] < 110 && img.data[i + 1] < 110 && img.data[i + 2] < 110;
    };
    const divs = [...document.querySelectorAll('.hnw-pdf-overlay > div')];
    const marks = [...document.querySelectorAll('.pdf-page hnw-mark')];
    return divs.map((div, i) => {
      const r = div.getBoundingClientRect();
      const x = r.x - pageBox.x, right = r.right - pageBox.x, y = r.y - pageBox.y, bottom = r.bottom - pageBox.y;
      const fontSize = r.height / 0.72;
      const label = marks[i]?.querySelector('hnw-w')?.textContent ?? '?';
      // 行带：只覆盖该行文字的下半部分（x-height 区域），避免上下行墨迹干扰
      const y0 = Math.max(0, Math.floor((y + fontSize * 0.1) * dpr));
      const y1 = Math.min(canvas.height, Math.ceil((bottom + fontSize * 0.08) * dpr));
      const W = canvas.width;
      const hit = new Uint8Array(W);
      for (let xx = 0; xx < W; xx++) {
        for (let yy = y0; yy < y1; yy++) if (dark(xx, yy)) { hit[xx] = 1; break; }
      }
      // 运行段（连续墨迹列）
      const blocks = [];
      let st = -1;
      for (let xx = 0; xx <= W; xx++) {
        if (xx < W && hit[xx]) { if (st < 0) st = xx; }
        else if (st >= 0) { blocks.push([st, xx - 1]); st = -1; }
      }
      // 按字间间隙聚簇
      const gapMax = Math.max(1, Math.round(GAP_EM * fontSize * dpr));
      const clusters = [];
      for (const b of blocks) {
        const last = clusters[clusters.length - 1];
        if (last && b[0] - last[1] - 1 <= gapMax) last[1] = b[1];
        else clusters.push([b[0], b[1]]);
      }
      // 取覆盖色块中点的簇；中点在空隙时取最近的簇
      const cx = ((x + right) / 2) * dpr;
      let best = null, bestD = Infinity;
      for (const c of clusters) {
        const d = cx < c[0] ? c[0] - cx : cx > c[1] ? cx - c[1] : 0;
        if (d < bestD) { bestD = d; best = c; }
      }
      if (!best || bestD > 2 * fontSize * dpr) return { label, miss: true, x: +x.toFixed(2), right: +right.toFixed(2), w: +(right - x).toFixed(2) };
      const ix = best[0] / dpr, ir = (best[1] + 1) / dpr;
      return {
        label, x: +x.toFixed(2), right: +right.toFixed(2), w: +(right - x).toFixed(2),
        inkX: +ix.toFixed(2), inkRight: +ir.toFixed(2), inkW: +(ir - ix).toFixed(2),
        overL: +(ix - x).toFixed(2), overR: +(right - ir).toFixed(2), overW: +((right - x) - (ir - ix)).toFixed(2),
        gapEm: +((best[0] / dpr - x) / fontSize).toFixed(3),
      };
    });
  }, GAP_EM);

  const ok = words.filter((w) => !w.miss);
  console.log(`FONT=${FONT} SIZE=${SIZE} DPR=${DPR} GAP_EM=${GAP_EM} marks=${words.length} matched=${ok.length}`);
  for (const w of ok.slice(0, 40)) {
    console.log(`${String(w.label).padEnd(16)} overL=${w.overL.toFixed(2).padStart(6)} overR=${w.overR.toFixed(2).padStart(6)} overW=${w.overW.toFixed(2).padStart(6)}  box=[${w.x}, ${w.right}] ink=[${w.inkX}, ${w.inkRight}]`);
  }
  const avg = (k) => ok.length ? +(ok.reduce((s, w) => s + w[k], 0) / ok.length).toFixed(2) : null;
  const max = (k) => ok.length ? Math.max(...ok.map((w) => w[k])).toFixed(2) : null;
  const min = (k) => ok.length ? Math.min(...ok.map((w) => w[k])).toFixed(2) : null;
  console.log(`OVER_L avg/min/max: ${avg('overL')} / ${min('overL')} / ${max('overL')}   (正值=左边超出字形)`);
  console.log(`OVER_R avg/min/max: ${avg('overR')} / ${min('overR')} / ${max('overR')}   (正值=右边超出字形)`);
  console.log(`OVER_W avg/min/max: ${avg('overW')} / ${min('overW')} / ${max('overW')}`);
} finally {
  await browser.close();
  server.close();
}
