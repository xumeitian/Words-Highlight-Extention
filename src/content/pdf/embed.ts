import { sendToBackground } from '@/core/messaging';
import { registerSiteSkipRule } from '@/content/engine/dom';

/**
 * 网页中内嵌 PDF（<embed type="application/pdf"> / <object> / <iframe src="*.pdf">）的快捷入口：
 * Chrome 原生查看器在跨源 iframe 里运行，内容脚本无法标注，故在 PDF 区域右上角放一个按钮，
 * 点按后在新标签页打开扩展的 PDF 高亮阅读器。
 */
const BTN_CLASS = 'hnw-pdf-open-btn';
const WRAP_CLASS = 'hnw-pdf-open-wrap';
const STYLE_ID = 'hnw-pdf-embed-css';
const SELECTOR = 'embed[type="application/pdf"],object[type="application/pdf"],iframe[src]';

export function setupEmbeddedPdfButtons(doc: Document): () => void {
  registerSiteSkipRule((el) => el.classList.contains(BTN_CLASS) || el.classList.contains(WRAP_CLASS));
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent =
      `.${WRAP_CLASS}{position:absolute;top:8px;right:8px;z-index:2147483000;line-height:1}` +
      `.${BTN_CLASS}{appearance:none;border:1px solid rgba(255,255,255,.6);border-radius:8px;` +
      `background:rgba(30,36,48,.92);color:#fff;font:600 12px/1.4 system-ui,-apple-system,sans-serif;` +
      `padding:6px 10px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.3)}` +
      `.${BTN_CLASS}:hover{background:#2563eb}`;
    (doc.head ?? doc.documentElement).appendChild(style);
  }

  const scan = () => {
    if (!doc.body) return;
    for (const el of doc.querySelectorAll<HTMLElement>(SELECTOR)) {
      if (el.dataset.hnwPdfDone) continue;
      const raw = el.getAttribute('src') || el.getAttribute('data') || '';
      if (!raw || el.getAttribute('type') !== 'application/pdf') continue;
      let href = '';
      try { href = new URL(raw, location.href).href; } catch { continue; }
      let path = '';
      try { path = new URL(href).pathname; } catch { continue; }
      if (!/\.pdf$/i.test(path)) continue;
      el.dataset.hnwPdfDone = '1';
      const parent = el.parentElement;
      if (!parent || parent === doc.body) continue;
      const view = doc.defaultView;
      if (view && view.getComputedStyle(parent).position === 'static') parent.style.position = 'relative';
      const wrap = doc.createElement('div');
      wrap.className = WRAP_CLASS;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = BTN_CLASS;
      btn.textContent = '用生词高亮打开 PDF';
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        void sendToBackground('openPdfViewer', { url: href });
      });
      wrap.appendChild(btn);
      parent.insertBefore(wrap, el.nextSibling);
    }
  };

  const observer = new MutationObserver(scan);
  if (doc.body) observer.observe(doc.body, { childList: true, subtree: true });
  scan();
  return () => observer.disconnect();
}
