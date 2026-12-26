/**
 * M3·D3a-4 验收：redaction 存储原语隔离 userData 全链（设计 v0.2 §10 验收 16-18）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/迁移 CJS，不触网、不起 Electron、
 * 不触碰生产自用库（MIGRATION_COMPLETE=false）；无 IPC/preload/UI 写通道。
 *
 * 覆盖：
 *  1 真实 B 路由激活（多对象多事件：created 快照 / updated delta / 候选 / link-only），
 *    objects 闭包一次 redaction：receipt 头推进、重启闭合、字节哨兵（三层文件 + view-cache
 *    无正文）、归档三文件逐字节不变、session/history 投影无泄露、不重建 event-ledger；
 *  2 命令墓碑文件端全链：markCommandErased → 重启重放恒 ERR_CONTENT_ERASED；
 *    激进 GC 淘汰正常台账但永不淘汰墓碑；
 *  3 portable 导出 → 空 triple 目标库重导：redacted 墓碑不复活、不变 omitted、不建 stub、
 *    不重建 event-ledger；full_audit 同样无正文；
 *  4 no-op 重放零写入零推进；乐观门过期 ERR_VERSION_CONFLICT 零写入；
 *  5 hardDelete 仍 BLOCKED（redaction 原语不提供任何 hardDelete 端口）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Archive = require(path.join(ROOT, 'electron', 'lib', 'migration', 'legacy-event-archive.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));

const FIXED_NOW = '2026-09-17T08:00:00.000Z';
const SENTINEL = '用户私人原话哨兵句-verify-d3a4-不得复活';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3a4-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function snapshotDir(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out[r] = sha64(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
function assertZeroWrite(dir, before, label) {
  const after = snapshotDir(dir);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (before[k] !== after[k]) throw new Error(`${label}：目录发生写入/变化 ${k}`);
  }
  ok(label + '：目录零写入', true);
}
function readText(dir, f) {
  const p = path.join(dir, f);
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

/** 内联影子库造数：多对象多事件，正文全部带哨兵 */
function seedShadowLib(dir) {
  const store = new B.JsonFileStorage(dir);
  const commit = (req) => {
    const rr = store.commitDomain(req);
    if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
    return rr;
  };

  // ① created 行动快照（带命令幂等键，供墓碑全链）
  const a = B.buildCreateAction({ title: SENTINEL + '-行动甲' });
  a.event.idempotency_key = 'k-action:0';
  commit({
    command: 'CreateAction', idempotencyKey: 'k-action',
    fingerprint: B.checksumOf({ title: SENTINEL + '-行动甲' }),
    upsertObjects: [a.object], appendEvents: [a.event],
  });

  // ② updated delta（行动完成）+ created 反思快照，一次领域事务
  const r = B.buildCompleteActionWithReflection(a.object, {
    action_id: a.object.id, content: SENTINEL + '-反思正文',
  });
  commit({
    command: 'CompleteActionWithReflection',
    updateObjects: r.objects.filter((o) => o.id === a.object.id),
    upsertObjects: r.objects.filter((o) => o.id !== a.object.id),
    appendEvents: r.events,
  });

  // ③ created 目标快照（带命令幂等键）
  const g = B.buildCreateCommitment({ title: SENTINEL + '-目标乙' });
  g.events[0].idempotency_key = 'k-goal:0';
  commit({
    command: 'CreateCommitment', idempotencyKey: 'k-goal',
    fingerprint: B.checksumOf({ title: SENTINEL + '-目标乙' }),
    upsertObjects: g.objects, appendEvents: g.events,
  });

  // ④ created 笔记快照 + archived（link-only，无正文体）
  const noteId = crypto.randomUUID();
  const noteObj = {
    id: noteId, type: 'note', content: SENTINEL + '-笔记', status: 'active',
    tags: [], confidence: null, context_refs: [],
    created_at: FIXED_NOW, updated_at: FIXED_NOW, source: 'user',
  };
  const noteCreated = B.LedgerEventSchema.parse({
    id: crypto.randomUUID(), event_type: 'created', object_id: noteId, object_type: 'note',
    timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { object: noteObj },
    proposal_id: null,
  });
  commit({
    command: 'CreateNote', idempotencyKey: 'k-note',
    fingerprint: B.checksumOf({ id: noteId }),
    upsertObjects: [noteObj], appendEvents: [noteCreated],
  });
  const noteArchived = B.LedgerEventSchema.parse({
    id: crypto.randomUUID(), event_type: 'archived', object_id: noteId, object_type: 'note',
    timestamp: FIXED_NOW, actor: 'user', 'source': 'user',
    payload: { previous_status: 'active' }, proposal_id: null,
  });
  store.appendEvent(noteArchived);

  // ⑤ AI 候选（context_input proposed，created 快照，context 族按 object_id 入闭包）
  const c = B.buildEmitContextCandidate({
    candidate_id: crypto.randomUUID(),
    scope_ref: 'project:' + crypto.randomUUID(),
    content: SENTINEL + '-候选摘要',
    origin: 'summary', data_categories: ['ordinary'], model: 'verify-model', provider: 'verify-provider',
  });
  commit({ command: 'EmitContextCandidate', upsertObjects: c.objects, appendEvents: c.events });

  store.flush();
  return {
    store,
    ids: {
      action: a.object.id,
      reflection: r.objects.find((o) => o.type === 'reflection').id,
      goal: g.objects[0].id,
      note: noteId,
      context: c.objects[0].id,
    },
  };
}

