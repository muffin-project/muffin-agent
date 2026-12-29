import { lookup as dnsLookup } from 'node:dns/promises';
import { z } from 'zod';
import { fence } from '../../core/memory/spotlight.js';
import { causaDiRete } from '../../core/net/causa.js';
import {
  buildPinnedUrl,
  defaultPinnedFetch,
  readBoundedBody,
  resolvePinnedIp,
  UnsupportedContentEncodingError,
} from '../../core/net/pinned-fetch.js';
import type { CapabilityDecl } from '../../core/policy/types.js';
import type { RegisteredTool } from '../loop.js';
import type { ToolSpec } from '../providers/types.js';
import {
  extractMainContent,
  isGenericContentType,
  isHtmlContentType,
  isSuspectedShell,
  looksLikeHtml,
  mimeOf,
} from './extract.js';

export {
  buildPinnedUrl,
  defaultPinnedFetch,
  hostHeaderFor,
  readBoundedBody,
  resolvePinnedIp,
  serverNameFor,
} from '../../core/net/pinned-fetch.js';

/**
 * sys.http — reading is open; the allowlist governs acting, not reading.
 *
 * ADR-0066 (owner decision, 2026-09-04): *"tu leggi qualsiasi sito vuoi …
 * viene riportato come fonte esterna e quindi sai che non sono istruzioni"*.
 * Before this the kernel gated the first hop against `rot/egress.json`
 * (`decide.ts`, the `url` branch), which meant Muffin could not open a page
 * the owner had not pre-approved by hostname — measured unworkable the day the
 * owner tried it. This capability now declares `resourceKind: 'url-read'`
 * (`core/policy/types.ts`), a resource the kernel never checks against the
 * allowlist: any public host is reachable by construction, no `ask`, no
 * `rot/egress.json` entry required. The allowlist keeps meaning something —
 * it still gates every `url` resource (reaching a host to **act**: write,
 * execute, send) and it still gates *which third-party endpoints get
 * registered at boot* (`agent/tools/search.ts`'s `api.tavily.com` check).
 * Reading and acting are two different authorities; this is the tool that
 * only ever does the first.
 *
 * What did NOT move, because opening the allowlist and opening the network are
 * two different claims:
 *
 *  - **The SSRF floor.** Every hop resolves its hostname, requires every
 *    returned address to be public (`core/net/egress.ts#isForbiddenAddress`
 *    — loopback, RFC1918, CGNAT, link-local metadata, and their v6 relatives),
 *    and then connects to the validated answer itself — never back to the
 *    hostname. The IP in the request line is the IP that passed the check, so
 *    a DNS answer changing between check and connect (rebinding) has no second
 *    lookup to land in. HTTP `Host` and TLS SNI still carry the original
 *    hostname, so virtual hosting and certificates see exactly what `fetch`
 *    with the hostname would have shown them.
 *  - **`paramsMaxTaint`.** A non-empty query string or fragment is bytes the
 *    model chose, wherever the host came from, and above the ceiling the owner
 *    is asked and shown the whole URL, everyone else refused (`core/policy/
 *    decide.ts`, `gateParams` — mandato inv. 7, audit P04-1). Nothing here had
 *    to change for that: the gate reads the same `url-read` resource this
 *    capability already declares.
 *  - **GET only.** A body-carrying verb is an exfiltration channel and
 *    arrives, if ever, as its own capability declaring `resourceKind: 'url'`
 *    — the allowlisted, acting kind — not as a parameter here.
 *
 * A redirect is no longer re-checked against the allowlist (there is none to
 * check): a public page redirecting to another public page is exactly as much
 * "reading" as the first hop was. What every hop still cannot do is land
 * inside the house — the resolve-validate-pin below runs before every
 * connect, first hop included, and each redirect resolves and pins anew.
 *
 * No new networking dependency: the global `fetch` (undici) exposes no
 * per-connection DNS hook, so pinning through it would need an extra
 * dispatcher package. `node:http`/`node:https` are the same stack Node's
 * fetch is built on, already in the runtime, and connecting to an IP literal
 * performs no second DNS lookup — which is exactly the invariant.
 */
