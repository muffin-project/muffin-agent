import { type Manifest, parseCatalog } from './manifest.js';

/**
 * The shipped catalog. Every entry so far is blocked on purpose.
 *
 * Piper (voice out, #1319) is the first real capability, but a real manifest
 * needs verified, pinned artifacts for the owner's platform and a license
 * decision: the engine (OHF-Voice/piper1-gpl, PyPI `piper-tts`) is GPL-3.0,
 * the voice models on Hugging Face (`rhasspy/piper-voices`) carry per-voice
 * licenses, and the Python wheel needs an unpack + interpreter slice that
 * does not exist yet. Inventing URLs or checksums here would be worse than
 * saying so: doctor names the decision, the installer refuses, and nothing
 * is downloaded. The manual path in `docs/user/INSTALL.md` keeps working.
 *
 * TinyASR (voice in, #1331) is blocked for a sharper reason: its two
 * official sources disagree on the license. The Hugging Face model card
 * (`TelegramMessenger/TinyASR`, checked 2026-12-29) licenses code, quantized
 * models and checkpoints GPL-3.0-or-later with an app-store exception; the
 * GitHub repository (`dkaraush/tinyasr` at c2e03f2, same day) declares
 * Apache-2.0 including the model files. Until they agree, redistribution is
 * the owner's decision, and there is no pinned per-platform binary anyway
 * (Rust library, C API, no CLI). Whisper stays the consumed local path and
 * the fallback; TinyASR may only ever run as a shadow benchmark
 * (`core/audio/shadow-asr.ts`) whose transcript is never consumed, until it
 * beats Whisper on the owner's own notes under the declared gate.
 * Evidence: `docs/evidence/tinyasr-shadow-2026-12-29.md`.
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
  {
    schemaVersion: 1,
    id: 'tinyasr-voice-input',
    version: 'unreleased',
    title: 'Vocali trascritti in casa (TinyASR)',
    summary: 'Un secondo motore locale per i tuoi vocali, da misurare contro Whisper.',
    status: 'blocked',
    blockedReason:
      'Prima serve una tua decisione sulla licenza: le fonti ufficiali non concordano ' +
      '(GPL-3.0 sulla scheda dei modelli, Apache-2.0 nel repository del codice) e manca ' +
      'ancora un pacchetto verificato per il tuo computer. Finché non decidiamo, non ' +
      'scarico niente e i vocali li trascrive Whisper come ora.',
    platform: { os: 'any', arch: 'any' },
    license: {
      name: 'Da chiarire: GPL-3.0-or-later (scheda modelli) vs Apache-2.0 (repository)',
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
