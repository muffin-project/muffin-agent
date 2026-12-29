import { describe, expect, it } from 'vitest';
import {
  extractMainContent,
  isCheapExtractionShape,
  isGenericContentType,
  isHtmlContentType,
  isSuspectedShell,
  looksLikeHtml,
  pageTitleFromHtml,
  withPageTitle,
} from './extract.js';

describe('isHtmlContentType', () => {
  it('accepts text/html, with or without a charset suffix', () => {
    expect(isHtmlContentType('text/html')).toBe(true);
    expect(isHtmlContentType('text/html; charset=utf-8')).toBe(true);
  });

  it('accepts application/xhtml+xml', () => {
    expect(isHtmlContentType('application/xhtml+xml')).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(isHtmlContentType('TEXT/HTML')).toBe(true);
    expect(isHtmlContentType('Text/Html; Charset=UTF-8')).toBe(true);
  });

  it('rejects a JSON API response', () => {
    expect(isHtmlContentType('application/json')).toBe(false);
  });

  it('rejects a plain-text response', () => {
    expect(isHtmlContentType('text/plain')).toBe(false);
    expect(isHtmlContentType('text/plain; charset=utf-8')).toBe(false);
  });

  it('rejects a CSV response', () => {
    expect(isHtmlContentType('text/csv')).toBe(false);
  });

  it('rejects a near-miss mime type rather than substring-matching it', () => {
    expect(isHtmlContentType('text/html-fragment')).toBe(false);
    expect(isHtmlContentType('application/xhtml+xml+extra')).toBe(false);
  });

  it('rejects a missing or empty content-type', () => {
    expect(isHtmlContentType(null)).toBe(false);
    expect(isHtmlContentType('')).toBe(false);
  });
});