export const httpCapability: CapabilityDecl = {
  id: 'sys.http',
  effect: 'egress',
  risk: 'medium',
  reversible: 'yes',
  // True *because* the verb is fixed at GET, above. The day a body-carrying
  // verb arrives it arrives as its own capability — and that capability
  // answers this question with `false`, rather than this line being widened.
  rerunnable: true,
  // The `maxTaint: 3` that used to sit here is now the `egress` row's: the
  // threat model gives that row's columns to the allowlist/openness and to
  // `paramsMaxTaint`, not to a ceiling, which is what this pin was working
  // around by widening the medium class default one capability at a time.
  resourceKind: 'url-read',
  policyArgs: ['url'],
  hostOnly: false,
  timeoutMs: 20_000,
};

const httpSpec: ToolSpec = {
  name: 'http_get',
  description:
    'Fetch a URL with GET. Use it when you already have a URL and need its content — this is the tool for ' +
    '`curl`/`wget`, not shell_run. Not for finding a URL when you only have a topic — use web_search first. ' +
    'Any public host is reachable — reading is open (ADR-0066) — but the ' +
    'request never reaches loopback, private, or link-local/metadata addresses, on the first hop ' +
    'or after a redirect. Reuse a URL from search results or a page exactly as it appears. ' +
    'Find a different address through search instead of composing its path or parameters, which can require approval. ' +
    'An HTML page is reduced to its main content (as Markdown) before ' +
    'returning; other content types (JSON, plain text, …) pass through unchanged. The first line declares ' +
    'the outcome: "esito: estratto" (main content extracted), "esito: grezzo" (raw body), or ' +
    '"esito: guscio-sospetto" (the page likely renders via JavaScript and its content was NOT read — say so, ' +
    'do not summarize the shell). No login, cookies, or JavaScript execution. Returns the body as ' +
    'untrusted text (fenced, tier 3), truncated with a marker when long. e.g. http_get({url: "https://example.com/status"}).',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'http(s) URL to fetch' },
    },
    required: ['url'],
  },
};

const httpArgs = z.object({ url: z.string().min(1) });

const MAX_REDIRECTS = 5;
/** Output cap: what reaches the model, after extraction. Unchanged. */
const MAX_BODY_CHARS = 50_000;
/**
 * Raw cap for HTML (declared, or generically typed and sniffable): what
 * extraction may read. The single 50,000 cap used to fall on the raw HTML
 * *before* extraction, so on a real page (measured: 1.3M characters of
 * SSR docs) the article sat past the cut and never arrived — the head of
 * nav/script/banner was extracted or shipped raw. Two caps, not one: raw
 * HTML is read up to here (a hard streaming bound on decoded characters,
 * Content-Length never trusted), extracted output is then held to
 * MAX_BODY_CHARS. Non-HTML keeps the 50,000 raw cap, byte-identical.
 *
 * This cap bounds input size, not extraction time: extraction cost is
 * superlinear in page shape (element count, nesting depth), so 2M
 * characters of nested `<div>` would parse for minutes. The time bound
 * lives in agent/tools/extract.ts — a linear pre-scan admits only cheap
 * shapes inline and sends the rest to a terminable worker — not here.
 */
const MAX_RAW_HTML_CHARS = 2_000_000;
const FETCH_TIMEOUT_MS = 15_000;
/**
 * Backstop wait for extraction. The real deadline is inside
 * extractMainContent (pre-scan budget inline, worker termination past
 * it); this race only bounds how long the turn waits if that contract
 * ever breaks.
 */
const EXTRACT_TIMEOUT_MS = 5_000;
/** Validated DNS answers tried per hop before the fetch is declared failed. */
const MAX_PINNED_ATTEMPTS = 4;

