/**
 * `apply_patch`: il formato V4A di Codex, che i modelli OpenAI e xAI conoscono
 * già (agentic-foundations §3.6), senza dipendenze e **senza toccare il disco**.
 *
 * Questo modulo fa solo due cose pure — leggere la patch e calcolare il nuovo
 * contenuto di un file — così che `fsPatch` (in `fs.ts`) possa costruire il
 * piano intero in memoria *prima* di scrivere un byte: una patch che non si
 * applica non cambia nessun file.
 *
 * ```text
 * *** Begin Patch
 * *** Add File: nuovo.ts
 * +riga
 * *** Update File: vecchio.ts
 * *** Move to: altro.ts          (facoltativo)
 * @@ function foo()              (facoltativo: ancora)
 *  contesto
 * -tolta
 * +aggiunta
 * *** Delete File: via.ts
 * *** End Patch
 * ```
 *
 * **Più stretto di Codex in un punto, di proposito.** Codex applica un hunk al
 * primo punto in cui il vecchio testo combacia. Qui il vecchio testo deve
 * combaciare in **un solo** punto da dove si è arrivati: è la stessa regola di
 * `fs_edit` («match unico o niente»), perché un hunk che sceglie in silenzio
 * il primo di due posti è il modo in cui una modifica chirurgica finisce nel
 * posto sbagliato. L'errore dice di aggiungere contesto o un'ancora `@@`.
 */

export class PatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchError';
  }
}

export type Hunk = {
  /** Riga dopo cui cercare (`@@ testo`), confrontata senza spazi ai bordi. */
  anchor: string | null;
  /** Righe che devono esserci (contesto e tolte), in ordine. */
  old: string[];
  /** Righe che le sostituiscono (contesto e aggiunte), in ordine. */
  next: string[];
  /** `*** End of File` dopo l'hunk: il match è ancorato in fondo al file. */
  atEnd: boolean;
};

export type PatchOp =
  | { kind: 'add'; path: string; content: string }
  | { kind: 'delete'; path: string }
  | { kind: 'update'; path: string; moveTo: string | null; hunks: Hunk[] };

const BEGIN = '*** Begin Patch';
const END = '*** End Patch';

export function parsePatch(text: string): PatchOp[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  if (lines[0]?.trim() !== BEGIN) throw new PatchError(`la patch deve iniziare con "${BEGIN}"`);
  if (lines[lines.length - 1]?.trim() !== END)
    throw new PatchError(`la patch deve finire con "${END}"`);
  const body = lines.slice(1, -1);
  const ops: PatchOp[] = [];
  let i = 0;
  const header = (line: string, tag: string): string | null =>
    line.startsWith(tag) ? line.slice(tag.length).trim() : null;

  while (i < body.length) {
    const line = body[i]!;
    const addPath = header(line, '*** Add File:');
    const delPath = header(line, '*** Delete File:');
    const updPath = header(line, '*** Update File:');
    if (addPath !== null) {
      if (addPath === '') throw new PatchError('"*** Add File:" senza percorso');
      i++;
      const content: string[] = [];
      while (i < body.length && !body[i]!.startsWith('*** ')) {
        const l = body[i]!;
        if (!l.startsWith('+'))
          throw new PatchError(
            `${addPath}: in un file nuovo ogni riga inizia con "+" (trovato: "${l.slice(0, 60)}")`,
          );
        content.push(l.slice(1));
        i++;
      }
      ops.push({
        kind: 'add',
        path: addPath,
        content: content.length === 0 ? '' : `${content.join('\n')}\n`,
      });
    } else if (delPath !== null) {
      if (delPath === '') throw new PatchError('"*** Delete File:" senza percorso');
      ops.push({ kind: 'delete', path: delPath });
      i++;
    } else if (updPath !== null) {
      if (updPath === '') throw new PatchError('"*** Update File:" senza percorso');
      i++;
      let moveTo: string | null = null;
      if (i < body.length && body[i]!.startsWith('*** Move to:')) {
        moveTo = body[i]!.slice('*** Move to:'.length).trim();
        if (moveTo === '') throw new PatchError('"*** Move to:" senza percorso');
        i++;
      }
      const hunks: Hunk[] = [];
      let current: Hunk | null = null;
      while (i < body.length && !isFileHeader(body[i]!)) {
        const l = body[i]!;
        if (l === '*** End of File') {
          if (current === null)
            throw new PatchError(`${updPath}: "*** End of File" fuori da un hunk`);
          current.atEnd = true;
        } else if (l.startsWith('@@')) {
          current = {
            anchor: l.slice(2).trim() === '' ? null : l.slice(2).trim(),
            old: [],
            next: [],
            atEnd: false,
          };
          hunks.push(current);
        } else {
          if (current === null) {
            current = { anchor: null, old: [], next: [], atEnd: false };
            hunks.push(current);
          }
          const tag = l.charAt(0);
          const rest = l.slice(1);
          if (l === '') {
            // Una riga vuota di contesto a cui il modello ha tolto lo spazio.
            current.old.push('');
            current.next.push('');
          } else if (tag === ' ') {
            current.old.push(rest);
            current.next.push(rest);
          } else if (tag === '-') current.old.push(rest);
          else if (tag === '+') current.next.push(rest);
          else
            throw new PatchError(
              `${updPath}: riga non valida in un hunk (deve iniziare con " ", "-" o "+"): "${l.slice(0, 60)}"`,
            );
        }
        i++;
      }
      if (hunks.length === 0 && moveTo === null)
        throw new PatchError(`${updPath}: "Update File" senza hunk e senza "Move to"`);
      for (const h of hunks) {
        if (h.old.length === 0)
          throw new PatchError(
            `${updPath}: un hunk solo di righe aggiunte non dice dove: aggiungi almeno una riga di contesto (" ") o un'ancora "@@"`,
          );
      }
      ops.push({ kind: 'update', path: updPath, moveTo, hunks });
    } else {
      throw new PatchError(`riga inattesa fuori da un file: "${line.slice(0, 60)}"`);
    }
  }
  if (ops.length === 0) throw new PatchError('patch vuota: nessun file');
  return ops;
}

