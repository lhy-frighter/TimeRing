/**
 * D3a-3-2 hardening-4 P0-A：FileTransaction 封闭校验。
 * - run() 对恶意 txid / 路径穿越 / 绝对路径 / 非白名单 / 重复目标 / 写删交集全部在**首个磁盘写之前**拒绝，
 *   不创建 txn/stage、不碰任何正式文件（零修改）；
 * - recover() 对未知字段、非法 state/SHA、非白名单 sha=null、文件名与 txid 不一致、重复目标
 *   一律 ERR_STORAGE_CORRUPT，且坏 journal 原样保留（绝不删除/改写），正式文件零修改；
 * - 合法写/删仍正常。
 */
import { describe, it, expect, afterEach } from 'vitest';
import { FileTransaction } from '../storage/transaction';
import { isStorageError } from '../storage/errors';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, statSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-txnhard-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function expectCorrupt(fn: () => unknown): void {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e)).toBe(true);
    expect((e as { code: string }).code).toBe('ERR_STORAGE_CORRUPT');
    return;
  }
  throw new Error('应当抛 ERR_STORAGE_CORRUPT');
}

function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dir, rel)).sort()) {
      const r = rel ? join(rel, name) : name;
      const abs = join(dir, r);
      const stat = statSync(abs);
      if (stat.isDirectory()) walk(r);
      else out[r.replace(/\\/g, '/')] = createHash('sha256').update(readFileSync(abs)).digest('hex');
    }
  };
  walk('');
  return out;
}

describe('hardening-4 P0-A FileTransaction.run 恶意输入零修改拒绝', () => {
  const goodText = { 'view-cache.json': JSON.stringify({ version: 2, data: {} }, null, 2) };

  it('恶意 txid：../、绝对路径、分隔符、..、空串全部拒绝且不创建 txn 目录', () => {
    const badTxids = ['../evil', '..', '/etc/x', 'C:/x', 'a/b', 'a\\b', '', 'a'.repeat(65), '.hidden', 'a b'];
    for (const txid of badTxids) {
      const dir = newDir();
      writeFileSync(join(dir, 'view-cache.json'), '{"version":2,"data":{"old":1}}', 'utf-8');
      const before = snapshot(dir);
      expectCorrupt(() => new FileTransaction(dir).run(goodText, txid));
      expect(existsSync(join(dir, 'txn'))).toBe(false); // 连 stage 目录都不应创建
      expect(snapshot(dir)).toEqual(before);
    }
  });

  it('写目标路径穿越/绝对路径/子目录/非白名单/非 json 全部零修改拒绝', () => {
    const badFiles: Array<Record<string, string>> = [
      { '../raw-materials.json': 'x' },
      { '/etc/passwd.json': 'x' },
      { 'sub/view-cache.json': 'x' },
      { 'secrets.json': 'x' }, // 白名单外
      { 'view-cache.txt': 'x' }, // 非 .json
      { '.hidden.json': 'x' }, // 前导点
      { 'event-ledger': 'x' }, // 无扩展名
    ];
    for (const files of badFiles) {
      const dir = newDir();
      writeFileSync(join(dir, 'view-cache.json'), '{"version":2,"data":{"old":1}}', 'utf-8');
      const before = snapshot(dir);
      expectCorrupt(() => new FileTransaction(dir).run(files, 'tx-good'));
      expect(existsSync(join(dir, 'txn'))).toBe(false);
      expect(snapshot(dir)).toEqual(before);
    }
  });

  it('deleteFiles：非白名单 sha=null、重复删除、写删交集全部零修改拒绝', () => {
    // 非白名单删除（只有 activation-journal.json 允许 sha=null）
    let dir = newDir();
    let before = snapshot(dir);
    expectCorrupt(() => new FileTransaction(dir).run({}, 'tx-d1', ['raw-materials.json']));
    expect(existsSync(join(dir, 'txn'))).toBe(false);
    expect(snapshot(dir)).toEqual(before);

    // 白名单外文件名
    dir = newDir();
    before = snapshot(dir);
    expectCorrupt(() => new FileTransaction(dir).run({}, 'tx-d2', ['../activation-journal.json']));
    expect(snapshot(dir)).toEqual(before);

    // 重复删除目标
    dir = newDir();
    before = snapshot(dir);
    expectCorrupt(() => new FileTransaction(dir).run({}, 'tx-d3', ['activation-journal.json', 'activation-journal.json']));
    expect(snapshot(dir)).toEqual(before);

    // 同一文件既写又删
    dir = newDir();
    before = snapshot(dir);
    expectCorrupt(() =>
      new FileTransaction(dir).run({ 'activation-journal.json': '{}' }, 'tx-d4', ['activation-journal.json']),
    );
    expect(snapshot(dir)).toEqual(before);
  });

  it('合法写入与合法删除仍成功', () => {
    const dir = newDir();
    const txn = new FileTransaction(dir);
    txn.run({ 'view-cache.json': goodText['view-cache.json'] }, 'tx-ok');
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).toBe(goodText['view-cache.json']);
    expect(existsSync(join(dir, 'txn'))).toBe(false); // 收尾清理

    writeFileSync(join(dir, 'activation-journal.json'), JSON.stringify({ version: 2, data: {} }), 'utf-8');
    expect(existsSync(join(dir, 'activation-journal.json'))).toBe(true);
    new FileTransaction(dir).run({}, 'tx-del', ['activation-journal.json']);
    expect(existsSync(join(dir, 'activation-journal.json'))).toBe(false);
  });
});

