'use strict';
/**
 * 迁移 staging 区（M3·D2-2，D2 v0.2 §8/§12）。
 *
 * 位置：<root>/<migrationId>/，与正式 final 物理分离；renderer 分块提交、主进程逐块重校验后落这里，
 * 绝不直写正式文件。特性：
 *  - 分块顺序/完整性/校验和校验，重复块幂等、异内容冲突；
 *  - 每块落盘后可崩溃恢复：同 migration_id 续传，异 migration_id 判 stale 拒绝（assessStagingReusable）；
 *  - 同 ID 同内容幂等、同 ID 异内容冲突（同一迁移内不做隐式合并）；
 *  - 块齐后 assemble：跨键 broken-link 检测、最终 objects/events 校验和与计数（供 D2-4 三证一致）。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = require('../../vendor/kernel-main.cjs');
const { convertLegacyObject, prepareLegacyEvents, detectBrokenLinks } = require('./legacy-convert.cjs');
const { assessStagingReusable } = require('./legacy-audit.cjs');
const { validateChunkToken } = require('./migration-session.cjs');
const Gate = require('../erasure/persistence-gate.cjs');

/** D2-2 接收为"对象/事件分块"的 legacy 键（split/rebuild/keep-local 由专用路径处理，不走这里） */
const OBJECT_CHUNK_KEYS = new Set(['gp:raw-materials', 'gp:chat-threads', 'gp:context-snapshot']);
const EVENT_CHUNK_KEYS = new Set(['gp:event-ledger']);

function sha256Text(text) { return crypto.createHash('sha256').update(text, 'utf8').digest('hex'); }
function safeName(key) { return key.replace(/[^a-z0-9]+/gi, '_'); }
function atomicJson(file, value) {
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（migration_artifacts 组）
  Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('migration_artifacts'), file, JSON.stringify(value));
}
function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

class StagingStore {
  /**
   * @param {string} root  staging 根目录（其下按 migration_id 分子目录）
   * @param {string} migrationId
   */
  constructor(root, migrationId) {
    if (!migrationId) throw new Error('StagingStore 需要 migrationId');
    this.root = root;
    this.migrationId = migrationId;
    this.dir = path.join(root, migrationId);
    this.objDir = path.join(this.dir, 'objects-by-key');
    this.stateFile = path.join(this.dir, 'chunks-state.json');
    this.eventsLiveFile = path.join(this.dir, 'events-live.json');
    this.eventsArchiveFile = path.join(this.dir, 'events-archive.json');
    this.provenanceFile = path.join(this.dir, 'provenance.jsonl');
    this.assembledFile = path.join(this.dir, 'assembled.json');
    this._init();
  }

  _init() {
    // 同级存在其他 migration_id 的 staging 即 stale（同一 root 同时只服务一次迁移）
    if (fs.existsSync(this.root)) {
      for (const sibling of fs.readdirSync(this.root, { withFileTypes: true })) {
        if (!sibling.isDirectory() || sibling.name === this.migrationId) continue;
        const sibState = path.join(this.root, sibling.name, 'chunks-state.json');
        if (fs.existsSync(sibState)) {
          const e = new Error('staging 区已存在其他迁移：' + sibling.name);
          e.code = 'staging_migration_mismatch'; throw e;
        }
      }
    }
    const existingState = fs.existsSync(this.stateFile) ? readJson(this.stateFile, null) : null;
    const reuse = assessStagingReusable(
      existingState ? { migration_id: existingState.migration_id, chunks: [existingState] } : null,
      this.migrationId,
    );
    if (reuse.state === 'stale') {
      const e = new Error('staging 属于其他迁移，拒绝覆盖：' + reuse.foundMigrationId);
      e.code = 'staging_migration_mismatch'; throw e;
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate mkdir 入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().mkdirP(
      Gate.getTarget('migration_artifacts'), this.objDir);
    this.state = readJson(this.stateFile, {
      schema: 'gp-staging-chunks-v1', migration_id: this.migrationId,
      keys: Object.create(null), createdAt: new Date().toISOString(),
    });
    if (this.state.migration_id !== this.migrationId) {
      const e = new Error('staging state migration_id 不一致'); e.code = 'staging_migration_mismatch'; throw e;
    }
  }

  _keyState(key) {
    if (!this.state.keys[key]) {
      this.state.keys[key] = { total: null, received: [], checksums: Object.create(null), itemCount: 0 };
    }
    return this.state.keys[key];
  }

  _loadObjects(key) { return readJson(path.join(this.objDir, safeName(key) + '.json'), []); }
  _saveObjects(key, list) { atomicJson(path.join(this.objDir, safeName(key) + '.json'), list); }
  _appendProvenance(records) {
    // D3b-6-5b-2 hardening-2：经 PersistenceGate append 入口（migration_artifacts 组）
    Gate.getDefaultPersistenceGate().appendText(
      Gate.getTarget('migration_artifacts'),
      this.provenanceFile,
      records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''),
    );
  }

