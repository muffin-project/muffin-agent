import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import {
  MIN_PLAUSIBLE_EXTRACTED_CHARS,
  PLAUSIBILITY_CHECK_FLOOR_RAW_CHARS,
  runExtraction,
} from './extract-run.js';

export { pageTitleFromHtml, withPageTitle } from './extract-run.js';

/**
 * Local article extraction, in front of `clipBody` (agent/tools/http.ts).
 *
 * `clipBody` alone ships whatever bytes came back — script, style, nav,
 * cookie banners, the article, all treated the same until a 50,000-character
 * cut lands wherever it lands. Measured on four real pages
 * (docs/evidence/recupero-dal-web.md): 9,700-17,000 tokens per
 * page reaching the model, most of it markup, and pages under the clip
 * threshold ship their *entire* raw HTML. This module runs Defuddle (over a
 * linkedom document, imported as a library — never a subprocess, never a
 * third-party service; see ADR-0041) to reduce that to the page's main
 * content before `clipBody` ever sees it.
 *
 * Cleaning is not trusting. Nothing here changes the tier the caller
 * attaches to the result and nothing here changes `sys.http`'s capability
 * declaration — only how much text ends up inside the same fence.
 *
 * Time is bounded by shape, not by size. Extraction is synchronous work
 * whose cost grows superlinearly with element count and nesting depth —
 * measured: 2,000 flat `<div>` ≈ 0.8s, 6,000 ≈ 3.6s, 6,000 `<img>`
 * ≈ 13.6s, and a 2M-character page of ~380,000 nested `<div>` does not
 * finish in two minutes. The raw character cap therefore bounds input
 * size, never extraction time, and a timer race cannot interrupt a parse
 * already running. So a linear pre-scan ({@link isCheapExtractionShape})
 * admits only provably cheap shapes to inline extraction; every other
 * shape runs the same code in a worker thread under a deadline enforced
 * by termination. Either way the caller gets extracted content or
 * `null` — the declared raw/shell fallback — within a few seconds.
 */

/**
 * True for `text/html` and `application/xhtml+xml`, ignoring any `charset`
 * suffix and casing. Everything else — JSON, plain text, CSV, images —
 * must pass through unexamined: running an HTML extractor over a JSON body
 * would be a worse regression than the one this module closes.
 */
export function isHtmlContentType(contentType: string | null): boolean {
  const mime = mimeOf(contentType);
  return mime === 'text/html' || mime === 'application/xhtml+xml';
}

/** The bare mime token of a Content-Type, lowercased, parameters dropped. */
export function mimeOf(contentType: string | null): string | null {
  if (!contentType) return null;
  const mime = contentType.split(';')[0]?.trim().toLowerCase();
  return mime ? mime : null;
}

/**
 * A Content-Type that declares nothing: absent, or the generic binary
 * bucket misconfigured servers serve `.html` files as. Only these may be
 * sniffed for HTML — a declared non-HTML type (JSON, CSV, plain text) is
 * never second-guessed, so those bodies stay byte-identical.
 */
export function isGenericContentType(contentType: string | null): boolean {
  const mime = mimeOf(contentType);
  return (
    mime === null ||
    mime === 'application/octet-stream' ||
    mime === 'binary/octet-stream' ||
    mime === 'application/x-octet-stream'
  );
}

/**
 * Conservative HTML sniff for a generically-typed body: after an optional
 * BOM, whitespace, comments, and an XML prolog, the document must open as
 * HTML (`<!doctype html`, `<html`, `<head`, `<body`). A JSON or text body
 * that merely *mentions* markup later does not match — the opening bytes
 * are the declaration a misconfigured server forgot to make.
 */
export function looksLikeHtml(text: string): boolean {
  let rest = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < 4; i++) {
    rest = rest.replace(/^\s+/, '');
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      if (end === -1) return false;
      rest = rest.slice(end + 3);
      continue;
    }
    if (rest.startsWith('<?xml')) {
      const end = rest.indexOf('?>');
      if (end === -1) return false;
      rest = rest.slice(end + 2);
      continue;
    }
    break;
  }
  return /^<!doctype\s+html[\s>]/i.test(rest) || /^<(html|head|body)[\s>]/i.test(rest);
}

/**
 * True when an HTML page is probably a JavaScript shell: scripts present,
 * almost no visible text, and extraction found nothing plausible (or the
 * app mount point is empty). This is a declaration, not a rendering
 * attempt — it exists so the result can say "suspected shell, content not
 * read" instead of handing the model a script bundle to summarize as if
 * it were the page. A page whose extraction succeeded with real content
 * is never a shell, however script-heavy it is.
 */
