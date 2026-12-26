/**
 * 激活专用多文件事务（M3·D3a-3-4；设计 docs/M3-D3A-3-4-ACTIVATION-COMMIT-DESIGN.md v0.2.2 §5）。
 *
 * 与通用 FileTransaction 同构（stage→prepared→[preCommitGuard]→committing→committed→recover），
 * 但严格独立，通用 FileTransaction 一行不放宽：
 *  - 独立目录 `txn-activation/`（通用 recover 只扫 `txn/`，天然互不可见）；
 *  - 固定字面量白名单：恰好 10 个写目标（含两份 .enc、receipt、keys）+ event-ledger.json 唯一删除目标；
 *    少写/多写任一目标在创建 stage 目录之前零修改拒绝；
 *  - 事务 journal 强制绑定 activation_id、确定性 txid（activation-<id>）、source_snapshot_digest；
 *  - prepared journal 落盘后、committing 翻转前调用 preCommitGuard（提交点重核当前六源与新产物归属）；
 *  - recover 做身份交叉核对：事务 journal.activation_id 必须与 persistent activation-journal.json、
 *    storage-meta 激活声明（任一存在时）严格一致，否则零修改 fail-closed。
 *
 * 本模块只做文件级事务，不含业务语义；不读取/改写 persistent activation-journal.json 的状态，
 * 也不感知密文内容（密封由 electron/lib/migration/legacy-event-archive.cjs 在 stage 前完成）。
 */
import {
  readFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  unlinkSync,
  readdirSync,
  rmSync,
  openSync,
  writeSync,
  fsyncSync,
  closeSync,
} from 'fs';
import { join } from 'path';
import { sha256Text } from './receipt';
import { StorageError } from './errors';
import { parseActivationJournalEvidence } from '../schema/ledger-mode';
import {
  ACTIVATION_TXN_DIR,
  ACTIVATION_WRITE_TARGETS,
  ACTIVATION_DELETE_TARGETS,
  ACTIVATION_JOURNAL_FILE,
  META_FILE,
  INLINE_LEDGER_FILE,
  activationTxid,
} from '../schema/activation-commit';

type ActivationTxnState = 'prepared' | 'committing' | 'committed';
interface ActivationTxnTarget {
  file: string;
  /** 目标内容 SHA-256（sha256:<64hex>）；null 表示提交点删除（仅 event-ledger.json） */
  sha: string | null;
}
interface ActivationTxnJournal {
  txid: string;
  state: ActivationTxnState;
  activation_id: string;
  source_snapshot_digest: string;
  targets: ActivationTxnTarget[];
  created_at: string;
  updated_at: string;
}

export interface PreCommitGuardContext {
  dataDir: string;
  txnDir: string;
  stageDir: string;
  activationId: string;
  txid: string;
  sourceSnapshotDigest: string;
  targets: ReadonlyArray<ActivationTxnTarget>;
}

export interface ActivationCommitOptions {
  /** prepared journal fsync 之后、committing 翻转之前的提交点重核；抛错=零修改终止 */
  preCommitGuard?: (ctx: PreCommitGuardContext) => void;
  now?: () => string;
}

export interface ActivationRecoverOptions {
  /** 调用方（激活协调器/bootstrap）已知的 activation_id，给出时必须与事务 journal 一致 */
  expectedActivationId?: string;
}

export interface ActivationRecoverResult {
  /** 收敛/丢弃所涉及的 activation_id（无事务时为 null） */
  activationId: string | null;
  /** 被续成提交的事务（committing/committed 已收敛）；prepared 被丢弃不计入 */
  committed: Array<{ txid: string; activationId: string }>;
  /** 被丢弃的未到提交点事务（stage/事务 journal 已清，persistent journal 不在本模块职责内） */
  discardedPrepared: Array<{ txid: string; activationId: string }>;
}

const WRITABLE: ReadonlySet<string> = new Set(ACTIVATION_WRITE_TARGETS);
const DELETABLE: ReadonlySet<string> = new Set(ACTIVATION_DELETE_TARGETS);
const SHA_RE = /^sha256:[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const STATES: ReadonlySet<string> = new Set(['prepared', 'committing', 'committed']);
const JOURNAL_KEYS = [
  'activation_id',
  'created_at',
  'source_snapshot_digest',
  'state',
  'targets',
  'txid',
  'updated_at',
]; // 排序后精确键集合
const TARGET_KEYS = ['file', 'sha'];

function corrupt(detail: string): StorageError {
  return new StorageError('ERR_STORAGE_CORRUPT', '激活事务 journal/目标非法，fail-closed 零修改：' + detail);
}

function describeBad(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 48 ? v.slice(0, 48) + '…' : v);
  return Array.isArray(v) ? '[array]' : typeof v;
}

