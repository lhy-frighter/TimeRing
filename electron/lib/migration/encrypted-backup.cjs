'use strict';
/**
 * 迁移前加密备份（M3·D2-3，D2 v0.2 §9）；D3b-3-3-1 扩展备份崩溃安全批量吊销。
 *
 * 红线与保证：
 *  - 每份备份独立随机 DEK（AES-256-GCM AEAD），DEK 经 KeyProtector 包装后只存于 registry，
 *    备份文件与 registry 中都没有明文 DEK/明文正文；
 *  - 创建前强制明文密钥扫描，命中即拒绝（ERR_SECRET_IN_BACKUP），密钥只允许在 safeStorage；
 *  - 恢复走"查吊销/擦除凭证 → 解包 DEK → GCM 验签解密 → 重算 content_sha256"四步；
 *  - 吊销=删除被包装 DEK（密文保留但永久不可解），D3b 以此实现"备份不复活已擦内容"；
 *  - 做不到上述加密时不得创建含正文的全量备份（本模块没有明文备份出口）。
 *
 * D3b-3-3-1（设计 v0.2.2 §3/§8）：
 *  - registry 走专用 txn journal 的耐久事务（clone→整批 strict 校验→stage fsync→prepared journal
 *    →rename 唯一提交点→回读核 SHA→清 journal→swap live），崩溃四方（journal/stage/formal/PlanBody）
 *    核对，复用 kernel classifyBackupRegistryRecovery；
 *  - batchRevokeForErasure：N active 同批次全 revoked、wrapped_dek=null、挂同一 erasure_credential_id，
 *    幂等续跑；不再循环旧 revokeBackupKey + attachErasureCredential（旧接口保留供 D2 verify，D3b 主链不调用）；
 *  - 明文/临时副本删除由 per-request 删除 manifest 驱动（ErasureDeletionRunner），仅受控编排；
 *  - createBackup 同时受持久 erasure 创建门（opts.creationGate）约束。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const { gcmEncrypt, gcmDecrypt } = require('./key-protector.cjs');
const { walkSecrets, SECRET_FIELD_NAMES } = require('./legacy-audit.cjs');
const Efs = require('../erasure/erasure-fs.cjs');
const Gate = require('../erasure/persistence-gate.cjs');

const BACKUP_FORMAT_VERSION = B.BACKUP_FORMAT_VERSION; // 'gp-encrypted-backup-v1'
const BACKUP_REASON = 'pre-migration';

const REGISTRY_FILE = B.BACKUP_REGISTRY_FILE; // backup-registry.json
const REGISTRY_STAGE = B.BACKUP_REGISTRY_STAGE; // backup-registry.stage
const REGISTRY_TXN = B.BACKUP_REGISTRY_TXN; // backup-registry.txn
const REPLACE_TMP = 'backup-registry.replace.tmp'; // 普通（非 erasure）耐久替换临时
const LEGACY_TMP = 'backup-registry.json.tmp'; // 旧 atomicJson 遗留临时

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function backupError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** registry 事务确定性 txid（同 request 重放稳定，跨请求不同） */
function backupRegistryTransactionId(requestId) { return 'gp-backup-registry-txn:' + requestId; }

/** 直接写指定文件（open 'w' + write + fsync + close），不做 rename（供 stage/journal 制品） */
function writeFsync(file, text) {
  const fh = fs.openSync(file, 'w');
  try {
    fs.writeSync(fh, text);
    fs.fsyncSync(fh);
  } finally {
    fs.closeSync(fh);
  }
}

class EncryptedBackupService {
  /**
   * @param {string} dir 备份目录
   * @param {object} opts
   *   protector: KeyProtector（生产=safeStorage）；now?:()=>Date；
   *   creationGate?: { assertAllowed():void } 持久 erasure 创建门（erasure 维护期拒绝新备份）。
   */
  constructor(dir, opts) {
    if (!opts || !opts.protector) throw new Error('EncryptedBackupService 需要密钥保护器');
    this.dir = dir;
    this.protector = opts.protector;
    this.now = opts.now || (() => new Date());
    this.creationGate = opts.creationGate || null;
    // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('backup_and_recovery'), dir);
    this.registryFile = path.join(dir, REGISTRY_FILE);
    // P0-2：现存 formal 必须经严格 Schema 解析才能进入 live；否则零修改拒绝。
    this.registry = this._loadOrInitRegistry();
    // 仅清理普通替换/遗留临时；erasure stage/txn 交显式恢复（_recoverErasureTxn），不盲清。
    this._cleanOrdinaryTemp(REPLACE_TMP);
    this._cleanOrdinaryTemp(LEGACY_TMP);
  }

  _loadOrInitRegistry() {
    if (fs.existsSync(this.registryFile)) return this._loadExistingRegistry();
    // 零 active 是正常场景：原子耐久物化严格空 registry，保证阶段 6 在空库仍可执行（P0-1）。
    return this._initEmptyRegistry();
  }

