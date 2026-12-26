/**
 * 多文件事务协调器（M3·D1；方案见 docs/M3-D1-TRANSACTION.md）。
 *
 * 保证级别（诚实措辞，0009 后评审约束 4）：**应用语义下的可恢复原子提交**——
 * 提交点是 journal 从 prepared -> committing 的一次原子翻转：
 * - prepared 阶段只写 *.stage（fsync 落盘），绝不动正式文件，崩溃=整体回滚（正式文件保持旧版）；
 * - committing 之后，恢复器保证把所有目标文件按期望 SHA-256 收敛到新版，崩溃也能续完；
 * - 因此一条领域命令涉及的多个文件"要么都改、要么都不改"——但这是**应用内语义**：
 *   外部文件观察者在 committing 窗口可能短暂看到部分目标已替换的中间态；
 *   应用内所有读取都经主进程单写者串行队列，启动时先 recover 再水合，不受中间态影响。
 *
 * 本模块只做文件级事务，不含业务语义；序列化文本与期望校验和由调用方给出。
 *
 * hardening-4 P0-A：所有 txid / 目标文件名 / journal 内容在**任何磁盘写之前**完成封闭校验——
 * 拒绝路径穿越（../、绝对路径、分隔符）、伪造 txid、重复目标、未知字段、非法 SHA、
 * 非白名单 sha=null；损坏 journal fail-closed 且绝不被删除或改写（零修改）。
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

type JournalState = 'prepared' | 'committing' | 'committed';
interface JournalTarget {
  file: string;
  /** 目标内容 SHA-256；null 表示该目标在提交点被**删除**（hardening-3：删除纳入同一事务） */
  sha: string | null;
}
interface Journal {
  txid: string;
  state: JournalState;
  targets: JournalTarget[];
  created_at: string;
  updated_at: string;
}

/**
 * 事务允许写入 dataDir 根的正式文件封闭白名单（业务桶文件，单层 .json）。
 * FileTransaction 是存储私有协调器，磁盘正式文件集合固定——任何白名单外的写目标一律拒绝。
 */
const WRITABLE_TX_FILES: ReadonlySet<string> = new Set([
  'raw-materials.json',
  'event-ledger.json',
  'storage-meta.json',
  'view-cache.json',
  'reminder-state.json',
  'event-envelopes.json',
  'event-links.json',
  'event-bodies.json',
  'event-alignment-stubs.json',
  'proposals.json',
]);
/** 事务允许在提交点删除（sha=null）的文件封闭白名单（仅激活 journal，由恢复协调器删除） */
const DELETABLE_TX_FILES: ReadonlySet<string> = new Set(['activation-journal.json']);

const SHA_RE = /^sha256:[0-9a-f]{64}$/;
// txid：UUID 或 tx-/c-/rx- 兜底形态；字母数字与 . _ -，1..64，首字符字母数字
const TXID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// dataDir 根单层安全文件名：字母数字 . _ -、.json 结尾、不以点开头（禁任何分隔符/控制符）
const BASENAME_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.json$/;
const JOURNAL_STATES: ReadonlySet<string> = new Set(['prepared', 'committing', 'committed']);
const JOURNAL_KEYS = ['created_at', 'state', 'targets', 'txid', 'updated_at']; // 排序后精确键集合
const TARGET_KEYS = ['file', 'sha']; // 排序后精确键集合

/** 错误信息里只保留类型与极短摘要，绝不回显大段（可能含正文的）内容 */
function describeBad(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 48 ? v.slice(0, 48) + '…' : v);
  return Array.isArray(v) ? '[array]' : typeof v;
}

function corrupt(detail: string): StorageError {
  return new StorageError('ERR_STORAGE_CORRUPT', '事务 journal/目标非法，fail-closed 零修改：' + detail);
}

function assertSafeTxid(txid: unknown): asserts txid is string {
  if (typeof txid !== 'string' || !TXID_RE.test(txid) || txid.includes('..')) {
    throw corrupt('非法 txid ' + describeBad(txid));
  }
}

function assertSafeTargetFile(file: unknown, allow: ReadonlySet<string>, kind: string): asserts file is string {
  if (
    typeof file !== 'string' ||
    BASENAME_RE.test(file) === false ||
    file.includes('..') ||
    !allow.has(file)
  ) {
    throw corrupt('非法' + kind + '目标（非白名单或路径穿越）' + describeBad(file));
  }
}