export function isSuspectedShell(html: string, extracted: string | null): boolean {
  if (extracted !== null && extracted.length >= MIN_PLAUSIBLE_EXTRACTED_CHARS) return false;
  if (!/<script[\s>]/i.test(html)) return false;
  const emptyMount =
    /<div[^>]+id\s*=\s*["'](?:root|app|__next|___gatsby)["'][^>]*>\s*<\/div>/i.test(html);
  if (extracted !== null && !emptyMount) return false;
  if (html.length <= PLAUSIBILITY_CHECK_FLOOR_RAW_CHARS && !emptyMount) return false;
  return visibleTextLength(html, MIN_PLAUSIBLE_EXTRACTED_CHARS) < MIN_PLAUSIBLE_EXTRACTED_CHARS;
}

/**
 * Visible-text length, counted only up to `cap` (the caller needs a
 * threshold, not a census), with script/style/noscript/template content
 * excluded. A linear scan, deliberately not a regex over the whole body:
 * the input is up to the raw HTML cap and adversarially shaped (unclosed
 * script tags are exactly the shell shape), so the count must stay O(n)
 * with an early exit once the threshold is passed.
 */
function visibleTextLength(html: string, cap: number): number {
  const lower = html.toLowerCase();
  let count = 0;
  let i = 0;
  while (i < html.length && count < cap) {
    const open = html.indexOf('<', i);
    if (open === -1) {
      count += textRunLength(html.slice(i), cap - count);
      break;
    }
    if (open > i) count += textRunLength(html.slice(i, open), cap - count);
    if (count >= cap) break;
    if (lower.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const tag = /^<\/?\s*([a-z][a-z0-9-]*)/.exec(lower.slice(open, open + 32));
    const close = html.indexOf('>', open);
    if (close === -1) break;
    i = close + 1;
    const name = tag?.[1];
    if (
      name &&
      (name === 'script' || name === 'style' || name === 'noscript' || name === 'template')
    ) {
      // A closing tag of one of these needs no skip; an opening one hides
      // everything until its close (or EOF, for the unclosed shell shape).
      if (lower[open + 1] !== '/') {
        const end = lower.indexOf(`</${name}`, i);
        if (end === -1) break;
        const endClose = html.indexOf('>', end);
        i = endClose === -1 ? html.length : endClose + 1;
      }
    }
  }
  return count;
}

/** Non-whitespace length of a text run, entities counted as one character. */
function textRunLength(run: string, cap: number): number {
  // Linear with early exit at the cap: a run of indentation before real
  // text must not hide that text from the threshold, and a run of
  // entities must not inflate past it.
  let count = 0;
  for (let i = 0; i < run.length && count < cap; i++) {
    const ch = run[i] as string;
    if (ch === '&') {
      const entity = /^&(?:[a-z]+|#\d+|#x[0-9a-f]+);/i.exec(run.slice(i, i + 12));
      if (entity) {
        i += entity[0].length - 1;
        if (entity[0].toLowerCase() === '&nbsp;') continue;
      }
      count++;
    } else if (!/\s/.test(ch)) {
      count++;
    }
  }
  return count;
}

/**
 * Inline-extraction budget, in the pre-scan's work units. Calibrated on
 * measured shapes (this host): a large article behind 2,500 nav links and
 * ~96k of script scores ≈250k and extracts inline in ≈0.5s; 2,000 flat
 * `<div>` scores ≈170k (≈0.8s). Shapes past the budget are not refused —
 * they go to the worker, where a deadline can actually be enforced — so
 * the budget is set where inline work stays around a second, not where
 * extraction stops being worthwhile.
 */
const INLINE_EXTRACTION_BUDGET = 300_000;
/**
 * Charge per `&` where entities decode (text runs, title/textarea
 * content, attribute values). Entity decoding is the cost a capped
 * text-run charge missed: ~380,000 `&amp;` in one paragraph scored as
 * one cheap run yet extracted synchronously in ≈6.4s (judge round 2).
 * At 8 units the budget admits ~37,000 entities inline — far past any
 * real page's `&amp;`/`&nbsp;` count, and, if decode cost is linear in
 * the count, well under a second. A bare `&` pays too: distinguishing
 * a real reference from a stray ampersand is the parser's work either
 * way, and overcharging only routes the page to the worker.
 */
const ENTITY_CHARGE = 8;
/**
 * Nesting deeper than this is never inline, whatever the score: depth is
 * the multiplier the score approximates worst, real pages stay far below
 * it, and the worker still gets its chance at the page.
 */
const MAX_INLINE_DEPTH = 200;
/**
 * Deadline for worker extraction, enforced by terminating the thread.
 * Sits under the caller's 5s race (agent/tools/http.ts) so the declared
 * fallback comes from here, not from a race abandoning live work.
 */
const WORKER_EXTRACTION_TIMEOUT_MS = 4_000;

const VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);
/** Elements whose content is text, not markup: no tags hide inside. */
const RAW_TEXT_ELEMENTS = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'plaintext']);