  /** 现存 formal 严格加载：JSON/Schema 异常归一为稳定存储损坏码，绝不修改现场（P0-2）。 */
  _loadExistingRegistry() {
    const raw = fs.readFileSync(this.registryFile, 'utf8');
    let json;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      throw backupError('ERR_BACKUP_REGISTRY_CORRUPT', REGISTRY_FILE + ' 不是合法 JSON（存储损坏），fail-closed 不修改现场');
    }
    try {
      return B.BackupRegistryDocSchema.parse(json);
    } catch (e) {
      throw backupError('ERR_BACKUP_REGISTRY_CORRUPT', REGISTRY_FILE + ' 不符合严格 Schema（存储损坏），fail-closed 不修改现场');
    }
  }

  /**
   * 原子耐久物化严格空 registry（P0-1）：stage fsync/回读 → 原子 rename（唯一提交点）→
   * fsyncDir → formal 回读严格解析。崩溃只可能留下非权威 stage（重启当普通临时清理），
   * 绝不会留下截断的 formal。
   */
  _initEmptyRegistry() {
    // erasure stage/txn 残留属在途事务：不得擅自创建 formal（交显式恢复）。
    if (fs.existsSync(path.join(this.dir, REGISTRY_STAGE)) || fs.existsSync(path.join(this.dir, REGISTRY_TXN))) {
      throw backupError('ERR_ERASURE_RECOVERY', 'registry stage/txn 残留，空库初始化拒绝创建 formal');
    }
    const candidate = { schema: B.BACKUP_REGISTRY_SCHEMA, protector_alg: this.protector.alg, backups: {} };
    const validated = B.BackupRegistryDocSchema.parse(candidate);
    const text = JSON.stringify(validated);
    const expectedSha = Efs.sha256Bytes(Buffer.from(text, 'utf8'));
    const stage = path.join(this.dir, REPLACE_TMP); // 非权威普通临时，构造器会清残留
    if (fs.existsSync(stage)) { fs.rmSync(stage, { force: true }); Efs.fsyncDir(this.dir); }
    writeFsync(stage, text);
    if (Efs.sha256File(stage) !== expectedSha) {
      throw backupError('ERR_BACKUP_REGISTRY_WRITE', '空 registry init stage 回读 SHA 不一致');
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('backup_and_recovery'), stage, this.registryFile); // 唯一提交点（原子，formal 非无即全）
    Efs.fsyncDir(this.dir);
    if (Efs.sha256File(this.registryFile) !== expectedSha) {
      throw backupError('ERR_ERASURE_RECOVERY', '空 registry formal 回读 SHA 不符，提交结果不确定');
    }
    // formal 回读严格解析：截断/损坏在此 fail-closed（不进入 live）。
    return this._loadExistingRegistry();
  }

  _cleanOrdinaryTemp(name) {
    const f = path.join(this.dir, name);
    if (fs.existsSync(f)) {
      fs.rmSync(f, { force: true });
      Efs.fsyncDir(this.dir);
    }
  }

  _serializeRegistry(reg) { return JSON.stringify(reg); }

  _validateRegistry(reg) { return B.BackupRegistryDocSchema.parse(reg); }

  /**
   * 普通（非 erasure）耐久替换 registry：strict 校验 → tmp fsync/回读 → rename → fsync 目录 →
   * formal 回读核 SHA → swap live。无 erasure journal；崩溃后 formal 非旧即新（rename 原子），
   * 启动只认 formal、清孤儿 tmp。
   */
  _durableReplaceRegistry(next) {
    const validated = this._validateRegistry(next);
    const text = this._serializeRegistry(validated);
    const expectedSha = Efs.sha256Bytes(Buffer.from(text, 'utf8'));
    const tmp = path.join(this.dir, REPLACE_TMP);
    writeFsync(tmp, text);
    if (Efs.sha256Bytes(fs.readFileSync(tmp)) !== expectedSha) {
      throw backupError('ERR_BACKUP_REGISTRY_WRITE', 'registry 临时回读不一致：' + REGISTRY_FILE);
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('backup_and_recovery'), tmp, this.registryFile);
    Efs.fsyncDir(this.dir);
    if (Efs.sha256File(this.registryFile) !== expectedSha) {
      // rename 已完成但 formal 不确定：提交结果不确定，留待恢复（不得回退宣称未改）。
      throw backupError('ERR_ERASURE_RECOVERY', 'registry rename 后 formal SHA 不符，提交结果不确定');
    }
    this.registry = validated;
    return { sha: expectedSha };
  }

  /** 新建不可变文件（备份 envelope）：tmp fsync → rename → fsync 目录 → 回读 */
  _writeDurableNewFile(file, text) {
    if (fs.existsSync(file)) throw backupError('ERR_BACKUP_FILE_EXISTS', '目标文件已存在（不可变备份禁止覆盖）');
    const tmp = file + '.stage';
    writeFsync(tmp, text);
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('backup_and_recovery'), tmp, file);
    Efs.fsyncDir(path.dirname(file));
    if (fs.readFileSync(file, 'utf8') !== text) {
      throw backupError('ERR_BACKUP_WRITE', '备份文件 formal 回读不一致：' + path.basename(file));
    }
  }

  /**
   * 内容明文密钥扫描：先把 ID 类字段/UUID/ISO 时间等已知安全形态脱敏（避免 UUID 误触 long-b64），
   * 再走与 legacy 审计同一套 walkSecrets；只报位置类别，不回显值。
   */
  _assertNoSecrets(content) {
    const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/;
    const redact = (node, field) => {
      if (node == null) return node;
      if (Array.isArray(node)) return node.map((v) => redact(v, field));
      if (typeof node === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(node)) {
          const nf = k.toLowerCase().replace(/[_-]/g, '');
          const isIdField = (nf === 'id' || /id$/.test(nf)) && !SECRET_FIELD_NAMES.has(nf);
          // 完整性校验和/指纹字段（sha256/checksum/fingerprint/hash 结尾）是哈希不是密钥
          const isHashField = /(sha256|sha1|checksum|fingerprint|hash)$/.test(nf) && !SECRET_FIELD_NAMES.has(nf);
          out[k] = (isIdField || isHashField) ? '<id>' : redact(v, k);
        }
        return out;
      }
      if (typeof node === 'string' && (UUID_RE.test(node) || ISO_RE.test(node))) return '<safe-token>';
      return node;
    };
    const locations = [];
    walkSecrets(redact(content, null), '<backup>', [], locations);
    if (locations.length) {
      const e = new Error('备份内容检出明文凭据，拒绝创建（密钥只能在 safeStorage）');
      e.code = 'ERR_SECRET_IN_BACKUP';
      e.locations = locations.map((l) => ({ key: l.key, path: l.path, match: l.match }));
      throw e;
    }
  }

  /**
   * 创建一份加密备份。
   * @param {object} p {migrationId, sourceSnapshotId, content, coveredGeneration, retention}
   */
  createBackup(p) {
    if (this.creationGate && typeof this.creationGate.assertAllowed === 'function') {
      this.creationGate.assertAllowed(); // erasure 维护期创建门
    }
    if (!p || !p.migrationId || !p.sourceSnapshotId) throw new Error('createBackup 需要 migrationId/sourceSnapshotId');
    this._assertNoSecrets(p.content);
    const backupId = crypto.randomUUID();
    const createdAt = this.now().toISOString();
    const canonical = Buffer.from(B.canonicalJson(p.content), 'utf8');
    const contentSha = sha256Buf(canonical);

    const dek = crypto.randomBytes(32); // 每份备份独立随机 DEK
    const sealed = gcmEncrypt(dek, canonical, backupId); // AAD 绑定 backup_id，防密文挪用
    const wrappedDek = this.protector.protectBuffer(dek, backupId);

    const record = {
      backup_id: backupId,
      format_version: BACKUP_FORMAT_VERSION,
      reason: BACKUP_REASON,
      created_at: createdAt,
      migration_id: p.migrationId,
      source_snapshot_id: p.sourceSnapshotId,
      covered_generation: p.coveredGeneration ?? null,
      content_sha256: contentSha,
      content_bytes: canonical.length,
      dek_wrap_alg: this.protector.alg,
      wrapped_dek: wrappedDek,
      status: 'active', // active | key_revoked
      revoked_at: null,
      retention: p.retention || { policy: 'retain-until-d3b-verified' },
      related_erasure_credentials: [], // D3b 擦除凭证引用
      file: backupId + '.gpbackup',
    };
    // 先落不可变备份文件，再耐久提交 registry（registry 永不指向缺失文件）。
    this._writeDurableNewFile(path.join(this.dir, record.file), JSON.stringify({
      schema: BACKUP_FORMAT_VERSION,
      backup_id: backupId,
      encryption: 'aes-256-gcm',
      iv: sealed.iv, tag: sealed.tag, ciphertext: sealed.ct,
    }));
    const next = structuredClone(this.registry);
    next.backups[backupId] = record;
    this._durableReplaceRegistry(next);
    // 返回给调用方的元数据不含 wrapped_dek
    const { wrapped_dek, ...meta } = record;
    return meta;
  }

  _record(backupId) {
    const rec = this.registry.backups[backupId];
    if (!rec) { const e = new Error('备份记录不存在（清单漂移）'); e.code = 'ERR_BACKUP_NOT_FOUND'; throw e; }
    return rec;
  }

  /**
   * 恢复备份。
   * 自描述（D3b-3 §3.5）：record 携带合法 UUID erasure 凭证即拒绝（最高优先级，无需调用方传入）；
   * opts.erasedBackupIds 仅作额外对账（命中也拒绝，非唯一来源）。
   * 注：旧 D2 路径用非 UUID 标记（attachErasureCredential）登记，属显式 opt-in，不触发自描述
   * （保持 verify-m3-d2-3 第 6 组"不传凭证仍可恢复"的冻结行为）。
   */
  restoreBackup(backupId, opts) {
    const rec = this._record(backupId);
    const creds = Array.isArray(rec.related_erasure_credentials) ? rec.related_erasure_credentials : [];
    const listed = ((opts && opts.erasedBackupIds) || []).includes(backupId);
    const hasStrictCredential = creds.some((c) => UUID_RE.test(c));
    if (listed || hasStrictCredential) {
      const e = new Error('该备份已有擦除凭证，禁止恢复'); e.code = 'ERR_ERASURE_CREDENTIAL'; throw e;
    }
    if (rec.status === 'key_revoked' || !rec.wrapped_dek) {
      const e = new Error('备份 DEK 已吊销，密文不可恢复'); e.code = 'ERR_BACKUP_KEY_REVOKED'; throw e;
    }
    const env = readJson(path.join(this.dir, rec.file), null);
    if (!env) { const e = new Error('备份文件缺失'); e.code = 'ERR_BACKUP_FILE_MISSING'; throw e; }
    let dek;
    try { dek = this.protector.unprotectBuffer(rec.wrapped_dek, backupId); }
    catch (e) { const x = new Error('DEK 解包失败（保护器不匹配或已失效）'); x.code = 'ERR_DEK_UNWRAP_FAILED'; throw x; }
    let plain;
    try {
      plain = gcmDecrypt(dek, { iv: env.iv, tag: env.tag, ct: env.ciphertext }, backupId);
    } catch (e) { const x = new Error('密文验签/解密失败（可能被篡改）'); x.code = 'ERR_BACKUP_DECRYPT_FAILED'; throw x; }
    if (sha256Buf(plain) !== rec.content_sha256) {
      const e = new Error('恢复内容校验和不一致'); e.code = 'ERR_BACKUP_CONTENT_MISMATCH'; throw e;
    }
    return { content: JSON.parse(plain.toString('utf8')), meta: this.meta(rec) };
  }

  /* ── D3b 擦除：专用 journal 耐久事务 ─────────────────────────── */

  _erasureIdentity(input) {
    return {
      requestId: input.requestId,
      credentialId: input.credentialId,
      executionPlanCommitment: input.executionPlanCommitment,
      at: input.at,
      transactionId: backupRegistryTransactionId(input.requestId),
    };
  }

  /** 读取并严格解析 txn journal：null=缺失；undefined=损坏；object=合法 */
  _readJournalRaw() {
    const f = path.join(this.dir, REGISTRY_TXN);
    if (!fs.existsSync(f)) return null;
    try {
      return B.BackupRegistryTxnJournalSchema.parse(JSON.parse(fs.readFileSync(f, 'utf8')));
    } catch (e) {
      return undefined;
    }
  }

  /**
   * 收敛任何在途 erasure registry 事务（journal/stage/formal/PlanBody 四方核对，
   * 复用 kernel classifyBackupRegistryRecovery）。身份不符/损坏/不确定一律抛错零修改。
   */
  _recoverErasureTxn(id) {
    const formalSha = Efs.sha256File(this.registryFile);
    const stageFile = path.join(this.dir, REGISTRY_STAGE);
    const stageSha = fs.existsSync(stageFile) ? Efs.sha256File(stageFile) : null;
    const journal = this._readJournalRaw();
    const r = B.classifyBackupRegistryRecovery({
      journal,
      formalSha,
      stageSha,
      planBody: {
        erasure_request_id: id.requestId,
        erasure_credential_id: id.credentialId,
        execution_plan_commitment: id.executionPlanCommitment,
      },
      expectedTransactionId: id.transactionId,
    });
    const txnFile = path.join(this.dir, REGISTRY_TXN);
    switch (r.decision) {
      case 'authoritative_no_journal':
        if (stageSha !== null) { fs.rmSync(stageFile, { force: true }); Efs.fsyncDir(this.dir); }
        return;
      case 'rollback_before_rename':
        if (fs.existsSync(stageFile)) fs.rmSync(stageFile, { force: true });
        fs.rmSync(txnFile, { force: true });
        Efs.fsyncDir(this.dir);
        return;
      case 'commit_forward_after_rename': {
        // rename 已完成：以 formal 采用新 live（禁用旧 live），再清 stage/txn。
        const adopted = B.BackupRegistryDocSchema.parse(JSON.parse(fs.readFileSync(this.registryFile, 'utf8')));
        if (fs.existsSync(stageFile)) fs.rmSync(stageFile, { force: true });
        fs.rmSync(txnFile, { force: true });
        Efs.fsyncDir(this.dir);
        this.registry = adopted;
        return;
      }
      case 'recovery_indeterminate':
        throw backupError('ERR_ERASURE_RECOVERY', 'registry formal SHA 非旧非新，结果不确定，保持锁定');
      case 'recovery_identity_preserve':
        throw backupError('ERR_ERASURE_RECOVERY', 'registry txn journal 损坏或身份不符，零修改保持锁定');
      default:
        throw backupError('ERR_ERASURE_RECOVERY', '未知 registry 恢复分类：' + r.decision);
    }
  }

  /**
   * erasure registry 耐久提交（§3.2 八步）。build(clone) 在克隆上改写；成功才 swap live。
   * rename 前失败 formal 零变化（恢复回滚）；rename 后 formal=expected（恢复 commit-forward）。
   */
  _commitErasureRegistry(build, id) {
    const stageFile = path.join(this.dir, REGISTRY_STAGE);
    const txnFile = path.join(this.dir, REGISTRY_TXN);
    if (fs.existsSync(stageFile) || fs.existsSync(txnFile)) {
      throw backupError('ERR_ERASURE_RECOVERY', 'registry stage/txn 残留未收敛，禁止开启新事务');
    }
    let sourceSha;
    let validated;
    let expectedSha;
    try {
      sourceSha = Efs.sha256File(this.registryFile);
      const clone = structuredClone(this.registry);
      build(clone);
      validated = this._validateRegistry(clone);
      const text = this._serializeRegistry(validated);
      expectedSha = Efs.sha256Bytes(Buffer.from(text, 'utf8'));

      // 任何写入前先严格校验完整 journal（P0-2）：身份/hex/ISO/phase 不符在此抛出，零写入。
      const journalCandidate = {
        schema: B.BACKUP_REGISTRY_TXN_SCHEMA,
        transaction_id: id.transactionId,
        phase: 'prepared',
        erasure_request_id: id.requestId,
        erasure_credential_id: id.credentialId,
        execution_plan_commitment: id.executionPlanCommitment,
        source_sha256: sourceSha,
        expected_sha256: expectedSha,
        created_at: id.at,
      };
      const parsedJournal = B.BackupRegistryTxnJournalSchema.parse(journalCandidate);

      // 3. 写 stage → fsync → 回读核 SHA
      writeFsync(stageFile, text);
      if (Efs.sha256File(stageFile) !== expectedSha) {
        throw backupError('ERR_ERASURE_RECOVERY', 'registry stage 回读 SHA 不一致');
      }
      // 4. 写 prepared journal（strict 校验后本体）→ fsync 目录
      writeFsync(txnFile, JSON.stringify(parsedJournal));
      Efs.fsyncDir(this.dir);
      // 5. rename stage → formal（唯一提交点）→ fsync 目录
      // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（backup_and_recovery 组）
      Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('backup_and_recovery'), stageFile, this.registryFile);
      Efs.fsyncDir(this.dir);
      // 6. 回读 formal 核 SHA（不符=提交结果不确定，保留 prepared journal，不 adopt）
      if (Efs.sha256File(this.registryFile) !== expectedSha) {
        throw backupError('ERR_ERASURE_RECOVERY', 'registry rename 后 formal SHA 不符，提交结果不确定，保持锁定');
      }
      // 提交点已达成：立即采用新 live（P0-3）——此后绝不暴露旧 live，即使 journal 清理失败。
      this.registry = validated;
      // 7. 移除 journal → fsync 目录（失败只影响维护锁，live 已新，重启 commit-forward 收敛）。
      fs.rmSync(txnFile, { force: true });
      if (fs.existsSync(txnFile)) throw backupError('ERR_ERASURE_RECOVERY', 'journal 移除未生效，保持锁定');
      Efs.fsyncDir(this.dir);
    } catch (e) {
      // 任何 IO/校验故障：不做清理，留 stage/txn 交恢复；统一稳定码。
      if (e && e.code === 'ERR_ERASURE_RECOVERY') throw e;
      throw backupError('ERR_ERASURE_RECOVERY', 'registry 耐久事务中断（' + (e && e.code ? e.code : 'io') + '），保持锁定待恢复');
    }
    return { committedSha: expectedSha };
  }

  _countActive() {
    let n = 0;
    for (const r of Object.values(this.registry.backups)) if (r.status === 'active') n++;
    return n;
  }

  /**
   * D3b 崩溃安全批量吊销（§3.4）。
   * @param {object} input {requestId, credentialId, executionPlanCommitment, backupIds:[], at:ISO}
   * @returns {object} {credential_id, candidate_count, revoked_backup_ids, revoked_count,
   *                    already_revoked_count, active_remaining, backup_registry_committed_sha256}
   */
  batchRevokeForErasure(input) {
    if (!input || !input.requestId || !input.credentialId || !input.executionPlanCommitment || !input.at) {
      throw backupError('ERR_BAD_INPUT', 'batchRevokeForErasure 需要 requestId/credentialId/executionPlanCommitment/at');
    }
    if (!UUID_RE.test(input.requestId) || !UUID_RE.test(input.credentialId)) {
      throw backupError('ERR_BAD_INPUT', 'requestId/credentialId 必须为 UUID');
    }
    // P0-2：完整输入在任何 IO 前严格校验（hex64 承诺、ISO 时间、数组且无重复 backupIds）。
    if (!HEX64_RE.test(input.executionPlanCommitment)) {
      throw backupError('ERR_BAD_INPUT', 'executionPlanCommitment 必须为 64 位十六进制');
    }
    if (!ISO_RE.test(input.at)) throw backupError('ERR_BAD_INPUT', 'at 必须为合法 ISO 时间');
    if (!Array.isArray(input.backupIds)) throw backupError('ERR_BAD_INPUT', 'backupIds 必须为数组');
    const idSet = new Set();
    for (const b of input.backupIds) {
      if (!UUID_RE.test(b)) throw backupError('ERR_BAD_INPUT', 'backupIds 必须全部为 UUID');
      if (idSet.has(b)) throw backupError('ERR_BAD_INPUT', 'backupIds 含重复目标，拒绝执行');
      idSet.add(b);
    }
    const id = this._erasureIdentity(input);
    // 先收敛任何在途事务，再分类。
    this._recoverErasureTxn(id);

    const planList = [...idSet];
    const toRevoke = [];
    const alreadyIds = [];
    for (const bid of planList) {
      const rec = this.registry.backups[bid];
      if (!rec) throw backupError('ERR_BACKUP_NOT_FOUND', '备份记录缺失（清单漂移），拒绝制造幽灵状态');
      const creds = Array.isArray(rec.related_erasure_credentials) ? rec.related_erasure_credentials : [];
      if (rec.status === 'key_revoked') {
        if (creds.includes(id.credentialId)) { alreadyIds.push(bid); }
        else throw backupError('ERR_ERASURE_CREDENTIAL', '备份已吊销但无本凭证/挂他凭证，稳定拒绝');
      } else if (rec.status === 'active') {
        toRevoke.push(bid);
      } else {
        throw backupError('ERR_ERASURE_CREDENTIAL', '备份状态非法，fail-closed');
      }
    }
    // 计划外 active 备份（candidate 之外仍 active）→ 清单漂移（创建门应已阻止，双保险）。
    for (const [k, rec] of Object.entries(this.registry.backups)) {
      if (idSet.has(k)) continue;
      if (rec.status === 'active') {
        throw backupError('ERR_ERASURE_SCOPE_DRIFT', '存在计划外 active 备份（清单漂移），逐字节不变');
      }
    }

    // P0-5：revoked_backup_ids/revoked_count 始终表本计划已收敛的完整候选集（重放稳定）；
    // 本次实际写入量另用 newly_revoked_count 诊断。
    const revokedSet = new Set([...toRevoke, ...alreadyIds]);
    const revokedIdsAll = planList.filter((b) => revokedSet.has(b));
    const out = {
      erasure_request_id: id.requestId,
      credential_id: id.credentialId,
      candidate_count: planList.length,
      revoked_backup_ids: revokedIdsAll,
      revoked_count: revokedIdsAll.length,
      newly_revoked_count: toRevoke.length,
      already_revoked_count: alreadyIds.length,
      active_remaining: this._countActive(),
      backup_registry_committed_sha256: Efs.sha256File(this.registryFile),
    };
    if (toRevoke.length === 0) {
      return out; // 全部已吊销挂本凭证：零写入、head 不推进，但 revoked_count 仍为完整候选集。
    }
    const commit = this._commitErasureRegistry((clone) => {
      for (const bid of toRevoke) {
        const r = clone.backups[bid];
        r.wrapped_dek = null;
        r.status = 'key_revoked';
        r.revoked_at = id.at;
        const creds = Array.isArray(r.related_erasure_credentials) ? r.related_erasure_credentials : [];
        if (!creds.includes(id.credentialId)) creds.push(id.credentialId);
        r.related_erasure_credentials = creds;
      }
    }, id);
    out.backup_registry_committed_sha256 = commit.committedSha;
    out.active_remaining = this._countActive();
    return out;
  }

  /* ── 旧单记录接口（保留供 D2 verify；D3b 主链不调用，静态门断言） ───── */

  // 旧 loose 原子写（无 fsync/journal），仅供 revokeBackupKey/attachErasureCredential。
  _atomicJsonLoose(file, value) {
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('backup_and_recovery'), file, JSON.stringify(value));
  }
  _saveRegistry() { this._atomicJsonLoose(this.registryFile, this.registry); }

  /** D3b 密钥吊销：销毁被包装 DEK，密文保留但永久不可解 */
  /**
   * 吊销活体验证（hardening-3 P0-2）：重读正式 registry，逐候选核
   *  status === 'key_revoked' **且** related_erasure_credentials 含本次 credential、
   *  wrapped_dek 已置空，并核全库无 active 残留。
   *
   * 为什么不放在协调器：registry 的字段语义（status/wrapped_dek/凭证数组）属于本模块，
   * 上一版协调器只核了 status，本次凭证绑定可被替换而不被发现。
   *
   * @param {object} input {requestId, credentialId, backupIds, executionPlanCommitment}
   * @returns {{ok:true, active_remaining:number}} | {ok:false, problems:string[]}
   */
  verifyErasureRevocation(input) {
    const problems = [];
    if (!input || !input.credentialId || !Array.isArray(input.backupIds)) {
      return { ok: false, problems: ['bad_input'] };
    }
    // 必须重新从磁盘加载并**替换**内存态，不能信任内存 registry（进程内可能被换过）
    this.registry = this._loadExistingRegistry();
    for (const bid of input.backupIds) {
      const rec = this.registry.backups[bid];
      if (!rec) { problems.push('missing:' + bid); continue; }
      if (rec.status !== 'key_revoked') problems.push('not_revoked:' + bid);
      if (rec.wrapped_dek !== null && rec.wrapped_dek !== undefined) {
        problems.push('wrapped_dek_not_cleared:' + bid);
      }
      const creds = Array.isArray(rec.related_erasure_credentials)
        ? rec.related_erasure_credentials : [];
      if (!creds.includes(input.credentialId)) problems.push('credential_missing:' + bid);
    }
    const activeRemaining = this._countActive();
    if (activeRemaining !== 0) problems.push('active_remaining:' + activeRemaining);
    return problems.length > 0
      ? { ok: false, problems }
      : { ok: true, active_remaining: activeRemaining };
  }

  revokeBackupKey(backupId) {
    const rec = this._record(backupId);
    rec.wrapped_dek = null;
    rec.status = 'key_revoked';
    rec.revoked_at = this.now().toISOString();
    this._saveRegistry();
    return this.meta(rec);
  }

  attachErasureCredential(backupId, credentialId) {
    const rec = this._record(backupId);
    if (!rec.related_erasure_credentials.includes(credentialId)) rec.related_erasure_credentials.push(credentialId);
    this._saveRegistry();
  }

  meta(rec) {
    const { wrapped_dek, ...m } = rec; return m;
  }
  listBackups() { return Object.values(this.registry.backups).map((r) => this.meta(r)); }
}

