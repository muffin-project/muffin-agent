/**
 * The command vocabulary is product data: dispatch accepts these names, help
 * projects the owner-facing subset, and shell completion projects the complete
 * supported surface.  Do not keep a second handwritten list in any of them.
 */
export type CommandAudience = 'owner' | 'operator' | 'recovery' | 'inspection';

export type CommandSpec = {
  name: string;
  summary: string;
  audience: CommandAudience;
  primary?: boolean;
  aliases?: readonly string[];
  subcommands?: readonly string[];
};

export const COMMANDS: readonly CommandSpec[] = [
  {
    name: 'init',
    summary: 'configura Muffin; su terminale OpenRouter OAuth, la chiave è il ripiego',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'auth',
    summary: 'collega OpenRouter, ChatGPT e xAI e sceglie l’account attivo',
    audience: 'owner',
    primary: true,
    subcommands: ['login', 'status', 'list', 'switch', 'logout'],
  },
  {
    name: 'chatgpt',
    summary: 'gestisce il collegamento al piano ChatGPT',
    audience: 'owner',
    subcommands: ['login', 'status', 'models', 'use', 'select', 'logout'],
  },
  {
    name: 'model',
    summary: 'sceglie provider e modello per una corsia',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'fallback',
    summary: 'ripieghi in ordine quando il provider principale si ferma',
    audience: 'owner',
    primary: true,
    subcommands: ['add', 'remove', 'reset'],
  },
  {
    name: 'workspace',
    summary: 'dichiara il progetto in cui lavorano i turni',
    audience: 'owner',
    primary: true,
    subcommands: ['set', 'clear'],
  },
  {
    name: 'progetto',
    summary: 'concede a Muffin cartelle da leggere o modificare',
    audience: 'owner',
    subcommands: ['aggiungi', 'home', 'revoca'],
  },
  {
    name: 'surface',
    summary: 'collega e gestisce Telegram e le altre superfici',
    audience: 'owner',
    primary: true,
    subcommands: ['list', 'enable', 'disable', 'default'],
  },
  {
    name: 'search',
    summary: 'configura o disattiva la ricerca web',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'run',
    summary:
      'esegue un obiettivo senza aprire il terminale; sessione nuova, --session ID per continuare',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'update',
    summary: 'aggiorna o torna alla release precedente. Piano dei file con muffin migrate',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'migrate',
    summary: 'mostra il piano per aggiornare i file di un’installazione esistente',
    audience: 'recovery',
  },
  {
    name: 'status',
    summary: 'in breve: versione, gateway, modelli, identità, ricerca, memoria',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'doctor',
    summary: 'diagnostica dettagliata quando qualcosa non torna',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'capability',
    summary: 'capacità aggiuntive (voce locale…): Muffin le installa solo con il tuo sì',
    audience: 'owner',
    aliases: ['capacita'],
    subcommands: ['list', 'status', 'install', 'enable', 'disable', 'remove'],
  },
  {
    name: 'help',
    summary: 'mostra questa guida; --all espone il control plane',
    audience: 'owner',
    primary: true,
  },
  {
    name: 'repl',
    summary: 'alias esplicito della conversazione nel terminale',
    audience: 'operator',
  },
  {
    name: 'config',
    summary: 'ispezione e regolazioni tecniche',
    audience: 'operator',
    subcommands: ['set'],
  },
  { name: 'adopt', summary: 'adotta defaults spediti rimasti indietro', audience: 'recovery' },
  { name: 'backup', summary: 'backup online del database', audience: 'recovery' },
  { name: 'restore', summary: 'ripristino esplicito da backup', audience: 'recovery' },
  {
    name: 'ei-legacy',
    summary: 'backup, diagnosi e staging in pausa di una Home Event Intelligence 0.11',
    audience: 'recovery',
    subcommands: [
      'backup',
      'diagnose',
      'inspect',
      'reconcile',
      'stage',
      'activate',
      'rollback',
      'verify-backup',
    ],
  },
  {
    name: 'rot',
    summary: 'Configurazione in rot/: verifica e migrazione dei default',
    audience: 'recovery',
    subcommands: ['verify', 'migrate'],
  },
  { name: 'uninstall', summary: 'rimuove la Home dopo conferma', audience: 'recovery' },
  {
    name: 'memory',
    summary: 'ispezione e manutenzione della memoria',
    audience: 'inspection',
    aliases: ['memoria'],
    subcommands: [
      'why',
      'search',
      'extract',
      'stats',
      'check',
      'review',
      'pin',
      'unpin',
      'repair-taint',
    ],
  },
  {
    name: 'vault',
    summary: 'ispezione e indicizzazione del vault',
    audience: 'inspection',
    subcommands: ['reindex', 'add', 'ls', 'check'],
  },
  {
    name: 'calendar',
    summary: 'calendario selezionato per l’agenda',
    audience: 'operator',
    subcommands: ['select', 'connect', 'status', 'disconnect'],
  },
  {
    name: 'connections',
    aliases: ['connettori'],
    summary: 'stato locale dei connettori e prossimi passi',
    audience: 'inspection',
    subcommands: ['status'],
  },
  {
    name: 'gmail',
    summary: 'account Gmail per la lettura dei metadati',
    audience: 'operator',
    subcommands: ['select', 'status', 'disconnect'],
  },
  {
    name: 'mcp',
    summary: 'gestione operator di server MCP',
    audience: 'operator',
    subcommands: ['list', 'add', 'remove'],
  },
  {
    name: 'github',
    summary: 'repository GitHub in sola lettura',
    audience: 'operator',
    subcommands: ['connect', 'status', 'disconnect'],
  },
  {
    name: 'jobs',
    summary: 'gestione operator dei job',
    audience: 'operator',
    aliases: ['lavori'],
    subcommands: ['list', 'add', 'remove', 'cap'],
  },
  {
    name: 'gateway',
    summary: 'supervisore e lifecycle del processo',
    audience: 'operator',
    subcommands: ['status', 'turn', 'stop', 'start', 'restart', 'install', 'run', 'unlock'],
  },
  { name: 'observe', summary: 'ispezione della proattività', audience: 'inspection' },
  {
    name: 'prompt',
    summary: 'ispezione del prompt effettivo',
    audience: 'inspection',
    subcommands: ['show', 'version'],
  },
  {
    name: 'secret',
    summary: 'ingresso headless di segreti',
    audience: 'operator',
    aliases: ['segreto'],
    subcommands: ['set'],
  },
  {
    name: 'trace',
    summary: 'tracce e diagnostica dei turni',
    audience: 'inspection',
    subcommands: ['tail', 'grep', 'turn'],
  },
  { name: 'resume', summary: 'continua un turno con lease esaurita', audience: 'recovery' },
  {
    name: 'undo',
    summary: 'annulla gli effetti reversibili di un turno',
    audience: 'recovery',
    aliases: ['annulla'],
  },
  {
    name: 'orientamento',
    summary: 'metrica di orientamento su un database esplicito',
    audience: 'inspection',
  },
  { name: 'effects', summary: 'registro tecnico degli effetti', audience: 'inspection' },
  {
    name: 'judgments',
    summary: 'calibrazione e controfattuale dei giudizi System One',
    audience: 'inspection',
    subcommands: ['report'],
  },
  { name: 'completion', summary: 'genera completion per bash, zsh o fish', audience: 'operator' },
] as const;

