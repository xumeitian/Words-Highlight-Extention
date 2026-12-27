import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { WxtVitest } from 'wxt/testing/vitest-plugin';

// WxtVitest 提供 fake-browser（内存版 browser.* API）、自动导入与路径别名
export default defineConfig({
  // vue()：让组件单测可以直接挂载 .vue（如凭据开关取消后的勾选状态）
  // Windows 下 Vite 会把模板中的 /icons/48.png 解析成没有盘符的 file:///icons/48.png，
  // 交给 fileURLToPath 时抛 ERR_INVALID_ARG_VALUE；组件单测只关心 DOM 行为，无需做资源 URL 转换。
  plugins: [WxtVitest(), vue({ template: { transformAssetUrls: false } })],
  test: {
    // DOM 相关单测（engine/scanner）运行在 jsdom 中
    environment: 'jsdom',
    globals: true,
    include: ['tests/unit/**/*.test.ts', 'src/**/*.test.ts'],
    // 全量并行时词书数据用例的磁盘 IO 会被其他 worker 抢占，5s 默认值偶发超时
    testTimeout: 15000,
  },
});
