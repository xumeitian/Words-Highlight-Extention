import { browser } from 'wxt/browser';
import { getSettings } from '@/core/settings/store';

/**
 * 浏览器打开 PDF 时自动接管到扩展内置的 PDF.js 阅读器：
 * Chrome/Edge 原生 PDF 查看器是浏览器内部扩展，内容脚本无法访问其文本层，
 * 因此在这里把导航改写到 pdf-viewer.html，由阅读器渲染 textLayer 并复用网页高亮引擎。
 *
 * 三条互补的入口，覆盖多数打开方式：
 * 1. webNavigation.onBeforeNavigate：地址以 .pdf 结尾（含查询参数、file://）
 * 2. webRequest.onHeadersReceived：服务器以 application/pdf 返回的 URL（不一定带 .pdf 后缀）
 * 3. tabs.onUpdated：兜底前两者与导航提交的竞态
 */

const REDIRECT_TTL_MS = 4000;
const recentRedirects = new Map<number, { url: string; at: number }>();

/** 判断 URL 路径是否指向 PDF 文件（忽略查询串与大小写） */
export function isPdfUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return false;
    let path = u.pathname;
    try { path = decodeURIComponent(path); } catch { /* 保留原样 */ }
    return /\.pdf$/i.test(path);
  } catch {
    return false;
  }
}

/** 是否为本扩展的 PDF 阅读器页面 */
export function isPdfViewerUrl(url: string): boolean {
  return url.startsWith(browser.runtime.getURL('/pdf-viewer.html' as '/'));
}

/** 生成阅读器地址，源 URL 作为参数传入 */
export function viewerUrlFor(url: string): string {
  return `${browser.runtime.getURL('/pdf-viewer.html' as '/')}?src=${encodeURIComponent(url)}`;
}

/** 是否应把这次导航改写为阅读器 */
export async function shouldRedirectToPdfViewer(tabId: number, url: string): Promise<boolean> {
  if (tabId < 0 || isPdfViewerUrl(url) || !isPdfUrl(url)) return false;
  const rec = recentRedirects.get(tabId);
  if (rec && rec.url === url && Date.now() - rec.at < REDIRECT_TTL_MS) return false;
  const settings = await getSettings();
  return !!settings.enabled && !!settings.pdf.autoOpen;
}

/** 执行改写（三个入口共用，带去重与异常兜底） */
export async function redirectTabToPdfViewer(tabId: number, url: string): Promise<boolean> {
  if (!(await shouldRedirectToPdfViewer(tabId, url))) return false;
  recentRedirects.set(tabId, { url, at: Date.now() });
  const target = viewerUrlFor(url);
  try {
    await browser.tabs.update(tabId, { url: target });
    return true;
  } catch (e) {
    console.warn('[hnw] 接管 PDF 打开失败', e);
    return false;
  }
}

/** 注册监听：必须在 background 启动的同步阶段调用；某些运行环境（测试桩/移动端）API 不可用时静默跳过 */
export function setupPdfRedirect(): void {
  try {
    browser.webNavigation?.onBeforeNavigate?.addListener((details) => {
      if (details.frameId !== 0) return;
      void redirectTabToPdfViewer(details.tabId, details.url);
    });
  } catch (e) { console.warn('[hnw] webNavigation 监听不可用', e); }

  try {
    browser.tabs?.onUpdated?.addListener((tabId, changeInfo) => {
      if (!changeInfo.url) return;
      void redirectTabToPdfViewer(tabId, changeInfo.url);
    });
  } catch (e) { console.warn('[hnw] tabs.onUpdated 监听不可用', e); }

  // 服务器返回 application/pdf 但 URL 不带 .pdf 后缀的情况（如 /download?id=123）
  try {
    browser.webRequest?.onHeadersReceived?.addListener((details): undefined => {
      if (details.type !== 'main_frame' || details.tabId < 0 || isPdfViewerUrl(details.url) || isPdfUrl(details.url)) return undefined;
      const ct = details.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value ?? '';
      if (!/application\/pdf/i.test(ct)) return undefined;
      void redirectTabToPdfViewer(details.tabId, details.url);
      return undefined;
    }, { urls: ['http://*/*', 'https://*/*'], types: ['main_frame'] });
  } catch (e) { console.warn('[hnw] webRequest 监听不可用', e); }
}
