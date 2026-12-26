'use strict';
/**
 * M3·D3a-3-0（boundary hardening）ledger_mode 五态只读识别 命令级验证
 * （不起 Electron、不触外网、不删真实数据）：
 *  - 纯解析器矩阵：inline_only / validated_shadow / 完整元组 triple / Web·memory 禁 triple /
 *    journal prepared·committed·malformed / 元组全有或全无 / meta-header 冲突 / 非法证据；
 *  - 真实文件后端：空库、自产三层、纯旧库、P0-2 同实例黏滞链、prepared/malformed journal、
 *    完整元组+内联迁出=triple、元组残缺、meta/header 冲突；识别过程目录字节级零变化；
 *  - 静态守卫：三后端共用纯解析器、文件/Web 真实采集 journal 与在线内联存在性（不硬编码 true/null）、
 *    mp-storage 不实现、preload 不暴露、reason_codes 封闭枚举、本片不写 mode/activation_id/staging。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a3-0-')); }
function snapshotDir(dir) {
  const out = {};
  for (const name of fs.readdirSync(dir)) {
    if (name === 'txn') continue;
    out[name] = fs.readFileSync(path.join(dir, name), 'utf-8');
  }
  return out;
}
const wrap = (data) => JSON.stringify({ version: 2, data }, null, 2);
// activation journal 固定信封版本 1（独立于业务文件 {version:2,data}）
const wrapJournal = (data) => JSON.stringify({ version: 1, data }, null, 2);
function fullTupleMeta(meta, over = {}) {
  return Object.assign({
    ledger_mode: 'triple_authoritative',
    dual_body_activation_generation: null,
    activation_id: 'act-1',
    activated_at: '2026-09-12T00:00:00.000Z',
    activation_generation_exclusive: (meta.generation || 0) + 1,
    activation_event_seq_exclusive: meta.nextEventSeq || 0,
    receipt_ref: 'receipt-1',
    ledger_format_version: 2,
  }, over);
}
function patchMeta(dir, mut) {
  const p = path.join(dir, 'storage-meta.json');
  const f = JSON.parse(fs.readFileSync(p, 'utf-8'));
  mut(f.data);
  fs.writeFileSync(p, JSON.stringify(f, null, 2));
}
function writeJournal(dir, data) {
  fs.writeFileSync(path.join(dir, 'activation-journal.json'), wrapJournal(data));
}
/** 直接写 journal 原文（严格信封负向矩阵） */
function writeJournalRaw(dir, text) {
  fs.writeFileSync(path.join(dir, 'activation-journal.json'), text);
}
const R = B.LEDGER_MODE_REASONS;

