import { Children, isValidElement, memo, useEffect, useRef, useState, type ReactNode } from 'react';
import Markdown, { type Components } from 'react-markdown';
import { messageRemarkPlugins } from '../../features/enterprise/message-markdown';
import { isStepFile } from '../../shared/result-files';

const COPY_FEEDBACK_MS = 2500;

interface MessageContentProps {
  content: string;
  cadPreviews?: readonly { path: string; target: string }[];
}

interface CopyTextProps {
  text: string;
  label: string;
}

function CopyText({ text, label }: CopyTextProps) {
  const [feedback, setFeedback] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败，请手动选择文本');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(''), COPY_FEEDBACK_MS);
  };
  return <span className="ent-message-copy">
    <button type="button" className="ent-btn sm" onClick={() => void copy()}>{label}</button>
    <span role="status">{feedback}</span>
  </span>;
}

function textOf(children: ReactNode): string {
  return Children.toArray(children).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : '';
  }).join('');
}

// 不执行原始 HTML，不加载远程图片；模型输出的链接仅允许网页协议。
const messageLink = ({ href, children }: { href?: string; children?: ReactNode }) => href
  ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
  : <span>{children}</span>;
const components: Components = {
  a: messageLink,
  img: ({ alt }) => <span className="ent-hint">[图片：{alt || '未加载'}]</span>,
  table: ({ children }) => <div className="ent-markdown-table" tabIndex={0} role="region" aria-label="表格，可横向滚动"><table>{children}</table></div>,
  pre: ({ children }) => <div className="ent-code-block">
    <CopyText text={textOf(children)} label="复制代码" />
    <pre tabIndex={0}>{children}</pre>
  </div>,
};
const safeUrl = (url: string): string => /^https?:\/\//i.test(url) ? url : '';

function legacyCadPath(href: string): string | undefined {
  if (!href.startsWith('http://127.0.0.1:3245/?file=')) return;
  const path = new URL(href).searchParams.get('file')?.replaceAll('\\', '/');
  return path && isStepFile(path) ? path : undefined;
}

export const MessageContent = memo(function MessageContent({ content, cadPreviews }: MessageContentProps) {
  const markdownComponents: Components = cadPreviews ? { ...components, a: ({ href, children }) => {
    const path = href && legacyCadPath(href);
    if (!path) return messageLink({ href, children });
    const matches = cadPreviews.filter(preview => preview.path === path ||
      /^[a-z]:\//i.test(path) && preview.path.toLowerCase() === path.toLowerCase());
    const target = matches.find(preview => preview.path === path)?.target ?? (matches.length === 1 ? matches[0]?.target : undefined);
    if (!target) return <span>{children}</span>;
    return <button type="button" className="ent-cad-result-link" onClick={event => {
      const card = event.currentTarget.ownerDocument.getElementById(target);
      card?.focus({ preventScroll: true });
      card?.scrollIntoView({ block: 'nearest' });
    }}>{children}</button>;
  } } : components;
  return <div className="ent-markdown">
    <Markdown skipHtml remarkPlugins={messageRemarkPlugins} components={markdownComponents} urlTransform={safeUrl}>{content}</Markdown>
  </div>;
});
