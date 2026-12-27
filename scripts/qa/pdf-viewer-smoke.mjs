/**
 * PDF 高亮阅读器真实扩展端到端冒烟测试：
 * 启动一个临时 HTTP 服务提供英文 PDF，在真实 Chromium 中通过 CDP
 * Extensions.loadUnpacked 安装构建产物，验证：
 * 1. 扩展能被 Chrome 正常加载（等价于「加载已解压的扩展程序」）
 * 2. 打开 .pdf 时后台自动跳转到扩展 PDF 阅读器
 * 3. PDF.js 成功渲染 textLayer 文本，原高亮引擎生成 hnw-mark
 * 4. 悬停生词弹出原插件的释义卡片
 *
 * 说明：品牌 Chrome 从 137 起禁用了命令行 --load-extension，因此改走 CDP
 * Extensions.loadUnpacked（需 --enable-unsafe-extension-debugging），
 * 这也是对用户手动安装路径最贴近的验证方式。
 *
 * 运行：node scripts/qa/pdf-viewer-smoke.mjs [扩展目录]
 * 可选：CHROME_PATH 指定本机 Chrome/Edge，默认用 Playwright 自带 Chromium。
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { spawn } from 'node:child_process';
import { chromium } from 'playwright';

const extDir = resolve(process.argv[2] || '.output/chrome-mv3');
if (!existsSync(resolve(extDir, 'manifest.json'))) throw new Error(`未找到 ${extDir}/manifest.json，请先 npm run build`);
const manifest = JSON.parse(readFileSync(resolve(extDir, 'manifest.json'), 'utf8'));

/** 生成一份含可选英文文本的合法单页 PDF */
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

const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdfBytes.length });
  res.end(pdfBytes);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const pdfUrl = `http://127.0.0.1:${server.address().port}/sample.pdf`;

const chromePath = process.env.CHROME_PATH || chromium.executablePath();
if (!existsSync(chromePath)) throw new Error(`找不到浏览器：${chromePath}`);
const profile = mkdtempSync(join(tmpdir(), 'hnw-pdf-e2e-'));
const debugPort = 9400 + Math.floor(Math.random() * 400);
const chrome = spawn(chromePath, [
  `--user-data-dir=${profile}`,
  `--remote-debugging-port=${debugPort}`,
  '--enable-unsafe-extension-debugging',
  '--no-first-run',
  '--no-default-browser-check',
  'about:blank',
], { stdio: 'ignore' });

let browser;
try {
  // 等待调试端口就绪
  for (let i = 0; i < 60; i++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (!browser) throw new Error('无法连接浏览器 CDP 端口');

  const cdp = await browser.newBrowserCDPSession();
  const { id: extensionId } = await cdp.send('Extensions.loadUnpacked', { path: extDir });
  const origin = `chrome-extension://${extensionId}`;
  console.log('扩展已加载:', origin, '版本', manifest.version);

  const context = browser.contexts()[0];
  // 等待扩展后台 service worker 启动（migration / 初始化）
  let sw;
  for (let i = 0; i < 60 && !sw; i++) {
    sw = context.serviceWorkers().find((w) => w.url().startsWith(origin));
    if (!sw) await new Promise((r) => setTimeout(r, 250));
  }
  if (!sw) throw new Error('扩展后台 service worker 未启动：' + context.serviceWorkers().map((w) => w.url()));
  console.log('后台已启动:', sw.url());

  // 先打开一次设置页，确保默认设置与词书已初始化
  const setup = await context.newPage();
  await setup.goto(`${origin}/options.html`);
  await setup.waitForTimeout(1000);
  await setup.close();

  let page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  // 后台在 onBeforeNavigate 阶段就 tabs.update 接管，原导航会被取消（ERR_ABORTED），属预期行为
  await page.goto(pdfUrl, { waitUntil: 'domcontentloaded' }).catch((e) => {
    if (!/ERR_ABORTED/.test(e.message)) throw e;
  });
  // 导航被取消后 frame 可能 detached，改为从 context 的页面列表里找到阅读器页面
  let viewer = null;
  for (let i = 0; i < 80 && !viewer; i++) {
    viewer = context.pages().find((p) => p.url().startsWith(`${origin}/pdf-viewer.html`)) ?? null;
    if (!viewer) await new Promise((r) => setTimeout(r, 250));
  }
  if (!viewer) {
    console.log('当前页面:', context.pages().map((p) => p.url()));
    throw new Error('后台未把 PDF 导航接管到扩展阅读器');
  }
  console.log('已自动接管 PDF:', viewer.url());
  page = viewer;
  page.on('pageerror', (e) => pageErrors.push(e.message));

  await page.waitForSelector('.textLayer span', { timeout: 25000 });
  await page.waitForSelector('hnw-mark', { timeout: 25000 });
  await page.waitForTimeout(1200);

  const stats = await page.evaluate(() => ({
    canvas: document.querySelectorAll('.pdf-page canvas').length,
    textSpans: document.querySelectorAll('.textLayer span').length,
    marks: document.querySelectorAll('hnw-mark').length,
    overlayMarks: document.querySelectorAll('.hnw-pdf-overlay > div').length,
    lemmas: [...new Set([...document.querySelectorAll('hnw-mark')].map((m) => m.getAttribute('data-lemma')))].slice(0, 20),
    status: document.getElementById('pdf-status')?.textContent,
  }));
  console.log('渲染与高亮统计:', JSON.stringify(stats, null, 2));
  if (stats.marks === 0) throw new Error('PDF 文本层中未生成任何生词高亮');
  if (stats.overlayMarks !== stats.marks) throw new Error('几何高亮覆盖层未与生词标记一一对应');

  // 悬停生词应打开原插件的释义卡片
  await page.locator('hnw-mark').first().hover();
  await page.waitForTimeout(900);
  const cardText = await page.evaluate(() => document.querySelector('hnw-card-host')?.shadowRoot?.textContent?.trim().slice(0, 100) ?? '');
  console.log('释义卡片:', cardText);
  if (!cardText) throw new Error('PDF 生词悬停未显示释义卡片');

  await page.screenshot({ path: '.output/pdf-extension-e2e.png' });
  if (pageErrors.length) console.log('页面错误:', pageErrors.slice(0, 3));
  console.log('真实扩展端到端冒烟测试通过');
} finally {
  if (browser) await browser.close().catch(() => {});
  chrome.kill();
  server.close();
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* Windows 下进程退出稍慢，忽略 */ }
}
