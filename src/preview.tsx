// Renders the parser's data tree as React elements. Nothing here uses
// dangerouslySetInnerHTML: every piece of document text becomes a text node, so
// raw HTML in a document is shown literally and can never run.

import { Fragment, memo, useMemo } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { headingIds, parseMarkdown } from './markdown';
import type { Block, Inline, LinkKind } from './markdown';

export type LinkRequest = { kind: LinkKind; href: string };

interface Props {
  source: string;
  /** Called for every link click; the preview itself never navigates. */
  onLink: (request: LinkRequest) => void;
}

interface Context { ids: Map<Block, string>; onLink: Props['onLink'] }

export const MarkdownPreview = memo(function MarkdownPreview({ source, onLink }: Props) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  const ids = useMemo(() => headingIds(blocks), [blocks]);
  const context: Context = { ids, onLink };
  return (
    <article className="markdown-body" aria-label="Markdown 预览" data-testid="preview">
      {blocks.length ? renderBlocks(blocks, context) : <p className="preview-empty">（空文档）</p>}
    </article>
  );
});

function renderBlocks(blocks: readonly Block[], context: Context, tight = false): ReactNode[] {
  return blocks.map((block, index) => <Fragment key={index}>{renderBlock(block, context, tight)}</Fragment>);
}

function renderBlock(block: Block, context: Context, tight: boolean): ReactNode {
  switch (block.type) {
    case 'heading': {
      const Tag = `h${block.level}` as const;
      return <Tag id={context.ids.get(block)}>{renderInlines(block.children, context)}</Tag>;
    }
    case 'paragraph':
      // Tight list items show their text without paragraph spacing, as in CommonMark.
      return tight ? <>{renderInlines(block.children, context)}</> : <p>{renderInlines(block.children, context)}</p>;
    case 'code':
      return (
        <pre className="code-block" data-lang={block.lang || undefined}>
          {block.lang && <span className="code-lang">{block.lang}</span>}
          <code>{block.value}</code>
        </pre>
      );
    case 'quote':
      return <blockquote>{renderBlocks(block.children, context)}</blockquote>;
    case 'hr':
      return <hr />;
    case 'list': {
      const items = block.items.map((item, index) => (
        <li key={index} className={item.task === null ? undefined : 'task-item'}>
          {item.task !== null && (
            <input type="checkbox" checked={item.task} disabled aria-label={item.task ? '已完成' : '未完成'} />
          )}
          {renderBlocks(item.children, context, !block.loose)}
        </li>
      ));
      return block.ordered
        ? <ol start={block.start === 1 ? undefined : block.start}>{items}</ol>
        : <ul>{items}</ul>;
    }
    case 'table':
      return (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>{block.head.map((cell, index) => (
                <th key={index} className={block.align[index] ? `align-${block.align[index]}` : undefined}>
                  {renderInlines(cell, context)}
                </th>
              ))}</tr>
            </thead>
            <tbody>
              {block.rows.map((row, rowIndex) => (
                <tr key={rowIndex}>{row.map((cell, index) => (
                  <td key={index} className={block.align[index] ? `align-${block.align[index]}` : undefined}>
                    {renderInlines(cell, context)}
                  </td>
                ))}</tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function renderInlines(nodes: readonly Inline[], context: Context): ReactNode[] {
  return nodes.map((node, index) => <Fragment key={index}>{renderInline(node, context)}</Fragment>);
}

function renderInline(node: Inline, context: Context): ReactNode {
  switch (node.type) {
    case 'text': return node.value;
    case 'code': return <code className="inline-code">{node.value}</code>;
    case 'strong': return <strong>{renderInlines(node.children, context)}</strong>;
    case 'em': return <em>{renderInlines(node.children, context)}</em>;
    case 'del': return <del>{renderInlines(node.children, context)}</del>;
    case 'br': return <br />;
    case 'image':
      // Images are never fetched (no remote loads; local files stay behind the IPC boundary).
      return (
        <span className="image-placeholder" title={node.src} data-kind={node.kind}>
          图片：{node.alt || node.src || '无描述'}
        </span>
      );
    case 'link': {
      const { kind, href } = node;
      const label = renderInlines(node.children, context);
      const onClick = (event: MouseEvent) => { event.preventDefault(); context.onLink({ kind, href }); };
      // Only in-document anchors get a real href; nothing else can navigate the window.
      return (
        <a
          className={`md-link ${kind}`} href={kind === 'anchor' ? href : undefined}
          role={kind === 'anchor' ? undefined : 'link'} tabIndex={0}
          title={node.title || (kind === 'blocked' ? `已拦截的链接：${href}` : href)}
          data-kind={kind} onClick={onClick}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); context.onLink({ kind, href }); } }}
        >
          {label.length ? label : href}
        </a>
      );
    }
  }
}

