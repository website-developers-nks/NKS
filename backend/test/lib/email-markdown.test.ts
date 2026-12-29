import test from 'node:test';
import assert from 'node:assert/strict';
import sanitizeHtml from 'sanitize-html';
import { renderEmailMarkdown, EMAIL_SANITIZE_OPTIONS } from '../../src/lib/email-markdown';

const FIXTURES: Array<{ markdown: string; frontend: string }> = [
  {
    markdown: "Hi **{{firstName}}**\nline2",
    frontend: "<p style=\"margin:0 0 12px;\">Hi <strong>{{firstName}}</strong><br>line2</p>\n",
  },
  {
    markdown: "# Welcome aboard\n\nPlease read the [handbook](https://example.com/handbook \"Guide\") before *Monday*, it's \"important\".\n\n- Item one\n- Item two with ~~old~~ text\n\n1. First\n2. Second\n\n> Note: bring your ID & PAN<script>alert(1)</script>",
    frontend: "<h1 style=\"margin:0 0 12px;font-family:Georgia,serif;font-size:22px;color:#1a1a1a;\">Welcome aboard</h1>\n<p style=\"margin:0 0 12px;\">Please read the <a href=\"https://example.com/handbook\" title=\"Guide\" target=\"_blank\" rel=\"noopener\" style=\"color:#1a3080;\">handbook</a> before <em>Monday</em>, it's \"important\".</p>\n<ul style=\"margin:0 0 12px;padding-left:22px;\">\n<li style=\"margin:0 0 6px;\">Item one</li>\n<li style=\"margin:0 0 6px;\">Item two with <del>old</del> text</li>\n</ul>\n<ol style=\"margin:0 0 12px;padding-left:22px;\">\n<li style=\"margin:0 0 6px;\">First</li>\n<li style=\"margin:0 0 6px;\">Second</li>\n</ol>\n<blockquote style=\"margin:0 0 12px;padding-left:14px;border-left:3px solid #ddd;color:#666;\">\n<p style=\"margin:0 0 12px;\">Note: bring your ID &amp; PAN<script>alert(1)</script></p>\n</blockquote>\n",
  },
  {
    markdown: "Use `npm test` then:\n\n```js\nconst ok = 1 < 2 && \"yes\";\n```\n\n---\n\n| Name | Role |\n| :--- | ---: |\n| {{firstName}} | Analyst |\n\n{{#if team}}Team: **{{team}}**{{else}}No team{{/if}}\n\n## Next steps\n### Day one",
    frontend: "<p style=\"margin:0 0 12px;\">Use <code style=\"background:#f4f4f4;border-radius:3px;padding:2px 5px;font-size:0.9em;\">npm test</code> then:</p>\n<pre style=\"margin:0 0 12px;padding:12px;background:#f4f4f4;border-radius:4px;overflow-x:auto;\"><code class=\"language-js\" style=\"background:none;padding:0;\">const ok = 1 &lt; 2 &amp;&amp; \"yes\";\n</code></pre>\n<hr style=\"border:none;border-top:1px solid #ddd;margin:16px 0;\">\n<table style=\"border-collapse:collapse;width:100%;margin:0 0 12px;\">\n<thead>\n<tr>\n<th align=\"left\" style=\"border:1px solid #ddd;padding:6px 10px;text-align:left;\">Name</th>\n<th align=\"right\" style=\"border:1px solid #ddd;padding:6px 10px;text-align:left;\">Role</th>\n</tr>\n</thead>\n<tbody><tr>\n<td align=\"left\" style=\"border:1px solid #ddd;padding:6px 10px;\">{{firstName}}</td>\n<td align=\"right\" style=\"border:1px solid #ddd;padding:6px 10px;\">Analyst</td>\n</tr>\n</tbody></table>\n<p style=\"margin:0 0 12px;\">{{#if team}}Team: <strong>{{team}}</strong>{{else}}No team{{/if}}</p>\n<h2 style=\"margin:16px 0 10px;font-family:Georgia,serif;font-size:19px;color:#1a1a1a;\">Next steps</h2>\n<h3 style=\"margin:14px 0 8px;font-family:Georgia,serif;font-size:17px;color:#1a1a1a;\">Day one</h3>\n",
  },
];

test('renderEmailMarkdown keeps placeholders, line breaks and returns the markdown', () => {
  const result = renderEmailMarkdown('Hi **{{firstName}}**\nline2');
  assert.ok(result.html.includes('<strong>{{firstName}}</strong>'), result.html);
  assert.ok(result.html.includes('<br />') || result.html.includes('<br>'), result.html);
  assert.equal(result.markdown, 'Hi **{{firstName}}**\nline2');
});

test('renderEmailMarkdown strips scripts', () => {
  const result = renderEmailMarkdown('Hello <script>alert(1)</script> there\n\n<img src=x onerror=alert(1)>');
  assert.ok(!/script/i.test(result.html), result.html);
  assert.ok(!/onerror|<img/i.test(result.html), result.html);
});

test('renderEmailMarkdown matches what the dashboard composer stores for the same markdown', () => {
  for (const fixture of FIXTURES) {
    const stored = sanitizeHtml(fixture.frontend, EMAIL_SANITIZE_OPTIONS);
    const html = renderEmailMarkdown(fixture.markdown).html;
    assert.equal(html, stored);
    assert.equal(sanitizeHtml(html, EMAIL_SANITIZE_OPTIONS), html);
  }
});