/**
 * 明文/临时副本删除：per-request 删除 manifest 驱动（设计 v0.2.2 §8.2）。
 * manifest 固定文件 `<manifestsDir>/<request_id>.json`；目标 locator.rel 为固定根纯文件名，
 * 实际删除发生在 baseDir（固定根）。逐项耐久更新，崩溃可据 pending 续删。
 */
class ErasureDeletionRunner {
  /**
   * @param {object} dirs {manifestsDir, baseDir}
   * @param {object} opts {now?:()=>Date}
   */
  constructor(dirs, opts) {
    if (!dirs || !dirs.manifestsDir || !dirs.baseDir) throw new Error('ErasureDeletionRunner 需要 manifestsDir/baseDir');
    this.manifestsDir = dirs.manifestsDir;
    this.baseDir = dirs.baseDir;
    this.now = (opts && opts.now) || (() => new Date());
    // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('backup_and_recovery'), this.manifestsDir);
    Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('backup_and_recovery'), this.baseDir);
  }

  _manifestFile(requestId) {
    if (!UUID_RE.test(requestId)) throw backupError('ERR_BAD_INPUT', 'request_id 必须为严格 UUID（防路径穿越）');
    return path.join(this.manifestsDir, requestId + '.json');
  }

  /** 规范化冻结 locator（来自 PlanBody plaintext_temp_recovery_locators）→ 初始 state=pending */
  static normalizeFrozen(locators) {
    return (Array.isArray(locators) ? locators : []).map((l) => ({
      kind: l.kind, rel: l.rel, before_sha256: l.before_sha256, state: 'pending',
    }));
  }

  _locatorKey(l) { return `${l.kind}|${l.rel}|${l.before_sha256}`; }

  _assertSetMatches(doc, frozen) {
    const a = doc.locators.map((l) => this._locatorKey(l));
    const b = frozen.map((l) => this._locatorKey(l));
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) {
      throw backupError('ERR_ERASURE_SCOPE_DRIFT', '删除 manifest locator 集合与冻结 PlanBody 不一致');
    }
  }

  /** manifest stage→rename 耐久写（formal 回读逐字比对） */
  _writeDurable(f, doc) {
    const text = JSON.stringify(doc);
    const stage = f + '.stage';
    writeFsync(stage, text);
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子 rename 入口（backup_and_recovery 组）
    Gate.getDefaultPersistenceGate().renameAtomic(
      Gate.getTarget('backup_and_recovery'), stage, f);
    Efs.fsyncDir(path.dirname(f));
    if (fs.readFileSync(f, 'utf8') !== text) {
      throw backupError('ERR_ERASURE_RECOVERY', '删除 manifest formal 回读不一致（commit-forward）');
    }
  }

  /**
   * 载入/初始化 manifest 并核对身份与冻结集合（不执行删除）。
   * @param {object} input {requestId, credentialId, executionPlanCommitment, locators, at}
   */
  prepare(input) {
    if (!input || !input.requestId || !input.credentialId || !input.executionPlanCommitment) {
      throw backupError('ERR_BAD_INPUT', 'deletion prepare 需要 requestId/credentialId/executionPlanCommitment');
    }
    const f = this._manifestFile(input.requestId);
    const frozen = ErasureDeletionRunner.normalizeFrozen(input.locators);
    if (fs.existsSync(f)) {
      let doc;
      try {
        doc = B.ErasureDeleteManifestSchema.parse(JSON.parse(fs.readFileSync(f, 'utf8')));
      } catch (e) {
        throw backupError('ERR_ERASURE_RECOVERY', '删除 manifest 损坏，fail-closed 保持锁定');
      }
      if (
        doc.erasure_request_id !== input.requestId ||
        doc.erasure_credential_id !== input.credentialId ||
        doc.execution_plan_commitment !== input.executionPlanCommitment
      ) {
        throw backupError('ERR_ERASURE_RECOVERY', '删除 manifest 身份不符（跨请求残留），fail-closed');
      }
      this._assertSetMatches(doc, frozen);
      return doc;
    }
    const now = input.at || this.now().toISOString();
    const candidate = {
      schema: B.DELETE_MANIFEST_SCHEMA,
      erasure_request_id: input.requestId,
      erasure_credential_id: input.credentialId,
      execution_plan_commitment: input.executionPlanCommitment,
      locators: frozen,
      phase: 'prepared',
      created_at: now,
      updated_at: now,
    };
    const doc = B.ErasureDeleteManifestSchema.parse(candidate); // 拒重复/穿越/坏 kind
    this._writeDurable(f, doc);
    return doc;
  }

  /**
   * 逐项收敛删除并最终置 committed；返回制品承诺与计数（§8.2）。
   * @param {object} input 同 prepare
   */
  converge(input) {
    const f = this._manifestFile(input.requestId);
    let doc = this.prepare(input);
    const stamp = () => input.at || this.now().toISOString();
    const checkRel = (l) => {
      if (
        l.rel.includes(':') || path.isAbsolute(l.rel) ||
        l.rel.includes('/') || l.rel.includes('\\') || l.rel.includes('..')
      ) {
        throw backupError('ERR_ERASURE_INVALID_PATH', '删除目标 rel 非法（必须为固定根纯文件名）');
      }
    };

    /**
     * D3b-6-1 closeout-3：**严格目标分类**（Phase A / Phase B / 删除后确认共用同一份）。
     *
     * 旧实现两处都用 `fs.existsSync`：Phase A 一旦 existsSync=false（可能是 EACCES
     * 等权限错误）就立即写 `initial_state='absent'` + `state='already_absent'`，
     * 随后 Phase B 因状态已收敛直接 continue，永远不会走到下面新增的 lstat 分支——
     * 于是"不可访问"被固化成"已确认不存在"，manifest 记为已收敛。
     *
     * 规则统一为：**仅 lstat 的 ENOENT 才算不存在**；其他 lstat 错误、symlink、
     * 目录、非普通文件一律 `ERR_ERASURE_BLOCKING` fail-closed，绝不固化成 absent。
     * @param {string} target 绝对路径
     * @returns {{kind:'absent'}|{kind:'file'}|{kind:'other', reason:string}}
     */
    const classifyDeleteTarget = (target) => {
      let st = null;
      try {
        st = fs.lstatSync(target);
      } catch (e) {
        if (e && e.code === 'ENOENT') return { kind: 'absent' };
        throw backupError('ERR_ERASURE_BLOCKING', '明文目标无法检查（' + (e && e.code) + '）：' + path.basename(target));
      }
      if (st.isSymbolicLink()) {
        throw backupError('ERR_ERASURE_BLOCKING', '明文目标是符号链接（不得删除）：' + path.basename(target));
      }
      if (st.isDirectory()) {
        throw backupError('ERR_ERASURE_BLOCKING', '明文目标是目录：' + path.basename(target));
      }
      if (!st.isFile()) {
        throw backupError('ERR_ERASURE_BLOCKING', '明文目标非普通文件（设备/未知类型）：' + path.basename(target));
      }
      return { kind: 'file' };
    };

    // Phase A：初始存在分类（任何删除前耐久记录，P0-4）。
    let classified = false;
    for (let i = 0; i < doc.locators.length; i += 1) {
      const l = doc.locators[i];
      if (l.initial_state) continue;
      checkRel(l);
      // closeout-3：与 Phase B 共用严格分类——不再用 existsSync 把不可访问判成 absent。
      const cls = classifyDeleteTarget(path.join(this.baseDir, l.rel));
      if (cls.kind === 'absent') {
        l.initial_state = 'absent';
        l.state = 'already_absent';
      } else {
        l.initial_state = 'present';
      }
      classified = true;
    }
    if (classified) {
      doc.updated_at = stamp();
      doc = B.ErasureDeleteManifestSchema.parse(doc);
      this._writeDurable(f, doc); // 分类屏障耐久后才允许删除
    }

    // Phase B：删除 pending（初始 present）locator；rm→fsync baseDir→再推进 manifest。
    for (let i = 0; i < doc.locators.length; i += 1) {
      const l = doc.locators[i];
      if (l.state === 'deleted' || l.state === 'already_absent') continue;
      checkRel(l);
      // closeout-3：Phase B 与 Phase A 共用同一严格分类（不再各写一份 lstat）。
      // 只有确定的 ENOENT 才算缺失；symlink/目录/非普通文件/lstat 失败一律阻断。
      const target = path.join(this.baseDir, l.rel);
      const cls = classifyDeleteTarget(target);
      if (cls.kind === 'absent') {
        if (l.initial_state === 'present') {
          // 已分类 present、现在缺失 = rm 后、manifest 落盘前崩溃 → deleted（commit-forward），
          // 绝不翻成 already_absent（P0-4 身份稳定）。
          l.state = 'deleted';
        } else {
          // 分类屏障未耐久完成且确实缺失 → absent/already_absent（安全方向）。
          l.initial_state = 'absent';
          l.state = 'already_absent';
        }
      } else {
        if (!l.initial_state) l.initial_state = 'present';
        const sha = Efs.sha256Bytes(fs.readFileSync(target));
        if (sha !== l.before_sha256) {
          throw backupError('ERR_ERASURE_EVIDENCE_MISMATCH', '明文目标 before SHA 漂移，拒绝删除（fail-closed）');
        }
        fs.rmSync(target, { force: true });
        // 删除后确认：只用严格分类的 ENOENT（不用 existsSync，避免把权限错误当"删掉了"）
        const afterCls = classifyDeleteTarget(target);
        if (afterCls.kind !== 'absent') {
          throw backupError('ERR_ERASURE_RECOVERY', '明文删除未生效，保持锁定');
        }
        Efs.fsyncDir(this.baseDir); // 目录删除耐久后，manifest 才声明 deleted。
        l.state = 'deleted';
      }
      doc.updated_at = stamp();
      doc = B.ErasureDeleteManifestSchema.parse(doc);
      this._writeDurable(f, doc); // 每项耐久落盘，续跑不重复删
    }

    if (doc.phase !== 'committed') {
      doc.phase = 'committed';
      doc.updated_at = stamp();
      doc = B.ErasureDeleteManifestSchema.parse(doc);
      this._writeDurable(f, doc);
    }
    let deleted = 0;
    let absent = 0;
    for (const l of doc.locators) {
      if (l.state === 'deleted') deleted += 1;
      else absent += 1;
    }
    return {
      phase: 'committed',
      delete_manifest_commitment: B.computeDeleteManifestCommitment(doc),
      plaintext_deleted_count: deleted,
      already_absent_count: absent,
      manifest: doc,
    };
  }
}

module.exports = {
  EncryptedBackupService,
  ErasureDeletionRunner,
  backupRegistryTransactionId,
  BACKUP_FORMAT_VERSION,
  BACKUP_REASON,
};
