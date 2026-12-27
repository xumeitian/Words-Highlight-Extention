import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing/fake-browser';
import { createDefaultSettings } from '@/core/settings/defaults';
import { STORAGE_KEYS } from '@/core/storage/keys';
import {
  isPdfUrl,
  isPdfViewerUrl,
  redirectTabToPdfViewer,
  shouldRedirectToPdfViewer,
  viewerUrlFor,
} from '@/background/pdf-redirect';

beforeEach(() => {
  fakeBrowser.reset();
  vi.restoreAllMocks();
});

describe('PDF 打开接管', () => {
  it('仅把 http/https/file 下路径以 .pdf 结尾的地址识别为 PDF（忽略大小写与查询参数）', () => {
    expect(isPdfUrl('https://example.com/paper.PDF?page=2')).toBe(true);
    expect(isPdfUrl('http://localhost:8080/docs/a%20b.pdf')).toBe(true);
    expect(isPdfUrl('file:///C:/Books/English%20Reading.pdf')).toBe(true);
    expect(isPdfUrl('https://example.com/article.pdf.html')).toBe(false);
    expect(isPdfUrl('https://example.com/download?id=42')).toBe(false);
    expect(isPdfUrl('chrome-extension://abc/file.pdf')).toBe(false);
  });

  it('阅读器地址带原始 PDF 源地址，且不会二次接管自己', () => {
    const src = 'https://example.com/files/lesson.pdf?token=abc';
    const viewer = viewerUrlFor(src);
    expect(viewer).toContain('/pdf-viewer.html?src=');
    expect(viewer).toContain(encodeURIComponent(src));
    expect(isPdfViewerUrl(viewer)).toBe(true);
    expect(isPdfViewerUrl(src)).toBe(false);
    expect(isPdfUrl(viewer)).toBe(false);
  });

  it('设置开启时接管，关闭或扩展总开关关闭时不接管', async () => {
    await fakeBrowser.storage.local.set({ [STORAGE_KEYS.settings]: createDefaultSettings() });
    expect(await shouldRedirectToPdfViewer(1, 'https://example.com/a.pdf')).toBe(true);

    const off = createDefaultSettings();
    off.pdf.autoOpen = false;
    await fakeBrowser.storage.local.set({ [STORAGE_KEYS.settings]: off });
    expect(await shouldRedirectToPdfViewer(1, 'https://example.com/a.pdf')).toBe(false);

    const disabled = createDefaultSettings();
    disabled.enabled = false;
    await fakeBrowser.storage.local.set({ [STORAGE_KEYS.settings]: disabled });
    expect(await shouldRedirectToPdfViewer(1, 'https://example.com/a.pdf')).toBe(false);
  });

  it('同一标签页同一地址短时间内只接管一次，避免导航回调循环', async () => {
    await fakeBrowser.storage.local.set({ [STORAGE_KEYS.settings]: createDefaultSettings() });
    const update = vi.spyOn(fakeBrowser.tabs, 'update').mockResolvedValue({} as never);
    const url = 'https://example.com/once.pdf';
    expect(await redirectTabToPdfViewer(7, url)).toBe(true);
    expect(await redirectTabToPdfViewer(7, url)).toBe(false);
    expect(update).toHaveBeenCalledTimes(1);
    expect(String(update.mock.calls[0]?.[1]?.url)).toContain('/pdf-viewer.html?src=');
  });
});
