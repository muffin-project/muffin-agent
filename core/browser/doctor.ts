import type { DoctorFinding } from '../capabilities/doctor.js';
import { discoverChromium } from './cdp.js';

/**
 * Doctor for the interactive browser, in plain words: ready when a
 * Chromium the owner already has is present, needs-owner when it is not.
 * The downloadable-browser capability stays blocked in the catalog until
 * a pinned, verified package exists — doctor never proposes a download
 * that has not been consented to, and never invents one.
 */
export function assessBrowser(executable: string | null = discoverChromium()): DoctorFinding {
  if (executable !== null) {
    return {
      id: 'browser:interactive',
      title: 'Browser interattivo',
      state: 'ready',
      plain:
        'Browser interattivo pronto: uso il Chromium già sul tuo computer, finestra visibile e profilo isolato.',
      technical: `chromium at ${executable}`,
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
