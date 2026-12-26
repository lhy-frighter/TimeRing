'use strict';
/**
 * D3a-3-4 A 路由只读适配器（设计 v0.2.2 §2，route='a_first_cutover'）：
 *
 * 把 D2 首次 cutover 的 finalDir（六文件：raw-materials/event-ledger/storage-meta +
 * 三层 shadow）与 StagingStore assembled（liveEvents + archive）归一为 ActivationPayload。
 *
 * 信任边界：
 *  - finalDir 六文件是冻结的 D2 产物；liveEvents/archive 由调用方从同一 StagingStore
 *    读取（loadLiveEventsForFinal/loadArchiveForFinal），适配器不接触 renderer/IPC；
 *  - 不信任磁盘 shadow 与重跑结果的“口头一致”：必须用同一唯一 Registry
 *    （kernel buildFirstCutoverShadow，RFC4122 v5 身份）重跑，并与磁盘三文件
 *    canonical 深比对；任何漂移 fail-closed，绝不拿磁盘副本直接激活；
 *  - 纯只读：不写任何文件、不创建 journal/staging、不激活；
 *  - provenance.source_checksum 直接采用 reconciliation.archive_body_sha256
 *    （已是 sha256: 前缀或 null，与 D2 archive body_sha256 同口径，不再加前缀）。
 */
const fs = require('fs');
const path = require('path');
const B = require('../../vendor/kernel-main.cjs');
const {
  activationError,
  captureRouteSnapshot,
} = require('./activation-receipt.cjs');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATA_FILE_VERSION = 2;

function readV2Data(dataDir, name, dataKind) {
  const file = path.join(dataDir, name);
  let wrap;
  try {
    wrap = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${name} 无法解析: ${e.message}`);
  }
  if (!wrap || typeof wrap !== 'object' || Array.isArray(wrap) || wrap.version !== DATA_FILE_VERSION) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${name} 不是 {version:2,data} 包装`);
  }
  // A 类 cutover shadow 三文件不带顶层 ledger_format_version；只允许 version/data
  for (const k of Object.keys(wrap)) {
    if (k !== 'version' && k !== 'data') {
      throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${name} 出现未知外层字段 ${k}`);
    }
  }
  if (dataKind === 'array' && !Array.isArray(wrap.data)) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${name} 的 data 必须是数组`);
  }
  if (dataKind === 'record' && (typeof wrap.data !== 'object' || wrap.data === null || Array.isArray(wrap.data))) {
    throw activationError('ERR_ACTIVATION_SOURCE_UNREADABLE', `${name} 的 data 必须是对象记录`);
  }
  return wrap.data;
}

function canonicalEqual(a, b, label) {
  const ja = B.canonicalJson(a);
  const jb = B.canonicalJson(b);
  if (ja !== jb) {
    throw activationError('ERR_ACTIVATION_SHADOW_DRIFT',
      `磁盘 ${label} 与唯一 Registry 重跑结果不一致（finalDir 可能被改动），拒绝激活`);
  }
}

/**
 * 构造 A 路由 ActivationPayload（纯函数式只读，不落盘）。
 * @param {object} input
 * @param {string} input.dataDir        D2 finalDir（已冻结的六文件目录，即激活目标目录）
 * @param {string} input.migrationId    D2 迁移 UUID（A 类身份命名空间输入）
 * @param {string} input.activationId   协调器已持久化 prepared journal 的激活 UUID
 * @param {Array}  input.liveEvents     StagingStore.loadLiveEventsForFinal()（无正文）
 * @param {Array}  input.archive        StagingStore.loadArchiveForFinal()（含 payload+body_sha256）
 */
function buildAPayloadFromCutover(input) {
  if (!input || typeof input !== 'object') {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 A 路由输入');
  }
  const { dataDir, migrationId, activationId, liveEvents, archive } = input;
  if (typeof dataDir !== 'string' || !dataDir) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', '缺少 dataDir');
  }
  if (typeof migrationId !== 'string' || !UUID_RE.test(migrationId)) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', 'migrationId 必须是合法 UUID');
  }
  if (typeof activationId !== 'string' || !UUID_RE.test(activationId)) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID', 'activationId 必须是合法 UUID');
  }
  if (!Array.isArray(liveEvents) || !Array.isArray(archive)) {
    throw activationError('ERR_ACTIVATION_INPUT_INVALID',
      'A 路由需要 liveEvents 与 archive 数组（来自同一 StagingStore assembled）');
  }

  // 1) 六源快照（含世代头），严格 Schema 校验
  const sourceSnapshot = captureRouteSnapshot(dataDir, 'a_first_cutover');

  // 2) 磁盘三层 shadow（A cutover 产物，无 ledger_format_version 外层）
  const diskEnvelopes = readV2Data(dataDir, B.ENVELOPES_FILE, 'array');
  const diskLinks = readV2Data(dataDir, B.LINKS_FILE, 'record');
  const diskBodies = readV2Data(dataDir, B.BODIES_FILE, 'record');

  // 3) 用唯一 Registry 重跑（身份/投影只有这一份实现，禁止 CJS 复制规则）
  const shadow = B.buildFirstCutoverShadow({ migrationId, liveEvents, archive });
  if (!shadow.ok) {
    const codes = Array.from(new Set(shadow.blocking.map((x) => x.reason_code))).join(',');
    throw activationError('ERR_ACTIVATION_SHADOW_BLOCKED',
      'A 类三层 shadow 重跑存在阻断项，拒绝激活：' + codes);
  }

  // 4) 磁盘 shadow 必须与重跑结果逐字节（canonical）一致
  canonicalEqual(diskEnvelopes, shadow.envelopes, B.ENVELOPES_FILE);
  canonicalEqual(diskLinks, shadow.links, B.LINKS_FILE);
  canonicalEqual(diskBodies, shadow.bodies, B.BODIES_FILE);

  // 5) 溯源条目：target 取重跑 triples 对应物理序信封；source_checksum 用 archive 口径
  const triples = shadow.triples;
  const provenanceEntries = shadow.reconciliation.map((r) => {
    const triple = triples[r.legacy_index];
    if (!triple || !triple.envelope) {
      throw activationError('ERR_ACTIVATION_SHADOW_BLOCKED',
        `reconciliation 第 ${r.legacy_index} 项找不到对应三层信封`);
    }
    return {
      legacy_event_id: r.legacy_event_id,
      target_event_id: triple.envelope.event_id,
      legacy_index: r.legacy_index,
      source_checksum: r.archive_body_sha256,
    };
  });

  // 6) 归一 payload（内含三计数/闭合/actual_envelopes===next_event_seq 等全部闸门）
  const payload = B.buildActivationPayload({
    route: 'a_first_cutover',
    activation_id: activationId,
    source_snapshot: sourceSnapshot,
    ledger_head: {
      generation: sourceSnapshot.generation,
      next_event_seq: sourceSnapshot.next_event_seq,
    },
    triples,
    counts: {
      expected_envelopes: shadow.counts.expected_envelopes,
      expected_links: shadow.counts.expected_links,
      expected_content_bodies: shadow.counts.expected_content_bodies,
      quarantined: 0,
      blocking: 0,
    },
    provenance_entries: provenanceEntries,
  });

  return {
    payload,
    migrationId,
    shadow,
  };
}

module.exports = {
  buildAPayloadFromCutover,
};
