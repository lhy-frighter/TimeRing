/**
 * M3·D1 CreateAction UI 纵切真实页面 E2E。
 *
 * 实验闭环（gp:flags.experimentalFileStorage=true + 隔离 userData）：
 *   [E1] 正常创建：保存→回执→此刻页出现且只出现一次；业务 localStorage 键冻结；草稿对账移除
 *   [E2] 双击保存：session 快照中同名 Action 恰好 1 条（幂等键 + saving 防护）；重启仍在
 *   [E3] 重启：快照水合后行动仍在
 * 非实验模式：
 *   [N1] 不产生 growth-data 文件写入；行动照常落 localStorage（旧权威路径不变）
 * 命令级边界（Link/Unlink/Reassign/withdrawn 拒绝/scope fail-closed）由
 * scripts/verify-d1-link-unlink.cjs 覆盖；失败注入与 stale 的真实页面案例由
 * 适配器回滚单测与命令层脚本覆盖——此处不重复造假。
 */
import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync, existsSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');

function newTempUserData(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `gp-ui-${label}-`));
}
function safeCleanup(dir: string, attempt = 0): void {
  if (!dir.startsWith(tmpdir())) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows 句柄延迟释放（D-017.9 族）：退避重试；最终失败不影响测试结论（系统临时目录会回收）
    if (attempt < 4) {
      const back = [200, 500, 1000, 2000][attempt];
      const waitAt = Atomics.wait;
      void waitAt;
      const start = Date.now();
      while (Date.now() - start < back) { /* busy wait（测试进程内可接受） */ }
      safeCleanup(dir, attempt + 1);
    }
  }
}
async function launch(userDataDir: string, opts: { experimental?: boolean } = {}): Promise<{ app: ElectronApplication; page: Page }> {
  const args = [ROOT, `--gp-user-data=${userDataDir}`];
  if (opts.experimental) args.push('--gp-storage-mode=file'); // 存储模式由主进程启动参数决定（P0-1）
  const app = await _electron.launch({ cwd: ROOT, env: { ...process.env, ELECTRON_MODE: 'prod' }, args });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}
async function createViaQuickRecord(page: Page, title: string): Promise<void> {
  await page.getByRole('button', { name: '记录' }).first().click();
  const panel = page.locator('.gp-panel-frosted');
  await panel.getByRole('button', { name: /行动/ }).first().click();
  await panel.locator('textarea[placeholder*="下一步"]').fill(title);
  await panel.getByRole('button', { name: /保存/ }).click();
}
async function countActionInSnapshot(page: Page, title: string): Promise<number> {
  return page.evaluate(async (t) => {
    const s = await window.electronAPI.gpData.session();
    return (s.projection?.objects ?? []).filter(
      (o: { type?: string; title?: string }) => o.type === 'action' && o.title === t,
    ).length;
  }, title);
}