export function canonicalCommand(input: string): string {
  return (
    COMMANDS.find((command) => command.name === input || command.aliases?.includes(input))?.name ??
    input
  );
}

/** The spec for a dispatchable name (canonical or alias), or `undefined`. */
export function commandSpec(input: string): CommandSpec | undefined {
  const name = canonicalCommand(input);
  return COMMANDS.find((command) => command.name === name);
}

/**
 * `--help` / `-h` anywhere among a command's own arguments, before a `--`
 * terminator (POSIX: what follows `--` is an operand, never an option).
 *
 * Asked once, in `main`, before any command runs: a command that does not
 * parse `--help` itself must still answer it, and must never *act* on a line
 * that only asked how to use it (`muffin adopt --help` used to adopt).
 */
export function wantsHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '--help' || arg === '-h') return true;
  }
  return false;
}

/**
 * The help page for one command, projected from the same vocabulary as the
 * rest: summary and aliases from `COMMANDS`, then the command's own usage
 * text when it has one, else a usage line built from its subcommands.
 */
export function commandHelp(input: string, usage?: string): string | null {
  const spec = commandSpec(input);
  if (spec === undefined) return null;
  const lines = [`muffin ${spec.name} — ${spec.summary}`];
  if (spec.aliases?.length) lines.push(`alias: ${spec.aliases.join(', ')}`);
  lines.push('');
  if (usage !== undefined && usage.trim() !== '') {
    lines.push(usage.trimEnd());
  } else if (spec.subcommands?.length) {
    lines.push(`uso: muffin ${spec.name} <${spec.subcommands.join('|')}>`);
  } else {
    lines.push(`uso: muffin ${spec.name}`);
  }
  lines.push('', 'Tutti i comandi: muffin help --all');
  return `${lines.join('\n')}\n`;
}

