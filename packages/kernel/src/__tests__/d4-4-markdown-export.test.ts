/**
 * M3·D4-4 Markdown 导出序列化器。
 *
 * 契约见 docs/M4-D4-MARKDOWN-FORMAT.md。本文件逐条对应 §7 验收要点。
 */
import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import {
  buildMarkdownExport,
  buildObjectFile,
  MARKDOWN_FORMAT,
  MARKDOWN_FORMAT_VERSION,
} from '../export/markdown-export';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { randomUUID } from 'crypto';
import { EXPORT_FORMAT_VERSION } from '../schema/import-triple';

const GEN_AT = '2026-10-31T00:00:00.000Z';

function makeObj(type: string, extra: Record<string, unknown> = {}): AnyObject {
  const now = '2026-10-31T00:00:00.000Z';
  const base: Record<string, unknown> = {
    id: randomUUID(), type, status: 'active', tags: [], confidence: null,
    created_at: now, updated_at: now, source: 'user',
  };
  // 按类型补必需字段
  if (type === 'note' || type === 'document' || type === 'question' || type === 'event'
    || type === 'insight' || type === 'reflection' || type === 'derived_artifact') {
    base.content = '默认正文';
  }
  if (type === 'action' || type === 'goal') {
    base.title = '默认标题';
    base.description = '';
  }
  if (type === 'commitment') {
    base.content = '承诺正文';
  }
  if (type === 'value') {
    base.name = '价值名';
    base.description = '';
  }
  if (type === 'model') {
    base.dimension = '学习风格';
    base.content = '模型正文';
  }
  return AnyObjectSchema.parse({ ...base, ...extra }) as AnyObject;
}

function kernelWith(objs: AnyObject[]): Kernel {
  const s = new MemoryStorage();
  for (const o of objs) {
    s.insertObject(o);
    s.appendEvent(LedgerEventSchema.parse(
      createEvent('created', o.id, o.type as never, 'user', 'user', { object: o }),
    ));
  }
  return new Kernel({ storage: s });
}

function decode(files: Array<{ path: string; bytes: Buffer }>, path: string): string {
  const f = files.find((x) => x.path === path);
  if (!f) throw new Error('missing file: ' + path);
  return f.bytes.toString('utf8');
}

function parseJson(files: Array<{ path: string; bytes: Buffer }>, path: string): unknown {
  return JSON.parse(decode(files, path));
}

