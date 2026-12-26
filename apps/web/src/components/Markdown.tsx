/**
 * Markdown — 把 parseMarkdown 的结构化结果渲染成 React（不使用 dangerouslySetInnerHTML）。
 * 仅支持对话气泡需要的安全子集；文本节点由 React 自动转义。
 */
import type { CSSProperties } from 'react';
import { parseMarkdown, type InlineToken, type MdBlock } from '../lib/markdown';

function renderInlines(inlines: InlineToken[], keyPrefix: string) {
  return inlines.map((tok, i) => {
    const key = `${keyPrefix}-${i}`;
    if (tok.t === 'bold') {
      return <strong key={key} style={{ fontWeight: 600 }}>{tok.v}</strong>;
    }
    if (tok.t === 'code') {
      return (
        <code
          key={key}
          style={{
            fontFamily: 'var(--font-family-mono, ui-monospace, monospace)',
            fontSize: '0.92em',
            padding: '0 4px',
            borderRadius: 'var(--radius-tag)',
            background: 'color-mix(in srgb, currentColor 10%, transparent)',
          }}
        >
          {tok.v}
        </code>
      );
    }
    return <span key={key}>{tok.v}</span>;
  });
}

const blockGap: CSSProperties = { margin: 0 };

export function Markdown({ text, style }: { text: string; style?: CSSProperties }) {
  const blocks: MdBlock[] = parseMarkdown(text);
  return (
    <div style={{ lineHeight: 1.65, ...style }}>
      {blocks.map((block, bi) => {
        if (block.kind === 'heading') {
          return (
            <p key={bi} style={{ ...blockGap, fontWeight: 600, margin: bi > 0 ? '8px 0 2px' : '0 0 2px' }}>
              {renderInlines(block.inlines, `h${bi}`)}
            </p>
          );
        }
        if (block.kind === 'list') {
          const ListTag = block.ordered ? 'ol' : 'ul';
          return (
            <ListTag
              key={bi}
              style={{
                ...blockGap,
                margin: '4px 0',
                paddingLeft: block.ordered ? '20px' : '18px',
                display: 'flex', flexDirection: 'column', gap: '4px',
              }}
            >
              {block.items.map((item, ii) => (
                <li key={ii} style={{ paddingLeft: '2px' }}>
                  {renderInlines(item, `l${bi}-${ii}`)}
                </li>
              ))}
            </ListTag>
          );
        }
        return (
          <p key={bi} style={{ ...blockGap, margin: bi > 0 ? '6px 0 0' : 0 }}>
            {block.lines.map((ln, li) => (
              <span key={li}>
                {li > 0 && <br />}
                {renderInlines(ln, `p${bi}-${li}`)}
              </span>
            ))}
          </p>
        );
      })}
    </div>
  );
}
