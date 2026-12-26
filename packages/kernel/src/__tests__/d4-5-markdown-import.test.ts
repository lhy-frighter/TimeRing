/**
 * M3·D4-5 Markdown 导入解析与往返一致（D4-4/5 hardening 强化版）。
 *
 * 核心命题与判据（复核裁定后收紧）：
 *  ① **字段保真**：导出→解析后，对象的每个字段保持存在性、类型与原值
 *     （此前 content 丢失、title 空串被改写、provenance 字符串化、CRLF 被转换
 *     都是实测发生过的缺陷）；
 *  ② **完整语义比对**：「JSON 包直接导入」与「Markdown 导出→读回→重建包导入」
 *     两个目标库的**全部持久状态**逐项 deepEqual——只比数量不构成往返证明；
 *  ③ 解析器不猜、不兜底：重复键、未知字段、状态矛盾、损坏转义、清单缺项
 *     全部拒绝。
 */
import { describe, it, expect } from 'vitest';
import {
  parseObjectFile, parseManifest, parseGovernance, parseYamlSubset, sha256Of,
} from '../export/markdown-import';
import { buildMarkdownExport, buildObjectFile } from '../export/markdown-export';
import {
  encodeYamlScalarString, encodeYamlQuoted, needsYamlQuoting,
  unescapeYamlQuotedBody,
} from '../export/markdown-format';
import { MemoryStorage } from '../storage/memory-storage';
import { Kernel } from '../kernel';
import { createEvent, LedgerEventSchema } from '../schema/events';
import { AnyObjectSchema, type AnyObject } from '../schema/objects';
import { isWorkspaceRecordType, isGovernanceRecordType } from '../schema/domains';
import { randomUUID } from 'crypto';
import { createRequire } from 'module';
import { join } from 'path';
import {
  mkdtempSync, rmSync, mkdirSync, writeFileSync, readdirSync,
} from 'fs';
import { tmpdir } from 'os';
import { REPO_ROOT } from './repo-root';

const GEN_AT = '2026-10-31T00:00:00.000Z';
const nodeRequire = createRequire(import.meta.url);
const mdReader = nodeRequire(
  join(REPO_ROOT, 'electron', 'lib', 'transfer', 'markdown-import-reader.cjs'),
) as {
  snapshotDirectory: (dir: string) =>
    | { ok: true; snapshot: { files: Map<string, Buffer>; actualPaths: string[] } }
    | { ok: false; code: string; message: string };
  parseSnapshot: (
    snapshot: { files: Map<string, Buffer>; actualPaths: string[] },
    parser: Record<string, unknown>,
    partitioner: Record<string, unknown>,
  ) => { ok: true; pkg: Record<string, unknown>; sourceDigest: string; stats: unknown }
    | { ok: false; code: string; message: string };
  makePartitioner: (
    isWorkspace: (t: string) => boolean,
    isGovernance: (t: string) => boolean,
  ) => Record<string, unknown> | null;
};
// 从 kernel 直接取域归属判定（与 reader 在 main.cjs 里拿到的同一来源）
const PARTITIONER = mdReader.makePartitioner(isWorkspaceRecordType, isGovernanceRecordType)!;
const PARSER = {
  parseObjectFile,
  parseManifest,
  parseGovernance,
  isSafeExportPath: (p: unknown) =>
    (p === 'index.md' || p === 'manifest.json' || p === 'governance.json'
      || /^objects\/[0-9a-f-]{36}\.md$/.test(String(p))),
};

type Built = ReturnType<typeof buildMarkdownExport>;
function fileOf(b: Built, path: string): string {
  const f = b.files.find((x) => x.path === path);
  if (!f) throw new Error('missing ' + path);
  return f.bytes.toString('utf8');
}

function makeObj(type: string, extra: Record<string, unknown> = {}): AnyObject {
  const now = '2026-10-31T00:00:00.000Z';
  const base: Record<string, unknown> = {
    id: randomUUID(), type, status: 'active', tags: [], confidence: null,
    created_at: now, updated_at: now, source: 'user',
  };
  if (['note', 'question', 'insight', 'derived_artifact'].includes(type)) {
    base.content = '正文';
  }
  if (type === 'derived_artifact') {
    // DerivedArtifactSchema 必填：artifact_type + generated_at
    base.artifact_type = 'summary';
    base.generated_at = now;
  }
  if (type === 'reflection') base.content = '反思正文';
  if (type === 'document') { base.title = '文档标题'; base.content = '文档正文'; }
  if (['event', 'action', 'goal'].includes(type)) { base.title = '标题'; base.description = ''; }
  if (type === 'commitment') base.content = '承诺正文';
  if (type === 'value') { base.name = '价值名'; base.description = ''; }
  if (type === 'model') { base.dimension = '学习风格'; base.content = '模型正文'; }
  return AnyObjectSchema.parse({ ...base, ...extra }) as AnyObject;
}

