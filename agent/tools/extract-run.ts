import { parentPort, workerData } from 'node:worker_threads';
import { Defuddle } from 'defuddle/node';
import { parseHTML } from 'linkedom';

/**
 * The extraction itself — parseHTML + Defuddle — split from
 * `agent/tools/extract.ts` so the exact same code can run in two places:
 * inline, for pages whose shape a linear pre-scan proves cheap, and in a
 * terminable worker thread for everything else (see extract.ts for why
 * the shape decides). This file is the worker entry point: spawned with
 * the `muffinExtractWorker` marker in workerData, it runs one extraction
 * and posts the result back. Imported normally, it only defines
 * functions — the marker check keeps a host process that is itself a
 * worker from being hijacked by the import.
 */

/**
 * Below this, a small extraction is unremarkable — there is nothing
 * substantial to have lost. Above it, `clipBody` would otherwise have had
 * to truncate, which is exactly the situation this module exists for.
 */
export const PLAUSIBILITY_CHECK_FLOOR_RAW_CHARS = 2_000;

/**
 * The measured failure mode this guards against: on a 1,325,730-character
 * page, an extractor picked the cookie-consent banner instead of the
 * article — 217 characters, not the ~13,000 the article actually was
 * (docs/evidence/recupero-dal-web.md §"Extraction, measured on
 * four real pages", note on the Anthropic docs page — that run used
 * Readability, not Defuddle, but the failure shape is the one this floor
 * exists to catch regardless of which extractor produces it). 300 sits
 * comfortably above that failure and comfortably below every real
 * extraction measured for this change (the smallest was 364 characters, a
 * two-paragraph article behind sixty navigation links).
 */
export const MIN_PLAUSIBLE_EXTRACTED_CHARS = 300;

/**
 * The page's HTML title, preferred in this order: Defuddle's own title,
 * then `<title>`. Empty or whitespace-only values are ignored.
 */
export function pageTitleFromHtml(
  document: { querySelector: (selector: string) => { textContent: string | null } | null },
  extractedTitle: string | undefined,
): string | null {
  for (const raw of [extractedTitle, document.querySelector('title')?.textContent]) {
    const title = raw?.trim() ?? '';
    if (title !== '') return title;
  }
  return null;
}

/**
 * Put the HTML title at the top of the extracted Markdown when the body
 * does not already open with it. Defuddle keeps `title` as metadata and
 * often drops both `<title>` and the first `<h1>` from `content` — measured
 * live on `https://example.com` (`<title>` and `<h1>` are "Example Domain",
 * the extracted body was only the paragraph).
 */
export function withPageTitle(title: string | null, content: string): string {
  if (title === null) return content;
  const body = content.trimStart();
  const leading = /^#+\s*([^\n]+)/.exec(body) ?? /^([^\n]+)/.exec(body);
  if (leading?.[1]?.trim() === title) return content;
  return `# ${title}\n\n${content}`;
}

/**
 * Returns the page's main content as Markdown, or `null` when extraction is
 * not worth preferring over the raw body. Never throws: a page we cannot
 * parse must still be readable, so every failure mode here — Defuddle
 * throwing on input it cannot make sense of, returning nothing, or
 * returning something implausibly small next to a substantial input — is a
 * signal to fall back, not an error to propagate.
 *
 * Synchronous work dominates (parseHTML, most of Defuddle): once started
 * on this thread it cannot be interrupted by any timer. Callers must
 * therefore only run this inline on shapes the pre-scan in extract.ts
 * admits; every other shape goes through the worker below, where the
 * deadline is enforced by termination, not by a race.
 */
export async function runExtraction(html: string, url: string): Promise<string | null> {
  try {
    const { document } = parseHTML(html);
    const result = await Defuddle(document, url, { markdown: true });
    const content = result?.content?.trim() ?? '';
    if (content.length === 0) return null;
    if (
      html.length > PLAUSIBILITY_CHECK_FLOOR_RAW_CHARS &&
      content.length < MIN_PLAUSIBLE_EXTRACTED_CHARS
    ) {
      return null;
    }
    const title = pageTitleFromHtml(document, result?.title);
    return withPageTitle(title, content);
  } catch {
    return null;
  }
}

type ExtractWorkerData = { muffinExtractWorker: true; html: string; url: string };

if (
  parentPort !== null &&
  (workerData as Partial<ExtractWorkerData> | null)?.muffinExtractWorker === true
) {
  const { html, url } = workerData as ExtractWorkerData;
  const port = parentPort;
  runExtraction(html, url).then(
    (result) => port.postMessage(result),
    () => port.postMessage(null),
  );
}