/** 固定根文件名：必须是白名单精确字面量，禁任何分隔符/穿越/动态路径 */
function assertTargetLiteral(file: unknown, allow: ReadonlySet<string>, kind: string): asserts file is string {
  if (
    typeof file !== 'string' ||
    file.includes('/') ||
    file.includes('\\') ||
    file.includes('..') ||
    !allow.has(file)
  ) {
    throw corrupt('非法' + kind + '目标（非固定白名单或路径穿越）' + describeBad(file));
  }
}

/**
 * 严格解析激活事务 journal（run 自写与 recover 读盘共用同一校验）。
 * 损坏/被篡改/改名/含未知字段直接抛错，调用方不得删除或改写坏 journal。
 */
function parseJournalStrict(raw: unknown, fileName?: string): ActivationTxnJournal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw corrupt('journal 不是对象');
  const j = raw as Record<string, unknown>;
  const keys = Object.keys(j).sort();
  if (keys.length !== JOURNAL_KEYS.length || keys.some((k, i) => k !== JOURNAL_KEYS[i])) {
    throw corrupt('journal 存在未知/缺失字段 ' + describeBad(keys));
  }
  const activationId = j.activation_id;
  if (typeof activationId !== 'string' || !UUID_RE.test(activationId)) {
    throw corrupt('journal activation_id 非法 ' + describeBad(activationId));
  }
  const txid = j.txid;
  if (typeof txid !== 'string' || txid !== activationTxid(activationId) || txid.includes('..')) {
    throw corrupt('journal txid 非法或与 activation_id 不匹配 ' + describeBad(txid));
  }
  if (typeof j.source_snapshot_digest !== 'string' || !DIGEST_RE.test(j.source_snapshot_digest)) {
    throw corrupt('journal source_snapshot_digest 非法 ' + describeBad(j.source_snapshot_digest));
  }
  if (typeof j.state !== 'string' || !STATES.has(j.state)) throw corrupt('非法 state ' + describeBad(j.state));
  if (typeof j.created_at !== 'string' || typeof j.updated_at !== 'string') {
    throw corrupt('created_at/updated_at 必须是字符串');
  }
  if (!Array.isArray(j.targets)) throw corrupt('targets 不是数组');
  const seen = new Set<string>();
  const targets: ActivationTxnTarget[] = [];
  for (const t of j.targets) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) throw corrupt('target 不是对象');
    const tk = Object.keys(t as Record<string, unknown>).sort();
    if (tk.length !== TARGET_KEYS.length || tk.some((k, i) => k !== TARGET_KEYS[i])) {
      throw corrupt('target 存在未知/缺失字段 ' + describeBad(tk));
    }
    const rec = t as { file: unknown; sha: unknown };
    if (rec.sha === null) {
      assertTargetLiteral(rec.file, DELETABLE, '删除');
    } else {
      if (typeof rec.sha !== 'string' || !SHA_RE.test(rec.sha)) throw corrupt('非法 SHA ' + describeBad(rec.sha));
      assertTargetLiteral(rec.file, WRITABLE, '写入');
    }
    const file = rec.file as string;
    if (seen.has(file)) throw corrupt('重复目标 ' + file);
    seen.add(file);
    targets.push({ file, sha: rec.sha as string | null });
  }
  if (fileName !== undefined && fileName !== txid + '.journal.json') {
    throw corrupt('journal 文件名与 txid 不一致（疑似改名/伪造） ' + describeBad(fileName));
  }
  return {
    txid,
    state: j.state as ActivationTxnState,
    activation_id: activationId,
    source_snapshot_digest: j.source_snapshot_digest,
    targets,
    created_at: j.created_at,
    updated_at: j.updated_at,
  };
}

function durableWriteText(filepath: string, text: string): void {
  const fd = openSync(filepath, 'w');
  try {
    writeSync(fd, text, null, 'utf-8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function atomicWriteText(filepath: string, text: string): void {
  const tmp = filepath + '.tmp';
  durableWriteText(tmp, text);
  const back = readFileSync(tmp, 'utf-8');
  if (back !== text) throw new StorageError('ERR_WRITE_FAILED', '激活事务 journal 回读不一致: ' + filepath);
  renameWithRetry(tmp, filepath);
}

function renameWithRetry(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/EPERM|EBUSY|EACCES/.test(msg)) {
      for (let i = 0; i < 3; i++) {
        try {
          renameSync(from, to);
          return;
        } catch {
          /* retry */
        }
      }
    }
    throw e;
  }
}