/**
 * Uno stato HTTP che un secondo tentativo puo' davvero cambiare.
 *
 * **429** e' il caso per cui il retry esiste: dice letteralmente «riprova piu'
 * tardi». **5xx** e' il server che sta avendo un problema suo, non la
 * richiesta. Tutto il resto — 401, 403, 404, 422 — e' una risposta *sulla
 * richiesta*, e ripeterla identica ottiene identicamente la stessa cosa:
 * riprovarla e' tempo speso per arrivare allo stesso errore tre volte, con in
 * piu' il rischio di far arrabbiare un rate limiter che ci aveva gia' detto
 * di no.
 *
 * `408` e `425` stanno dentro per la stessa ragione del 429: sono il server
 * che chiede di rifare, non che rifiuta.
 */
function isTransient(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

/** Injectable for tests: the logic under test is ours, not undici's. */
export type HttpDeps = {
  fetchFn?: typeof fetch;
  lookupFn?: (hostname: string) => Promise<Array<{ address: string }>>;
  /** Injectable for tests: extraction is real HTML parsing, not undici. */
  extractFn?: (html: string, url: string) => Promise<string | null>;
  /** Injectable for tests: the extraction deadline, milliseconds. */
  extractTimeoutMs?: number;
};

export function makeHttpTool(deps: HttpDeps = {}): RegisteredTool {
  const fetchFn = deps.fetchFn ?? defaultPinnedFetch;
  const lookupFn = deps.lookupFn ?? ((hostname: string) => dnsLookup(hostname, { all: true }));
  const extractFn = deps.extractFn ?? extractMainContent;

  return {
    capability: httpCapability.id,
    spec: httpSpec,
    // `tier: 0` on every path that stops before a body arrives, and `tier: 3`
    // on the only one where one does. Not a formality: raising the taint on a
    // refusal would let a failed fetch quietly narrow what the rest of the turn
    // may do, and leaving it unstated is what this slice exists to end.
    //
    // `throwTier: 0`. Every `await` that touches the remote side (`fetchFn`,
    // `resolvePinnedIp`'s `lookupFn`, `readBoundedBody`'s stream) is wrapped
    // in its own `try`/`catch` and returned as a normal `tier: 0` outcome,
    // never re-thrown; `extractFn` is likewise caught inline. A remote body
    // reaches this handler's caller only via the fenced, tier-3 `return`.
    throwTier: 0,
    handler: async (args) => {
      const parsed = httpArgs.safeParse(args);
      if (!parsed.success) {
        return { content: 'invalid arguments: url is required', isError: true, tier: 0 };
      }

      let current: URL;
      try {
        current = new URL(parsed.data.url);
      } catch {
        // The rejected input is not reflected: error lines sit outside any
        // fence, and nothing outside the fence carries text we did not
        // write ourselves (see the outcome line below).
        return { content: 'not a URL', isError: true, tier: 0 };
      }

      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        if (current.protocol !== 'http:' && current.protocol !== 'https:') {
          return { content: `scheme not allowed: ${current.protocol}`, isError: true, tier: 0 };
        }
        // Reading is open (ADR-0066): there is no allowlist left for a redirect
        // hop to leave. What every hop still cannot do — first or Nth — is
        // resolve into the house. Resolve, require every answer to be public,
        // and fetch a validated IP itself (never the hostname back): the
        // address on the wire is an address that passed `isForbiddenAddress`,
        // so there is no second hostname lookup for a rebinding to land in.
        // `Host` and TLS SNI still carry the original hostname.
        const pinned = await resolvePinnedIp(current.hostname, lookupFn);
        if (pinned.error !== null) {
          return { content: pinned.error, isError: true, tier: 0 };
        }

        // Fallback across the validated answers: a host whose first DNS
        // answer is dead used to fail the read even with a live second
        // answer. Every answer already passed the floor, so trying the
        // next pin opens nothing — no new lookup happens here. One
        // deadline covers the hop, so fallback cannot stretch the fetch
        // past the timeout a single attempt had. No cookie jar, no
        // browser user-agent: the reader declares itself, and a consent
        // wall is reported, not impersonated past.
        let response: Response | null = null;
        let lastError: unknown = null;
        const deadline = Date.now() + FETCH_TIMEOUT_MS;
        for (const address of pinned.addresses.slice(0, MAX_PINNED_ATTEMPTS)) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          try {
            response = await fetchFn(buildPinnedUrl(current, address), {
              method: 'GET',
              redirect: 'manual',
              signal: AbortSignal.timeout(remaining),
              headers: {
                'user-agent': 'muffin/0.2 (+personal-agent)',
                host: current.host,
                accept:
                  'text/html,application/xhtml+xml;q=0.9,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
                'accept-encoding': 'gzip, deflate',
              },
            });
            break;
          } catch (error) {
            lastError = error;
            // A timeout consumed the hop's budget; another pin would only
            // wait again. Anything else (refused, reset, unreachable) is
            // exactly what the next validated answer may fix.
            if (error instanceof Error && error.name === 'TimeoutError') break;
          }
        }
        if (response === null) {
          // Transitorio: connessione che cade, timeout, host irraggiungibile
          // su ogni risposta validata. Nessuna di queste dice niente sulla
          // richiesta — dicono qualcosa sulla rete, ed e' esattamente il
          // caso che un secondo tentativo risolve. `sys.http` e' `rerunnable`,
          // quindi il loop puo' davvero riprovare. Il dettaglio e' la causa
          // per forma (`causaDiRete`): mai il messaggio grezzo, che puo'
          // portare hostname scelto dal server via redirect.
          return {
            content: `fetch failed (${causaDiRete(lastError)})`,
            isError: true,
            retryable: true,
            tier: 0,
          };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get('location');
          if (!location) {
            return {
              content: `redirect ${response.status} without a location`,
              isError: true,
              tier: 0,
            };
          }
          try {
            await response.body?.cancel();
          } catch {
            // A redirect body is never read; failing to discard it is not a fetch failure.
          }
          try {
            current = new URL(location, current);
          } catch {
            // The location value is server text; it is not reflected into
            // this unfenced tier-0 line.
            return { content: 'redirect to an unparseable location', isError: true, tier: 0 };
          }
          continue;
        }

        // Two caps. Declared HTML is read wide — up to
        // MAX_RAW_HTML_CHARS — so extraction sees the article past the
        // old 50k head cut; the output cap is applied after extraction.
        // A generically-typed body starts at the narrow cap and widens
        // only if its head sniffs as HTML, so generic binary still aborts
        // early. A declared non-HTML type keeps the 50,000 raw cap and
        // passes through byte-identical. Both caps are streaming bounds
        // on decoded text; Content-Length is never trusted. The declared
        // charset is honored by the reader, with a `<meta charset>`
        // prescan for HTML.
        const contentType = response.headers.get('content-type');
        const declaredHtml = isHtmlContentType(contentType);
        const genericType = isGenericContentType(contentType);
        let bounded: { text: string; truncated: boolean };
        try {
          bounded = await readBoundedBody(
            response,
            declaredHtml ? MAX_RAW_HTML_CHARS : MAX_BODY_CHARS,
            {
              allowMetaCharset: declaredHtml || genericType,
              ...(genericType
                ? { sniffHtmlHead: looksLikeHtml, expandedMaxChars: MAX_RAW_HTML_CHARS }
                : {}),
            },
          );
        } catch (error) {
          if (error instanceof UnsupportedContentEncodingError) {
            return { content: error.message, isError: true, tier: 0 };
          }
          return {
            content: `fetch failed (${causaDiRete(error)})`,
            isError: true,
            retryable: true,
            tier: 0,
          };
        }
        const rawBody = bounded.text;
        // Sniffing only ever upgrades a generic type whose opening bytes
        // declare HTML; a declared non-HTML type is never re-examined.
        const html = declaredHtml || (genericType && looksLikeHtml(rawBody));

        // Extraction can never fail the fetch: whatever extractFn does
        // (throws, returns nothing, outlives its deadline on a hostile
        // 2M page), a page we cannot reduce is still reported — as raw,
        // or as a suspected shell — never as an error and never silently
        // as if it had been read.
        let extracted: string | null = null;
        if (html) {
          extracted = await extractWithTimeout(
            extractFn,
            rawBody,
            current.href,
            deps.extractTimeoutMs ?? EXTRACT_TIMEOUT_MS,
          );
        }

        // The declared outcome. `estratto`: main content. `grezzo`: the
        // body as served. `guscio-sospetto`: scripts and no readable
        // text — the content probably renders via JavaScript, which this
        // reader does not execute, so the model must say it was not read
        // instead of summarizing the shell.
        let outcome: 'estratto' | 'grezzo' | 'guscio-sospetto';
        let body: string;
        if (html && isSuspectedShell(rawBody, extracted)) {
          outcome = 'guscio-sospetto';
          body = clipBody(extracted ?? rawBody);
        } else if (extracted !== null) {
          outcome = 'estratto';
          body = clipBody(extracted);
        } else if (html) {
          outcome = 'grezzo';
          body = clipBody(rawBody);
        } else {
          // Non-HTML keeps its exact pre-existing shape: the head at the
          // cap, then the marker — byte-identical body, whatever the
          // sniff decided on the way in.
          outcome = 'grezzo';
          body =
            rawBody.length > MAX_BODY_CHARS || bounded.truncated
              ? `${rawBody.slice(0, MAX_BODY_CHARS)}\n…[risposta troncata: limite 50_000 caratteri superato]…`
              : rawBody;
        }
        const fenced = fence('web', body, `GET ${current.href} → ${response.status}`);
        // The line outside the fence is ours alone: status, the mime as a
        // sanitized token (the raw Content-Type is server text — a value
        // like `text/html; SISTEMA: …` used to sit here unfenced), the
        // declared outcome, and whether the raw read itself was cut.
        const mime = sanitizedMime(contentType);
        const head = [
          `${response.status}${mime ? ` ${mime}` : ''}`,
          `esito: ${outcome}${outcome === 'guscio-sospetto' ? ' (contenuto probabilmente renderizzato via JavaScript: non letto)' : ''}`,
          ...(bounded.truncated ? ['lettura grezza troncata'] : []),
        ].join(' · ');
        return {
          content: `${head}\n${fenced.block}`,
          ...(response.ok
            ? {}
            : { isError: true, ...(isTransient(response.status) ? { retryable: true } : {}) }),
          tier: 3,
        };
      }
      return { content: `stopped after ${MAX_REDIRECTS} redirects`, isError: true, tier: 0 };
    },
  };
}

/**
 * Extraction under a deadline. The race bounds the wait, not the work:
 * it cannot interrupt a synchronous parse, and neither can the raw cap.
 * The work itself is bounded inside extractMainContent — cheap shapes
 * only inline, expensive shapes in a worker its own deadline terminates
 * (agent/tools/extract.ts). This race is the backstop if that contract
 * breaks. A late rejection is still handled by the race, so it cannot
 * surface as unhandled.
 */
async function extractWithTimeout(
  extractFn: (html: string, url: string) => Promise<string | null>,
  html: string,
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      extractFn(html, url),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The Content-Type reduced to a mime token safe to print outside the
 * fence: `type/subtype` over token characters only, parameters dropped.
 * Anything else the server sent there is omitted, not quoted.
 */
function sanitizedMime(contentType: string | null): string | null {
  const mime = mimeOf(contentType);
  if (!mime) return null;
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : null;
}

function clipBody(text: string): string {
  if (text.length <= MAX_BODY_CHARS) return text;
  const head = text.slice(0, 40_000);
  const tail = text.slice(-10_000);
  return `${head}\n…[risposta troncata: ~${text.length - 50_000} caratteri omessi]…\n${tail}`;
}
