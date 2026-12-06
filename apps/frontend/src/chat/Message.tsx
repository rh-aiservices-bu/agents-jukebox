/**
 * One chat message (#359, M24). User text is rendered as plain text only —
 * never Markdown, never HTML (`**` stays literal). Agent text is untrusted
 * output and goes through `react-markdown` + `remark-gfm` +
 * `rehype-sanitize` with raw HTML dropped (`skipHtml`, no `rehype-raw`, no
 * `dangerouslySetInnerHTML`); links open in a new tab with
 * `rel="noopener noreferrer"` and only safe protocols survive
 * (`defaultUrlTransform` + the sanitiser).
 */
import { Content, ContentVariants, Label } from '@patternfly/react-core';
import type { ReactElement } from 'react';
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
};

export interface MessageProps {
  role: 'user' | 'agent';
  authorName?: string;
  text: string;
}

export function Message({ role, authorName, text }: MessageProps): ReactElement {
  const label = authorName ?? (role === 'user' ? 'You' : 'Agent');
  return (
    <div className="pf-v6-u-display-flex pf-v6-u-flex-direction-column">
      <Label isCompact>{label}</Label>
      {role === 'user' ? (
        <Content component={ContentVariants.p} className="aj-chat-user-text">
          {text}
        </Content>
      ) : (
        <Content>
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
  );
}