describe('extractMainContent', () => {
  const ARTICLE_HTML = `<!doctype html>
<html>
<head>
  <title>Sample article about muffins</title>
  <style>body { font-family: sans-serif; } .nav { display: flex; }</style>
  <script>window.dataLayer = window.dataLayer || []; function track(){ console.log('tracked'); }</script>
</head>
<body>
  <nav class="site-nav">
    <a href="/">Home</a>
    <a href="/about">About</a>
    <a href="/contact">Contact</a>
  </nav>
  <div class="cookie-banner">This site uses cookies. <button>Accept</button></div>
  <main>
    <article>
      <h1>How to bake a proper muffin</h1>
      <p>A good muffin starts with cold butter and a light hand. Overmixing the batter
      develops gluten and produces a tough, chewy crumb instead of a tender one.</p>
      <p>Bake at 200 degrees Celsius for eighteen to twenty minutes, until a skewer
      inserted in the centre comes out clean.</p>
    </article>
  </main>
  <footer>
    <p>Copyright 2026 Muffin Bakery. All rights reserved.</p>
    <ul class="social"><li>Twitter</li><li>Instagram</li></ul>
  </footer>
  <script src="https://analytics.example.com/tracker.js"></script>
</body>
</html>`;

  it('keeps the article text and drops nav, cookie banner, footer, script and style', async () => {
    const content = await extractMainContent(ARTICLE_HTML, 'https://example.com/muffins');
    expect(content).not.toBeNull();
    expect(content).toContain('cold butter');
    expect(content).toContain('skewer');
    expect(content).not.toContain('Home');
    expect(content).not.toContain('cookies');
    expect(content).not.toContain('Twitter');
    expect(content).not.toContain('dataLayer');
    expect(content).not.toContain('font-family');
  });

  it('does not need the plausibility floor to accept a real, compact article behind heavy navigation', async () => {
    const navLinks = Array.from(
      { length: 60 },
      (_, i) =>
        `<li><a href="/page${i}">Category ${i} — browse our catalogue section ${i}</a></li>`,
    ).join('\n');
    const html = `<!doctype html>
<html><head><title>A real short article</title></head><body>
<header><nav><ul>${navLinks}</ul></nav></header>
<main><article>
<h1>A real short article</h1>
<p>This paragraph is genuinely the content of the page, and it should survive extraction
even though the surrounding navigation is much larger in raw byte count than the article itself.</p>
<p>A second paragraph adds enough real prose that the extracted result comfortably clears
any reasonable plausibility floor a caller might apply to the ratio between input and output.</p>
</article></main>
<footer><p>footer boilerplate</p></footer>
</body></html>`;
    expect(html.length).toBeGreaterThan(2_000); // exercises the floor, not just the zero-content case
    const content = await extractMainContent(html, 'https://example.com/article');
    expect(content).not.toBeNull();
    expect(content).toContain('genuinely the content');
  });

  it('returns null rather than throwing on input with nothing an HTML parser can root a document in', async () => {
    await expect(extractMainContent('', 'https://example.com/')).resolves.toBeNull();
    await expect(extractMainContent('   \n  ', 'https://example.com/')).resolves.toBeNull();
    await expect(
      extractMainContent(
        JSON.stringify({ hello: 'world', items: [1, 2, 3] }),
        'https://example.com/',
      ),
    ).resolves.toBeNull();
    await expect(
      extractMainContent(
        'just some plain text, no markup of any kind here at all.',
        'https://example.com/',
      ),
    ).resolves.toBeNull();
  });

  it('returns null when the document has no body content to extract', async () => {
    const content = await extractMainContent('<html>ciao</html>', 'https://example.com/');
    expect(content).toBeNull();
  });

  it('returns null when extraction is implausibly small next to a substantial input', async () => {
    const navLinks = Array.from(
      { length: 40 },
      (_, i) =>
        `<li><a href="/page${i}">Category ${i} — browse our catalogue section ${i}</a></li>`,
    ).join('\n');
    const html = `<!doctype html>
<html><head><title>x</title></head><body>
<header><nav><ul>${navLinks}</ul></nav></header>
<main><p>Page not found.</p></main>
<footer><p>footer</p></footer>
</body></html>`;
    expect(html.length).toBeGreaterThan(2_000);
    const content = await extractMainContent(html, 'https://example.com/missing');
    expect(content).toBeNull();
  });

  it('keeps the HTML title for an example.com-style page whose body omits it', async () => {
    const html = `<!doctype html>
<html>
<head>
    <title>Example Domain</title>
    <meta charset="utf-8" />
    <meta http-equiv="Content-type" content="text/html; charset=utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
</head>
<body>
<div>
    <h1>Example Domain</h1>
    <p>This domain is for use in illustrative examples in documents. You may use this
    domain in literature without prior coordination or asking for permission.</p>
    <p><a href="https://www.iana.org/domains/example">More information...</a></p>
</div>
</body>
</html>`;
    const content = await extractMainContent(html, 'https://example.com/');
    expect(content).not.toBeNull();
    expect(content).toMatch(/^# Example Domain\n/);
    expect(content).toContain('illustrative examples');
    expect(content).not.toMatch(/# Example Domain[\s\S]*# Example Domain/);
  });

  it('withPageTitle does not duplicate a title the body already opens with', () => {
    expect(withPageTitle('Example Domain', '# Example Domain\n\nHello.')).toBe(
      '# Example Domain\n\nHello.',
    );
    expect(
      pageTitleFromHtml({ querySelector: () => ({ textContent: '  Example Domain  ' }) }, ''),
    ).toBe('Example Domain');
  });
});

describe('generic content-type and HTML sniff (C4)', () => {
  it('generic means absent or the binary bucket, nothing declared', () => {
    expect(isGenericContentType(null)).toBe(true);
    expect(isGenericContentType('')).toBe(true);
    expect(isGenericContentType('application/octet-stream')).toBe(true);
    expect(isGenericContentType('application/octet-stream; charset=binary')).toBe(true);
    expect(isGenericContentType('text/plain')).toBe(false);
    expect(isGenericContentType('application/json')).toBe(false);
    expect(isGenericContentType('text/html')).toBe(false);
  });

  it('sniffs only documents that open as HTML', () => {
    expect(looksLikeHtml('<!doctype html><html>…')).toBe(true);
    expect(looksLikeHtml('  \n<html lang="it">…')).toBe(true);
    expect(looksLikeHtml('\uFEFF<head>…')).toBe(true);
    expect(looksLikeHtml('<!-- generato --><!doctype html>…')).toBe(true);
    expect(looksLikeHtml('<?xml version="1.0"?><html>…')).toBe(true);
    expect(looksLikeHtml('{"html": "<html>"}')).toBe(false);
    expect(looksLikeHtml('testo che cita <html> più avanti')).toBe(false);
    expect(looksLikeHtml('<htmlx>non è html</htmlx>')).toBe(false);
    expect(looksLikeHtml('')).toBe(false);
  });
});

describe('isSuspectedShell (C4)', () => {
  const shell =
    '<!doctype html><html><head><script src="/app.js"></script></head>' +
    `<body><div id="root"></div><script>${'x'.repeat(3_000)}</script></body></html>`;

  it('scripts, empty mount, no extraction: suspected shell', () => {
    expect(isSuspectedShell(shell, null)).toBe(true);
  });

  it('a real extraction is never a shell, however script-heavy', () => {
    expect(isSuspectedShell(shell, 'contenuto vero '.repeat(40))).toBe(false);
  });

  it('no scripts, no shell verdict', () => {
    expect(isSuspectedShell('<html><body></body></html>', null)).toBe(false);
  });

  it('visible text past the threshold is raw content, not a shell', () => {
    const page = `<html><head><script src="/a.js"></script></head><body><p>${'parola '.repeat(80)}</p></body></html>`;
    expect(isSuspectedShell(page, null)).toBe(false);
  });

  it('an unclosed script does not hang or inflate the visible count', () => {
    const hostile = `<html><body><script>${'<p>testo nascosto</p>'.repeat(500)}`;
    expect(isSuspectedShell(hostile, null)).toBe(true);
  });
});

describe('extraction shape pre-scan and worker bound (C4 fix)', () => {
  it('admits a large article behind heavy nav and script inline', () => {
    const nav = `<nav>${'<a href="/x">link di navigazione lungo</a>'.repeat(2_500)}</nav>`;
    const script = `<script>${'var x={a:1};'.repeat(8_000)}</script>`;
    const article =
      '<main><article><h1>Il titolo vero</h1>' +
      '<p>Un paragrafo sostanziale con contenuto vero da estrarre.</p>'.repeat(12) +
      '</article></main>';
    const html = `<!doctype html><html><head><title>Il titolo vero</title>${script}</head><body>${nav}${article}</body></html>`;
    expect(isCheapExtractionShape(html)).toBe(true);
  });

  it('refuses deep nesting, however small the page', () => {
    const nested = `<html><body>${'<div>'.repeat(500)}testo${'</div>'.repeat(500)}</body></html>`;
    expect(isCheapExtractionShape(nested)).toBe(false);
  });

  it('bogus closing tags cannot talk the depth down', () => {
    // 150 real opens, 150 closes that match nothing, 100 more opens:
    // true depth 250, whatever the closes claim.
    const html =
      `<html><body>${'<div>'.repeat(150)}${'</span>'.repeat(150)}` +
      `${'<div>'.repeat(100)}testo</body></html>`;
    expect(isCheapExtractionShape(html)).toBe(false);
  });

  it('refuses element floods the raw cap would have admitted', () => {
    expect(
      isCheapExtractionShape(`<html><body>${'<div>testo</div>'.repeat(6_000)}</body></html>`),
    ).toBe(false);
    expect(
      isCheapExtractionShape(
        `<html><body>${'<img src="/x.png" alt="testo">'.repeat(3_000)}</body></html>`,
      ),
    ).toBe(false);
  });

  it('refuses an entity flood hiding in one text run (judge round 2)', () => {
    // ~380,000 `&amp;` at the raw cap scored as one capped text run and
    // extracted synchronously in ≈6.4s; entity decoding is per-reference
    // work, so the pre-scan charges every `&`.
    const entityFlood = `<html><body><p>${'&amp;'.repeat(380_000)}</p></body></html>`;
    expect(entityFlood.length).toBeGreaterThan(1_900_000);
    expect(isCheapExtractionShape(entityFlood)).toBe(false);
    // The same flood wearing an attribute, and in title content where
    // entities also decode.
    expect(
      isCheapExtractionShape(
        `<html><body><div title="${'&amp;'.repeat(100_000)}">testo</div></body></html>`,
      ),
    ).toBe(false);
    expect(
      isCheapExtractionShape(
        `<html><head><title>${'&amp;'.repeat(100_000)}</title></head><body>testo</body></html>`,
      ),
    ).toBe(false);
  });

  it('a long plain-text run stays cheap, and ordinary entities do not condemn a page', () => {
    const plain = `<html><body><p>${'parola '.repeat(270_000)}</p></body></html>`;
    expect(plain.length).toBeGreaterThan(1_800_000);
    expect(isCheapExtractionShape(plain)).toBe(true);
    const ordinary =
      `<html><body><main><p>${'pane &amp; vino&nbsp;rosso, caffè &lt;3. '.repeat(1_000)}</p>` +
      `<a href="/cerca?a=1&amp;b=2">cerca</a></main></body></html>`;
    expect(isCheapExtractionShape(ordinary)).toBe(true);
  });

  it('script and comment content does not condemn a cheap page', () => {
    const script = `<script>${'var s = "<div><div><div>";'.repeat(5_000)}</script>`;
    const comment = `<!-- ${'<div>'.repeat(5_000)} -->`;
    const html = `<html><head>${script}</head><body>${comment}<main><p>${'contenuto vero '.repeat(40)}</p></main></body></html>`;
    expect(isCheapExtractionShape(html)).toBe(true);
  });

  it('an expensive but legitimate shape still extracts, in the worker', async () => {
    // Depth 300: refused inline, extracted by the terminable worker.
    const html =
      `<html><body>${'<div>'.repeat(300)}<main><article><h1>Titolo profondo</h1>` +
      `<p>${'Contenuto vero annidato in profondità, abbastanza lungo da essere plausibile. '.repeat(8)}</p>` +
      `</article></main>${'</div>'.repeat(300)}</body></html>`;
    expect(isCheapExtractionShape(html)).toBe(false);
    // Generous deadline: this test proves worker wiring, not the bound
    // (the hostile test below proves the bound), and worker spawn under
    // the source loader is the slow part on a throttled host.
    const content = await extractMainContent(html, 'https://example.com/profondo', {
      workerTimeoutMs: 15_000,
    });
    expect(content).not.toBeNull();
    expect(content).toContain('Contenuto vero annidato');
  });

  it('hostile nesting returns null by the worker deadline, not by finishing', async () => {
    const html = `<html><body>${'<div>'.repeat(380_000)}testo</body></html>`;
    expect(html.length).toBeGreaterThan(1_900_000);
    const started = Date.now();
    const content = await extractMainContent(html, 'https://example.com/ostile', {
      workerTimeoutMs: 1_000,
    });
    expect(content).toBeNull();
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
