/**
 * Un diff unificato piccolo e senza dipendenze, per rispondere a una scrittura
 * con cosa è cambiato davvero (agentic-foundations §3.6: «ogni scrittura
 * restituisce il diff, così il modello verifica e il trace è leggibile»).
 *
 * Non è un `git diff`: serve a far rileggere al modello il proprio effetto, non
 * a produrre una patch applicabile. Per questo il tetto è sulle righe di
 * cambiamento, e quando scatta **lo dice** — un diff tagliato in silenzio fa
 * credere che la modifica fosse più piccola di com'è stata.
 */

export type DiffResult = {
  /** Il diff, già troncato al tetto, senza intestazione `---`/`+++` se non c'è nessun cambiamento. */
  text: string;
  /** Righe tolte e aggiunte, intere: servono a stabilire da dove vengono i byte (vedi `diffTier`). */
  removed: string[];
  added: string[];
};

/** Righe di cambiamento (`+`/`-`) mostrate; oltre, il diff dice quante ne ha omesse. */
export const DIFF_MAX_CHANGED_LINES = 60;
/** Un file con più righe cambiate di così, nel mezzo, non si calcola in LCS: un solo blocco sostituito. */
const LCS_MAX_CELLS = 1_000_000;

type Op = { kind: ' ' | '-' | '+'; line: string };

function splitLines(text: string): string[] {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function lcsOps(a: string[], b: string[]): Op[] {
  if (a.length === 0) return b.map((line) => ({ kind: '+', line }));
  if (b.length === 0) return a.map((line) => ({ kind: '-', line }));
  if (a.length * b.length > LCS_MAX_CELLS) {
    return [
      ...a.map((line): Op => ({ kind: '-', line })),
      ...b.map((line): Op => ({ kind: '+', line })),
    ];
  }
  const w = b.length + 1;
  const dp = new Uint32Array((a.length + 1) * w);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * w + j] =
        a[i] === b[j]
          ? dp[(i + 1) * w + j + 1]! + 1
          : Math.max(dp[(i + 1) * w + j]!, dp[i * w + j + 1]!);
    }
  }
  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      ops.push({ kind: ' ', line: a[i]! });
      i++;
      j++;
    } else if (dp[(i + 1) * w + j]! >= dp[i * w + j + 1]!) {
      ops.push({ kind: '-', line: a[i]! });
      i++;
    } else {
      ops.push({ kind: '+', line: b[j]! });
      j++;
    }
  }
  for (; i < a.length; i++) ops.push({ kind: '-', line: a[i]! });
  for (; j < b.length; j++) ops.push({ kind: '+', line: b[j]! });
  return ops;
}

/**
 * `context` righe attorno a ogni cambiamento; 0 per default, e non per
 * risparmio soltanto: con zero righe di contesto nel diff compaiono solo righe
 * che il modello ha scritto o riconosciuto (vedi `diffTier`).
 */
export function unifiedDiff(label: string, before: string, after: string, context = 0): DiffResult {
  const a = splitLines(before);
  const b = splitLines(after);
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  )
    tail++;
  const ops: Op[] = [
    ...a.slice(0, head).map((line): Op => ({ kind: ' ', line })),
    ...lcsOps(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map((line): Op => ({ kind: ' ', line })),
  ];
  const removed = ops.filter((o) => o.kind === '-').map((o) => o.line);
  const added = ops.filter((o) => o.kind === '+').map((o) => o.line);
  if (removed.length === 0 && added.length === 0) {
    // Stesse righe, ma i byte possono differire (a capo finale): lo si dice.
    return {
      text:
        before === after ? `${label}: nessuna differenza` : `${label}: cambia solo l'a capo finale`,
      removed,
      added,
    };
  }

  // Raggruppa in hunk: ogni cambiamento con `context` righe prima e dopo,
  // fondendo gli hunk che si toccano.
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((op, idx) => {
    if (op.kind === ' ') return;
    for (let k = Math.max(0, idx - context); k <= Math.min(ops.length - 1, idx + context); k++)
      keep[k] = true;
  });
  const out: string[] = [`--- a/${label}`, `+++ b/${label}`];
  let oldLine = 1;
  let newLine = 1;
  let shown = 0;
  let omitted = 0;
  let idx = 0;
  while (idx < ops.length) {
    if (!keep[idx]) {
      if (ops[idx]!.kind !== '+') oldLine++;
      if (ops[idx]!.kind !== '-') newLine++;
      idx++;
      continue;
    }
    const startOld = oldLine;
    const startNew = newLine;
    const body: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    while (idx < ops.length && keep[idx]) {
      const op = ops[idx]!;
      if (op.kind !== ' ') {
        if (shown >= DIFF_MAX_CHANGED_LINES) omitted++;
        else {
          shown++;
          body.push(`${op.kind}${op.line}`);
        }
      } else body.push(` ${op.line}`);
      if (op.kind !== '+') {
        oldLine++;
        oldCount++;
      }
      if (op.kind !== '-') {
        newLine++;
        newCount++;
      }
      idx++;
    }
    out.push(`@@ -${startOld},${oldCount} +${startNew},${newCount} @@`, ...body);
  }
  if (omitted > 0) out.push(`… diff troncato: ${omitted} righe cambiate non mostrate`);
  return { text: out.join('\n'), removed, added };
}

/**
 * Da dove vengono i byte di un diff, che è la domanda di provenienza di
 * ADR-0044 posta a una risposta di scrittura.
 *
 * `fs_edit` ha sempre risposto a tier 0 perché diceva solo conteggi: «mai un
 * byte del disco». Un diff è diverso, perché porta righe. Ma una riga che il
 * modello ha scritto lui stesso (`newText`) o che ha già citato per intero
 * (`oldText`) non porta niente che lui non sapesse. Il tier resta 0 **solo
 * se ogni riga tolta o aggiunta è una riga che il modello ha fornito**; basta
 * una riga che viene dal disco (il resto di una riga modificata a metà, un
 * match tollerante) e il risultato è `disk`, che il chiamante marca con
 * `DISK_TIER` e fence. Non si alza il tier per default (renderebbe ask ogni
 * scrittura successiva) e non lo si abbassa per default (sarebbe una porta
 * attorno al fence).
 */
export function diffIsModelAuthored(
  diff: Pick<DiffResult, 'removed' | 'added'>,
  supplied: readonly string[],
): boolean {
  const known = new Set(supplied.flatMap((s) => s.split('\n')));
  return [...diff.removed, ...diff.added].every((line) => known.has(line));
}