/**
 * 严格解析磁盘 journal（run 自写内容与 recover 读盘内容共用同一校验，杜绝两套宽松规则）。
 * - 外层精确 5 键、target 精确 {file,sha}，任何未知字段 fail-closed；
 * - sha=null 仅对删除白名单合法；sha 字符串必须是 sha256: + 64 位小写 hex 且文件在写白名单；
 * - 目标去重；fileName 给定时必须等于 `${txid}.journal.json`（防改名/伪 txid journal）。
 * 损坏时抛错——调用方负责**不删除、不改写**该 journal。
 */
function parseJournalStrict(raw: unknown, fileName?: string): Journal {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw corrupt('journal 不是对象');
  const j = raw as Record<string, unknown>;
  const keys = Object.keys(j).sort();
  if (keys.length !== JOURNAL_KEYS.length || keys.some((k, i) => k !== JOURNAL_KEYS[i])) {
    throw corrupt('journal 存在未知/缺失字段 ' + describeBad(keys));
  }
  assertSafeTxid(j.txid);
  if (typeof j.state !== 'string' || !JOURNAL_STATES.has(j.state)) throw corrupt('非法 state ' + describeBad(j.state));
  if (typeof j.created_at !== 'string' || typeof j.updated_at !== 'string') {
    throw corrupt('created_at/updated_at 必须是字符串');
  }
  if (!Array.isArray(j.targets)) throw corrupt('targets 不是数组');
  const seen = new Set<string>();
  const targets: JournalTarget[] = [];
  for (const t of j.targets) {
    if (!t || typeof t !== 'object' || Array.isArray(t)) throw corrupt('target 不是对象');
    const tk = Object.keys(t as Record<string, unknown>).sort();
    if (tk.length !== TARGET_KEYS.length || tk.some((k, i) => k !== TARGET_KEYS[i])) {
      throw corrupt('target 存在未知/缺失字段 ' + describeBad(tk));
    }
    const rec = t as { file: unknown; sha: unknown };
    if (rec.sha === null) {
      assertSafeTargetFile(rec.file, DELETABLE_TX_FILES, '删除');
    } else {
      if (typeof rec.sha !== 'string' || !SHA_RE.test(rec.sha)) throw corrupt('非法 SHA ' + describeBad(rec.sha));
      assertSafeTargetFile(rec.file, WRITABLE_TX_FILES, '写入');
    }
    const file = rec.file as string;
    if (seen.has(file)) throw corrupt('重复目标 ' + file);
    seen.add(file);
    targets.push({ file, sha: rec.sha as string | null });
  }
  if (fileName !== undefined && fileName !== (j.txid as string) + '.journal.json') {
    throw corrupt('journal 文件名与 txid 不一致（疑似改名/伪造） ' + describeBad(fileName));
  }
  return {
    txid: j.txid as string,
    state: j.state as JournalState,
    targets,
    created_at: j.created_at as string,
    updated_at: j.updated_at as string,
  };
}

/** 持久化写入：先 fsync 文件内容再返回——回执只在数据真正落盘后发出（约束 4） */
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
  if (back !== text) throw new StorageError('ERR_WRITE_FAILED', 'journal 回读不一致: ' + filepath);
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

export class FileTransaction {
  private readonly txnDir: string;
  constructor(private dataDir: string) {
    this.txnDir = join(dataDir, 'txn');
  }

  private journalPath(txid: string): string {
    return join(this.txnDir, txid + '.journal.json');
  }
  private stageDir(txid: string): string {
    return join(this.txnDir, txid);
  }
  private writeJournal(j: Journal): void {
    // 自写 journal 也过同一严格解析器（纵深防御：写出去的结构必须可被自己读回）
    parseJournalStrict(j, j.txid + '.journal.json');
    mkdirSync(this.txnDir, { recursive: true });
    atomicWriteText(this.journalPath(j.txid), JSON.stringify(j, null, 2));
  }

