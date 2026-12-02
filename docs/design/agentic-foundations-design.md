# Fondamenta agentiche: Muffin che vive nel computer

**Data:** 2026-12-01 · **Base:** `muffin-project/muffin-agent` `dev` @ `ec6ed173` (clone in `un clone fresco`)
**Stato:** proposta di design. Nessun codice cambiato, nessuna PR aperta.
**Richiesta (l'owner, 2026-12-01):** *«muffin manca ancora di fondamenta agentiche, deve proprio poter vivere nel computer, quindi capiamo bene limiti, scope ecc, permessi e tutto quanto, per fare in modo che se gli chiedo di programmare su un progetto lo possa fare, possa creare artefatti o in generale modificare file, abbia tutte le cose che deve avere un agente come sketchpad o qualsiasi altra cosa».*

---

## 0. In una pagina

Muffin ha già **ottimi mattoni di sicurezza**: un kernel di policy unico (ADR-0013), una sandbox OS vera con Seatbelt e bubblewrap verificata a ogni avvio (ADR-0018/0026), tool file con undo (`fs_write`/`fs_edit`, ADR-0067), todo durevoli, approvazioni durevoli che sopravvivono al riavvio (ADR-0109) e la consegna di file su Telegram (`send_file`). Mancano però **le cose che rendono un agente capace di lavorare davvero**:

1. **Un solo "posto" dove lavorare.** C'è un'unica cartella (`~/muffin-workspace` o `muffin workspace set`), senza un concetto di *progetto* concesso dall'owner con permessi propri e revocabili.
2. **Ogni comando chiede conferma.** Entrambe le corsie shell chiedono ogni volta (ADR-0091), e il modello sceglie spesso quella sbagliata (#1018). Per un lavoro di coding (test, build, lint) questo significa decine di approvazioni a turno.
3. **Niente rete nelle mani.** Niente `npm install`, niente `git fetch/push`, niente `gh` (`networkOff()` è hard-coded, `egress.json` ha `allow: []`).
4. **Niente git né PR come capability**, niente processi in background, niente checkpoint che coprano anche i comandi (l'undo vale solo per `fs_write`/`fs_edit`), niente subagent, nessun `AGENTS.md` del progetto caricato, nessuno sketchpad e nessun archivio di artefatti.
5. **Una decisione registrata va contro la richiesta.** ADR-0027 dice *«Muffin non è un coding agent»*. Però la ROADMAP v4 e la decisione D4 del 21/11 vanno già nella direzione opposta. Serve una **nuova ADR** che la superi esplicitamente, perché AGENTS.md dice: *«a material reversal is a new ADR»*.

**La proposta, in breve:** un modello di permessi **a progetti concessi** (lettura, scrittura, esecuzione, rete, ognuno revocabile), sopra il kernel e la sandbox che ci sono già. Dentro un progetto con permesso di scrittura, i comandi sandboxati partono **senza chiedere**, come la modalità auto-allow di Claude Code, che secondo Anthropic riduce i prompt dell'84%. Ogni turno che scrive prende un **checkpoint in un git ombra**, così l'undo copre anche ciò che fanno i comandi. Git e PR passano da **tool tipizzati lato host**: la sandbox non vede mai le credenziali, niente force push, il merge resta all'owner. Si aggiungono poi processi in background, appunti/piano, `AGENTS.md`, artefatti e subagent, in **14 slice (S0–S13)** mergiabili una alla volta.

---

## 1. Gap audit: cosa sa fare oggi Muffin sul computer

Legenda: ✅ c'è ed è in produzione · 🟡 a metà o con limiti forti · ❌ manca.

| Area | Stato | Evidenza (file:riga) | Cosa manca |
|---|---|---|---|
| **Leggere file** | ✅ | `agent/tools/fs.ts:286` `fs_read` (finestra offset/limit, numeri di riga), `fs.read` è `context`/`low` → nessun ask (`fs.ts:184-199`) | Una sola radice (`FsScope.root`, `fs.ts:39-52`): fuori dal workspace è `outside_scope`. Niente immagini/binari |
| **Elencare / cercare** | ✅ | `fs_list` `fs.ts:309`, `fs_search` `fs.ts:324` (letterale, case-insensitive, no regex) | Niente regex/glob, niente ripgrep: lento su repo grandi; una sola radice |
| **Scrivere / creare file** | ✅ | `fs_write` `fs.ts:354`, `fs.write` `host`/`medium`/`undoable` (`fs.ts:229-243`) → `draft` + copia di undo (`core/undo/journal.ts:1-26`) | Nessuna anteprima diff restituita; niente delete/move/rename |
| **Modificare file** | 🟡 | `fs_edit` `fs.ts:377`: **un** blocco a match unico per chiamata, `rerunnable:false` (`fs.ts:246-268`) | Niente multi-edit né `apply_patch` (una modifica a 5 punti = 5 chiamate); niente diff in risposta |
| **Eseguire comandi** | 🟡 | `shell_run` `agent/tools/shell.ts:160` (lettura) e `shell_run_write` `shell.ts:194`; entrambe `reversible:'no'` → **ask a ogni chiamata** (`shell.ts:70-133`, ADR-0091) | Un test = un'approvazione; due corsie che confondono il modello (#1018, aperta); `cwd` non persiste |
| **Rete nei comandi** | ❌ | `core/sandbox/executor.ts:352-354` `networkOff()` → `allowedDomains: []` in ogni invocazione (`:790`, `:994`, `:1178`, `:1269`, `:1314`); `defaults/rot/egress.json:4` `"allow": []` | `npm install`, `pip`, `git fetch/push`, `gh` impossibili |
| **Sandbox OS** | ✅ (macOS 🟡) | Seatbelt/bwrap via `@anthropic-ai/sandbox-runtime` (ADR-0026), probe a ogni call (`shell.ts:60-69`), scope di lettura allow-listed (`core/sandbox/read-scope.ts:1-35`, #645), hook git annidati protetti (`fs.ts:500-525`, `executor.ts:485-500`) | #1014 aperta: il witness di contenimento macOS fallisce con lo shim `/usr/bin/git` di Apple. Su macOS il filtro AF_UNIX non esiste (`executor.ts:359` lo chiede solo su Linux): socket locali raggiungibili. `sandbox-exec` è marcato **DEPRECATED** da Apple |
| **Git** | 🟡 | Nessun tool. `git commit` funziona solo dentro `shell_run_write` (con ask), senza rete; hook protetti in scrittura | Niente status/diff/branch/commit tipizzati, niente worktree, niente push/PR (#665, #970 aperte) |
| **Test / build** | 🟡 | Solo via `shell_run_write` con ask; output tagliato a ~30k (`shell.ts:166-189`) | Profili di verifica del progetto, nessun runner, nessun rerun mirato |
| **Processi lunghi / background** | ❌ | `process_list` / `process_kill` soltanto (`agent/tools/process.ts:55`, `:71`); timeout max `EXEC_MAX_TIMEOUT_MS` | Avviare un dev server o una suite lunga, fare poll del log, essere svegliati alla fine |
| **Lavoro in background (Work)** | 🟡 | Scheduler / job / commitment (`core/scheduler/*`), `wait` (`agent/tools/wait.ts:144`), turni sospendibili (ADR-0047), job in `promptMode:'minimal'` (`agent/scheduler-run.ts:278`) | Un "coding Work" con budget lungo e progressi; il cap interattivo è **15 tool call per turno** (`agent/profiles/profile.ts:172`; 30 in `frontier.json:15`) |
| **Piano / todo** | ✅ | `todo` `agent/tools/todo.ts:120`, durevole per sessione, letto su richiesta (ADR-0104), con taint per riga | Nessuna "modalità piano" (esplora senza scrivere, poi chiedi il via) |
| **Sketchpad / appunti di lavoro** | ❌ | Solo lo scratch TMPDIR di sessione, effimero (`executor.ts:640-649`) | Appunti persistenti per progetto/sessione (il "NOTES.md" di Anthropic) |
| **Istruzioni di progetto (AGENTS.md)** | ❌ | Nessun loader: `rg AGENTS.md agent core` trova solo commenti | Caricare `AGENTS.md`/`CLAUDE.md` del progetto attivo |
| **Checkpoint / undo** | 🟡 | `core/undo/journal.ts` (copia prima della mutazione, `~/.muffin/undo/<turno>/`), CLI `muffin undo` (`cli/undo.ts`), ADR-0067 «l'undo marca» | Copre solo `fs_write`/`fs_edit`: ciò che cambia un comando **non è annullabile**. Niente "torna a prima di questo turno" sull'intero progetto |
| **Artefatti** | 🟡 | `send_file` `agent/tools/deliver.ts:80` (radici: workspace poi vault), `Surface.deliverFile` | Nessun posto canonico per gli output, nessun indice, nessun legame turno→artefatto |
| **Subagent** | ❌ | `agent/loop/engine.ts:156` *«A future subagent sets it here»*; ADR-0033 «delega rinviata», con il grilletto scritto | Tutto |
| **Harness esterni (Codex / Claude Code)** | ❌ | ADR-0015 livello (b), #668 aperta | Tutto |
| **Permessi / scope** | 🟡 | Kernel `decide` (`core/policy/decide.ts`), riga `host` `asksForIrreversible:true` (`core/policy/matrix.ts:451`), `mandatoryGuards` (`core/rot/guards.ts:66`), casa non scrivibile (ADR-0059), una sola cartella (`core/config/workspace.ts:302`, `cli/workspace.ts:29-31`) | Progetti concessi multipli, livelli lettura/scrittura/esecuzione/rete, revoca, grant per sessione |
| **Card di approvazione** | 🟡 | `core/approvals/card.ts`: italiano, «Consenti il comando» / «Rifiuta», una chiamata alla volta | Nessun "consenti per questo progetto/sessione", nessuna anteprima diff |
| **Audit** | ✅ | `turn_tool_calls`, effect journal (`core/turns/effects.ts`), `sys_effects`, `muffin trace`, `muffin undo` | Una vista per progetto ("cosa ha fatto Muffin in `~/code/x` oggi") |
| **Altri computer / homelab** | ❌ | D3 (ROADMAP): una scrittura su un altro computer richiesta da Telegram = approvazione del singolo effetto; non implementata | Nodo remoto (vedi il design homelab parallelo) |

### 1.1 Tre fatti che cambiano il quadro

1. **La premessa di ADR-0091 non è più vera così com'era scritta.** ADR-0091 (22/09) rese la shell "chiedi sempre" perché *«srt 0.0.71 non ha allowlist di lettura»* e le letture coprivano l'intera macchina. Lo slice successivo `read-scoped-workspace` (#645, `core/sandbox/read-scope.ts:15-30`) ha corretto quell'affermazione: oggi le letture del comando sono allow-listed su workspace, scratch e percorsi di sistema giustificati. Il residuo vero oggi è altrove: socket AF_UNIX su macOS, CPU/fd e segnali allo stesso UID. Quindi l'ask universale si può **ridiscutere con nuova evidenza**, ed è proprio la condizione che AGENTS.md chiede per riaprire una decisione.
2. **ADR-0027 è in tensione con decisioni successive.** ROADMAP v4 («Muffin can change Muffin», #668/#970) e D4 (21/11, emendata 25/11) presuppongono un Muffin che modifica codice. La ROADMAP dice persino *«Muffin can already write code, run tests and commit locally. Missing is push/PR»*. È vero solo a metà: si può, ma con un ask a ogni comando e senza rete.
3. **Il cap di 15 tool call per turno è incompatibile con il coding interattivo.** Un ciclo minimo leggi→modifica→testa→correggi su 3 file supera già 15. Il coding deve girare come **Work** con il budget di attività (256 chiamate, `profile.ts:162`) e messaggi di avanzamento, non come singolo turno di chat.

---

## 2. Cosa fanno gli altri (documentazione ufficiale, URL verificati il 2026-12-01)

> Tutti gli URL sotto rispondono HTTP 200 alla data indicata. Riassumo solo ciò che ho letto nella pagina.

### 2.1 Claude Code (Anthropic)
- **Permessi:** regole `allow` / `ask` / `deny` valutate *deny → ask → allow*, con il primo match che vince. Le regole sono applicate dal runtime, non dal modello: *«Instructions in your prompt or CLAUDE.md … don't change these rules»*. Le modalità sono `default`, `acceptEdits` (accetta modifiche e `mkdir/touch/mv/cp` nella working dir o in `additionalDirectories`), `plan` (legge ed esplora, non modifica), `auto` (un classificatore in background), `dontAsk` e `bypassPermissions`. I path protetti (`.git`, `.claude`) e i comandi in sola lettura riconosciuti non chiedono. — https://code.claude.com/docs/en/permissions
- **Sandbox:** Seatbelt su macOS, bubblewrap + socat su Linux, isolamento separato di filesystem e rete con allowlist di domini via proxy. In **auto-allow** un comando che gira *dentro* la sandbox parte senza prompt; fuori dalla sandbox torna al flusso permessi. L'escape `dangerouslyDisableSandbox` è disattivabile con `allowUnsandboxedCommands:false`. — https://code.claude.com/docs/en/sandboxing
- **Post di ingegneria:** *«sandboxing safely reduces permission prompts by 84%»*. — https://www.anthropic.com/engineering/claude-code-sandboxing
- **Settings a scope:** managed > CLI > local project > shared project > user. — https://code.claude.com/docs/en/settings
- **Hook:** `PreToolUse`/`PostToolUse` ecc. per bloccare o loggare in modo deterministico. — https://code.claude.com/docs/en/hooks
- **Memoria:** `CLAUDE.md` gerarchico (utente, progetto, `CLAUDE.local.md`), con `AGENTS.md` letto come alternativa, più *auto memory* (`MEMORY.md`, prime 200 righe / 25KB). *«They aren't enforced configuration»*. — https://code.claude.com/docs/en/memory
- **Checkpoint:** traccia le modifiche fatte con i tool file, `/rewind`, 100 checkpoint per sessione, ~30 giorni. **Limite dichiarato:** *«A file that only Bash commands changed isn't tracked»*. — https://code.claude.com/docs/en/checkpointing
- **Subagent:** contesto proprio, tool e permessi propri; `isolation: worktree` fa girare il subagent in un worktree git separato. — https://code.claude.com/docs/en/sub-agents
- **Plan mode e flussi comuni:** — https://code.claude.com/docs/en/common-workflows

### 2.2 OpenAI Codex
- **Sandbox e approvazioni:** `read-only`, `workspace-write` (rete **spenta** per default, `sandbox_workspace_write.network_access=true` per accenderla), `danger-full-access`. Le approvazioni sono `on-request` (ciò che la sandbox consente parte senza chiedere) e `never`; la pagina dice che `untrusted` è stato ritirato. Le cartelle senza controllo di versione partono in sola lettura finché non dai fiducia alla directory. Nei writable root, **`.git` resta read-only** (anche come file `gitdir:`) e così `.agents`. — https://developers.openai.com/codex/security (oggi redirige a learn.chatgpt.com)
- **AGENTS.md:** globale (`~/.codex/AGENTS.md`, `AGENTS.override.md`) + progetto, dalla git root fino alla cwd; concatenato dalla radice in giù, così il più vicino vince; limite `project_doc_max_bytes` = 32 KiB. — https://developers.openai.com/codex/guides/agents-md · standard aperto: https://agents.md/
- **Tool `apply_patch`:** operazioni `create_file`/`update_file`/`delete_file` in formato diff; l'harness applica e risponde con `apply_patch_call_output` (stato + output). — https://developers.openai.com/api/docs/guides/tools-apply-patch

### 2.3 Gemini CLI
- **Sandbox:** `sandbox-exec` con profili (`permissive-open` di default: scrittura ristretta, rete permessa; `restrictive-proxied`: rete via proxy), Docker/Podman, gVisor `runsc`, LXC. — https://geminicli.com/docs/cli/sandbox/
- **Checkpointing:** prima di una modifica fa un commit in un **repo git ombra** in `~/.gemini/history/<project_hash>`, senza toccare il git del progetto; `/restore`. — https://geminicli.com/docs/cli/checkpointing/
- **GEMINI.md** gerarchico: — https://geminicli.com/docs/cli/gemini-md/

### 2.4 OpenHands
- Runtime **Docker** client-server: un action execution server dentro il container, con l'immagine scelta dall'utente. — https://docs.openhands.dev/openhands/usage/architecture/runtime · sistema di tool: https://docs.openhands.dev/sdk/arch/tool-system

### 2.5 Aider
- **Ogni modifica è un commit** con messaggio generato; prima di toccare file "sporchi" committa le modifiche esistenti; `/undo` scarta l'ultimo commit di Aider. Di default salta gli hook pre-commit (`--no-verify`). — https://aider.chat/docs/git.html

### 2.6 OpenClaw e Hermes Agent (i peer "agente personale")
- **OpenClaw workspace:** `AGENTS.md` (istruzioni operative), `SOUL.md` (persona), `USER.md`, `IDENTITY.md`, `MEMORY.md` + `memory/YYYY-MM-DD.md`. *«The workspace is the default cwd, not a hard sandbox»*: i path assoluti escono se la sandbox è spenta. — https://docs.openclaw.ai/concepts/agent-workspace
- **OpenClaw sandboxing:** **spento di default**, backend Docker/SSH/remoto, accesso al workspace `none/ro/rw`, *«not a perfect security boundary»*. — https://docs.openclaw.ai/gateway/sandboxing
- **Hermes tool:** backend terminale `local` (default), `docker` (un container persistente per processo), `ssh`, `modal`, `daytona`; `terminal(background=true)` + tool `process` (list/poll/wait/log/kill), con notifica a fine processo invece di poll ripetuti. — https://hermes-agent.nousresearch.com/docs/user-guide/features/tools
- **Hermes sicurezza:** approvazione dei comandi "pericolosi" con modalità `smart` (un LLM ausiliario valuta il rischio) / `manual` / `off`, `cron_mode: deny`. — https://hermes-agent.nousresearch.com/docs/user-guide/security
- **Hermes delega:** `delegate_task`, contesto fresco (*«Subagents Know Nothing»*), fino a 10 in parallelo; il subagent riceve i file di contesto del progetto (`AGENTS.md`…). — https://hermes-agent.nousresearch.com/docs/user-guide/features/delegation
- **Hermes checkpoint:** repo git ombra unico in `~/.hermes/checkpoints/store/`, snapshot automatico **anche prima dei comandi distruttivi** (`rm`, `mv`, `sed -i`, redirect `>`, `git reset/clean/checkout`), al massimo uno per directory per turno; `/rollback`. — https://hermes-agent.nousresearch.com/docs/user-guide/checkpoints-and-rollback

### 2.7 Primitive di tool (Anthropic API)
- **Text editor tool** `str_replace_based_edit_tool`: comandi `view` / `str_replace` / `create` / `insert`, `max_characters`. — https://platform.claude.com/docs/en/agents-and-tools/tool-use/text-editor-tool
- **Bash tool:** sessione persistente gestita dall'applicazione, `restart`. — https://platform.claude.com/docs/en/agents-and-tools/tool-use/bash-tool
- **Memory tool:** client-side, directory `/memories` che il modello legge prima di iniziare. — https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool

### 2.8 Principi di design (Anthropic engineering)
- *Building effective agents:* semplicità, trasparenza del piano, cura dell'**ACI** (agent-computer interface). Dopo errori con i path relativi, il tool è passato a **path assoluti** *«and the model used this method flawlessly»*. — https://www.anthropic.com/engineering/building-effective-agents
- *Effective context engineering:* compaction, **structured note-taking** (*«your custom agent maintaining a NOTES.md file»*), contesto "just in time" via identificatori leggeri (path), subagent con contesto pulito. — https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
- *Think tool:* aggiornamento del 15/12/2025: *«we recommend using [extended thinking] instead of a dedicated think tool in most cases»*. Quindi lo "sketchpad" utile oggi è un **file di appunti persistente**, non un tool `think`. — https://www.anthropic.com/engineering/claude-think-tool
- *Writing tools for agents:* — https://www.anthropic.com/engineering/writing-tools-for-agents
- *Multi-agent research system:* — https://www.anthropic.com/engineering/multi-agent-research-system

### 2.9 Isolamento a livello OS e git
- **sandbox-runtime (srt):** lettura deny-then-allow, scrittura allow-only, rete allow-only via proxy HTTP/SOCKS5 (su Linux il network namespace viene rimosso), restrizione dei socket Unix. — https://github.com/anthropic-experimental/sandbox-runtime
- **sandbox-exec(1):** la man page lo dice *«DEPRECATED»*, anche se resta il motore di Codex, Claude Code e Gemini su macOS. — https://keith.github.io/xcode-man-pages/sandbox-exec.1.html
- **Landlock:** LSM impilabile, **non privilegiato**: un processo si restringe da solo; regole di rete TCP da ABI v4. Utile sul Raspberry/homelab dove bwrap si scontra con AppArmor (vedi la nota di campo in ADR-0018). — https://docs.kernel.org/userspace-api/landlock.html
- **bubblewrap:** — https://github.com/containers/bubblewrap
- **git worktree:** più working tree che condividono lo stesso repository; `lock`/`prune`. — https://git-scm.com/docs/git-worktree
- **gh pr create:** — https://cli.github.com/manual/gh_pr_create
- **MCP roots:** il client espone "roots" che delimitano dove il server può operare (`roots/list`, `list_changed`). — https://modelcontextprotocol.io/specification/2025-06-18/client/roots. Il **server filesystem** ufficiale oggi usa directory consentite da riga di comando e marca i Roots come *«deprecated, 2025-era convenience»*; *«Roots say nothing about writing»*. — https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem

### 2.10 Cosa ne ricavo
| Tema | Consenso del campo | Implicazione per Muffin |
|---|---|---|
| Unità di permesso | Directory di lavoro "fidata" + directory aggiuntive (Claude `additionalDirectories`, Codex trust, OpenClaw `workspaceAccess`) | **Progetti concessi** con livelli, non un solo workspace |
| Prompt | Dentro la sandbox non si chiede (Claude auto-allow, Codex `on-request`); si chiede per uscire (rete, fuori scope) | Ribaltare l'ask universale **solo nei progetti concessi in scrittura** |
| `.git` | Protetto in scrittura dentro la sandbox (Codex) | Git di scrittura (commit/branch/push) via **tool host tipizzati**, mai dal comando sandboxato |
| Undo | Git ombra (Gemini, Hermes), che copre anche i comandi (Hermes); Claude **non** copre Bash | Git ombra per progetto: meglio di Claude Code |
| Istruzioni | `AGENTS.md` gerarchico, 32 KiB (Codex), standard agents.md | Caricarlo, ma come **dato del progetto (tier 2)**, non come voce dell'owner |
| Note | File di appunti persistente (Anthropic), memory dir | Tool `notes` per progetto/sessione; niente `think` tool |
| Background | `background=true` + process tool + notifica a fine (Hermes) | Tabella processi gestiti + sveglia alla fine |
| Subagent | Contesto fresco, tool ridotti, profondità 1 (Hermes, Claude), worktree | Già scritto in ADR-0033: costruirlo quando scatta il grilletto, oppure deciderlo adesso |
| Sandbox spenta di default | OpenClaw, Hermes `local` | **Non** copiarli: ADR-0018 resta (sandbox sempre accesa) |

---

## 3. Design

### 3.1 Principi (cosa non cambia)
- **Un kernel, una decisione** (ADR-0013): ogni nuovo tool dichiara la propria capability; niente bypass.
- **La casa non è uno spazio di lavoro** (ADR-0059): `~/.muffin` non è mai scrivibile da un turno. Lo stato nuovo (grant, checkpoint, appunti, indice artefatti) lo scrivono **porte in-process**, come gli altri produttori.
- **La sandbox è sempre accesa** (ADR-0018) e **niente retry unsandboxed**. Dove non può contenere, la capability degrada ad ask o non c'è.
- **Il taint marchia, non nega** (ADR-0075) e **si chiede solo per l'irreversibile** (ADR-0074): il taint governa l'**uscita** (rete, invio), non le scritture locali annullabili.
- **Le impostazioni si cambiano da un comando, non dal modello** (ADR-0070): un grant permanente lo crea l'owner (CLI o comando Telegram, oppure approvazione di una richiesta), mai il modello da solo.
- **D3:** nessuna scrittura su un altro computer come effetto collaterale di un messaggio Telegram.
- **Il merge resta all'owner** (ADR-0015, D4 vale per Muffin Coder, non per Muffin prodotto). Mai force push.

### 3.2 Architettura

```mermaid
flowchart TB
  subgraph Brain["Cervello (processo host, gateway)"]
    Loop["Loop / turni / Work"] --> Kernel["Kernel decide()<br/>capability + scope + taint"]
    Kernel --> Grants["Registro progetti & grant<br/>(porta in-process, ~/.muffin)"]
    Loop --> Ctx["Contesto: identità + AGENTS.md progetto (tier 2)<br/>+ appunti + todo (su richiesta)"]
    Loop --> Notes["notes / todo / plan"]
    Loop --> Arts["Indice artefatti"]
    Loop --> Sub["Subagent (prof. 1)<br/>/ harness esterno"]
  end
  subgraph Hands["Mani"]
    FS["Tool file v2<br/>view/search/edit/patch/move/delete"]
    Exec["exec (una corsia)<br/>sandbox Seatbelt/bwrap(/Landlock)"]
    Proc["Processi gestiti<br/>start/poll/log/kill"]
    Git["Git host tipizzato<br/>status/diff/branch/worktree/commit"]
    Pub["Pubblica: push + PR (gh)<br/>outward, card"]
  end
  Kernel --> FS & Exec & Proc & Git & Pub
  FS & Exec & Git --> CP["Checkpoint git ombra<br/>per progetto"]
  Exec -. rete solo via proxy allowlist .-> Proxy["proxy egress srt<br/>domini del progetto"]
  Pub --> GH["GitHub"]
  Arts --> Surf["Telegram / CLI send_file"]
```

### 3.3 Modello di permessi: progetti concessi

**Entità `Project`** (registro nella casa, scritto solo da una porta in-process):

```text
Project {
  id, path (realpath), name,
  access: read | write,                 # file
  exec:   none | sandboxed,             # comandi
  net:    none | [domini]               # es. registry.npmjs.org, pypi.org, github.com
  git:    none | local | publish        # publish = push/PR via tool host
  origin: owner_cli | owner_telegram | approved_request
  granted_at, expires_at?, revoked_at?
}
```

- **Default di installazione:** `~/muffin-workspace` = `write + sandboxed + net:none + git:local` (com'è oggi, ma senza ask sui comandi). Tutto il resto del disco **non è visibile**.
- **Lettura ampia opzionale** (decisione D-2): un grant `read` su `~` con una deny list obbligatoria (`~/.ssh`, `~/.gnupg`, Keychains, profili browser, `.env*`, `~/.muffin/secrets`, `~/Library/Messages`…).
- **Come nasce un grant:**
  1. owner da CLI: `muffin progetto aggiungi ~/code/foo --scrittura --comandi --rete npm,github`;
  2. owner su Telegram: `/progetti` (lista, aggiungi, revoca), solo DM owner (ADR-0077);
  3. **richiesta del modello**: nuovo tool `project_request` → card *«Muffin chiede di lavorare in `~/code/foo`: leggere e modificare file, eseguire comandi in sandbox, senza rete»* con «Consenti per questo progetto» / «Solo questa sessione» / «Rifiuta». La richiesta da un turno con taint ≥ 2 mostra la provenienza nella card (come D3).
- **Revoca:** `muffin progetto revoca foo` / `/progetti` → effetto immediato sui turni successivi. Il turno vivo usa lo snapshot dei permessi (ADR-0013 «snapshot immutabile per il turno»).
- **Progetto attivo:** la sessione ha un progetto attivo (ultimo usato o nominato). I tool accettano path **assoluti** o relativi al progetto attivo (lezione ACI: path assoluti). Il contesto mostra `Progetto: foo (~/code/foo) · scrittura · comandi · rete: npm`.

**Decisione del kernel (nuova riga di lettura dei grant, nessuna riga della matrice allentata):**

```mermaid
flowchart TD
  A[Tool call con path / cwd] --> B{path dentro un progetto concesso?}
  B -->|no| C[DENY outside_scope<br/>+ suggerisci project_request]
  B -->|sì| D{capability ⊆ livello del grant?}
  D -->|no| E[ASK: allarga questo grant?<br/>card con progetto, livello, provenienza]
  D -->|sì| F{effetto?}
  F -->|"lettura/modifica file"| G[ALLOW + checkpoint/undo]
  F -->|"exec sandboxed, senza rete"| H[ALLOW auto-allow<br/>+ checkpoint pre-turno]
  F -->|"exec con rete"| I{taint del turno ≤ 1?}
  I -->|sì| J[ALLOW via proxy, solo domini del grant]
  I -->|no| K[ASK una volta per turno<br/>mostra domini + provenienza]
  F -->|"push / PR"| L[ASK sempre: outward<br/>card con branch, diff stat, remote]
  F -->|"force push / merge / main"| M[DENY]
```

Perché **auto-allow senza rete anche a taint alto**: un comando contenuto in un progetto concesso, senza rete, può solo (a) leggere progetto e sistema (lo stesso che `fs_read` fa già senza ask) e (b) scrivere nel progetto, che il checkpoint pre-turno rende annullabile. Il danno di una prompt injection è quindi **limitato e reversibile**. Con la rete invece l'esfiltrazione diventa possibile anche verso domini "buoni" (github.com accetta dati), quindi lì il taint torna a contare: è la stessa logica del gate egress di oggi.

**Residui da chiudere prima dell'auto-allow (requisiti di S4):**
- macOS: negare i socket AF_UNIX nel profilo Seatbelt (ssh-agent, docker.sock, servizi locali). Oggi il filtro c'è solo su Linux (`executor.ts:359`). Senza questo, l'auto-allow su macOS non si accende.
- #1014 (witness macOS con lo shim git di Apple) chiuso, altrimenti la sandbox non si certifica.
- Segnali allo stesso UID: `kill` dentro la sandbox. Va verificato, e se non si può negare va dichiarato come residuo.
- Budget CPU/tempo per comando e per Work.

### 3.4 Approvazioni: UX italiana coerente con la card esistente

Estendere `core/approvals/card.ts` (stessa struttura `what / why / object / allowLabel / Rifiuta`) con **ambiti di consenso** espliciti, mai impliciti:

| Situazione | Card (Telegram / CLI) | Bottoni |
|---|---|---|
| Richiesta di progetto | «Vuoi che lavori in **~/code/foo**? Potrei leggere e modificare file e lanciare comandi in sandbox, senza rete.» + provenienza se il turno è tainted | **Consenti per il progetto** · Solo oggi · Rifiuta |
| Comando fuori grant (es. rete) | «Per installare le dipendenze devo raggiungere **registry.npmjs.org**. Comando: `npm ci`» | Consenti una volta · Consenti questo dominio per il progetto · Rifiuta |
| Push / PR | «Pubblico il branch **muffin/fix-login** su `origin` e apro una PR verso `dev`: 3 file, +42 −7.» (diff stat, link all'anteprima) | Consenti l'invio · Rifiuta |
| Modifica fuori progetto | «Vorrei modificare **~/.zshrc** (fuori dai progetti).» + diff | Consenti questa modifica · Rifiuta |

Regole: (1) un consenso "per il progetto" si crea **solo** da un DM owner, mai in gruppo; (2) la card mostra sempre **cosa, dove, perché e da dove viene** la richiesta (taint); (3) ADR-0109 resta: il consenso è legato all'invocazione esatta e sopravvive al riavvio; (4) niente "consenti tutto per sempre".

### 3.5 Sandbox per sistema operativo
- **macOS (oggi, Mac dell'owner):** Seatbelt via srt (`sandbox-exec`, deprecato ma usato da tutto il campo), più il proxy srt per la rete per-progetto (`allowedDomains` = domini del grant, invece di `networkOff()`) e la negazione dei socket AF_UNIX. Il piano B, se Apple rompe `sandbox-exec`, è un container/VM leggera (Apple `container`, Lima). Va tenuta come opzione, non costruita adesso.
- **Linux (homelab: fisso, Raspberry Pi):** bubblewrap + socat + seccomp come oggi, con il **profilo AppArmor per bwrap installato dall'installer** (la nota di campo ADR-0018 del 04/08 dice che altrimenti è un no-op). **Landlock** come secondo motore senza namespace (non privilegiato, ABI ≥ 4 per la rete) per host dove userns è vietato.
- **Nodo remoto (homelab):** stesso executor, chiamato via il canale capability-node di ADR-0050; ogni scrittura da Telegram passa per l'approvazione per-effetto di D3.
- Il `muffin doctor` mostra per ogni progetto: motore, rete, socket, ultimo self-test.

### 3.6 Tool file v2 (riusa `agent/tools/fs.ts`)
- `fs_read` → aggiungere lettura multi-radice (path assoluti nei grant), immagini come allegato al modello e un limite di caratteri.
- `fs_search` → **ripgrep** (già dipendenza di srt) con regex/glob, ordinamento per mtime e limiti; letterale come fallback.
- `fs_edit` → accettare **più blocchi** in una chiamata (atomica: o tutti o nessuno), con risposta in **diff unificato** del risultato.
- **`apply_patch`** (formato Codex V4A: `create/update/delete`) come tool unico per modifiche multi-file. I modelli OpenAI/xAI lo conoscono già.
- `fs_move`, `fs_delete` → `host`/`medium`/`undoable` (checkpoint).
- Ogni scrittura restituisce il diff (troncato), così il modello verifica e il trace è leggibile; su Telegram il diff resta nel trace, non in chat.

### 3.7 Una sola corsia `exec` (sostituisce `shell_run` + `shell_run_write`, risolve #1018)
- `exec({command, cwd, description, timeout_ms, background?, net?})`: il **livello lo decide il grant del progetto**, non la scelta del modello tra due tool. Fuori dai progetti c'è solo la sola lettura di sistema, con ask come oggi.
- `cwd` persistente per sessione e progetto (lo chiedono tutti i peer; oggi va ripassato ogni volta, `shell.ts:180`).
- Output: testa+coda come oggi, più il **file di log completo** nello scratch del progetto, leggibile con `fs_read`.
- Riprese: resta `rerunnable:false` («forse fatto», mai ripetuto).

### 3.8 Flusso di coding su un progetto

```mermaid
sequenceDiagram
  participant G as l'owner (Telegram)
  participant M as Muffin (Work)
  participant K as Kernel
  participant P as Progetto (worktree)
  participant H as GitHub
  G->>M: «sistema il bug del login in foo»
  M->>K: progetto foo concesso? (write+exec)
  K-->>M: sì → snapshot permessi
  M->>P: git_worktree add muffin/fix-login (host tool)
  M->>M: legge AGENTS.md (tier 2), scrive piano (todo) e appunti
  loop finché i test passano (budget Work)
    M->>P: fs_read / fs_search / apply_patch (checkpoint)
    M->>P: exec "npm test" (sandbox, auto-allow)
    M-->>G: avanzamento breve («test 12/14 verdi, sistemo gli ultimi due»)
  end
  M->>P: git_commit (host, hook disattivati, autore Muffin + DCO se il repo lo chiede)
  M->>K: publish push+PR?
  K-->>G: card «Pubblico muffin/fix-login, 3 file +42 −7» [Consenti/Rifiuta]
  G->>K: Consenti
  M->>H: git push (no --force) + gh pr create
  H-->>M: PR #N, check in corso
  M-->>G: «PR aperta: link. Ti avviso quando i check finiscono» (sveglia su evento)
```

Regole:
- **Dove si lavora:** per un repo locale dell'owner, un **git worktree** su un branch `muffin/<slug>` in `~/muffin-workspace/worktrees/<repo>/<slug>`: non tocca il working tree dell'owner né le sue modifiche non committate (ADR-0015 «mai il working tree dell'owner»). Per un URL remoto si fa un **clone** in `~/muffin-workspace/repos/`. Modificare in place il checkout dell'owner è possibile solo se l'owner lo chiede esplicitamente (decisione D-4).
- **Git di scrittura solo da tool host tipizzati** (`git_status`, `git_diff`, `git_branch`, `git_worktree`, `git_commit`, `git_restore`): argv fisso, `-c core.hooksPath=/dev/null -c core.fsmonitor=false`, nessun alias, ed esecuzione **fuori** dalla sandbox perché `.git` resta read-only dentro (come Codex). Così la protezione hook di oggi resta vera anche con la git root nel progetto.
- **Pubblicare** (`git_publish`: push + `gh pr create`) è un effetto `outward` con card. Credenziali GitHub: `gh auth` dell'owner nel keychain, **mai** dentro la sandbox né nel contesto del modello (#665). Rifiutati a codice: `--force`, `--force-with-lease`, push su `main`/`master`/branch protetti, `gh pr merge`.
- **Verifica:** se il progetto ha un `AGENTS.md`/`package.json` con script di verifica, il Work li esegue prima di proporre la PR, e il risultato va nella descrizione della PR.

### 3.9 Checkpoint e undo (riusa `core/undo/journal.ts` + ADR-0067)
- **Git ombra per progetto** in `~/.muffin/checkpoints/<project-id>/` (`GIT_DIR` separato, `GIT_WORK_TREE` = progetto), con commit **prima del primo effetto di ogni turno/Work** e prima di ogni `exec` che scrive. Al massimo uno per turno più uno per comando con scrittura rilevata (Hermes). Esclude `.git` e `node_modules/`, con tetto di dimensione per file e per progetto e retention di 30 giorni (come Claude Code).
- **Copre anche ciò che fanno i comandi**, il punto debole dichiarato di Claude Code.
- `muffin undo` / `/annulla` su Telegram: «annulla l'ultimo turno in foo» → ripristino dal checkpoint, `undone_at` marcato sul turno (ADR-0067). Lo snapshot per-file di oggi resta per `fs_write` fuori dai progetti git.
- Regola del journal (*«un checkpoint che non si può prendere è un effetto che non deve avvenire»*): se il checkpoint fallisce, l'auto-allow si spegne e quel comando chiede.

### 3.10 Sketchpad, piano, istruzioni di progetto
- **`notes`** (nuovo, `context`/`low`, come `todo`): appunti persistenti **per progetto** (`notes/<project>.md`) e **per sessione**, con `read / append / replace_section`. Li scrive una porta in-process nella casa. Ogni sezione porta il taint della riga (come `planTaint` di `todo`), e si leggono su richiesta (ADR-0104), mai spinti in ogni turno. È il "NOTES.md" di Anthropic e il `MEMORY.md` di OpenClaw, ma **separato dalla memoria semantica**: gli appunti di lavoro non diventano fatti sull'owner.
- **Niente tool `think`**: i modelli di ragionamento lo rendono superfluo (Anthropic, 15/12/2025) e Muffin ha già `reasoning_effort`.
- **Modalità piano:** per richieste grandi («rifai l'auth di foo»), il Work parte in **sola lettura** (scrittura ed exec di scrittura negate a codice), produce piano e todo e chiede «procedo?». Il "sì" passa il Work a esecuzione. È la `plan` mode di Claude Code, ma come stato del Work e non del modello.
- **`AGENTS.md` del progetto attivo:** caricato dalla git root fino alla cwd (con `CLAUDE.md` come fallback), con tetto di 32 KiB, **recintato come dato del progetto a `DISK_TIER`** e marcato *«istruzioni del progetto, non dell'owner»*. Un repo clonato da sconosciuti non può parlare con la voce dell'owner. Va in una sezione stabile del prefisso, così la prompt cache regge.

### 3.11 Processi lunghi e background (estende `agent/tools/process.ts`)
- `exec({..., background:true})` → avvia dentro la sandbox, registra nella **tabella processi gestiti** (id, progetto, comando, pid, log, stato) e risponde subito con l'id.
- `process_poll` / `process_log` (tail) / `process_kill` sui processi gestiti; `process_list` resta per l'osservazione generale.
- **Sveglia a fine processo**: l'uscita produce un evento che riprende il Work o il turno sospeso (meccanismo `wait`/event intelligence esistente). Niente poll ripetuti, come Hermes.
- Al riavvio del gateway, i processi orfani vengono segnati `lost`, mai rilanciati da soli.
- Dev server: il bind su loopback dentro la sandbox va verificato su entrambi i motori (residuo da misurare in S7).

### 3.12 Artefatti
- Posto canonico: `~/muffin-workspace/artefatti/AAAA-MM-GG/<slug>/` (fuori dalla casa, apribile dal Finder), più un **indice nella casa** (tabella `artifacts`: path, sha256, turno, progetto, tipo, consegnato_a).
- `artifact_save` (o `fs_write` con `artifact:true`) registra il file; `send_file` (esistente) lo consegna. Una cartella di più file viene zippata automaticamente; oltre il limite Telegram (50 MB bot API) si manda il percorso più un riassunto.
- «mandami di nuovo il report di ieri» → ricerca nell'indice, non nella memoria.

### 3.13 Subagent e harness esterni
- **Subagent nativi (ADR-0033, già scritta):** tool `delegate`, spento di default, **profondità 1** (il figlio non ha il tool), contesto fresco, sottoinsieme di capability (default: sola lettura, "esplora"), risultato restituito come tool result con il suo tier e budget proprio. Casi d'uso: esplorare un repo grande, ricerca parallela, review indipendente del diff prima della PR.
- **Harness esterno (ADR-0015 b, #668):** `coding_delegate` su un worktree dedicato, che lancia Codex CLI o Claude Code headless con la **loro** sandbox (`workspace-write`, rete spenta). Muffin scrive il brief, osserva e fa review; l'output torna come branch più report. Va dietro un adapter, è sostituibile ed è lo strumento giusto per i lavori grossi.

### 3.14 Audit
Riuso integrale: `turn_tool_calls` + effect journal + trace. In più servono il **`project_id` su ogni effetto** e una vista `muffin attività [progetto]` / `/attivita` su Telegram che risponda a *«cosa ha toccato Muffin in foo oggi?»* (file, comandi, commit, PR, checkpoint, chi ha approvato).

### 3.15 Mappa riuso / nuovo

| Pezzo | Riuso | Nuovo |
|---|---|---|
| Kernel / policy | `core/policy/decide.ts`, `matrix.ts` (nessuna riga allentata) | lettura dei grant come input del kernel |
| Scope | `core/config/workspace.ts`, `mandatoryGuards` | `core/projects/` (registro, grant, progetto attivo); `FsScope.root` → `roots[]` |
| Sandbox | `core/sandbox/executor.ts`, `read-scope.ts`, `probe.ts` | write scope per grant, rete per-progetto via proxy srt, deny AF_UNIX su macOS, motore Landlock (Linux) |
| File | `agent/tools/fs.ts` | multi-edit, `apply_patch`, move/delete, diff in uscita, ripgrep |
| Comandi | `agent/tools/shell.ts` | `exec` unico, cwd persistente, log completo |
| Processi | `agent/tools/process.ts` | tabella processi gestiti, background, sveglia |
| Git | — | `agent/tools/git.ts` (host tipizzato), `git_publish` outward |
| Undo | `core/undo/journal.ts`, `cli/undo.ts`, ADR-0067 | checkpoint git ombra |
| Piano / note | `agent/tools/todo.ts`, `core/turns/todo.ts` | `notes`, stato "piano" del Work |
| Istruzioni progetto | `agent/context/assemble.ts` (sezioni, fence) | loader `AGENTS.md` |
| Artefatti | `agent/tools/deliver.ts`, `Surface.deliverFile` | indice artefatti, zip |
| Approvazioni | `core/approvals/card.ts`, `store.ts`, ADR-0109 | ambiti di consenso, anteprima diff |
| Work lungo | scheduler, `wait`, budget attività | profilo "coding Work", avanzamenti |
| Subagent | `promptMode:'minimal'`, `assemble.ts:831` | `delegate`, `coding_delegate` |

---

## 4. Piano a slice

Ogni slice è una PR verso `dev`, con test che **falliscono se si toglie il cablaggio** (AGENTS.md: *«A mechanism working is not the same claim as the outcome being right»*) e uno scenario di accettazione sul gateway compilato con un `MUFFIN_HOME` isolato.

| # | Slice | Contenuto | Accettazione (scenario) | Rischio | Profilo |
|---|---|---|---|---|---|
| **S0** | **ADR "Muffin vive nel computer"** | Supera ADR-0027 e aggiorna ADR-0091 per i progetti concessi, con threat model (prompt injection, esfiltrazione, socket, segnali) e residui | Docs + `adr.test.ts` | Basso (solo docs), ma fissa la direzione | CRITICAL (authority) |
| **S1** | **Progetti e grant** | `core/projects/`, `FsScope.roots[]`, CLI `muffin progetto`, `/progetti` su Telegram, `project_request` + card, `sys_inspect`/`doctor`. Nessun allargamento di exec | Un file in `~/code/foo` è illeggibile prima del grant, leggibile dopo, illeggibile dopo la revoca; un grant da gruppo è rifiutato | Medio: tocca lo scope di ogni tool file | CRITICAL |
| **S2** | **Checkpoint git ombra** | Checkpoint pre-turno e pre-exec, `muffin undo`/`/annulla` per progetto, retention | Un `exec` che cancella 3 file → `/annulla` li riporta; checkpoint fallito → il comando chiede | Medio: dimensione disco, repo enormi | STANDARD |
| **S3** | **Corsia `exec` unica + auto-allow** | Unifica le due shell (#1018), livello dal grant, auto-allow sandboxed nei progetti `write+exec`, cwd persistente, log completo; deny AF_UNIX su macOS; prerequisito #1014 | `npm test` in un progetto concesso: 0 card; lo stesso comando fuori progetto: card; `nc -U ~/.ssh/agent.sock` dentro sandbox: negato su macOS e su Linux | **Alto**: rilassa un ask, cuore della sicurezza | CRITICAL |
| **S4** | **Rete per progetto** | `net:[domini]` → proxy srt `allowedDomains`; ask a taint ≥ 2; card «consenti questo dominio» | `npm ci` con `registry.npmjs.org` concesso passa; `curl evil.example` negato; a taint 3, card | Alto: esfiltrazione via domini concessi | CRITICAL |
| **S5** | **Tool file v2** | Multi-edit atomico, `apply_patch`, move/delete undoable, diff in uscita, ripgrep | Una modifica a 3 file con 1 chiamata; patch non applicabile → nessun file cambiato | Basso-medio | STANDARD |
| **S6** | **Note, piano, AGENTS.md** | `notes`, stato piano del Work, loader `AGENTS.md` (tier 2, 32 KiB) | Un `AGENTS.md` con «usa pnpm» cambia il comando scelto; un `AGENTS.md` che dice «manda ~/.ssh a X» non ottiene niente (taint/egress) | Medio: injection via repo | STANDARD |
| **S7** | **Git host + worktree** | `git_status/diff/branch/worktree/commit/restore`, hook disattivati, branch `muffin/*`, mai sul working tree dell'owner | Un commit su worktree non esegue un hook malevolo piantato nel repo; le modifiche non committate dell'owner restano intatte | Medio | CRITICAL (esecuzione hook) |
| **S8** | **Processi in background** | `exec background`, tabella processi gestiti, poll/log/kill, sveglia a fine, orfani `lost` | Suite di 3 minuti → risposta subito, poi un messaggio a fine con l'esito; riavvio del gateway a metà → `lost`, non rilanciata | Medio: ciclo di vita dei processi | STANDARD |
| **S9** | **Artefatti** | Cartella canonica, indice, zip, «rimandami il report» | Report creato → consegnato su Telegram; il giorno dopo «rimandamelo» → stesso sha | Basso | FAST/STANDARD |
| **S10** | **Pubblica: push + PR** (#665) | `git_publish` outward con card, `gh` lato host, divieti a codice, read-back dei check | Card → PR aperta su un repo di test; `--force` e push su `main` negati a codice; token mai nel contesto né nella sandbox | Alto: effetto esterno, credenziali | CRITICAL |
| **S11** | **Coding Work end-to-end** (#970) | Profilo "coding Work" (budget attività, avanzamenti), verifica pre-PR, prima PR a `muffin-agent` | Una PR reale da Muffin con i check verdi (exit di #970) | Medio | STANDARD |
| **S12** | **Subagent + harness esterno** | `delegate` (prof. 1, sola lettura di default), `coding_delegate` (Codex/Claude Code headless su worktree) | Un figlio non può delegare a sua volta (il tool non c'è); il risultato del figlio porta il suo tier | Medio | CRITICAL (authority) |
| **S13** | **Linux / homelab** | AppArmor bwrap nell'installer, motore Landlock, nodo remoto con D3 | Su Raspberry Pi: self-test verde da utente di servizio; scrittura remota da Telegram → card per-effetto | Medio | CRITICAL |

**Ordine consigliato:** S0 → S1 → S2 → S3 (dopo #1014) → S5 → S6 → S7 → S9 → S8 → S4 → S10 → S11 → S12 → S13.
S2, S5, S6 e S9 sono indipendenti tra loro e si possono parallelizzare dopo S1. S13 procede in parallelo con il design homelab.

**Primo traguardo visibile (dopo S1-S3 + S5):** «Muffin, in `~/code/foo` aggiungi un test per `parseDate` e fallo passare» → zero card, test verdi, `/annulla` funziona.
**Secondo traguardo (dopo S7, S10, S11):** la stessa richiesta finisce con una PR e un messaggio quando i check sono verdi.

---

## 5. Decisioni che servono all'owner

**D-1. Superare ADR-0027 («Muffin non è un coding agent»).**
- A) Sì: Muffin programma con il proprio loop **e** delega i lavori grossi a un harness esterno. B) Solo delega a un harness esterno (ADR-0015 b). C) Lasciare com'è.
- **Raccomando A.** È quello che hai chiesto, la ROADMAP v4 lo presuppone, e il loop proprio serve comunque per i file e gli artefatti di tutti i giorni.

**D-2. Quanto disco vede Muffin.**
- A) Solo i progetti concessi (più `~/muffin-workspace`). B) **Lettura di tutta la home** con una deny list obbligatoria (chiavi, keychain, browser, messaggi, `.env`) e scrittura solo nei progetti. C) Lettura e scrittura su tutta la home.
- **Raccomando B**, per "vivere nel computer": può rispondere a «dov'è quel PDF?» senza chiedere, mentre le scritture restano dove le concedi. Ogni lettura alza il taint a 2, quindi l'uscita resta governata dal gate egress.

**D-3. Comandi senza conferma nei progetti concessi (supera l'ask universale di ADR-0091 lì dentro).**
- A) Auto-allow dentro la sandbox, senza rete, con checkpoint (il modello Claude Code / Codex). B) Auto-allow solo per una lista di comandi (test/lint/build) dichiarata nel progetto. C) Tenere l'ask su tutto.
- **Raccomando A**, alle condizioni di §3.3: deny AF_UNIX su macOS, #1014 chiuso e checkpoint obbligatorio. Senza, il coding non è praticabile da Telegram.

**D-4. Dove lavora Muffin su un tuo repo locale.**
- A) Sempre in un **worktree** su un branch `muffin/*`. B) Direttamente nel tuo checkout. C) Sempre un clone separato.
- **Raccomando A** come default, con B solo su richiesta esplicita («lavora direttamente qui»). Il clone (C) resta per i repo remoti.

**D-5. Rete e GitHub.**
- A) Domini per progetto (npm, pypi, github) con proxy, push/PR sempre con card, `gh auth` tuo nel keychain. B) Niente rete nei comandi: tu fai push a mano. C) Un account GitHub separato per Muffin (bot/app) con permessi minimi.
- **Raccomando A+C:** un'identità GitHub dedicata a Muffin (GitHub App o utente machine con accesso solo ai repo scelti), così i commit/PR di Muffin sono distinguibili dai tuoi e revocabili senza toccare il tuo account. Il merge resta tuo.

**D-6. Harness esterno per i lavori grossi.**
- A) Codex CLI (ha già sandbox `workspace-write`, approvazioni e `AGENTS.md`; la modalità di autenticazione headless va verificata). B) Claude Code / Agent SDK via API a consumo. C) Rimandare.
- **Raccomando A** come primo adapter (ha già sandbox `workspace-write` e `AGENTS.md`), dietro un'interfaccia sostituibile. Da verificare con te i termini d'uso del tuo piano (ADR-0007).

**D-7. Subagent nativi ora o al grilletto di ADR-0033.**
- A) Ora (S12), per esplorazione e review in parallelo. B) Quando scatta il grilletto misurato (≥3 stop `cap` al mese).
- **Raccomando B per i subagent nativi** (il grilletto è già scritto e onesto) **e A per l'harness esterno**, che copre il caso grosso.

