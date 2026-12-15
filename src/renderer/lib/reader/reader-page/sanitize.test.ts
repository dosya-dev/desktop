import { describe, expect, it } from 'vitest';
import { isExternalResource, sanitizeCss, sanitizeMarkup } from './sanitize';

const XHTML = (body: string, head = '') => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>t</title>${head}</head><body>${body}</body></html>`;

const clean = (body: string, head = '', type = 'application/xhtml+xml') => sanitizeMarkup(XHTML(body, head), type);

// Bounty (reader isolation): chapters are untrusted (X)HTML framed same-origin
// by foliate-js. These pin what is removed before a chapter becomes a blob:
// document - and, as importantly, what is kept so books still render.
describe('chapter sanitiser: removes what can execute, navigate or phone home', () => {
  it('drops scripts, inline and external', () => {
    const out = clean('<script>alert(1)</script><script src="https://www.googletagmanager.com/gtm.js"></script><p>x</p>').markup;
    expect(out).not.toMatch(/<script/i);
    expect(out).toContain('<p>x</p>');
  });

  it('drops inline event handlers, in HTML and SVG', () => {
    const out = clean('<img src="blob:x" onerror="alert(1)"/><svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="1" onbegin="x()"/></svg>').markup;
    expect(out).not.toMatch(/\son\w+=/i);
    expect(out).toContain('src="blob:x"');
  });

  it('drops javascript: URLs, including obfuscated ones', () => {
    const out = clean('<a href="javascript:alert(1)">a</a><a href=" jav&#x09;ascript:alert(1)">b</a><a href="JaVaScRiPt:x">c</a>').markup;
    expect(out).not.toMatch(/javascript/i);
    expect(out).toContain('>a</a>');
  });

  it('drops frames, objects, embeds, base and http-equiv metas', () => {
    const out = clean(
      '<iframe src="blob:a"></iframe><object data="blob:b"></object><embed src="blob:c"/><p>k</p>',
      '<base href="https://evil.example/"/><meta http-equiv="refresh" content="0;url=javascript:alert(1)"/><meta charset="utf-8"/>',
    ).markup;
    expect(out).not.toMatch(/<(iframe|object|embed|base)\b/i);
    expect(out).not.toMatch(/http-equiv/i);
    expect(out).toContain('<p>k</p>');
  });

  it('drops external resource URLs but keeps blob:, data: and relative ones', () => {
    const out = clean(
      '<img src="https://tracker.example/p.gif"/><img src="//tracker.example/p.gif"/><img src="blob:keep"/><img src="data:image/png;base64,AAAA"/>'
      + '<video poster="http://x.example/p.jpg"></video><img srcset="blob:a 1x, https://x.example/b.png 2x"/>',
      '<link rel="stylesheet" href="https://fonts.example/x.css"/><link rel="stylesheet" href="blob:css"/>',
    ).markup;
    expect(out).not.toMatch(/tracker\.example|x\.example|fonts\.example/);
    expect(out).toContain('src="blob:keep"');
    expect(out).toContain('src="data:image/png;base64,AAAA"');
    expect(out).toContain('href="blob:css"');
  });

  it('drops external SVG references and href-animating SVG', () => {
    const out = clean('<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="https://x.example/i.png"/><use href="https://x.example/s.svg#a"/><a xlink:href="#n"><set attributeName="href" to="javascript:alert(1)"/>t</a></svg>').markup;
    expect(out).not.toContain('x.example');
    expect(out).not.toMatch(/<set\b/);
    expect(out).not.toContain('javascript');
  });

  it('neutralises external url() and @import in CSS', () => {
    expect(sanitizeCss('a{background:url("https://x.example/a.png")} b{background:url(blob:k)}'))
      .toBe('a{background:url()} b{background:url(blob:k)}');
    expect(sanitizeCss('@import "https://x.example/a.css"; p{}')).toBe('p{}');
    const out = clean('<p style="background:url(//x.example/a)">s</p>', '<style>body{background:url(https://x.example/b)}</style>').markup;
    expect(out).not.toContain('x.example');
  });

  it('drops an external xml-stylesheet processing instruction', () => {
    const markup = `<?xml version="1.0"?><?xml-stylesheet href="https://x.example/a.css" type="text/css"?>${XHTML('<p>p</p>').replace(/^<\?xml[^>]*\?>/, '')}`;
    const out = sanitizeMarkup(markup, 'application/xhtml+xml').markup;
    expect(out).not.toContain('x.example');
  });

  it('sanitises plain HTML chapters (MOBI, TXT) and malformed XHTML the same way', () => {
    const html = sanitizeMarkup('<html><body><p>x</p><script>alert(1)</script><img src=x onerror=alert(1)></body></html>', 'text/html');
    expect(html.type).toBe('text/html');
    expect(html.markup).not.toMatch(/<script|onerror/i);
    const broken = sanitizeMarkup('<html><body><p>unclosed<script>alert(1)</script></body>', 'application/xhtml+xml');
    expect(broken.type).toBe('text/html');
    expect(broken.markup).not.toMatch(/<script/i);
  });

  it('treats an unknown or missing type as HTML, never passes it through', () => {
    const out = sanitizeMarkup('<p>x</p><script>alert(1)</script>', '');
    expect(out.type).toBe('text/html');
    expect(out.markup).not.toMatch(/<script/i);
  });
});

describe('chapter sanitiser: keeps the book intact', () => {
  it('keeps internal links, anchors, epub:type and external <a> links (handed to the host)', () => {
    const out = clean('<p id="n1"><a epub:type="noteref" href="notes.xhtml#n1">1</a> <a href="#top">top</a> <a href="https://example.com/">site</a></p>').markup;
    expect(out).toContain('href="notes.xhtml#n1"');
    expect(out).toContain('epub:type="noteref"');
    expect(out).toContain('href="#top"');
    expect(out).toContain('href="https://example.com/"');
    expect(out).toContain('id="n1"');
  });

  it('keeps XHTML as XHTML, with namespaces, SVG and MathML', () => {
    const r = clean('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><rect width="1" height="1"/></svg><math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>');
    expect(r.type).toBe('application/xhtml+xml');
    expect(r.markup).toContain('xmlns:epub="http://www.idpf.org/2007/ops"');
    expect(r.markup).toContain('<rect');
    expect(r.markup).toContain('<mi>x</mi>');
  });

  it('keeps inline styles, viewport metas and blob stylesheets', () => {
    const r = clean('<p style="color:red">c</p>', '<meta name="viewport" content="width=600, height=800"/><style>p{margin:0}</style>');
    expect(r.markup).toContain('style="color:red"');
    expect(r.markup).toContain('name="viewport"');
    expect(r.markup).toContain('p{margin:0}');
  });

  it('classifies URLs', () => {
    expect(isExternalResource('https://a')).toBe(true);
    expect(isExternalResource('//a')).toBe(true);
    expect(isExternalResource('ftp://a')).toBe(true);
    expect(isExternalResource('blob:https://app/x')).toBe(false);
    expect(isExternalResource('data:image/png;base64,')).toBe(false);
    expect(isExternalResource('images/a.png')).toBe(false);
    expect(isExternalResource('#x')).toBe(false);
  });
});
