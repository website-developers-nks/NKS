import { escapeHtml } from '../email/layout';

export const EMAIL_PLACEHOLDERS = ['firstName', 'lastName', 'fullName', 'email'] as const;

export type EmailPlaceholder = (typeof EMAIL_PLACEHOLDERS)[number];

export type PlaceholderValues = Record<string, string>;

const NAME = '[A-Za-z_][A-Za-z0-9_]*';
const TOKEN_PATTERN = new RegExp(`\\{\\{\\s*(?:(#if|/if|else)\\b\\s*(${NAME})?|(${NAME}))\\s*\\}\\}`, 'gi');
const ENCODED_PATTERN = new RegExp(`%7B%7B(?:%20)*(${NAME})(?:%20)*%7D%7D`, 'gi');
const BLOCK_PATTERN = /\{\{\s*(?:#if|\/if|else)\b/i;

type TemplateNode =
  | { kind: 'text'; text: string }
  | { kind: 'var'; name: string; raw: string }
  | { kind: 'if'; name: string; then: TemplateNode[]; otherwise: TemplateNode[] };

export class TemplateSyntaxError extends Error {}

function parse(text: string): TemplateNode[] {
  const root: TemplateNode[] = [];
  const stack: Array<{ node: Extract<TemplateNode, { kind: 'if' }>; inElse: boolean }> = [];
  const target = () => {
    const top = stack[stack.length - 1];
    if (!top) return root;
    return top.inElse ? top.node.otherwise : top.node.then;
  };

  let last = 0;
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const index = match.index ?? 0;
    if (index > last) target().push({ kind: 'text', text: text.slice(last, index) });
    last = index + match[0].length;

    const block = match[1]?.toLowerCase();
    if (!block) {
      target().push({ kind: 'var', name: match[3], raw: match[0] });
      continue;
    }
    if (block === '#if') {
      if (!match[2]) throw new TemplateSyntaxError('Every {{#if}} needs a field name, such as {{#if roommate}}.');
      const node: Extract<TemplateNode, { kind: 'if' }> = { kind: 'if', name: match[2], then: [], otherwise: [] };
      target().push(node);
      stack.push({ node, inElse: false });
      continue;
    }
    const top = stack[stack.length - 1];
    if (block === 'else') {
      if (!top || top.inElse) throw new TemplateSyntaxError('There is an {{else}} without a matching {{#if …}} before it.');
      top.inElse = true;
      continue;
    }
    if (!top) throw new TemplateSyntaxError('There is an {{/if}} without a matching {{#if …}} before it.');
    stack.pop();
  }
  if (last < text.length) target().push({ kind: 'text', text: text.slice(last) });
  if (stack.length) {
    throw new TemplateSyntaxError(`The {{#if ${stack[stack.length - 1].node.name}}} block has no matching {{/if}}.`);
  }
  return root;
}

function collectNames(nodes: TemplateNode[], into: Set<string>) {
  for (const node of nodes) {
    if (node.kind === 'var') into.add(node.name);
    if (node.kind === 'if') {
      into.add(node.name);
      collectNames(node.then, into);
      collectNames(node.otherwise, into);
    }
  }
}

export function canonicalKeys(allowed: readonly string[]): Map<string, string> {
  return new Map(allowed.map((key) => [key.toLowerCase(), key]));
}

export interface TemplateCheck {
  used: string[];
  unknown: string[];
  syntaxError?: string;
}

export function checkTemplate(texts: Array<string | undefined>, allowed: readonly string[] = EMAIL_PLACEHOLDERS): TemplateCheck {
  const keys = canonicalKeys(allowed);
  const used = new Set<string>();
  const unknown = new Set<string>();
  for (const text of texts) {
    if (!text) continue;
    const names = new Set<string>();
    try {
      collectNames(parse(text), names);
    } catch (err) {
      if (err instanceof TemplateSyntaxError) return { used: [], unknown: [], syntaxError: err.message };
      throw err;
    }
    for (const match of text.matchAll(ENCODED_PATTERN)) names.add(match[1]);
    for (const name of names) {
      const key = keys.get(name.toLowerCase());
      if (key) used.add(key);
      else unknown.add(name);
    }
  }
  return { used: [...used], unknown: [...unknown] };
}

export function findUnknownPlaceholders(...texts: Array<string | undefined>): string[] {
  return checkTemplate(texts).unknown;
}

export function findKnownPlaceholders(...texts: Array<string | undefined>): string[] {
  return checkTemplate(texts).used;
}

export function hasTemplateTokens(...texts: Array<string | undefined>): boolean {
  return texts.some((text) => !!text && (new RegExp(TOKEN_PATTERN.source, 'i').test(text) || new RegExp(ENCODED_PATTERN.source, 'i').test(text)));
}

export function hasBlocks(text: string | undefined): boolean {
  return !!text && BLOCK_PATTERN.test(text);
}

export function placeholderValues(user: { firstName?: string; lastName?: string; email?: string }): PlaceholderValues {
  const firstName = (user.firstName ?? '').trim();
  const lastName = (user.lastName ?? '').trim();
  return {
    firstName,
    lastName,
    fullName: [firstName, lastName].filter(Boolean).join(' '),
    email: (user.email ?? '').trim(),
  };
}

function lookup(values: PlaceholderValues) {
  const byLower = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), { key, value }]));
  return (name: string) => byLower.get(name.toLowerCase());
}

function render(nodes: TemplateNode[], find: ReturnType<typeof lookup>, escape: (value: string) => string, missing: Set<string>): string {
  let out = '';
  for (const node of nodes) {
    if (node.kind === 'text') out += node.text;
    else if (node.kind === 'var') {
      const hit = find(node.name);
      if (!hit) out += node.raw;
      else {
        if (!hit.value.trim()) missing.add(hit.key);
        out += escape(hit.value);
      }
    } else {
      const hit = find(node.name);
      const truthy = !!hit && !!hit.value.trim();
      out += render(truthy ? node.then : node.otherwise, find, escape, missing);
    }
  }
  return out;
}

export interface Rendered {
  text: string;
  missing: string[];
}

export function renderText(text: string, values: PlaceholderValues): Rendered {
  const missing = new Set<string>();
  const out = render(parse(text), lookup(values), (value) => value, missing);
  return { text: out, missing: [...missing] };
}

export function renderHtml(html: string, values: PlaceholderValues): Rendered {
  const find = lookup(values);
  const missing = new Set<string>();
  const encoded = html.replace(ENCODED_PATTERN, (whole, name: string) => {
    const hit = find(name);
    if (!hit) return whole;
    if (!hit.value.trim()) missing.add(hit.key);
    return encodeURIComponent(hit.value);
  });
  const out = render(parse(encoded), find, escapeHtml, missing);
  return { text: out, missing: [...missing] };
}

export function fillText(text: string, values: PlaceholderValues): string {
  return renderText(text, values).text;
}

export function fillHtml(html: string, values: PlaceholderValues): string {
  return renderHtml(html, values).text;
}
