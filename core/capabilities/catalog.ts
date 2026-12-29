import { type Manifest, parseCatalog } from './manifest.js';

/**
 * The shipped catalog. Slice 1 ships exactly one entry, and it is blocked
 * on purpose.
 *
 * Piper (voice out, #1319) is the first real capability, but a real manifest
 * needs verified, pinned artifacts for the owner's platform and a license
 * decision: the engine (OHF-Voice/piper1-gpl, PyPI `piper-tts`) is GPL-3.0,
 * the voice models on Hugging Face (`rhasspy/piper-voices`) carry per-voice
 * licenses, and the Python wheel needs an unpack + interpreter slice that
 * does not exist yet. Inventing URLs or checksums here would be worse than
 * saying so: doctor names the decision, the installer refuses, and nothing
 * is downloaded. The manual path in `docs/user/INSTALL.md` keeps working.
 */
const SHIPPED: unknown = [
  {
    schemaVersion: 1,
    id: 'piper-voice',
    version: 'unreleased',
    title: 'Voce locale',
    summary: 'Muffin ti risponde anche a voce, sintetizzata sul tuo computer.',
    status: 'blocked',
    blockedReason:
      'Prima serve una tua decisione: il motore vocale è GPL-3.0 e la voce italiana ha una sua licenza; ' +
      'inoltre devo ancora verificare il pacchetto giusto per il tuo computer. ' +
      'Finché non decidiamo, non scarico niente e le risposte restano testo.',
    platform: { os: 'any', arch: 'any' },
    license: {
      name: 'GPL-3.0 (motore Piper); licenza della voce da verificare',
      redistribution: 'owner-decision',
    },
    artifacts: [],
    permissions: {
      networkHosts: [],
      diskBytes: 0,
      authority: ['exec-local-binary', 'read-owner-private-content'],
    },
    smoke: { kind: 'files' },
  },
];

const parsed = parseCatalog(SHIPPED);
if (!parsed.ok) {
  // A shipped catalog that does not validate is a build defect, not a state
  // the owner can repair: fail loudly at import instead of in doctor.
  throw new Error(`shipped capability catalog is invalid: ${parsed.issues.join('; ')}`);
}

export const SHIPPED_CATALOG: readonly Manifest[] = parsed.catalog;
