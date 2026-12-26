'use strict';
/**
 * M6B-3 · Builder 运行记录单一 owner。
 *
 * 运行记录的生成、落盘与读取只经由本模块：
 * - appendRecord：按 record_id 追加 JSONL 日志（一条一行，阶段单调推进）；
 * - readRecord / listRecords：读回时逐行经 kernel 严格 Schema 复核，并校验
 *   文件身份一致（record_id ↔ 文件名 ↔ 运行事实）与阶段顺序（sequence 严格
 *   递增、阶段秩非降、终态唯一且在最后）——不把未校验的最后一行当最新状态；
 * - toRecordView：唯一的对外投影（kernel projectBuilderRunRecordView），
 *   UI/IPC 将来消费运行记录只能拿这个冻结视图，不得各自拼装字段。
 *
 * 存储位置：os.tmpdir()/gp-builder-run-records/<record_id>.jsonl——与 Worker
 * 临时目录同域（沙箱执行面），绝不写主仓库与内核持久化目录。
 *
 * 路径防护（沿用 builder-isolation 的仓库口径）：
 * - record_id 必须通过 ^brr-[0-9a-f]{32}$ 校验后才允许拼路径；
 * - 目录与文件用 lstat（非 stat）拒绝符号链接 / Windows junction（reparse
 *   point 的 stat.isSymbolicLink() 为 false，必须 lstat）；
 * - 读写目标再经 realpathSync.native 做域包含性核对，落点必须仍在记录域内。
 *
 * 写入豁免：fs 写点只存在于 ensureRecordsDir / appendRecord 两个函数体内，
 * 已按「模块+函数」登记进 persistence-write-classifier 的 PRIMITIVE_WRAPPERS
 * （同 builder-isolation 先例）。
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const KERNEL = require('../../vendor/kernel-main.cjs');

const RECORD_ID_PATTERN = /^brr-[0-9a-f]{32}$/;

const DEFAULT_RECORDS_DIR = path.join(os.tmpdir(), 'gp-builder-run-records');

/** 阶段秩：中间态 0-2，终态 3（终态之后不得再有阶段）。 */
const STAGE_RANK = {
  running: 0,
  testing: 1,
  cleaning_up: 2,
  cleanup_pending: 3,
  completed: 3,
  failed: 3,
  cancelled: 3,
};

/** 绑定文件身份的运行事实字段（全文件必须全等）。 */
const IDENTITY_FIELDS = ['run_id', 'fixture_id', 'task_id', 'source_snapshot_commit', 'test_plan_id', 'started_at'];

function recordsError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertRecordId(recordId) {
  if (typeof recordId !== 'string' || !RECORD_ID_PATTERN.test(recordId)) {
    throw recordsError('ERR_BUILDER_RECORD_INVALID', 'builder run record id invalid');
  }
  return recordId;
}

/**
 * 域包含性：child 的 realpath 必须仍在 parent 的 realpath 内。
 * 两端都用 realpathSync.native 解析（同 builder-isolation.isPathInside 口径）。
 */
function isPathInsideReal(parent, child) {
  let realParent;
  let realChild;
  try {
    realParent = fs.realpathSync.native(parent);
    realChild = fs.realpathSync.native(child);
  } catch {
    return false;
  }
  const parentWithSep = realParent.endsWith(path.sep) ? realParent : realParent + path.sep;
  return realChild.startsWith(parentWithSep);
}

/**
 * 记录域目录防护：目录已存在时必须是真实目录、不得是符号链接/junction，
 * 且其 realpath 必须仍落在名义父目录内（防祖先链接把整个域偷换到别处）。
 */
function assertRecordsDomain(dir) {
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw recordsError('ERR_BUILDER_RECORD_INVALID', 'records dir unreadable');
  }
  if (st.isSymbolicLink()) {
    throw recordsError('ERR_BUILDER_REPARSE_POINT', 'records dir is a reparse point');
  }
  if (!st.isDirectory()) {
    throw recordsError('ERR_BUILDER_RECORD_INVALID', 'records dir is not a directory');
  }
  const parent = path.dirname(path.resolve(dir));
  if (!isPathInsideReal(parent, dir)) {
    throw recordsError('ERR_BUILDER_PATH_ESCAPE', 'records dir resolved outside its domain');
  }
}

/** 建记录目录（幂等），建完即复核域防护。 */
function ensureRecordsDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  assertRecordsDomain(dir);
  return dir;
}

/**
 * 单条记录文件防护：路径必须落在记录域内；已存在时不得是 reparse point。
 * record_id 已过格式校验（文件名唯一来源），这里再兜一层 relative 包含性。
 */
function assertRecordFileSafe(dir, file) {
  const rel = path.relative(path.resolve(dir), path.resolve(file));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw recordsError('ERR_BUILDER_PATH_ESCAPE', 'record file outside records domain');
  }
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record file unreadable');
  }
  if (st.isSymbolicLink()) {
    throw recordsError('ERR_BUILDER_REPARSE_POINT', 'record file is a reparse point');
  }
  if (!isPathInsideReal(dir, file)) {
    throw recordsError('ERR_BUILDER_PATH_ESCAPE', 'record file realpath outside records domain');
  }
}

