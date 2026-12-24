import { describe, expect, it } from 'vitest';
import { htmlToText } from '../../src/mail/format.js';

describe('crafted HTML', () => {
  it.each([
    ['deeply nested', '<div>'.repeat(200_000) + 'x'],
    ['very wide', '<p>x</p>'.repeat(125_000)],
    ['unclosed inline tags', '<a><b>'.repeat(160_000)],
    ['nested tables', '<table><tr><td>'.repeat(60_000)],
    ['mixed optional tags', '<p><li>'.repeat(70_000)],
    ['mismatched closing tags', '<b></i>'.repeat(70_000)],
    ['many unclosed brackets', '<'.repeat(500_000)],
    ['just under the nesting limit', '<div>'.repeat(1_999) + 'x'],
    ['nested lists', '<ul><li>'.repeat(120_000)],
  ])('%s input finishes quickly without crashing', (_name, html) => {
    const start = performance.now();
    expect(typeof htmlToText(html)).toBe('string');
    const ms = performance.now() - start;
    if (process.env.SHOW_TIMES) console.log(`TIME ${_name} ${Math.round(ms)}ms`);
    expect(ms).toBeLessThan(1000);
  }, 20_000);

  it('still returns the text of a mail that is nested too deeply', () => {
    expect(htmlToText('<div>'.repeat(5_000) + 'Hallo <b>Welt</b>')).toMatch(/Hallo\s+Welt/);
  });

  it('keeps the text of an ordinary newsletter', () => {
    const rows = Array.from({ length: 300 }, (_, i) => `<tr><td><p>Zeile ${i}</p></td></tr>`).join('');
    const text = htmlToText(`<html><body><table>${rows}</table></body></html>`);
    expect(text).toContain('Zeile 0');
    expect(text).toContain('Zeile 299');
  });
});