function sameSet(actual: string[], expected: readonly string[]): boolean {
  if (actual.length !== expected.length) return false;
  const a = [...actual].sort();
  const e = [...expected].sort();
  return a.every((v, i) => v === e[i]);
}

export class ActivationFileTransaction {
  private readonly txnDir: string;
  constructor(private dataDir: string) {
    this.txnDir = join(dataDir, ACTIVATION_TXN_DIR);
  }

  private journalPath(txid: string): string {
    return join(this.txnDir, txid + '.journal.json');
  }
  private stageDir(txid: string): string {
    return join(this.txnDir, txid);
  }
  private writeJournal(j: ActivationTxnJournal): void {
    parseJournalStrict(j, j.txid + '.journal.json');
    mkdirSync(this.txnDir, { recursive: true });
    atomicWriteText(this.journalPath(j.txid), JSON.stringify(j, null, 2));
  }

  /**
   * 一次激活提交：fileTexts 必须恰好覆盖 10 个固定写目标，提交点固定删除 event-ledger.json。
   * 所有封闭校验（身份、摘要、精确目标集）在任何 FS 写之前完成——非法输入零磁盘修改。
   */
  run(
    fileTexts: Record<string, string>,
    activationId: string,
    sourceSnapshotDigest: string,
    opts: ActivationCommitOptions = {},
  ): void {
    const now = opts.now ?? (() => new Date().toISOString());
    // ① 零写前封闭校验
    if (typeof activationId !== 'string' || !UUID_RE.test(activationId)) {
      throw corrupt('activation_id 非法 ' + describeBad(activationId));
    }
    if (typeof sourceSnapshotDigest !== 'string' || !DIGEST_RE.test(sourceSnapshotDigest)) {
      throw corrupt('source_snapshot_digest 非法 ' + describeBad(sourceSnapshotDigest));
    }
    const txid = activationTxid(activationId);
    if (!fileTexts || typeof fileTexts !== 'object' || Array.isArray(fileTexts)) {
      throw corrupt('fileTexts 不是对象');
    }
    const writeNames = Object.keys(fileTexts);
    for (const file of writeNames) {
      assertTargetLiteral(file, WRITABLE, '写入');
      if (typeof fileTexts[file] !== 'string') throw corrupt('写入内容不是字符串: ' + file);
    }
    // 精确目标集：恰好 10 写（少一/多一均拒绝），删除集固定为 event-ledger.json
    if (!sameSet(writeNames, ACTIVATION_WRITE_TARGETS)) {
      throw corrupt(
        '激活提交目标集必须恰好等于 ' +
          ACTIVATION_WRITE_TARGETS.length +
          ' 个固定写目标，实际 ' +
          writeNames.length +
          ' 个：' +
          writeNames.sort().join(','),
      );
    }
    if (writeNames.includes(INLINE_LEDGER_FILE)) {
      throw corrupt('event-ledger.json 只能作为删除目标，不能写入');
    }

    // 未收敛激活事务存在时禁止新建（须先 ActivationFileTransaction.recover）
    if (existsSync(this.txnDir)) {
      const stale = readdirSync(this.txnDir).filter((n) => n.endsWith('.journal.json'));
      if (stale.length > 0) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'txn-activation 目录存在未收敛 journal，禁止新建激活事务（须先 recover）: ' + stale.join(','),
        );
      }
    }

    mkdirSync(this.stageDir(txid), { recursive: true });
    const journal: ActivationTxnJournal = {
      txid,
      state: 'prepared',
      activation_id: activationId,
      source_snapshot_digest: sourceSnapshotDigest,
      targets: [],
      created_at: now(),
      updated_at: now(),
    };

    // ② prepared：写全部 stage（fsync）并回读校验 SHA（不动正式文件）
    for (const file of ACTIVATION_WRITE_TARGETS) {
      const text = fileTexts[file];
      const stagePath = join(this.stageDir(txid), file + '.stage');
      durableWriteText(stagePath, text);
      const reread = readFileSync(stagePath, 'utf-8');
      const sha = sha256Text(text);
      if (sha256Text(reread) !== sha) {
        this.abort(txid);
        throw new StorageError('ERR_WRITE_FAILED', '激活 stage 回读校验失败: ' + file);
      }
      journal.targets.push({ file, sha });
    }
    // 唯一删除目标
    journal.targets.push({ file: ACTIVATION_DELETE_TARGETS[0], sha: null });
    this.writeJournal(journal);

    // ③ preCommitGuard：真正提交点之前重核当前源与新产物归属；失败=零修改终止
    if (typeof opts.preCommitGuard === 'function') {
      try {
        opts.preCommitGuard({
          dataDir: this.dataDir,
          txnDir: this.txnDir,
          stageDir: this.stageDir(txid),
          activationId,
          txid,
          sourceSnapshotDigest,
          targets: journal.targets,
        });
      } catch (e) {
        // 未到提交点：丢弃 stage 与事务 journal；persistent prepared journal 由协调器保留/abort
        this.abort(txid);
        throw e;
      }
    }

    // ④ committing：唯一提交点翻转
    journal.state = 'committing';
    journal.updated_at = now();
    this.writeJournal(journal);

    // ⑤ 逐目标收敛（sha=null 删内联）；复用 stage 字节，绝不重新密封/重算
    for (const t of journal.targets) {
      const live = join(this.dataDir, t.file);
      if (t.sha === null) {
        if (existsSync(live)) unlinkSync(live);
        continue;
      }
      if (existsSync(live) && sha256Text(readFileSync(live, 'utf-8')) === t.sha) continue;
      const stagePath = join(this.stageDir(txid), t.file + '.stage');
      if (!existsSync(stagePath) || sha256Text(readFileSync(stagePath, 'utf-8')) !== t.sha) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '激活事务 stage 缺失或损坏，无法收敛: ' + t.file);
      }
      renameWithRetry(stagePath, live);
      if (sha256Text(readFileSync(live, 'utf-8')) !== t.sha) {
        throw new StorageError('ERR_WRITE_FAILED', '激活正式文件收敛后校验不一致: ' + t.file);
      }
    }

    // ⑥ committed + 清理
    journal.state = 'committed';
    journal.updated_at = now();
    this.writeJournal(journal);
    this.cleanup(txid);
  }

  private abort(txid: string): void {
    try {
      rmSync(this.stageDir(txid), { recursive: true, force: true });
      if (existsSync(this.journalPath(txid))) unlinkSync(this.journalPath(txid));
    } catch {
      /* best effort */
    }
  }
  private cleanup(txid: string): void {
    try {
      rmSync(this.stageDir(txid), { recursive: true, force: true });
      if (existsSync(this.journalPath(txid))) unlinkSync(this.journalPath(txid));
      if (existsSync(this.txnDir) && readdirSync(this.txnDir).length === 0) {
        rmSync(this.txnDir, { recursive: true, force: true });
      }
    } catch {
      /* best effort */
    }
  }

  /**
   * 启动恢复（业务存储构造之前由激活协调器/bootstrap 调用；正常业务启动不扫 txn-activation/）。
   * 第一阶段全部只读解析 + 身份交叉核对（零磁盘变更），任一 journal 损坏/身份冲突/跨 journal
   * 目标冲突即 fail-closed；prepared 丢弃 stage（可重新密封重跑），committing/committed 复用
   * stage（含同一 DEK/IV 密文）续成。本方法绝不删除/改写 persistent activation-journal.json。
   */
  static recover(dataDir: string, opts: ActivationRecoverOptions = {}): ActivationRecoverResult {
    const txnDir = join(dataDir, ACTIVATION_TXN_DIR);
    const result: ActivationRecoverResult = { activationId: null, committed: [], discardedPrepared: [] };
    if (!existsSync(txnDir)) return result;
    const entries = readdirSync(txnDir).filter((n) => n.endsWith('.journal.json'));
    if (entries.length === 0) {
      // 无 journal 的孤儿 stage 目录可安全清理
      for (const n of readdirSync(txnDir)) rmSync(join(txnDir, n), { recursive: true, force: true });
      try {
        if (readdirSync(txnDir).length === 0) rmSync(txnDir, { recursive: true, force: true });
      } catch { /* ignore */ }
      return result;
    }

    // 持久身份证据（存在才核对，缺失不臆造）
    const persistentId = readPersistentActivationId(dataDir);
    const metaId = readMetaActivationId(dataDir);

    // ① 只读解析全部 journal（零变更）
    const pending: Array<{ jpath: string; j: ActivationTxnJournal }> = [];
    const activationIds = new Set<string>();
    for (const name of entries) {
      const jpath = join(txnDir, name);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(jpath, 'utf-8'));
      } catch {
        throw new StorageError('ERR_STORAGE_CORRUPT', '激活事务 journal 损坏，无法判定提交状态: ' + name);
      }
      const j = parseJournalStrict(raw, name);
      if (opts.expectedActivationId && j.activation_id !== opts.expectedActivationId) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '激活事务 journal.activation_id 与调用方期望不一致，零修改拒绝: ' + name,
        );
      }
      if (persistentId && persistentId !== j.activation_id) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '激活事务 journal.activation_id 与 persistent activation-journal 不一致，零修改拒绝: ' + name,
        );
      }
      if (metaId && metaId !== j.activation_id) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          '激活事务 journal.activation_id 与 storage-meta 激活声明不一致，零修改拒绝: ' + name,
        );
      }
      activationIds.add(j.activation_id);
      pending.push({ jpath, j });
    }
    if (activationIds.size > 1) {
      throw new StorageError(
        'ERR_STORAGE_CORRUPT',
        'txn-activation 存在多个不同 activation_id 的事务 journal，无法判定归属，零修改拒绝',
      );
    }
    result.activationId = [...activationIds][0] ?? null;

    // ② 跨 journal 目标冲突（枚举顺序无关）：同目标异期望（含一写一删）零修改拒绝
    const intended = new Map<string, { sha: string | null; txid: string }>();
    for (const { j } of pending) {
      if (j.state === 'prepared') continue;
      for (const t of j.targets) {
        const prev = intended.get(t.file);
        if (prev && prev.sha !== t.sha) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            '跨激活 journal 对同一目标的期望校验和冲突，零修改拒绝: ' +
              t.file +
              ' <- ' +
              prev.txid +
              ' vs ' +
              j.txid,
          );
        }
        if (!prev) intended.set(t.file, { sha: t.sha, txid: j.txid });
      }
    }

    // ③ 全部合法后才允许 FS 变更
    for (const { jpath, j } of pending) {
      const stageDir = join(txnDir, j.txid);
      if (j.state === 'prepared') {
        // 未到提交点：正式文件从未被改，丢弃 stage/事务 journal（persistent journal 不在此删除）
        rmSync(stageDir, { recursive: true, force: true });
        try { unlinkSync(jpath); } catch { /* ignore */ }
        result.discardedPrepared.push({ txid: j.txid, activationId: j.activation_id });
        continue;
      }
      // committing/committed：复用 stage（含同一 DEK/IV 密文）逐目标收敛，缺 stage fail-closed
      for (const t of j.targets) {
        const live = join(dataDir, t.file);
        if (t.sha === null) {
          if (existsSync(live)) unlinkSync(live);
          continue;
        }
        if (existsSync(live) && sha256Text(readFileSync(live, 'utf-8')) === t.sha) continue;
        const stage = join(stageDir, t.file + '.stage');
        if (!existsSync(stage) || sha256Text(readFileSync(stage, 'utf-8')) !== t.sha) {
          throw new StorageError('ERR_STORAGE_CORRUPT', '激活恢复时缺少可用 stage，无法完成提交: ' + t.file);
        }
        renameWithRetry(stage, live);
        if (sha256Text(readFileSync(live, 'utf-8')) !== t.sha) {
          throw new StorageError('ERR_STORAGE_CORRUPT', '激活恢复后正式文件校验不一致: ' + t.file);
        }
      }
      rmSync(stageDir, { recursive: true, force: true });
      try { unlinkSync(jpath); } catch { /* ignore */ }
      result.committed.push({ txid: j.txid, activationId: j.activation_id });
    }
    // 孤儿 stage 清理
    for (const n of readdirSync(txnDir)) {
      if (!n.endsWith('.journal.json')) rmSync(join(txnDir, n), { recursive: true, force: true });
    }
    try {
      if (readdirSync(txnDir).length === 0) rmSync(txnDir, { recursive: true, force: true });
    } catch { /* ignore */ }
    return result;
  }
}

/** 读 persistent activation-journal.json 的 activation_id（严格信封；损坏抛错，缺失返回 null） */
function readPersistentActivationId(dataDir: string): string | null {
  const p = join(dataDir, ACTIVATION_JOURNAL_FILE);
  if (!existsSync(p)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    throw new StorageError('ERR_STORAGE_CORRUPT', 'persistent activation-journal.json 损坏，激活恢复 fail-closed');
  }
  const ev = parseActivationJournalEvidence(raw, 'file');
  if (ev.phase === 'malformed') {
    throw new StorageError('ERR_STORAGE_CORRUPT', 'persistent activation-journal.json 信封非法，激活恢复 fail-closed');
  }
  return ev.activation_id;
}

/** 读 storage-meta.json 的激活声明 activation_id（缺失/无声明返回 null，损坏抛错） */
function readMetaActivationId(dataDir: string): string | null {
  const p = join(dataDir, META_FILE);
  if (!existsSync(p)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    throw new StorageError('ERR_STORAGE_CORRUPT', 'storage-meta.json 损坏，激活恢复 fail-closed');
  }
  const data = (raw as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== 'object') return null;
  const id = data.activation_id;
  return typeof id === 'string' && UUID_RE.test(id) ? id : null;
}
