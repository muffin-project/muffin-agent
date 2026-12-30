import type { DoctorFinding } from '../capabilities/doctor.js';
import { type ChromiumProbe, discoverChromium, probeChromium } from './cdp.js';

/**
 * Doctor for the interactive browser, in plain words: ready only when a
 * Chromium the owner already has is present AND proven to run
 * (`probeChromium` executes `--version` and checks the identity) — a
 * stale path or broken install is needs-owner, never a false ready.
 * The downloadable-browser capability stays blocked in the catalog until
 * a pinned, verified package exists — doctor never proposes a download
 * that has not been consented to, and never invents one.
 */
export function assessBrowser(
  executable: string | null = discoverChromium(),
  probe: (executable: string) => ChromiumProbe = probeChromium,
): DoctorFinding {
  if (executable !== null) {
    const proof = probe(executable);
    if (proof.ok) {
      return {
        id: 'browser:interactive',
        title: 'Browser interattivo',
        state: 'ready',
        plain:
          'Browser interattivo pronto: uso il Chromium già sul tuo computer, finestra visibile e profilo isolato.',
        technical: `chromium at ${executable} (${proof.detail})`,
      };
    }
    return {
      id: 'browser:interactive',
      title: 'Browser interattivo',
      state: 'needs-owner',
      plain:
        'Trovo un browser sul tuo computer ma non parte correttamente, quindi non lo uso e non scarico niente da solo. ' +
        'Controlla che Chrome/Chromium si apra a mano, poi riprova.',
      technical: `chromium at ${executable} failed probe: ${proof.detail}`,
    };
  }
  return {
    id: 'browser:interactive',
    title: 'Browser interattivo',
    state: 'needs-owner',
    plain:
      'Per usare i siti per te mi serve Chrome o Chromium sul tuo computer: non ne trovo uno e non lo scarico da solo. ' +
      'Installalo tu, oppure aspetta la capacità verificata che ti proporrò con il tuo sì.',
    technical: 'no chromium/chrome executable discovered',
  };
}
