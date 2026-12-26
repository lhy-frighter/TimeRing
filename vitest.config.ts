import { defineConfig } from 'vitest/config';

// e2e（Playwright Electron 冒烟）由 `npm run e2e` 跑，不进 vitest
// fixtures/** 是 Builder 的**目标仓库**（M6B-1），由 Builder 宿主用 `node <test file>`
// 在一次性隔离副本里运行，不是本仓的测试套件——不得被 vitest 收集。
export default defineConfig({
  test: {
    exclude: ['**/node_modules/**', 'e2e/**', 'fixtures/**', '**/dist/**', '**/release/**'],
  },
});
