'use strict';
/**
 * D3b-4 §6.5 阶段 10：永久 ErasureCompletionReceipt 落盘仓（主进程文件侧）。
 *
 * 为什么单独一个仓：
 *  - Receipt 不是业务对象（ObjectTypeEnum 里没有 erasure_receipt），也不进事件正文；
 *    它是"系统在某 cutoff 前对某 scope 完成过某类擦除"这一**永久治理事实**的载体，
 *    必须与业务桶、事件账本、PlanBody/journal 全部解耦——业务桶被清空、journal 被删、
 *    PlanBody DEK 被吊销之后，Receipt 仍要能自证；
 *  - 因此写入用"原子 + fsync + 只追加不改写"，重放同键时逐字节比对而非覆盖。
 *
 * 内容纪律（与 kernel ErasureCompletionReceiptSchema 一致，不在本仓放宽）：
 *  - 无 subject_ref、无 event_id / tombstone / 备份 ID / 归档 ID：Receipt 只能证明
 *    "某类擦除发生过"，不能被反向关联到具体的人或具体的目标；
 *  - evidence_ref 指向密封证据体（hard_delete 后其 DEK 已吊销，定位符仍指向不可开封残件）；
 *  - credential.hmac 是本机 HMAC（密钥在 hmac-key-store，safeStorage 包装），不是"签发"。
 *
 * 与备份的关系：Receipt 目录不在任何备份范围内（备份服务只枚举自己的 registry），
 * 也不参与 D3b 擦除的副本组结算——它是擦除的**产出**，不是擦除的**对象**。
 */
const fs = require('fs');
const path = require('path');
const Efs = require('./erasure-fs.cjs');
const B = require('../../vendor/kernel-main.cjs');
const Gate = require('./persistence-gate.cjs');

const RECEIPTS_DIR = 'erasure-receipts';

function receiptError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function receiptsRoot(dataDir) {
  return path.join(dataDir, RECEIPTS_DIR);
}

function receiptFile(dataDir, receiptId) {
  if (typeof receiptId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(receiptId)) {
    throw receiptError('ERR_ERASURE_RECEIPT_INVALID', 'receipt_id 必须是合法 UUID（防路径穿越）');
  }
  return path.join(receiptsRoot(dataDir), receiptId + '.json');
}

/**
 * 落盘一张回执（幂等 + 不可改写）。
 *
 * @param {string} dataDir growth-data 根目录
 * @param {object} receipt kernel ErasureCompletionReceipt（调用方须已 parse 过）
 * @returns {{receipt_id:string, path:string, receipt_sha256:string, existing:boolean}}
 */
function writeReceipt(dataDir, receipt) {
  const parsed = B.ErasureCompletionReceiptSchema.parse(receipt);
  // 身份自洽：文件名 = 回执自身 id，不接受调用方另指路径
  const file = receiptFile(dataDir, parsed.id);
  const text = JSON.stringify(parsed, null, 2);
  if (fs.existsSync(file)) {
    // 重放：逐字节比对。不同内容同名 = 身份冲突，fail-closed（绝不覆盖既有治理事实）
    const prev = fs.readFileSync(file, 'utf8');
    if (prev !== text) {
      throw receiptError(
        'ERR_ERASURE_RECEIPT_CONFLICT',
        `回执 ${parsed.id} 已存在且内容不同：既有治理事实不可改写`,
      );
    }
    return {
      receipt_id: parsed.id,
      path: file,
      receipt_sha256: Efs.sha256Bytes(Buffer.from(text, 'utf8')),
      existing: true,
    };
  }
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口声明归属（erasure_artifacts 组）
  Gate.getDefaultPersistenceGate().writeAtomic(
      Gate.getTarget('erasure_artifacts'), file, text);  return {
    receipt_id: parsed.id,
    path: file,
    receipt_sha256: Efs.sha256Bytes(Buffer.from(text, 'utf8')),
    existing: false,
  };
}

/** 读取回执（不存在返回 null；损坏 fail-closed 抛错，不返回半个对象） */
function readReceipt(dataDir, receiptId) {
  const file = receiptFile(dataDir, receiptId);
  if (!fs.existsSync(file)) return null;
  let parsed;
  try {
    parsed = B.ErasureCompletionReceiptSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch (e) {
    throw receiptError('ERR_ERASURE_RECEIPT_CORRUPT', `回执 ${receiptId} 解析失败：${e.message}`);
  }
  if (parsed.id !== receiptId) {
    throw receiptError('ERR_ERASURE_RECEIPT_CORRUPT', '回执文件名与内容 id 不符');
  }
  return parsed;
}

/** 枚举全部回执 id（按字典序；损坏文件同样 fail-closed，不静默跳过） */
function listReceiptIds(dataDir) {
  const root = receiptsRoot(dataDir);
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((n) => n.endsWith('.json'))
    .map((n) => n.slice(0, -5))
    .sort();
}

module.exports = {
  RECEIPTS_DIR,
  writeReceipt,
  readReceipt,
  listReceiptIds,
  receiptFile,
  receiptsRoot,
};