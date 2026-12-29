// Renders the parser's data tree as React elements. Nothing here uses
// dangerouslySetInnerHTML: every piece of document text becomes a text node, so
// raw HTML in a document is shown literally and can never run.

import { Fragment, memo, useEffect, useMemo, useState } from 'react';
import type { MouseEvent, ReactNode } from 'react';
import { headingIds, parseMarkdown } from './markdown';
import type { Block, Inline, LinkKind } from './markdown';
import type { LocalImage, Result } from './shared/desktop-api';
import { resolveDocumentPath } from './workspace-model';

export type LinkRequest = { kind: LinkKind; href: string };
export type ImageReader = (path: string) => Promise<Result<LocalImage>>;

interface Props {
  source: string;
  /** Called for every link click; the preview itself never navigates. */
  onLink: (request: LinkRequest) => void;
  /** Path of the document, relative to the authorized folder; image paths resolve against it. */
  documentPath?: string | null;
  /** Reads a local image through the desktop bridge. Without it no image is ever loaded. */
  readImage?: ImageReader;
  /** One block of the live view: plain container, no landmark label and no empty-document text. */
  embedded?: boolean;
}

interface Context { ids: Map<Block, string>; onLink: Props['onLink']; documentPath: string | null; readImage?: ImageReader }

export const MarkdownPreview = memo(function MarkdownPreview({ source, onLink, documentPath = null, readImage, embedded = false }: Props) {
  const blocks = useMemo(() => parseMarkdown(source), [source]);
  const ids = useMemo(() => headingIds(blocks), [blocks]);
  const context: Context = { ids, onLink, documentPath, readImage };
  if (embedded) return <div className="markdown-body live-rendered">{renderBlocks(blocks, context)}</div>;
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
    case 'image': {
      // Remote and blocked images are never fetched. Local ones are read by the main
      // process (inside the authorized folder only) and shown from a renderer-owned blob: URL.
      const local = node.kind === 'local' && context.documentPath !== null && context.readImage
        ? resolveDocumentPath(context.documentPath, node.src) : null;
      if (local && context.readImage) {
        return <LocalPicture path={local} alt={node.alt} title={node.title || node.src} readImage={context.readImage} />;
      }
      return <ImagePlaceholder src={node.src} alt={node.alt} kind={node.kind} reason={node.kind === 'local' ? '路径不在授权文件夹内' : undefined} />;
    }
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


function ImagePlaceholder({ src, alt, kind, reason }: { src: string; alt: string; kind: string; reason?: string | undefined }) {
  return (
    <span className="image-placeholder" title={reason ? `${src}（${reason}）` : src} data-kind={kind}>
      图片：{alt || src || '无描述'}{reason && `（${reason}）`}
    </span>
  );
}

type PictureState = { status: 'loading' } | { status: 'ready'; url: string } | { status: 'failed'; message: string };

function LocalPicture({ path, alt, title, readImage }: { path: string; alt: string; title: string; readImage: ImageReader }) {
  const [state, setState] = useState<PictureState>({ status: 'loading' });
  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    setState({ status: 'loading' });
    readImage(path).then((result) => {
      if (cancelled) return;
      if (!result.ok) { setState({ status: 'failed', message: result.message }); return; }
      // Copy into a fresh ArrayBuffer so the Blob owns plain bytes regardless of how IPC delivered them.
      url = URL.createObjectURL(new Blob([new Uint8Array(result.value.data)], { type: result.value.mime }));
      setState({ status: 'ready', url });
    }, () => { if (!cancelled) setState({ status: 'failed', message: '图片读取失败' }); });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [path, readImage]);
  if (state.status === 'ready') return <img className="local-image" src={state.url} alt={alt} title={title} data-path={path} />;
  if (state.status === 'failed') return <ImagePlaceholder src={path} alt={alt} kind="local" reason={state.message} />;
  return <span className="image-placeholder loading" data-kind="local">图片加载中…</span>;
}
