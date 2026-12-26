/**
 * document-parse 单测（node 环境）。
 * 覆盖：扩展名路由与不支持格式、纯文本解码/BOM、RTF 剥离、Markdown 表格构造、xlsx 真实解析。
 * 说明：docx 走 DOMParser、pdf 走 Vite `?url` worker，均依赖浏览器/Electron 环境，
 *      由 Playwright 真实桌面冒烟覆盖，不在此 node 单测内。
 */
import { describe, it, expect } from 'vitest';
import * as XLSX from 'xlsx';
import {
  extractFileText,
  rtfToText,
  rowsToMarkdownTable,
  workbookToMarkdown,
  DocumentParseError,
  ACCEPTED_EXTENSIONS,
} from '../document-parse';

describe('document-parse 接受范围', () => {
  it('覆盖日常常见格式，且不含旧版 doc', () => {
    for (const ext of ['.docx', '.pdf', '.xlsx', '.xls', '.md', '.txt', '.html', '.rtf']) {
      expect(ACCEPTED_EXTENSIONS).toContain(ext);
    }
    expect(ACCEPTED_EXTENSIONS).not.toContain('.doc');
  });
});

describe('extractFileText 路由与错误', () => {
  it('旧版 .doc 抛 unsupported 并给出另存为引导', async () => {
    const f = new File(['binary'], 'old.doc', { type: 'application/msword' });
    await expect(extractFileText(f)).rejects.toMatchObject({ kind: 'unsupported' });
    try {
      await extractFileText(f);
    } catch (e) {
      expect(e instanceof DocumentParseError).toBe(true);
      expect((e as Error).message).toContain('.docx');
    }
  });

  it('未知扩展名抛 unsupported', async () => {
    const f = new File(['x'], 'weird.xyz');
    await expect(extractFileText(f)).rejects.toMatchObject({ kind: 'unsupported' });
  });

  it('txt 正常解码并去掉 UTF-8 BOM', async () => {
    const bom = '﻿';
    const f = new File([`${bom}你好世界`], 'note.txt', { type: 'text/plain' });
    const r = await extractFileText(f);
    expect(r.format).toBe('txt');
    expect(r.text).toBe('你好世界');
    expect(r.text.startsWith('﻿')).toBe(false);
  });
});

describe('rtfToText', () => {
  it('剥离控制字与花括号，\\par 转为换行', () => {
    const out = rtfToText('{\\rtf1\\ansi{\\fonttbl}Hello\\par World}');
    expect(out).toContain('Hello');
    expect(out).toContain('World');
    expect(out).toContain('\n');
    expect(out).not.toContain('\\rtf');
    expect(out).not.toContain('{');
    expect(out).not.toContain('}');
  });

  it('解码 \\u 码位为中文', () => {
    const out = rtfToText('\\u20320 ?\\u22909 ?');
    expect(out).toBe('你好');
  });
});

describe('rowsToMarkdownTable', () => {
  it('首行作表头 + 分隔行，跳全空行，转义竖线', () => {
    const md = rowsToMarkdownTable([
      ['姓名', '分数'],
      ['张三', '90'],
      ['', ''],
      ['李四|备注', '80'],
    ]);
    const lines = md.split('\n');
    expect(lines[0]).toBe('| 姓名 | 分数 |');
    expect(lines[1]).toBe('| --- | --- |');
    expect(lines).toContain('| 张三 | 90 |');
    expect(lines).toContain('| 李四\\|备注 | 80 |');
    // 全空行被剔除
    expect(lines.length).toBe(4);
  });

  it('空数据返回空串', () => {
    expect(rowsToMarkdownTable([])).toBe('');
    expect(rowsToMarkdownTable([['', ''], []])).toBe('');
  });
});

describe('workbookToMarkdown（真实 xlsx 往返）', () => {
  it('多工作表转 Markdown 表格，表名为二级标题', async () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['任务', '状态'],
      ['写周报', '进行中'],
      ['跑步', '完成'],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '本周计划');
    const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const file = new File([buf], 'plan.xlsx');

    const r = await workbookToMarkdown(file, 'xlsx');
    expect(r.format).toBe('xlsx');
    expect(r.text).toContain('## 本周计划');
    expect(r.text).toContain('| 任务 | 状态 |');
    expect(r.text).toContain('| 写周报 | 进行中 |');
    expect(r.note).toContain('1 个工作表');
  });
});
