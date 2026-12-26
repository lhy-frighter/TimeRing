/**
 * M0.5 桌面冒烟测试（Playwright _electron 启动真实应用）。
 *
 * 隔离纪律（0008 约束）：
 *   - 每个用例使用专属临时 userData（--gp-user-data=...，主进程 app.setPath 重定向）；
 *   - 禁止触碰正式用户目录（正式 profile 从不在测试中启动）；
 *   - 清理前校验路径确在系统临时目录内。
 *
 * 用例：
 *   1. 启动渲染：主窗口出现、主界面可见、安全桥暴露面为白名单。
 *   2. 记录数据 + 重启持久化：UI 记一条"正在做"→ 关闭进程 → 同目录重启 → 数据仍在。
 *   3. 密钥迁移与泄漏断言：旧明文 gp:model-config → 启动迁移 → 渲染层无明文、
 *      主进程密钥库 hasKey=true 且文件无明文、重启后密钥仍在。
 */
import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
const FAKE_KEY = 'sk-e2e-fake-key-1234567890';

function newTempUserData(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `gp-e2e-${label}-`));
}

async function safeCleanup(dir: string): Promise<void> {
  // 清理守卫：只允许删除系统临时目录内的路径。
  // Windows 下 app.close() 后 Chromium 缓存句柄可能延迟释放（EPERM/EBUSY），退避重试。
  if (!dir.startsWith(tmpdir())) return;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if (attempt === 5) console.warn('临时目录清理失败（可手动删除）:', dir, e);
      else await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}

async function launch(userDataDir: string): Promise<{ app: ElectronApplication; page: Page }> {
  // D-017.9：build 后立即启动可能因 Windows 文件句柄/AV 扫描时序瞬时失败——
  // 测试自身内建重试保证基线确定性（不依赖"失败后人工重跑"）
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const app = await _electron.launch({
        args: ['.', `--gp-user-data=${userDataDir}`],
        cwd: ROOT,
        env: { ...process.env, ELECTRON_MODE: 'prod' },
      });
      const page = await app.firstWindow();
      await page.waitForLoadState('domcontentloaded');
      return { app, page };
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw lastErr;
}

/** 递归收集文件（相对路径） */
function listFiles(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = base ? `${base}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else out.push(rel);
  }
  return out;
}

/** 泄漏断言：userData 内（LevelDB 内部文件除外——见演练记录的已知限制）不含明文密钥 */
function assertNoPlaintextKey(userDataDir: string): void {
  for (const rel of listFiles(userDataDir)) {
    if (rel.includes('Local Storage') || rel.includes('Session Storage')) continue;
    const buf = readFileSync(path.join(userDataDir, rel));
    expect(
      buf.includes(Buffer.from(FAKE_KEY, 'utf-8')),
      `明文密钥泄漏在 userData 文件: ${rel}`,
    ).toBe(false);
  }
}

test.describe('M0.5 桌面冒烟', () => {
  test('1. 启动渲染 + 安全桥白名单', async () => {
    const dir = newTempUserData('launch');
    try {
      const { app, page } = await launch(dir);
      await expect(page).toHaveTitle(/成长合伙人/);
      await expect(page.getByText('此刻', { exact: true }).first()).toBeVisible();

      // 安全桥结构断言：gpSecure 暴露面必须恰好是白名单（无读密钥/执行通道）
      const surface = await page.evaluate(() => {
        const api = (window as unknown as { electronAPI?: { gpSecure?: Record<string, unknown> } }).electronAPI;
        return api?.gpSecure ? Object.keys(api.gpSecure).sort() : null;
      });
      expect(surface).toEqual(['deleteKey', 'keyStatus', 'openaiProxy', 'registerEndpoints', 'setKey']);

      await app.close();
    } finally {
      await safeCleanup(dir);
    }
  });

  test('2. UI 记录数据 → 重启后数据仍在', async () => {
    const dir = newTempUserData('persist');
    try {
      const { app, page } = await launch(dir);
      await expect(page.getByText('此刻', { exact: true }).first()).toBeVisible();

      // 记录一条"正在做"
      await page.getByRole('button', { name: '记录' }).first().click();
      const textarea = page.locator('textarea[placeholder*="正在做什么"]');
      await expect(textarea).toBeVisible();
      await textarea.fill('e2e 冒烟测试条目');
      await page.getByRole('button', { name: '保存' }).click();
      await expect(page.getByText('e2e 冒烟测试条目').first()).toBeVisible();
      await app.close();

      // 同一 userData 重启 → 数据仍在
      const relaunch = await launch(dir);
      await expect(page2(relaunch.page).getByText('e2e 冒烟测试条目').first()).toBeVisible();
      await relaunch.app.close();
    } finally {
      await safeCleanup(dir);
    }
  });

  test('3. 旧明文密钥迁移 + 渲染层/文件双重泄漏断言', async () => {
    const dir = newTempUserData('keys');
    try {
      const { app, page } = await launch(dir);
      await expect(page.getByText('此刻', { exact: true }).first()).toBeVisible();

      // 伪造"旧版本明文密钥"
      await page.evaluate((key) => {
        localStorage.setItem(
          'gp:model-config',
          JSON.stringify({ deepseekApiKey: key, deepseekBaseUrl: 'https://api.deepseek.com', deepseekModel: 'deepseek-chat' }),
        );
      }, FAKE_KEY);
      await page.reload();
      await expect(page.getByText('此刻', { exact: true }).first()).toBeVisible();

      // 渲染层语义断言：明文已清除，且 localStorage 永不回读出密钥
      const state = await page.evaluate(() => {
        const raw = localStorage.getItem('gp:model-config') ?? '';
        const api = (window as unknown as {
          electronAPI?: { gpSecure?: { keyStatus(): Promise<{ hasKey: boolean; encryptionAvailable: boolean }> } };
        }).electronAPI?.gpSecure;
        return api!.keyStatus().then((s) => ({
          rawContainsKey: raw.includes('sk-e2e-fake-key'),
          rawText: raw,
          hasKey: s.hasKey,
        }));
      });
      expect(state.rawContainsKey).toBe(false);
      expect(state.rawText).not.toContain('deepseekApiKey');
      expect(state.hasKey).toBe(true);
      await app.close();

      // 文件级断言：userData 内无明文密钥（LevelDB 除外，见演练记录）
      assertNoPlaintextKey(dir);

      // 重启后密钥仍在（加密持久化）
      const relaunch = await launch(dir);
      const hasKeyAfterRestart = await relaunch.page.evaluate(() => {
        const api = (window as unknown as {
          electronAPI?: { gpSecure?: { keyStatus(): Promise<{ hasKey: boolean }> } };
        }).electronAPI?.gpSecure;
        return api!.keyStatus().then((s) => s.hasKey);
      });
      expect(hasKeyAfterRestart).toBe(true);
      await relaunch.app.close();
    } finally {
      await safeCleanup(dir);
    }
  });
});

/** 兼容辅助：保持 page 变量语义清晰 */
function page2(p: Page): Page {
  return p;
}