describe('hardening-4 P0-A FileTransaction.recover 坏 journal fail-closed 且原样保留', () => {
  function layJournal(dir: string, txid: string, raw: unknown, name?: string): void {
    const txnDir = join(dir, 'txn');
    mkdirSync(txnDir, { recursive: true });
    writeFileSync(join(txnDir, name ?? txid + '.journal.json'), JSON.stringify(raw), 'utf-8');
  }
  const validTarget = { file: 'view-cache.json', sha: 'sha256:' + 'a'.repeat(64) };

  it('未知外层字段 / 未知 target 字段 / 非法 state / 非法 SHA 全部拒绝并保留 journal', () => {
    const cases: Array<[string, unknown]> = [
      ['unknown outer', { txid: 't1', state: 'prepared', targets: [], created_at: 'x', updated_at: 'x', extra: 1 }],
      ['unknown target', { txid: 't2', state: 'prepared', targets: [{ ...validTarget, evil: 1 }], created_at: 'x', updated_at: 'x' }],
      ['bad state', { txid: 't3', state: 'finished', targets: [], created_at: 'x', updated_at: 'x' }],
      ['bad sha', { txid: 't4', state: 'committing', targets: [{ file: 'view-cache.json', sha: 'deadbeef' }], created_at: 'x', updated_at: 'x' }],
      ['null sha non-whitelist', { txid: 't5', state: 'committing', targets: [{ file: 'view-cache.json', sha: null }], created_at: 'x', updated_at: 'x' }],
      ['dup targets', { txid: 't6', state: 'committed', targets: [validTarget, { ...validTarget }], created_at: 'x', updated_at: 'x' }],
      ['missing key', { txid: 't7', state: 'prepared', targets: [] }],
    ];
    for (const [label, raw] of cases) {
      const dir = newDir();
      writeFileSync(join(dir, 'view-cache.json'), '{"version":2,"data":{"keep":1}}', 'utf-8');
      layJournal(dir, (raw as { txid: string }).txid, raw);
      const before = snapshot(dir);
      expectCorrupt(() => FileTransaction.recover(dir));
      // journal 仍在、正式文件零修改
      expect(snapshot(dir), label).toEqual(before);
    }
  });

  it('journal 文件名与 txid 不一致（改名/伪造）拒绝并保留', () => {
    const dir = newDir();
    writeFileSync(join(dir, 'view-cache.json'), '{"version":2,"data":{"keep":1}}', 'utf-8');
    layJournal(
      dir,
      'real-tx',
      { txid: 'real-tx', state: 'prepared', targets: [], created_at: 'x', updated_at: 'x' },
      'renamed.journal.json',
    );
    const before = snapshot(dir);
    expectCorrupt(() => FileTransaction.recover(dir));
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(join(dir, 'txn', 'renamed.journal.json'))).toBe(true);
  });

  it('合法 prepared journal 仍被正常回滚清理（不误伤）', () => {
    const dir = newDir();
    layJournal(dir, 'ok-tx', { txid: 'ok-tx', state: 'prepared', targets: [], created_at: 'x', updated_at: 'x' });
    FileTransaction.recover(dir);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });
});

