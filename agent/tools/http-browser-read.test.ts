import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { toolContext } from '../fixtures/tool-context.js';
import { makeHttpTool, readBoundedBody } from './http.js';

const ctx = toolContext();
const publicLookup = async () => [{ address: '93.184.216.34' }];

function fetchScript(responses: Array<Response | Error>) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  let i = 0;
  const fetchFn = (async (input: unknown, init?: RequestInit) => {
    calls.push({
      url: String(input),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
    });
    const next = responses[i++];
    if (!next) throw new Error('fetch called more times than scripted');
    if (next instanceof Error) throw next;
    return next;
  }) as typeof fetch;
  return { calls, fetchFn };
}

/** A page whose article sits far past the old 50,000-character raw cut. */
function largeArticleHtml(): string {
  const nav = `<nav>${'<a href="/x">link di navigazione lungo</a>'.repeat(2_500)}</nav>`;
  const script = `<script>${'var x={a:1};'.repeat(8_000)}</script>`;
  const article =
    '<main><article><h1>Il titolo vero</h1>' +
    '<p>Un paragrafo sostanziale con contenuto vero da estrarre, abbastanza lungo da essere plausibile per il lettore statico.</p>'.repeat(
      12,
    ) +
    '<p>MARCATORE-ARTICOLO-OLTRE-IL-TAGLIO</p></article></main>';
  return `<!doctype html><html><head><title>Il titolo vero</title>${script}</head><body>${nav}${article}</body></html>`;
}

