<script setup lang="ts">
import { browser } from 'wxt/browser';
import SegmentedControl from '@/ui/components/SegmentedControl.vue';
import SettingRow from '@/ui/components/SettingRow.vue';
import SettingsSection from '@/ui/components/SettingsSection.vue';
import ToggleSwitch from '@/ui/components/ToggleSwitch.vue';
import { useOptions } from '../lib/context';

/**
 * PDF 阅读器配置（v3.2 新增）：浏览器原生 PDF 查看器由 Chrome 内置扩展实现，
 * 内容脚本无法读取其文本层，因此改用扩展内置的 PDF.js 阅读器接管 PDF 打开，
 * 并直接复用网页高亮引擎、释义卡片、词书与熟词本。
 */
const { settings } = useOptions();

async function openLocalPdf() {
  await browser.tabs.create({ url: browser.runtime.getURL('/pdf-viewer.html' as '/') });
}
</script>

<template>
  <SettingsSection id="pdf" title="PDF 文件中的生词" description="打开浏览器里的 PDF 时，用 PDF.js 渲染可标注文本层并复用同一套词书与高亮样式">
    <ToggleSwitch
      v-model="settings.pdf.autoOpen"
      label="自动用生词高亮阅读器打开 PDF"
      description="打开 .pdf 链接或服务器返回 application/pdf 时自动接管；关闭后仍可在 PDF 链接上右键选择“用生词高亮打开 PDF”"
    />
    <SettingRow
      label="PDF 中的行内译文"
      :description="settings.pdf.inlineMode === 'hover'
        ? '悬停生词时在词上方浮出小字释义，不改变 PDF 原有文字位置；点按/悬停仍可打开完整释义卡片'
        : '只显示高亮，悬停或点按生词打开释义卡片'"
      stack
    >
      <SegmentedControl
        v-model="settings.pdf.inlineMode"
        :options="[
          { value: 'hover', label: '悬停小标注' },
          { value: 'off', label: '仅高亮与卡片' },
        ]"
      />
    </SettingRow>
    <div class="links">
      <button type="button" class="btn" @click="openLocalPdf">打开本地 PDF 文件</button>
    </div>
    <ul class="notes muted">
      <li>会自动沿用当前启用的词书、熟词本、高亮样式与卡片设置；标为熟词后 PDF 中也不再高亮。</li>
      <li>本地 <code>file://</code> PDF 若无法直接读取，可在阅读器中手动选择文件，或在扩展详情中开启“允许访问文件 URL”。</li>
      <li>网页中内嵌的 PDF 会在旁边显示“在生词高亮阅读器中打开”按钮；浏览器原生查看器不显示本扩展的高亮。</li>
    </ul>
  </SettingsSection>
</template>

<style scoped>
.links { display: flex; flex-wrap: wrap; gap: 8px; }
.links .btn { text-decoration: none; color: var(--text); }
.notes { margin: 0; padding: 8px 12px 8px 26px; border-radius: 10px; background: var(--surface-2); font-size: 12px; display: flex; flex-direction: column; gap: 2px; }
</style>
