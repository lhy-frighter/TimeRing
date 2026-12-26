/**
 * document-parse — 统一「文件 → 纯文本」解码层
 *
 * （M2A 自用反馈：导入支持 Word / Excel / PDF 等日常常见格式）
 *
 * 设计要点：
 * - 内核 importDocument 只吃纯文本；本层负责把各类二进制/富文本文件**完全在本地**解码为纯文本，
 *   全程不联网、不经过任何外部服务（数据主权纪律：外部信息先在本地转成证据文本）。
 * - 重型解析库（mammoth / pdfjs / xlsx）一律**动态 import 按需加载**：只有真的选到对应格式才下载到内存，
 *   不拖慢主程序启动，也不增加首屏包体的解析开销。
 * - 输出尽量保留 Markdown 结构（标题层级 #、表格 |），供内核 parseDocumentStructure 识别标题与段落。
 * - 无法可靠解析的格式（旧版 .doc、扫描件 PDF）抛 DocumentParseError，由 UI 给可操作的引导，不静默吞掉。
 */

/** 解析错误类别：unsupported=格式不支持；empty=没有可提取文字（如扫描件）；corrupt=文件损坏 */
export type ParseErrorKind = 'unsupported' | 'empty' | 'corrupt';

export class DocumentParseError extends Error {
  kind: ParseErrorKind;
  constructor(kind: ParseErrorKind, message: string) {
    super(message);
    this.name = 'DocumentParseError';
    this.kind = kind;
  }
}

export interface ExtractedText {
  /** 解码后的纯文本（尽量带 Markdown 结构） */
  text: string;
  /** 归一化格式（无点号小写），如 docx / pdf / xlsx */
  format: string;
  /** 给用户看的提取摘要，如「PDF 共 3 页」「含 2 个工作表」 */
  note?: string;
}

type FileKind = 'text' | 'html' | 'rtf' | 'docx' | 'excel' | 'pdf';

/** 扩展名 → 解析方式 */
const EXT_KIND: Record<string, FileKind> = {
  md: 'text', markdown: 'text', txt: 'text', text: 'text',
  csv: 'text', tsv: 'text', log: 'text', json: 'text',
  html: 'html', htm: 'html',
  rtf: 'rtf',
  docx: 'docx', docm: 'docx',
  xlsx: 'excel', xlsm: 'excel', xls: 'excel',
  pdf: 'pdf',
};

/** 接受的扩展名（文件选择器 accept 与拖拽校验共用） */
export const ACCEPTED_EXTENSIONS = [
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.log', '.json',
  '.html', '.htm', '.rtf',
  '.docx', '.docm',
  '.xlsx', '.xlsm', '.xls',
  '.pdf',
];
export const ACCEPT_ATTR = ACCEPTED_EXTENSIONS.join(',');

/** 给界面展示的一句话格式说明 */
export const ACCEPT_HINT = '支持 Word（.docx）/ PDF / Excel（.xlsx、.xls）/ .md / .txt / .html / .rtf 等';

function getExt(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i >= 0 ? filename.slice(i + 1).toLowerCase() : '';
}

/**
 * 文件 → 纯文本主入口。
 * @throws DocumentParseError
 */
export async function extractFileText(file: File): Promise<ExtractedText> {
  const ext = getExt(file.name);

  // 旧版二进制 Word：浏览器内无可靠纯 JS 解码，明确引导
  if (ext === 'doc') {
    throw new DocumentParseError('unsupported', '旧版 .doc（Word 97-2003）无法直接解析，请在 Word 中「另存为 .docx」后再导入，或复制文字用「粘贴文本」。');
  }
  // 明确不支持的办公格式
  if (['ppt', 'pptx', 'pps', 'key', 'numbers'].includes(ext)) {
    throw new DocumentParseError('unsupported', `暂不支持 .${ext} 演示/表格格式，请导出为 PDF 或复制文字后导入。`);
  }

  const kind = EXT_KIND[ext];
  if (!kind) {
    throw new DocumentParseError('unsupported', `不支持的文件格式：.${ext || '未知'}（${ACCEPT_HINT}）`);
  }

  switch (kind) {
    case 'text':
      return { text: await decodePlainText(file), format: ext };
    case 'html':
      return { text: htmlToMarkdown(await decodePlainText(file)), format: ext };
    case 'rtf':
      return { text: rtfToText(await decodePlainText(file)), format: 'rtf' };
    case 'docx':
      return await docxToMarkdown(file);
    case 'excel':
      return await workbookToMarkdown(file, ext);
    case 'pdf':
      return await pdfToText(file);
  }
}