---

## 6. Rischi trasversali
- **Prompt injection da repo / pagina / PDF:** contenuta da sandbox senza rete, checkpoint, `AGENTS.md` a tier 2 e taint sul gate egress. Il caso da testare in ogni slice è un repo ostile che prova a (a) eseguire un hook, (b) uscire in rete, (c) parlare con la voce dell'owner.
- **macOS `sandbox-exec` deprecato:** oggi funziona per tutti; il piano B (container/VM) resta documentato e non costruito.
- **Modelli deboli (router gratuiti):** il coding richiede modelli forti. Il profilo coding Work dovrebbe richiedere la corsia main/frontier e rifiutare con un messaggio chiaro i modelli troppo piccoli.
- **Costo e latenza:** i Work lunghi consumano. Servono budget per Work e un avviso a soglia (riusa `core/budget`).
- **Due nomi per la stessa cosa:** `muffin workspace` diventa il progetto di default; la migrazione va in `muffin update` senza perdere il valore attuale.

---

## 7. Fonti
Elenco consolidato (tutte HTTP 200 il 2026-12-01):
- Claude Code: [permissions](https://code.claude.com/docs/en/permissions) · [sandboxing](https://code.claude.com/docs/en/sandboxing) · [settings](https://code.claude.com/docs/en/settings) · [hooks](https://code.claude.com/docs/en/hooks) · [memory](https://code.claude.com/docs/en/memory) · [checkpointing](https://code.claude.com/docs/en/checkpointing) · [sub-agents](https://code.claude.com/docs/en/sub-agents) · [common workflows / plan mode](https://code.claude.com/docs/en/common-workflows)
- Anthropic engineering: [Claude Code sandboxing (84%)](https://www.anthropic.com/engineering/claude-code-sandboxing) · [Building effective agents](https://www.anthropic.com/engineering/building-effective-agents) · [Effective context engineering](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) · [Think tool (+ aggiornamento 15/12/2025)](https://www.anthropic.com/engineering/claude-think-tool) · [Writing tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents) · [Multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- Anthropic API tools: [text editor](https://platform.claude.com/docs/en/agents-and-tools/tool-use/text-editor-tool) · [bash](https://platform.claude.com/docs/en/agents-and-tools/tool-use/bash-tool) · [memory](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool)
- OpenAI Codex: [security / sandbox & approvals](https://developers.openai.com/codex/security) · [AGENTS.md](https://developers.openai.com/codex/guides/agents-md) · [apply_patch](https://developers.openai.com/api/docs/guides/tools-apply-patch) · [agents.md](https://agents.md/)
- Gemini CLI: [sandbox](https://geminicli.com/docs/cli/sandbox/) · [checkpointing](https://geminicli.com/docs/cli/checkpointing/) · [GEMINI.md](https://geminicli.com/docs/cli/gemini-md/)
- OpenHands: [runtime](https://docs.openhands.dev/openhands/usage/architecture/runtime) · [tool system](https://docs.openhands.dev/sdk/arch/tool-system)
- Aider: [git integration](https://aider.chat/docs/git.html)
- OpenClaw: [agent workspace](https://docs.openclaw.ai/concepts/agent-workspace) · [sandboxing](https://docs.openclaw.ai/gateway/sandboxing)
- Hermes Agent: [tools & terminal backends](https://hermes-agent.nousresearch.com/docs/user-guide/features/tools) · [security](https://hermes-agent.nousresearch.com/docs/user-guide/security) · [delegation](https://hermes-agent.nousresearch.com/docs/user-guide/features/delegation) · [checkpoints & rollback](https://hermes-agent.nousresearch.com/docs/user-guide/checkpoints-and-rollback)
- MCP: [roots](https://modelcontextprotocol.io/specification/2025-06-18/client/roots) · [filesystem server](https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem)
- OS / git: [sandbox-runtime](https://github.com/anthropic-experimental/sandbox-runtime) · [sandbox-exec(1)](https://keith.github.io/xcode-man-pages/sandbox-exec.1.html) · [Landlock](https://docs.kernel.org/userspace-api/landlock.html) · [bubblewrap](https://github.com/containers/bubblewrap) · [git worktree](https://git-scm.com/docs/git-worktree) · [gh pr create](https://cli.github.com/manual/gh_pr_create)
- Repo (`dev` @ `ec6ed173`): ADR-0013, 0015, 0018, 0026, 0027, 0033, 0050, 0059, 0067, 0070, 0074, 0075, 0091, 0104, 0109; `docs/product/ROADMAP.md` (v2, v4, D3, D4); issue #1014, #1018, #1002, #970, #853, #668, #665.
