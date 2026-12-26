'use strict';
/**
 * M3·D3b-3-3-1 永久验证：备份 registry 崩溃安全事务 + 批量吊销 + 删除 manifest 明文删除 + 创建门。
 *
 * 覆盖（设计 v0.2.2 §3/§8/§12 第 1–7、20、21 条）：
 *  A. 加密备份创建/恢复基本链；
 *  B. batchRevokeForErasure 全吊销 + restore 自描述 UUID 凭证拒绝；
 *  C. 幂等续跑（同实例 + 重启）零写入；
 *  D. 他凭证冲突 / 缺记录 / 计划外 active drift（零写入）；
 *  E. 创建门；
 *  F. 崩溃窗口（注入 EIO）：rename 前回滚 / rename 后 commit-forward（stage 缺失合法 pending）/
 *     第三方 stage 不确定 / journal 损坏 / journal 身份不符，全部 fail-closed 且逐文件 SHA 证明；
 *  G. ErasureDeletionRunner：删除 / already_absent / before SHA 漂移 / 续跑；
 *  H. 静态门 + 行尾；
 *  I. 向后兼容：子进程实跑 frozen d2-3 verify。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const NODE = process.execPath;
const {
  EncryptedBackupService, ErasureDeletionRunner, backupRegistryTransactionId,
} = require(path.join(ROOT, 'electron/lib/migration/encrypted-backup.cjs'));
const { createTestKeyProtector } = require(path.join(ROOT, 'electron/lib/migration/key-protector.cjs'));

let n = 0;
function ok(c, m) { assert.ok(c, m); n += 1; console.log('  ok ' + n + '. ' + m); }
function eq(a, b, m) { assert.strictEqual(a, b, m + ' (got ' + a + ', want ' + b + ')'); n += 1; console.log('  ok ' + n + '. ' + m); }
function codeOf(fn) { try { fn(); return null; } catch (e) { return e.code; } }
function shaFile(f) { return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex'); }
function snapshot(dir) {
  const out = {};
  for (const f of fs.readdirSync(dir)) out[f] = shaFile(path.join(dir, f));
  return out;
}
function mkTmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp331v-')); }

const AT = '2026-09-25T08:00:00.000Z';
const EXE = 'a'.repeat(64);

function makeService(dir, seed, extra) {
  return new EncryptedBackupService(dir, Object.assign({ protector: createTestKeyProtector(seed) }, extra || {}));
}
function identity() {
  return { requestId: crypto.randomUUID(), credentialId: crypto.randomUUID() };
}

console.log('\nA. 加密备份创建/恢复基本链');
{
  const dir = mkTmp();
  const svc = makeService(path.join(dir, 'bk'), 'a');
  const content = { items: [{ id: crypto.randomUUID(), note: 'x', at: new Date().toISOString() }] };
  const m = svc.createBackup({ migrationId: 'mig', sourceSnapshotId: 'snap', content });
  eq(m.status, 'active', '新备份 active');
  eq(m.wrapped_dek, undefined, '返回 meta 不含 wrapped_dek');
  const restored = svc.restoreBackup(m.backup_id);
  assert.deepStrictEqual(restored.content, content, '恢复内容一致');
  ok(true, 'active 备份可恢复且内容一致');
}

console.log('\nB. 批量吊销 + restore 自描述拒绝');
{
  const dir = mkTmp();
  const svc = makeService(path.join(dir, 'bk'), 'b');
  const ids = [];
  for (let i = 0; i < 3; i += 1) {
    ids.push(svc.createBackup({ migrationId: 'mg', sourceSnapshotId: 's' + i, content: { i } }).backup_id);
  }
  const id = identity();
  const r = svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  });
  eq(r.revoked_count, 3, 'revoked_count=3（完整收敛候选集）');
  eq(r.newly_revoked_count, 3, 'newly_revoked_count=3（本次写入量）');
  eq(r.already_revoked_count, 0, 'already_revoked_count=0');
  eq(r.active_remaining, 0, 'active_remaining=0');
  eq(r.candidate_count, 3, 'candidate_count=3');
  assert.deepStrictEqual(r.revoked_backup_ids, ids, 'revoked_backup_ids=完整候选集');
  for (const b of ids) eq(codeOf(() => svc.restoreBackup(b)), 'ERR_ERASURE_CREDENTIAL', 'restore 自描述拒绝 ' + b.slice(0, 6));
  // 磁盘 record：wrapped_dek=null / status revoked / 挂本凭证
  const reg = JSON.parse(fs.readFileSync(path.join(dir, 'bk', 'backup-registry.json'), 'utf8'));
  for (const b of ids) {
    eq(reg.backups[b].wrapped_dek, null, 'wrapped_dek 已销毁 ' + b.slice(0, 6));
    eq(reg.backups[b].status, 'key_revoked', 'status=key_revoked');
    eq(reg.backups[b].revoked_at, AT, 'revoked_at 注入');
    ok(reg.backups[b].related_erasure_credentials.includes(id.credentialId), '挂本 erasure 凭证');
  }
  // 密文文件保留（可审计）
  for (const b of ids) ok(fs.existsSync(path.join(dir, 'bk', b + '.gpbackup')), '密文文件保留');
}

console.log('\nC. 幂等续跑零写入（同实例 + 重启）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'c');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  svc.batchRevokeForErasure({ requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT });
  const before = snapshot(bdir);
  const r = svc.batchRevokeForErasure({ requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT });
  // P0-5：重放 revoked_count/ids 仍表完整候选集（稳定），仅 newly=0、already=2。
  eq(r.revoked_count, 2, '同实例重放 revoked_count=2（完整候选集）');
  eq(r.newly_revoked_count, 0, '同实例重放 newly=0');
  eq(r.already_revoked_count, 2, '同实例重放 already=2');
  assert.deepStrictEqual(r.revoked_backup_ids, ids, '同实例重放 revoked_backup_ids 稳定');
  assert.deepStrictEqual(snapshot(bdir), before, '同实例重放零写入');
  // 重启
  const svc2 = makeService(bdir, 'c');
  const before2 = snapshot(bdir);
  const r2 = svc2.batchRevokeForErasure({ requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT });
  eq(r2.already_revoked_count, 2, '重启重放 already=2');
  eq(r2.revoked_count, 2, '重启重放 revoked_count=2（完整候选集）');
  eq(r2.newly_revoked_count, 0, '重启重放 newly=0');
  assert.deepStrictEqual(r2.revoked_backup_ids, ids, '重启重放 revoked_backup_ids 稳定');
  assert.deepStrictEqual(snapshot(bdir), before2, '重启重放零写入');
}

console.log('\nD. 冲突 / 缺记录 / drift（零写入）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'd');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  svc.batchRevokeForErasure({ requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT });
  // 他凭证
  eq(codeOf(() => svc.batchRevokeForErasure({
    requestId: crypto.randomUUID(), credentialId: crypto.randomUUID(), executionPlanCommitment: EXE, backupIds: ids, at: AT,
  })), 'ERR_ERASURE_CREDENTIAL', '他凭证 -> ERR_ERASURE_CREDENTIAL');
  // 缺记录
  eq(codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: [crypto.randomUUID()], at: AT,
  })), 'ERR_BACKUP_NOT_FOUND', '缺记录 -> ERR_BACKUP_NOT_FOUND');
  // 计划外 active drift
  const dir2 = mkTmp();
  const bd2 = path.join(dir2, 'bk');
  const s2 = makeService(bd2, 'd2');
  const keep = s2.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { a: 1 } });
  s2.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { a: 2 } });
  const before = snapshot(bd2);
  eq(codeOf(() => s2.batchRevokeForErasure({
    requestId: crypto.randomUUID(), credentialId: crypto.randomUUID(), executionPlanCommitment: EXE, backupIds: [keep.backup_id], at: AT,
  })), 'ERR_ERASURE_SCOPE_DRIFT', '计划外 active -> ERR_ERASURE_SCOPE_DRIFT');
  assert.deepStrictEqual(snapshot(bd2), before, 'drift 零写入');
}

console.log('\nE. 创建门');
{
  const dir = mkTmp();
  const gate = {
    locked: false,
    assertAllowed() { if (this.locked) { const e = new Error('erasure'); e.code = 'ERR_ERASURE_MAINTENANCE'; throw e; } },
  };
  const svc = makeService(path.join(dir, 'bk'), 'e', { creationGate: gate });
  gate.locked = true;
  eq(codeOf(() => svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { x: 1 } })), 'ERR_ERASURE_MAINTENANCE', '创建门锁定拒绝');
  gate.locked = false;
  ok(!!svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { x: 1 } }).backup_id, '门释放后可创建');
}

console.log('\nF. 崩溃窗口（注入 EIO，重启恢复）');
function patchFs(kind) {
  const origRename = fs.renameSync;
  const origRm = fs.rmSync;
  const state = { fired: false };
  if (kind === 'rename-fail') {
    fs.renameSync = function (src, dst) {
      if (!state.fired && String(dst).endsWith('backup-registry.json')) {
        state.fired = true;
        const e = new Error('injected EIO pre-rename'); e.code = 'EIO'; throw e;
      }
      return origRename.call(this, src, dst);
    };
  } else if (kind === 'post-rename') {
    fs.rmSync = function (target, opts) {
      if (!state.fired && String(target).endsWith('backup-registry.txn')) {
        state.fired = true;
        const e = new Error('injected EIO before journal rm'); e.code = 'EIO'; throw e;
      }
      return origRm.call(this, target, opts);
    };
  }
  state.restore = () => { fs.renameSync = origRename; fs.rmSync = origRm; };
  return state;
}

{
  // F-1 rename 前失败：formal=source / stage=expected / journal prepared → 重启回滚，formal 零变化。
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  let svc = makeService(bdir, 'f1');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  const sourceFormal = shaFile(path.join(bdir, 'backup-registry.json'));
  const patch = patchFs('rename-fail');
  eq(codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  })), 'ERR_ERASURE_RECOVERY', 'rename 注入 EIO 抛出 recovery');
  patch.restore();
  ok(fs.existsSync(path.join(bdir, 'backup-registry.stage')), 'stage 残留');
  ok(fs.existsSync(path.join(bdir, 'backup-registry.txn')), 'journal 残留');
  eq(shaFile(path.join(bdir, 'backup-registry.json')), sourceFormal, 'rename 前 formal 零变化');
  // 重启：仅跑恢复（白盒），应回滚 stage/txn，formal 仍 source，备份仍 active 可恢复。
  svc = makeService(bdir, 'f1');
  svc._recoverErasureTxn({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, at: AT,
    transactionId: backupRegistryTransactionId(id.requestId),
  });
  ok(!fs.existsSync(path.join(bdir, 'backup-registry.stage')), '回滚后 stage 清除');
  ok(!fs.existsSync(path.join(bdir, 'backup-registry.txn')), '回滚后 journal 清除');
  eq(shaFile(path.join(bdir, 'backup-registry.json')), sourceFormal, '回滚后 formal 仍零变化');
  ok(!!svc.restoreBackup(ids[0]).content, '回滚后备份仍 active 可恢复');
}
{
  // F-2 rename 成功、journal 未清（stage 缺失 formal=expected 合法 pending）→ commit-forward 采用。
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  let svc = makeService(bdir, 'f2');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  const patch = patchFs('post-rename');
  eq(codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  })), 'ERR_ERASURE_RECOVERY', 'post-rename 注入 EIO 抛出 recovery');
  patch.restore();
  ok(!fs.existsSync(path.join(bdir, 'backup-registry.stage')), 'stage 已被 rename（缺失）');
  ok(fs.existsSync(path.join(bdir, 'backup-registry.txn')), 'journal 仍在（pending）');
  // 重启恢复：commit-forward
  svc = makeService(bdir, 'f2');
  svc._recoverErasureTxn({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, at: AT,
    transactionId: backupRegistryTransactionId(id.requestId),
  });
  ok(!fs.existsSync(path.join(bdir, 'backup-registry.txn')), 'commit-forward 后 journal 清除');
  for (const b of ids) eq(codeOf(() => svc.restoreBackup(b)), 'ERR_ERASURE_CREDENTIAL', 'commit-forward 后 record 已吊销 ' + b.slice(0, 6));
}
{
  // F-3 formal=expected 但 stage 第三方 SHA → 不确定，零修改。
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  let svc = makeService(bdir, 'f3');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  const patch = patchFs('post-rename');
  codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  }));
  patch.restore();
  // 放置第三方 stage
  fs.writeFileSync(path.join(bdir, 'backup-registry.stage'), JSON.stringify({ bogus: true }));
  svc = makeService(bdir, 'f3');
  const before = snapshot(bdir);
  eq(codeOf(() => svc._recoverErasureTxn({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, at: AT,
    transactionId: backupRegistryTransactionId(id.requestId),
  })), 'ERR_ERASURE_RECOVERY', '第三方 stage -> recovery 不确定');
  assert.deepStrictEqual(snapshot(bdir), before, '不确定时零修改');
}
{
  // F-4 journal 损坏 → identity preserve，零修改。
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  let svc = makeService(bdir, 'f4');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  const patch = patchFs('rename-fail');
  codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  }));
  patch.restore();
  fs.writeFileSync(path.join(bdir, 'backup-registry.txn'), '{ not valid json');
  svc = makeService(bdir, 'f4');
  const before = snapshot(bdir);
  eq(codeOf(() => svc._recoverErasureTxn({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, at: AT,
    transactionId: backupRegistryTransactionId(id.requestId),
  })), 'ERR_ERASURE_RECOVERY', 'journal 损坏 -> identity preserve');
  assert.deepStrictEqual(snapshot(bdir), before, 'journal 损坏零修改');
}
{
  // F-5 journal 身份不符（他 request）→ preserve，零修改。
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  let svc = makeService(bdir, 'f5');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  const patch = patchFs('rename-fail');
  codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  }));
  patch.restore();
  // 重写 journal 为他 request 身份（保持合法 Schema）
  const j = JSON.parse(fs.readFileSync(path.join(bdir, 'backup-registry.txn'), 'utf8'));
  j.erasure_request_id = crypto.randomUUID();
  j.transaction_id = backupRegistryTransactionId(j.erasure_request_id);
  fs.writeFileSync(path.join(bdir, 'backup-registry.txn'), JSON.stringify(j));
  svc = makeService(bdir, 'f5');
  const before = snapshot(bdir);
  eq(codeOf(() => svc._recoverErasureTxn({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, at: AT,
    transactionId: backupRegistryTransactionId(id.requestId),
  })), 'ERR_ERASURE_RECOVERY', 'journal 他 request -> identity preserve');
  assert.deepStrictEqual(snapshot(bdir), before, '身份不符零修改');
}

console.log('\nG. ErasureDeletionRunner');
{
  const dir = mkTmp();
  const plainDir = path.join(dir, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  const rels = ['a.tmp', 'b.tmp'];
  for (const r of rels) fs.writeFileSync(path.join(plainDir, r), 'BODY-' + r);
  const locators = rels.map((rel) => ({
    kind: 'local_file', rel,
    before_sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(plainDir, rel))).digest('hex'),
    action: 'delete',
  }));
  const id = identity();
  const manifestsDir = path.join(dir, 'manifests');
  const runner = new ErasureDeletionRunner({ manifestsDir, baseDir: plainDir });
  const res = runner.converge({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, locators, at: AT,
  });
  eq(res.phase, 'committed', 'manifest committed');
  eq(res.plaintext_deleted_count, 2, 'deleted=2');
  for (const r of rels) ok(!fs.existsSync(path.join(plainDir, r)), '明文已删 ' + r);
  // 续跑：locator 已记录 deleted，状态与承诺稳定（不翻成 already_absent、不重复删）。
  const res2 = runner.converge({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, locators, at: AT,
  });
  eq(res2.plaintext_deleted_count, 2, '续跑 deleted=2（状态保留）');
  eq(res2.already_absent_count, 0, '续跑 already_absent=0');
  eq(res2.delete_manifest_commitment, res.delete_manifest_commitment, '续跑 commitment 稳定');
  // before SHA 漂移拒绝且不动文件
  const dir2 = mkTmp();
  const pd2 = path.join(dir2, 'plain'); fs.mkdirSync(pd2, { recursive: true });
  fs.writeFileSync(path.join(pd2, 'x.tmp'), 'CHANGED');
  const bad = [{ kind: 'local_file', rel: 'x.tmp', before_sha256: crypto.createHash('sha256').update('ORIGINAL').digest('hex'), action: 'delete' }];
  const runner2 = new ErasureDeletionRunner({ manifestsDir: path.join(dir2, 'm'), baseDir: pd2 });
  eq(codeOf(() => runner2.converge({
    requestId: crypto.randomUUID(), credentialId: crypto.randomUUID(), executionPlanCommitment: EXE, locators: bad, at: AT,
  })), 'ERR_ERASURE_EVIDENCE_MISMATCH', 'before SHA 漂移拒绝');
  eq(fs.readFileSync(path.join(pd2, 'x.tmp'), 'utf8'), 'CHANGED', '漂移文件原样保留');
}

console.log('\nH. 静态门 + 行尾');
{
  const src = fs.readFileSync(path.join(ROOT, 'electron/lib/migration/encrypted-backup.cjs'));
  // D3b 主链（batchRevokeForErasure / _commitErasureRegistry）不得循环旧单记录接口。
  const text = src.toString('utf8');
  const erasureRegion = text.slice(text.indexOf('batchRevokeForErasure(input)'));
  ok(!/this\.(revokeBackupKey|attachErasureCredential)\(/.test(erasureRegion), 'erasure 主链不循环旧 revoke/attach');
  ok(/this\._recoverErasureTxn\(id\)/.test(erasureRegion) && /this\._commitErasureRegistry\(/.test(erasureRegion), 'erasure 主链走 recover + 耐久 commit');
  const commitRegion = text.slice(text.indexOf('_commitErasureRegistry(build, id)'), text.indexOf('_countActive()'));
  ok(/REGISTRY_STAGE/.test(commitRegion) && /REGISTRY_TXN/.test(commitRegion), '耐久 commit 使用 stage/txn');
  ok(/revokeBackupKey\(backupId\)/.test(text) && /attachErasureCredential\(backupId, credentialId\)/.test(text), '旧接口保留');
  // 无 IPC/preload/renderer 写通道
  for (const rel of ['electron/preload.cjs']) {
    const t = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    ok(!/batchRevokeForErasure|ErasureDeletionRunner/.test(t), rel + ' 无 erasure 备份写通道');
  }
  // 行尾：纯 LF、无 BOM
  ok(!src.slice(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), '无 BOM');
  ok(!src.includes(0x0d), '纯 LF（无 CR）');
}

console.log('\nI. 向后兼容：实跑 frozen d2-3 verify');
{
  const out = cp.spawnSync(NODE, [path.join(ROOT, 'scripts/verify-m3-d2-3-encrypted-backup.cjs')], { encoding: 'utf8' });
  eq(out.status, 0, 'frozen d2-3 verify exit=0');
  ok(/ALL PASS/.test(out.stdout), 'frozen d2-3 ALL PASS');
}

console.log('\nJ. 空备份库阶段 6（P0-1）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'j'); // 构造即耐久物化严格空 registry
  ok(fs.existsSync(path.join(bdir, 'backup-registry.json')), '空 registry 已耐久物化');
  const id = identity();
  let r;
  assert.doesNotThrow(() => {
    r = svc.batchRevokeForErasure({
      requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: [], at: AT,
    });
  }, '空库 backupIds=[] 不抛 ENOENT');
  eq(r.candidate_count, 0, '空库 candidate_count=0');
  eq(r.revoked_count, 0, '空库 revoked_count=0');
  eq(r.newly_revoked_count, 0, '空库 newly_revoked_count=0');
  const reg = B_loadDoc(path.join(bdir, 'backup-registry.json'));
  ok(reg && Object.keys(reg.backups).length === 0, '空 registry 严格有效');
}

console.log('\nK. 严格输入校验（P0-2，零写入）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'k');
  const bid = svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { x: 1 } }).backup_id;
  const id = identity();
  const base = { requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: [bid], at: AT };
  const before = snapshot(bdir);
  // 非 hex 承诺
  eq(codeOf(() => svc.batchRevokeForErasure(Object.assign({}, base, { executionPlanCommitment: 'not-hex' }))), 'ERR_BAD_INPUT', '非 hex commitment -> ERR_BAD_INPUT');
  // 非数组 backupIds
  eq(codeOf(() => svc.batchRevokeForErasure(Object.assign({}, base, { backupIds: bid }))), 'ERR_BAD_INPUT', '非数组 backupIds -> ERR_BAD_INPUT');
  // 重复 backupIds
  eq(codeOf(() => svc.batchRevokeForErasure(Object.assign({}, base, { backupIds: [bid, bid] }))), 'ERR_BAD_INPUT', '重复 backupIds -> ERR_BAD_INPUT');
  // 非法 at
  eq(codeOf(() => svc.batchRevokeForErasure(Object.assign({}, base, { at: 'yesterday' }))), 'ERR_BAD_INPUT', '非法 at -> ERR_BAD_INPUT');
  assert.deepStrictEqual(snapshot(bdir), before, '非法输入零写入');
  // 备份仍 active 可恢复（未被误吊销）
  ok(!!svc.restoreBackup(bid).content, '非法输入后备份仍 active');
}

console.log('\nL. journal 清理失败：同实例立即不可恢复（P0-3）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'l');
  const ids = [];
  for (let i = 0; i < 2; i += 1) ids.push(svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { i } }).backup_id);
  const id = identity();
  // patch Efs.fsyncDir：commit 内第 3 次（journal rm 后）抛 EIO。
  const EfsMod = require(path.join(ROOT, 'electron/lib/erasure/erasure-fs.cjs'));
  const origFd = EfsMod.fsyncDir;
  let fdc = 0;
  EfsMod.fsyncDir = function (...a) {
    fdc += 1;
    if (fdc === 3) { const e = new Error('injected EIO post-journal'); e.code = 'EIO'; throw e; }
    return origFd.apply(this, a);
  };
  eq(codeOf(() => svc.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  })), 'ERR_ERASURE_RECOVERY', 'journal rm 后 fsync EIO 抛 recovery');
  EfsMod.fsyncDir = origFd;
  // 关键 P0-3：同实例 live 已采用新 registry，restore 立即被拒（不再暴露旧 live）。
  for (const b of ids) eq(codeOf(() => svc.restoreBackup(b)), 'ERR_ERASURE_CREDENTIAL', '同实例立即不可恢复 ' + b.slice(0, 6));
  // 重启：恢复收敛（journal 已删，formal=expected），重放零写入且 restore 拒绝。
  const svc2 = makeService(bdir, 'l');
  const before = snapshot(bdir);
  const r = svc2.batchRevokeForErasure({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, backupIds: ids, at: AT,
  });
  eq(r.revoked_count, 2, '重启重放 revoked_count=2');
  eq(r.newly_revoked_count, 0, '重启重放 newly=0');
  assert.deepStrictEqual(snapshot(bdir), before, '重启收敛零写入');
  for (const b of ids) eq(codeOf(() => svc2.restoreBackup(b)), 'ERR_ERASURE_CREDENTIAL', '重启后仍不可恢复 ' + b.slice(0, 6));
}

console.log('\nM. 明文删除身份稳定（P0-4：rm 后崩溃不漂 already_absent）');
{
  const dir = mkTmp();
  const plainDir = path.join(dir, 'plain');
  fs.mkdirSync(plainDir, { recursive: true });
  fs.writeFileSync(path.join(plainDir, 'z.tmp'), 'BODY-Z');
  const locators = [{
    kind: 'local_file', rel: 'z.tmp',
    before_sha256: crypto.createHash('sha256').update(fs.readFileSync(path.join(plainDir, 'z.tmp'))).digest('hex'),
    action: 'delete',
  }];
  const id = identity();
  const manifestsDir = path.join(dir, 'manifests');
  // patch Efs.fsyncDir：仅在 baseDir（rm 后）抛 EIO，模拟“rm 完成、manifest 落 deleted 前崩溃”。
  const EfsMod = require(path.join(ROOT, 'electron/lib/erasure/erasure-fs.cjs'));
  const origFd = EfsMod.fsyncDir;
  EfsMod.fsyncDir = function (d, ...rest) {
    if (d === plainDir) { const e = new Error('injected EIO post-rm'); e.code = 'EIO'; throw e; }
    return origFd.call(this, d, ...rest);
  };
  const runner = new ErasureDeletionRunner({ manifestsDir, baseDir: plainDir });
  eq(codeOf(() => runner.converge({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, locators, at: AT,
  })), 'EIO', 'rm 后 baseDir fsync EIO 模拟崩溃');
  EfsMod.fsyncDir = origFd;
  ok(!fs.existsSync(path.join(plainDir, 'z.tmp')), '明文确已删除');
  // 重启续跑：初始 present + 缺失 → deleted（commit-forward），绝不翻 already_absent。
  const runner2 = new ErasureDeletionRunner({ manifestsDir, baseDir: plainDir });
  const res = runner2.converge({
    requestId: id.requestId, credentialId: id.credentialId, executionPlanCommitment: EXE, locators, at: AT,
  });
  eq(res.plaintext_deleted_count, 1, '重启续跑 deleted=1（身份不漂移）');
  eq(res.already_absent_count, 0, '重启续跑 already_absent=0');
  eq(res.phase, 'committed', '重启续跑 committed');
}

console.log('\nN. 空 registry 初始化半写故障（P0-1：formal 不被截断，重启可续）');
{
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  // patch fs.writeSync：首次写含 "backups" 的 stage 时写部分字节后抛 EIO（模拟初始化中断）。
  const origWrite = fs.writeSync;
  let fired = false;
  fs.writeSync = function (fd, str, ...rest) {
    if (!fired && typeof str === 'string' && str.indexOf('"backups"') >= 0) {
      fired = true;
      origWrite.call(this, fd, str.slice(0, 12)); // 仅部分字节进 stage
      const e = new Error('injected EIO init stage'); e.code = 'EIO'; throw e;
    }
    return origWrite.call(this, fd, str, ...rest);
  };
  eq(codeOf(() => makeService(bdir, 'n')), 'EIO', 'init stage 写入中断，构造失败');
  fs.writeSync = origWrite;
  // 关键 P0-1：截断只能落在非权威 stage，formal 绝不能被创建成截断文件。
  ok(!fs.existsSync(path.join(bdir, 'backup-registry.json')), 'formal 未被创建/截断');
  // 重启：清残留 stage，原子初始化成功，formal 完整可严格加载。
  const svc = makeService(bdir, 'n');
  eq(svc.listBackups().length, 0, '重启空库初始化成功，listBackups 为空');
  ok(fs.existsSync(path.join(bdir, 'backup-registry.json')), '重启 formal 完整落盘');
}

console.log('\nO. 畸形现存 registry 零修改拒绝（P0-2）');
{
  // O-1 截断/非法 JSON
  const dir = mkTmp();
  const bdir = path.join(dir, 'bk');
  const svc = makeService(bdir, 'o');
  svc.createBackup({ migrationId: 'm', sourceSnapshotId: 's', content: { x: 1 } });
  const regF = path.join(bdir, 'backup-registry.json');
  fs.writeFileSync(regF, '{"schema"');
  const before = snapshot(bdir);
  eq(codeOf(() => makeService(bdir, 'o')), 'ERR_BACKUP_REGISTRY_CORRUPT', '截断 JSON -> 存储损坏拒绝');
  assert.deepStrictEqual(snapshot(bdir), before, '截断 JSON 现场零修改');
  eq(fs.readFileSync(regF, 'utf8'), '{"schema"', '截断内容原样保留（不修改现场）');
  // O-2 合法 JSON 但缺绝大部分必填字段
  const dir2 = mkTmp();
  const bd2 = path.join(dir2, 'bk');
  makeService(bd2, 'o2'); // 先建严格空 formal
  const rf2 = path.join(bd2, 'backup-registry.json');
  fs.writeFileSync(rf2, JSON.stringify({ backups: { x: { status: 'active' } } }));
  const before2 = snapshot(bd2);
  eq(codeOf(() => makeService(bd2, 'o2')), 'ERR_BACKUP_REGISTRY_CORRUPT', 'Schema 缺字段 -> 存储损坏拒绝');
  assert.deepStrictEqual(snapshot(bd2), before2, 'Schema 缺字段现场零修改');
}

function B_loadDoc(f) {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return null; }
}

console.log('\nD3b-3-3-1 ALL PASS (' + n + ' 断言)');
