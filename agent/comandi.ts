import { type Config, loadConfig, saveConfig } from '../core/config/config.js';
import { describeSettableKnobs, formatSetOutcome, setConfigKnob } from '../core/config/settings.js';
import { isThinkingEffort, THINKING_EFFORTS, type Thinking } from '../core/config/thinking.js';
import { annulla, ultimoDisfacibile } from '../core/undo/annulla.js';
import { CONSERVATIVE, loadEffectiveProfiles, selectSourcedProfile } from './profiles/profile.js';

/**
 * I comandi che una persona può dare a Muffin, in un posto solo.
 *
 * Vivevano dentro il ciclo del REPL, intrecciati con le sue variabili locali,
 * quindi non erano richiamabili da nessun'altra parte. Il 28/08/2026 l'owner
 * ha acceso Telegram e la conseguenza si è vista subito: `/new`, `/session`,
 * `/spend`, `/think`, `/model` e `/debug` esistevano solo nel terminale, e dal
 * telefono non c'era modo di sapere quanto si stava spendendo né di ricominciare
 * una conversazione. La sua richiesta è stata «tutti i / commands che abbiamo
 * nella CLI dobbiamo riportarli su telegram, SEMPRE».
 *
 * **Il modo di mantenere quel "sempre" non è copiarli.** Due elenchi divergono,
 * e il primo a divergere è quello che nessuno legge: un comando aggiunto di là
 * e non di qua semplicemente non esisterebbe, in silenzio. Questo modulo è la
 * cosa che si aggiunge, e le due superfici la leggono.
 *
 * **Cosa resta della superficie.** Un comando qui dentro dice *cosa è successo*
 * e *cosa dire*; non tocca lo stato di chi lo ha chiamato. `/new` non apre una
 * sessione — dichiara che quella di prima è chiusa, e il terminale apre un id
 * nuovo mentre Telegram, che l'id lo deriva dalla chat, archivia il file. Stesso
 * significato per chi legge, meccanismo diverso dove deve esserlo.
 */

export type Verbosity = 'normale' | 'debug';

export type EsitoComando = {
  /** Cosa dire a chi ha chiesto. Sempre presente: un comando muto è un comando rotto. */
  testo: string;
  /** `/new`: la conversazione di prima è chiusa. Ogni superficie sa come farlo sul serio. */
  nuovaSessione?: boolean;
  /** `/debug`: il livello di dettaglio è cambiato. */
  verbosity?: Verbosity;
  /** `/exit`: solo dove esiste un processo da chiudere. */
  esci?: boolean;
  /** Nessun comando con questo nome. La superficie decide se mostrare l'aiuto. */
  sconosciuto?: boolean;
};

/**
 * Le leve sul lavoro in corso (ADR-0054): chi le tiene è la superficie, perché
 * è la superficie a sapere quale turno è vivo per *questa* conversazione.
 *
 * `vivo` dice se c'è un turno da fermare o correggere; `stop` e `steer`
 * tornano `false` quando non c'è, e il comando lo dice invece di fingere.
 * `pausa` è il fatto durevole condiviso da tutti i processi sullo stesso
 * database (`core/runtime/pausa.ts`): `/pause` dal telefono ferma anche i job
 * del terminale.
 */
export type Controlli = {
  vivo: () => boolean;
  stop: () => boolean;
  steer: (testo: string) => boolean;
  pausa: { attiva: () => boolean; metti: () => void; togli: () => void };
};