function makeMessage(content: string, extra: Record<string, unknown> = {}): AnyObject {
  return AnyObjectSchema.parse({
    id: randomUUID(), type: 'message', status: 'active', tags: [], confidence: null,
    created_at: GEN_AT, updated_at: GEN_AT, source: 'user',
    thread_id: randomUUID(), role: 'user',
    provenance: { source: 'user', provider: null, model: null },
    content,
    content_fingerprint: 'fp00000001',
    ...extra,
  }) as AnyObject;
}

function kernelWith(objs: AnyObject[]): Kernel {
  const s = new MemoryStorage();
  for (const o of objs) {
    s.insertObject(o);
    // created payload 按对象类型走专用登记 Schema（strict，不含 object）
    const payload: Record<string, unknown> = { object: o };
    if (o.type === 'message') {
      delete payload.object;
      payload.thread_id = (o as { thread_id?: string }).thread_id;
      payload.role = (o as { role?: string }).role;
      payload.provenance = (o as { provenance?: unknown }).provenance ?? { source: 'user', provider: null, model: null };
      payload.turn_id = null;
      payload.reply_to = null;
      payload.context_used_ref = null;
    }
    if (o.type === 'context_input') {
      delete payload.object;
      payload.scope_ref = (o as { scope_ref?: string }).scope_ref ?? 'global_workspace';
      payload.origin = (o as { origin?: string }).origin ?? 'user_statement';
      payload.status = 'active';
      payload.memory_policy = 'temporary';
      payload.effective_sensitivity = (o as { effective_sensitivity?: string }).effective_sensitivity ?? 'personal';
      payload.data_categories = ['dialogue_raw'];
      payload.is_current = false;
      payload.reference_kind = 'verbatim';
      payload.source_ref = null;
      payload.is_ai_candidate = false;
    }
    s.appendEvent(LedgerEventSchema.parse(
      createEvent('created', o.id, o.type as never, 'user', 'user', payload),
    ));
  }
  return new Kernel({ storage: s });
}

function built(objs: AnyObject[]) {
  const pkg = kernelWith(objs).exportAll({ mode: 'portable' });
  return { pkg: pkg as unknown as Record<string, unknown>, md: buildMarkdownExport(pkg as never, { generatedAt: GEN_AT }) };
}

/** 从 Markdown 文件集（经 reader 快照链路）重建等价包 */
function rebuildPkgFromMarkdown(md: Built): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'gp-d45-'));
  try {
    for (const f of md.files) {
      const abs = join(dir, f.path);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, f.bytes);
    }
    const snap = mdReader.snapshotDirectory(dir);
    expect(snap.ok, '快照应成功').toBe(true);
    if (!snap.ok) throw new Error('snapshot failed');
    const parsed = mdReader.parseSnapshot(snap.snapshot, PARSER, PARTITIONER);
    expect(parsed.ok, '解析应成功').toBe(true);
    if (!parsed.ok) throw new Error('parse failed');
    return parsed.pkg;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/* ══════════ A. 编解码对称性（修复要求 1/2 的根基） ══════════ */