/**
 * 追加一条运行记录（JSONL）。记录必须先过 kernel 严格 Schema（含 record_id
 * 绑定运行事实、时间戳顺序、终态事实约束的 superRefine）；record_id 是文件名
 * 唯一来源且经格式校验；写前复核目录与目标文件防护。
 */
function appendRecord(dir, record) {
  const parsed = KERNEL.parseBuilderRunRecord(record);
  assertRecordId(parsed.record_id);
  ensureRecordsDir(dir);
  const file = path.join(dir, `${parsed.record_id}.jsonl`);
  assertRecordFileSafe(dir, file);
  fs.appendFileSync(file, `${JSON.stringify(parsed)}\n`, 'utf8');
  return parsed;
}

/**
 * 读回一份运行记录的全部历史与最新阶段；不存在返回 null。
 *
 * 读回即全面校验（不信任盘上字节）：
 * 1) 每行过 kernel 严格 Schema（含 superRefine 的身份/时序/终态约束）；
 * 2) 全文件 record_id 与文件名一致、运行事实字段逐项全等；
 * 3) sequence 从 0 严格递增（sequence[i] === i）；
 * 4) 阶段秩非降、终态至多一个且必须在最后。
 * 任一不满足即 ERR_BUILDER_RECORD_INVALID——绝不把未校验的最后一行当最新状态。
 */
function readRecord(dir, recordId) {
  assertRecordId(recordId);
  // 目录层防护先行：整个记录目录若被替换成 junction/符号链接，目录内普通文件
  // 的 lstat 仍会通过、realpath 包含性比较两端也会一起解析到新位置——必须
  // 在读任何文件之前先校验目录本身（写侧经 ensureRecordsDir 复用同一边界）。
  assertRecordsDomain(dir);
  const file = path.join(dir, `${recordId}.jsonl`);
  // 存在性判定必须用 lstat：existsSync 会跟随链接——junction 指向文件时
  // existsSync 返回 false，会把「被链接替换的记录」误判为不存在（静默丢证）。
  // reparse point 一律就地拒绝，绝不允许后续读取路径跟随它。
  let recordStat;
  try {
    recordStat = fs.lstatSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record file unreadable');
  }
  if (recordStat.isSymbolicLink()) {
    throw recordsError('ERR_BUILDER_REPARSE_POINT', 'record file is a reparse point');
  }
  assertRecordFileSafe(dir, file);
  const history = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return KERNEL.parseBuilderRunRecord(JSON.parse(line));
      } catch {
        // 盘上字节不可信：任何一行不过严格 Schema（含身份/时序/终态约束）
        // 都以稳定错误码拒绝，绝不把坏行当最新状态。
        throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record line failed schema validation');
      }
    });
  if (history.length === 0) return null;
  for (const record of history) {
    if (record.record_id !== recordId) {
      throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record file identity mismatch');
    }
  }
  const head = history[0];
  for (const record of history) {
    for (const field of IDENTITY_FIELDS) {
      if (record[field] !== head[field]) {
        throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record run facts drift within file');
      }
    }
  }
  history.forEach((record, index) => {
    if (record.sequence !== index) {
      throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record sequence not strictly increasing');
    }
    if (index > 0) {
      const prevRank = STAGE_RANK[history[index - 1].status];
      const rank = STAGE_RANK[record.status];
      if (rank < prevRank) {
        throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record stage order regressed');
      }
      if (prevRank === 3) {
        throw recordsError('ERR_BUILDER_RECORD_INVALID', 'record stage after terminal state');
      }
    }
  });
  return { record_id: recordId, history, latest: history[history.length - 1] };
}

/** 列出现有记录 id（字典序；只认通过格式校验的记录文件名）。 */
function listRecords(dir) {
  assertRecordsDomain(dir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl') && RECORD_ID_PATTERN.test(name.slice(0, -'.jsonl'.length)))
    .sort()
    .map((name) => name.slice(0, -'.jsonl'.length));
}

/**
 * 创建运行记录 store。唯一 owner 入口：控制器持有它，消费方只经 view 读。
 *
 * @param {object} [options]
 * @param {string} [options.recordsDir] 记录目录（默认 tmpdir/gp-builder-run-records）
 */
function createBuilderRunRecordStore({ recordsDir = DEFAULT_RECORDS_DIR } = {}) {
  const dir = path.resolve(recordsDir);
  return {
    recordsDir: dir,
    append: (record) => appendRecord(dir, record),
    read: (recordId) => readRecord(dir, recordId),
    list: () => listRecords(dir),
    toRecordView: (record) => KERNEL.projectBuilderRunRecordView(KERNEL.parseBuilderRunRecord(record)),
  };
}

module.exports = {
  DEFAULT_RECORDS_DIR,
  RECORD_ID_PATTERN,
  createBuilderRunRecordStore,
  ensureRecordsDir,
  appendRecord,
  readRecord,
  listRecords,
};