export type ContestoComandi = {
  home: string;
  /** Assenti dove non esiste un turno da governare (`muffin run`, i test): i quattro comandi rispondono che qui non possono. */
  controlli?: Controlli | undefined;
  /** Letta e riscritta: `/model` e `/think` la cambiano davvero. */
  config: Config;
  /** Riletta dopo una scrittura, così il chiamante vede cosa è cambiato. */
  onConfig?: (next: Config) => void;
  profilo: { name: string; thinking: Thinking };
  onThinking?: (t: Thinking) => void;
  /**
   * `/stato`: cosa sta facendo Muffin adesso (ADR-0118). Iniettato, come `model`:
   * chi ha il database in mano lo costruisce (`core/activity`), qui arriva solo
   * il testo. Assente dove non c'è un database da leggere.
   */
  attivita?: ((id: string) => string | Promise<string>) | undefined;
  budget: {
    status: () => { monthUsd: number; monthlyCapUsd: number; exhausted: boolean };
    tenantTodayUsd: (t: string) => number;
  };
  sessionId: string;
  verbosity: Verbosity;
  /**
   * Dove esiste un processo da chiudere. Il terminale sì; Telegram no, e
   * `/exit` lì non viene nemmeno elencato — un comando che non fa niente è
   * peggio di un comando che manca.
   */
  puoiUscire: boolean;
  /**
   * `muffin model`, iniettato invece che importato.
   *
   * Vive in `cli/model.ts` perché è anche un comando della CLI, e un modulo di
   * `agent/` che importa da `cli/` è la stessa direzione sbagliata che questo
   * file esiste per non prendere: sarebbe un connettore che ha bisogno del
   * terminale per cambiare modello. La superficie lo passa; qui si sa solo che
   * qualcuno scrive righe.
   */
  model: (argv: string[], out: (riga: string) => void) => Promise<unknown>;
  /**
   * `/riavvia` e `/aggiorna` (commodity C2, #1312): iniettato dalla
   * superficie, che sa eseguire fuori dal gateway. Assente = i comandi
   * rispondono che qui non possono. Il gate owner+DM sta nel connettore
   * prima di arrivare qui; il modello non ha nessun percorso a questi
   * comandi (nessun tool li espone).
   */
  sistema?: SistemaComandi | undefined;
  /** Chat di origine (DM owner Telegram): dove vive il messaggio di stato di /riavvia e /aggiorna. */
  chatId?: number | undefined;
  /**
   * `/debug` report (#1325): plain words by default, technical detail
   * when `dettaglio`. Injected by the surface, which owns the runtime
   * facts and doctor; absent (REPL) `/debug` keeps its verbosity
   * toggle meaning. The owner-private gate is the connector's, before
   * this ever runs.
   */
  debug?: ((dettaglio: boolean) => Promise<string>) | undefined;
  /** /coding (#1339): session exec grants, injected by the surface. */
  coding?:
    | {
        list: (sessionId: string) => { root: string; grantedAt: string }[];
        revoke: (sessionId: string) => number;
      }
    | undefined;
};

export type SistemaComandi = {
  /** Anteprima update: canale e SHA bersaglio, o errore leggibile. */
  anteprimaAggiornamento: () => Promise<
    { ok: true; canale: string; sha: string; dettaglio: string } | { ok: false; testo: string }
  >;
  /**
   * Esegue fuori dal gateway (processo staccato) e apre il messaggio di
   * stato live nella DM owner (#1333). Torna il testo da rispondere:
   * `''` vuol dire che il messaggio di stato è già stato mandato e sarà
   * editato in tempo reale — nessuna seconda risposta.
   */
  riavvia: (chatId?: number) => Promise<string>;
  aggiorna: (sha: string, chatId?: number) => Promise<string>;
  /** Conferma in attesa, legata allo SHA, con scadenza. */
  pending?: { sha: string; canale: string; scadeAt: number } | undefined;
  pendingRiavvia?: { scadeAt: number } | undefined;
  /** Un update/restart è già in corso: niente concorrenti. */
  inCorso?: (() => boolean) | undefined;
  now?: () => number;
};

