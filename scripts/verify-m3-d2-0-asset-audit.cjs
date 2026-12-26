'use strict';
/**
 * M3·D2-0 只读资产审计验证（不起 Electron、不触外网、不改任何数据）：
 *  1. 注册表与源码交叉守卫：源码里出现的每个 gp:* 都必须在注册表（存储键 / IPC 通道 / safeStorage 文件）；
 *  2. inventoryLegacy：计数/字节/校验、parse-error、未登记键、backup-* 快照，且输出不含任何值；
 *  3. detectPlaintextSecrets：字段名/值形态命中、只报位置与长度不回显密钥、干净库不误报；
 *  4. assessFinalStoreEmpty / assessStagingReusable：目标为空守卫与 staging 复用判定。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const reg = require('../electron/lib/migration/legacy-asset-registry.cjs');
const audit = require('../electron/lib/migration/legacy-audit.cjs');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }

function fakeStorage(map) {
  return {
    listKeys: () => Object.keys(map),
    getItem: (k) => (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null),
  };
}

(async () => {
  console.log('M3·D2-0 真实资产审计 / 明文 Key 扫描 / 目标为空守卫（只读）');

  // ── 1. 注册表 × 源码交叉守卫 ──────────────────────────────
  const sourceTokens = new Set();
  function scanDir(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (['node_modules', 'dist', 'vendor', '__tests__'].includes(e.name)) continue;
        scanDir(p);
      } else if (/\.(ts|tsx|cjs|js)$/.test(e.name)) {
        const s = fs.readFileSync(p, 'utf8');
        for (const m of s.matchAll(/gp:[a-z0-9-]+/g)) sourceTokens.add(m[0]);
      }
    }
  }
  scanDir(path.join(__dirname, '..', 'apps', 'web', 'src'));
  scanDir(path.join(__dirname, '..', 'electron'));
  const registered = new Set(reg.LEGACY_ASSETS.map((a) => a.key));
  const unregistered = [];
  for (const tok of sourceTokens) {
    if (registered.has(tok)) continue;
    if (tok.startsWith('gp:backup-')) continue; // 动态前缀，注册表以 gp:backup- 覆盖
    unregistered.push(tok);
  }
  assert.deepStrictEqual(unregistered, [], '源码出现未登记的 gp:* 键/通道：' + unregistered.join(','));
  // 内部一致性：存储资产字段齐全
  for (const a of reg.STORAGE_KEYS) {
    assert.ok(a.domain && a.disposition && a.sensitivity && a.target, a.key + ' 分类字段不全');
  }
  // 迁移集合符合 v0.2 设计
  const mig = reg.MIGRATING_KEYS.map((a) => a.key).sort();
  for (const k of ['gp:raw-materials', 'gp:event-ledger', 'gp:chat-threads', 'gp:context-snapshot',
    'gp:model-config', 'gp:flags', 'gp:reminder-state', 'gp:exit-choice', 'gp:cloud-notice-dismissed']) {
    assert.ok(mig.includes(k), '应迁移集合缺 ' + k);
  }
  for (const k of ['gp:appearance', 'gp:dark', 'gp:list-expanded']) {
    assert.strictEqual(reg.getLegacyAsset(k).disposition, 'keep-local');
  }
  ok('源码 gp:* 全部登记（存储/IPC/safeStorage 分类齐全），迁移/留本地集合与 v0.2 一致');

  // ── 2. inventoryLegacy ───────────────────────────────────
  const store = fakeStorage({
    'gp:raw-materials': JSON.stringify({ data: { a: 1, b: 2 }, version: 1 }),
    'gp:chat-threads': JSON.stringify([{ id: 't1' }, { id: 't2' }]),
    'gp:appearance': JSON.stringify({ theme: 'light' }),
    'gp:view-cache': '{broken-json,,,',
    'gp:backup-20260801': JSON.stringify({ secret: '旧明文快照内容 SECRET-BODY' }),
    'gp:rogue-unknown': JSON.stringify({ x: 1 }), // 未登记键
  });
  const inv = audit.inventoryLegacy(store.listKeys, store.getItem);
  const byKey = Object.fromEntries(inv.items.map((i) => [i.key, i]));
  assert.strictEqual(byKey['gp:raw-materials'].present, true);
  assert.strictEqual(byKey['gp:raw-materials'].itemCount, 2); // data 下两个自有键
  assert.strictEqual(byKey['gp:chat-threads'].itemCount, 2);
  assert.ok(byKey['gp:raw-materials'].sha256 && byKey['gp:raw-materials'].sha256.length === 64);
  assert.deepStrictEqual(inv.parseErrors, ['gp:view-cache'], '坏 JSON 应被识别');
  assert.deepStrictEqual(inv.unknownKeys, ['gp:rogue-unknown'], '未登记 gp:* 应上报');
  assert.strictEqual(inv.backupSnapshotCount, 1, 'gp:backup-* 应计入快照');
  assert.strictEqual(byKey['gp:backup-20260801'].disposition, 'inventory-only');
  // 输出绝不包含任何原始值
  assert.ok(!JSON.stringify(inv).includes('SECRET-BODY'), '盘点输出不得包含原始正文');
  assert.ok(inv.totalBytes > 0 && inv.presentCount >= 5);
  ok('inventoryLegacy 计数/字节/校验/坏 JSON/未登记键/backup 快照正确，且零正文回显');

  // 空库盘点安全
  const emptyInv = audit.inventoryLegacy(() => [], () => null);
  assert.strictEqual(emptyInv.presentCount, 0);
  assert.deepStrictEqual(emptyInv.unknownKeys, []);

  // ── 3. detectPlaintextSecrets ────────────────────────────
  const withKey = fakeStorage({
    'gp:model-config': JSON.stringify({
      deepseekModel: 'x', deepseekBaseUrl: 'https://api.example.com',
      deepseekApiKey: 'sk-AAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      nested: { api_key: 'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz' },
    }),
  });
  const det = audit.detectPlaintextSecrets(withKey.getItem, withKey.listKeys);
  assert.strictEqual(det.found, true);
  const paths = det.locations.map((l) => l.path).sort();
  assert.ok(paths.includes('deepseekApiKey'), '应命中 deepseekApiKey 字段');
  assert.ok(paths.includes('nested.api_key'), '应递归命中嵌套 api_key');
  // 绝不回显密钥值，只给长度
  assert.ok(!JSON.stringify(det.locations).includes('AAAA'), '不得回显密钥值');
  assert.ok(det.locations.every((l) => typeof l.length === 'number' && l.match));
  // 值形态（普通字符串字段里塞 sk-）
  const valHit = audit.detectPlaintextSecrets(
    fakeStorage({ 'gp:flags': JSON.stringify({ note: 'sk-BBBBBBBBBBBBBBBB' }) }).getItem,
    () => ['gp:flags'],
  );
  assert.ok(valHit.found && valHit.locations[0].match.startsWith('value-pattern:'));
  // 干净库不误报
  const clean = audit.detectPlaintextSecrets(
    fakeStorage({ 'gp:model-config': JSON.stringify({ deepseekModel: 'm', ollamaBaseUrl: 'http://localhost:11434' }) }).getItem,
    () => ['gp:model-config'],
  );
  assert.strictEqual(clean.found, false);
  // 标准 UUID 是标识符不是密钥：不得被 long-b64 误报（D2-6 全矩阵发现的回归点）
  const uuidish = audit.detectPlaintextSecrets(
    fakeStorage({ 'gp:raw-materials': JSON.stringify([{ id: '550e8400-e29b-41d4-a716-446655440000', commitment_ref_id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8' }]) }).getItem,
    () => ['gp:raw-materials'],
  );
  assert.strictEqual(uuidish.found, false);
  ok('detectPlaintextSecrets 命中字段名/嵌套/值形态，只报位置长度不泄密，干净库与 UUID 不误报');

  // ── 4. 目标为空守卫 ──────────────────────────────────────
  assert.deepStrictEqual(audit.assessFinalStoreEmpty({ objects: [], events: [] }),
    { empty: true, code: 'empty', objectCount: 0, eventCount: 0 });
  const nonEmpty = audit.assessFinalStoreEmpty({ objects: [{ id: 'x' }], events: [] });
  assert.strictEqual(nonEmpty.empty, false);
  assert.strictEqual(nonEmpty.code, 'target_not_empty');
  // 兼容 JsonFileStorage 形态
  const storeLike = { getAllObjects: () => [], getAllEvents: () => [] };
  assert.strictEqual(audit.assessFinalStoreEmpty(storeLike).empty, true);
  // 用真实空 JsonFileStorage 再验一次
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d20-'));
  const js = new B.JsonFileStorage(tmp);
  assert.strictEqual(audit.assessFinalStoreEmpty(js).empty, true);
  ok('assessFinalStoreEmpty：空目标放行，任何业务对象/事件即 target_not_empty');

  // staging 复用判定
  assert.strictEqual(audit.assessStagingReusable(null, 'm1').state, 'fresh');
  assert.strictEqual(audit.assessStagingReusable({ migration_id: 'm1', objects: [{ id: 1 }] }, 'm1').state, 'resumable');
  const stale = audit.assessStagingReusable({ migration_id: 'old', objects: [{ id: 1 }] }, 'm1');
  assert.strictEqual(stale.state, 'stale');
  assert.strictEqual(stale.code, 'staging_migration_mismatch');
  ok('assessStagingReusable：fresh/resumable/stale 三态正确，异 migration 不覆盖');

  console.log('\nD2-0 asset-audit ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