test.describe('M3·D1 CreateAction UI 纵切', () => {
  test('实验闭环：创建 → 只出现一次 → 业务 localStorage 冻结 → 重启持久', async () => {
    test.setTimeout(180_000);
    const dir = newTempUserData('exp');
    try {
      let { app, page } = await launch(dir, { experimental: true });
      await expect(page).toHaveTitle(/成长合伙人/);

      await createViaQuickRecord(page, 'UI纵切测试行动');
      // 回执到达 → 弹窗自动关闭 → 此刻页出现
      await expect(page.getByText('UI纵切测试行动').first()).toBeVisible({ timeout: 15000 });
      // 权威计数以主进程快照为准（页面可多处投影同一对象，如台账+待办）
      expect(await countActionInSnapshot(page, 'UI纵切测试行动')).toBe(1);

      // 业务 localStorage 键冻结（P0-2）：gp:action-drafts 不存在；不存在 gp:raw-materials / gp:event-ledger
      const ls = await page.evaluate(() => ({
        raw: localStorage.getItem('gp:raw-materials'),
        events: localStorage.getItem('gp:event-ledger'),
        actionDrafts: localStorage.getItem('gp:action-drafts'),
        gpKeys: Object.keys(localStorage).filter((k) => k.startsWith('gp:')).sort(),
      }));
      expect(ls.raw).toBeNull();
      expect(ls.events).toBeNull();
      expect(ls.actionDrafts).toBeNull(); // P0-2：草稿在主进程草稿区，不在 localStorage
      await app.close();

      // 重启：快照水合后行动仍在（实验模式由主进程启动参数决定，会话间一致）
      const relaunch = await launch(dir, { experimental: true });
      await expect(relaunch.page.getByText('UI纵切测试行动').first()).toBeVisible({ timeout: 15000 });
      expect(await countActionInSnapshot(relaunch.page, 'UI纵切测试行动')).toBe(1);
      await relaunch.app.close();
    } finally {
      safeCleanup(dir);
    }
  });

  test('双击保存只产生一个 Action（session 快照硬校验）', async () => {
    test.setTimeout(120_000);
    const dir = newTempUserData('dbl');
    try {
      let { app, page } = await launch(dir, { experimental: true });
      await expect(page).toHaveTitle(/成长合伙人/);

      await page.getByRole('button', { name: '记录' }).first().click();
      const panel = page.locator('.gp-panel-frosted');
      await panel.getByRole('button', { name: /行动/ }).first().click();
      await panel.locator('textarea[placeholder*="下一步"]').fill('双击防重测试');
      const save = panel.getByRole('button', { name: /保存/ });
      // 连续两击（第二击在 saving 中被禁用/防护）
      await save.click();
      await save.click({ timeout: 300 }).catch(() => { /* 已禁用即预期 */ });
      await expect(page.getByText('双击防重测试').first()).toBeVisible({ timeout: 15000 });
      expect(await countActionInSnapshot(page, '双击防重测试')).toBe(1);
      await app.close();

      const again = await launch(dir, { experimental: true });
      expect(await again.page.getByText('双击防重测试').count()).toBe(1);
      expect(await countActionInSnapshot(again.page, '双击防重测试')).toBe(1);
      await again.app.close();
    } finally {
      safeCleanup(dir);
    }
  });


  test('主进程已提交但 renderer 未收到回执 → 重启对账不重复创建', async () => {
    test.setTimeout(120_000);
    const dir = newTempUserData('reconcile');
    try {
      const { app, page } = await launch(dir, { experimental: true });
      await expect(page).toHaveTitle(/成长合伙人/);
      // 模拟"崩溃前"序列：登记草稿 → 命令已提交（但 UI 没走删草稿流程）
      await page.evaluate(async () => {
        const api = window.electronAPI.gpData;
        // 新身份模型：草稿带 submission_idempotency_key，与命令提交键一致才会被重启对账判为已提交
        await api.saveDraft({ draft_id: 'crash-draft-1', submission_idempotency_key: 'crash-key-1', title: '对账行动', due_date: null });
        await api.command({ command: 'CreateAction', scope: 'local', input: { title: '对账行动' }, idempotencyKey: 'crash-key-1' });
      });
      await app.close();

      // 重启：水合 + 草稿对账（事件幂等键命中 → 删除草稿）；Action 只有一条
      const relaunch = await launch(dir, { experimental: true });
      await expect(relaunch.page.getByText('对账行动').first()).toBeVisible({ timeout: 15000 });
      expect(await countActionInSnapshot(relaunch.page, '对账行动')).toBe(1);
      const drafts = await relaunch.page.evaluate(async () => {
        const s = await window.electronAPI.gpData.session();
        return (s as unknown as { drafts?: unknown[] }).drafts ?? [];
      });
      expect(drafts.length).toBe(0);
      await relaunch.app.close();
    } finally {
      safeCleanup(dir);
    }
  });

  test('非实验模式不产生文件写入（旧权威路径不变）', async () => {
    test.setTimeout(120_000);
    const dir = newTempUserData('legacy');
    try {
      const { app, page } = await launch(dir);
      await expect(page).toHaveTitle(/成长合伙人/);
      await createViaQuickRecord(page, '常规路径行动');
      await expect(page.getByText('常规路径行动').first()).toBeVisible({ timeout: 15000 });
      expect(await page.evaluate(() => localStorage.getItem('gp:raw-materials'))).not.toBeNull();
      await app.close();
      expect(existsSync(path.join(dir, 'growth-data'))).toBe(false);
      expect(readdirSync(dir).filter((n) => n.startsWith('growth-')).length).toBe(0);
    } finally {
      safeCleanup(dir);
    }
  });
});
