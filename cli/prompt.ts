import { createInterface } from 'node:readline';

/**
 * Gli input su cui un EOF è già arrivato.
 *
 * **Un EOF è un fatto che vale una volta sola per il processo, non per la
 * domanda.** Quando l'owner preme Ctrl+D, readline lo consuma, risolve
 * `undefined` e chiude la propria interfaccia — ma lo stdin sottostante non
 * risulta finito: misurato il 28/08/2026 sotto un pty vero, subito dopo il
 * primo prompt `process.stdin.readableEnded` è **false** e `destroyed` è
 * **false**. In modalità raw readline sintetizza l'EOF dal carattere `^D`, e
 * il tty non emette mai `end`. Quindi la *seconda* domanda apre una nuova
 * interfaccia su uno stream da cui non arriverà mai più né un dato né un
 * `close`: la promise non si decide, e il comando resta appeso per sempre.
 *
 * Non è teorico. `muffin init` su un terminale vero, con un runtime locale
 * acceso, fa due domande: «uso il runtime locale?» e poi la chiave. Con ollama
 * in esecuzione, un Ctrl+D alla prima faceva restare `init` appeso a tempo
 * indefinito — peggio di qualunque percorso headless, che esce e dice cosa
 * manca. Senza ollama la seconda domanda era la prima, e il difetto non si
 * vedeva: la macchina dell'owner l'ha reso visibile accendendo ollama.
 *
 * Ricordarlo qui è più onesto che interrogare lo stream, perché lo stream non
 * lo sa. Una `WeakSet` e non un booleano globale così due input diversi (un
 * test che ne inietta uno finto, e il vero `process.stdin`) restano due fatti
 * distinti.
 */
const finiti = new WeakSet<NodeJS.ReadStream>();

/**
 * Read a secret from the terminal without echoing it. Resolves to undefined
 * when the input is not a TTY, so a headless caller falls back to a flag or env
 * var instead of blocking a pipe forever (see cli/init.ts docstring).
 *
 * Undefined **also** when a terminal's input ends — Ctrl+D, or a closing pipe
 * behind a pty. `rl.question`'s callback never fires on EOF: readline emits
 * `close` instead, so a promise that only resolves in that callback never
 * settles at all. Node then prints `Detected unsettled top-level await` and
 * exits 13, with nothing written.
 *
 * Measured on `muffin init` under a real pty (27/08/2026): the very first
 * prompt of the very first command, at a question whose own text says Enter
 * skips it. Ctrl+D there has to be at least as good as Enter, and it was worse
 * than any headless path — those exit 0 and name the flag.
 *
 * The `isTTY` guard covered "no terminal at all" and read as if it covered
 * this. It is the same shape twice: an input that stops is not an input that
 * was never there.
 *
 * readline runs the line discipline for us — backspace works and arrow-key
 * escape sequences are absorbed as cursor moves rather than captured into the
 * value — so all we need from it is that it writes nothing at all.
 *
 * **Nothing at all is the fix, and it took a second measurement to find.** Up
 * to 03/09/2026 this suppressed the echo by overriding readline's internal
 * `_writeToOutput` and then printed the question with `output.write(question)`.
 * Under `tmux capture-pane` on `muffin init` the question was **not there**:
 * the row was blank and the cursor sat in column 0, so a terminal that was in
 * fact accepting input looked hung. `rl.question(q, cb)` sets the prompt and
 * calls `prompt()`, which on a terminal redraws the line — and the redraw
 * (Node's `internal/readline/interface.js`, `kRefreshLine`) sends
 * `cursorTo(this.output, 0)` and `clearScreenDown(this.output)` **straight to
 * the stream**. Only `kWriteToOutput` goes through the hook; those two do not.
 * So the override could hide the echo and could not stop the erase.
 *
 * Therefore readline gets **no output stream**: `createInterface` documents
 * `output` as optional, and every place the interface touches it is guarded —
 * `kWriteToOutput` checks for null/undefined, and `cursorTo`/`moveCursor`/
 * `clearScreenDown` (`internal/readline/callbacks.js`) return early on a null
 * stream. The line discipline lives on `input` and is untouched. This is a
 * public option instead of an internal, and it is strictly *more* silent than
 * the override was: not the characters, not their number, not even the cursor
 * drifting right one column per keystroke, which the override still leaked.
 *
 * The question is then simply written to `output` by us, once, and nobody
 * erases it. The trade-off is that we own the newline too — see the `close`
 * listener, which writes it on both paths.
 *
 * input/output are injectable so the read path is testable without a real TTY.
 *
 * An empty Enter is not a skip. Dogfood hit this on `muffin init`: the prompt
 * said Enter skips, and a stray Enter dropped the key with no second chance.
 * Empty Enter asks for confirmation; Ctrl+D (EOF) still cancels immediately,
 * because there is no line left to confirm.
 */
const SKIP_SECRET = /^(y|yes|s|si|sì)$/i;

export async function promptSecret(
  question: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
): Promise<string | undefined> {
  for (;;) {
    const read = await readHiddenLine(question, input, output);
    if (read === 'no-tty' || read === 'eof') return undefined;
    if (read !== 'empty') return read.value;
    const confirm = await readHiddenLine('Invio vuoto: saltare davvero? [y/N] ', input, output);
    if (confirm === 'no-tty' || confirm === 'eof') return undefined;
    if (confirm !== 'empty' && SKIP_SECRET.test(confirm.value)) return undefined;
  }
}