describe('D4-5h YAML 字符串编解码对称性', () => {
  const samples = [
    '普通中文',
    'C:\\new',                       // 复现过改写的样本
    'C:\\new\\test\\path',
    '行1\n行2',
    '回车\r\n混\r合',
    '含 "双引号" 与 \'单引号\'',
    '制表\t符',
    '尾随空格 ',
    ' 前导空格',
    '---\n伪装分隔',
    '# 注释样式',
    'a: b',
    '<!-- gp:empty -->',
    '<!-- gp:empty-literal -->',
    '[链接](http://x)',
    '',
    'true',
    '123',
    '2026-10-31',
    '{"像":"JSON"}',
    '\u0007响铃\u001bEsc\u007fDEL',
  ];

  it('引号形式：decode(encode(s)) === s 对全部样本成立', () => {
    for (const s of samples) {
      const encoded = encodeYamlScalarString(s);
      // 走解析器的标量入口（与真实读取路径一致）
      const r = parseYamlSubset('k: ' + encoded, 'x');
      expect(r.ok, JSON.stringify(s) + ' => ' + encoded).toBe(true);
      if (r.ok) expect(r.value.k, JSON.stringify(s)).toBe(s);
    }
  });

  it('裸写/引号判定：形如数字/布尔/日期的字符串必须加引号', () => {
    for (const s of ['true', '123', '1.5', '2026-10-31', 'null']) {
      expect(needsYamlQuoting(s), s).toBe(true);
    }
    expect(needsYamlQuoting('普通文本')).toBe(false);
    expect(needsYamlQuoting('11111111-1111-4111-8111-111111111111')).toBe(false);
  });

  it('反斜杠单遍转义：C:\\new 不再被改写成换行（回归锚定）', () => {
    const encoded = encodeYamlQuoted('C:\\new');
    expect(encoded).toBe('"C:\\\\new"');
    expect(unescapeYamlQuotedBody('C:\\\\new')).toBe('C:\\new');
    // 旧实现的串联 replace 会把 \\n 错误变 \n —— 明确断言不再发生
    expect(unescapeYamlQuotedBody('C:\\\\new')).not.toBe('C:\new');
  });

  it('损坏转义 ⇒ 拒绝而非猜测', () => {
    expect(unescapeYamlQuotedBody('bad\\qescape')).toBeNull();
    expect(unescapeYamlQuotedBody('tail\\')).toBeNull();
    expect(unescapeYamlQuotedBody('\\u00zz')).toBeNull();
  });
});