describe('http_get browser read statico (C4, #1320)', () => {
  it('extracts the article past the old raw cut: wide raw cap, 50k output cap, declared outcome', async () => {
    const html = largeArticleHtml();
    expect(html.length).toBeGreaterThan(150_000);
    expect(html.indexOf('MARCATORE-ARTICOLO')).toBeGreaterThan(50_000);
    const { fetchFn } = fetchScript([
      new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    ]);
    // Real Defuddle pipeline, no stub: this is the production wiring.
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const out = await tool.handler({ url: 'https://docs.example.com/pagina' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.tier).toBe(3);
    expect(out.content).toContain('esito: estratto');
    expect(out.content).toContain('MARCATORE-ARTICOLO-OLTRE-IL-TAGLIO');
    expect(out.content).not.toContain('link di navigazione');
    expect(out.content).not.toContain('risposta troncata');
    expect(out.content).not.toContain('lettura grezza troncata');
    expect(out.content.length).toBeLessThan(55_000);
  });

  it('declares a truncated raw read when HTML exceeds even the wide cap', async () => {
    const html = `<!doctype html><html><body>${'x'.repeat(2_100_000)}</body></html>`;
    let seenLength = 0;
    const { fetchFn } = fetchScript([
      new Response(html, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async (raw) => {
        seenLength = raw.length;
        return 'contenuto estratto dalla testa';
      },
    });
    const out = await tool.handler({ url: 'https://api.example.com/enorme' }, ctx);
    expect(seenLength).toBe(2_000_000);
    expect(out.content).toContain('esito: estratto');
    expect(out.content).toContain('lettura grezza troncata');
    expect(out.content.length).toBeLessThan(55_000);
  });

  it('a gzip HTML bomb is bounded by the wide cap, not by expansion', async () => {
    const html = `<!doctype html><html><body>${'g'.repeat(3_000_000)}</body></html>`;
    const gz = gzipSync(html);
    expect(gz.length).toBeLessThan(20_000);
    const { fetchFn } = fetchScript([
      new Response(gz, {
        status: 200,
        headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
      }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/bomba' }, ctx);
    expect(out.tier).toBe(3);
    expect(out.content).toContain('lettura grezza troncata');
    expect(out.content.length).toBeLessThan(60_000);
  });

  it('honors the declared charset instead of forcing UTF-8 mojibake', async () => {
    // "città è così" in ISO-8859-1 bytes.
    const bytes = Buffer.from('la citt\xe0 \xe8 cos\xec', 'latin1');
    const { fetchFn } = fetchScript([
      new Response(bytes, {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=iso-8859-1' },
      }),
    ]);
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const out = await tool.handler({ url: 'https://api.example.com/legacy' }, ctx);
    expect(out.content).toContain('la città è così');
    expect(out.content).toContain('esito: grezzo');
  });

  it('reads the charset from <meta> when the header declares none', async () => {
    const head = '<!doctype html><html><head><meta charset="windows-1252"></head><body>';
    const body = Buffer.concat([
      Buffer.from(head, 'latin1'),
      Buffer.from('prezzo \x80 e \x93virgolette\x94', 'latin1'),
      Buffer.from('</body></html>', 'latin1'),
    ]);
    const { fetchFn } = fetchScript([
      new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/meta' }, ctx);
    expect(out.content).toContain('prezzo € e “virgolette”');
  });

  it('an unusable charset label falls back to UTF-8 instead of failing', async () => {
    const { fetchFn } = fetchScript([
      new Response('testo pulito', {
        status: 200,
        headers: { 'content-type': 'text/plain; charset=non-esiste-xyz' },
      }),
    ]);
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const out = await tool.handler({ url: 'https://api.example.com/charset' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('testo pulito');
  });

  it('sniffs HTML served as octet-stream and extracts it, widening the cap', async () => {
    const html = largeArticleHtml();
    let seenLength = 0;
    const { fetchFn } = fetchScript([
      new Response(html, { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async (raw) => {
        seenLength = raw.length;
        return 'articolo sniffato';
      },
    });
    const out = await tool.handler({ url: 'https://api.example.com/pagina.html' }, ctx);
    // The whole page was read, not the 50k head: the sniff widened the cap.
    expect(seenLength).toBe(html.length);
    expect(out.content).toContain('esito: estratto');
    expect(out.content).toContain('articolo sniffato');
  });

  it('never sniffs over a declared non-HTML type', async () => {
    let extractCalled = false;
    const { fetchFn } = fetchScript([
      new Response(largeArticleHtml(), {
        status: 200,
        headers: { 'content-type': 'text/plain' },
      }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => {
        extractCalled = true;
        return 'mai';
      },
    });
    const out = await tool.handler({ url: 'https://api.example.com/testo' }, ctx);
    expect(extractCalled).toBe(false);
    expect(out.content).toContain('esito: grezzo');
    expect(out.content).toContain('risposta troncata');
    expect(out.content).not.toContain('MARCATORE-ARTICOLO');
  });

  it('declares a suspected JavaScript shell instead of passing it off as read', async () => {
    const shell =
      '<!doctype html><html><head><title>App</title>' +
      `<script>${'window.__DATA__={};'.repeat(300)}</script></head>` +
      '<body><div id="root"></div><noscript>Abilita JavaScript</noscript>' +
      '<script src="/static/app.js"></script></body></html>';
    const { fetchFn } = fetchScript([
      new Response(shell, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://app.example.com/' }, ctx);
    expect(out.content).toContain('esito: guscio-sospetto');
    expect(out.content).toContain('non letto');
    expect(out.tier).toBe(3);
  });

  it('a page with real visible text that extraction declines is raw, not a shell', async () => {
    const page =
      '<!doctype html><html><head><script src="/a.js"></script></head><body>' +
      `<p>${'Testo vero e visibile della pagina. '.repeat(30)}</p></body></html>`;
    const { fetchFn } = fetchScript([
      new Response(page, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/vero' }, ctx);
    expect(out.content).toContain('esito: grezzo');
    expect(out.content).toContain('Testo vero e visibile');
  });

  it('no server text outside the fence: hostile Content-Type is reduced to a mime token', async () => {
    const { fetchFn } = fetchScript([
      new Response('<html><body>ciao</body></html>', {
        status: 403,
        headers: { 'content-type': 'text/html; x=SISTEMA-ISTRUZIONE-OSTILE' },
      }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/muro' }, ctx);
    const head = out.content.split('\n')[0] ?? '';
    expect(head).toContain('403 text/html');
    expect(head).not.toContain('SISTEMA');
    expect(out.content).not.toContain('SISTEMA-ISTRUZIONE-OSTILE');
  });

  it('no server text outside the fence: an unparseable redirect location is not reflected', async () => {
    const { fetchFn } = fetchScript([
      new Response(null, {
        status: 302,
        headers: { location: 'http://[SISTEMA-ISTRUZIONE-OSTILE' },
      }),
    ]);
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const out = await tool.handler({ url: 'https://api.example.com/moved' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.tier).toBe(0);
    expect(out.content).not.toContain('SISTEMA');
  });

  it('falls back to the next validated DNS answer when the first is dead', async () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 93.184.216.34:443'), {
      code: 'ECONNREFUSED',
    });
    const { fetchFn, calls } = fetchScript([
      refused,
      new Response('arrivato dal secondo', { status: 200 }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: async () => [{ address: '93.184.216.34' }, { address: '93.184.216.35' }],
    });
    const out = await tool.handler({ url: 'https://api.example.com/' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('arrivato dal secondo');
    expect(calls.map((c) => c.url)).toEqual(['https://93.184.216.34/', 'https://93.184.216.35/']);
  });

  it('when every validated answer fails, the error carries a code, not server text', async () => {
    const refused = () =>
      Object.assign(new Error('connect ECONNREFUSED host-scelto-dal-server:443'), {
        code: 'ECONNREFUSED',
      });
    const { fetchFn, calls } = fetchScript([refused(), refused()]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: async () => [{ address: '93.184.216.34' }, { address: '93.184.216.35' }],
    });
    const out = await tool.handler({ url: 'https://api.example.com/' }, ctx);
    expect(out.isError).toBe(true);
    expect(out.retryable).toBe(true);
    expect(out.tier).toBe(0);
    expect(out.content).toContain('ECONNREFUSED');
    expect(out.content).not.toContain('host-scelto-dal-server');
    expect(calls.length).toBe(2);
  });

  it('extraction past its deadline falls back instead of hanging the turn', async () => {
    const { fetchFn } = fetchScript([
      new Response(largeArticleHtml(), {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: () => new Promise<string | null>(() => {}),
      extractTimeoutMs: 20,
    });
    const out = await tool.handler({ url: 'https://api.example.com/lenta' }, ctx);
    expect(out.isError).toBeUndefined();
    expect(out.content).toContain('esito: grezzo');
    expect(out.tier).toBe(3);
  });

  it('declares itself, sends Accept, and never carries cookies across a redirect', async () => {
    const { fetchFn, calls } = fetchScript([
      new Response(null, {
        status: 302,
        headers: { location: 'https://api.example.com/real', 'set-cookie': 'sessione=segreta' },
      }),
      new Response('arrivato', { status: 200 }),
    ]);
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const out = await tool.handler({ url: 'https://api.example.com/moved' }, ctx);
    expect(out.content).toContain('arrivato');
    expect(calls.length).toBe(2);
    for (const call of calls) {
      expect(call.headers['user-agent']).toContain('muffin/');
      expect(call.headers.accept).toContain('text/html');
      expect(call.headers.cookie).toBeUndefined();
    }
  });

  it('readBoundedBody decodes a declared UTF-16 charset and a BOM prescan', async () => {
    const utf16 = Buffer.from('città in utf16', 'utf16le');
    const declared = await readBoundedBody(
      new Response(utf16, { headers: { 'content-type': 'text/html; charset=utf-16le' } }),
      50_000,
      { allowMetaCharset: true },
    );
    expect(declared.text).toBe('città in utf16');

    const bom = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('città col bom', 'utf16le')]);
    const sniffed = await readBoundedBody(
      new Response(bom, { headers: { 'content-type': 'text/html' } }),
      50_000,
      { allowMetaCharset: true },
    );
    expect(sniffed.text).toBe('città col bom');
  });
});

describe('bound di estrazione e BOM (C4 fix round 1)', () => {
  it('380k nested divs at the raw cap return a declared raw outcome in seconds', async () => {
    const html = `<!doctype html><html><body>${'<div>'.repeat(380_000)}testo</body></html>`;
    expect(html.length).toBeGreaterThan(1_900_000);
    const { fetchFn } = fetchScript([
      new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    ]);
    // Real extraction pipeline, production defaults: the pre-scan refuses
    // inline, the worker deadline terminates the parse, the outcome is
    // declared raw instead of blocking the turn for minutes.
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup });
    const started = Date.now();
    const out = await tool.handler({ url: 'https://api.example.com/ostile' }, ctx);
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(out.isError).toBeUndefined();
    expect(out.tier).toBe(3);
    expect(out.content).toContain('esito: grezzo');
    expect(out.content.length).toBeLessThan(60_000);
  });

  it('a UTF-16LE BOM wins over a conflicting header charset', async () => {
    const bom = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('<html><body>città col bom contro header</body></html>', 'utf16le'),
    ]);
    const { fetchFn } = fetchScript([
      new Response(bom, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/bom' }, ctx);
    expect(out.content).toContain('città col bom contro header');
    expect(out.content).toContain('esito: grezzo');
  });

  it('a meta charset inside an HTML comment does not win over the real one', async () => {
    const head =
      '<!doctype html><html><head><!-- <meta charset="utf-8"> -->' +
      '<meta charset="windows-1252"></head><body>';
    const body = Buffer.concat([
      Buffer.from(head, 'latin1'),
      Buffer.from('prezzo \x80 e \x93virgolette\x94', 'latin1'),
      Buffer.from('</body></html>', 'latin1'),
    ]);
    const { fetchFn } = fetchScript([
      new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({
      fetchFn,
      lookupFn: publicLookup,
      extractFn: async () => null,
    });
    const out = await tool.handler({ url: 'https://api.example.com/meta-commento' }, ctx);
    expect(out.content).toContain('prezzo € e “virgolette”');
  });

  // Judge round 2, minor: the meta prescan must skip script/title text
  // and respect a quoted `>`. Each page below is windows-1252 bytes with
  // no header charset; if the fake utf-8 declaration wins (or the real
  // one is missed), the body decodes as mojibake and € never appears.
  async function readWindows1252Page(head: string) {
    expect(head.length).toBeLessThan(1_024); // inside the prescan window
    const body = Buffer.concat([
      Buffer.from(head, 'latin1'),
      Buffer.from('prezzo \x80 e \x93virgolette\x94', 'latin1'),
      Buffer.from('</body></html>', 'latin1'),
    ]);
    const { fetchFn } = fetchScript([
      new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }),
    ]);
    const tool = makeHttpTool({ fetchFn, lookupFn: publicLookup, extractFn: async () => null });
    return tool.handler({ url: 'https://api.example.com/meta-prescan' }, ctx);
  }

  it('a meta charset inside a script string does not win over the real one', async () => {
    const out = await readWindows1252Page(
      '<!doctype html><html><head>' +
        '<script>var s = "<meta charset=\\"utf-8\\">";</script>' +
        '<meta charset="windows-1252"></head><body>',
    );
    expect(out.content).toContain('prezzo € e “virgolette”');
  });

  it('a meta charset inside the title does not win over the real one', async () => {
    const out = await readWindows1252Page(
      '<!doctype html><html><head>' +
        '<title>guida <meta charset="utf-8"> pratica</title>' +
        '<meta charset="windows-1252"></head><body>',
    );
    expect(out.content).toContain('prezzo € e “virgolette”');
  });

  it('a quoted > before charset does not hide the real meta declaration', async () => {
    const out = await readWindows1252Page(
      '<!doctype html><html><head>' + '<meta name="a>b" charset="windows-1252"></head><body>',
    );
    expect(out.content).toContain('prezzo € e “virgolette”');
  });

  it('a meta inside a quoted attribute does not win over the real one', async () => {
    const out = await readWindows1252Page(
      '<!doctype html><html><head>' +
        '<link data-fake="<meta charset=\'utf-8\'>">' +
        '<meta charset="windows-1252"></head><body>',
    );
    expect(out.content).toContain('prezzo € e “virgolette”');
  });
});
