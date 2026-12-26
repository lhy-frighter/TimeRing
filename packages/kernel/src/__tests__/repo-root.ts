import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 仓库根目录，**由本文件位置推导，不依赖进程 cwd**。
 *
 * 为什么需要它：`npm test` 走 npm workspaces 执行，vitest 的 cwd 是包目录
 * （`packages/kernel`），而这些测试要用 createRequire 按**真实路径**加载
 * `electron/lib/**` 下的主进程 CommonJS 实现。原先写的是 `process.cwd()`，
 * 于是只有在仓库根手动跑 vitest 时才通过 —— 干净克隆执行 `npm ci && npm test`
 * 会有 10 组 suite 直接加载失败（D1 发布阻断项）。
 */
export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** 拼一个仓库根相对路径（POSIX 风格片段即可，Windows 上由 path 决定分隔符）。 */
export function repoPath(...segments: string[]): string {
  return resolve(REPO_ROOT, ...segments);
}
