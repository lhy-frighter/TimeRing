/**
 * document-intake 单测（node 环境）。
 *
 * 覆盖 S3 的核心承诺：两个出口共用同一套「扩展名 → 预检 → 解码 → 长度」判定，
 * 且大纲出口不会被 localStorage 的 5MB 预算误拦。
 * docx / pdf 依赖浏览器环境，由 Playwright 冒烟覆盖，不在此 node 单测内。
 */
import { describe, it, expect } from 'vitest';
import {
  intakeFile,
  intakeText,
  toSyllabusFormat,
  utf8Bytes,
  INTAKE_MAX_TEXT_BYTES,
} from '../document-intake';
import { FILE_BLOCK_BYTES } from '../../services/import-size-guard';

describe('toSyllabusFormat', () => {
  it('白名单内原样保留', () => {
    expect(toSyllabusFormat('md')).toBe('md');
    expect(toSyllabusFormat('markdown')).toBe('markdown');
    expect(toSyllabusFormat('txt')).toBe('txt');
    expect(toSyllabusFormat('text')).toBe('text');
  });

  it('容器格式一律收敛为 txt（renderer 已解码成纯文本）', () => {
    expect(toSyllabusFormat('docx')).toBe('txt');
    expect(toSyllabusFormat('pdf')).toBe('txt');
    expect(toSyllabusFormat('xlsx')).toBe('txt');
    expect(toSyllabusFormat('MD')).toBe('md');
  });
});

describe('utf8Bytes', () => {
  it('中文按 3 字节计，不被 length 低估', () => {
    expect(utf8Bytes('abc')).toBe(3);
    expect(utf8Bytes('中文')).toBe(6);
  });
});

describe('intakeFile 拒绝路径', () => {
  it('不支持的扩展名 → unsupported-extension，且提示里带文件名', async () => {
    const f = new File(['x'], 'a.pptx');
    const r = await intakeFile(f);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toBe('unsupported-extension');
      expect(r.message).toContain('a.pptx');
    }
  });

  it('超过 FILE_BLOCK_BYTES → too-large，且不解码', async () => {
    // 构造一个声明了超大 size 的 File 替代品：只要 size 够大就会在解析前被拦
    const huge = { name: 'huge.txt', size: FILE_BLOCK_BYTES + 1 } as unknown as File;
    const r = await intakeFile(huge);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('too-large');
  });

  it('空文本 → empty', async () => {
    const f = new File(['   \n  '], 'blank.txt', { type: 'text/plain' });
    const r = await intakeFile(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('empty');
  });
});

describe('intakeFile 成功路径', () => {
  it('txt 解码成功并带出 format / fileName / bytes', async () => {
    const f = new File(['第一周\n作业：读第三章\n截止 2026-03-01'], 'plan.txt', { type: 'text/plain' });
    const r = await intakeFile(f, { checkCapacity: false });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.format).toBe('txt');
      expect(r.fileName).toBe('plan.txt');
      expect(r.bytes).toBeGreaterThan(0);
      expect(r.text).toContain('作业');
    }
  });

  it('checkCapacity:false 时不做 localStorage 预算判定（大纲出口依赖这一点）', async () => {
    // 文本长度远超 5MB 的 localStorage 预算，但低于 32MB 的跨进程上限
    const big = 'a'.repeat(6 * 1024 * 1024);
    const f = new File([big], 'big.txt', { type: 'text/plain' });
    const withBudget = await intakeFile(f, { checkCapacity: true });
    const withoutBudget = await intakeFile(f, { checkCapacity: false });
    expect(withBudget.ok).toBe(false);
    expect(withoutBudget.ok).toBe(true);
  });
});

describe('intakeText', () => {
  it('空内容 → empty', () => {
    const r = intakeText('   ');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('empty');
  });

  it('成功时 trim 并记字符数为 bytes', () => {
    const r = intakeText('  作业：交报告  ', { checkCapacity: false });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.text).toBe('作业：交报告');
      expect(r.bytes).toBe('作业：交报告'.length);
      expect(r.format).toBe('txt');
    }
  });

  it('超过跨进程上限 → too-long', () => {
    const huge = 'a'.repeat(INTAKE_MAX_TEXT_BYTES + 1);
    const r = intakeText(huge, { checkCapacity: false });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe('too-long');
  });
});