/**
 * Linear pre-scan: is this page's shape cheap enough to extract inline,
 * where synchronous work cannot be interrupted? Charges work units for
 * every tag (more at depth, more for long attribute lists, extra for
 * `<img>`, whose Markdown conversion measured far costlier per element
 * than a `<div>`), for text runs (capped per run — one 2M-character
 * paragraph of plain text is cheap, 4,000 half-kilobyte ones are not —
 * plus {@link ENTITY_CHARGE} per `&`, because a paragraph of 380,000
 * `&amp;` is not plain text to the parser), and almost
 * nothing for script/style/comment content, which the parser skips
 * linearly and which must not let a script full of `"<div>"` strings
 * condemn a cheap page. A tag stack tracks true nesting, so bogus
 * closing tags cannot talk the depth down. Exits as soon as the budget
 * or depth cap is crossed, so the hostile shape costs microseconds to
 * refuse: ~380,000 nested `<div>` crosses the depth cap at tag 201.
 *
 * Conservative by construction: anything it miscounts (foreign-content
 * self-closing tags counted as open, `<noscript>` children counted) errs
 * toward the worker, never toward an unbounded inline parse.
 */
export function isCheapExtractionShape(html: string): boolean {
  let score = 0;
  const stack: string[] = [];
  let i = 0;
  while (i < html.length) {
    const open = html.indexOf('<', i);
    if (open === -1) {
      score += textRunCharge(html, i, html.length);
      break;
    }
    if (open > i) score += textRunCharge(html, i, open);
    if (score > INLINE_EXTRACTION_BUDGET) return false;

    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      const stop = end === -1 ? html.length : end + 3;
      score += (stop - open) / 64;
      i = stop;
      continue;
    }
    const next = html[open + 1];
    if (next === '!' || next === '?') {
      // Doctype, CDATA-as-bogus-comment, processing instruction: the
      // parser ends these at the first `>`, and so does the scan.
      const end = html.indexOf('>', open + 2);
      i = end === -1 ? html.length : end + 1;
      score += 16;
      continue;
    }
    const closing = next === '/';
    const nameStart = open + (closing ? 2 : 1);
    let nameEnd = nameStart;
    while (nameEnd < html.length && isTagNameChar(html[nameEnd] as string)) nameEnd++;
    if (nameEnd === nameStart || !isAsciiLetter(html[nameStart] as string)) {
      // A stray `<` is text. Charge a unit so a megabyte of them still
      // crosses the budget and exits instead of scanning to the end.
      score += 1;
      i = open + 1;
      continue;
    }
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    // Tag end, respecting quoted attribute values (a `>` inside quotes
    // does not end the tag, and counting from it would invent elements).
    // Attribute values decode entities too, so every `&` in the tag pays
    // ENTITY_CHARGE on top of the length charge: one attribute holding
    // 100,000 `&amp;` is the text flood wearing a tag.
    let k = nameEnd;
    let quote = '';
    let entities = 0;
    while (k < html.length) {
      const ch = html[k] as string;
      if (ch === '&') {
        entities++;
        // Past the whole budget on entities alone: refuse now instead
        // of scanning the rest of a megabyte-long attribute.
        if (entities * ENTITY_CHARGE > INLINE_EXTRACTION_BUDGET) return false;
      }
      if (quote !== '') {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        break;
      }
      k++;
    }
    const tagEnd = Math.min(k + 1, html.length);
    const tagLength = tagEnd - open;
    const entityCharge = entities * ENTITY_CHARGE;

    if (closing) {
      score += 16 + tagLength / 4 + entityCharge;
      // Pop to the matching open tag; a close with no match pops nothing,
      // exactly as the parser leaves the stack alone for it.
      for (let s = stack.length - 1; s >= 0; s--) {
        if (stack[s] === name) {
          stack.length = s;
          break;
        }
      }
      i = tagEnd;
    } else {
      score += 64 + stack.length + tagLength / 4 + entityCharge + (name === 'img' ? 128 : 0);
      if (score > INLINE_EXTRACTION_BUDGET) return false;
      if (RAW_TEXT_ELEMENTS.has(name)) {
        if (name === 'plaintext') {
          score += textRunCharge(html, tagEnd, html.length);
          i = html.length;
        } else {
          const closeStart = findRawTextClose(html, tagEnd, name);
          const contentEnd = closeStart === -1 ? html.length : closeStart;
          score +=
            name === 'script' || name === 'style'
              ? (contentEnd - tagEnd) / 64
              : textRunCharge(html, tagEnd, contentEnd);
          // The close tag itself is parsed next iteration; it matches
          // nothing on the stack and is charged as a close.
          i = contentEnd;
        }
      } else if (VOID_ELEMENTS.has(name)) {
        i = tagEnd;
      } else {
        stack.push(name);
        if (stack.length > MAX_INLINE_DEPTH) return false;
        i = tagEnd;
      }
    }
    if (score > INLINE_EXTRACTION_BUDGET) return false;
  }
  return score <= INLINE_EXTRACTION_BUDGET;
}

