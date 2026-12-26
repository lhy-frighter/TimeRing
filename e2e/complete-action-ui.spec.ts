/**
 * M3·D1 第七纵切 CompleteAction UI 真实页面 E2E（实验文件空间）。
 *   [E1] 创建行动 → 勾选"标记完成"打开三级弹窗 → L0"直接完成"：
 *        主进程 CompleteAction 领域命令落盘，快照 action_status=done、带 completion updated 事件；
 *   [E2] 重启后仍为 done（持久化回执驱动，非内存假象）。
 * 命令层边界（双重完成 ERR_INVALID_STATE / 不存在 / 非法差距 / 幂等重放）由
 * scripts/verify-d1-completeaction.cjs 覆盖，此处不重复。
 */
import { test, expect, _electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';

const ROOT = path.resolve(__dirname, '..');
function newTempUserData(label: string): string {
  return mkdtempSync(path.join(tmpdir(), `gp-done-${label}-`));
}
function safeCleanup(dir: string, attempt = 0): void {
  if (!dir.startsWith(tmpdir())) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch {
    if (attempt < 4) {
      const back = [200, 500, 1000, 2000][attempt];
      const start = Date.now();
      while (Date.now() - start < back) { /* busy wait */ }
      safeCleanup(dir, attempt + 1);
    }
  }
}
async function launch(userDataDir: string): Promise<{ app: ElectronApplication; page: Page }> {
  const app = await _electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod' },
    args: [ROOT, `--gp-user-data=${userDataDir}`, '--gp-storage-mode=file'],
  });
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
async function snapshotAction(page: Page, title: string) {
  return page.evaluate(async (t) => {
    const s = await window.electronAPI.gpData.session();
    const obj = (s.projection?.objects ?? []).find(
      (o: { type?: string; title?: string }) => o.type === 'action' && o.title === t,
    ) as Record<string, unknown> | undefined;
    // D3a-3-2 会话投影为裁剪 DTO（无 payload）——完成语义用 link 结构化字段观察：
    // event_type=updated + object_id 匹配 + changed_fields 含 completion_mode
    const completionEvents = (s.projection?.event_triples ?? []).filter(
      (tr: { link?: { event_type?: string | null; object_id?: string | null; changed_fields?: string[] } | null }) =>
        tr.link !== null &&
        tr.link.event_type === 'updated' &&
        tr.link.object_id === obj?.id &&
        (tr.link.changed_fields ?? []).includes('completion_mode'),
    ).length;
    return { status: obj?.action_status ?? null, completionEvents };
  }, title);
}

test.describe('M3·D1 CompleteAction UI 纵切', () => {
  test('实验闭环：勾选完成 → L0 直接完成 → 落盘 done + completion 事件 → 重启仍在', async () => {
    test.setTimeout(180_000);
    const dir = newTempUserData('exp');
    let app: ElectronApplication;
    try {
      let page: Page;
      ({ app, page } = await launch(dir));
      await expect(page).toHaveTitle(/成长合伙人/);

      await createViaQuickRecord(page, '完成纵切测试行动');
      await expect(page.getByText('完成纵切测试行动').first()).toBeVisible({ timeout: 15000 });

      // 打开三级完成弹窗（待办行勾选框）
      await page.getByRole('button', { name: '标记完成' }).first().click();
      const dialog = page.locator('.gp-scrim');
      await expect(dialog).toBeVisible();
      // 默认 L0：直接完成（不要证据/不解释/不复盘）；级别页签是 role=tab，提交键才是 role=button
      await dialog.getByRole('button', { name: '直接完成' }).click();
      await expect(dialog).toBeHidden({ timeout: 10000 });

      // 主进程快照：done + 恰好 1 条 completion updated 事件
      await expect.poll(() => snapshotAction(page, '完成纵切测试行动'), { timeout: 10000 })
        .toEqual({ status: 'done', completionEvents: 1 });

      await app.close();

      // 重启：水合后仍 done
      ({ app, page } = await launch(dir));
      await expect(page).toHaveTitle(/成长合伙人/);
      await expect.poll(() => snapshotAction(page, '完成纵切测试行动'), { timeout: 15000 })
        .toEqual({ status: 'done', completionEvents: 1 });
      await app.close();
    } finally {
      try { await app?.close(); } catch { /* already closed */ }
      safeCleanup(dir);
    }
  });
});
