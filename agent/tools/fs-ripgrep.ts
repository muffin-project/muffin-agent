import { spawnSync } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * ripgrep come motore di `fs_search`, quando c'è (agentic-foundations §3.6).
 *
 * **ripgrep nomina, TypeScript decide.** Questo modulo non apre e non filtra
 * niente per sicurezza: restituisce `(percorso, riga, testo)` candidati, e
 * `fsSearch` fa passare **ogni** percorso da `resolveInScope` come faceva il
 * suo camminatore — stessa deny-list, stesso rifiuto di symlink e hard link.
 * Un `rg` che nominasse un file negato non lo farebbe leggere, e un test lo
 * prova con un `rg` finto.
 *
 * Spawn senza shell, argomenti in vettore, `--no-config` (niente
 * `RIPGREP_CONFIG_PATH`), mai `--pre`, mai `--follow`. Il tempo è limitato
 * (5 s) perché `fsSearch` è sincrono: il motore regex di ripgrep è lineare, ma
 * un albero enorme no. Se `rg` non c'è, o fallisce per motivi suoi, torna
 * `null` e `fsSearch` usa il camminatore letterale — **dichiarandolo**.
 */

export type RgHit = { file: string; line: number; text: string };
export type RgOutcome =
  | { ok: true; hits: RgHit[]; truncated: boolean }
  | { ok: false; reason: 'unavailable' | 'failed'; detail: string };

const RG_TIMEOUT_MS = 5000;
const RG_MAX_BUFFER = 8 * 1024 * 1024;

/** Il primo `rg` eseguibile nel PATH, o `null`. Nessun percorso scelto dal modello. */
export function findRipgrep(pathEnv: string | undefined = process.env.PATH): string | null {
  const exe = process.platform === 'win32' ? 'rg.exe' : 'rg';
  for (const dir of (pathEnv ?? '').split(delimiter)) {
    if (dir === '') continue;
    const candidate = join(dir, exe);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Non qui.
    }
  }
  return null;
}

export function ripgrepSearch(
  binary: string | null,
  opts: {
    cwd: string;
    query: string;
    regex: boolean;
    glob?: string | undefined;
    skipDirs: readonly string[];
    maxFileBytes: number;
    perFile: number;
  },
): RgOutcome {
  if (binary === null)
    return { ok: false, reason: 'unavailable', detail: 'rg non trovato nel PATH' };
  const args = [
    '--json',
    '--no-config',
    '--no-messages',
    '--hidden',
    // Né .gitignore né .ignore: la ricerca salta solo `skipDirs`, come il
    // camminatore letterale. Un file ignorato da git ma esistente non deve
    // risultare «nessun riscontro» in silenzio.
    '--no-ignore',
    '--ignore-case',
    '--max-filesize',
    String(opts.maxFileBytes),
    '--max-count',
    String(opts.perFile),
    ...opts.skipDirs.flatMap((d) => ['--glob', `!${d}`]),
    ...(opts.glob === undefined || opts.glob === '' ? [] : ['--glob', opts.glob]),
    ...(opts.regex ? [] : ['--fixed-strings']),
    '--regexp',
    opts.query,
    '--',
    '.',
  ];
  const r = spawnSync(binary, args, {
    cwd: opts.cwd,
    encoding: 'utf8',
    timeout: RG_TIMEOUT_MS,
    maxBuffer: RG_MAX_BUFFER,
    shell: false,
    windowsHide: true,
    env: { PATH: process.env.PATH ?? '' },
  });
  if (r.error !== undefined) {
    const timedOut = (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT';
    return {
      ok: false,
      reason: 'failed',
      detail: timedOut ? `rg oltre ${String(RG_TIMEOUT_MS / 1000)}s` : 'rg non eseguibile',
    };
  }
  if (r.status !== 0 && r.status !== 1) {
    // 2 è tipicamente una regex non valida (il testo è quello che ha scritto il
    // modello); qualunque altro esito non è «nessun riscontro» e non si finge.
    return {
      ok: false,
      reason: 'failed',
      detail: (r.stderr ?? '').trim().slice(0, 300) || 'rg ha rifiutato la ricerca',
    };
  }
  const hits: RgHit[] = [];
  for (const raw of (r.stdout ?? '').split('\n')) {
    if (raw === '') continue;
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      continue;
    }
    const m = msg as {
      type?: string;
      data?: { path?: { text?: string }; lines?: { text?: string }; line_number?: number };
    };
    if (m.type !== 'match') continue;
    const file = m.data?.path?.text;
    const text = m.data?.lines?.text;
    const line = m.data?.line_number;
    // Percorsi o righe non UTF-8 arrivano come `bytes`, senza `text`: saltati.
    if (typeof file !== 'string' || typeof text !== 'string' || typeof line !== 'number') continue;
    hits.push({ file: file.replace(/^\.\//, ''), line, text: text.replace(/\r?\n$/, '') });
  }
  return { ok: true, hits, truncated: false };
}