  /**
   * 一次事务提交多个正式文件。fileTexts 的 key 是相对 dataDir 的文件名，
   * value 是最终完整文本；deleteFiles 是提交点删除的白名单文件。全部成功后返回。
   * 所有输入校验在**创建 stage 目录之前**完成——非法输入保证零磁盘修改。
   */
  run(fileTexts: Record<string, string>, txid: string, deleteFiles: string[] = []): void {
    // ① 先做全部封闭校验，任何一项失败都在首个 FS 写之前抛出（零修改）
    assertSafeTxid(txid);
    if (!fileTexts || typeof fileTexts !== 'object' || Array.isArray(fileTexts)) {
      throw corrupt('fileTexts 不是对象');
    }
    if (!Array.isArray(deleteFiles)) throw corrupt('deleteFiles 不是数组');
    const writeNames = Object.keys(fileTexts);
    for (const file of writeNames) {
      assertSafeTargetFile(file, WRITABLE_TX_FILES, '写入');
      if (typeof fileTexts[file] !== 'string') throw corrupt('写入内容不是字符串: ' + file);
    }
    const deleteSeen = new Set<string>();
    for (const file of deleteFiles) {
      assertSafeTargetFile(file, DELETABLE_TX_FILES, '删除');
      if (deleteSeen.has(file)) throw corrupt('删除目标重复 ' + file);
      if (writeNames.includes(file)) throw corrupt('同一文件不能既写又删 ' + file);
      deleteSeen.add(file);
    }
    if (writeNames.length === 0 && deleteFiles.length === 0) return;

    // hardening-5.1：txn/ 已存在未收敛 journal 时禁止新建事务。正常流程构造 storage
    // 会先 recover 清场；若仍残留 prepared/committing/committed journal，说明上一事务
    // 未收敛，必须先 FileTransaction.recover，绝不允许并行新建或覆盖（零新增文件）。
    if (existsSync(this.txnDir)) {
      const stale = readdirSync(this.txnDir).filter((n) => n.endsWith('.journal.json'));
      if (stale.length > 0) {
        throw new StorageError(
          'ERR_STORAGE_CORRUPT',
          'txn 目录存在未收敛 journal，禁止新建事务（须先 FileTransaction.recover）: ' + stale.join(','),
        );
      }
    }

    mkdirSync(this.stageDir(txid), { recursive: true });
    const now = () => new Date().toISOString();
    const journal: Journal = { txid, state: 'prepared', targets: [], created_at: now(), updated_at: now() };

    // 1) prepared：写全部 stage（fsync）并回读校验 SHA-256（不动正式文件）
    for (const [file, text] of Object.entries(fileTexts)) {
      const stagePath = join(this.stageDir(txid), file + '.stage');
      durableWriteText(stagePath, text);
      const reread = readFileSync(stagePath, 'utf-8');
      const sha = sha256Text(text);
      if (sha256Text(reread) !== sha) {
        this.abort(txid);
        throw new StorageError('ERR_WRITE_FAILED', 'stage 回读校验失败: ' + file);
      }
      journal.targets.push({ file, sha });
    }
    // 删除目标：无 stage 内容，只登记 sha=null（提交点 unlink，恢复器据此续完）
    for (const file of deleteFiles) {
      if (!journal.targets.some((t) => t.file === file)) journal.targets.push({ file, sha: null });
    }
    this.writeJournal(journal);

    // 2) committing：唯一提交点
    journal.state = 'committing';
    journal.updated_at = now();
    this.writeJournal(journal);

    // 3) 逐个把 stage 收敛到正式文件（已等于目标则跳过；sha=null 为删除目标）
    for (const t of journal.targets) {
      const live = join(this.dataDir, t.file);
      if (t.sha === null) {
        if (existsSync(live)) unlinkSync(live);
        continue;
      }
      if (existsSync(live) && sha256Text(readFileSync(live, 'utf-8')) === t.sha) continue;
      const stagePath = join(this.stageDir(txid), t.file + '.stage');
      if (!existsSync(stagePath) || sha256Text(readFileSync(stagePath, 'utf-8')) !== t.sha) {
        throw new StorageError('ERR_STORAGE_CORRUPT', '事务 stage 缺失或损坏，无法收敛: ' + t.file);
      }
      renameWithRetry(stagePath, live);
      if (sha256Text(readFileSync(live, 'utf-8')) !== t.sha) {
        throw new StorageError('ERR_WRITE_FAILED', '正式文件收敛后校验不一致: ' + t.file);
      }
    }

    // 4) committed + 清理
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
   * 启动恢复：扫描所有 journal，按状态收敛或回滚。在构造 storage、接受任何写入前运行。
   * journal 一律走 parseJournalStrict：损坏/被篡改/改名/含未知字段直接 fail-closed，
   * 且**绝不删除或改写**坏 journal（不猜、不静默清理）。
   */
  static recover(dataDir: string): void {
    const txnDir = join(dataDir, 'txn');
    if (!existsSync(txnDir)) return;
    const entries = readdirSync(txnDir).filter((n) => n.endsWith('.journal.json'));

    // hardening-5 P0-1：**第一阶段全部只读解析、零磁盘变更**。同一 txn/ 内只要混有任一
    // 损坏/非法 journal（无论 readdir 枚举顺序、也无论另一个 journal 是否为合法 committing），
    // 立即 fail-closed：绝不先收敛或清理合法 journal，保证正式文件、stage、所有 journal 逐字节不变。
    const pending: Array<{ jpath: string; j: Journal }> = [];
    for (const name of entries) {
      const jpath = join(txnDir, name);
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(jpath, 'utf-8'));
      } catch {
        // 无法读取的 journal 不能安全判断提交点——不猜、不删（本阶段尚未做任何变更）
        throw new StorageError('ERR_STORAGE_CORRUPT', '事务 journal 损坏，无法判定提交状态: ' + name);
      }
      // 严格结构/白名单/文件名一致性校验；任一不过直接抛出，停在零变更状态
      pending.push({ jpath, j: parseJournalStrict(raw, name) });
    }

