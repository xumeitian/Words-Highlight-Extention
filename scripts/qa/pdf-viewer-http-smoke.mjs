/**
 * PDF 高亮阅读器本地 HTTP 冒烟测试：
 * 直接把构建产物作为静态站点打开，注入最小 chrome/browser API 桩，
 * 验证 PDF.js 文本层渲染 + 原高亮引擎在 PDF 文本层上生成 hnw-mark。
 * 用于无法用 --load-extension 加载扩展的受限环境（不替代真实浏览器扩展安装）。
 *
 * 运行：node scripts/qa/pdf-viewer-http-smoke.mjs
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { resolve, extname, join } from 'node:path';
import { chromium } from 'playwright';

const root = resolve(process.argv[2] || '.output/chrome-mv3');
if (!existsSync(join(root, 'pdf-viewer.html'))) throw new Error(`未找到 ${join(root, 'pdf-viewer.html')}，请先 npm run build`);

function makePdf(lines) {
  const content = ['BT', '/F1 14 Tf', '56 720 Td', ...lines.flatMap((line, i) => [
    i === 0 ? '' : '0 -26 Td',
    `(${line.replace(/[()\\]/g, '\\$&')}) Tj`,
  ]), 'ET'].join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

const pdfBytes = makePdf([
  'The remarkable scholar demonstrated extraordinary persistence in pursuing experimental knowledge.',
  'Curiosity and rigorous methodology transformed the obscure hypothesis into a widely accepted theory.',
  'Researchers examined the subtle phenomenon with meticulous caution and documented every observation.',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.png': 'image/png',
  '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf',
};

const server = createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
  if (urlPath === '/sample.pdf') {
    res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBytes.length });
    res.end(pdfBytes);
    return;
  }
  const file = join(root, urlPath === '/' ? 'pdf-viewer.html' : urlPath);
  if (!file.startsWith(root) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log('[page]', m.type(), m.text().slice(0, 300)); });
  page.on('pageerror', (e) => console.log('[pageerror]', e.message.slice(0, 300)));
  await page.addInitScript((origin) => {
    const store = {};
    const noopEvent = { addListener() {}, removeListener() {}, hasListener() { return false; } };
    const api = {
      runtime: {
        id: 'pdf-smoke-test',
        getURL: (p) => origin + '/' + String(p).replace(/^\//, ''),
        getManifest: () => ({ version: '3.2.0', name: 'PDF 生词高亮阅读器' }),
        sendMessage: async (msg) => {
          const type = msg?.type;
          const result = type === 'getWordState'
            ? { collected: false, collectedIn: [], known: false }
            : type === 'previewWordAction'
              ? { action: 'add', lemma: '', write: [], remove: [], needsConfirm: false }
              : type === 'tts' ? { spoken: false } : {};
          return { ok: true, result };
        },
        onMessage: noopEvent,
        onInstalled: noopEvent,
        onStartup: noopEvent,
        lastError: null,
      },
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            const list = typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(store);
            for (const k of list) if (k in store) out[k] = store[k];
            return out;
          },
          set: async (obj) => Object.assign(store, obj),
          remove: async () => {},
        },
        session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
        sync: { get: async () => ({}), set: async () => {}, remove: async () => {}, getBytesInUse: async () => 0 },
        onChanged: noopEvent,
      },
      tabs: { create: async () => ({}), update: async () => ({}), sendMessage: async () => ({ ok: true, result: {} }) },
      i18n: { getMessage: (k) => k },
    };
    globalThis.browser = api;
    globalThis.chrome = api;
  }, base);

  await page.goto(`${base}/pdf-viewer.html?src=${encodeURIComponent(`${base}/sample.pdf`)}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.textLayer span', { timeout: 25000 });
  await page.waitForSelector('hnw-mark', { timeout: 25000 });
  await page.waitForTimeout(1000);

  const stats = await page.evaluate(() => ({
    canvas: document.querySelectorAll('.pdf-page canvas').length,
    textSpans: document.querySelectorAll('.textLayer span').length,
    marks: document.querySelectorAll('hnw-mark').length,
    trMode: document.documentElement.getAttribute('data-hnw-tr'),
    lemmas: [...new Set([...document.querySelectorAll('hnw-mark')].map((m) => m.getAttribute('data-lemma')))].slice(0, 20),
    status: document.getElementById('pdf-status')?.textContent,
    sampleText: [...document.querySelectorAll('.textLayer span')].slice(0, 5).map((s) => s.textContent),
  }));
  console.log('渲染与高亮统计:', JSON.stringify(stats, null, 2));
  await page.screenshot({ path: resolve(root, '..', 'pdf-smoke.png') });
  if (stats.marks === 0) throw new Error('PDF 文本层中未生成任何生词高亮');

  // 悬停生词应打开原插件的释义卡片（卡片在 Shadow DOM 中，宿主是 0×0 定位容器）
  await page.locator('hnw-mark').first().hover();
  await page.waitForSelector('hnw-mark[data-hnw-active]', { timeout: 5000 });
  const cardText = await page.evaluate(() =>
    document.querySelector('hnw-card-host')?.shadowRoot?.querySelector('.card')?.textContent?.replace(/\s+/g, ' ').trim().slice(0, 160) ?? '',
  );
  console.log('释义卡片:', cardText);
  if (!cardText.includes('persistence') && !cardText.includes('持续')) throw new Error('PDF 生词悬停未显示释义卡片');
  console.log('PDF 文本层高亮与查词验证通过');
} finally {
  await browser.close();
  server.close();
}
