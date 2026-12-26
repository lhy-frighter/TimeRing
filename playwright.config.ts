import { defineConfig } from '@playwright/test';

/**
 * M0.5 工程安全闸门 — 桌面冒烟测试配置。
 * 只跑 Electron 冒烟（_electron 启动真实应用），workers=1 串行避免资源竞争。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  retries: 0,
  workers: 1,
  reporter: [['list']],
});
