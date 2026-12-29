import {
  actionFor,
  type CapabilityAction,
  installBlock,
  type Manifest,
  proposalFor,
} from './manifest.js';
import type { CapabilityState } from './store.js';

/**
 * Doctor, rethought as a conversation instead of a task list.
 *
 * Every finding answers three questions in plain words: how are things,
 * can Muffin fix it alone (with one explicit yes), or does it need the
 * owner. The technical detail still exists — it rides along as `technical`
 * for logs and `--json` — but it is never the headline and never a remedy
 * the owner is expected to execute by hand.
 *
 * The action is the tappable contract: a chat surface renders `label` as a
 * button and sends back `id`; the installer re-derives the proposal and
 * checks the consent hash, so a stale button cannot approve a changed
 * download. Slice 1 wires this into `muffin doctor` and
 * `muffin capability`; the Telegram button surface is the next slice.
 */

export type FindingState = 'ready' | 'can-fix' | 'needs-owner';

export type DoctorFinding = {
  id: string;
  title: string;
  state: FindingState;
  /** One plain sentence for the owner. */
  plain: string;
  action?: CapabilityAction;
  /** For logs/`--json` only. Never rendered in the plain summary. */
  technical?: string;
};

export const FINDING_HEADINGS: Record<FindingState, string> = {
  ready: 'Pronto',
  'can-fix': 'Posso sistemarlo io',
  'needs-owner': 'Serve te',
};

export function assessCapabilities(input: {
  catalog: readonly Manifest[];
  state: CapabilityState;
  /** Capabilities the owner actually wants (e.g. voice out declared in config). Others stay silent unless installed. */
  wantedIds: readonly string[];
  /** Plugin ids whose installed files failed integrity verification. */
  brokenIds?: readonly string[];
  platform?: { os: string; arch: string };
}): DoctorFinding[] {
  const findings: DoctorFinding[] = [];
  const wanted = new Set(input.wantedIds);
  const broken = new Set(input.brokenIds ?? []);
  const ids = new Set([...wanted, ...Object.keys(input.state.plugins)]);

  for (const id of ids) {
    const manifest = input.catalog.find((m) => m.id === id);
    const installed = input.state.plugins[id];
    if (manifest === undefined) {
      findings.push({
        id: `capability:${id}`,
        title: id,
        state: 'needs-owner',
        plain:
          'È installata una capacità che non conosco più: non la accendo, ma posso spegnerla o rimuoverla se vuoi.',
        technical: `installed plugin ${id} is not in the catalog`,
      });
      continue;
    }
    const base = { id: `capability:${id}`, title: manifest.title };
    // One predicate with the installer: a manifest the installer would
    // refuse — blocked, wrong platform, under-declared exec authority —
    // is never ready, never can-fix, and never proposed for enabling,
    // whatever the installed state says. It needs the owner (a decision,
    // a different machine, a fixed declaration), full stop.
    const block = installBlock(manifest, input.platform);
    if (block !== null) {
      if (installed === undefined && !wanted.has(id)) continue;
      const brokenNote =
        installed !== undefined && broken.has(id)
          ? `${manifest.title} è installata ma un file non torna, e non posso reinstallarla da solo. `
          : installed !== undefined
            ? `${manifest.title} è installata${installed.enabled ? ' e accesa' : ' ma spenta'}, ma non posso ${installed.enabled ? 'tenerla come pronta' : 'accenderla'}: `
            : '';
      findings.push({
        ...base,
        state: 'needs-owner',
        plain: `${brokenNote}${block.plain}`,
        ...(block.code === 'blocked' ? { action: actionFor('owner-decision', manifest) } : {}),
        technical: `installer would refuse ${id}: ${block.code}${block.technical === undefined ? '' : ` (${block.technical})`}`,
      });
      continue;
    }
    if (installed !== undefined && broken.has(id)) {
      const proposal = proposalFor(manifest, {
        consentedAuthority: installed.consentedAuthority,
        updating: true,
      });
      findings.push({
        ...base,
        state: 'can-fix',
        plain: `${manifest.title} è installata ma un file non torna: posso riscaricarla e rimetterla a posto, con il tuo sì.`,
        action: proposal.action,
        technical: `integrity check failed for ${id}@${installed.version}`,
      });
      continue;
    }
    if (installed === undefined) {
      if (!wanted.has(id)) continue;
      const proposal = proposalFor(manifest);
      findings.push({
        ...base,
        state: 'can-fix',
        plain: `Posso installare ${manifest.title.toLowerCase()} io: ${manifest.summary} Ti chiedo solo un sì prima di scaricare.`,
        action: proposal.action,
      });
      continue;
    }
    const proposal = proposalFor(manifest, {
      consentedAuthority: installed.consentedAuthority,
      updating: true,
    });
    if (installed.proposalHash !== proposal.proposalHash || proposal.expandedAuthority.length > 0) {
      findings.push({
        ...base,
        state: 'can-fix',
        plain:
          installed.proposalHash === proposal.proposalHash
            ? `Per ${manifest.title.toLowerCase()} mi manca il tuo sì ai suoi permessi: te li mostro e decidi tu, prima di accenderla.`
            : proposal.expandedAuthority.length > 0
              ? `C’è una versione nuova di ${manifest.title.toLowerCase()}, ma chiede un permesso in più: te lo mostro e decidi tu.`
              : `C’è una versione nuova di ${manifest.title.toLowerCase()}: posso aggiornarla io, con il tuo sì.`,
        action: proposal.action,
        technical: `installed ${installed.version} (${installed.proposalHash.slice(0, 8)}), catalog ${manifest.version} (${proposal.proposalHash.slice(0, 8)})`,
      });
      continue;
    }
    if (!installed.enabled) {
      findings.push({
        ...base,
        state: 'can-fix',
        plain: `${manifest.title} è installata ma spenta. Posso accenderla io.`,
        action: actionFor('enable', manifest),
      });
      continue;
    }
    findings.push({
      ...base,
      state: 'ready',
      plain: `${manifest.title} è pronta e accesa.`,
    });
  }
  return findings;
}

/**
 * The plain summary: grouped, one line per finding, action label last.
 * No hashes, no paths, no commands to copy — if the owner has to type
 * something technical, this rendering has failed at its job.
 */
export function renderFindingsPlain(findings: readonly DoctorFinding[]): string {
  if (findings.length === 0) return 'È tutto a posto: nessuna capacità da sistemare.';
  const lines: string[] = [];
  for (const state of ['needs-owner', 'can-fix', 'ready'] as const) {
    const group = findings.filter((f) => f.state === state);
    if (group.length === 0) continue;
    lines.push(`${FINDING_HEADINGS[state]}:`);
    for (const finding of group) {
      lines.push(`  ${finding.plain}`);
      if (finding.action !== undefined && state !== 'ready')
        lines.push(`  → ${finding.action.label}`);
    }
  }
  return lines.join('\n');
}