    // hardening-5.1 阶段 1.5（仍零磁盘变更）：跨 journal 目标冲突检测。
    // 只有 committing/committed 会让正式文件收敛到某个期望 SHA（prepared 从未触碰正式文件）。
    // 两个会改正式文件的 journal 写同一目标但期望 SHA 不同（或一写一删），提交点歧义，
    // 无论 readdir 枚举顺序都 fail-closed、零修改；期望完全相同视为幂等重复，允许。
    const intended = new Map<string, { sha: string | null; txid: string }>();
    for (const { j } of pending) {
      if (j.state === 'prepared') continue;
      for (const t of j.targets) {
        const prev = intended.get(t.file);
        if (prev && prev.sha !== t.sha) {
          throw new StorageError(
            'ERR_STORAGE_CORRUPT',
            '跨 journal 对同一目标的期望校验和冲突（无法判定哪个事务生效），零修改拒绝: ' +
              t.file + ' <- ' + prev.txid + ' vs ' + j.txid,
          );
        }
        if (!prev) intended.set(t.file, { sha: t.sha, txid: j.txid });
      }
    }

    // 第二阶段：只有当全部 journal 都合法、且无跨 journal 冲突时，才允许任何 FS 变更
    // （prepared 丢弃 stage；committing/committed 都先收敛校验，再清理）。
    for (const { jpath, j } of pending) {
      const txid = j.txid;
      const stageDir = join(txnDir, txid);
      if (j.state === 'prepared') {
        // 未到提交点：正式文件从未被改，丢弃 stage
        rmSync(stageDir, { recursive: true, force: true });
        try { unlinkSync(jpath); } catch { /* ignore */ }
        continue;
      }
      if (j.state === 'committing' || j.state === 'committed') {
        // 已到提交点（committing）或标记完成（committed）：都先把每个目标收敛/校验到
        // 期望校验和（sha=null 为删除目标）。hardening-5.1：committed 若 live SHA 不匹配，
        // 有可用 stage 则续收敛，无 stage/stage 损坏则抛 ERR_STORAGE_CORRUPT——
        // 绝不在 live 未达目标时直接清理 journal/stage（stage 无论是否存在都不直接清）。
        for (const t of j.targets) {
          const live = join(dataDir, t.file);
          if (t.sha === null) {
            if (existsSync(live)) unlinkSync(live);
            continue;
          }
          if (existsSync(live) && sha256Text(readFileSync(live, 'utf-8')) === t.sha) continue;
          const stage = join(stageDir, t.file + '.stage');
          if (!existsSync(stage) || sha256Text(readFileSync(stage, 'utf-8')) !== t.sha) {
            throw new StorageError('ERR_STORAGE_CORRUPT', '恢复时缺少可用 stage，无法完成提交: ' + t.file);
          }
          renameWithRetry(stage, live);
          if (sha256Text(readFileSync(live, 'utf-8')) !== t.sha) {
            throw new StorageError('ERR_STORAGE_CORRUPT', '恢复后正式文件校验不一致: ' + t.file);
          }
        }
      }
      // committed 或收敛完成：清理
      rmSync(stageDir, { recursive: true, force: true });
      try { unlinkSync(jpath); } catch { /* ignore */ }
    }
    // 清理无 journal 的孤儿 stage 目录
    for (const n of readdirSync(txnDir)) {
      const p = join(txnDir, n);
      if (!n.endsWith('.journal.json')) rmSync(p, { recursive: true, force: true });
    }
    // txn 目录为空则移除
    try {
      if (readdirSync(txnDir).length === 0) rmSync(txnDir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
}