describe('hardening-5 P0-1 recover 混合 journal 枚举顺序无关、零修改', () => {
  const sha256 = (text: string): string => 'sha256:' + createHash('sha256').update(text, 'utf-8').digest('hex');

  /**
   * 同一 txn/ 同时放一个合法 committing journal（带 stage + 旧正式文件）和一个非法 journal。
   * 无论 readdir 枚举顺序如何，recover 必须在任何 FS 变更前抛 ERR_STORAGE_CORRUPT，
   * 正式文件、stage、两个 journal 全部逐字节不变（合法 committing 不得先被收敛）。
   */
  function buildMixed(legalName: string, illegalName: string): string {
    const dir = newDir();
    const txnDir = join(dir, 'txn');
    mkdirSync(txnDir, { recursive: true });

    // 旧正式文件（committing 若被错误收敛，会被 stage 覆盖成 newContent）
    writeFileSync(join(dir, 'raw-materials.json'), JSON.stringify({ version: 2, data: { old: true } }), 'utf-8');

    // 合法 committing journal + stage
    const legalTxid = legalName.replace('.journal.json', '');
    const newContent = JSON.stringify({ version: 2, data: { new: true } });
    mkdirSync(join(txnDir, legalTxid), { recursive: true });
    writeFileSync(join(txnDir, legalTxid, 'raw-materials.json.stage'), newContent, 'utf-8');
    const legal = {
      txid: legalTxid,
      state: 'committing',
      targets: [{ file: 'raw-materials.json', sha: sha256(newContent) }],
      created_at: 'x',
      updated_at: 'x',
    };
    writeFileSync(join(txnDir, legalName), JSON.stringify(legal), 'utf-8');

    // 非法 journal（未知外层字段），文件名与 txid 一致
    const illegalTxid = illegalName.replace('.journal.json', '');
    const illegal = {
      txid: illegalTxid,
      state: 'prepared',
      targets: [],
      created_at: 'x',
      updated_at: 'x',
      evil: 1,
    };
    writeFileSync(join(txnDir, illegalName), JSON.stringify(illegal), 'utf-8');
    return dir;
  }

  for (const [label, legalName, illegalName] of [
    ['合法在前(aaa) 非法在后(zzz)', 'aaa.journal.json', 'zzz.journal.json'],
    ['非法在前(aaa) 合法在后(zzz)', 'zzz.journal.json', 'aaa.journal.json'],
  ] as const) {
    it(label + '：recover 抛错且正式文件/stage/双 journal 逐字节不变', () => {
      const dir = buildMixed(legalName, illegalName);
      const before = snapshot(dir);
      expectCorrupt(() => FileTransaction.recover(dir));
      // 正式文件仍是旧内容（未被合法 committing 收敛）
      expect(readFileSync(join(dir, 'raw-materials.json'), 'utf-8')).toContain('"old":true');
      // 正式文件、stage、两个 journal 全部逐字节不变
      expect(snapshot(dir)).toEqual(before);
      // 两个 journal 都仍在
      expect(existsSync(join(dir, 'txn', legalName))).toBe(true);
      expect(existsSync(join(dir, 'txn', illegalName))).toBe(true);
    });
  }

  it('全部合法时（committing + prepared 混合）仍正常收敛/清理，不误伤', () => {
    const dir = newDir();
    const txnDir = join(dir, 'txn');
    mkdirSync(txnDir, { recursive: true });
    const oldContent = JSON.stringify({ version: 2, data: { old: true } });
    const newContent = JSON.stringify({ version: 2, data: { new: true } });
    writeFileSync(join(dir, 'raw-materials.json'), oldContent, 'utf-8');
    mkdirSync(join(txnDir, 'c-tx'), { recursive: true });
    writeFileSync(join(txnDir, 'c-tx', 'raw-materials.json.stage'), newContent, 'utf-8');
    writeFileSync(
      join(txnDir, 'c-tx.journal.json'),
      JSON.stringify({
        txid: 'c-tx',
        state: 'committing',
        targets: [{ file: 'raw-materials.json', sha: sha256(newContent) }],
        created_at: 'x',
        updated_at: 'x',
      }),
      'utf-8',
    );
    writeFileSync(
      join(txnDir, 'p-tx.journal.json'),
      JSON.stringify({ txid: 'p-tx', state: 'prepared', targets: [], created_at: 'x', updated_at: 'x' }),
      'utf-8',
    );
    FileTransaction.recover(dir);
    expect(readFileSync(join(dir, 'raw-materials.json'), 'utf-8')).toBe(newContent);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });
});

