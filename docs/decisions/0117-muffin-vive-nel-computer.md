# ADR-0117 — Muffin vive nel computer: progetti concessi, comandi in sandbox senza ask, harness esterni

**Stato:** accettato · 2026-12-01 (Europe/Rome) · decisioni D-1…D-7 dell'owner
(card «Decisioni sulle fondamenta agentiche»). **Supera [ADR-0027](0027-muffin-non-e-coding-agent.md)**
e **emenda [ADR-0091](0091-la-lettura-intera-host-e-una-disclosure-irreversibile.md)**
per i progetti concessi. Profilo **CRITICAL** (autorità, sandbox, credenziali).
Design completo e audit del codice: slice F0–F13 del
piano condiviso (`docs/development/PLAN.md`, in ADR-0116), workstream D.

## Contesto

L'owner ha chiesto che Muffin possa «vivere nel computer»: se gli chiede di
programmare su un progetto, deve poterlo fare, creare artefatti, modificare file.
Oggi non può: c'è **un solo** workspace, ogni comando shell chiede conferma
(ADR-0091; il modello sceglie spesso la corsia sbagliata, #1018), la rete è
spenta (`networkOff()`), non c'è git né PR come capability, e l'undo copre solo
`fs_write`/`fs_edit` (ADR-0067). ADR-0027 (2026-08-09) aveva tagliato il livello
«coding col proprio loop» perché *«Muffin non è un coding agent»*; la direttiva di
oggi è opposta, quindi per `AGENTS.md` («un'inversione materiale è un nuovo ADR»)
serve questo ADR e non una riscrittura del vecchio.

Evidenza che il campo ha già risolto la forma del problema (tutti gli URL letti il
2026-12-01): Claude Code (`allow/ask/deny` applicati dal runtime, sandbox
auto-allow, «-84% di prompt») · Codex (`workspace-write`, rete spenta, `.git`
read-only) · Hermes (git ombra che copre anche i comandi, `delegate_task`, skill
`codex`/`claude-code`) · OpenClaw (workspace non è un confine; ACP per harness
esterni). Fonti in fondo.

## Decisioni dell'owner (D-1…D-7)

| # | Decisione | Conseguenza di progetto |
|---|---|---|
| **D-1** | **Si supera ADR-0027.** Muffin ha un **loop di coding proprio** e **delega i lavori grossi** a harness esterni. | Questo ADR; il livello (a) di ADR-0015 torna, ma costruito sulle fondamenta sotto, non come `dev_run` separato. |
| **D-2** | **Legge la home** esclusi segreti e dati sensibili; **scrive solo nei progetti concessi**. | Grant `read` sulla home con una **deny list obbligatoria** (sotto) + grant `write` per progetto. Tutto il resto resta non scrivibile. |
| **D-3** | **Comandi senza conferma** nei progetti concessi, **dentro la sandbox, con checkpoint**. | Capability nuova `sys.project.exec` (`reversible: 'undoable'`): il kernel risponde `draft` + checkpoint invece di `ask`. Fuori progetto resta ADR-0091. |
| **D-4** | **Worktree di default**; il checkout dell'owner solo se richiesto. | Il lavoro di scrittura su un repo parte in un worktree `muffin/<slug>` (slice F7); le modifiche non committate dell'owner non si toccano. |
| **D-5** | **Rete per dominio, per progetto**; **card per push e PR**; **account GitHub dell'owner**, non uno dedicato. | `net: [domini]` nel grant, proxy srt con allowlist (F4); `git_publish` outward con card (F10); credenziali `gh` dell'owner **mai** nella sandbox né nel contesto (#665). |
| **D-6** | **Prima più CLI esterne** (Codex, Claude Code, altre), ciascuna dietro un **adapter sostituibile**. | §Harness esterni: interfaccia, flag per CLI, limiti. |
| **D-7** | **Subagent nativi più avanti.** | Nessuna slice ora; il grilletto di ADR-0033 resta scritto. |

## Modello (riassunto normativo)

**Progetto concesso** = `{id, path (realpath), access: read|write, exec: none|sandboxed,
net: none|[domini], git: none|local|publish, origin, granted_at, revoked_at?}`.
Lo scrive **solo una porta in-process** (CLI `muffin progetto`, DM owner su Telegram,
o approvazione di una richiesta); il modello non cambia mai i propri permessi
(ADR-0070). La casa (`~/.muffin`) non è mai scrivibile da un turno (ADR-0059).

**Lettura della home (D-2).** Un grant `read` sulla home non è «tutto»: la deny list
è **obbligatoria e non rimovibile da un grant**: `~/.ssh`, `~/.gnupg`, `~/.aws`,
`~/.config/gh`, `~/.netrc`, `~/.npmrc`, `~/.docker`, Keychains, profili dei browser,
`~/Library/Messages`/`Mail`/`Cookies`, `~/.muffin`, e per nome ovunque: `.env`,
`.env.*`, `id_rsa*`, `*.pem`, `*.p12`, `*.key`. Resta valido ADR-0044: ciò che si
legge dal disco entra a `DISK_TIER` (2) e il taint governa l'**uscita**, non la lettura.

**Esecuzione (D-3).** Un comando dentro un progetto con `exec: sandboxed` parte
**senza card** perché (a) gira nella sandbox sempre accesa di ADR-0018, (b) non ha
rete (o solo i domini del grant, D-5), (c) scrive solo nel progetto, e (d) un
**checkpoint prima del comando** lo rende annullabile (`/annulla`). Regola del journal:
*se il checkpoint non si può prendere, il comando non parte in auto-allow: chiede.*
**Chiede davvero (revisione dell'owner, 01/12/2026):** il verdetto scala a `ask` con una
card che dice perché la foto manca (la foto si tenta comunque **prima** di chiedere, così un comando approvato resta annullabile quando possibile); se non c'è un canale interattivo la domanda non ha a
chi arrivare e il comando non parte (`ApprovalRequired`). Il «rifiuto» secco della prima
bozza (F3) è tolto.
**Rete per progetto (D-5, F4).** `net: [domini]` nel grant apre la rete **solo** per le
`project_run` che la chiedono con `network: true`, e solo verso quei nomi: srt registra
una lista **per comando** (`registerCommandNetworkLists`, id casuale a 128 bit, tolta a
fine comando) e il proxy nega tutto il resto. Per farlo il lucchetto globale
`deniedDomains: ['*']` è stato tolto da `networkOff()` — srt controlla i `deniedDomains`
prima di ogni lista, quindi con `*` nessun varco per-comando sarebbe mai esistito. Al suo
posto reggono: `allowedDomains: []` (rete del kernel spenta, ogni host non nominato
negato), l'assenza di un ask callback (test statico `executor-rete.test.ts`), una lista di
host sempre negati (metadati cloud, loopback) e il fatto che solo la corsia in scrittura
ha il campo `allowedDomains` (la sola lettura no, per tipo). Un grant accetta solo **nomi
pubblici** (`core/projects/domains.ts`: niente IP, `localhost`, suffissi interni, porte,
jolly nudo; il jolly `*.dominio` concede anche i sottodomini che altri registrano e la CLI
lo segnala). **Taint:** una `project_run` con `network: true` dopo che il turno ha letto
contenuto non fidato (tier ≥ 2, la soglia di `paramsMaxTaint`) **chiede**, mostrando i
domini; in un turno pulito parte da sola; senza `network` non cambia niente rispetto a F3.
Principal `system`/`agent` (routine, job) restano `ask` in coda (ADR-0074). Fuori da
un progetto, in un progetto `read`, o con `exec: none`: invariato.

**Pubblicare (D-5).** `git_publish` (push + `gh pr create`) è un effetto `outward`:
**card sempre** con branch, diff stat e remote; **rifiutati a codice** `--force`,
`--force-with-lease`, push su `main`/`master`/branch protetti, `gh pr merge`. Il merge
resta all'owner (ADR-0015).

*Com'è fatto (F10).* Capability `outward.publish` (riga `outward`: `ask` all'owner, mai a
un principal `system`: `forbiddenForSystem` la copre con `outward.*`). La card mostra
`resource` = l'oggetto esatto che il tool prepara insieme allo scope — repo, branch,
HEAD, commit base, conteggio dei commit, diffstat, titolo e testo della PR. Il sì è
legato allo stesso snapshot anche con risposta immediata o delega attiva. Prima del
push il tool verifica su GitHub il commit base, il branch predefinito e le regole
attive del destinatario. Spinge lo SHA approvato. Gira
sull'host con le credenziali che l'owner ha già (`git` + credential helper, `gh auth`),
mai nella sandbox e mai nel contesto; se `gh` non è collegato dice di fare `gh auth
login`. Rifiutato a codice: nessun `--force`/`+refspec`/cancellazione/tag/`--mirror`;
branch protetti (`main`, `master`, `dev`, `develop`, `release/*`, `hotfix/*`…) e il base
della PR; un remote che non sia l'unico `origin` su github.com; **la config locale del
repo con qualunque chiave fuori da un elenco chiuso** (`core.hooksPath`,
`credential.helper`, `url.*.insteadOf`, `core.sshCommand`, `http.*`…: un comando in
sandbox ha scritto nel progetto, e quelle chiavi sarebbero codice o rete sull'host con le
credenziali); Git LFS rilevato negli attributi alla radice o in `info/attributes`;
file dal nome di segreto in qualsiasi commit uscente (`.env`, chiavi, certificati:
lo stesso elenco di D-2). Gli attributi si leggono con un limite e solo da file
regolari. Hook disattivati e `--no-verify`. Se il branch ha già una PR aperta,
il tool verifica prima del push che il repository di origine e i metadati
corrispondano alla card. Dopo il push, `gh pr view` ricontrolla identità della PR,
metadati e SHA di testa prima di confermare l'esito. Il grant è `muffin progetto aggiungi <dir> --scrittura
--git publish`. Residuo: i commit del branch sono visibili a chi ha accesso al repo — la
card mostra il diffstat, non ogni riga; il controllo sui nomi dei segreti non vede un
segreto dentro un file con un nome innocuo.

## Harness esterni (D-6/D-7): ricerca e interfaccia

**Come lo fanno i peer.** *Hermes* non ha un protocollo: due **skill** ufficiali
(`codex`, `claude-code`) che istruiscono il modello a lanciare la CLI dal proprio
terminale (`claude -p …`, `codex exec …`, `workdir`, `background=true` + `process poll/log/kill`).
*OpenClaw* ha due strade: **ACP** (Agent Client Protocol, JSON-RPC su stdio) tramite il
plugin `acpx`, che avvolge `claude`, `codex`, `gemini`, `opencode`, `pi`, `cursor`… con un
alias per harness; e **CLI backends** (la CLI come runtime del modello). In ACP *«the
harness owns its provider login, model catalog, filesystem behavior, and native tools»*
e OpenClaw possiede routing, stato dei task, consegna e policy; i suoi tool non sono
esposti all'harness salvo un ponte MCP esplicito; i turni non interattivi **non possono
cliccare i prompt di permesso**, quindi serve un profilo di permessi che proceda da solo.
*ACP* è lo standard editor↔agente (come LSP) e ha adapter per più CLI.

**Conclusione per Muffin:** partire con **un adapter per CLI, in modalità
non interattiva con output strutturato** (semplice, ispezionabile, nessuna
dipendenza), e tenere **ACP come secondo tipo di adapter** (`kind: 'acp'`) quando
servono sessioni lunghe, steering o più harness con un solo codice. L'interfaccia sotto
non cambia fra i due.

```ts
interface CodingHarness {
  readonly id: 'codex' | 'claude' | 'gemini' | string;
  /** Installato, versione, autenticato? Mai un'azione: solo lettura. */
  probe(): Promise<{ installed: boolean; version?: string; auth: 'ok' | 'missing' | 'unknown' }>;
  /** Un lavoro: brief + progetto/worktree + limiti. Ritorna uno stream di eventi tipizzati. */
  run(job: HarnessJob, signal: AbortSignal): AsyncIterable<HarnessEvent>;
}
type HarnessJob = {
  brief: string;                 // scritto da Muffin, dato per l'harness
  cwd: string;                   // SEMPRE un worktree di un progetto concesso (D-4)
  mode: 'read-only' | 'edit';    // 'edit' solo con grant write+exec
  budget: { maxTurns: number; timeoutMs: number; maxOutputBytes: number };
  resume?: string;               // id di sessione dell'harness
};
type HarnessEvent =
  | { t: 'progress'; text: string }
  | { t: 'tool'; name: string; summary: string }
  | { t: 'result'; ok: boolean; summary: string; sessionId?: string; changed: string[] }
  | { t: 'error'; kind: 'auth' | 'rate_limit' | 'timeout' | 'crash' | 'policy'; detail: string };
```

**Come gira ciascuna CLI** (flag letti nella documentazione ufficiale il 2026-12-01):

| | Codex CLI | Claude Code | Gemini CLI |
|---|---|---|---|
| Non interattivo | `codex exec "<brief>"` (o `-` per il brief da stdin) | `claude -p "<brief>"` | `gemini -p "<brief>"` (o non-TTY) |
| Output strutturato | `--json` → JSONL (`thread.started`, `turn.*`, `item.*`, `error`); `-o file` per il messaggio finale; `--output-schema` | `--output-format json` (campo `result`, `session_id`) o `stream-json` (`--verbose`); `--json-schema` | `--output-format json` (`response`, `stats`) o `stream-json` (`init/message/tool_use/tool_result/result`) |
| Sandbox / permessi | `--sandbox read-only` (default) \| `workspace-write` \| `danger-full-access`; `--full-auto` **ritirato** | `--permission-mode` (`default`, `acceptEdits`, `plan`, `auto`, `dontAsk`), `--allowedTools`, `--max-turns` | `--approval-mode default\|auto_edit\|plan\|yolo`, `-s` sandbox |
| Directory | `-C <dir>`; **richiede un repo git** (`--skip-git-repo-check`) | cwd, `--add-dir` | cwd |
| Riprendere | `codex exec resume <id>\|--last` | `--resume <session_id>` / `--continue` | — |
| Exit | 0/≠0, eventi `error` | 0 / ≠0 (SIGTERM = 143); errori tipizzati nel result (`authentication_failed`, `rate_limit`, …) | 0, 1, **42** input, **53** turni esauriti |
| Auth riusata | `codex login` (ChatGPT) → `~/.codex/auth.json`; oppure `CODEX_API_KEY` solo per l'invocazione | login OAuth già fatto dall'owner, oppure `ANTHROPIC_API_KEY`; `--bare` **non** legge OAuth/keychain | login Google o `GEMINI_API_KEY` |

**Limiti di sicurezza (non negoziabili, validi per ogni adapter):**
1. **cwd = worktree di un progetto concesso** (D-4); mai la home, mai il checkout dell'owner senza richiesta esplicita.
2. **Sandbox nostra sopra la loro.** La CLI parte **dentro** la sandbox di Muffin (ADR-0018), con `writeScope = [worktree]` e rete = domini del grant più quelli del provider della CLI. Poiché una sandbox non si annida (Seatbelt non applica due profili; bwrap in un servizio può fallire, e Hermes documenta proprio questo per Codex), la CLI gira con la **propria sandbox spenta o permissiva** (`--sandbox danger-full-access`, `--permission-mode dontAsk` con `--allowedTools` stretti, `--approval-mode auto_edit`): **il confine è il nostro**, non il loro. Mai `--dangerously-bypass-…`/`--yolo` fuori dalla nostra sandbox.
3. **Credenziali:** l'harness usa l'auth che l'owner ha già sulla macchina; Muffin **non legge né copia** token (`~/.codex/auth.json`, keychain), li rende visibili alla CLI solo come file della sua home dentro la sandbox in sola lettura, e non li mette mai nell'output né nel contesto. Il token GitHub non entra mai (push/PR restano `git_publish` lato host).
4. **Termini d'uso Anthropic (Claude Code):** autenticare con l'OAuth dell'abbonamento è ammesso **solo per il binario Claude Code non modificato lanciato dall'utente**; un prodotto terzo non può offrire il login Claude.ai né instradare le credenziali dell'abbonamento (*code.claude.com/docs/en/legal-and-compliance*). L'adapter Claude quindi **lancia la CLI ufficiale com'è**, non tocca i token e, se il login manca, **dice all'owner di fare `claude` login** (oppure usa una sua `ANTHROPIC_API_KEY`). Mai l'Agent SDK con credenziali d'abbonamento. Codex: l'auth ChatGPT in `codex exec` è prevista solo per runner fidati e non per repo pubblici, la chiave API solo per quell'invocazione.
5. **Output = dato non fidato** (tier 3 come un MCP esterno): il risultato dell'harness entra nel contesto recintato e con taint; un harness che «dice» di aver fatto una PR non è una PR (si rilegge dal repo/GitHub).
6. **Budget e profondità:** tetto di turni, di secondi e di byte; **nessuna ricorsione** (la CLI non riceve il tool di delega); un solo harness per worktree alla volta; kill dell'albero di processi a timeout (SIGINT prima, poi SIGTERM).
7. **`AGENTS.md`/config del repo sono input ostile:** `claude -p` senza `--bare` esegue hook e MCP del progetto; `codex exec` carica config e MCP di progetto solo se il progetto è «trusted». Gli adapter passano `--bare`/`--ignore-user-config`/`--ignore-rules` dove esistono e **non** danno mai fiducia a un progetto per conto dell'owner.

## Minaccia (residui da non dimenticare)

- **Prompt injection da repo/pagina/PDF:** contenuta da sandbox, checkpoint e taint sul gate egress; test di accettazione per slice con un repo ostile (hook, rete, voce dell'owner).
- **Esfiltrazione verso domini concessi** (github.com accetta dati): per questo l'auto-allow **con rete** è vincolato al taint del turno (F4, imposto: `network: true` dopo contenuto non fidato chiede), mentre senza rete è sempre ammesso. Residuo: un nome concesso che punta a un indirizzo interno (rebinding) è risolto dal proxy di srt, non da noi.
- **Socket AF_UNIX su macOS** (ssh-agent, docker.sock): da negare nel profilo Seatbelt prima che l'auto-allow si accenda su macOS; oggi il filtro verificato c'è solo su Linux. Finché non c'è, **su macOS `sys.project.exec` degrada ad `ask`** — imposto nel codice (`afUnixBlockMissing` in `agent/tools/project-exec.ts` → `autoAllowBlocker` → il loop scala a `ask` mostrando la ragione); quando Seatbelt avrà il blocco, è quella l'unica riga da cambiare.
- **`sandbox-exec` è deprecato** (man page) ma usato da tutto il campo; il piano B (container/VM) resta documentato.
- **Modelli deboli:** il coding richiede la corsia `main`; un modello troppo piccolo viene rifiutato con un messaggio chiaro.

## Alternative scartate

*Mantenere ADR-0027* (contro la direttiva). *Un tool `dev_run` accanto alla shell* (due tool con `command`, il sedimento che il rebuild combatte): si usa **una** capability di esecuzione in progetto. *Auto-allow ovunque / sandbox spenta* come OpenClaw e Hermes `local`: scartato, ADR-0018 resta. *Un account GitHub dedicato*: l'owner ha scelto il proprio; la mitigazione è che il token non entra mai nella sandbox e ogni push/PR è una card.

## Slice

F0 questo ADR · **F1** progetti e grant (+ lettura della home D-2) · F2 git ombra (#1056) · **F3** `sys.project.exec` + checkpoint (D-3) · F4 rete per dominio (D-5) · F5 file v2 (#1055) · F6 note/`AGENTS.md` · F7 git host + worktree (D-4) · F8 background · F9 artefatti · F10 push/PR con card (D-5) · F11 coding end-to-end · **F12** harness esterni (D-6) · F13 Linux/homelab. Ordine e dipendenze: `docs/development/PLAN.md`. Ogni slice è una PR con un test che **fallisce se si toglie il cablaggio**.

## Reversibilità

Alta per F1–F3 (un grant si revoca, un checkpoint si ripristina, la capability si toglie dal registro). Il segnale che questa direzione va rivista: card di approvazione «consenti fuori progetto» frequenti (la deny list è sbagliata), o un `/annulla` che non ripristina (il checkpoint non copre abbastanza).

## Fonti (lette il 2026-12-01)

Claude Code: [permessi](https://code.claude.com/docs/en/permissions) · [sandbox](https://code.claude.com/docs/en/sandboxing) · [headless `-p`](https://code.claude.com/docs/en/headless) · [checkpoint](https://code.claude.com/docs/en/checkpointing) · [legale e autenticazione](https://code.claude.com/docs/en/legal-and-compliance) · [post -84%](https://www.anthropic.com/engineering/claude-code-sandboxing).
Codex: [exec non interattivo](https://developers.openai.com/codex/noninteractive) · [sicurezza](https://developers.openai.com/codex/security).
Gemini CLI: [headless](https://geminicli.com/docs/cli/headless/) · [configurazione](https://geminicli.com/docs/reference/configuration/) · [sandbox](https://geminicli.com/docs/cli/sandbox/).
ACP: [introduzione](https://agentclientprotocol.com/overview/introduction).
OpenClaw: [agenti ACP](https://docs.openclaw.ai/tools/acp-agents/) · [setup acpx](https://docs.openclaw.ai/tools/acp-agents-setup) · [quickstart](https://docs.openclaw.ai/tools/acp-agents/quickstart) · [sandbox](https://docs.openclaw.ai/gateway/sandboxing) · [workspace](https://docs.openclaw.ai/concepts/agent-workspace).
Hermes: [skill Codex](https://hermes-agent.nousresearch.com/docs/user-guide/skills/bundled/autonomous-ai-agents/autonomous-ai-agents-codex) · [skill Claude Code](https://hermes-agent.nousresearch.com/docs/user-guide/skills/bundled/autonomous-ai-agents/autonomous-ai-agents-claude-code) · [delega](https://hermes-agent.nousresearch.com/docs/user-guide/features/delegation) · [checkpoint](https://hermes-agent.nousresearch.com/docs/user-guide/checkpoints-and-rollback).
Repo: ADR-0013, 0015, 0018, 0026, 0027, 0033, 0044, 0059, 0067, 0070, 0074, 0091, 0109, 0116; issue #1014, #1018, #665, #970.
