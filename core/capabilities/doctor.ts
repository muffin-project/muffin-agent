import {
  actionFor,
  type CapabilityAction,
  type Manifest,
  platformSupported,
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
        plain: 'È installata una capacità che non conosco più: non la tocco, decidiamo insieme.',
        technical: `installed plugin ${id} is not in the catalog`,
      });
      continue;
    }
    const base = { id: `capability:${id}`, title: manifest.title };
    if (installed !== undefined && broken.has(id)) {
      if (manifest.status === 'installable') {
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
      } else {
        findings.push({
          ...base,
          state: 'needs-owner',
          plain:
            `${manifest.title} è installata ma un file non torna, e non posso reinstallarla da solo. ${manifest.blockedReason ?? ''}`.trim(),
          action: actionFor('owner-decision', manifest),
        });
      }
      continue;
    }
    if (installed === undefined) {
      if (!wanted.has(id)) continue;
      if (manifest.status === 'blocked') {
        findings.push({
          ...base,
          state: 'needs-owner',
          plain: manifest.blockedReason ?? `${manifest.title} non è ancora installabile.`,
          action: actionFor('owner-decision', manifest),
        });
      } else if (!platformSupported(manifest, input.platform)) {
        findings.push({
          ...base,
          state: 'needs-owner',
          plain: `${manifest.title} non è disponibile per questo computer.`,
          technical: `platform ${input.platform?.os ?? process.platform}/${input.platform?.arch ?? process.arch} not in manifest`,
        });
      } else {
        const proposal = proposalFor(manifest);
        findings.push({
          ...base,
          state: 'can-fix',
          plain: `Posso installare ${manifest.title.toLowerCase()} io: ${manifest.summary} Ti chiedo solo un sì prima di scaricare.`,
          action: proposal.action,
        });
      }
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
    const proposal = proposalFor(manifest, {
      consentedAuthority: installed.consentedAuthority,
      updating: true,
    });
    if (manifest.status === 'installable' && installed.proposalHash !== proposal.proposalHash) {
      findings.push({
        ...base,
        state: 'can-fix',
        plain:
          proposal.expandedAuthority.length > 0
            ? `C’è una versione nuova di ${manifest.title.toLowerCase()}, ma chiede un permesso in più: te lo mostro e decidi tu.`
            : `C’è una versione nuova di ${manifest.title.toLowerCase()}: posso aggiornarla io, con il tuo sì.`,
        action: proposal.action,
        technical: `installed ${installed.version} (${installed.proposalHash.slice(0, 8)}), catalog ${manifest.version} (${proposal.proposalHash.slice(0, 8)})`,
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