function isFileHeader(line: string): boolean {
  return (
    line.startsWith('*** Add File:') ||
    line.startsWith('*** Delete File:') ||
    line.startsWith('*** Update File:')
  );
}

type Normalizer = (s: string) => string;
const NORMALIZERS: readonly Normalizer[] = [
  (s) => s,
  (s) => s.replace(/\s+$/, ''),
  (s) => s.trim(),
];

function matchesAt(file: string[], at: number, old: string[], norm: Normalizer): boolean {
  if (at < 0 || at + old.length > file.length) return false;
  for (let k = 0; k < old.length; k++) if (norm(file[at + k]!) !== norm(old[k]!)) return false;
  return true;
}

/**
 * Il nuovo contenuto di `path` dopo gli hunk, o un `PatchError` che dice quale
 * hunk non si applica e perché. Confronto esatto, poi senza spazi finali, poi
 * senza spazi ai bordi: il primo livello che trova un match **unico** vince.
 */
export function applyHunks(original: string, hunks: readonly Hunk[], path: string): string {
  const hadFinalNewline = original.endsWith('\n');
  const file =
    original === '' ? [] : (hadFinalNewline ? original.slice(0, -1) : original).split('\n');
  let cursor = 0;
  const out: string[] = [];
  let copied = 0;
  hunks.forEach((hunk, n) => {
    const label = `${path}, hunk ${n + 1}`;
    let from = cursor;
    if (hunk.anchor !== null) {
      const a = hunk.anchor.trim();
      const found = file.findIndex((l, idx) => idx >= cursor && l.trim() === a);
      if (found === -1)
        throw new PatchError(`${label}: ancora "@@ ${hunk.anchor.slice(0, 80)}" non trovata`);
      from = found + 1;
    }
    let at = -1;
    for (const norm of NORMALIZERS) {
      const hits: number[] = [];
      for (let s = from; s + hunk.old.length <= file.length; s++) {
        if (matchesAt(file, s, hunk.old, norm)) hits.push(s);
      }
      const candidates = hunk.atEnd
        ? hits.filter((s) => s + hunk.old.length === file.length)
        : hits;
      if (candidates.length === 1) {
        at = candidates[0]!;
        break;
      }
      if (candidates.length > 1)
        throw new PatchError(
          `${label}: il testo da sostituire compare ${candidates.length} volte: aggiungi righe di contesto o un'ancora "@@"; niente è stato scritto`,
        );
    }
    if (at === -1)
      throw new PatchError(
        `${label}: il testo da sostituire non è nel file ("${(hunk.old[0] ?? '').slice(0, 80)}…") — se lo hai copiato da fs_read, togli i numeri di riga; niente è stato scritto`,
      );
    out.push(...file.slice(copied, at), ...hunk.next);
    copied = at + hunk.old.length;
    cursor = copied;
  });
  out.push(...file.slice(copied));
  if (out.length === 0) return '';
  const endsNewline = hadFinalNewline || original === '';
  return `${out.join('\n')}${endsNewline ? '\n' : ''}`;
}

/** Ogni riga di testo che il modello ha scritto nella patch, per `diffIsModelAuthored`. */
export function suppliedLines(ops: readonly PatchOp[]): string[] {
  return ops.flatMap((op) => {
    if (op.kind === 'add') return op.content.split('\n');
    if (op.kind === 'delete') return [];
    return op.hunks.flatMap((h) => [...h.old, ...h.next]);
  });
}
