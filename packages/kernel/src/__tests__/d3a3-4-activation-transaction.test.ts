/**
 * ActivationFileTransaction 契约测试（M3·D3a-3-4-1；设计 v0.2.2 §5）。
 * 探针覆盖：固定白名单/精确 10+1 目标集零写前拒绝、journal 绑定身份与快照摘要、
 * preCommitGuard 真实提交点重核（改源零修改）、committing 崩溃复用 stage 字节、
 * recover 身份交叉核对、坏 journal fail-closed 不删不改、未收敛禁新建、
 * 通用 FileTransaction 白名单零改动回归。
 */
import { describe, it, expect, afterEach } from 'vitest';
import {
  mkdtempSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  readdirSync,
  cpSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { ActivationFileTransaction } from '../storage/activation-transaction';
import { FileTransaction } from '../storage/transaction';
import { isStorageError, StorageError } from '../storage/errors';
import {
  ACTIVATION_WRITE_TARGETS,
  ACTIVATION_DELETE_TARGETS,
  ACTIVATION_TXN_DIR,
  ACTIVATION_JOURNAL_FILE,
  activationTxid,
} from '../schema/activation-commit';

const ACT = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';
const ACT2 = '11111111-2222-4333-8444-555555555555';
const DIGEST = 'sha256:' + 'a'.repeat(64);
const TXID = activationTxid(ACT);

const dirs: string[] = [];
function newDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gp-actxn-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function shaHex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}
function expectCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(isStorageError(e) && e.code === code).toBe(true);
    return;
  }
  throw new Error('expected ' + code);
}

/** 恰好 10 个固定写目标文本 */
function fileTexts(overrides: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of ACTIVATION_WRITE_TARGETS) out[f] = 'final::' + f;
  return { ...out, ...overrides };
}

/** dataDir 下全部文件相对路径 -> sha256 快照（用于零修改证明） */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (p: string, rel: string): void => {
    for (const name of readdirSync(p, { withFileTypes: true })) {
      const abs = join(p, name.name);
      const r = rel ? rel + '/' + name.name : name.name;
      if (name.isDirectory()) walk(abs, r);
      else out[r] = shaHex(readFileSync(abs, 'utf8'));
    }
  };
  if (existsSync(dir)) walk(dir, '');
  return out;
}
function put(dir: string, rel: string, text: string): void {
  const abs = join(dir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, text);
}