/**
 * A text run's charge. The per-run part is capped — one 2M-character
 * paragraph of plain text extracts fast and stays cheap, charged only
 * length/64 past the cap like script content — but every `&` pays
 * ENTITY_CHARGE uncapped, because entity decoding is per-reference
 * parser work the cap used to hide (380,000 `&amp;` ≈ 6.4s inline).
 * Counting stops once the charge alone crosses the whole budget, so
 * refusing the flood scans ~37,000 references, not the full run.
 */
function textRunCharge(html: string, start: number, end: number): number {
  const length = end - start;
  let charge = Math.min(length, 512) / 2 + length / 64;
  let i = html.indexOf('&', start);
  while (i !== -1 && i < end) {
    charge += ENTITY_CHARGE;
    if (charge > INLINE_EXTRACTION_BUDGET) return charge;
    i = html.indexOf('&', i + 1);
  }
  return charge;
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isTagNameChar(ch: string): boolean {
  return isAsciiLetter(ch) || (ch >= '0' && ch <= '9') || ch === '-';
}

/**
 * Index of the `</name` that ends a raw-text element, or -1. The name
 * must be followed by whitespace, `/`, `>` or EOF — `</scriptx>` inside a
 * script is script text, as it is for the parser. Linear: each `</`
 * candidate costs at most a name-length comparison.
 */
function findRawTextClose(html: string, from: number, name: string): number {
  let i = from;
  for (;;) {
    const candidate = html.indexOf('</', i);
    if (candidate === -1) return -1;
    const nameStart = candidate + 2;
    let matches = true;
    for (let c = 0; c < name.length; c++) {
      const ch = html[nameStart + c];
      if (ch === undefined || ch.toLowerCase() !== name[c]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      const after = html[nameStart + name.length];
      if (after === undefined || after === '>' || after === '/' || /\s/.test(after)) {
        return candidate;
      }
    }
    i = candidate + 2;
  }
}

/**
 * The page's main content as Markdown, or `null` when extraction is not
 * worth preferring over the raw body. Never throws and never blocks past
 * a few seconds: cheap shapes extract inline, expensive shapes extract
 * in a worker the deadline can terminate, and every failure — parse
 * error, implausibly small result, worker crash, deadline — is `null`,
 * which the caller (`agent/tools/http.ts`) treats exactly like
 * "extraction was never attempted": it clips and fences the raw body, or
 * declares a suspected shell, instead.
 */
export async function extractMainContent(
  html: string,
  url: string,
  options: { workerTimeoutMs?: number } = {},
): Promise<string | null> {
  if (html.trim().length === 0) return null;
  if (isCheapExtractionShape(html)) return runExtraction(html, url);
  return extractInWorker(html, url, options.workerTimeoutMs ?? WORKER_EXTRACTION_TIMEOUT_MS);
}

/**
 * Run extraction in a worker thread and enforce the deadline by
 * termination — the only mechanism that stops synchronous parse work
 * already running. The worker entry is this module's sibling
 * `extract-run` (compiled `.js` in dist; `.ts` under the repo's tsx
 * loader when running from source). A worker that cannot start, crashes,
 * exceeds its memory cap, or outlives the deadline resolves `null`:
 * the declared fallback, never an error and never a hang.
 */
async function extractInWorker(
  html: string,
  url: string,
  timeoutMs: number,
): Promise<string | null> {
  let worker: Worker;
  try {
    const compiled = new URL('./extract-run.js', import.meta.url);
    const fromSource = !existsSync(fileURLToPath(compiled));
    worker = new Worker(fromSource ? new URL('./extract-run.ts', import.meta.url) : compiled, {
      workerData: { muffinExtractWorker: true, html, url },
      // A hostile page must not take the host's memory with it while it
      // burns its deadline; a real 2M page's DOM sits far below this.
      resourceLimits: { maxOldGenerationSizeMb: 256 },
      ...(fromSource ? { execArgv: ['--import', 'tsx'] } : {}),
    });
  } catch {
    return null;
  }
  return await new Promise<string | null>((resolve) => {
    const timer = setTimeout(() => {
      void worker.terminate();
      resolve(null);
    }, timeoutMs);
    worker.once('message', (message: unknown) => {
      clearTimeout(timer);
      void worker.terminate();
      resolve(typeof message === 'string' ? message : null);
    });
    worker.once('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    worker.once('exit', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}
