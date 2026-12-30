import sanitizeHtml from 'sanitize-html';
import { marked } from 'marked';

export const EMAIL_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: [
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'p', 'br', 'hr',
    'strong', 'em', 'del', 'code', 'pre',
    'ul', 'ol', 'li', 'blockquote',
    'a', 'table', 'thead', 'tbody', 'tr', 'th', 'td',
  ],
  allowedAttributes: {
    a: ['href', 'target', 'rel', 'style'],
    '*': ['style'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedStyles: {
    '*': {
      color: [/^#[0-9a-fA-F]{3,6}$/],
      'background-color': [/^#[0-9a-fA-F]{3,6}$/],
      background: [/^none$/, /^#[0-9a-fA-F]{3,6}$/],
      'font-family': [/^[a-zA-Z, ]+$/],
      'font-size': [/^\d+(?:px|em)$/],
      margin: [/^[\d\s.]+(?:px|em)?$/],
      padding: [/^\d+px$/],
      'padding-left': [/^\d+px$/],
      border: [/^none$/, /^.+$/],
      'border-top': [/^.+$/],
      'border-left': [/^.+$/],
      'border-collapse': [/^collapse$/],
      'border-radius': [/^\d+px$/],
      'overflow-x': [/^auto$/],
      width: [/^100%$/],
      'text-align': [/^left$/],
    },
  },
};

const EMAIL_INLINE_STYLES: Record<string, string> = {
  h1: 'margin:0 0 12px;font-family:Georgia,serif;font-size:22px;color:#1a1a1a;',
  h2: 'margin:16px 0 10px;font-family:Georgia,serif;font-size:19px;color:#1a1a1a;',
  h3: 'margin:14px 0 8px;font-family:Georgia,serif;font-size:17px;color:#1a1a1a;',
  h4: 'margin:12px 0 8px;font-family:Georgia,serif;font-size:15px;color:#1a1a1a;',
  h5: 'margin:12px 0 8px;font-size:14px;color:#1a1a1a;',
  h6: 'margin:12px 0 8px;font-size:13px;color:#1a1a1a;',
  p: 'margin:0 0 12px;',
  ul: 'margin:0 0 12px;padding-left:22px;',
  ol: 'margin:0 0 12px;padding-left:22px;',
  li: 'margin:0 0 6px;',
  blockquote: 'margin:0 0 12px;padding-left:14px;border-left:3px solid #ddd;color:#666;',
  pre: 'margin:0 0 12px;padding:12px;background:#f4f4f4;border-radius:4px;overflow-x:auto;',
  code: 'background:#f4f4f4;border-radius:3px;padding:2px 5px;font-size:0.9em;',
  hr: 'border:none;border-top:1px solid #ddd;margin:16px 0;',
  table: 'border-collapse:collapse;width:100%;margin:0 0 12px;',
  th: 'border:1px solid #ddd;padding:6px 10px;text-align:left;',
  td: 'border:1px solid #ddd;padding:6px 10px;',
};

const CODE_IN_PRE_MARK = 'data-nks-in-pre';
const CODE_IN_PRE_STYLE = 'background:none;padding:0;';
const LINK_STYLE = 'color:#1a3080;';

function styled(style: string): sanitizeHtml.Transformer {
  return (tagName, attribs) => ({ tagName, attribs: { ...attribs, style } });
}

const INLINE_STYLE_TRANSFORMS: Record<string, sanitizeHtml.Transformer> = {
  ...Object.fromEntries(Object.entries(EMAIL_INLINE_STYLES).map(([tag, style]) => [tag, styled(style)])),
  code: (tagName, attribs) => {
    const inPre = CODE_IN_PRE_MARK in attribs;
    const { [CODE_IN_PRE_MARK]: _mark, ...rest } = attribs;
    return { tagName, attribs: { ...rest, style: inPre ? CODE_IN_PRE_STYLE : EMAIL_INLINE_STYLES.code } };
  },
  a: (tagName, attribs) => ({ tagName, attribs: { ...attribs, target: '_blank', rel: 'noopener', style: LINK_STYLE } }),
};

export function renderEmailMarkdown(markdown: string): { html: string; markdown: string } {
  const parsed = marked.parse(markdown.trim(), { breaks: true, gfm: true, async: false });
  const withPreMarks = parsed.replace(/<pre><code(?=[\s>])/g, `<pre><code ${CODE_IN_PRE_MARK}="1"`);
  const html = sanitizeHtml(withPreMarks, { ...EMAIL_SANITIZE_OPTIONS, transformTags: INLINE_STYLE_TRANSFORMS });
  return { html, markdown };
}