export function primaryHelp(): string {
  const rows = COMMANDS.filter((command) => command.primary).map(
    (command) => `  muffin ${command.name.padEnd(8)} ${command.summary}`,
  );
  return (
    [
      'muffin — il tuo agente personale',
      '',
      '  muffin          apri la chat e prova «riassumi questo file» o «correggi questo refuso».',
      ...rows,
      '',
      'Per diagnosi, recovery e automazioni: muffin help --all',
      'Nel REPL: /help; Tab completa i controlli disponibili.',
    ].join('\n') + '\n'
  );
}

export function allHelp(): string {
  const groups: readonly CommandAudience[] = ['owner', 'recovery', 'operator', 'inspection'];
  const headings: Record<CommandAudience, string> = {
    owner: 'gesti owner:',
    recovery: 'recovery esplicito:',
    operator: 'operator:',
    inspection: 'ispezione:',
  };
  return (
    groups
      .flatMap((audience) => {
        const rows = COMMANDS.filter((command) => command.audience === audience).map(
          (command) => `  muffin ${command.name.padEnd(13)} ${command.summary}`,
        );
        return rows.length === 0 ? [] : ['', headings[audience], ...rows];
      })
      .join('\n') + '\n'
  );
}

function candidates(): string {
  return COMMANDS.flatMap((command) => [command.name, ...(command.aliases ?? [])]).join(' ');
}

function subcommandCases(bashVariable: string): string {
  return COMMANDS.filter((command) => command.subcommands?.length)
    .map(
      (command) =>
        `    ${command.name}) COMPREPLY=( $(compgen -W '${command.subcommands?.join(' ')}' -- "${bashVariable}") ); return ;;`,
    )
    .join('\n');
}

export function completion(shell: string): string | null {
  const words = candidates();
  if (shell === 'bash')
    return `# bash completion for muffin\n_muffin() {\n  if (( COMP_CWORD == 1 )); then\n    COMPREPLY=( $(compgen -W '${words}' -- "${'$'}{COMP_WORDS[1]}") )\n    return\n  fi\n  case "${'$'}{COMP_WORDS[1]}" in\n${subcommandCases('${COMP_WORDS[COMP_CWORD]}')}\n  esac\n}\ncomplete -F _muffin muffin\n`;
  if (shell === 'zsh') {
    const subcommands = COMMANDS.filter((command) => command.subcommands?.length)
      .map(
        (command) =>
          `    ${command.name}) _values 'subcommand' ${command.subcommands?.join(' ')} ;;`,
      )
      .join('\n');
    return `#compdef muffin\n_muffin() {\n  if (( CURRENT == 2 )); then\n    _values 'command' ${words}\n    return\n  fi\n  case "${'$'}words[2]" in\n${subcommands}\n  esac\n}\n_muffin "$@"\n`;
  }
  if (shell === 'fish') {
    const top = words.split(' ').map((word) => `complete -c muffin -f -a ${word}`);
    const sub = COMMANDS.filter((command) => command.subcommands?.length).flatMap((command) =>
      command.subcommands!.map(
        (subcommand) =>
          `complete -c muffin -n '__fish_seen_subcommand_from ${command.name}' -a ${subcommand}`,
      ),
    );
    return [...top, ...sub].join('\n') + '\n';
  }
  return null;
}