  /**
   * 接收一个分块。quarantine: QuarantineStore（未知字段/坏片段写入）。
   * 返回 {accepted, key, chunkIndex, migrated, quarantined, events, duplicate}。
   */
  ingestChunk(chunk, opts) {
    const gate = validateChunkToken(opts.session, chunk && chunk.token, opts.stage, opts.now);
    if (!gate.ok) { const e = new Error(gate.code); e.code = gate.code; throw e; }
    if (!chunk || typeof chunk.key !== 'string') { const e = new Error('ERR_BAD_CHUNK'); e.code = 'ERR_BAD_CHUNK'; throw e; }
    const { key } = chunk;
    const isObjectKey = OBJECT_CHUNK_KEYS.has(key);
    const isEventKey = EVENT_CHUNK_KEYS.has(key);
    if (!isObjectKey && !isEventKey) {
      const e = new Error('该 legacy 键不通过对象/事件分块迁移：' + key);
      e.code = 'ERR_KEY_NOT_CHUNKABLE'; throw e;
    }
    const idx = Number(chunk.chunk_index);
    const total = Number(chunk.chunk_total);
    if (!Number.isInteger(total) || total <= 0 || !Number.isInteger(idx) || idx < 0 || idx >= total) {
      const e = new Error('分块序号/总数非法'); e.code = 'ERR_BAD_CHUNK_RANGE'; throw e;
    }
    if (!Array.isArray(chunk.items)) { const e = new Error('items 必须是数组'); e.code = 'ERR_BAD_CHUNK'; throw e; }
    const expectChecksum = sha256Text(B.canonicalJson(chunk.items));
    if (chunk.checksum !== expectChecksum) {
      const e = new Error('分块校验和不一致：' + key + '#' + idx); e.code = 'ERR_CHUNK_CHECKSUM'; throw e;
    }

    const ks = this._keyState(key);
    if (ks.total == null) ks.total = total;
    else if (ks.total !== total) { const e = new Error('分块计划冲突'); e.code = 'ERR_CHUNK_PLAN_CONFLICT'; throw e; }

    // 重复块：同校验和幂等，异内容冲突
    if (ks.received.includes(idx)) {
      if (ks.checksums[idx] === expectChecksum) {
        return { accepted: true, duplicate: true, key, chunkIndex: idx, migrated: 0, quarantined: 0, events: 0 };
      }
      const e = new Error('重复分块内容不一致：' + key + '#' + idx); e.code = 'ERR_CHUNK_CONFLICT'; throw e;
    }

    let migrated = 0; let quarantined = 0; let events = 0;
    if (isObjectKey) {
      const objs = this._loadObjects(key);
      const byId = new Map(objs.map((o) => [String(o.id), o]));
      const prov = [];
      chunk.items.forEach((item, i) => {
        const out = convertLegacyObject(item, {
          sourceKey: key, migrationId: this.migrationId, index: ks.itemCount + i, at: opts.at,
        });
        prov.push(out.provenance);
        if (out.quarantine) { opts.quarantine.add(out.quarantine); quarantined++; }
        if (out.result === 'migrated') {
          const id = String(out.object.id);
          if (byId.has(id)) {
            if (B.checksumOf(byId.get(id)) === B.checksumOf(out.object)) return; // 同 ID 同内容幂等
            const e = new Error('同一迁移内同 ID 异内容冲突：' + id); e.code = 'ERR_DUPLICATE_ID_CONFLICT'; throw e;
          }
          byId.set(id, out.object); objs.push(out.object); migrated++;
        }
      });
      this._saveObjects(key, objs);
      this._appendProvenance(prov);
    } else {
      // 事件键：保序最小化，正文进独立 archive；重复 legacy_event_id 进隔离
      const live = readJson(this.eventsLiveFile, []);
      const archive = readJson(this.eventsArchiveFile, []);
      const prep = prepareLegacyEvents(chunk.items, { at: opts.at });
      prep.dupes.forEach((d) => opts.quarantine.add({
        reason: 'duplicate_event', source_key: key, source_record_id: d.legacy_event_id || ('#' + d.physicalIndex),
        note: '重复/非法旧事件：' + d.reason, payload: d,
      }));
      live.push(...prep.live.map((e) => Object.assign({ chunk_index: idx }, e)));
      archive.push(...prep.archive.map((e) => Object.assign({ chunk_index: idx }, e)));
      atomicJson(this.eventsLiveFile, live);
      atomicJson(this.eventsArchiveFile, archive);
      events = prep.live.length; quarantined += prep.dupes.length;
      this._appendProvenance(prep.live.map((e) => ({
        provenance_id: crypto.randomUUID(), migration_id: this.migrationId, source_key: key,
        source_record_id: e.legacy_event_id, target_record_id: null,
        source_schema_version: 'gp-localstorage-v0', transform_version: 'gp-legacy-event-order-v1',
        source_checksum: null, result: 'migrated', migrated_at: opts.at || new Date().toISOString(),
      })));
    }

    ks.received.push(idx); ks.received.sort((a, b) => a - b);
    ks.checksums[idx] = expectChecksum;
    ks.itemCount += chunk.items.length;
    atomicJson(this.stateFile, this.state);
    opts.session.chunksAccepted++;
    return { accepted: true, duplicate: false, key, chunkIndex: idx, migrated, quarantined, events };
  }