/** Una riga per comando: nome, e cosa fa. L'aiuto e l'elenco per il menu di Telegram nascono da qui. */
export const COMANDI: readonly {
  nome: string;
  aiuto: string;
  soloTerminale?: boolean;
  /** Solo DM owner Telegram: fuori dal menu globale e dall'aiuto REPL. */
  soloOwnerDm?: boolean;
}[] = [
  { nome: 'new', aiuto: 'inizia una conversazione nuova' },
  { nome: 'session', aiuto: "mostra l'id della conversazione" },
  { nome: 'spend', aiuto: 'quanto hai speso questo mese e oggi' },
  {
    nome: 'think',
    aiuto: `ragionamento: on | off | reset | un livello (${THINKING_EFFORTS.join(', ')}) — i valori validi dipendono dal modello; senza argomenti lo mostra`,
  },
  {
    nome: 'model',
    aiuto:
      'modello: [main|light] [--provider <id> | --endpoint <url>] <slug>, --list o niente per lo stato; menu guidato nel terminale con `muffin config`',
  },
  { nome: 'config', aiuto: 'set <chiave> <valore> — solo le poche manopole scrivibili da qui' },
  {
    nome: 'debug',
    aiuto:
      'come sto: modello, lane, tempi e controlli in parole semplici; /debug dettaglio per il tecnico, on | off per le righe nei turni',
  },
  {
    nome: 'annulla',
    aiuto:
      "disfa l'ultimo turno che ha cambiato file: da solo mostra cosa tornerebbe, `/annulla conferma` lo fa",
  },
  { nome: 'stato', aiuto: '[ID] attività in corso o dettaglio di un lavoro' },
  {
    nome: 'coding',
    aiuto: 'grant shell di sessione nel workspace: /coding mostra, /coding revoca toglie',
  },
  { nome: 'stop', aiuto: 'interrompe il turno in corso; quelli in coda restano' },
  { nome: 'steer', aiuto: '<testo> — corregge il turno in corso, al prossimo passo' },
  { nome: 'pause', aiuto: 'ferma job e turni in coda finché non riprendi' },
  { nome: 'resume', aiuto: 'riprende dopo /pause' },
  { nome: 'riavvia', aiuto: 'riavvia il gateway (chiede conferma)', soloOwnerDm: true },
  {
    nome: 'aggiorna',
    aiuto: 'anteprima update dal canale dev; /aggiorna conferma <sha> lo esegue',
    soloOwnerDm: true,
  },
  { nome: 'help', aiuto: 'questo elenco' },
  { nome: 'exit', aiuto: 'esci (o Ctrl+D)', soloTerminale: true },
];

/** L'aiuto, generato — mai un secondo elenco scritto a mano accanto al primo. */
export function aiuto(puoiUscire: boolean): string {
  const usabili = COMANDI.filter(
    (c) => (puoiUscire || c.soloTerminale !== true) && c.soloOwnerDm !== true,
  );
  const largo = Math.max(...usabili.map((c) => c.nome.length));
  return usabili.map((c) => `/${c.nome.padEnd(largo)} ${c.aiuto}`).join('\n');
}

/** Il testo è un comando? Il `/` da solo non basta: `/` seguito da niente è testo. */
export function sembraComando(testo: string): boolean {
  return /^\/[a-z]+/i.test(testo.trim());
}