describe('hardening-5.1 recover 跨 journal 冲突 / committed live 校验 / run 禁并行新建', () => {
  const sha256 = (text: string): string => 'sha256:' + createHash('sha256').update(text, 'utf-8').digest('hex');
  function layJournal(
    dir: string,
    txid: string,
    state: 'prepared' | 'committing' | 'committed',
    targets: Array<{ file: string; sha: string | null }>,
  ): void {
    const txnDir = join(dir, 'txn');
    mkdirSync(txnDir, { recursive: true });
    writeFileSync(
      join(txnDir, txid + '.journal.json'),
      JSON.stringify({ txid, state, targets, created_at: 'x', updated_at: 'x' }),
      'utf-8',
    );
  }
  function layStage(dir: string, txid: string, file: string, content: string): void {
    const sd = join(dir, 'txn', txid);
    mkdirSync(sd, { recursive: true });
    writeFileSync(join(sd, file + '.stage'), content, 'utf-8');
  }

  it('两个合法 committing 写同一目标但 SHA 不同：两种枚举顺序都零修改拒绝', () => {
    for (const order of ['a-first', 'b-first'] as const) {
      const dir = newDir();
      const oldContent = JSON.stringify({ version: 2, data: { old: true } });
      const contentA = JSON.stringify({ version: 2, data: { a: 1 } });
      const contentB = JSON.stringify({ version: 2, data: { b: 2 } });
      writeFileSync(join(dir, 'raw-materials.json'), oldContent, 'utf-8');
      layStage(dir, 'tx-a', 'raw-materials.json', contentA);
      layStage(dir, 'tx-b', 'raw-materials.json', contentB);
      const ja = { txid: 'tx-a', state: 'committing', targets: [{ file: 'raw-materials.json', sha: sha256(contentA) }], created_at: 'x', updated_at: 'x' };
      const jb = { txid: 'tx-b', state: 'committing', targets: [{ file: 'raw-materials.json', sha: sha256(contentB) }], created_at: 'x', updated_at: 'x' };
      const txnDir = join(dir, 'txn');
      const names = order === 'a-first' ? [['tx-a', ja], ['tx-b', jb]] : [['tx-b', jb], ['tx-a', ja]];
      for (const [txid, j] of names) writeFileSync(join(txnDir, txid + '.journal.json'), JSON.stringify(j), 'utf-8');

      const before = snapshot(dir);
      expectCorrupt(() => FileTransaction.recover(dir));
      // 正式文件未被任一事务收敛，两个 journal/stage 逐字节保留
      expect(readFileSync(join(dir, 'raw-materials.json'), 'utf-8')).toBe(oldContent);
      expect(snapshot(dir), order).toEqual(before);
      expect(existsSync(join(txnDir, 'tx-a.journal.json'))).toBe(true);
      expect(existsSync(join(txnDir, 'tx-b.journal.json'))).toBe(true);
    }
  });

  it('两个 committing 同目标同 SHA 视为幂等重复，正常收敛清理（不误伤）', () => {
    const dir = newDir();
    const oldContent = JSON.stringify({ version: 2, data: { old: true } });
    const content = JSON.stringify({ version: 2, data: { new: 1 } });
    writeFileSync(join(dir, 'raw-materials.json'), oldContent, 'utf-8');
    layStage(dir, 'tx-a', 'raw-materials.json', content);
    layStage(dir, 'tx-b', 'raw-materials.json', content);
    layJournal(dir, 'tx-a', 'committing', [{ file: 'raw-materials.json', sha: sha256(content) }]);
    layJournal(dir, 'tx-b', 'committing', [{ file: 'raw-materials.json', sha: sha256(content) }]);
    FileTransaction.recover(dir);
    expect(readFileSync(join(dir, 'raw-materials.json'), 'utf-8')).toBe(content);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });

  it('committed journal live SHA 不匹配且无 stage：抛错且不清理 journal/不动 live', () => {
    const dir = newDir();
    const live = JSON.stringify({ version: 2, data: { live: 1 } });
    const target = JSON.stringify({ version: 2, data: { target: 2 } });
    writeFileSync(join(dir, 'view-cache.json'), live, 'utf-8');
    layJournal(dir, 'tx-c', 'committed', [{ file: 'view-cache.json', sha: sha256(target) }]); // 无 stage 目录
    const before = snapshot(dir);
    expectCorrupt(() => FileTransaction.recover(dir));
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).toBe(live);
    expect(existsSync(join(dir, 'txn', 'tx-c.journal.json'))).toBe(true); // 不直接清理
    expect(snapshot(dir)).toEqual(before);
  });

  it('committed journal live SHA 不匹配但 stage 损坏（sha 不符）：同样抛错、不清理', () => {
    const dir = newDir();
    const live = JSON.stringify({ version: 2, data: { live: 1 } });
    const target = JSON.stringify({ version: 2, data: { target: 2 } });
    const garbage = JSON.stringify({ version: 2, data: { garbage: 9 } });
    writeFileSync(join(dir, 'view-cache.json'), live, 'utf-8');
    layStage(dir, 'tx-c', 'view-cache.json', garbage); // stage 内容与目标 sha 不符
    layJournal(dir, 'tx-c', 'committed', [{ file: 'view-cache.json', sha: sha256(target) }]);
    const before = snapshot(dir);
    expectCorrupt(() => FileTransaction.recover(dir));
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).toBe(live);
    expect(existsSync(join(dir, 'txn', 'tx-c.journal.json'))).toBe(true);
    expect(existsSync(join(dir, 'txn', 'tx-c', 'view-cache.json.stage'))).toBe(true);
    expect(snapshot(dir)).toEqual(before);
  });

  it('committed journal live SHA 不匹配但有可用 stage：续收敛后再清理（恢复而非直接清）', () => {
    const dir = newDir();
    const live = JSON.stringify({ version: 2, data: { live: 1 } });
    const target = JSON.stringify({ version: 2, data: { target: 2 } });
    writeFileSync(join(dir, 'view-cache.json'), live, 'utf-8');
    layStage(dir, 'tx-c', 'view-cache.json', target); // 与目标 sha 一致的可用 stage
    layJournal(dir, 'tx-c', 'committed', [{ file: 'view-cache.json', sha: sha256(target) }]);
    FileTransaction.recover(dir);
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).toBe(target);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });

  it('txn 目录已有未收敛 journal 时 run() 拒绝新建事务（零新增），recover 清场后才可新建', () => {
    const dir = newDir();
    layJournal(dir, 'stale', 'prepared', []);
    const text = JSON.stringify({ version: 2, data: { x: 1 } });
    const before = snapshot(dir);
    expectCorrupt(() => new FileTransaction(dir).run({ 'view-cache.json': text }, 'new-tx'));
    // 未创建新事务 stage，旧 journal 保留，正式文件未出现
    expect(existsSync(join(dir, 'txn', 'new-tx'))).toBe(false);
    expect(existsSync(join(dir, 'txn', 'stale.journal.json'))).toBe(true);
    expect(existsSync(join(dir, 'view-cache.json'))).toBe(false);
    expect(snapshot(dir)).toEqual(before);

    // recover 清掉残留 prepared 后，run 正常
    FileTransaction.recover(dir);
    new FileTransaction(dir).run({ 'view-cache.json': text }, 'new-tx');
    expect(readFileSync(join(dir, 'view-cache.json'), 'utf-8')).toBe(text);
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });
});