/* ───────────────────────── 纯文本（含中文 GBK 兜底） ───────────────────────── */

async function decodePlainText(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const utf8 = new TextDecoder('utf-8').decode(buf);
  // UTF-8 解码出现多个替换符，多半是 Windows 中文环境的 GBK/GB18030 文本，回退一次
  const replacementCount = (utf8.match(/�/g) || []).length;
  if (replacementCount >= 2) {
    try {
      return new TextDecoder('gbk').decode(buf).replace(/^\uFEFF/, '');
    } catch {
      /* 浏览器不支持 gbk 标签时维持 utf-8 结果 */
    }
  }
  return utf8.replace(/^\uFEFF/, ''); // 去 UTF-8 BOM
}

/* ───────────────────────── HTML → 可读 Markdown 文本（零依赖，用 DOM） ───────────────────────── */

function htmlToMarkdown(html: string): string {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const root = doc.body || doc.documentElement;
  if (!root) return html.trim();

  const BLOCK = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'BLOCKQUOTE', 'PRE', 'TABLE', 'UL', 'OL', 'TR']);
  const serialize = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
    if (node.nodeType !== Node.ELEMENT_NODE) return '';
    const el = node as Element;
    const tag = el.tagName;
    const inner = Array.from(el.childNodes).map(serialize).join('');

    const h = /^H([1-6])$/.exec(tag);
    if (h) return `\n\n${'#'.repeat(Number(h[1]))} ${inner.trim()}\n\n`;
    if (tag === 'LI') return `- ${inner.trim()}\n`;
    if (tag === 'BR') return '\n';
    if (tag === 'TD' || tag === 'TH') return `${inner.trim()} | `;
    if (BLOCK.has(tag)) return `\n${inner}\n`;
    return inner;
  };

  return root.childNodes.length > 0
    ? collapseBlank(Array.from(root.childNodes).map(serialize).join(''))
    : (root.textContent ?? '').trim();
}

/* ───────────────────────── RTF → 纯文本（零依赖，尽力剥离控制字） ───────────────────────── */

