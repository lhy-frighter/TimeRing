/**
 * 文档结构解析 — Phase 6
 * v1.3 §10.13 v2 预留①：SourceDocument 保留可解析结构（标题层级/页码/段落位置）
 */
import type { DocumentStructure } from '../schema/objects';

/**
 * 解析文档内容为结构化片段。
 * - Markdown：识别 #/##/### 标题层级
 * - 纯文本：按空行分段
 * - PDF 文本层：按换行分段（页码信息由 pdf-parse 提供，此处暂不处理）
 */
export function parseDocumentStructure(content: string, format?: string): DocumentStructure {
  const headings: DocumentStructure['headings'] = [];
  const paragraphs: DocumentStructure['paragraphs'] = [];

  if (!content) return { headings, paragraphs, page_count: null };

  const lines = content.split('\n');
  let charPosition = 0;
  let paraIndex = 0;
  let currentParaLines: string[] = [];
  let paraStart = 0;

  function flushParagraph() {
    if (currentParaLines.length > 0) {
      const text = currentParaLines.join('\n').trim();
      if (text) {
        paragraphs.push({
          index: paraIndex++,
          text,
          position: paraStart,
        });
      }
      currentParaLines = [];
    }
  }

  for (const line of lines) {
    // Markdown 标题
    if (format === 'md' || format === 'markdown') {
      const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
      if (headingMatch) {
        flushParagraph();
        headings.push({
          level: headingMatch[1].length,
          text: headingMatch[2].trim(),
          position: charPosition,
        });
        charPosition += line.length + 1;
        continue;
      }
    }

    // 空行 = 段落分隔
    if (line.trim() === '') {
      flushParagraph();
    } else {
      if (currentParaLines.length === 0) paraStart = charPosition;
      currentParaLines.push(line);
    }
    charPosition += line.length + 1;
  }
  flushParagraph();

  return {
    headings,
    paragraphs,
    page_count: null,
  };
}

/** 简单内容哈希（去重用，非加密用途） */
export function simpleHash(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash = hash & hash;
  }
  return Math.abs(hash).toString(16).padStart(8, '0');
}