  /**
   * 预先声明本次迁移的完整分块计划（键 → 块总数）。
   *
   * 为什么必须有：`allChunksReceived()` 只能看到**已经出现过的键**。若客户端逐键上报，
   * 第一个键一到就会被误判「已齐」并提前装配（后续键的对象永远进不了 assembled）。
   * 因此 begin 时先声明全部键与块数，装配条件才是真正的「全部计划的块都到了」。
   * 幂等：同键同块数重复声明无副作用；不同块数报 ERR_CHUNK_PLAN_CONFLICT。
   */
  declarePlan(plan) {
    if (!Array.isArray(plan) || plan.length === 0) return { declared: [] };
    const declared = [];
    for (const p of plan) {
      if (!p || typeof p.key !== 'string') continue;
      if (!OBJECT_CHUNK_KEYS.has(p.key) && !EVENT_CHUNK_KEYS.has(p.key)) continue;
      const total = Number(p.chunk_total);
      if (!Number.isInteger(total) || total <= 0) {
        const e = new Error('分块计划非法：' + p.key); e.code = 'ERR_BAD_CHUNK_RANGE'; throw e;
      }
      const ks = this._keyState(p.key);
      if (ks.total == null) ks.total = total;
      else if (ks.total !== total) {
        const e = new Error('分块计划冲突：' + p.key); e.code = 'ERR_CHUNK_PLAN_CONFLICT'; throw e;
      }
      declared.push({ key: p.key, chunk_total: ks.total });
    }
    atomicJson(this.stateFile, this.state);
    return { declared };
  }

  missingChunks() {
    const out = Object.create(null);
    for (const [key, ks] of Object.entries(this.state.keys)) {
      const got = new Set(ks.received);
      out[key] = Array.from({ length: ks.total || 0 }, (_, i) => i).filter((i) => !got.has(i));
    }
    return out;
  }

  allChunksReceived() {
    const keys = Object.keys(this.state.keys);
    if (!keys.length) return false;
    return keys.every((k) => {
      const ks = this.state.keys[k];
      return ks.total != null && ks.received.length === ks.total;
    });
  }

  /** 块齐后装配：保序、broken-link、最终校验和/计数。未齐抛错。 */
  assemble(opts) {
    if (!this.allChunksReceived()) {
      const e = new Error('分块未齐，不能装配'); e.code = 'ERR_CHUNKS_INCOMPLETE';
      e.missing = this.missingChunks(); throw e;
    }
    const perKey = Object.create(null);
    const objects = [];
    for (const key of OBJECT_CHUNK_KEYS) {
      if (!this.state.keys[key]) continue;
      const list = this._loadObjects(key);
      perKey[key] = list.length;
      objects.push(...list);
    }
    // 事件按 (chunk_index, legacy_index) 恢复全局物理顺序
    const live = readJson(this.eventsLiveFile, [])
      .sort((a, b) => (a.chunk_index - b.chunk_index) || (a.legacy_index - b.legacy_index))
      .map(({ chunk_index, ...rest }) => rest);
    const archive = readJson(this.eventsArchiveFile, [])
      .sort((a, b) => (a.chunk_index - b.chunk_index) || (a.legacy_index - b.legacy_index))
      .map(({ chunk_index, ...rest }) => rest);
    atomicJson(this.eventsLiveFile, live);
    atomicJson(this.eventsArchiveFile, archive);

    const integrityPending = detectBrokenLinks(objects);
    const report = {
      schema: 'gp-staging-assembled-v1',
      migration_id: this.migrationId,
      assembled_at: (opts && opts.at) || new Date().toISOString(),
      object_count: objects.length,
      event_count: live.length,
      event_archive_count: archive.length,
      objects_sha256: sha256Text(B.canonicalJson(objects)),
      events_sha256: sha256Text(B.canonicalJson(live)),
      per_key_object_counts: perKey,
      integrity_pending: integrityPending,
      quarantine_count: (opts && opts.quarantineCount) || 0,
    };
    atomicJson(this.assembledFile, report);
    return report;
  }

  loadAssembled() { return readJson(this.assembledFile, null); }
  /** D2-5：按固定键序汇集全部已迁入对象（供 staging→final 落位） */
  loadObjectsForFinal() {
    const out = [];
    for (const key of OBJECT_CHUNK_KEYS) {
      if (!this.state.keys[key]) continue;
      out.push(...this._loadObjects(key));
    }
    return out;
  }
  /** D2-5：读取 assemble 后已保物理序的 live 事件（无正文，正文在 archive） */
  loadLiveEventsForFinal() { return readJson(this.eventsLiveFile, []); }
  /** D3a-3-3A：读取 assemble 后已保物理序的 archive 正文（A 类三层 shadow 的唯一正文来源） */
  loadArchiveForFinal() { return readJson(this.eventsArchiveFile, []); }
  loadProvenance() {
    if (!fs.existsSync(this.provenanceFile)) return [];
    return fs.readFileSync(this.provenanceFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }
}

module.exports = { StagingStore, OBJECT_CHUNK_KEYS, EVENT_CHUNK_KEYS, sha256Text };