/** 从对象 md 中拆出 YAML 块与正文区 */
function splitObjectFile(text: string): { yaml: string; h1: string; body: string } {
  const m = text.match(/^---\n([\s\S]*?)\n---\n\n# (.*)\n\n([\s\S]*)$/);
  if (!m) throw new Error('对象文件结构不符合契约:\n' + text.slice(0, 400));
  return { yaml: m[1], h1: m[2], body: m[3].replace(/\n$/, '') };
}

describe('D4-4 目录与身份', () => {
  it('固定四个顶层项：index.md / manifest.json / governance.json / objects/',
    () => {
      const k = kernelWith([makeObj('note')]);
      const r = buildMarkdownExport(k.exportAll({ mode: 'portable' }) as never, { generatedAt: GEN_AT });
      const paths = r.files.map((f) => f.path);
      expect(paths).toContain('index.md');
      expect(paths).toContain('manifest.json');
      expect(paths).toContain('governance.json');
      expect(paths.some((p) => p.startsWith('objects/') && p.endsWith('.md'))).toBe(true);
      // 不应出现其他顶层项
      for (const p of paths) {
        const top = p.includes('/') ? p.split('/')[0] : p;
        expect(['index.md', 'manifest.json', 'governance.json', 'objects']).toContain(top);
      }
    });

  it('对象文件名只来自稳定 ID（非标题）', () => {
    const o = makeObj('note', { title: '恶意/标题\\带..路径', content: '正文' });
    const r = buildMarkdownExport(kernelWith([o]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    expect(r.files.some((f) => f.path === `objects/${o.id}.md`)).toBe(true);
    // 标题字符不得进入任何路径
    for (const f of r.files) {
      expect(f.path).not.toContain('恶意');
      expect(f.path).not.toContain('..');
    }
  });

  it('id 非严格 UUID ⇒ 跳过并记入 manifest.skipped，不用标题兜底', () => {
    const built = buildObjectFile({
      id: 'NOT-A-UUID', type: 'note', title: '正常标题', content: 'x',
    });
    expect(built.path).toBeNull();
    expect(built.skipped).toEqual({ object_id: 'NOT-A-UUID', reason: 'invalid_id' });
  });

  it('同名标题的两个对象不会互相覆盖（文件名只由 id 决定）', () => {
    const a = makeObj('note', { title: '完全相同的标题', content: 'A' });
    const b = makeObj('note', { title: '完全相同的标题', content: 'B' });
    const r = buildMarkdownExport(kernelWith([a, b]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const objFiles = r.files.filter((f) => f.path.startsWith('objects/'));
    expect(objFiles.length).toBe(2);
    expect(new Set(objFiles.map((f) => f.path)).size).toBe(2);
  });
});

describe('D4-4 字段映射（单一权威）', () => {
  it('note：id/type/status/tags 在 YAML，正文在正文区（note 无 title 字段）', () => {
    // 重要：NoteSchema 没有 title 字段，标题只能来自 content；
    // 而 content 在 portable 下被省略 ⇒ 绝不能拿它当 H1（会把省略正文泄漏到 index）
    const o = makeObj('note', { content: '这里是正文内容' });
    const r = buildMarkdownExport(kernelWith([o]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const { yaml, h1, body } = splitObjectFile(decode(r.files, `objects/${o.id}.md`));

    expect(yaml).toContain(`id: ${o.id}`);
    expect(yaml).toContain('type: note');
    expect(yaml).toContain('status: active');
    expect(yaml).toContain('tags: []');
    expect(yaml).toContain('body_state: present');
    // 标题不在 YAML（单一权威在 H1）
    expect(yaml).not.toMatch(/^title:/m);
    // 无 title ⇒ H1 用「类型显示名 · id 前 8 位」，不含任何正文内容
    expect(h1).toBe('笔记 · ' + o.id.slice(0, 8));
    expect(body).toBe('这里是正文内容');
  });

  it('空正文写固定占位并标 body_state: empty（与"字段缺失"可区分）', () => {
    const o = makeObj('action', { title: '空描述行动', description: '' });
    const r = buildMarkdownExport(kernelWith([o]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const { yaml, body } = splitObjectFile(decode(r.files, `objects/${o.id}.md`));
    expect(yaml).toContain('body_state: empty');
    expect(body).toBe('<!-- gp:empty -->');
  });

  it('正文恰为占位字面量时原样保留（body_state 本身消歧，无需转义层）', () => {
    const o = makeObj('note', { content: '<!-- gp:empty -->' });
    const b = buildObjectFile(o);
    const { yaml, body } = splitObjectFile(b.bytes!.toString('utf8'));
    // body_state=present 下正文是字面原文；EMPTY_LITERAL_ESCAPE 转义层已删除——
    // 它不对称：正文恰为转义形式时会被导入器错误改写（D4-4/5 hardening 修复）
    expect(yaml).toContain('body_state: present');
    expect(body).toBe('<!-- gp:empty -->');
  });

  it('message 的 content 照常写入（portable 省略的是事件体，不是对象 content）', () => {
    const secret = '这是消息正文唯一权威副本';
    const built = buildObjectFile({
      id: randomUUID(), type: 'message', status: 'active', tags: [], confidence: null,
      created_at: GEN_AT, updated_at: GEN_AT, source: 'user', content: secret,
    } as never);
    const text = built.bytes!.toString('utf8');
    // 复核裁定：旧版排除 message 正文导致真实对话库的 Markdown 包无法恢复
    expect(text).toContain(secret);
    const { yaml, body } = splitObjectFile(text);
    expect(yaml).toContain('body_state: present');
    expect(body).toBe(secret);
  });

  it('context_input 的 content 照常写入', () => {
    const secret = '用户原话权威副本';
    const built = buildObjectFile({
      id: randomUUID(), type: 'context_input', status: 'active', tags: [], confidence: null,
      created_at: GEN_AT, updated_at: GEN_AT, source: 'user', content: secret,
    } as never);
    const { yaml, body } = splitObjectFile(built.bytes!.toString('utf8'));
    expect(yaml).toContain('body_state: present');
    expect(body).toBe(secret);
  });

  it('对象型字段（provenance）以 JSON 内联保留类型，不字符串化', () => {
    const provenance = { model: 'test-model', sent: true, refs: ['a'] };
    const built = buildObjectFile({
      id: randomUUID(), type: 'message', status: 'active', tags: [], confidence: null,
      created_at: GEN_AT, updated_at: GEN_AT, source: 'user',
      content: '正文', provenance,
    } as never);
    const { yaml } = splitObjectFile(built.bytes!.toString('utf8'));
    // JSON 内联不加 YAML 引号 ⇒ 解析侧 JSON.parse 还原对象类型
    expect(yaml).toContain('"model":"test-model"');
    expect(yaml).not.toMatch(/^ {2}provenance: "/m);
  });

  it('引用类字段收进 YAML refs，其余进 meta', () => {
    const o = makeObj('action', {
      title: '有引用的行动', description: 'd',
      why_ref_ids: ['11111111-1111-4111-8111-111111111111'],
      parent_goal_id: '22222222-2222-4222-8222-222222222222',
    });
    const built = buildObjectFile(o);
    const { yaml } = splitObjectFile(built.bytes!.toString('utf8'));
    expect(yaml).toContain('refs:');
    expect(yaml).toContain('why_ref_ids');
    expect(yaml).toContain('parent_goal_id');
  });
});

describe('D4-4 恶意标题与正文', () => {
  const nasty = [
    { name: '路径字符', title: '../../etc/passwd', body: 'x' },
    { name: '换行', title: '第一行\n第二行', body: 'x' },
    { name: 'YAML 分隔符', title: '---\ntitle: 伪造', body: 'x' },
    { name: 'Markdown 片段', title: '# 假标题 [链接](http://x)', body: 'x' },
    { name: 'HTML 片段', title: '<script>alert(1)</script>', body: '<img src=x onerror=1>' },
    { name: '冒号引号', title: 'a: b "c" \'d\'', body: 'x' },
    { name: '前导空格', title: '  前后带空格  ', body: 'x' },
  ];

  it('各类恶意标题都不破坏文件结构，且标题无损可还原', () => {
    for (const c of nasty) {
      // 用 action（有 title 字段）验证标题处理；note 无 title，见下一条专门用例
      const o = makeObj('action', { title: c.title, description: c.body });
      const built = buildObjectFile(o);
      expect(built.path, c.name).toBe(`objects/${o.id}.md`);
      const text = built.bytes!.toString('utf8');
      // 结构必须能被契约正则解析
      const parsed = splitObjectFile(text);
      // H1 是单行（换行被折成空格）
      expect(parsed.h1, c.name).not.toContain('\n');
      // 标题原文无损保存在 title_raw（若与 H1 不同）
      const h1Normalized = c.title.replace(/[\r\n]+/g, ' ').replace(/\s+$/, '');
      if (h1Normalized !== c.title) {
        expect(parsed.yaml, c.name).toContain('title_raw');
      }
    }
  });

  it('正文含 HTML/Markdown 原样保留，不改写', () => {
    const body = '<b>粗</b> 与 [链接](x) 与 *星号*\n第二行';
    const o = makeObj('note', { content: body });
    const built = buildObjectFile(o);
    const parsed = splitObjectFile(built.bytes!.toString('utf8'));
    expect(parsed.body).toBe(body);
  });

  it('正文含 --- 行不产生歧义（正文区到文件末）', () => {
    const body = '前\n---\n后';
    const o = makeObj('note', { content: body });
    const built = buildObjectFile(o);
    const parsed = splitObjectFile(built.bytes!.toString('utf8'));
    expect(parsed.body).toBe(body);
  });

  it('正文保留 CRLF 原样（不做 CRLF→LF 转换——那会改变原值）', () => {
    const o = makeObj('note', { content: 'a\r\nb\rc' });
    const built = buildObjectFile(o);
    const parsed = splitObjectFile(built.bytes!.toString('utf8'));
    expect(parsed.body).toBe('a\r\nb\rc');
  });

  it('title 为空串：title_state=empty，H1 用兜底标识（不覆盖空串原值）', () => {
    const o = makeObj('action', { title: '', description: 'd' });
    const b = buildObjectFile(o);
    const { yaml, h1 } = splitObjectFile(b.bytes!.toString('utf8'));
    expect(yaml).toContain('title_state: empty');
    expect(h1).toBe('行动 · ' + o.id.slice(0, 8));
  });

  it('value 的正文字段是 description、model 是 content（按真实 Schema 核实）', () => {
    const v = makeObj('value', { name: '价值名', description: '价值描述' });
    const parsedV = splitObjectFile(buildObjectFile(v).bytes!.toString('utf8'));
    expect(parsedV.body).toBe('价值描述');
    const m = makeObj('model', { dimension: '学习风格', content: '模型内容' });
    const parsedM = splitObjectFile(buildObjectFile(m).bytes!.toString('utf8'));
    expect(parsedM.body).toBe('模型内容');
  });
});

describe('D4-4 确定性', () => {
  it('同一包两次转换逐字节相同（除显式 generatedAt）', () => {
    const objs = [makeObj('note', { title: 'B' }), makeObj('note', { title: 'A' }),
      makeObj('action', { title: 'C', description: 'd' })];
    const pkg = kernelWith(objs).exportAll({ mode: 'portable' });
    const a = buildMarkdownExport(pkg as never, { generatedAt: GEN_AT });
    const b = buildMarkdownExport(pkg as never, { generatedAt: GEN_AT });
    expect(a.files.map((f) => f.path)).toEqual(b.files.map((f) => f.path));
    for (let i = 0; i < a.files.length; i += 1) {
      expect(a.files[i].sha256, a.files[i].path).toBe(b.files[i].sha256);
    }
  });

  it('对象输入顺序不影响输出（处理前按 id 排序）', () => {
    const o1 = makeObj('note', { title: 'one' });
    const o2 = makeObj('note', { title: 'two' });
    const pkgA = kernelWith([o1, o2]).exportAll({ mode: 'portable' });
    const pkgB = kernelWith([o2, o1]).exportAll({ mode: 'portable' });
    const a = buildMarkdownExport(pkgA as never, { generatedAt: GEN_AT });
    const b = buildMarkdownExport(pkgB as never, { generatedAt: GEN_AT });
    const aObj = a.files.filter((f) => f.path.startsWith('objects/')).map((f) => f.path);
    const bObj = b.files.filter((f) => f.path.startsWith('objects/')).map((f) => f.path);
    expect(aObj).toEqual(bObj);
  });
});

describe('D4-4 清单与摘要', () => {
  it('文件数 = counts.objects + 3（index/manifest/governance）', () => {
    const objs = [makeObj('note'), makeObj('note'), makeObj('action', { title: 't', description: 'd' })];
    const r = buildMarkdownExport(kernelWith(objs).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    expect(r.files.length).toBe(r.counts.objects + 3);
  });

  it('manifest 的 files 与实体文件一一对应（path/bytes/sha256 自洽）', () => {
    const objs = [makeObj('note', { content: '正文' }), makeObj('action', { title: 'v', description: 's' })];
    const r = buildMarkdownExport(kernelWith(objs).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const manifest = parseJson(r.files as never, 'manifest.json') as {
      files: Array<{ path: string; bytes: number; sha256: string }>;
      counts: { objects: number };
    };
    // manifest 自身不在清单里（避免自引用）
    const listed = manifest.files.map((f) => f.path);
    expect(listed).not.toContain('manifest.json');
    const actual = r.files.filter((f) => f.path !== 'manifest.json').map((f) => f.path);
    expect(listed.slice().sort()).toEqual(actual.slice().sort());

    for (const entry of manifest.files) {
      const f = r.files.find((x) => x.path === entry.path)!;
      expect(f).toBeTruthy();
      expect(f.bytes.length).toBe(entry.bytes);
      const digest = 'sha256:' + createHash('sha256').update(f.bytes).digest('hex');
      expect(digest).toBe(entry.sha256);
    }
    expect(manifest.counts.objects).toBe(objs.length);
  });

  it('manifest 记录格式版本/模式/来源版本，并诚实标注摘要语义', () => {
    const k = kernelWith([makeObj('note')]);
    const r = buildMarkdownExport(k.exportAll({ mode: 'portable' }) as never, { generatedAt: GEN_AT });
    const m = parseJson(r.files as never, 'manifest.json') as Record<string, unknown>;
    expect(m.format).toBe(MARKDOWN_FORMAT);
    expect(m.format_version).toBe(MARKDOWN_FORMAT_VERSION);
    expect(m.export_mode).toBe('portable');
    expect(m.source_schema_version).toBe(4);
    expect(m.source_export_format_version).toBe(EXPORT_FORMAT_VERSION);
    expect(String(m.integrity_note)).toContain('不代表文件可信');
  });

  it('v1 明确记录附件不支持（不下载外链、不扫本地路径）', () => {
    const k = kernelWith([makeObj('note')]);
    const r = buildMarkdownExport(k.exportAll({ mode: 'portable' }) as never, { generatedAt: GEN_AT });
    const m = parseJson(r.files as never, 'manifest.json') as {
      attachments: { supported: boolean; reason: string };
    };
    expect(m.attachments.supported).toBe(false);
    expect(m.attachments.reason).toBe('no_package_resources');
  });

  it('对象 ID 在文件名、YAML、manifest 三处一致', () => {
    const o = makeObj('note');
    const r = buildMarkdownExport(kernelWith([o]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const objFile = r.files.find((f) => f.path.startsWith('objects/'))!;
    expect(objFile.path).toBe(`objects/${o.id}.md`);
    const { yaml } = splitObjectFile(objFile.bytes.toString('utf8'));
    expect(yaml).toContain(`id: ${o.id}`);
    const m = parseJson(r.files as never, 'manifest.json') as {
      files: Array<{ path: string; object_id?: string }>;
    };
    const entry = m.files.find((f) => f.path === objFile.path)!;
    expect(entry.object_id).toBe(o.id);
  });
});

describe('D4-4 不扩大泄漏面（portable 省略的正文不得出现在 Markdown）', () => {
  /**
   * 术语澄清（实测确认）：
   *  - portable 省略的是**事件内容体**（event_triples.bodies 里的 present 正文）；
   *  - 对象记录（growth_records）本身仍携带 content 等字段，这是 portable 的既定义务。
   * 因此"不泄漏"的准确含义是：**包里没有的东西，Markdown 里也不能凭空出现**。
   * 判据：Markdown 的每个输出文件都不得包含"仅存在于事件体、被 portable 省略"的文本。
   */
  it('被 portable 省略的事件正文不出现在任何输出文件', () => {
    // 构造：事件体里带一段只存在于正文、不在对象记录里的哨兵文本
    const o = makeObj('note', { content: '对象记录里的正文（portable 会携带）' });
    const k = kernelWith([o]);
    const pkg = k.exportAll({ mode: 'portable' }) as unknown as Record<string, unknown>;
    const et = pkg.event_triples as { bodies: Array<Record<string, unknown>> };
    const OMITTED_SENTINEL = 'OMITTED-BODY-SENTINEL-' + randomUUID();
    // 该哨兵只出现在"被省略的事件体"语境里（模拟 present 体被省略后的占位）
    et.bodies = [{
      body_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      body_status: 'omitted_by_export',
      payload: null, content_sha256: null,
      _probe_omitted: OMITTED_SENTINEL,
    }];
    // 前提：包里确实存在这段被省略内容标记
    expect(JSON.stringify(pkg)).toContain(OMITTED_SENTINEL);

    const r = buildMarkdownExport(pkg, { generatedAt: GEN_AT });
    // governance.json 会带 bodies（含占位形状事实），但对象文件与 index 不得出现
    for (const f of r.files) {
      if (f.path === 'governance.json') continue; // 结构事实，允许
      expect(f.bytes.toString('utf8'), f.path).not.toContain(OMITTED_SENTINEL);
    }
  });

  it('index.md 不携带任何对象正文（标题不派生自正文）', () => {
    const secret = 'INDEX-LEAK-CHECK-' + randomUUID();
    const o = makeObj('note', { content: secret });
    const pkg = kernelWith([o]).exportAll({ mode: 'portable' });
    const r = buildMarkdownExport(pkg as never, { generatedAt: GEN_AT });
    const index = decode(r.files, 'index.md');
    expect(index).not.toContain(secret);
  });

  it('拒绝 full_audit（v1 契约只有 portable）', () => {
    const k = kernelWith([makeObj('note')]);
    expect(() => buildMarkdownExport(
      k.exportAll({ mode: 'full_audit' }) as never, { generatedAt: GEN_AT },
    )).toThrow(/ERR_EXPORT_FULL_AUDIT_UNSUPPORTED/);
  });
});

describe('D4-4 三态不混同', () => {
  it('redacted 墓碑与 omitted 占位在 governance.json 中各保留原状态', () => {
    const o = makeObj('note', { content: '将被擦' });
    const k = kernelWith([o]);
    const pkg = k.exportAll({ mode: 'portable' }) as unknown as Record<string, unknown>;
    const et = pkg.event_triples as { bodies: Array<Record<string, unknown>> };
    // 构造两种状态：一条 redacted 墓碑 + 一条 omitted 占位
    et.bodies = [
      {
        body_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        body_status: 'redacted',
        payload: null, content_sha256: null, redacted_at: GEN_AT,
      },
      {
        body_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        body_status: 'omitted_by_export',
        payload: null, content_sha256: null,
      },
    ];
    const r = buildMarkdownExport(pkg, { generatedAt: GEN_AT });
    const gov = parseJson(r.files as never, 'governance.json') as {
      event_triples: { bodies: Array<{ body_id: string; body_status: string }> };
    };
    const statuses = gov.event_triples.bodies.map((b) => b.body_status).sort();
    expect(statuses).toEqual(['omitted_by_export', 'redacted']);
    // 两者都有 body_id，不是"都输出成空白"
    for (const b of gov.event_triples.bodies) expect(b.body_id).toBeTruthy();
  });
});

describe('D4-4 index.md 导航', () => {
  it('按类型分组，链接指向 objects/<id>.md，标签用显示标题', () => {
    // note 无 title 字段 ⇒ 用类型名+id 前缀；action 有 title ⇒ 用标题
    const a = makeObj('note');
    const b = makeObj('action', { title: '行动乙', description: 'd' });
    const r = buildMarkdownExport(kernelWith([a, b]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const index = decode(r.files, 'index.md');
    expect(index).toContain(`objects/${a.id}.md`);
    expect(index).toContain(`objects/${b.id}.md`);
    expect(index).toContain('笔记 · ' + a.id.slice(0, 8));
    expect(index).toContain('行动乙');
    expect(index).toContain('笔记');
    expect(index).toContain('行动');
    // 链接到清单与治理文件
    expect(index).toContain('manifest.json');
    expect(index).toContain('governance.json');
  });

  it('标题含 ] 与 [ 时链接标签被转义，不破坏链接语法', () => {
    const o = makeObj('action', { title: '带]括号[的标题', description: 'd' });
    const r = buildMarkdownExport(kernelWith([o]).exportAll({ mode: 'portable' }) as never,
      { generatedAt: GEN_AT });
    const index = decode(r.files, 'index.md');
    // 标签里必须出现转义后的括号
    expect(index).toContain('\\]');
    expect(index).toContain('\\[');
  });
});