/** 标准 plan→build→request */
function planAndBuild(store, scope) {
  const triples = store.getEventTriples();
  const plan = B.planEventRedaction({ triples, scope, redaction_id: U(6403) });
  let counter = 6300;
  const changes = B.buildRedactionChanges(plan, triples, {
    now: FIXED_NOW,
    randomUuid: () => U(counter++),
  });
  const head = store.getLedgerHead();
  const req = {
    redaction_id: plan.redaction_id,
    targets: plan.targets,
    replacements: changes.replacements,
    audit_triples: changes.audit_triples,
    expected: { generation: head.generation, next_event_seq: head.next_event_seq },
    now: FIXED_NOW,
  };
  return { plan, req, head, triples };
}

function activateBRoute(root) {
  const dir = path.join(root, 'live');
  const seeded = seedShadowLib(dir);
  const activationId = crypto.randomUUID();
  const stagingDir = path.join(root, 'staging-b');
  O.materializeBackfillStaging(dir, activationId, stagingDir);
  if (O.inspectStaging(stagingDir).complete !== true) throw new Error('B staging 不 complete');
  const protector = KP.createTestKeyProtector('verify-seed');
  const r = Coord.commitActivation({
    route: 'b_shadow_promotion', dataDir: dir, stagingDir, protector,
    activationId, now: () => FIXED_NOW,
  });
  if (r.status !== 'committed_restart_required') throw new Error('B 激活失败: ' + JSON.stringify(r));
  const boot = Boot.bootstrapActivation(dir);
  if (boot.action !== 'activated') throw new Error('bootstrap 未激活: ' + JSON.stringify(boot));
  return { dir, seeded, ids: seeded.ids, activationId, protector };
}

/** 手工构造一个空的 triple 权威库（用于导入目标；空库 B 路由 no_existing_shadow 不适用） */
function emptyTripleDir(root) {
  const dir = path.join(root, 'target');
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    generation: 0, nextEventSeq: 0, nextObjectSeq: 1, objectSeq: {},
    idem: {}, idemErased: {},
    ledger_mode: 'triple_authoritative',
    activation_id: 'act-target-empty',
    activated_at: FIXED_NOW,
    activation_generation_exclusive: 1,
    activation_event_seq_exclusive: 0,
    receipt_ref: 'receipt-target-empty',
    ledger_format_version: 2,
    dual_body_activation_generation: null,
    dual_body_activated_at: null,
  };
  fs.writeFileSync(path.join(dir, 'storage-meta.json'), JSON.stringify({ version: 2, data: meta }, null, 2));
  fs.writeFileSync(path.join(dir, 'event-envelopes.json'),
    JSON.stringify({ version: 2, ledger_format_version: 2, data: [] }, null, 2));
  fs.writeFileSync(path.join(dir, 'event-links.json'), JSON.stringify({ version: 2, data: {} }, null, 2));
  fs.writeFileSync(path.join(dir, 'event-bodies.json'), JSON.stringify({ version: 2, data: {} }, null, 2));
  fs.writeFileSync(path.join(dir, 'event-alignment-stubs.json'), JSON.stringify({ version: 2, data: {} }, null, 2));
  const s = new B.JsonFileStorage(dir);
  if (s.recognizeLedgerMode().mode !== 'triple_authoritative') throw new Error('空 triple 目标夹具不成立');
  return dir;
}