export async function eseguiComando(riga: string, ctx: ContestoComandi): Promise<EsitoComando> {
  const testo = riga.trim();
  const nome = /^\/([a-z]+)/i.exec(testo)?.[1]?.toLowerCase() ?? '';
  const arg = testo.slice(nome.length + 1).trim();

  switch (nome) {
    case 'exit':
      // Su una superficie senza processo da chiudere non è un comando muto: è
      // uno sconosciuto, e viene trattato come tale.
      return ctx.puoiUscire ? { testo: '', esci: true } : { testo: '', sconosciuto: true };

    case 'help':
      return { testo: aiuto(ctx.puoiUscire) };

    case 'new':
      return {
        testo: 'conversazione nuova: quella di prima non la ricordo più.',
        nuovaSessione: true,
      };

    case 'session':
      return { testo: ctx.sessionId };

    // Disfare l'ultimo turno che ha cambiato file (S2): dal journal per-file e
    // dal git ombra del workspace, comandi di shell compresi. Senza `conferma`
    // mostra cosa tornerebbe e non tocca niente; con `conferma <turno>` agisce
    // su quel turno (l'anteprima lo nomina), così un turno nuovo arrivato fra
    // l'anteprima e la conferma non viene disfatto al posto dell'altro.
    case 'annulla': {
      const [verbo, quale] = arg.split(/\s+/).filter((p) => p !== '');
      const turnId = quale ?? ultimoDisfacibile(ctx.home)?.turnId;
      if (turnId === undefined) return { testo: 'niente da disfare.' };
      if (verbo !== undefined && verbo !== 'conferma')
        return { testo: '/annulla — mostra cosa tornerebbe; /annulla conferma — lo fa.' };
      const esito = await annulla(ctx.home, { turnId, yes: verbo === 'conferma' });
      const testo = esito.lines
        .map((l) => l.text)
        .join('')
        .trim();
      return {
        testo:
          verbo === 'conferma'
            ? testo
            : `${testo.replace('aggiungi --yes per procedere.', `per farlo: /annulla conferma ${turnId}`)}`,
      };
    }

    case 'coding': {
      if (ctx.coding === undefined) return { testo: 'qui il coding non è cablato.' };
      if (arg === 'revoca') {
        const n = ctx.coding.revoke(ctx.sessionId);
        return {
          testo:
            n === 0
              ? 'nessun grant di sessione attivo da revocare.'
              : `revocato: shell di sessione tolta (${n} grant). Il prossimo comando nel workspace chiederà di nuovo.`,
        };
      }
      if (arg !== '') return { testo: '/coding mostra i grant; /coding revoca li toglie.' };
      const grants = ctx.coding.list(ctx.sessionId);
      return {
        testo:
          grants.length === 0
            ? 'nessun grant shell di sessione: il primo coding_run nel workspace chiederà il tuo sì.'
            : grants
                .map(
                  (g) =>
                    `shell sandboxed concessa in ${g.root} dal ${g.grantedAt} (revoca: /coding revoca)`,
                )
                .join('\n'),
      };
    }

    // Le quattro leve di ADR-0054. Ognuna dice cosa ha fatto davvero: un
    // «fermato» su niente sarebbe la stessa bugia di un «inviato» non arrivato.
    case 'stop': {
      if (ctx.controlli === undefined) return { testo: "qui non c'è un turno da fermare." };
      return {
        testo: ctx.controlli.stop()
          ? 'fermato: il turno in corso si interrompe al prossimo passo.'
          : 'nessun turno in corso.',
      };
    }
    case 'steer': {
      if (ctx.controlli === undefined) return { testo: "qui non c'è un turno da correggere." };
      if (arg === '')
        return { testo: '/steer <cosa cambiare> — senza testo non so cosa correggere.' };
      return {
        // Onesto per **ogni** esito che il codice produce, perche' nel momento
        // in cui si risponde non si sa quale sara' vero. La correzione entra al
        // prossimo confine di giro se un giro arriva, e una risposta senza tool
        // e' un giro solo. Se il turno si sospende non e' finito: viaggia nei
        // suoi messaggi persistiti e la vede al risveglio (emendamento 03/09b).
        // E se il turno esce in qualunque altro modo — risposta, budget, cap,
        // errore, e anche il rethrow di un provider che ha esaurito i
        // ritentativi — l'imbuto di `agent/loop.ts` la scrive in conversazione
        // (emendamento 03/09c), da dove la prende il turno dopo; se **quella**
        // scrittura fallisce, il turno stesso lo dice nel suo testo. L'unica
        // strada che la butta e' `/stop`, ed e' l'owner ad averlo chiesto:
        // quindi la conferma la nomina, invece di prometterla e basta.
        testo: ctx.controlli.steer(arg)
          ? 'ricevuto: lo uso al prossimo passo di questo turno, o al suo risveglio se si mette ad aspettare; comunque finisca — anche male — resta in conversazione per il turno dopo, o te lo dico, e solo /stop lo butta.'
          : 'nessun turno in corso: dimmelo come messaggio normale.',
      };
    }
    case 'pause': {
      if (ctx.controlli === undefined) return { testo: "qui non c'è niente da mettere in pausa." };
      if (ctx.controlli.pausa.attiva()) return { testo: 'già in pausa. /resume per riprendere.' };
      ctx.controlli.pausa.metti();
      return {
        testo:
          'in pausa: nessun job parte e i messaggi restano in coda finché non dici /resume.' +
          (ctx.controlli.vivo()
            ? ' Il turno in corso finisce; /stop se vuoi fermare anche quello.'
            : ''),
      };
    }
    case 'resume': {
      if (ctx.controlli === undefined) return { testo: "qui non c'è niente da riprendere." };
      if (!ctx.controlli.pausa.attiva()) return { testo: 'non ero in pausa.' };
      ctx.controlli.pausa.togli();
      return { testo: 'ripreso: riparto da quello che è rimasto in coda.' };
    }

    case 'riavvia': {
      if (ctx.sistema === undefined) return { testo: 'qui non posso riavviarmi.' };
      const nowR = ctx.sistema.now?.() ?? Date.now();
      if (arg !== 'conferma') {
        ctx.sistema.pendingRiavvia = { scadeAt: nowR + 5 * 60_000 };
        return {
          testo:
            'Riavvio il gateway? I turni in corso si interrompono. Per farlo: /riavvia conferma (vale 5 minuti)',
        };
      }
      if (ctx.sistema.pendingRiavvia === undefined || ctx.sistema.pendingRiavvia.scadeAt < nowR) {
        ctx.sistema.pendingRiavvia = undefined;
        return { testo: 'nessuna richiesta valida: fai prima /riavvia.' };
      }
      if (ctx.sistema.inCorso?.() === true)
        return { testo: 'un aggiornamento/riavvio è già in corso: aspetta che finisca.' };
      ctx.sistema.pendingRiavvia = undefined;
      return { testo: await ctx.sistema.riavvia(ctx.chatId) };
    }

    case 'aggiorna': {
      if (ctx.sistema === undefined) return { testo: 'qui non posso aggiornarmi.' };
      const sistema = ctx.sistema;
      const now = sistema.now?.() ?? Date.now();
      const [verbo, shaArg] = arg.split(/\s+/).filter((p) => p !== '');
      if (verbo === 'conferma') {
        const pending = sistema.pending;
        if (pending === undefined || pending.scadeAt < now) {
          sistema.pending = undefined;
          return { testo: 'nessuna anteprima valida: fai prima /aggiorna.' };
        }
        if (shaArg === undefined || !pending.sha.startsWith(shaArg) || shaArg.length < 7)
          return {
            testo: `conferma non legata all'anteprima (${pending.canale} ${pending.sha.slice(0, 12)}): /aggiorna conferma ${pending.sha.slice(0, 12)}`,
          };
        if (sistema.inCorso?.() === true)
          return { testo: 'un aggiornamento/riavvio è già in corso: aspetta che finisca.' };
        sistema.pending = undefined;
        return { testo: await sistema.aggiorna(pending.sha, ctx.chatId) };
      }
      if (verbo !== undefined)
        return { testo: '/aggiorna — anteprima; /aggiorna conferma <sha> — esegue.' };
      const anteprima = await sistema.anteprimaAggiornamento();
      if (!anteprima.ok) return { testo: anteprima.testo };
      sistema.pending = {
        sha: anteprima.sha,
        canale: anteprima.canale,
        scadeAt: (sistema.now?.() ?? Date.now()) + 5 * 60_000,
      };
      return {
        testo: `${anteprima.dettaglio}\nPer aggiornare a ${anteprima.canale} ${anteprima.sha.slice(0, 12)}: /aggiorna conferma ${anteprima.sha.slice(0, 12)} (vale 5 minuti)`,
      };
    }

    case 'stato':
      return { testo: (await ctx.attivita?.(arg)) ?? 'qui non so leggere cosa sta succedendo.' };

    case 'spend': {
      const s = ctx.budget.status();
      const oggi = ctx.budget.tenantTodayUsd('host');
      return {
        testo:
          `$${s.monthUsd.toFixed(4)} / $${String(s.monthlyCapUsd)} questo mese${s.exhausted ? ' — esaurito' : ''}\n` +
          `oggi: $${oggi.toFixed(4)}` +
          (ctx.config.provider.kind === 'openai-chatgpt'
            ? '\nChatGPT plan quota/credits excluded from API-dollar estimates: https://chatgpt.com/settings/usage'
            : ''),
      };
    }

    case 'debug': {
      // With a report wired (Telegram owner DM, gated in the
      // connector): /debug is the plain-words report, /debug
      // dettaglio the technical one. on|off keep the verbosity
      // meaning everywhere.
      if (ctx.debug !== undefined && (arg === '' || arg === 'dettaglio' || arg === 'tecnico'))
        return { testo: await ctx.debug(arg !== '') };
      const out = debugCommand(arg, ctx.verbosity);
      return { testo: out.line, ...(out.set === undefined ? {} : { verbosity: out.set }) };
    }

    case 'think': {
      const out = thinkingCommand(arg, ctx.profilo.thinking, ctx.config.thinking, ctx.profilo.name);
      if (out.set !== undefined) {
        const { thinking: _tolto, ...senza } = ctx.config;
        const next = out.set === null ? senza : { ...ctx.config, thinking: out.set };
        saveConfig(next, ctx.home);
        ctx.onConfig?.(next);
        // La corsia principale ha un `Profile` tutto suo (`withThinking` copia
        // sempre), quindi girare la manopola qui non tocca la corsia della
        // memoria — che il ragionamento se lo spegne da sé comunque. La
        // selezione passa dagli effective profiles come il runtime, altrimenti
        // `/think` e il turno vedrebbero due profili diversi sullo stesso
        // modello owner.
        ctx.onThinking?.(
          out.set ??
            (
              selectSourcedProfile(next.models.main, loadEffectiveProfiles(ctx.home))?.profile ??
              CONSERVATIVE
            ).thinking,
        );
      }
      return { testo: out.line };
    }

    case 'model': {
      const righe: string[] = [];
      const argv = arg === '' ? [] : arg.split(/\s+/);
      // «Vale dal prossimo turno» only when the model selection actually
      // changed (#1342), measured on the config before/after — not guessed
      // from argv: a read (`/model`, `--list`), re-selecting the same
      // model, or toggling embeddings changes no lane's model, and saying
      // so anyway taught the owner to ignore the line when it matters.
      let prima: string;
      try {
        prima = modelSelectionFingerprint(loadConfig(ctx.home));
      } catch {
        prima = modelSelectionFingerprint(ctx.config);
      }
      const code = await ctx.model(argv, (l) => righe.push(l));
      const dopo = loadConfig(ctx.home);
      ctx.onConfig?.(dopo);
      const cambiato = code === 0 && modelSelectionFingerprint(dopo) !== prima;
      return {
        testo:
          `${righe.join('\n')}${cambiato ? '\n(il modello nuovo vale dal prossimo turno)' : ''}`.trim(),
      };
    }

    // La stessa funzione di `muffin config set` (`core/config/settings.ts`):
    // un comando come questo non crea mai un turno — il connector lo
    // intercetta prima di chiamare il modello — quindi non c'è bisogno che
    // passi dal kernel per tenere il modello fuori da questa manopola.
    case 'config': {
      const [sub, chiave, ...resto] = arg.split(/\s+/).filter((s) => s !== '');
      if (sub !== 'set' || chiave === undefined || resto.length === 0) {
        return {
          testo:
            '/config set <chiave> <valore> — le chiavi che si possono cambiare da qui:\n' +
            describeSettableKnobs(),
        };
      }
      const outcome = setConfigKnob(ctx.home, chiave, resto.join(' '));
      if (outcome.ok) ctx.onConfig?.(loadConfig(ctx.home));
      return { testo: formatSetOutcome(outcome) };
    }

    default:
      return { testo: '', sconosciuto: true };
  }
}