type HiddenRead = 'eof' | 'empty' | { value: string };

function readHiddenLine(
  question: string,
  input: NodeJS.ReadStream,
  output: NodeJS.WriteStream,
): Promise<HiddenRead | 'no-tty'> {
  if (!input.isTTY || finiti.has(input)) return Promise.resolve('no-tty');
  return new Promise((resolve) => {
    let risposto = false;
    let settled = false;
    const finish = (value: HiddenRead) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    // Senza `output`: readline non scrive un byte, quindi non c'è un'eco da
    // sopprimere e non c'è il ridisegno che cancellava la domanda.
    const rl = createInterface({ input, terminal: true });
    // La domanda la scriviamo noi, e resta: nessuno la ridisegna sopra.
    output.write(question);
    // Prima di `question`, non dopo: un input già chiuso emette `close` subito,
    // e un ascoltatore registrato dopo non lo sentirebbe mai.
    rl.on('close', () => {
      // `question` risolve e poi chiude, quindi questo scatta anche sul
      // percorso normale — dove non fa niente, perché la promise è già decisa.
      // Ma `risposto` distingue i due casi, ed è la distinzione che conta: solo
      // una chiusura **senza risposta** è un EOF, e solo un EOF va ricordato.
      if (!risposto) finiti.add(input);
      // L'a capo è nostro perché l'eco non c'è: readline non scrive niente,
      // nemmeno il `\r\n` dell'invio. Vale su entrambi i percorsi — questo
      // ascoltatore scatta anche dopo una risposta, dove la promise è già
      // decisa e resta solo la riga da chiudere.
      output.write('\n');
      finish('eof');
    });
    rl.question('', (answer) => {
      // Risolvere PRIMA di chiudere: `rl.close()` emette `close` da lì, e
      // l'ascoltatore qui sopra risolverebbe `undefined` per primo — cioè ogni
      // risposta diventerebbe "non ha risposto". Costa una riga di ordine e
      // vale una chiave incollata e buttata via in silenzio.
      risposto = true;
      const trimmed = answer.trim();
      finish(trimmed === '' ? 'empty' : { value: trimmed });
      rl.close();
    });
  });
}

/**
 * Ask a plain question on the terminal. Undefined when the input is not a TTY,
 * or when a terminal's input ends — see `promptSecret` for the whole reason.
 * Every caller already reads undefined as "not answered", which is exactly what
 * Ctrl+D means.
 */
export function promptLine(
  question: string,
  input: NodeJS.ReadStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout,
): Promise<string | undefined> {
  if (!input.isTTY || finiti.has(input)) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    let risposto = false;
    const rl = createInterface({ input, output });
    rl.on('close', () => {
      // Stessa distinzione di `promptSecret`: chiusura senza risposta = EOF.
      if (!risposto) finiti.add(input);
      resolve(undefined);
    });
    rl.question(question, (answer) => {
      // Stesso ordine, stessa ragione di `promptSecret`.
      risposto = true;
      resolve(answer.trim());
      rl.close();
    });
  });
}

/**
 * Where a `secret set NAME` value comes from — one decision, tested here.
 *
 * P0 2026-09-18: `cmdSecret` always called `readAllStdin()` first, which
 * waits ~3s for a first byte that an interactive terminal never sends on its
 * own — so `muffin secret set NAME` typed by the owner errored
 * ("stdin non ha prodotto niente entro 3s") instead of prompting. The rule:
 * a TTY gets the masked prompt immediately; a pipe keeps the stdin path.
 * Never argv (callers have no value slot), never env (no variable is read
 * anywhere on this path), Ctrl+D/empty refuses cleanly with nothing written.
 */
export type SecretInput = { ok: true; value: string } | { ok: false; message: string };

export async function resolveSecretInput(deps: {
  stdinIsTTY: boolean;
  name: string;
  readPiped: () => string;
  prompt: (question: string) => Promise<string | undefined>;
}): Promise<SecretInput> {
  if (deps.stdinIsTTY) {
    const entered = await deps.prompt('Valore del segreto (nascosto — Ctrl+D per annullare): ');
    if (!entered)
      return { ok: false, message: 'nessun valore inserito — niente scritto, niente cambiato.' };
    return { ok: true, value: entered };
  }
  let value: string;
  try {
    value = deps.readPiped().trim();
  } catch (error) {
    return {
      ok: false,
      message: `non riesco a leggere stdin: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!value) {
    return {
      ok: false,
      message: `no value on stdin — pipe it: echo -n "$KEY" | muffin secret set ${deps.name}`,
    };
  }
  return { ok: true, value };
}

/**
 * The one instruction telling an owner how to store a secret — every CLI
 * message funnels through here instead of rewording it.
 *
 * Canonical since the `--persist`/multi-copy era ended: `writeAuthoritativeSecret`
 * is the sole durable target, so there is nothing to choose (no `--persist`,
 * no backend flag) and nothing to type inline (a literal value lands in shell
 * history and `ps`). Two doors: the masked TTY prompt, or a pipe from a
 * vault — never a literal, never an env variable (nothing reads env here).
 */
export function secretStoreHint(name: string): string {
  return (
    `muffin secret set ${name} — dal terminale, al prompt nascosto; ` +
    `oppure da un vault: op read ... | muffin secret set ${name}. ` +
    `Mai il valore nella riga di comando, mai variabili d'ambiente.`
  );
}
