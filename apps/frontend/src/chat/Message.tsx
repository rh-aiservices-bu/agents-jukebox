/**
 * One chat message (#359, M24; redesigned). User text is rendered as plain
 * text only — never Markdown, never HTML (`**` stays literal). Agent text is
 * untrusted output and goes through `react-markdown` + `remark-gfm` +
 * `rehype-sanitize` with raw HTML dropped (`skipHtml`, no `rehype-raw`, no
 * `dangerouslySetInnerHTML`); links open in a new tab with
 * `rel="noopener noreferrer"` and only safe protocols survive
 * (`defaultUrlTransform` + the sanitiser).
 *
 * The row is role-aware: agent messages are full-width with an avatar and
 * author line, user messages are right-aligned in a surface bubble. Both keep
 * the author visible, which shared sessions need.
 */
import { Button, Content } from '@patternfly/react-core';
import { isValidElement, type ReactElement, type ReactNode, useRef, useState } from 'react';
import Markdown, { type Components, type Options as MarkdownOptions } from 'react-markdown';
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from 'rehype-sanitize';
import remarkGfm from 'remark-gfm';

// A chat-local sanitiser schema. The default GitHub schema allows `img` with
// `http`/`https` sources, so a prompt-injected agent could emit
// `![x](https://attacker.example/t.gif)` and leave only the app-wide CSP as
// the load blocker (a dev-server page has none, and a future relaxation must
// not turn agent output into a viewer-IP beacon). Images are not part of the
// chat rendering contract; drop the element here, at the rendering decision.
const SANITIZE_SCHEMA: SanitizeOptions = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tagName) => tagName !== 'img'),
};

// Module-level plugin/component constants so a re-render never rebuilds the
// unified pipeline.
const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS: NonNullable<MarkdownOptions['rehypePlugins']> = [
  [rehypeSanitize, SANITIZE_SCHEMA],
];
// The `<a>` shape: `href` is whatever the sanitiser's safe-protocol filter
// left; new tab + noopener/noreferrer always.
const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
};

function codeLanguage(children: ReactNode): string {
  if (isValidElement<{ className?: string }>(children)) {
    const match = /language-(\w+)/.exec(children.props.className ?? '');
    return match?.[1] ?? '';
  }
  return '';
}

/** A fenced code block with its language and a copy action. The button is
 *  rendered by the app, not by Markdown, so it stays outside the sanitizer. */
function CodeBlock({ children }: { children?: ReactNode }): ReactElement {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [copied, setCopied] = useState(false);
  const language = codeLanguage(children);
  const copy = (): void => {
    if (navigator.clipboard === undefined) {
      return;
    }
    void navigator.clipboard.writeText(preRef.current?.textContent ?? '').then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  };
  return (
    <div className="aj-chat-code">
      <div className="aj-chat-code-head">
        <span>{language === '' ? 'code' : language}</span>
        <Button
          variant="plain"
          size="sm"
          aria-label={copied ? 'Code copied' : 'Copy code'}
          onClick={copy}
        >
          {copied ? 'Copied' : 'Copy'}
        </Button>
      </div>
      <pre ref={preRef}>{children}</pre>
    </div>
  );
}

export interface MessageProps {
  role: 'user' | 'agent';
  authorName?: string;
  text: string;
  /** The run's first event time; absent when the event carried none. */
  at?: string;
}

function timeLabel(at: string | undefined): string | undefined {
  if (at === undefined) {
    return undefined;
  }
  const date = new Date(at);
  return Number.isNaN(date.getTime())
    ? undefined
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

export function Message({ role, authorName, text, at }: MessageProps): ReactElement {
  const label = authorName ?? (role === 'user' ? 'You' : 'Agent');
  const time = timeLabel(at);
  return (
    <div className={`aj-chat-message aj-chat-message-${role}`}>
      <span className="aj-chat-avatar" aria-hidden="true">
        {role === 'user' ? 'U' : 'A'}
      </span>
      <div className="aj-chat-message-body">
        <div className="aj-chat-meta">
          <span className="aj-chat-author">{label}</span>
          {time === undefined ? null : <time dateTime={at}>{time}</time>}
        </div>
        {role === 'user' ? (
          <div className="aj-chat-bubble">
            <span className="aj-chat-user-text">{text}</span>
          </div>
        ) : (
          <Content className="aj-chat-markdown">
            <Markdown
              remarkPlugins={REMARK_PLUGINS}
              rehypePlugins={REHYPE_PLUGINS}
              skipHtml
              components={MARKDOWN_COMPONENTS}
            >
              {text}
            </Markdown>
          </Content>
        )}
      </div>
    </div>
  );
}