export function rtfToText(rtf: string): string {
  let s = rtf;
  // \'xx 十六进制（Latin-1 常见字符）
  s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  // \uN Unicode 码位（负数为补码）
  s = s.replace(/\\u(-?\d+)\s?\??/g, (_, n) => {
    let c = Number(n);
    if (c < 0) c += 65536;
    try { return String.fromCodePoint(c); } catch { return ''; }
  });
  s = s.replace(/\\par[d]?/gi, '\n').replace(/\\line\b/gi, '\n').replace(/\\tab\b/gi, '\t');
  // 其余控制字（可带数字参数与尾随空格）整体丢弃
  s = s.replace(/\\[a-zA-Z]+-?\d* ?/g, '');
  // 转义的 { } \
  s = s.replace(/\\([{}'\\])/g, '$1');
  // 去分组花括号
  s = s.replace(/[{}]/g, '');
  return collapseBlank(s);
}

/* ───────────────────────── DOCX（mammoth，按需加载） ───────────────────────── */

async function docxToMarkdown(file: File): Promise<ExtractedText> {
  let mammoth: { convertToHtml: (input: { arrayBuffer: ArrayBuffer }) => Promise<{ value: string }> };
  try {
    const mod = await import('mammoth');
    mammoth = (mod as unknown as { default?: typeof mammoth }).default ?? (mod as unknown as typeof mammoth);
  } catch (e) {
    throw new DocumentParseError('corrupt', `Word 解析组件加载失败：${e instanceof Error ? e.message : String(e)}`);
  }

  const arrayBuffer = await file.arrayBuffer();
  let html = '';
  try {
    const result = await mammoth.convertToHtml({ arrayBuffer });
    html = result.value;
  } catch (e) {
    throw new DocumentParseError('corrupt', `Word 文件无法解析（可能已损坏或不是有效的 .docx）：${e instanceof Error ? e.message : String(e)}`);
  }

  const text = htmlToMarkdown(html);
  if (!text.trim()) {
    throw new DocumentParseError('empty', '该 Word 文档没有可提取的文字（可能是纯图片/空白文档）。');
  }
  return { text, format: 'docx', note: '已从 Word 提取正文与标题' };
}

/* ───────────────────────── Excel（SheetJS，按需加载；多工作表 → Markdown 表格） ───────────────────────── */

export async function workbookToMarkdown(file: File, ext: string): Promise<ExtractedText> {
  let XLSX: typeof import('xlsx');
  try {
    XLSX = await import('xlsx');
  } catch (e) {
    throw new DocumentParseError('corrupt', `表格解析组件加载失败：${e instanceof Error ? e.message : String(e)}`);
  }

  const buf = await file.arrayBuffer();
  let wb: import('xlsx').WorkBook;
  try {
    wb = XLSX.read(buf, { type: 'array' });
  } catch (e) {
    throw new DocumentParseError('corrupt', `表格文件无法解析（可能已损坏）：${e instanceof Error ? e.message : String(e)}`);
  }

  const parts: string[] = [];
  let nonEmptySheets = 0;
  for (const name of wb.SheetNames) {
    const ws = wb.Sheets[name];
    if (!ws) continue;
    // header:1 得到数组的数组；raw:false 取显示值（公式取缓存结果）；defval 保留空单元格
    const rows = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: false, defval: '' });
    const table = rowsToMarkdownTable(rows.map((r) => (Array.isArray(r) ? r : [r]).map((c) => String(c ?? '').replace(/\s*\n\s*/g, ' ').trim())));
    if (table) {
      parts.push(`## ${name}\n\n${table}`);
      nonEmptySheets += 1;
    }
  }

  const text = parts.join('\n\n');
  if (!text.trim()) {
    throw new DocumentParseError('empty', '该表格没有任何非空内容。');
  }
  return {
    text,
    format: ext === 'xls' ? 'xls' : 'xlsx',
    note: `已从表格提取 ${nonEmptySheets} 个工作表`,
  };
}

export function rowsToMarkdownTable(rows: string[][]): string {
  // 去掉全空的尾部行
  const cleaned = rows.filter((r) => r.some((c) => c !== ''));
  if (cleaned.length === 0) return '';
  const width = Math.max(...cleaned.map((r) => r.length), 1);
  const pad = (r: string[]) => { const a = [...r]; while (a.length < width) a.push(''); return a; };
  const esc = (v: string) => v.replace(/\|/g, '\\|');
  const line = (r: string[]) => `| ${pad(r).map(esc).join(' | ')} |`;
  const [head, ...rest] = cleaned;
  const separator = `| ${Array(width).fill('---').join(' | ')} |`;
  return [line(head), separator, ...rest.map(line)].join('\n');
}

/* ───────────────────────── PDF（pdfjs，按需加载；逐页拼接文字层） ───────────────────────── */

async function pdfToText(file: File): Promise<ExtractedText> {
  let pdfjs: typeof import('pdfjs-dist');
  try {
    pdfjs = await import('pdfjs-dist');
    // worker 作为 Vite 资源产出（base:'./' 保证 Electron file:// 下可用）；只设置一次
    const workerMod = await import('pdfjs-dist/build/pdf.worker.min.mjs?url');
    const workerUrl = (workerMod as unknown as { default?: string }).default ?? String(workerMod);
    if (pdfjs.GlobalWorkerOptions.workerSrc !== workerUrl) {
      pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    }
  } catch (e) {
    throw new DocumentParseError('corrupt', `PDF 解析组件加载失败：${e instanceof Error ? e.message : String(e)}`);
  }

  const data = await file.arrayBuffer();
  let doc: Awaited<ReturnType<typeof pdfjs.getDocument>>['promise'] extends Promise<infer T> ? T : never;
  try {
    doc = await pdfjs.getDocument({ data }).promise;
  } catch (e) {
    throw new DocumentParseError('corrupt', `PDF 无法打开（可能已损坏或加密）：${e instanceof Error ? e.message : String(e)}`);
  }

  const pageTexts: string[] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const content = await page.getTextContent();
    // 按文本项的纵向坐标(y)重建换行，横向项以空格连接
    const lines: string[] = [];
    let current: string[] = [];
    let lastY: number | null = null;
    for (const item of content.items as Array<{ str: string; transform?: number[] }>) {
      const y = item.transform ? item.transform[5] : null;
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && current.length > 0) {
        lines.push(current.join(' '));
        current = [];
      }
      if (item.str) current.push(item.str);
      if (y !== null) lastY = y;
    }
    if (current.length > 0) lines.push(current.join(' '));
    pageTexts.push(lines.join('\n'));
  }

  const text = collapseBlank(pageTexts.join('\n\n'));
  if (!text.trim()) {
    throw new DocumentParseError('empty', '该 PDF 没有可提取的文字层（可能是扫描件或纯图片）。请复制文字后用「粘贴文本」导入。');
  }
  return { text, format: 'pdf', note: `PDF 共 ${doc.numPages} 页，已提取文字` };
}

/* ───────────────────────── 工具 ───────────────────────── */

function collapseBlank(s: string): string {
  return s
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