function main() {
  // ── 1：B 路由激活 → objects 闭包 redaction 全链 ──
  const root = mkTmp();
  const act = activateBRoute(root);
  const dir = act.dir;
  {
    let store = new B.JsonFileStorage(dir);
    ok('起点 triple_authoritative', store.recognizeLedgerMode().mode === 'triple_authoritative');
    const nBefore = store.getEventTriples().length;
    ok('激活后无在线 event-ledger', !fs.existsSync(path.join(dir, 'event-ledger.json')));

    // 归档三文件 SHA 快照（redaction 绝不触碰激活期加密归档）
    const archiveFiles = [Archive.INLINE_ARCHIVE_FILE, Archive.PROVENANCE_ARCHIVE_FILE, Archive.ARCHIVE_KEYS_FILE];
    const archiveShaBefore = Object.fromEntries(archiveFiles.map((f) => [f, sha64(fs.readFileSync(path.join(dir, f)))]));

    // 派生缓存注入哨兵（redaction 必须同事务失效）
    store.setViewCache('gp:data:session', { text: SENTINEL + '-view-cache' });

    const scope = { kind: 'objects', object_ids: Object.values(act.ids) };
    const { plan, req, head } = planAndBuild(store, scope);
    const redactedCount = plan.targets.filter((t) =>
      t.disposition === 'redact_body_and_link' || t.disposition === 'redact_link_only').length;
    const redactedBodyCount = plan.targets.filter((t) =>
      t.disposition === 'redact_body_and_link').length;
    ok('规划目标全部可擦（无 blocking/unknown/corrupt）',
      plan.targets.every((t) => t.disposition === 'redact_body_and_link' || t.disposition === 'redact_link_only'),
      plan.targets.map((t) => t.disposition).join(','));
    const receipt = store.redactEventTriples(req);
    ok('receipt changed=true', receipt.changed === true);
    ok('一目标一审计事件',
      receipt.audit_event_seqs.length === redactedCount &&
      receipt.redacted_event_ids.length === redactedCount,
      `redacted=${redactedCount} audit=${receipt.audit_event_seqs.length}`);
    ok('头推进 g+1 / seq+N',
      receipt.head_after.generation === head.generation + 1 &&
      receipt.head_after.next_event_seq === head.next_event_seq + redactedCount,
      `g ${head.generation}→${receipt.head_after.generation}, seq ${head.next_event_seq}→${receipt.head_after.next_event_seq}`);
    ok('legacy_archive_still_contains 恒 true', receipt.legacy_archive_still_contains === true);

    // 归档三文件逐字节不变
    for (const f of archiveFiles) {
      ok('归档不变 ' + f, sha64(fs.readFileSync(path.join(dir, f))) === archiveShaBefore[f]);
    }

    // 重启：构造期三层一致性校验必须通过，模式仍 triple
    store = new B.JsonFileStorage(dir);
    ok('redaction 后重启闭合 triple_authoritative', store.recognizeLedgerMode().mode === 'triple_authoritative');
    const head2 = store.getLedgerHead();
    ok('重启后账本头持久化',
      head2.generation === receipt.head_after.generation &&
      head2.next_event_seq === receipt.head_after.next_event_seq,
      JSON.stringify(head2));

    // 字节哨兵：三层文件 + view-cache 无正文；event-ledger 不重建
    for (const f of ['event-bodies.json', 'event-links.json', 'view-cache.json']) {
      ok('字节哨兵：' + f + ' 无正文', !readText(dir, f).includes(SENTINEL), f);
    }
    ok('redaction 不重建 event-ledger.json', !fs.existsSync(path.join(dir, 'event-ledger.json')));
    // 对象当前态不在本原语范围（D3b 才擦）：raw-materials 仍含哨兵，证明没有越权擦除
    ok('本原语不触碰对象当前态（D3b 边界）', readText(dir, 'raw-materials.json').includes(SENTINEL));

    // 投影无泄露：session DTO 与按对象历史
    const sessionJson = JSON.stringify(store.getSessionEventViews());
    ok('session 投影无哨兵', !sessionJson.includes(SENTINEL));
    const historyJson = JSON.stringify(store.getObjectHistoryView(act.ids.action));
    ok('ObjectHistory 投影无哨兵', !historyJson.includes(SENTINEL));

    // 审计信封本体不含正文：审计事件 body_redacted 是 redaction 族 link，无 content body
    const auditTriples = store.getEventTriples().filter((t) =>
      t.envelope.event_type_envelope_safe === 'body_redacted' ||
      t.envelope.event_type_family === 'audit');
    ok('审计事件数量=N 且无一带 present 正文体',
      auditTriples.length === redactedCount &&
      auditTriples.every((t) => !t.body || t.body.body_status !== 'present'),
      'audit=' + auditTriples.length);

    // ── 2：命令墓碑文件端全链 + GC 豁免 ──
    store.markCommandErased('k-action', 'CreateAction');
    const replayReq = () => {
      const b = B.buildCreateAction({ title: SENTINEL + '-行动甲' });
      b.event.idempotency_key = 'k-action:0';
      store.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k-action',
        fingerprint: B.checksumOf({ title: SENTINEL + '-行动甲' }),
        upsertObjects: [b.object], appendEvents: [b.event],
      });
    };
    expectThrow(replayReq, 'ERR_CONTENT_ERASED');
    // 激进 GC：正常台账键淘汰，墓碑豁免（墓碑不进 idemEntries，结构上扫不到）
    const gc = store.gcIdempotency({ defaultTtlMs: 0, maxEntries: 0 }, Date.now() + 1000);
    ok('GC 淘汰正常台账键', (gc.evicted || []).length >= 2, 'evicted=' + JSON.stringify(gc.evicted || []));
    // 重启后墓碑仍在、重放仍拒
    const store3 = new B.JsonFileStorage(dir);
    expectThrow(() => {
      const b = B.buildCreateAction({ title: SENTINEL + '-行动甲' });
      b.event.idempotency_key = 'k-action:0';
      store3.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k-action',
        fingerprint: B.checksumOf({ title: SENTINEL + '-行动甲' }),
        upsertObjects: [b.object], appendEvents: [b.event],
      });
    }, 'ERR_CONTENT_ERASED');
    ok('GC 后重启，墓碑仍拒重放', true);

    // ── 3：portable 导出 → 空 triple 目标重导，墓碑不复活 ──
    const kernel = new B.Kernel({ storage: store3 });
    const portable = kernel.exportAll({ mode: 'portable' });
    const fullAudit = kernel.exportAll({ mode: 'full_audit' });
    // 事件三层无哨兵（对象当前态不在本原语范围，D3b 才擦，objects 保留是预期）
    ok('portable 包 event_triples 无哨兵', !JSON.stringify(portable.event_triples).includes(SENTINEL));
    ok('full_audit 包 event_triples 无哨兵（已擦正文不随审计导出复活）',
      !JSON.stringify(fullAudit.event_triples).includes(SENTINEL));
    ok('对象当前态仍随导出携带（D3b 边界，本原语不擦对象）',
      JSON.stringify(portable).includes(SENTINEL));
    const redactedInPkg = (portable.event_triples.bodies || []).filter((b) =>
      b.body_status === 'redacted').length;
    ok('portable 携带 redacted 墓碑（link-only 目标无 body）', redactedInPkg === redactedBodyCount,
      'redacted bodies=' + redactedInPkg);

    const targetDir = emptyTripleDir(mkTmp());
    const targetKernel = new B.Kernel({ storage: new B.JsonFileStorage(targetDir) });
    const summary = targetKernel.importFromExport(portable);
    ok('导入无解析失败', summary.event_parse_failures === 0, JSON.stringify(summary));
    const target2 = new B.JsonFileStorage(targetDir);
    ok('导入目标不重建 event-ledger.json', !fs.existsSync(path.join(targetDir, 'event-ledger.json')));
    ok('导入目标 event-bodies.json 无哨兵', !readText(targetDir, 'event-bodies.json').includes(SENTINEL));
    ok('导入目标 event-links.json 无哨兵', !readText(targetDir, 'event-links.json').includes(SENTINEL));
    const importedTriples = target2.getEventTriples();
    const redactedAfterImport = importedTriples.filter((t) =>
      t.body && t.body.body_status === 'redacted').length;
    const omittedAfterImport = importedTriples.filter((t) =>
      t.body && t.body.body_status === 'omitted_by_export').length;
    ok('redacted 墓碑往返后仍为 redacted（未变 omitted）', redactedAfterImport === redactedInPkg,
      'redacted=' + redactedAfterImport);
    ok('已擦事件无一被伪装成 omitted', omittedAfterImport === 0, 'omitted=' + omittedAfterImport);
    const targetSession = JSON.stringify(target2.getSessionEventViews());
    ok('导入目标 session 投影无哨兵', !targetSession.includes(SENTINEL));
    // 存根桶必须为空（triple 态导入不建 stub）
    const stubsDoc = JSON.parse(readText(targetDir, 'event-alignment-stubs.json'));
    ok('triple 目标导入不建 alignment stub', Object.keys(stubsDoc.data || {}).length === 0);

    // ── 4：no-op 重放零写入零推进；乐观门过期零写入 ──
    const store4 = new B.JsonFileStorage(dir);
    const noop = planAndBuild(store4, scope);
    ok('二次规划全部 already_redacted/nothing_to_redact',
      noop.plan.targets.every((t) => t.disposition === 'already_redacted'),
      noop.plan.targets.map((t) => t.disposition).join(','));
    const beforeNoop = snapshotDir(dir);
    const noopReceipt = store4.redactEventTriples(noop.req);
    ok('no-op 批次 changed=false', noopReceipt.changed === false);
    ok('no-op 头不推进',
      noopReceipt.head_after.generation === noop.head.generation &&
      noopReceipt.head_after.next_event_seq === noop.head.next_event_seq);
    assertZeroWrite(dir, beforeNoop, 'no-op 重放');

    const stale = planAndBuild(store4, scope);
    stale.req.expected = { generation: stale.head.generation - 1, next_event_seq: stale.head.next_event_seq - 1 };
    const beforeStale = snapshotDir(dir);
    expectThrow(() => store4.redactEventTriples(stale.req), 'ERR_VERSION_CONFLICT');
    assertZeroWrite(dir, beforeStale, '乐观门过期');

    // ── 5：hardDelete 仍 BLOCKED：存储端口不存在 hardDelete；归档原文保留待 D3b 吊销 DEK ──
    ok('JsonFileStorage 无 hardDelete 端口', typeof store4.hardDelete === 'undefined');
    const opened = Archive.openArchiveBundle(act.protector, {
      activationId: act.activationId,
      files: {
        [Archive.INLINE_ARCHIVE_FILE]: fs.readFileSync(path.join(dir, Archive.INLINE_ARCHIVE_FILE), 'utf8'),
        [Archive.PROVENANCE_ARCHIVE_FILE]: fs.readFileSync(path.join(dir, Archive.PROVENANCE_ARCHIVE_FILE), 'utf8'),
        [Archive.ARCHIVE_KEYS_FILE]: fs.readFileSync(path.join(dir, Archive.ARCHIVE_KEYS_FILE), 'utf8'),
      },
    });
    ok('加密归档内联账本仍保留原文（redaction 原语不吊销 DEK，D3b 才全域擦除）',
      opened.inlineLedger.toString('utf8').includes(SENTINEL));
  }

  console.log(`\nD3a-4 全链验收全部通过：${pass} 项断言 PASS`);
}

main();
