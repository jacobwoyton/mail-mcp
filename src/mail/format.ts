import { randomBytes } from 'node:crypto';
import { convert } from 'html-to-text';

export const MAX_BODY_BYTES = 50_000;
export const MAX_HTML_CHARS = 500_000;
const TAG = 'untrusted_email_content';

const MAX_OPEN_TAGS = 2_000;
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/** Upper bound on nesting depth in one linear pass; the HTML parser itself takes quadratic time on deep nesting. */
function isTooDeep(html: string): boolean {
  const open = new Map<string, number>();
  let total = 0;
  for (const [, slash, rawName] of html.matchAll(/<(\/?)([a-z][^\s/>]*)/gi)) {
    const name = rawName.toLowerCase();
    if (VOID_TAGS.has(name)) continue;
    const count = open.get(name) ?? 0;
    if (!slash) {
      open.set(name, count + 1);
      if (++total > MAX_OPEN_TAGS) return true;
    } else if (count > 0) {
      open.set(name, count - 1);
      total--;
    }
  }
  return false;
}

/** Crude linear fallback: drops everything between "<" and ">". */
function stripTags(html: string): string {
  return html
    .split('<')
    .map((part, i) => (i === 0 ? part : part.slice(part.indexOf('>') + 1)))
    .filter((part) => part.trim())
    .join(' ');
}

export function htmlToText(input: string): string {
  const html = input.slice(0, MAX_HTML_CHARS);
  if (isTooDeep(html)) return stripTags(html);
  return convert(html, {
    wordwrap: false,
    // Mail HTML is untrusted: bound the work one crafted message can cause.
    limits: { maxDepth: 200, maxChildNodes: 20_000 },
    selectors: [
      { selector: 'img', format: 'skip' },
      { selector: 'a', options: { hideLinkHrefIfSameAsText: true } },
    ],
  });
}

export function truncateUtf8(text: string, maxBytes = MAX_BODY_BYTES): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, truncated: false };
  let cut = buf.subarray(0, maxBytes).toString('utf8');
  if (cut.endsWith('�')) cut = cut.slice(0, -1);
  return { text: `${cut}\n[… truncated]`, truncated: true };
}

export function snippet(text: string, max = 200): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed;
}

/**
 * Wraps third-party text between tags carrying a random id. Embedded tag names are rewritten, and the id stops
 * look-alike closing tags (zero-width characters, homoglyphs, ...) from passing as the real end of the block.
 */
export function wrapUntrusted(text: string): string {
  const id = randomBytes(8).toString('hex');
  const safe = text.replace(/untrusted_email_content/gi, 'untrusted-email-content');
  return `<${TAG} id="${id}">\n${safe}\n</${TAG} id="${id}">`;
}

export function formatAddress(a?: { name?: string; address?: string }): string {
  if (!a) return '';
  if (a.name && a.address) return `${a.name} <${a.address}>`;
  return a.address ?? a.name ?? '';
}

/** ISO-8601 string for a date-like value, or null when missing or unparseable. */
export function toIsoDate(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const d = value instanceof Date ? value : new Date(value as string | number);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function parseMessageIds(header: string): string[] {
  return header.match(/<[^<>\s]+>/g) ?? [];
}

export interface ReplySource {
  messageId: string | null;
  references: string[];
  subject: string;
}

export function buildReplyHeaders(src: ReplySource): { inReplyTo?: string; references?: string; subject: string } {
  const subject = /^re:/i.test(src.subject.trim()) ? src.subject : `Re: ${src.subject}`;
  if (!src.messageId) return { subject };
  const refs = [...new Set([...src.references, src.messageId])];
  return { inReplyTo: src.messageId, references: refs.join(' '), subject };
}
