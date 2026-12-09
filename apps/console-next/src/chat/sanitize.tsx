/**
 * The one safe Markdown pipeline (#522). Agent text is untrusted: raw HTML is
 * dropped (`skipHtml`, no `rehype-raw`, no `dangerouslySetInnerHTML`), images
 * are removed from the schema (a prompt-injected agent must not turn into a
 * viewer-IP beacon), and links open in a new tab with noopener/noreferrer.
 * The preview's Markdown uses the same pipeline.
 */
import type { Components, Options as MarkdownOptions } from 'react-markdown';
import rehypeSanitize, { defaultSchema, type Options as SanitizeOptions } from 'rehype-sanitize';

export const SANITIZE_SCHEMA: SanitizeOptions = {
  ...defaultSchema,
  tagNames: (defaultSchema.tagNames ?? []).filter((tagName) => tagName !== 'img'),
};

export const MARKDOWN_COMPONENTS: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
};

export const MARKDOWN_REHYPE_PLUGINS: NonNullable<MarkdownOptions['rehypePlugins']> = [
  [rehypeSanitize, SANITIZE_SCHEMA],
];
