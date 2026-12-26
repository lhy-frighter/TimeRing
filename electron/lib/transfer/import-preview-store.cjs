'use strict';
/**
 * D4-1：导入预览记录存储（主进程内存，进程内唯一）。
 *
 * 职责边界：
 *  - 只保存**主进程已校验**的预览记录，renderer 只能拿到摘要投影 + 不透明 preview_id；
 *  - 记录里可以放已解析的包内容（供下一片"确认导入"消费同一份已校验内容），
 *    但**永不**经 IPC 下发；
 *  - 限数量 + 限有效期 + 绑定窗口身份与目标库身份，任一不符即失效。
 *
 * 为什么必须绑定目标库身份（profile / lineage）：
 * 用户裁决要求"目标库变化也必须重新校验；文件不变不代表导入仍然安全"。
 * 若预览时目标库是 A、执行时切到了 B，同一份字节的校验结论可能完全不同
 * （冲突/擦除状态/幂等跳过都依赖目标库现状）。因此记录里冻结当时的库身份，
 * 执行前必须比对；不一致即拒绝并要求重新预览。
 */

/** 预览记录默认上限 */
const DEFAULT_MAX_ENTRIES = 4;
/** 预览记录默认有效期（毫秒）；足够完成"看预览→点确认"，又不会长期滞留 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/**
 * @param {object} opts
 * @param {number} [opts.maxEntries]
 * @param {number} [opts.ttlMs]
 * @param {() => number} [opts.now]  注入时钟（便于测试，不依赖真实时间流逝）
 * @param {() => string} [opts.randomId]
 */
function createImportPreviewStore(opts = {}) {
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0
    ? opts.maxEntries : DEFAULT_MAX_ENTRIES;
  const ttlMs = Number.isInteger(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : DEFAULT_TTL_MS;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const randomId = typeof opts.randomId === 'function'
    ? opts.randomId
    : () => require('crypto').randomUUID();

  /** @type {Map<string, object>} 按插入顺序；超限时淘汰最旧 */
  const entries = new Map();

  /** 惰性清理过期项（每次访问都跑，保证不会返回已过期记录） */
  function sweep() {
    const t = now();
    for (const [id, rec] of entries) {
      if (!rec || t - rec.createdAt >= rec.ttlMs) entries.delete(id);
    }
  }

  return {
    /**
     * 保存一条预览记录。
     * @param {object} record 记录体（含 byteSha256 / byteLength / formatVersion /
     *   targetIdentity / webContentsId / parsed / preview / conflictPolicy）
     * @returns {string} 不透明 preview_id
     */
    put(record) {
      sweep();
      // 数量上限：淘汰最旧（Map 保持插入顺序）
      while (entries.size >= maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
      let id = randomId();
      // 极端情况下 randomId 撞号：重试有限次（定长避免死循环）
      for (let i = 0; i < 8 && entries.has(id); i += 1) id = randomId();
      entries.set(id, Object.assign({}, record, { createdAt: now(), ttlMs }));
      return id;
    },

    /**
     * 取出并**不删除**记录（下一片确认导入时才消费；本片只读）。
     * @returns {object|null} 过期/不存在返回 null
     */
    get(id) {
      sweep();
      if (typeof id !== 'string' || !id) return null;
      return entries.get(id) || null;
    },

    /** 消费（删除）记录：下一片"确认导入"成功后调用，保证同一预览只能用一次 */
    consume(id) {
      sweep();
      if (typeof id !== 'string' || !id) return null;
      const rec = entries.get(id);
      if (!rec) return null;
      entries.delete(id);
      return rec;
    },

    /** 作废指定记录（窗口关闭、profile 切换等） */
    revoke(id) {
      if (typeof id !== 'string' || !id) return false;
      return entries.delete(id);
    },

    /**
     * 按条件批量作废：窗口关闭、目标库身份变化时使用。
     * @param {(rec: object) => boolean} predicate
     * @returns {number} 作废数量
     */
    revokeWhere(predicate) {
      let n = 0;
      for (const [id, rec] of entries) {
        let hit = false;
        try { hit = predicate(rec) === true; } catch { hit = false; }
        if (hit) { entries.delete(id); n += 1; }
      }
      return n;
    },

    /** 清空（进程重启/会话切换） */
    clear() {
      entries.clear();
    },

    /** 诊断用：当前有效条数（已清理过期项） */
    size() {
      sweep();
      return entries.size;
    },
  };
}

module.exports = {
  createImportPreviewStore,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
};