/**
 * The lane model selection a `/model` command can change — models,
 * providers and fallback chains — as a stable fingerprint for the
 * before/after comparison above. Key order is normalized so a config
 * rewrite that changes nothing semantic does not claim a change.
 */
function modelSelectionFingerprint(config: Config): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, entry]) => [key, stable(entry)]),
      );
    return value;
  };
  return JSON.stringify(
    stable({
      models: config.models,
      provider: config.provider,
      lightProvider: config.lightProvider,
      fallbacks: config.fallbacks,
    }),
  );
}

export function debugCommand(arg: string, current: Verbosity): { line: string; set?: Verbosity } {
  const dillo = (v: Verbosity): string =>
    v === 'debug' ? 'debug: on — giro, token, millisecondi, stop reason' : 'debug: off';
  if (arg === '') {
    const next: Verbosity = current === 'debug' ? 'normale' : 'debug';
    return { line: dillo(next), set: next };
  }
  if (arg === 'on') return { line: dillo('debug'), set: 'debug' };
  if (arg === 'off') return { line: dillo('normale'), set: 'normale' };
  return {
    line: `/debug on | off, oppure /debug da solo per invertirlo — «${arg}» non è nessuno dei due`,
  };
}

export function thinkingCommand(
  arg: string,
  current: Thinking,
  override: Thinking | undefined,
  profileName: string,
): { line: string; set?: Thinking | null } {
  const stato = (t: string, da: string): string =>
    `ragionamento: ${t === 'off' ? 'off' : isThinkingEffort(t) ? `on, livello ${t}` : 'on'} (${da})`;
  const da = override === undefined ? `profilo ${profileName}` : 'config.json';
  if (arg === '') return { line: stato(current, da) };
  if (arg === 'on')
    return {
      line: `${stato('adaptive', 'config.json')} — vale anche ai prossimi avvii`,
      set: 'adaptive',
    };
  if (arg === 'off')
    return { line: `${stato('off', 'config.json')} — vale anche ai prossimi avvii`, set: 'off' };
  if (isThinkingEffort(arg))
    return {
      line: `ragionamento: on, livello ${arg} (config.json) — vale anche ai prossimi avvii`,
      set: arg,
    };
  if (arg === 'reset')
    return { line: `ragionamento: torna a valere il profilo ${profileName}`, set: null };
  return {
    line: `/think on | off | reset, oppure un livello (${THINKING_EFFORTS.join(', ')}) — i valori validi dipendono dal modello e dal server — «${arg}» non è nessuno di questi`,
  };
}