(async () => {
  console.log('M3·D3a-3-0 ledger_mode 五态只读识别（boundary hardening）命令级验证');

  // 1 纯解析器矩阵（经 bundle 调用，证明主进程产物可用）
  const base = {
    platform: 'electron',
    meta: { dual_body_activation_generation: null },
    header: { ledger_format_version: null },
    triples: { envelopeCount: 0, linkCount: 0, bodyCount: 0, stubCount: 0, closed: false, persisted: false, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: true },
    journal: null,
  };
  const fullMeta = fullTupleMeta({ generation: 10, nextEventSeq: 8 });
  assert.strictEqual(B.resolveLedgerMode(base).mode, 'inline_only');
  const shadow = B.resolveLedgerMode({
    ...base,
    triples: { envelopeCount: 2, linkCount: 2, bodyCount: 1, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 2, onlinePresent: true },
  });
  assert.strictEqual(shadow.mode, 'inline_with_validated_shadow');
  assert.strictEqual(
    B.resolveLedgerMode({
      ...base,
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 1, closed: true, persisted: true, importStubOnly: false },
    }).mode,
    'inline_with_validated_shadow',
  );
  assert.strictEqual(
    B.resolveLedgerMode({
      ...base,
      triples: { envelopeCount: 2, linkCount: 1, bodyCount: 0, stubCount: 0, closed: false, persisted: true, importStubOnly: false },
    }).mode,
    'recovery_required',
  );
  // 完整元组 triple（electron，内联已迁出、inline header 自然为 null、triple header=2）
  assert.strictEqual(
    B.resolveLedgerMode({
      platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
      tripleHeader: { ledger_format_version: 2 },
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
      inline: { eventCount: 0, onlinePresent: false }, journal: null,
    }).mode,
    'triple_authoritative',
  );
  // 第二轮加固 P0-2：triple 声明但三层权威清单头缺失 → recovery（{version:2} 包装版本不算）；=1 属与 meta 冲突
  const thNull = B.resolveLedgerMode({
    platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
    tripleHeader: { ledger_format_version: null },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false }, journal: null,
  });
  assert.strictEqual(thNull.mode, 'recovery_required');
  assert.strictEqual(thNull.reason_codes[0], R.ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2);
  const thOne = B.resolveLedgerMode({
    platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
    tripleHeader: { ledger_format_version: 1 },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false }, journal: null,
  });
  assert.strictEqual(thOne.reason_codes[0], R.META_HEADER_MISMATCH);
  // 无激活声明但 triple header 自称 v2 → HEADER_V2_WITHOUT_ACTIVATION
  assert.strictEqual(
    B.resolveLedgerMode({
      ...base,
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
      tripleHeader: { ledger_format_version: 2 },
    }).reason_codes[0],
    R.HEADER_V2_WITHOUT_ACTIVATION,
  );
  // 元组缺一即 TUPLE_INCOMPLETE（全有或全无）
  for (const key of ['activation_id', 'activated_at', 'activation_generation_exclusive',
    'activation_event_seq_exclusive', 'receipt_ref', 'ledger_format_version']) {
    const partial = { ...fullMeta, [key]: null };
    const rr = B.resolveLedgerMode({
      platform: 'electron', meta: partial, header: { ledger_format_version: null },
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
      inline: { eventCount: 0, onlinePresent: false }, journal: null,
    });
    assert.strictEqual(rr.mode, 'recovery_required', key + ' 缺失应 recovery');
    assert.ok(rr.reason_codes.includes(R.ACTIVATION_TUPLE_INCOMPLETE), key + ' 缺失原因码');
  }
  // meta/header 格式副本冲突
  assert.strictEqual(
    B.resolveLedgerMode({
      ...base,
      meta: { dual_body_activation_generation: null, ledger_format_version: 2 },
      header: { ledger_format_version: 1 },
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    }).reason_codes[0],
    R.META_HEADER_MISMATCH,
  );
  // Web / memory 即使元组完整也永不 triple
  for (const plat of ['web', 'memory']) {
    const wr = B.resolveLedgerMode({
      platform: plat, meta: fullMeta, header: { ledger_format_version: null },
      triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
      inline: { eventCount: 0, onlinePresent: false }, journal: null,
    });
    assert.strictEqual(wr.mode, 'recovery_required');
  }
  // journal prepared → activating/rollbackable；committed+完整元组 → activating/convergeable；malformed → recovery
  const prep = B.resolveLedgerMode({
    ...base,
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    journal: { phase: 'prepared', activation_id: 'act-1' },
  });
  assert.strictEqual(prep.mode, 'activating');
  assert.strictEqual(prep.journal_phase, 'prepared');
  assert.strictEqual(prep.recovery_hint, 'rollbackable');
  const comm = B.resolveLedgerMode({
    platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
    tripleHeader: { ledger_format_version: 2 },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false },
    journal: { phase: 'committed', activation_id: 'act-1' },
  });
  assert.strictEqual(comm.mode, 'activating');
  assert.strictEqual(comm.recovery_hint, 'convergeable');
  // 第二轮加固 P0-1：prepared/committed 缺 activation_id → JOURNAL_IDENTITY_MISSING
  const prepNoId = B.resolveLedgerMode({
    ...base,
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    journal: { phase: 'prepared', activation_id: null },
  });
  assert.strictEqual(prepNoId.mode, 'recovery_required');
  assert.strictEqual(prepNoId.reason_codes[0], R.JOURNAL_IDENTITY_MISSING);
  // committed id 与 meta 不一致 → META_JOURNAL_CONFLICT
  const idMismatch = B.resolveLedgerMode({
    platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
    tripleHeader: { ledger_format_version: 2 },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false },
    journal: { phase: 'committed', activation_id: 'act-other' },
  });
  assert.strictEqual(idMismatch.mode, 'recovery_required');
  assert.strictEqual(idMismatch.reason_codes[0], R.META_JOURNAL_CONFLICT);
  // committed 缺 triple header → ARTIFACTS_MISSING
  const commNoTh = B.resolveLedgerMode({
    platform: 'electron', meta: fullMeta, header: { ledger_format_version: null },
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    inline: { eventCount: 0, onlinePresent: false },
    journal: { phase: 'committed', activation_id: 'act-1' },
  });
  assert.strictEqual(commNoTh.mode, 'recovery_required');
  assert.strictEqual(commNoTh.reason_codes[0], R.JOURNAL_COMMITTED_ARTIFACTS_MISSING);
  const malformed = B.resolveLedgerMode({
    ...base,
    triples: { envelopeCount: 1, linkCount: 1, bodyCount: 0, stubCount: 0, closed: true, persisted: true, importStubOnly: false },
    journal: { phase: 'malformed' },
  });
  assert.strictEqual(malformed.mode, 'recovery_required');
  assert.strictEqual(malformed.reason_codes[0], R.JOURNAL_UNREADABLE);
  // 非法证据 fail-closed 不抛异常，动态细节只进 diagnostics
  const illegal = B.resolveLedgerMode({ ...base, triples: { ...base.triples, envelopeCount: -1 } });
  assert.strictEqual(illegal.mode, 'recovery_required');
  assert.deepStrictEqual(illegal.reason_codes, [R.ILLEGAL_EVIDENCE]);
  assert.ok(illegal.diagnostics.length > 0);
  assert.deepStrictEqual(B.resolveLedgerMode(base), B.resolveLedgerMode(JSON.parse(JSON.stringify(base))));
  ok('纯解析器：五态矩阵、元组全有或全无、meta/header 冲突、Web/memory 禁 triple、journal 三态、fail-closed、确定性');

  // 1b final-closeout：共用严格 journal 信封解析器（经 bundle 调用）
  assert.strictEqual(B.ACTIVATION_JOURNAL_ENVELOPE_VERSION, 1, 'journal 固定信封版本=1');
  assert.strictEqual(typeof B.parseActivationJournalEvidence, 'function', 'bundle 导出共用解析器');
  assert.deepStrictEqual(
    B.parseActivationJournalEvidence({ version: 1, data: { phase: 'prepared', activation_id: 'act-1' } }, 'file'),
    { phase: 'prepared', activation_id: 'act-1' },
  );
  assert.deepStrictEqual(
    B.parseActivationJournalEvidence({ v: 1, data: { phase: 'committed', activation_id: 'act-1' } }, 'web'),
    { phase: 'committed', activation_id: 'act-1' },
  );
  const journalBad = [
    { phase: 'prepared', activation_id: 'act-1' }, // 无信封
    { version: 2, data: { phase: 'prepared', activation_id: 'act-1' } }, // 错误版本
    { v: 2, data: { phase: 'prepared', activation_id: 'act-1' } },
    { version: 1, data: { phase: 'prepared', activation_id: 'act-1' }, extra: 'x' }, // 外层未知字段
    { v: 1, data: { phase: 'prepared', activation_id: 'act-1' }, extra: 'x' },
    { version: 1, data: { phase: 'prepared', activation_id: 'act-1', sneaky: 1 } }, // 内层未知字段
    { version: 1, data: { phase: 'weird', activation_id: 'act-1' } }, // 非法 phase
    { version: 1, data: { phase: 'prepared' } }, // 缺 id
    { version: 1, data: { phase: 'prepared', activation_id: '' } }, // 空 id
    { v: 1, data: { phase: 'prepared', activation_id: 'act-1' } }, // file/web 包裹键不混用
    null, 'x', [],
  ];
  for (const bad of journalBad) {
    assert.strictEqual(B.parseActivationJournalEvidence(bad, 'file').phase, 'malformed',
      'file journal 违规应 malformed: ' + JSON.stringify(bad));
  }
  for (const bad of [
    { phase: 'prepared', activation_id: 'act-1' },
    { version: 1, data: { phase: 'prepared', activation_id: 'act-1' } },
    { v: 1, data: { phase: 'prepared' } },
  ]) {
    assert.strictEqual(B.parseActivationJournalEvidence(bad, 'web').phase, 'malformed',
      'web journal 违规应 malformed: ' + JSON.stringify(bad));
  }
  ok('final-closeout：共用 parseActivationJournalEvidence 固定版本 1、内外层 strict、坏形态全 malformed');

  // 2 文件后端：空库 inline_only，识别零写入
  const dir2 = tmpDir();
  const s2 = new B.JsonFileStorage(dir2);
  assert.strictEqual(typeof s2.recognizeLedgerMode, 'function', '文件后端实现只读端口');
  const before2 = snapshotDir(dir2);
  assert.strictEqual(s2.recognizeLedgerMode().mode, 'inline_only');
  s2.recognizeLedgerMode();
  assert.deepStrictEqual(snapshotDir(dir2), before2, '识别前后目录零变化');
  ok('文件端空库 inline_only 且 recognizeLedgerMode 字节级零写入');

  // 3 自产三层 → 影子并行；销毁重建结论一致
  const dir3 = tmpDir();
  const s3a = new B.JsonFileStorage(dir3);
  const built = B.buildCreateAction({ title: 'd3a3-0 种子', description: 'd' });
  s3a.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-seed',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s3a.flush();
  assert.strictEqual(s3a.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  const s3b = new B.JsonFileStorage(dir3);
  const before3 = snapshotDir(dir3);
  assert.strictEqual(s3b.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  assert.deepStrictEqual(snapshotDir(dir3), before3, '重建后识别仍零写入');
  ok('文件端自产三层→影子并行；销毁同目录重建结论一致且零写入');

  // 4 纯旧库夹具 → inline_only；P0-2：本会话首次三层落盘后立即 validated_shadow，重建一致
  const dir4 = tmpDir();
  const oldBuilt = B.buildCreateAction({ title: '旧库', description: 'd' });
  fs.writeFileSync(path.join(dir4, 'raw-materials.json'), wrap([oldBuilt.object]));
  fs.writeFileSync(path.join(dir4, 'event-ledger.json'), wrap([oldBuilt.event]));
  fs.writeFileSync(path.join(dir4, 'storage-meta.json'), wrap({
    generation: 1, nextEventSeq: 1, nextObjectSeq: 1,
    objectSeq: { [oldBuilt.object.id]: 0 }, idem: {}, idemErased: {},
    dual_body_activation_generation: null, dual_body_activated_at: null,
  }));
  const s4 = new B.JsonFileStorage(dir4);
  assert.ok(!fs.existsSync(path.join(dir4, 'event-envelopes.json')), '旧库无三层文件');
  assert.strictEqual(s4.recognizeLedgerMode().mode, 'inline_only');
  const built2 = B.buildCreateAction({ title: '第二条', description: 'd' });
  s4.commitDomain({ command: 'CreateAction', idempotencyKey: 'd3a3-0-second', upsertObjects: [built2.object], appendEvents: [built2.event] });
  s4.flush();
  assert.ok(fs.existsSync(path.join(dir4, 'event-envelopes.json')), '首次落盘生成三层文件');
  assert.strictEqual(s4.recognizeLedgerMode().mode, 'inline_with_validated_shadow', '同实例不重启即识别');
  assert.strictEqual(new B.JsonFileStorage(dir4).recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  ok('P0-2：纯旧库→本会话首次三层落盘→同实例 validated_shadow→重建一致');

  // 5 prepared journal 夹具 → activating/rollbackable，识别零写入
  const dir5 = tmpDir();
  const s5a = new B.JsonFileStorage(dir5);
  s5a.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-prep',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s5a.flush();
  writeJournal(dir5, { phase: 'prepared', activation_id: 'act-1' });
  const s5b = new B.JsonFileStorage(dir5);
  const before5 = snapshotDir(dir5);
  const r5 = s5b.recognizeLedgerMode();
  assert.strictEqual(r5.mode, 'activating');
  assert.strictEqual(r5.journal_phase, 'prepared');
  assert.strictEqual(r5.recovery_hint, 'rollbackable');
  assert.deepStrictEqual(snapshotDir(dir5), before5, 'journal 识别零写入');
  ok('P0-1：真实 prepared activation-journal.json → activating 且识别零写入');

  // 6 完整元组 + 内联迁出 + 无 journal → 真实 triple_authoritative；malformed → recovery
  const dir6 = tmpDir();
  const s6a = new B.JsonFileStorage(dir6);
  s6a.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-triple',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s6a.flush();
  patchMeta(dir6, (d) => Object.assign(d, fullTupleMeta(d)));
  fs.unlinkSync(path.join(dir6, 'event-ledger.json'));
  // 第二轮加固 P0-2：三层权威清单头显式 v2（与 {version,data} 包装同层）
  const ep6 = path.join(dir6, 'event-envelopes.json');
  const ef6 = JSON.parse(fs.readFileSync(ep6, 'utf-8'));
  ef6.ledger_format_version = 2;
  fs.writeFileSync(ep6, JSON.stringify(ef6, null, 2));
  const s6b = new B.JsonFileStorage(dir6);
  assert.strictEqual(s6b.recognizeLedgerMode().mode, 'triple_authoritative');
  assert.strictEqual(new B.JsonFileStorage(dir6).recognizeLedgerMode().mode, 'triple_authoritative');
  // 反例：只有 {version:2} 包装版本、无显式 ledger_format_version → NOT_V2 recovery
  delete ef6.ledger_format_version;
  fs.writeFileSync(ep6, JSON.stringify(ef6, null, 2));
  assert.strictEqual(
    new B.JsonFileStorage(dir6).recognizeLedgerMode().reason_codes[0],
    R.ACTIVATION_CLAIM_BUT_TRIPLE_HEADER_NOT_V2,
  );
  ef6.ledger_format_version = 2;
  fs.writeFileSync(ep6, JSON.stringify(ef6, null, 2));
  writeJournal(dir6, '{ broken json');
  const s6c = new B.JsonFileStorage(dir6);
  assert.strictEqual(s6c.recognizeLedgerMode().reason_codes[0], R.JOURNAL_UNREADABLE);
  fs.unlinkSync(path.join(dir6, 'activation-journal.json'));
  ok('P0-1/P0-3：完整元组+内联迁出+triple_header=2=真实 triple（重建一致）；包装版本不采信；journal 损坏=UNREADABLE');

  // 6b 文件后端 journal 身份矩阵：缺 id / id 不一致，全部经真实文件后端识别
  const dir6b = tmpDir();
  const s6b0 = new B.JsonFileStorage(dir6b);
  s6b0.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-jid',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s6b0.flush();
  writeJournal(dir6b, { phase: 'prepared' }); // 缺 id：严格信封在解析层 malformed
  assert.strictEqual(
    new B.JsonFileStorage(dir6b).recognizeLedgerMode().reason_codes[0],
    R.JOURNAL_UNREADABLE,
  );
  patchMeta(dir6b, (d) => Object.assign(d, fullTupleMeta(d)));
  const ep6b = path.join(dir6b, 'event-envelopes.json');
  const ef6b = JSON.parse(fs.readFileSync(ep6b, 'utf-8'));
  ef6b.ledger_format_version = 2;
  fs.writeFileSync(ep6b, JSON.stringify(ef6b, null, 2));
  fs.unlinkSync(path.join(dir6b, 'event-ledger.json'));
  writeJournal(dir6b, { phase: 'committed', activation_id: 'act-other' }); // id 与 meta 不一致
  assert.strictEqual(
    new B.JsonFileStorage(dir6b).recognizeLedgerMode().reason_codes[0],
    R.META_JOURNAL_CONFLICT,
  );
  writeJournal(dir6b, { phase: 'committed' }); // committed 缺 id：严格信封 malformed
  assert.strictEqual(
    new B.JsonFileStorage(dir6b).recognizeLedgerMode().reason_codes[0],
    R.JOURNAL_UNREADABLE,
  );
  ok('P0-1/final-closeout：真实文件后端 prepared/committed 缺 id=严格信封 UNREADABLE；committed id 不一致=META_JOURNAL_CONFLICT');

  // 6c final-closeout：真实文件后端 journal 严格信封负向矩阵 + 旧时间字段不补齐元组
  const dir6c = tmpDir();
  const s6c0 = new B.JsonFileStorage(dir6c);
  s6c0.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-strict',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s6c0.flush();
  const strictBad = [
    JSON.stringify({ phase: 'prepared', activation_id: 'act-1' }), // 无信封
    JSON.stringify({ version: 2, data: { phase: 'prepared', activation_id: 'act-1' } }), // 版本错
    JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1' }, extra: 1 }), // 外层多余
    JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1', x: 1 } }), // 内层多余
    JSON.stringify({ version: 1, data: { phase: 'prepared' } }), // 缺 id
    JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: '' } }), // 空 id
  ];
  for (const text of strictBad) {
    writeJournalRaw(dir6c, text);
    const rr = new B.JsonFileStorage(dir6c).recognizeLedgerMode();
    assert.strictEqual(rr.reason_codes[0], R.JOURNAL_UNREADABLE, '严格信封负向：' + text);
  }
  writeJournalRaw(dir6c, JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: 'act-1' } }));
  assert.strictEqual(new B.JsonFileStorage(dir6c).recognizeLedgerMode().mode, 'activating', '合法 v1 信封正例');
  fs.unlinkSync(path.join(dir6c, 'activation-journal.json'));
  // P0-2：完整新元组唯独缺 activated_at、仅有旧 dual_body_activated_at → TUPLE_INCOMPLETE
  patchMeta(dir6c, (d) => Object.assign(d, fullTupleMeta(d)));
  patchMeta(dir6c, (d) => { delete d.activated_at; d.dual_body_activated_at = '2026-09-12T00:00:00.000Z'; });
  const legacyR = new B.JsonFileStorage(dir6c).recognizeLedgerMode();
  assert.strictEqual(legacyR.mode, 'recovery_required');
  assert.ok(legacyR.reason_codes.includes(R.ACTIVATION_TUPLE_INCOMPLETE), '旧时间字段不得补齐新元组');
  assert.ok(!legacyR.reason_codes.includes(R.TRIPLE_AUTHORITATIVE_STEADY));
  ok('final-closeout：真实文件端严格信封负向矩阵全 UNREADABLE、合法 v1 正例 activating、旧 dual_body_activated_at 不补齐元组');

  // 7 元组残缺 → TUPLE_INCOMPLETE；完整元组但内联仍在 → INLINE_STILL_ONLINE；meta/header 冲突
  const dir7 = tmpDir();
  const s7a = new B.JsonFileStorage(dir7);
  s7a.commitDomain({
    command: 'CreateAction', idempotencyKey: 'd3a3-0-inc',
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  s7a.flush();
  patchMeta(dir7, (d) => { d.ledger_mode = 'triple_authoritative'; }); // 故意只写 mode
  const r7inc = new B.JsonFileStorage(dir7).recognizeLedgerMode();
  assert.strictEqual(r7inc.mode, 'recovery_required');
  assert.ok(r7inc.reason_codes.includes(R.ACTIVATION_TUPLE_INCOMPLETE));
  patchMeta(dir7, (d) => Object.assign(d, fullTupleMeta(d))); // 补齐元组但内联仍在
  const r7online = new B.JsonFileStorage(dir7).recognizeLedgerMode();
  assert.strictEqual(r7online.reason_codes[0], R.ACTIVATION_CLAIM_BUT_INLINE_STILL_ONLINE);
  assert.strictEqual(r7online.recovery_hint, 'convergeable');
  // meta=2 但在线文件头=1 → MISMATCH
  const ef = JSON.parse(fs.readFileSync(path.join(dir7, 'event-ledger.json'), 'utf-8'));
  ef.ledger_format_version = 1;
  fs.writeFileSync(path.join(dir7, 'event-ledger.json'), JSON.stringify(ef, null, 2));
  assert.strictEqual(new B.JsonFileStorage(dir7).recognizeLedgerMode().reason_codes[0], R.META_HEADER_MISMATCH);
  ok('P0-3/P0-1：元组残缺=TUPLE_INCOMPLETE；完整元组内联仍在=INLINE_STILL_ONLINE；meta/header 冲突=MISMATCH');

  // 8 静态守卫
  const adapterSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'adapter.ts'), 'utf8');
  const jfSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'json-file-storage.ts'), 'utf8');
  const memSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'memory-storage.ts'), 'utf8');
  const bsSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'lib', 'browser-storage.ts'), 'utf8');
  const mpSrc = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'lib', 'mp-storage.ts'), 'utf8');
  const lmSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'ledger-mode.ts'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  assert.ok(adapterSrc.includes('recognizeLedgerMode?()'), '适配器声明可选只读端口');
  for (const [name, src] of [['json-file', jfSrc], ['memory', memSrc], ['browser', bsSrc]]) {
    assert.ok(src.includes('recognizeLedgerMode()'), name + ' 后端实现识别端口');
    assert.ok(src.includes('resolveLedgerMode'), name + ' 后端共用唯一纯解析器');
  }
  // P0-1：文件/Web 后端必须真实采集 journal 与在线内联存在性（memory 豁免）
  assert.ok(jfSrc.includes('activation-journal.json') && jfSrc.includes('readActivationJournalEvidence'),
    '文件端真实只读采集 activation journal');
  assert.ok(bsSrc.includes('gp:activation-journal') && bsSrc.includes('readActivationJournalEvidence'),
    'Web 端真实只读采集 activation journal');
  assert.ok(jfSrc.includes('this.inlineOnline') && bsSrc.includes('this.inlineOnline'),
    '文件/Web 端使用真实在线内联存在性证据');
  // 第二轮加固 P0-2：文件/Web 端必须真实采集 triple_header（三层权威清单头），且 recognize 传入
  assert.ok(jfSrc.includes('readTripleHeaderFormat') && jfSrc.includes('tripleHeaderFormatVersion'),
    '文件端真实只读采集三层权威清单头');
  assert.ok(bsSrc.includes('readTripleHeaderFormat') && bsSrc.includes('tripleHeaderFormatVersion'),
    'Web 端真实只读采集三层权威清单头');
  for (const [name, src] of [['json-file', jfSrc], ['browser', bsSrc]]) {
    const ridx = src.indexOf('private readTripleHeaderFormat') >= 0
      ? src.indexOf('private readTripleHeaderFormat')
      : src.indexOf('readTripleHeaderFormat()');
    const rend = src.indexOf('\n  }', ridx);
    const rbody = src.slice(ridx, rend);
    assert.ok(rbody.includes('ledger_format_version'), name + ' triple header 只认显式 ledger_format_version');
    assert.ok(!/\.version\s*===|DUAL_FILE_VERSION|\bv:\s*2/.test(rbody),
      name + ' triple header 不得把文件包装版本当 ledger 格式版本');
  }
  // recognize 方法体内不得再硬编码 onlinePresent: true / journal: null / header null（memory 豁免）
  for (const [name, src] of [['json-file', jfSrc], ['browser', bsSrc]]) {
    const idx = src.indexOf('recognizeLedgerMode()');
    const end = src.indexOf('\n  }\n', idx);
    const body = src.slice(idx, end);
    assert.ok(!/onlinePresent:\s*true/.test(body), name + ' recognize 不得硬编码 onlinePresent:true');
    assert.ok(!/journal:\s*null/.test(body), name + ' recognize 不得硬编码 journal:null');
    assert.ok(!/ledger_format_version:\s*null\s*[},]/.test(body), name + ' recognize 不得硬编码 header null');
    assert.ok(!/writeFileSync|transactionalWrite|commitBuckets|setItem|localStorage\.set/.test(body),
      name + ' 识别路径不得含任何写入调用');
  }
  assert.ok(!mpSrc.includes('recognizeLedgerMode'), '只读 MainProcess 后端不实现（不持状态）');
  assert.ok(!/recognizeLedgerMode/.test(preloadSrc), 'recognizeLedgerMode 不进 preload 公共通道');
  for (const mode of ['inline_only', 'inline_with_validated_shadow', 'activating', 'triple_authoritative', 'recovery_required']) {
    assert.ok(lmSrc.includes("'" + mode + "'"), '五态词表含 ' + mode);
  }
  // P1：reason_codes 为封闭枚举（z.enum），动态细节字段名为 diagnostics；不再有开放 reasons 字符串数组
  assert.ok(/LedgerModeReasonCodeEnum\s*=\s*z\.enum/.test(lmSrc) &&
    /reason_codes: z\.array\(LedgerModeReasonCodeEnum\)/.test(lmSrc), 'reason_codes 使用封闭枚举');
  assert.ok(lmSrc.includes('diagnostics'), '动态细节字段 diagnostics 存在');
  assert.ok(!/\breasons:\s*z\.array\(z\.string/.test(lmSrc), '不存在开放 reasons:string[]');
  // D3a-3-2 起 buildMeta/metaValue 透传加载期激活字段（普通 flush 不抹激活代）；
  // 存储写入器自身仍不生成 activation_id 字面量（激活只由未来 3-4 协调器写入）。
  // 负向断言只作用于 buildMeta 定义体（forceResetAfterRecovery 的 emptyMeta 刻意把激活字段置 null，
  // 属于恢复重置语义，不在此约束内）。
  const jfBuildMeta = jfSrc.indexOf('private buildMeta(');
  assert.ok(jfBuildMeta >= 0, '定位文件端 buildMeta 定义');
  const jfBuildMetaBlock = jfSrc.slice(jfBuildMeta, jfBuildMeta + 1200);
  assert.ok(!/dual_body_activation_generation:\s*null/.test(jfBuildMetaBlock), '文件端 buildMeta 不再硬编码清空激活代');
  assert.ok(!/dual_body_activation_generation:\s*null/.test(bsSrc), 'Web metaValue 不再硬编码清空激活代');
  assert.ok(!/activation_id\s*=\s*['"]act/.test(jfSrc + bsSrc), '存储写入器不生成 activation_id 字面量');
  // final-closeout P0-1：两后端必须复用共用严格 journal 解析器，禁止手工摘字段/宽松脱信封
  for (const [name, src] of [['json-file', jfSrc], ['browser', bsSrc]]) {
    assert.ok(src.includes('parseActivationJournalEvidence'), name + ' 复用共用严格 journal 解析器');
    const jidx = src.indexOf('readActivationJournalEvidence');
    const jend = src.indexOf('\n  }', jidx);
    const jbody = src.slice(jidx, jend);
    assert.ok(!/\.data\s*\?\?/.test(jbody), name + ' journal 读取不得手工脱信封（parsed.data ??）');
    assert.ok(!/'data' in/.test(jbody), name + ' journal 读取不得手工探测 data 键');
    assert.ok(!/phase !== 'prepared'/.test(jbody), name + ' journal 读取不得手工判 phase');
  }
  assert.ok(lmSrc.includes('ACTIVATION_JOURNAL_ENVELOPE_VERSION = 1'), '固定 journal 信封版本=1');
  assert.ok(/ActivationJournalDataSchema[\s\S]*?\.strict\(\)/.test(lmSrc), 'journal data 内层 .strict()');
  // final-closeout P0-2：activated_at 不得回退旧 dual_body_activated_at（两后端都禁止）
  assert.ok(!/activated_at:\s*meta\?\.activated_at\s*\?\?\s*meta\?\.dual_body_activated_at/.test(jfSrc + bsSrc),
    '新 activated_at 禁止回退旧字段');
  assert.ok(jfSrc.includes('legacy_activated_at') && bsSrc.includes('legacy_activated_at'),
    '两后端分别保存 legacy_activated_at');
  ok('静态守卫：真实证据采集、不硬编码、reason_codes 封闭枚举、mp/preload 无端口、本片不写 mode/id/staging、识别零写入、journal 共用严格解析、旧时间字段不补齐元组');

  console.log('\nD3a-3-0 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
