/**
 * import-size-guard 单测 — 两阶段预检的阈值边界与可操作提示。
 */
import { describe, it, expect } from 'vitest';
import {
  STORAGE_BUDGET_BYTES,
  STORAGE_RESERVE_BYTES,
  FILE_BLOCK_BYTES,
  FILE_WARN_BYTES,
  DOC_RECORD_OVERHEAD_BYTES,
  formatBytes,
  estimateStoredBytes,
  preParseFileCheck,
  postParseCheck,
} from '../import-size-guard';

describe('formatBytes', () => {
  it('B / KB / MB 分档', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.00 MB');
  });
});

describe('estimateStoredBytes', () => {
  it('按 UTF-16 每字符 2 字节并加固定开销', () => {
    expect(estimateStoredBytes(0)).toBe(DOC_RECORD_OVERHEAD_BYTES);
    expect(estimateStoredBytes(100)).toBe(200 + DOC_RECORD_OVERHEAD_BYTES);
  });
});

describe('preParseFileCheck（解析前按原始字节）', () => {
  it('小文件 ok', () => {
    expect(preParseFileCheck(1024 * 1024, 'a.pdf').level).toBe('ok');
  });
  it('恰好低于软提醒线为 ok、达到软提醒线为 warn', () => {
    expect(preParseFileCheck(FILE_WARN_BYTES - 1).level).toBe('ok');
    const warn = preParseFileCheck(FILE_WARN_BYTES, 'big.pdf');
    expect(warn.level).toBe('warn');
    expect(warn.message).toContain('big.pdf');
  });
  it('介于软/硬之间为 warn（二进制大不等于文本多，允许继续）', () => {
    expect(preParseFileCheck(5 * 1024 * 1024).level).toBe('warn');
  });
  it('达到硬上限为 block 且给出可操作建议', () => {
    const block = preParseFileCheck(FILE_BLOCK_BYTES, 'huge.pdf');
    expect(block.level).toBe('block');
    expect(block.message).toContain('粘贴文本');
  });
  it('非法入参安全降级为 ok', () => {
    expect(preParseFileCheck(-1).level).toBe('ok');
    expect(preParseFileCheck(Number.NaN).level).toBe('ok');
  });
});

describe('postParseCheck（解析后按文本长度+已用量）', () => {
  it('占用很小为 ok 并回填估算字节', () => {
    const v = postParseCheck(1000, 0);
    expect(v.level).toBe('ok');
    expect(v.estimatedBytes).toBe(estimateStoredBytes(1000));
  });

  it('零已用、文本落在[软线,预算)区间为 warn', () => {
    // est = len*2+overhead，需落在 [4MiB,5MiB)
    const len = 2_100_000;
    const est = estimateStoredBytes(len);
    expect(est).toBeGreaterThanOrEqual(STORAGE_BUDGET_BYTES - STORAGE_RESERVE_BYTES);
    expect(est).toBeLessThan(STORAGE_BUDGET_BYTES);
    expect(postParseCheck(len, 0).level).toBe('warn');
  });

  it('零已用、单文档即超预算为 block', () => {
    const len = 2_700_000;
    expect(estimateStoredBytes(len)).toBeGreaterThanOrEqual(STORAGE_BUDGET_BYTES);
    const v = postParseCheck(len, 0);
    expect(v.level).toBe('block');
    expect(v.message).toContain('超过本地存储上限');
  });

  it('已有数据逼近预算时，小文本也 block（注入已用量，不依赖真实 localStorage）', () => {
    const usage = STORAGE_BUDGET_BYTES - 4096;
    expect(postParseCheck(100, usage).level).toBe('block');
  });

  it('已有数据越过软线但合计未到预算为 warn', () => {
    const usage = STORAGE_BUDGET_BYTES - STORAGE_RESERVE_BYTES; // 恰在 4MiB 软线
    const v = postParseCheck(100, usage);
    expect(v.level).toBe('warn');
    expect(usage + estimateStoredBytes(100)).toBeLessThan(STORAGE_BUDGET_BYTES);
  });

  it('负长度按 0 处理不报错', () => {
    expect(postParseCheck(-5, 0).level).toBe('ok');
  });
});