describe('D4-5h YAML 重复键与结构', () => {
  it('顶层重复键 ⇒ 拒绝（不再静默覆盖）', () => {
    const r = parseYamlSubset('id: first\nid: second', 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_DUPLICATE_KEY');
  });

  it('嵌套映射重复键 ⇒ 拒绝', () => {
    const r = parseYamlSubset('meta:\n  a: 1\n  a: 2', 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_DUPLICATE_KEY');
  });

  it('损坏内联 JSON ⇒ 拒绝（不降级为字符串）', () => {
    const r = parseYamlSubset('v: {not-json', 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_YAML_INVALID');
  });

  it('对象/数组内联值保留类型（provenance 场景）', () => {
    const inline = JSON.stringify({ source: 'user', provider: null, model: null });
    const r = parseYamlSubset('provenance: ' + inline, 'x');
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.provenance).toEqual({ source: 'user', provider: null, model: null });
    }
  });
});

/* ══════════ B. 对象字段保真矩阵（修复要求 1） ══════════ */

describe('D4-5h 字段保真：round-trip 保留存在性、类型与原值', () => {
  /** 单对象往返 helper：导出 → 解析，返回还原对象 */
  function roundtrip(o: AnyObject): Record<string, unknown> {
    const b = buildObjectFile(o);
    expect(b.path).toBeTruthy();
    const r = parseObjectFile(b.bytes!.toString('utf8'), b.path!);
    expect(r.ok, JSON.stringify(r).slice(0, 200)).toBe(true);
    if (!r.ok) throw new Error('parse failed');
    return r.value.object;
  }

  it('message 的 content 完整往返（旧版会丢）', () => {
    const o = makeMessage('message-body-' + randomUUID());
    const back = roundtrip(o);
    const msg = back as { type: 'message'; content: string; provenance: unknown; role: string; thread_id: string };
    expect(msg.content).toBe((o as { content: string }).content);
    expect(msg.provenance).toEqual((o as unknown as Record<string, unknown>).provenance);
    expect(msg.role).toBe('user');
    expect(msg.thread_id).toBe((o as unknown as Record<string, unknown>).thread_id);
  });

  it('context_input 的 content 完整往返', () => {
    const o = makeObj('context_input', {
      scope_ref: 'global_workspace', origin: 'user_statement',
      content: '用户原话原值', declared_sensitivity: 'personal',
      effective_sensitivity: 'personal', classification_reason: '用户原话默认个人级',
      effective_from: '2026-10-31T00:00:00.000Z',
    });
    const back = roundtrip(o);
    expect(back.content).toBe('用户原话原值');
  });

  it('conversation_thread 的 title="" 保持空串（不被改写为兜底标识）', () => {
    // ActionSchema.title 是 min(1)：空串在 schema 层面非法；title 可空串的真实类型是
    // conversation_thread（title: max(300).default('')）。三态机制对两类都成立。
    const o = makeObj('conversation_thread', { title: '' });
    const back = roundtrip(o);
    expect(back.title).toBe('');
  });

  it('title 含换行/引号/反斜杠 ⇒ 无损往返', () => {
    for (const t of ['第一行\n第二行', 'a: b "q" \\ z', '尾随 ']) {
      const o = makeObj('goal', { title: t, description: 'd' });
      const back = roundtrip(o);
      expect(back.title, JSON.stringify(t)).toBe(t);
    }
  });

  it('note 无 title 字段 ⇒ 解析结果不引入 title（存在性保留）', () => {
    const o = makeObj('note', { content: 'x' });
    const back = roundtrip(o);
    expect(Object.prototype.hasOwnProperty.call(back, 'title')).toBe(false);
  });

  it('正文恰为占位字面量 ⇒ 原样往返（body_state 消歧，无转义层）', () => {
    for (const c of ['<!-- gp:empty -->', '<!-- gp:empty-literal -->']) {
      const o = makeObj('note', { content: c });
      const back = roundtrip(o);
      expect(back.content, c).toBe(c);
    }
  });

  it('正文 CRLF/CR 原样保留（不再转换成 LF）', () => {
    const o = makeObj('note', { content: 'a\r\nb\rc' });
    const back = roundtrip(o);
    expect(back.content).toBe('a\r\nb\rc');
  });

  it('空串正文（description=""）往返为空串；null/缺失正文保持缺席', () => {
    const empty = roundtrip(makeObj('action', { title: 't', description: '' }));
    expect(empty.description).toBe('');
    // reflection 的 content 可为 null（Schema 允许）
    const absent = roundtrip(makeObj('reflection', { content: null as never }));
    expect(Object.prototype.hasOwnProperty.call(absent, 'content')).toBe(false);
  });

  it('对象型 provenance 往返后仍是对象（不再字符串化）', () => {
    const o = makeMessage('正文');
    const back = roundtrip(o);
    expect(typeof back.provenance).toBe('object');
    expect(back.provenance).toEqual({ source: 'user', provider: null, model: null });
  });

  it('反斜杠/路径形态的字符串字段往返（C:\\new 回归）', () => {
    const o = makeObj('note', { content: 'x', mood: 'C:\\new' });
    const back = roundtrip(o);
    expect(back.mood).toBe('C:\\new');
  });

  it('document 的 metadata 对象（record 类型）往返保留', () => {
    const o = makeObj('document', { metadata: { author: '张三', pages: 3, nested: { a: 1 } } });
    const back = roundtrip(o);
    expect(back.metadata).toEqual({ author: '张三', pages: 3, nested: { a: 1 } });
  });

  it('value 的 name 字段往返（title 集合外的标题型字段照常保真）', () => {
    const o = makeObj('value', { name: '诚实', description: 'd' });
    const back = roundtrip(o);
    expect(back.name).toBe('诚实');
    expect(back.description).toBe('d');
  });
});

describe('D4-5h 解析防线', () => {
  it('未知 YAML 字段 ⇒ 拒绝', () => {
    const text = '---\nid: 11111111-1111-4111-8111-111111111111\ntype: note\n'
      + 'status: active\ncreated_at: x\nupdated_at: x\nsource: user\ntags: []\n'
      + 'confidence: null\nbody_state: present\nevil_field: 1\n---\n\n# t\n\nbody\n';
    const r = parseObjectFile(text, 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_UNKNOWN_FIELD');
  });

  it('id 非严格 UUID ⇒ 拒绝', () => {
    const r = parseObjectFile(
      '---\nid: NOT-UUID\ntype: note\nstatus: active\ncreated_at: x\n'
      + 'updated_at: x\nsource: user\ntags: []\nconfidence: null\nbody_state: empty\n'
      + '---\n\n# t\n\n<!-- gp:empty -->\n',
      'x',
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_ID_INVALID');
  });

  it('body_state 与正文区/类型矛盾 ⇒ 拒绝', () => {
    const mk = (state: string, body: string) => '---\n'
      + 'id: 11111111-1111-4111-8111-111111111111\ntype: note\nstatus: active\n'
      + 'created_at: x\nupdated_at: x\nsource: user\ntags: []\nconfidence: null\n'
      + 'body_state: ' + state + '\n---\n\n# t\n\n' + body + '\n';
    expect(parseObjectFile(mk('empty', '不空'), 'x').ok).toBe(false);
    expect(parseObjectFile(mk('empty', '<!-- gp:absent -->'), 'x').ok).toBe(false);
    expect(parseObjectFile(mk('absent', '<!-- gp:empty -->'), 'x').ok).toBe(false);
  });

  it('无 title 类型带 title_state ⇒ 拒绝；有 title 类型缺 title_state ⇒ 拒绝', () => {
    const base = 'id: 11111111-1111-4111-8111-111111111111\ntype: TYPE\nstatus: active\n'
      + 'created_at: x\nupdated_at: x\nsource: user\ntags: []\nconfidence: null\n';
    // note（无 title）带 title_state
    const noteText = '---\n' + base.replace('type: TYPE', 'type: note')
      + 'title_state: present\nbody_state: present\n---\n\n# t\n\n正文\n';
    const r1 = parseObjectFile(noteText, 'x');
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe('ERR_MD_TITLE_STATE_INVALID');
    // action（有 title）缺 title_state
    const actionText = '---\n' + base.replace('type: TYPE', 'type: action')
      + 'body_state: empty\n---\n\n# t\n\n<!-- gp:empty -->\n';
    const r2 = parseObjectFile(actionText, 'x');
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.code).toBe('ERR_MD_TITLE_STATE_INVALID');
  });

  it('meta 与基础字段撞名 ⇒ 双权威拒绝', () => {
    const text = '---\nid: 11111111-1111-4111-8111-111111111111\ntype: note\n'
      + 'status: active\ncreated_at: x\nupdated_at: x\nsource: user\ntags: []\n'
      + 'confidence: null\nbody_state: empty\nmeta:\n  status: evil\n'
      + '---\n\n# t\n\n<!-- gp:empty -->\n';
    const r = parseObjectFile(text, 'x');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_DUPLICATE_AUTHORITY');
  });

  it('结构不符 ⇒ 拒绝', () => {
    expect(parseObjectFile('# only heading\n', 'x').ok).toBe(false);
  });
});

/* ══════════ C. manifest 严格校验矩阵（修复要求 4） ══════════ */

describe('D4-5h manifest 严格校验', () => {
  function mutate(fn: (m: Record<string, unknown>) => void): string {
    const { md } = built([makeObj('note'), makeObj('note')]);
    const raw = JSON.parse(fileOf(md, 'manifest.json')) as Record<string, unknown>;
    fn(raw);
    return JSON.stringify(raw);
  }

  it('合法 manifest ⇒ 通过', () => {
    const { md } = built([makeObj('note')]);
    expect(parseManifest(fileOf(md, 'manifest.json'), 'manifest.json').ok).toBe(true);
  });

  it('缺 index.md ⇒ 拒绝（清单未证明文件集完整）', () => {
    const r = parseManifest(mutate((m) => {
      m.files = (m.files as Array<{ path: string }>).filter((f) => f.path !== 'index.md');
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_MANIFEST_INVALID');
  });

  it('缺 governance.json ⇒ 拒绝', () => {
    const r = parseManifest(mutate((m) => {
      m.files = (m.files as Array<{ path: string }>).filter((f) => f.path !== 'governance.json');
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_MANIFEST_INVALID');
  });

  it('路径重复 ⇒ 拒绝', () => {
    const r = parseManifest(mutate((m) => {
      const files = m.files as Array<Record<string, unknown>>;
      m.files = [...files, { ...files[0] }];
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_MANIFEST_INVALID');
  });

  it('白名单外路径 ⇒ 拒绝', () => {
    const r = parseManifest(mutate((m) => {
      (m.files as Array<Record<string, unknown>>)[0].path = 'objects/../../evil.md';
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_PATH_INVALID');
  });

  it('source_schema_version 缺失/null/超界 ⇒ 拒绝（不用默认值掩盖）', () => {
    for (const v of [undefined, null, 5, '4', 4.5]) {
      const r = parseManifest(mutate((m) => {
        if (v === undefined) delete m.source_schema_version;
        else m.source_schema_version = v;
      }), 'manifest.json');
      expect(r.ok, String(v)).toBe(false);
      if (!r.ok) expect(r.error.code, String(v)).toBe('ERR_MD_VERSION_UNSUPPORTED');
    }
  });

  it('source_export_format_version 缺失 ⇒ 拒绝', () => {
    const r = parseManifest(mutate((m) => { delete m.source_export_format_version; }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_VERSION_UNSUPPORTED');
  });

  it('对象数与文件数不符 ⇒ 拒绝（复现复核探针：files=[] + objects=99 必须被拦）', () => {
    const r = parseManifest(mutate((m) => {
      m.files = [];
      m.counts = { objects: 99, by_type: {} };
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_MANIFEST_INVALID');
  });

  it('by_type 总和与 objects 不符 ⇒ 拒绝', () => {
    const r = parseManifest(mutate((m) => {
      m.counts = { objects: 2, by_type: { note: 1 } };
    }), 'manifest.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_MANIFEST_INVALID');
  });
});

/* ══════════ D. governance 严格校验 ══════════ */

describe('D4-5h governance 严格校验', () => {
  it('proposal_records 缺失 ⇒ 拒绝（不降级为空数组）', () => {
    const { md } = built([makeObj('note')]);
    const raw = JSON.parse(fileOf(md, 'governance.json')) as Record<string, unknown>;
    delete raw.proposal_records;
    const r = parseGovernance(JSON.stringify(raw), 'governance.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_GOVERNANCE_INVALID');
  });

  it('proposal_records 非数组 ⇒ 拒绝', () => {
    const { md } = built([makeObj('note')]);
    const raw = JSON.parse(fileOf(md, 'governance.json')) as Record<string, unknown>;
    raw.proposal_records = 'evil';
    const r = parseGovernance(JSON.stringify(raw), 'governance.json');
    expect(r.ok).toBe(false);
  });

  it('携带 governance_records ⇒ 双权威拒绝', () => {
    const { md } = built([makeObj('note')]);
    const raw = JSON.parse(fileOf(md, 'governance.json')) as Record<string, unknown>;
    raw.governance_records = [{ id: 'x' }];
    const r = parseGovernance(JSON.stringify(raw), 'governance.json');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe('ERR_MD_DUPLICATE_AUTHORITY');
  });
});

/* ══════════ E. 完整语义比对（修复要求 5 的核心证据） ══════════ */

describe('D4-5h 完整语义比对：JSON 直接导入 ≡ Markdown 读回导入', () => {
  /**
   * 判据升级说明：旧测试只比数量与少数基础字段——两份数据同样导入两个对象
   * 并不能证明对象内容相同。这里对两个目标库的**全部持久状态**做 deepEqual：
   * 对象全集、事件三层（信封/关联/正文，seq 由目标重分配故归零后比对）、候选记录。
   */
  function persisted(k: Kernel) {
    const storage = (k as unknown as { storage: MemoryStorage }).storage;
    const objects = (storage.getAllObjects() as unknown[]).slice()
      .sort((a, b) => {
        const ia = String((a as { id: string }).id);
        const ib = String((b as { id: string }).id);
        return ia < ib ? -1 : ia > ib ? 1 : 0;
      });
    const triples = (storage.getEventTriples!() as unknown as Array<Record<string, unknown>>).slice()
      .sort((a, b) => {
        const ea = ((a.envelope as Record<string, unknown>).event_id as string) ?? '';
        const eb = ((b.envelope as Record<string, unknown>).event_id as string) ?? '';
        return ea < eb ? -1 : ea > eb ? 1 : 0;
      })
      .map((tr) => ({
        envelope: { ...(tr.envelope as Record<string, unknown>), ledger_seq: 0 },
        link: tr.link ?? null,
        body: tr.body ?? null,
      }));
    const proposals = ((storage.getProposalRecords?.() ?? []) as unknown[]).slice()
      .sort((a, b) => {
        const ia = String((a as { id: string }).id);
        const ib = String((b as { id: string }).id);
        return ia < ib ? -1 : ia > ib ? 1 : 0;
      });
    return { objects, triples, proposals };
  }

  const SAMPLE_OBJS = () => [
    makeObj('note', { content: '笔记正文', mood: 'C:\\new', tags: ['t1', 't2'] }),
    makeObj('document', { title: '文档标题', content: '文档内容' }),
    makeObj('action', { title: '行动', description: '描述' }),
    makeObj('action', { title: '', description: '空标题行动' }),
    makeObj('goal', { title: '目标\n含换行', description: 'g' }),
    makeObj('commitment', { content: '承诺内容' }),
    makeObj('value', { name: '诚实', description: '' }),
    makeObj('model', { dimension: '学习风格', content: '模型内容' }),
    makeObj('reflection', { content: '反思内容' }),
    makeObj('insight', { content: '洞察内容' }),
    makeObj('question', { content: '问题内容' }),
    makeObj('derived_artifact', { content: '制品内容' }),
    makeObj('note', { content: '<!-- gp:empty -->' }),
    makeObj('note', { content: 'a\r\nb\rc' }),
  ];

  it('两个目标库的全部持久状态逐项 deepEqual（对象/三层/候选）', () => {
    const source = kernelWith(SAMPLE_OBJS());
    const pkg = source.exportAll({ mode: 'portable' });
    const md = buildMarkdownExport(pkg as never, { generatedAt: GEN_AT });

    const kA = new Kernel({ storage: new MemoryStorage() });
    kA.importFromExport(pkg);

    const rebuilt = rebuildPkgFromMarkdown(md);
    const kB = new Kernel({ storage: new MemoryStorage() });
    kB.importFromExport(rebuilt);

    const a = persisted(kA);
    const b = persisted(kB);

    expect(b.objects.length).toBe(a.objects.length);
    expect(b.objects, '对象全集逐项相等').toEqual(a.objects);
    expect(b.triples, '事件三层逐项相等（seq 归零后）').toEqual(a.triples);
    expect(b.proposals, '候选记录逐项相等').toEqual(a.proposals);
  });

  it('含 message / context_input 的对话库也能完整往返（旧版会丢 content）', () => {
    const objs: AnyObject[] = [
      makeMessage('用户消息正文'),
      makeMessage('助手回复正文', {
        role: 'assistant' as never,
        provenance: { source: 'model', provider: 'p', model: 'm' },
      }),
      makeObj('context_input', {
        scope_ref: 'global_workspace', origin: 'user_statement', content: '情境原话',
        effective_sensitivity: 'personal', classification_reason: '用户原话默认个人级',
        effective_from: '2026-10-31T00:00:00.000Z',
      }),
    ];
    const source = kernelWith(objs);
    const pkg = source.exportAll({ mode: 'portable' });
    const md = buildMarkdownExport(pkg as unknown as Record<string, unknown>, { generatedAt: GEN_AT });

    const rebuilt = rebuildPkgFromMarkdown(md);
    const kA = new Kernel({ storage: new MemoryStorage() });
    kA.importFromExport(pkg);
    const kB = new Kernel({ storage: new MemoryStorage() });
    kB.importFromExport(rebuilt);

    expect(persisted(kB).objects).toEqual(persisted(kA).objects);
    expect(persisted(kB).triples).toEqual(persisted(kA).triples);
  });

  it('同源 Markdown 目录重复导入 ⇒ 幂等（不新增、不冲突）', () => {
    const { pkg, md } = built(SAMPLE_OBJS());
    const k = new Kernel({ storage: new MemoryStorage() });
    k.importFromExport(pkg);
    const rebuilt = rebuildPkgFromMarkdown(md);
    const second = k.importFromExport(rebuilt);
    expect(second.objects_inserted).toBe(0);
    expect(second.events_appended).toBe(0);
    expect(second.proposal_records_upserted).toBe(0);
  });

  it('已擦内容经 Markdown 旧目录回灌仍被拒绝（ERR_CONTENT_ERASED 不被格式绕过）', () => {
    // 攻击构造：擦除前导出 Markdown 目录（含对象正文）。目标库的治理凭据（completed
    // global hard erasure_request，requested_at 晚于样本）先于任何导入建立——global hard
    // 的 cutoff 覆盖 requested_at 之前全部数据，旧目录回灌的对象都在被擦 lineage 内。
    const source = kernelWith([makeObj('note', { content: '将被擦' })]);
    const pkgPre = source.exportAll({ mode: 'portable' }) as unknown as Record<string, unknown>;
    const md = buildMarkdownExport(pkgPre, { generatedAt: GEN_AT });
    const rebuilt = rebuildPkgFromMarkdown(md);

    const k = new Kernel({ storage: new MemoryStorage() });
    const erasureReq = {
      id: randomUUID(), type: 'erasure_request' as const, status: 'active' as const,
      tags: [], confidence: null, created_at: '2026-10-31T00:00:01.000Z',
      updated_at: '2026-10-31T00:00:01.000Z', source: 'user' as const,
      subject_ref: null as string | null, scope_kind: 'global' as const,
      target_kinds: ['all'], expanded_target_kinds: ['all'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-policy-v1',
      request_status: 'completed' as const, execution_availability: 'ready' as const,
      execution_note: 'done', execution_version: 1, execution_plan_commitment: null,
      execution_state: null, hard_delete: true,
      requested_at: '2026-10-31T00:00:01.000Z',
      cutoff_generation: null, cutoff_event_seq: null, scope_snapshot: null,
      receipt_ref: 'rc-f', evidence_ref: 'ev-f',
      reason: null, reason_storage: 'erasable_body' as const,
    };
    (k as unknown as { storage: { insertObject(o: unknown): void } }).storage.insertObject(erasureReq);

    // 攻击：旧 Markdown 读回包回灌已擦库 → 整包拒绝（复活通道闭合）
    expect(() => k.importFromExport(rebuilt)).toThrow(/ERR_CONTENT_ERASED|擦除/);
});

/* ══════════ F. reader 快照：完整性 / 篡改 / 多余与缺失文件（修复要求 3/4/5） ══════════ */

describe('D4-5h reader 快照', () => {
  const TMP: string[] = [];
  function materialize(md: Built): string {
    const dir = mkdtempSync(join(tmpdir(), 'gp-d45r-'));
    for (const f of md.files) {
      const abs = join(dir, f.path);
      mkdirSync(join(abs, '..'), { recursive: true });
      writeFileSync(abs, f.bytes);
    }
    TMP.push(dir);
    return dir;
  }

  it('快照 → 解析 → sourceDigest 稳定（同目录两次快照承诺一致）', () => {
    const dir = materialize(built([makeObj('note')]).md);
    const s1 = mdReader.snapshotDirectory(dir);
    const s2 = mdReader.snapshotDirectory(dir);
    expect(s1.ok && s2.ok).toBe(true);
    if (s1.ok && s2.ok) {
      const p1 = mdReader.parseSnapshot(s1.snapshot, PARSER, PARTITIONER);
      const p2 = mdReader.parseSnapshot(s2.snapshot, PARSER, PARTITIONER);
      expect(p1.ok && p2.ok).toBe(true);
      if (p1.ok && p2.ok) expect(p2.sourceDigest).toBe(p1.sourceDigest);
    }
  });

  it('目录被篡改 ⇒ 完整性校验拒绝（快照内 manifest 摘要不符）', () => {
    const dir = materialize(built([makeObj('note')]).md);
    const objName = readdirSync(join(dir, 'objects'))[0];
    writeFileSync(join(dir, 'objects', objName), '篡改后的内容', 'utf8');
    const snap = mdReader.snapshotDirectory(dir);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      const parsed = mdReader.parseSnapshot(snap.snapshot, PARSER, PARTITIONER);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe('ERR_MD_INTEGRITY_FAILED');
    }
  });

  it('清单声明的文件缺失 ⇒ 拒绝（ERR_MD_MISSING_FILE）', () => {
    const dir = materialize(built([makeObj('note')]).md);
    rmSync(join(dir, 'index.md'));
    const snap = mdReader.snapshotDirectory(dir);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      const parsed = mdReader.parseSnapshot(snap.snapshot, PARSER, PARTITIONER);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe('ERR_MD_MISSING_FILE');
    }
  });

  it('目录含清单外多余文件 ⇒ 拒绝（ERR_MD_EXTRA_FILE）', () => {
    const dir = materialize(built([makeObj('note')]).md);
    writeFileSync(join(dir, 'sneaky.txt'), 'x', 'utf8');
    const snap = mdReader.snapshotDirectory(dir);
    expect(snap.ok).toBe(true);
    if (snap.ok) {
      const parsed = mdReader.parseSnapshot(snap.snapshot, PARSER, PARTITIONER);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.code).toBe('ERR_MD_EXTRA_FILE');
    }
  });

  it('非导出目录（无 manifest）⇒ 拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-junk-'));
    writeFileSync(join(dir, 'readme.txt'), 'x', 'utf8');
    const snap = mdReader.snapshotDirectory(dir);
    expect(snap.ok).toBe(false);
    if (!snap.ok) expect(snap.code).toBe('ERR_MD_MANIFEST_MISSING');
    rmSync(dir, { recursive: true, force: true });
  });

  it('根位置是文件而非目录 ⇒ 拒绝', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gp-file-'));
    const f = join(dir, 'afile');
    writeFileSync(f, 'x', 'utf8');
    const snap = mdReader.snapshotDirectory(f);
    expect(snap.ok).toBe(false);
    if (!snap.ok) expect(snap.code).toBe('ERR_MD_NOT_DIRECTORY');
    rmSync(dir, { recursive: true, force: true });
  });

  it('目录内含符号链接 ⇒ 拒绝（不跟随；环境不支持 symlink 时跳过）', () => {
    const dir = materialize(built([makeObj('note')]).md);
    try {
      mkdirSync(join(dir, 'linked'));
      writeFileSync(join(dir, 'linked', 'real.txt'), 'secret', 'utf8');
      try {
        require('fs').symlinkSync(
          join(dir, 'linked', 'real.txt'), join(dir, 'objects', 'link.md'), 'file',
        );
      } catch {
        // Windows 无开发者权限时无法建 symlink：跳过该用例
        expect(true).toBe(true);
        return;
      }
      const snap = mdReader.snapshotDirectory(dir);
      expect(snap.ok).toBe(false);
      if (!snap.ok) expect(snap.code).toBe('ERR_MD_LINK_REJECTED');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('shasum 工具同口径：sha256Of 与 node crypto 一致', () => {
    expect(sha256Of(Buffer.from('abc'))).toBe(
      'sha256:' + require('crypto').createHash('sha256').update('abc').digest('hex'),
    );
  });
});
});
