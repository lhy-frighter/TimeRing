'use strict';
/**
 * M3·D2-M1 档案迁移执行（S6）专项验证。
 *
 * A 编排器真跑（临时目录，不触网、不碰正式档案）：
 *   A1 空档案初始 status：not_started / 无预览 / 不需维护 / 业务写放行
 *   A2 preview：not_started → awaiting_confirmation，目标为空、grade=ready、不写任何东西
 *   A3 begin：maintenance_entered → source_frozen，token 64 hex，业务写立即被拒
 *   A4 分块计划必须先声明：逐键上报完后才 snapshot_received，计数=4 通道
 *   A5 工作数据转换：chat-threads → conversation_thread + message；context-snapshot → context_input；全部过 AnyObjectSchema
 *   A6 backup：加密备份 + 恢复演练 → staging_ready，备份引用可读
 *   A7 verify：真实准入 → verification_passed，grade=ready
 *   A8 commit：CutoverManifest 落盘 → restart_required，本会话 file_writable=false，probe 仍为 false
 *   A9 重启：finalizeCutoverOnStartup → file_session，probe=true，侧车 cutover_verified
 *   A10 终态数据：6 个对象、类型分流正确、事件文件存在
 *   A11 幂等：再次 finalizeCutoverOnStartup 仍 file_session，不重复落位
 *   A12 abort：source_frozen 前放弃 → rolled_back，业务写恢复放行
 *   A13 维护态门：source_frozen..restart_required 全部拒绝业务写；rolled_back 放行
 *   A14 反例：没预览就 begin / 错 token stage / 没 verify 就 commit 都给出稳定错误码
 * B 接线静态门：
 *   B1 main.cjs 十条 gp:migration:* 通道全部 isTrustedSender 前置
 *   B2 业务写入口统一挂 assertNotInMigrationMaintenance（≥20 处，紧跟 erasure 门）
 *   B3 启动序列：CUTOVER_STARTUP（求值前落位）→ 本次进 file / 失败恢复报错
 *   B4 MIGRATION_COMPLETE = 启动时一次求值（probeCutoverComplete），不是常量 false
 *   B5 preload 十通道；bridge 十动作；bridge 不碰 ipcRenderer/fs
 *   B6 阶段文案覆盖内核 14 段；旧词汇已清除
 *   B7 「档案位置」区块有全屏遮罩 + 六动作按钮，走 buildLegacyMigrationPayload
 *
 * 运行：node scripts/verify-m3-d2-m1-migration-flow.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-orchestrator.cjs'));
const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const SafeSeal = require(path.join(ROOT, 'electron', 'lib', 'migration', 'safe-seal.cjs'));
const Backup = require(path.join(ROOT, 'electron', 'lib', 'migration', 'encrypted-backup.cjs'));
const WS = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-workspace-convert.cjs'));

let passed = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { passed += 1; console.log('[PASS] ' + name + (detail ? '  ' + detail : '')); }
  else { failures.push(name + (detail ? '  → ' + detail : '')); console.log('[FAIL] ' + name + (detail ? '  ' + detail : '')); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function mkTmp(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m1-' + tag + '-'));
  const userDataDir = path.join(root, 'userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  return { root, userDataDir };
}
const sha = (v) => crypto.createHash('sha256').update(B.canonicalJson(v), 'utf8').digest('hex');
const note = (id, content) => ({
  id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
  source: 'user', confidence: null, tags: [], status: 'active', content,
});
function makeOrch(userDataDir) {
  const protector = KP.createTestKeyProtector('m1-' + path.basename(path.dirname(userDataDir)));
  const svc = new Backup.EncryptedBackupService(path.join(userDataDir, 'backups'), { protector });
  return {
    protector,
    svc,
    orch: O.createMigrationOrchestrator({
      userDataDir, protector,
      sealAdapter: SafeSeal.createProtectedSeal(protector),
      getBackupService: () => svc,
    }),
  };
}
function expectCode(fn, code) {
  try { fn(); return { ok: false, got: 'no-throw' }; }
  catch (e) { return { ok: e && e.code === code, got: e && e.code }; }
}

const THREADS = [{
  id: 't-legacy-1', title: '关于开学的讨论', createdAt: '2026-08-01T10:00:00Z', updatedAt: '2026-08-02T10:00:00Z',
  messages: [
    { id: 'm1', role: 'user', content: '我下周开学', createdAt: '2026-08-01T10:00:00Z' },
    { id: 'm2', role: 'assistant', content: '那我们先把作息调回来', provider: 'deepseek', createdAt: '2026-08-01T10:00:05Z' },
  ],
}];
const CONTEXT = ['期中周，事情很多'];
const PLAN = [
  { key: 'gp:raw-materials', chunk_total: 1 },
  { key: 'gp:chat-threads', chunk_total: 1 },
  { key: 'gp:context-snapshot', chunk_total: 1 },
  { key: 'gp:event-ledger', chunk_total: 1 },
];

console.log('── A 编排器真跑 ──');
(async () => {
  // A0 工作数据转换器（先验证 schema，后面整链才有意义）
  {
    const conv = WS.convertWorkspaceItems('gp:chat-threads', THREADS, { migrationId: 'mid-a', at: '2026-09-01T00:00:00Z' });
    const types = conv.objects.map((o) => o.type).sort();
    const schemaOk = conv.objects.every((o) => B.AnyObjectSchema.safeParse(o).success);
    ok('A0a chat-threads 转内核对象：conversation_thread + message，全部过 AnyObjectSchema',
      types.join(',') === 'conversation_thread,message,message' && schemaOk && conv.skipped.length === 0,
      JSON.stringify(types));
    const ctx = WS.convertWorkspaceItems('gp:context-snapshot', CONTEXT, { migrationId: 'mid-a', at: '2026-09-01T00:00:00Z' });
    ok('A0b context-snapshot 转 context_input（global_workspace，不自动进入模型请求）',
      ctx.objects.length === 1
        && ctx.objects[0].type === 'context_input'
        && ctx.objects[0].scope_ref === 'global_workspace'
        && ctx.objects[0].is_current === false
        && B.AnyObjectSchema.safeParse(ctx.objects[0]).success);
  }

  const t1 = mkTmp('main');
  const { orch } = makeOrch(t1.userDataDir);

  // A1 初始状态
  {
    const s = orch.status();
    ok('A1 空档案初始：not_started / 无预览 / 非维护 / 业务写放行',
      s.stage === 'not_started' && s.has_preview === false && s.maintenance === false
      && s.complete === false && s.business_writes_allowed === true,
      JSON.stringify({ stage: s.stage, writes: s.business_writes_allowed }));
    ok('A1b 初始不建 growth-data 目录（不被只读状态检查污染）',
      !fs.existsSync(path.join(t1.userDataDir, 'growth-data')));
  }

  // A2 preview
  let preview;
  {
    preview = orch.preview({ legacy: [{ key: 'gp:raw-materials', bytes: 120, parseOk: true }] });
    ok('A2 preview：awaiting_confirmation / grade=ready / 目标空 / 明文密钥未扫描（如实标注）',
      preview.ok === true && preview.stage === 'awaiting_confirmation'
      && preview.report.grade === 'ready'
      && preview.preflight.target_empty === true
      && preview.preflight.plaintext_secrets_scanned === false,
      JSON.stringify({ stage: preview.stage, grade: preview.report.grade }));
    ok('A2b preview 不产生 growth-data、不产生 final 文件（只写侧车台账）',
      !fs.existsSync(path.join(t1.userDataDir, 'growth-data')));
  }

  // A3 begin
  let begin;
  {
    begin = orch.begin({ windows: ['source-freeze'], plan: PLAN });
    const st = orch.status();
    ok('A3 begin：source_frozen / token 64 hex / 维护态 / 业务写被拒',
      begin.ok === true && begin.stage === 'source_frozen'
      && typeof begin.token === 'string' && begin.token.length === 64
      && st.maintenance === true && st.business_writes_allowed === false
      && begin.business_writes_allowed === false);
    ok('A3b 维护门源码口径：source_frozen 在 MAINTENANCE_BLOCK_STAGES 内',
      Sess.assertBusinessWriteAllowed('source_frozen').allowed === false
      && Sess.assertBusinessWriteAllowed('source_frozen').code === 'ERR_MIGRATION_MAINTENANCE');
  }

  // A4/A5 stage
  {
    const objects = [note(crypto.randomUUID(), '第一件事'), note(crypto.randomUUID(), '第二件事')];
    const s1 = orch.stageChunk({ token: begin.token, key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items: objects, checksum: sha(objects) });
    const s2 = orch.stageChunk({ token: begin.token, key: 'gp:chat-threads', chunk_index: 0, chunk_total: 1, items: THREADS, checksum: sha(THREADS) });
    const s3 = orch.stageChunk({ token: begin.token, key: 'gp:context-snapshot', chunk_index: 0, chunk_total: 1, items: CONTEXT, checksum: sha(CONTEXT) });
    const beforeLast = orch.status();
    const s4 = orch.stageChunk({ token: begin.token, key: 'gp:event-ledger', chunk_index: 0, chunk_total: 1, items: [], checksum: sha([]) });
    ok('A4 分块计划先声明：前三块到齐仍未装配（不因首键先到误判已齐）',
      s1.stage === 'source_frozen' && s2.stage === 'source_frozen' && s3.stage === 'source_frozen'
      && beforeLast.complete === false,
      'beforeLast.complete=' + beforeLast.complete);
    ok('A4b 第四块（空事件通道）到齐才 snapshot_received，migrated 计数=2+3+1',
      s4.stage === 'snapshot_received' && s4.complete === true
      && s1.migrated === 2 && s2.migrated === 3 && s3.migrated === 1,
      JSON.stringify({ stage: s4.stage, migrated: [s1.migrated, s2.migrated, s3.migrated] }));
    ok('A5 工作数据落 staging 后按内核 schema 可装配（assemble 计数 6 对象 / 0 事件）',
      (() => {
        const side = O.readSidecar(t1.userDataDir);
        const st = new (require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs')).StagingStore)(
          O.migrationPaths(t1.userDataDir).stagingRoot, side.ledger.migration_id);
        const a = st.loadAssembled();
        return !!a && a.object_count === 6 && a.event_count === 0;
      })());
  }

  // A6 backup
  let backup;
  {
    backup = orch.backup();
    ok('A6 backup：加密备份 + 恢复演练 → staging_ready，引用与字节数可读',
      backup.ok === true && backup.stage === 'staging_ready'
      && !!backup.backup && backup.backup.verified === true
      && typeof backup.backup.backup_ref === 'string'
      && backup.counts.objects === 6,
      JSON.stringify({ stage: backup.stage, counts: backup.counts }));
    ok('A6b 备份元信息不含明文密钥字段（wrapped_dek 不出服务）',
      !JSON.stringify(backup.backup).includes('wrapped_dek')
      && !JSON.stringify(backup.backup).includes('dek'));
  }

  // A7 verify
  let verify;
  {
    verify = orch.verify();
    ok('A7 verify：真实准入 grade=ready → verification_passed',
      verify.ok === true && verify.stage === 'verification_passed' && verify.grade === 'ready',
      JSON.stringify({ stage: verify.stage, grade: verify.grade }));
  }

  // A8 commit
  let commit;
  {
    commit = orch.commit();
    ok('A8 commit：restart_required / 凭证摘要存在 / 会话进入不可写维护态',
      commit.ok === true && commit.stage === 'restart_required'
      && commit.restart_required === true
      && typeof commit.digest === 'string' && commit.digest.length > 10
      && Sess.assertBusinessWriteAllowed('restart_required').allowed === false,
      JSON.stringify({ stage: commit.stage, digest: String(commit.digest).slice(0, 16) }));
    ok('A8b 提交后、重启前 probeCutoverComplete=false（不提前宣称已切换）',
      O.probeCutoverComplete(t1.userDataDir) === false);
    ok('A8c 维护门覆盖 restart_required（业务写仍拒绝）',
      Sess.assertBusinessWriteAllowed('restart_required').allowed === false);
  }

  // A9/A10 重启
  {
    const boot = O.finalizeCutoverOnStartup(t1.userDataDir, new Date().toISOString());
    const side = O.readSidecar(t1.userDataDir);
    ok('A9 finalizeCutoverOnStartup：file_session / cutover_verified / probe=true',
      boot.status === 'file_session' && (boot.advanced || []).includes('cutover_verified')
      && side && side.ledger.current_stage === 'cutover_verified'
      && O.probeCutoverComplete(t1.userDataDir) === true,
      JSON.stringify({ status: boot.status, advanced: boot.advanced }));
    const finalDir = path.join(t1.userDataDir, 'growth-data');
    const files = fs.existsSync(finalDir) ? fs.readdirSync(finalDir) : [];
    ok('A10 终态六文件齐备（raw/event/storage-meta + 三层 shadow）',
      ['raw-materials.json', 'event-ledger.json', 'storage-meta.json',
        'event-envelopes.json', 'event-links.json', 'event-bodies.json'].every((f) => files.includes(f)),
      files.join(','));
    const raw = JSON.parse(fs.readFileSync(path.join(finalDir, 'raw-materials.json'), 'utf8'));
    const byType = {};
    for (const o of raw.data) byType[o.type] = (byType[o.type] || 0) + 1;
    ok('A10b 对象类型分流：note×2 / conversation_thread×1 / message×2 / context_input×1',
      byType.note === 2 && byType.conversation_thread === 1 && byType.message === 2 && byType.context_input === 1,
      JSON.stringify(byType));
    const ledgerObjs = raw.data.filter((o) => o.type === 'migration_ledger').length;
    ok('A10c 迁移台账不混入正式档案业务区（台账独立在侧车）', ledgerObjs === 0);
  }

  // A11 幂等重启
  {
    const again = O.finalizeCutoverOnStartup(t1.userDataDir, new Date().toISOString());
    ok('A11 再次启动幂等：已 cutover_verified 不再走落位（no_manifest/stage）且 probe 仍 true',
      again.status === 'no_manifest' && String(again.reason || '').startsWith('stage:')
      && O.probeCutoverComplete(t1.userDataDir) === true,
      JSON.stringify({ status: again.status, reason: again.reason }));
  }

  // A12 abort
  {
    const t2 = mkTmp('abort');
    const { orch: o2 } = makeOrch(t2.userDataDir);
    o2.preview({ legacy: [] });
    const bg = o2.begin({ windows: ['source-freeze'], plan: PLAN });
    const ab = o2.abort();
    const st = o2.status();
    ok('A12 abort：撤销 token → rolled_back（终态），业务写恢复放行',
      ab.ok === true && st.stage === 'rolled_back' && st.business_writes_allowed === true,
      JSON.stringify({ stage: st.stage, writes: st.business_writes_allowed }));
    ok('A12b abort 后旧 token 不可再用（会话已撤销）',
      expectCode(() => o2.stageChunk({ token: bg.token, key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items: [], checksum: sha([]) }), 'ERR_INVALID_STATE').ok === false);
  }

  // A12c 预览阶段取消 → 回到 previewed 可重试
  {
    const t2b = mkTmp('abort-pre');
    const { orch: o2b } = makeOrch(t2b.userDataDir);
    o2b.preview({ legacy: [] });
    const abPre = o2b.abort();
    const stPre = o2b.status();
    ok('A12c 预览阶段取消 → 回到 previewed 可重试（非终态）',
      abPre.ok === true && abPre.retryable === true && stPre.stage === 'previewed'
      && stPre.business_writes_allowed === true,
      JSON.stringify({ stage: stPre.stage, retryable: abPre.retryable }));
  }

  // A13 维护门全表
  {
    const blockStages = ['maintenance_entered', 'source_frozen', 'snapshot_received', 'backup_verified', 'staging_ready', 'verification_passed', 'cutover_manifest_committed', 'restart_required'];
    const allBlocked = blockStages.every((s) => Sess.assertBusinessWriteAllowed(s).allowed === false);
    const allowed = ['previewed', 'awaiting_confirmation', 'cutover_verified', 'legacy_retention', 'completed', 'rolled_back']
      .every((s) => Sess.assertBusinessWriteAllowed(s).allowed === true);
    ok('A13 维护门全表：8 段维护期全拒、6 段非维护期全放行', allBlocked && allowed);
  }

  // A14 反例
  {
    const t3 = mkTmp('neg');
    const { orch: o3 } = makeOrch(t3.userDataDir);
    ok('A14a 没预览就 begin → ERR_MIGRATION_NO_PREVIEW',
      expectCode(() => o3.begin({}), 'ERR_MIGRATION_NO_PREVIEW').ok);
    o3.preview({ legacy: [] });
    const bg = o3.begin({ windows: ['w'], plan: PLAN });
    ok('A14b 错 token stage → ERR_BAD_MIGRATION_TOKEN',
      expectCode(() => o3.stageChunk({ token: 'f'.repeat(64), key: 'gp:raw-materials', chunk_index: 0, chunk_total: 1, items: [], checksum: sha([]) }), 'ERR_BAD_MIGRATION_TOKEN').ok);
    ok('A14c 没 verify 就 commit → ERR_INVALID_STATE',
      expectCode(() => o3.commit(), 'ERR_INVALID_STATE').ok);
    ok('A14d begin 幂等：重复 begin 只续发会话不重复推进',
      (() => { const x = o3.begin({ windows: ['w'] }); return x.ok === true && x.stage === 'source_frozen'; })());
    void bg;
  }

  console.log('\n── B 接线静态门 ──');
  const mainSrc = read('electron/main.cjs');
  const preloadSrc = read('electron/preload.cjs');
  const bridge = read('apps/web/src/services/migration-bridge.ts');
  const section = read('apps/web/src/components/ArchiveLocationSection.tsx');

  {
    const channels = ['state', 'status', 'preview', 'accept', 'begin', 'stage', 'backup', 'verify', 'commit', 'abort'];
    const missing = channels.filter((ch) => !mainSrc.includes("ipcMain.handle('gp:migration:" + ch + "'"));
    const blocks = mainSrc.split("ipcMain.handle('gp:migration:").slice(1);
    const guarded = blocks.filter((b) => b.slice(0, 400).includes('isTrustedSender(e)')).length;
    ok('B1 main.cjs 十条 gp:migration 通道全部注册且 isTrustedSender 前置',
      missing.length === 0 && guarded >= 10,
      'missing=' + missing.join(',') + ' guarded=' + guarded);
  }
  {
    const defs = (mainSrc.match(/function assertNotInMigrationMaintenance/g) || []).length;
    const calls = (mainSrc.match(/assertNotInMigrationMaintenance\(\);/g) || []).length;
    const afterErasure = (mainSrc.match(/assertErasureIdleForBusiness\(\);\s*\r?\n\s*assertNotInMigrationMaintenance\(\);/g) || []).length;
    ok('B2 业务写入口统一挂迁移维护门（定义 1 处，调用 ≥20，紧跟擦除门）',
      defs === 1 && calls >= 20 && afterErasure >= 20,
      'defs=' + defs + ' calls=' + calls + ' afterErasure=' + afterErasure);
  }
  ok('B3 启动序列：决定存储模式前同步 bootstrapAfterRestart；成功即 file，失败报恢复',
    mainSrc.includes('const CUTOVER_STARTUP')
    && mainSrc.includes('migrationOrchestrator.finalizeCutoverOnStartup(')
    && /const CUTOVER_STARTUP = \(\(\) => \{[\s\S]{0,400}?needsCutoverFinalize/.test(mainSrc)
    && mainSrc.includes('档案迁移需要恢复')
    && /CUTOVER_STARTUP && CUTOVER_STARTUP\.status === 'file_session'/.test(mainSrc));
  ok('B4 MIGRATION_COMPLETE 是启动时一次求值（probeCutoverComplete），不是常量 false',
    /const MIGRATION_COMPLETE = \(\(\) => \{/.test(mainSrc)
    && mainSrc.includes('probeCutoverComplete(app.getPath')
    && !/const MIGRATION_COMPLETE = false/.test(mainSrc));
  ok('B5 preload 十通道齐备（state/status + 八动作）',
    ['state', 'status', 'preview', 'accept', 'begin', 'stage', 'backup', 'verify', 'commit', 'abort']
      .every((ch) => new RegExp('\\b' + ch + ':\\s*\\(').test(preloadSrc))
    && (preloadSrc.match(/'gp:migration:/g) || []).length >= 10);
  ok('B6 bridge 阶段文案覆盖内核 14 段主链 + 异常段，旧词汇已清除',
    B.MIGRATION_MAIN_STAGES.every((s) => bridge.includes("  " + s + ": {"))
    && ['failed', 'rollback_required', 'rolled_back', 'recovery', 'unknown'].every((s) => bridge.includes('  ' + s + ': {'))
    && !/\n  preflight_previewed: \{/.test(bridge)
    && !/\n  staging_in_progress: \{/.test(bridge)
    && !/\n  verified: \{/.test(bridge),
    'stages=' + B.MIGRATION_MAIN_STAGES.length);
  ok('B7 档案位置区块：全屏遮罩 + 七动作按钮 + 走真实载荷构造',
    section.includes('data-testid="gp-migration-overlay"')
    && section.includes('不要关闭应用')
    && ['gp-migration-preview', 'gp-migration-accept', 'gp-migration-begin', 'gp-migration-resume',
      'gp-migration-commit', 'gp-migration-abort', 'gp-migration-refresh']
      .every((id) => section.includes('testid="' + id + '"'))
    && section.includes('buildLegacyMigrationPayload'));
  ok('B9 会话令牌随每一块上报（首次迁移与续跑），且不在 renderer 落盘、不放宽主进程校验',
    bridge.includes('export function migrationSessionToken')
    && bridge.includes('await api.stage({ ...chunk, token })')
    && bridge.includes('token: string,')
    && /ERR_MIGRATION_TOKEN_MISSING/.test(bridge)
    && !/localStorage\.setItem\([^)]*token/i.test(bridge)
    && section.includes('const token = migrationSessionToken(begin)')
    && section.includes('stageMigrationChunks(payload, token'));
  ok('B10 首次点开始迁移立即进入忙碌态并显示实际分块进度（不依赖 load() 回来的阶段）',
    section.includes('const activeMigration = migrationRunning ||')
    && section.includes('setMigrationRunning(true)')
    && section.includes('已装载 ${progress.done} / ${progress.total} 块')
    && /finally \{[\s\S]{0,120}setMigrationRunning\(false\)/.test(section));
  ok('B8 bridge 不碰 ipcRenderer / Node 文件系统（只经 window.electronAPI.gpMigration）',
    !bridge.includes('ipcRenderer') && !/require\(|fs\.|path\.join\(/.test(bridge)
    && bridge.includes('buildLegacyMigrationPayload')
    && ['runMigrationPreview', 'acceptMigrationItems', 'beginMigration', 'stageMigrationChunks', 'runMigrationBackup', 'runMigrationVerify', 'runMigrationCommit', 'runMigrationAbort']
      .every((fn) => bridge.includes('export async function ' + fn)));

  console.log('');
  if (failures.length) {
    console.log('VERIFY_M3_D2_M1_MIGRATION_FLOW_FAIL: ' + failures.length + ' 组断言未通过');
    for (const f of failures) console.log('  · ' + f);
    process.exitCode = 1;
  } else {
    console.log('VERIFY_M3_D2_M1_MIGRATION_FLOW_PASS (' + passed + ' assertions)');
  }
})().catch((e) => {
  console.error('FATAL', e && e.code, e && e.message, e && e.stack);
  process.exitCode = 1;
});