describe('ActivationFileTransaction 固定白名单与精确目标集', () => {
  it('happy：10 写全部落盘、event-ledger.json 在提交点删除、txn-activation 清理', () => {
    const dir = newDir();
    put(dir, 'event-ledger.json', '{"version":2,"data":["old"]}');
    new ActivationFileTransaction(dir).run(fileTexts(), ACT, DIGEST);
    for (const f of ACTIVATION_WRITE_TARGETS) {
      expect(readFileSync(join(dir, f), 'utf8')).toBe('final::' + f);
    }
    expect(existsSync(join(dir, ACTIVATION_DELETE_TARGETS[0]))).toBe(false);
    expect(existsSync(join(dir, ACTIVATION_TXN_DIR))).toBe(false);
  });

  it('少一个写目标（9/10）在创建 stage 前零修改拒绝', () => {
    const dir = newDir();
    put(dir, 'event-ledger.json', 'old');
    const before = snapshot(dir);
    const texts = fileTexts();
    delete texts[ACTIVATION_WRITE_TARGETS[3]];
    expectCode(() => new ActivationFileTransaction(dir).run(texts, ACT, DIGEST), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(join(dir, ACTIVATION_TXN_DIR))).toBe(false);
  });

  it('多一个写目标在创建 stage 前零修改拒绝', () => {
    const dir = newDir();
    const before = snapshot(dir);
    expectCode(
      () => new ActivationFileTransaction(dir).run(fileTexts({ 'extra.json': 'x' }), ACT, DIGEST),
      'ERR_STORAGE_CORRUPT',
    );
    expect(snapshot(dir)).toEqual(before);
  });

  it('动态 .enc / 路径穿越 / 子目录 / 非白名单 .json 全部零修改拒绝', () => {
    for (const bad of ['evil.enc', '../x.json', 'sub/x.json', 'raw-materials.json', 'view-cache.json']) {
      const dir = newDir();
      const before = snapshot(dir);
      // 用一个白名单文件替换为坏名字，保持 10 个键数量但集合不等
      const texts = fileTexts();
      delete texts[ACTIVATION_WRITE_TARGETS[9]];
      texts[bad] = 'x';
      expectCode(() => new ActivationFileTransaction(dir).run(texts, ACT, DIGEST), 'ERR_STORAGE_CORRUPT');
      expect(snapshot(dir)).toEqual(before);
    }
  });

  it('event-ledger.json 不能作为写目标', () => {
    const dir = newDir();
    const before = snapshot(dir);
    const texts = fileTexts();
    delete texts[ACTIVATION_WRITE_TARGETS[9]];
    texts['event-ledger.json'] = 'x';
    expectCode(() => new ActivationFileTransaction(dir).run(texts, ACT, DIGEST), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('activation_id / snapshot digest 非法零修改拒绝', () => {
    const dir = newDir();
    const before = snapshot(dir);
    expectCode(() => new ActivationFileTransaction(dir).run(fileTexts(), 'not-uuid', DIGEST), 'ERR_STORAGE_CORRUPT');
    expectCode(() => new ActivationFileTransaction(dir).run(fileTexts(), ACT, 'sha256:zzz'), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });
});

describe('preCommitGuard 真实提交点重核', () => {
  it('guard 在 prepared journal fsync 后收到完整上下文，targets=10 写+1 删，txid 确定', () => {
    const dir = newDir();
    let seen: { txid: string; activationId: string; n: number; hasDelete: boolean } | null = null;
    new ActivationFileTransaction(dir).run(fileTexts(), ACT, DIGEST, {
      preCommitGuard: (ctx) => {
        seen = {
          txid: ctx.txid,
          activationId: ctx.activationId,
          n: ctx.targets.length,
          hasDelete: ctx.targets.some((t) => t.file === ACTIVATION_DELETE_TARGETS[0] && t.sha === null),
        };
      },
    });
    expect(seen).toEqual({ txid: TXID, activationId: ACT, n: 11, hasDelete: true });
  });

  it('guard 抛错：正式目录零修改、stage/事务 journal 已清、persistent prepared journal 保留', () => {
    const dir = newDir();
    put(dir, 'event-ledger.json', 'old-inline');
    put(dir, 'raw-materials.json', 'source-frozen');
    // persistent prepared journal（协调器在冻结前写入），guard 失败不得删它
    put(
      dir,
      ACTIVATION_JOURNAL_FILE,
      JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: ACT } }),
    );
    const before = snapshot(dir);
    let caught: unknown = null;
    try {
      new ActivationFileTransaction(dir).run(fileTexts(), ACT, DIGEST, {
        preCommitGuard: () => {
          throw new Error('SOURCE_MUTATED');
        },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught instanceof Error && (caught as Error).message === 'SOURCE_MUTATED').toBe(true);
    const after = snapshot(dir);
    expect(after['event-ledger.json']).toBe(before['event-ledger.json']);
    expect(after['raw-materials.json']).toBe(before['raw-materials.json']);
    expect(after[ACTIVATION_JOURNAL_FILE]).toBe(before[ACTIVATION_JOURNAL_FILE]);
    expect(after[ACTIVATION_TXN_DIR]).toBeUndefined();
    // 10 个正式目标一个都不得出现（persistent activation-journal.json 是预置保留项，单独断言）
    for (const f of ACTIVATION_WRITE_TARGETS) {
      if (f === ACTIVATION_JOURNAL_FILE) continue;
      expect(after[f]).toBeUndefined();
    }
  });

  it('guard 在 committing 翻转前改六源 → 零修改拒绝（真实提交点证明）', () => {
    const dir = newDir();
    put(dir, 'event-ledger.json', 'old-inline');
    put(dir, 'storage-meta.json', '{"version":2,"data":{"generation":3}}');
    const before = snapshot(dir);
    expectCode(
      () =>
        new ActivationFileTransaction(dir).run(fileTexts(), ACT, DIGEST, {
          preCommitGuard: () => {
            // 模拟源在 stage 后、提交点前被改动
            writeFileSync(join(dir, 'storage-meta.json'), 'MUTATED');
            throw new StorageError('ERR_STORAGE_CORRUPT', 'SOURCE_MUTATED');
          },
        }),
      'ERR_STORAGE_CORRUPT',
    );
    const after = snapshot(dir);
    // guard 自己改了 meta，这是测试内注入；除该注入外正式目标零落地
    expect(after['event-ledger.json']).toBe(before['event-ledger.json']);
    for (const f of ACTIVATION_WRITE_TARGETS) {
      if (f !== 'storage-meta.json') expect(after[f]).toBeUndefined();
    }
    expect(after[ACTIVATION_TXN_DIR]).toBeUndefined();
  });
});

describe('崩溃恢复：committing 复用 stage 字节，绝不重新密封', () => {
  /** 手工构造「committing journal + 完整 stage、正式目录半切换」现场 */
  function buildCrashScene(): { dir: string; stageBytes: Record<string, string> } {
    const dir = newDir();
    const txn = new ActivationFileTransaction(dir);
    const texts = fileTexts();
    const stageBytes: Record<string, string> = {};
    // guard 在 prepared 时把 stage 字节另存，然后以 StorageError 中止（事务 abort 清场）
    expectCode(
      () =>
        txn.run(texts, ACT, DIGEST, {
          preCommitGuard: (ctx) => {
            for (const f of ACTIVATION_WRITE_TARGETS) {
              stageBytes[f] = readFileSync(join(ctx.stageDir, f + '.stage'), 'utf8');
            }
            throw new StorageError('ERR_STORAGE_CORRUPT', 'guard probe abort');
          },
        }),
      'ERR_STORAGE_CORRUPT',
    );
    // 重建崩溃现场：stage + committing journal
    const stageDir = join(dir, ACTIVATION_TXN_DIR, TXID);
    mkdirSync(stageDir, { recursive: true });
    const targets: Array<{ file: string; sha: string | null }> = ACTIVATION_WRITE_TARGETS.map((f) => ({
      file: f,
      sha: 'sha256:' + shaHex(stageBytes[f]),
    }));
    targets.push({ file: ACTIVATION_DELETE_TARGETS[0], sha: null });
    const journal = {
      txid: TXID,
      state: 'committing',
      activation_id: ACT,
      source_snapshot_digest: DIGEST,
      targets,
      created_at: '2026-09-16T00:00:00.000Z',
      updated_at: '2026-09-16T00:00:01.000Z',
    };
    for (const f of ACTIVATION_WRITE_TARGETS) writeFileSync(join(stageDir, f + '.stage'), stageBytes[f]);
    writeFileSync(join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json'), JSON.stringify(journal, null, 2));
    // 半切换：内联还在、部分正式文件不存在
    put(dir, 'event-ledger.json', 'old-inline');
    return { dir, stageBytes };
  }

  it('recover 续成提交：10 目标来自 stage 原字节（密文 DEK/IV 不重算）、内联删除', () => {
    const { dir, stageBytes } = buildCrashScene();
    const r = ActivationFileTransaction.recover(dir);
    expect(r.activationId).toBe(ACT);
    expect(r.committed).toHaveLength(1);
    for (const f of ACTIVATION_WRITE_TARGETS) {
      expect(readFileSync(join(dir, f), 'utf8')).toBe(stageBytes[f]);
    }
    expect(existsSync(join(dir, ACTIVATION_DELETE_TARGETS[0]))).toBe(false);
    expect(existsSync(join(dir, ACTIVATION_TXN_DIR))).toBe(false);
  });

  it('stage 缺失/损坏 → fail-closed，不猜不删', () => {
    const { dir } = buildCrashScene();
    rmSync(join(dir, ACTIVATION_TXN_DIR, TXID, ACTIVATION_WRITE_TARGETS[0] + '.stage'));
    const before = snapshot(dir);
    expectCode(() => ActivationFileTransaction.recover(dir), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('prepared 事务 journal + stage：recover 丢弃，正式目录零修改，persistent journal 不动', () => {
    const { dir } = buildCrashScene();
    // 把 committing 改回 prepared
    const jp = join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json');
    const j = JSON.parse(readFileSync(jp, 'utf8'));
    j.state = 'prepared';
    writeFileSync(jp, JSON.stringify(j, null, 2));
    put(
      dir,
      ACTIVATION_JOURNAL_FILE,
      JSON.stringify({ version: 1, data: { phase: 'prepared', activation_id: ACT } }),
    );
    const before = snapshot(dir);
    const r = ActivationFileTransaction.recover(dir);
    expect(r.discardedPrepared).toHaveLength(1);
    const after = snapshot(dir);
    expect(after['event-ledger.json']).toBe(before['event-ledger.json']);
    expect(after[ACTIVATION_JOURNAL_FILE]).toBe(before[ACTIVATION_JOURNAL_FILE]);
    expect(after[ACTIVATION_TXN_DIR]).toBeUndefined();
  });
});

describe('recover 身份交叉核对与坏 journal fail-closed', () => {
  function crashDirWith(opts: { journalActivationId?: string; journalPatch?: (j: any) => void } = {}): string {
    const { dir } = buildCrashSceneInline();
    const jp = join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json');
    const j = JSON.parse(readFileSync(jp, 'utf8'));
    if (opts.journalActivationId) j.activation_id = opts.journalActivationId;
    if (opts.journalPatch) opts.journalPatch(j);
    writeFileSync(jp, JSON.stringify(j, null, 2));
    return dir;
  }
  /** 与上一组相同的 committing 现场构造（内联 helper 副本，保持用例独立） */
  function buildCrashSceneInline(): { dir: string } {
    const dir = newDir();
    const texts = fileTexts();
    const stageDir = join(dir, ACTIVATION_TXN_DIR, TXID);
    mkdirSync(stageDir, { recursive: true });
    const targets: Array<{ file: string; sha: string | null }> = ACTIVATION_WRITE_TARGETS.map((f) => ({
      file: f,
      sha: 'sha256:' + shaHex(texts[f]),
    }));
    targets.push({ file: ACTIVATION_DELETE_TARGETS[0], sha: null });
    for (const f of ACTIVATION_WRITE_TARGETS) writeFileSync(join(stageDir, f + '.stage'), texts[f]);
    writeFileSync(
      join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json'),
      JSON.stringify(
        {
          txid: TXID,
          state: 'committing',
          activation_id: ACT,
          source_snapshot_digest: DIGEST,
          targets,
          created_at: '2026-09-16T00:00:00.000Z',
          updated_at: '2026-09-16T00:00:01.000Z',
        },
        null,
        2,
      ),
    );
    put(dir, 'event-ledger.json', 'old-inline');
    return { dir };
  }

  it('persistent journal 归属不同 activation → 零修改拒绝', () => {
    const dir = crashDirWith();
    put(
      dir,
      ACTIVATION_JOURNAL_FILE,
      JSON.stringify({ version: 1, data: { phase: 'committed', activation_id: ACT2 } }),
    );
    const before = snapshot(dir);
    expectCode(() => ActivationFileTransaction.recover(dir), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('storage-meta 激活声明归属不同 activation → 零修改拒绝', () => {
    const dir = crashDirWith();
    put(dir, 'storage-meta.json', JSON.stringify({ version: 2, data: { activation_id: ACT2 } }));
    const before = snapshot(dir);
    expectCode(() => ActivationFileTransaction.recover(dir), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('expectedActivationId 不匹配 → 零修改拒绝', () => {
    const dir = crashDirWith();
    const before = snapshot(dir);
    expectCode(() => ActivationFileTransaction.recover(dir, { expectedActivationId: ACT2 }), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('persistent/meta 同身份 → 正常续成', () => {
    const dir = crashDirWith();
    put(
      dir,
      ACTIVATION_JOURNAL_FILE,
      JSON.stringify({ version: 1, data: { phase: 'committed', activation_id: ACT } }),
    );
    put(dir, 'storage-meta.json', JSON.stringify({ version: 2, data: { activation_id: ACT } }));
    const r = ActivationFileTransaction.recover(dir);
    expect(r.committed).toHaveLength(1);
  });

  it('坏 journal（JSON 损坏/未知字段/坏 digest/改名/坏信封）一律 fail-closed 且不删不改', () => {
    const cases: Array<(jp: string) => void> = [
      (jp) => writeFileSync(jp, '{not json'),
      (jp) => {
        const j = JSON.parse(readFileSync(jp, 'utf8'));
        j.unknown = 'x';
        writeFileSync(jp, JSON.stringify(j));
      },
      (jp) => {
        const j = JSON.parse(readFileSync(jp, 'utf8'));
        j.source_snapshot_digest = 'sha256:bad';
        writeFileSync(jp, JSON.stringify(j));
      },
      (jp) => {
        const j = JSON.parse(readFileSync(jp, 'utf8'));
        j.txid = 'activation-' + ACT2;
        writeFileSync(jp, JSON.stringify(j));
      },
    ];
    for (const mutate of cases) {
      const dir = crashDirWith();
      const jp = join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json');
      mutate(jp);
      const before = snapshot(dir);
      expectCode(() => ActivationFileTransaction.recover(dir), 'ERR_STORAGE_CORRUPT');
      expect(snapshot(dir)).toEqual(before);
    }
    // 改名 journal（文件名与 txid 不一致）
    const dir2 = crashDirWith();
    const old = join(dir2, ACTIVATION_TXN_DIR, TXID + '.journal.json');
    cpSync(old, join(dir2, ACTIVATION_TXN_DIR, 'activation-' + ACT2 + '.journal.json'));
    rmSync(old);
    const before2 = snapshot(dir2);
    expectCode(() => ActivationFileTransaction.recover(dir2), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir2)).toEqual(before2);
    // persistent journal 信封损坏
    const dir3 = crashDirWith();
    put(dir3, ACTIVATION_JOURNAL_FILE, '{"version":99,"data":{"phase":"committed","activation_id":"x"}}');
    const before3 = snapshot(dir3);
    expectCode(() => ActivationFileTransaction.recover(dir3), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir3)).toEqual(before3);
  });

  it('两个不同 activation 的 journal 并存 → 零修改拒绝', () => {
    const dir = crashDirWith();
    const j2 = JSON.parse(
      readFileSync(join(dir, ACTIVATION_TXN_DIR, TXID + '.journal.json'), 'utf8'),
    );
    j2.activation_id = ACT2;
    j2.txid = activationTxid(ACT2);
    writeFileSync(join(dir, ACTIVATION_TXN_DIR, activationTxid(ACT2) + '.journal.json'), JSON.stringify(j2));
    const before = snapshot(dir);
    expectCode(() => ActivationFileTransaction.recover(dir), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('未收敛 journal 存在时禁止新建事务', () => {
    const dir = newDir();
    mkdirSync(join(dir, ACTIVATION_TXN_DIR), { recursive: true });
    put(
      dir,
      `${ACTIVATION_TXN_DIR}/${TXID}.journal.json`,
      JSON.stringify({
        txid: TXID,
        state: 'prepared',
        activation_id: ACT,
        source_snapshot_digest: DIGEST,
        targets: [],
        created_at: '2026-09-16T00:00:00.000Z',
        updated_at: '2026-09-16T00:00:00.000Z',
      }),
    );
    const before = snapshot(dir);
    expectCode(() => new ActivationFileTransaction(dir).run(fileTexts(), ACT, DIGEST), 'ERR_STORAGE_CORRUPT');
    expect(snapshot(dir)).toEqual(before);
  });

  it('无 txn-activation 目录时 recover 幂等返回空结果', () => {
    const dir = newDir();
    const r = ActivationFileTransaction.recover(dir);
    expect(r).toEqual({ activationId: null, committed: [], discardedPrepared: [] });
  });
});

describe('通用 FileTransaction 白名单零改动回归', () => {
  it('通用事务写 receipt/.enc/keys、删 event-ledger 仍全部被拒', () => {
    const dir = newDir();
    const before = snapshot(dir);
    // 写激活专属文件
    expectCode(
      () => new FileTransaction(dir).run({ 'gp-activation-receipt.json': 'x' }, 'tx-test-1'),
      'ERR_STORAGE_CORRUPT',
    );
    expectCode(
      () => new FileTransaction(dir).run({ 'legacy-event-archive.enc': 'x' }, 'tx-test-2'),
      'ERR_STORAGE_CORRUPT',
    );
    expectCode(
      () => new FileTransaction(dir).run({ 'archive-keys.json': 'x' }, 'tx-test-3'),
      'ERR_STORAGE_CORRUPT',
    );
    // 删除 event-ledger（通用事务只允许删 activation-journal.json）
    expectCode(
      () => new FileTransaction(dir).run({ 'view-cache.json': 'x' }, 'tx-test-4', ['event-ledger.json']),
      'ERR_STORAGE_CORRUPT',
    );
    expect(snapshot(dir)).toEqual(before);
    // 通用事务目录是 txn/，与 txn-activation/ 互不可见
    expect(existsSync(join(dir, 'txn'))).toBe(false);
  });
});
