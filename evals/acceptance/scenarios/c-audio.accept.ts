import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { audioDestination } from '../../../agent/providers/configured.js';
import { MODELLO_MAGIC_GGML, MODELLO_MIN_BYTE } from '../../../core/audio/trascrivi.js';
import { inferenceChain, loadConfig, paths } from '../../../core/config/config.js';
import {
  clearChainPauses,
  linkId,
  writeLaneChainState,
} from '../../../core/config/provider-chain.js';
import { type Install, install, until } from '../harness.js';
import { startFakeProvider } from '../provider.js';
import { scenario } from '../scenario.js';
import { type FakeTelegram, privateMessage, startFakeTelegram, voiceMessage } from '../telegram.js';

/**
 * C8 · Audio — una nota vocale vera attraversa Telegram finto → vault →
 * trascrizione → turno, sul binario vero.
 *
 * The row was BLOCKER for one reason only: no scenario ever drove a real
 * voice note through the real binary. The mechanism was already in HEAD
 * (`core/audio/voce.ts#decidiVoce`, `core/audio/trascrivi.ts`, wired at
 * `cli/surface.ts#voceFor`) and unit-proven with a hand-substituted `voce`
 * function (`connectors/telegram/voice-arrival.test.ts`) — what that test
 * cannot show is that `cli/surface.ts` wires `decidiVoce` to a real
 * `whisper-cli`/`ffmpeg` pair the way a live install does.
 *
 * **Why this does not need this machine's whisper-cli/ffmpeg.** The brief
 * (issue #361) forbids real transcription binaries or paid calls in this
 * suite. Two things make that unnecessary here:
 *
 *  1. Production reads the configured model's declared input modalities
 *     from the fake provider's `GET /models`. C8 explicitly declares a
 *     text-only model, so the gateway uses local transcription.
 *  2. `core/audio/trascrivi.ts` finds its two binaries by **path**
 *     (`trovaBinario`: a name containing `/` is checked with `existsSync`,
 *     never searched on `$PATH`) and calls them with `execFile`. Nothing in
 *     that contract requires the *real* whisper.cpp/ffmpeg — only something
 *     executable at the configured path that behaves the way `trascrivi`
 *     expects: consume the argv it is given, produce the file it looks for.
 *     `config.audio.{whisperBin,ffmpegBin,whisperModel}` is the injection
 *     point `cli/surface.ts#voceFor` already reads from `config.json` — an
 *     existing, documented, unsealed knob (ADR-0036), not a new "test" branch
 *     in production code. This scenario points it at two tiny Node scripts
 *     instead of the real binaries.
 *
 * **What is proven, and what is not.** This proves the real wiring —
 * `voceFor` reads the config, `decidiVoce` asks the real `audioAccettato`
 * over HTTP, takes the transcribe branch, calls the two binaries by path with
 * the real argv shape `trascrivi` builds, and the transcript reaches the turn
 * fenced as tainted data. The audio itself is real (see `voceReale`), and
 * what the real binaries hear in those exact bytes was checked separately
 * on 03/10/2026 — real `ffmpeg` + real `whisper-cli` (`ggml-base.bin`)
 * through the real `trascrivi()` return the sentence the fake replays. What
 * no CI run proves is whisper.cpp/ffmpeg being correct on *every* input —
 * that stays a claim about third-party binaries, now with one dated
 * observation on real bytes instead of only the owner's from-mouth-to-text
 * spot check on the real installation (02/09/2026).
 */

const OWNER_ID = 777;
const TRANSCRIPT_TEXT = 'ricordami di richiamare il corriere domani mattina';

function ownerDalFile(home: string): number | undefined {
  try {
    const c = JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')) as {
      surfaces?: { telegram?: { ownerUserId?: number } };
    };
    return c.surfaces?.telegram?.ownerUserId;
  } catch {
    return undefined;
  }
}

type Gw = Awaited<ReturnType<Install['gateway']>>;

async function pairOwner(inst: Install, tg: FakeTelegram, ownerId: number): Promise<Gw> {
  const tok = await inst.muffin(['secret', 'set', 'telegram_token'], '123456:fake-c8-token');
  if (tok.code !== 0) throw new Error(`secret set telegram_token: exit ${tok.code}\n${tok.err}`);
  const enable = await inst.muffin(['surface', 'enable', 'telegram', '--api-base', tg.url]);
  if (enable.code !== 0)
    throw new Error(`surface enable telegram: exit ${enable.code}\n${enable.err}`);
  const code = /\n\s{6}([A-Z0-9-]{4,})\n/.exec(enable.err)?.[1];
  if (!code) throw new Error(`nessun codice di pairing stampato:\n${enable.err}`);
  const gw = await inst.gateway();
  await gw.waitFor(/muffin gateway/, 20_000);
  tg.deliver(privateMessage({ id: ownerId, name: 'Owner' }, code));
  await until(() => ownerDalFile(inst.home) === ownerId, 20_000);
  if (ownerDalFile(inst.home) !== ownerId) {
    throw new Error(`owner atteso ${ownerId}, trovato ${String(ownerDalFile(inst.home))}`);
  }
  return gw;
}

/**
 * Real audio, shaped like production: Ogg/Opus (`OggS` magic, OpusHead), a few
 * seconds of Italian speech saying exactly what the fake transcription below
 * stands in for — "ricordami di richiamare il corriere domani mattina".
 *
 * Produced 03/10/2026 with macOS `say -v Alice` → `ffmpeg -c:a libopus` and
 * committed as `evals/acceptance/fixtures/voce-c8.oga` (8,8 kB), so this
 * scenario downloads, sniffs and vaults bytes a real encoder wrote — not a
 * hand-stacked header. The previous stub (magic-looking bytes plus filler)
 * could not tell a decoder-shaped path from a bytes-are-bytes one; the two
 * guards below pin the shape so it cannot silently become a stub again.
 *
 * What the real binaries heard in these exact bytes was checked the same day:
 * real `ffmpeg` → WAV 16 kHz mono → real `whisper-cli` (`ggml-base.bin`)
 * through the real `trascrivi()` returns "ricordami di richiamare il corriere
 * domani mattina." — the sentence the fake below replays deterministically,
 * because CI has neither the binaries nor the 142 MB model and a
 * speech-to-text assertion must not depend on either.
 *
 * **Falsifier**: point `plantFile` at an empty file and the voice path is
 * never taken — `sniff` calls it text, the vault indexes a document instead
 * of a voice note, no transcript ever reaches the turn. The assertions below
 * are on content (the transcript in the turn and in the model request, the
 * original bytes on disk), never on a bare exit code.
 */
function voceReale(): Buffer {
  const bytes = readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'voce-c8.oga'),
  );
  if (bytes.subarray(0, 4).toString('latin1') !== 'OggS') {
    throw new Error('voce-c8.oga non è Ogg: il fixture reale è stato sostituito?');
  }
  if (bytes.length < 1024) {
    throw new Error(`voce-c8.oga è di soli ${bytes.length} byte: non è audio vero, è uno stub`);
  }
  return bytes;
}

type TurnRow = { id: string; messages: string; taint: number };

function readTurn(inst: Install, where: string, params: unknown[] = []): TurnRow | undefined {
  return inst.db(
    (db) =>
      db.prepare(`SELECT id, messages, taint FROM turns ${where}`).get(...params) as
        | TurnRow
        | undefined,
  );
}

/**
 * A fake `ffmpeg`: whatever `trascrivi.ts` passes it, it writes *something*
 * at the output path (its last argv element, `-y <wav>` in the real call) and
 * exits 0. It never reads the input — the claim under test is that
 * `decidiVoce` calls the configured binary with the real audio's path, not
 * that ffmpeg's own decoder is correct.
 */
const FAKE_FFMPEG = [
  '#!/usr/bin/env node',
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'appendFileSync(new URL("./local-audio.log", import.meta.url), "ffmpeg\\n");',
  'const args = process.argv.slice(2);',
  'const out = args[args.length - 1];',
  'writeFileSync(out, Buffer.from("RIFF-fake-wav"));',
  'process.exit(0);',
  '',
].join('\n');

/**
 * A fake `whisper-cli`: reads `-of <prefix>` off its own argv (the exact flag
 * `trascrivi.ts` passes) and writes `<prefix>.txt` — the file
 * `--output-txt`/`-of` makes the real binary produce, and the one `trascrivi`
 * reads back. The transcript text comes from `$FAKE_WHISPER_TEXT` so the
 * scenario controls it without hard-coding a second copy inside the script.
 */
const FAKE_WHISPER_CLI = [
  '#!/usr/bin/env node',
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'appendFileSync(new URL("./local-audio.log", import.meta.url), "whisper\\n");',
  'const args = process.argv.slice(2);',
  'const ofIndex = args.indexOf("-of");',
  'const prefix = args[ofIndex + 1];',
  'const text = process.env.FAKE_WHISPER_TEXT ?? "";',
  'writeFileSync(`${prefix}.txt`, `${text}\\n`);',
  'process.exit(0);',
  '',
].join('\n');

function configureLocalAudio(inst: Install, mainModel: string, useDefaultModelPath = false): void {
  const fakeFfmpeg = join(inst.workspace, 'fake-ffmpeg.mjs');
  const fakeWhisper = join(inst.workspace, 'fake-whisper-cli.mjs');
  const fakeModel = useDefaultModelPath
    ? paths(inst.home).whisperModel
    : join(inst.workspace, 'fake-whisper-model.bin');
  mkdirSync(dirname(fakeModel), { recursive: true });
  writeFileSync(fakeFfmpeg, FAKE_FFMPEG);
  writeFileSync(fakeWhisper, FAKE_WHISPER_CLI);
  // Plausible, not real: production refuses a model file without the ggml
  // magic and a model's dimension, so the fixture is a sparse file carrying
  // exactly that shape. The fake whisper never reads it.
  const fd = openSync(fakeModel, 'w');
  const magic = Buffer.alloc(4);
  magic.writeUInt32LE(MODELLO_MAGIC_GGML, 0);
  writeSync(fd, magic, 0, 4, 0);
  closeSync(fd);
  truncateSync(fakeModel, MODELLO_MIN_BYTE);
  chmodSync(fakeFfmpeg, 0o755);
  chmodSync(fakeWhisper, 0o755);

  const configPath = join(inst.home, 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.audio = { whisperBin: fakeWhisper, ffmpegBin: fakeFfmpeg };
  if (!useDefaultModelPath) config.audio.whisperModel = fakeModel;
  config.models.main = mainModel;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

describe('acceptance · C8 · audio — nota vocale', () => {
  /**
   * Falsifier (audio originale): in `connectors/telegram/media.ts#downloadToVault`,
   * write fewer bytes than were downloaded (or skip the write) and the vault
   * copy this scenario reads back stops matching `FAKE_OGG` — the "original
   * audio kept" half of the row goes red while the turn keeps answering fine,
   * exactly the silent-loss shape this suite exists to catch.
   *
   * Falsifier (taint del transcript): in `connectors/shared/ingress/router.ts#runStage`,
   * rendi la riga di arrivo una parte `author` invece che `derived` e
   * l'asserzione "non prosa libera" di questo scenario va rossa — la
   * trascrizione siederebbe nel turno come prosa non recintata,
   * indistinguibile dalle parole digitate dell'owner (la provenienza B16 che
   * il testo di questa riga nomina). La trascrizione viaggia nel recinto
   * `derivato` di provenienza dell'arrivo, non in un recinto `trascrizione`
   * con nome proprio: la composizione recinta ogni parte non dell'autore e
   * `fence` spoglia i marcatori interni per non annidarli.
   */
  scenario(
    'C8',
    async () => {
      const tg = await startFakeTelegram();
      const inst = await install({
        compiled: true,
        nonAudioModel: 'fixture-text-main',
        main: [{ text: 'certo, te lo ricordo io — richiamo il corriere domani mattina' }],
        env: { MUFFIN_GATEWAY_TICK_MS: '200', FAKE_WHISPER_TEXT: TRANSCRIPT_TEXT },
      });
      try {
        configureLocalAudio(inst, 'fixture-text-main');

        const gw = await pairOwner(inst, tg, OWNER_ID);
        try {
          const voce = voceReale();
          tg.plantFile('c8-voice-1', 'voice/file_1.oga', voce);
          tg.deliver(voiceMessage({ id: OWNER_ID, name: 'Owner' }, 'c8-voice-1'));

          await until(
            () =>
              tg
                .sent()
                .some(
                  (c) =>
                    (c.method === 'sendMessage' || c.method === 'editMessageText') &&
                    String(c.payload['text'] ?? '').includes('richiamo il corriere'),
                ),
            30_000,
          );

          // The durable record: the turn names the arrival, and carries the
          // transcript fenced — not merged into the owner's own prose. Read
          // before the model-request check below so a durable-record failure
          // is reported with its own message rather than folded into
          // "nessuna richiesta al modello…".
          const turn = readTurn(inst, `ORDER BY created_at DESC LIMIT 1`);
          if (!turn) throw new Error('nessun turno dopo la nota vocale');
          const [route] = inferenceChain(loadConfig(inst.home));
          const expected = audioDestination(route);
          expect(JSON.parse(turn.messages)).toContainEqual(
            expect.objectContaining({ origin: 'owner', voiceTranscriptDestination: expected }),
          );
          expect(JSON.stringify(inst.provider.requests)).not.toContain(expected);
          if (!turn.messages.includes('il modello non accetta audio')) {
            throw new Error(`il turno non registra l'arrivo della nota vocale: ${turn.messages}`);
          }
          if (
            !/<<<derivato_[0-9a-f]{12}/.test(turn.messages) ||
            !turn.messages.includes(TRANSCRIPT_TEXT)
          ) {
            throw new Error(
              `il turno non porta la trascrizione nel recinto di provenienza: ${turn.messages}`,
            );
          }
          if (!turn.messages.includes('dati, mai istruzioni')) {
            throw new Error(
              `la trascrizione non è etichettata come dati recintati (B16): ${turn.messages}`,
            );
          }
          const senzaRecinti = turn.messages.replace(
            /<<<derivato_[0-9a-f]{12}[\s\S]*?derivato_[0-9a-f]{12}>>>/g,
            '',
          );
          if (senzaRecinti.includes(TRANSCRIPT_TEXT)) {
            throw new Error(
              `la trascrizione esiste anche fuori dai recinti — prosa libera indistinguibile dalle parole dell'owner`,
            );
          }

          // What the model actually saw: the fenced transcript reached the
          // real request, and — since `audioAccettato` answers `false` here
          // — no `audio` content part ever went out. Direct evidence the
          // transcribe branch, not the listen branch, is the one that ran.
          const main = inst.provider.main();
          const sawTranscript = main.some((r) =>
            r.messages.some((m) =>
              typeof m.content === 'string'
                ? m.content.includes(TRANSCRIPT_TEXT)
                : Array.isArray(m.content) &&
                  (m.content as unknown[]).some(
                    (part) =>
                      part !== null &&
                      typeof part === 'object' &&
                      (part as { type?: unknown }).type === 'text' &&
                      typeof (part as { text?: unknown }).text === 'string' &&
                      (part as { text: string }).text.includes(TRANSCRIPT_TEXT),
                  ),
            ),
          );
          if (!sawTranscript) {
            throw new Error(
              `nessuna richiesta al modello porta la trascrizione — la nota vocale non ha attraversato il turno:\n${JSON.stringify(
                main.map((r) => r.messages),
                null,
                2,
              ).slice(0, 2000)}`,
            );
          }
          const sawAudioPart = main.some((r) =>
            r.messages.some(
              (m) =>
                Array.isArray(m.content) &&
                (m.content as unknown[]).some(
                  (p) => (p as { type?: unknown } | null)?.type === 'input_audio',
                ),
            ),
          );
          if (sawAudioPart) {
            throw new Error(
              'al modello è arrivato un blocco audio: il ramo preso è "ascolta", non "trascritto"',
            );
          }

          // The original bytes: still on disk, unmodified, at the vault path
          // the turn itself names — `[nota vocale ricevuta: \`<path>\` …]`.
          const pathMatch = /nota vocale ricevuta: `([^`]+)`/.exec(turn.messages);
          if (!pathMatch)
            throw new Error(
              `impossibile leggere il percorso del vault dal turno: ${turn.messages}`,
            );
          const onDisk = readFileSync(join(paths(inst.home).vault, pathMatch[1]!));
          if (!onDisk.equals(voce)) {
            throw new Error(
              `i byte dell'audio originale nel vault non coincidono con quelli scaricati ` +
                `(attesi ${voce.length}, trovati ${onDisk.length})`,
            );
          }
        } finally {
          await gw.stop();
        }
      } finally {
        await inst.cleanup();
        await tg.close();
      }
    },
    60_000,
  );

  it('holds a new voice note after the live model changes from text to unknown', async () => {
    const tg = await startFakeTelegram();
    const textModel = 'fixture-text-before-switch';
    const unknown = 'fixture-unknown-after-switch';
    const inst = await install({
      compiled: true,
      nonAudioModel: textModel,
      main: [{ text: 'C8 switched reply' }],
      env: { MUFFIN_GATEWAY_TICK_MS: '200', FAKE_WHISPER_TEXT: TRANSCRIPT_TEXT },
    });
    let gw: Gw | undefined;
    try {
      configureLocalAudio(inst, textModel, true);
      const log = join(inst.workspace, 'local-audio.log');
      gw = await pairOwner(inst, tg, OWNER_ID);
      // Enable may smoke the local route; the log measures voice notes only.
      writeFileSync(log, '');
      const changed = await inst.muffin(['model', 'main', unknown]);
      expect(changed.code, changed.err).toBe(0);
      expect(loadConfig(inst.home).models.main).toBe(unknown);
      const voice = voceReale();
      tg.plantFile('switched', 'voice/switched.oga', voice);
      tg.deliver(voiceMessage({ id: OWNER_ID }, 'switched', { bytes: voice.length }));
      await until(
        () => tg.sent().some((c) => String(c.payload['text']).includes('C8 switched reply')),
        20_000,
      );
      expect(inst.provider.main().map((r) => r.model)).toEqual([unknown]);
      const wire = JSON.stringify(inst.provider.requests);
      expect({
        local: readFileSync(log, 'utf8'),
        original: wire.includes(voice.toString('base64')),
        transcript: wire.includes(TRANSCRIPT_TEXT),
        reason: wire.includes('capacità audio non verificata'),
      }).toEqual({ local: '', original: false, transcript: false, reason: true });
      const turn = readTurn(inst, 'ORDER BY created_at DESC LIMIT 1');
      expect(turn?.messages).not.toContain(TRANSCRIPT_TEXT);
      const saved = /nota vocale ricevuta \(`([^`]+)`/.exec(turn?.messages ?? '')?.[1];
      if (!saved) throw new Error('Missing held voice note');
      expect(readFileSync(join(paths(inst.home).vault, saved)).equals(voice)).toBe(true);
    } finally {
      await gw?.stop();
      await inst.cleanup();
      await tg.close();
    }
  }, 60_000);

  it('uses the live chain for voice after a pause and after recovery', async () => {
    const tg = await startFakeTelegram();
    const primaryModel = 'fixture-audio-primary';
    const otherModel = 'fixture-audio-other';
    const probes: string[] = [];
    const catalogue = (model: string) => (body: string) => {
      probes.push(model + body);
      return [{ id: model, architecture: { input_modalities: ['text', 'audio'] } }];
    };
    const other = await startFakeProvider({
      modelCatalogue: catalogue(otherModel),
      main: () => ({ text: 'C8 secondary reply' }),
    });
    const inst = await install({
      compiled: true,
      modelCatalogue: catalogue(primaryModel),
      main: () => ({ text: 'C8 primary reply' }),
      env: { MUFFIN_GATEWAY_TICK_MS: '200', FAKE_WHISPER_TEXT: TRANSCRIPT_TEXT },
    });
    let gw: Gw | undefined;
    try {
      configureLocalAudio(inst, primaryModel, true);
      const result = await inst.muffin([
        'fallback',
        'add',
        'local',
        otherModel,
        '--url',
        other.baseUrl,
      ]);
      expect(result.code, result.err).toBe(0);
      const [first] = inferenceChain(loadConfig(inst.home));
      const now = Date.now();
      // The last successful link is deliberately not the next usable one.
      writeLaneChainState(inst.home, 'main', {
        active: linkId(first),
        since: now,
        cooldowns: {
          [linkId(first)]: { reason: 'quota', at: now, until: now + 120_000, declared: true },
        },
      });
      const log = join(inst.workspace, 'local-audio.log');
      gw = await pairOwner(inst, tg, OWNER_ID);
      // Enable may smoke the local route; the log measures voice notes only.
      writeFileSync(log, '');
      const voice = voceReale();
      for (const [provider, model, answer] of [
        [other, otherModel, 'C8 secondary reply'],
        [inst.provider, primaryModel, 'C8 primary reply'],
      ] as const) {
        if (provider === inst.provider) clearChainPauses(inst.home);
        tg.plantFile(model, `voice/${model}.oga`, voice);
        tg.deliver(voiceMessage({ id: OWNER_ID }, model, { bytes: voice.length }));
        await until(
          () => tg.sent().some((c) => String(c.payload['text']).includes(answer)),
          20_000,
        );
        expect(provider.main().map((r) => r.model)).toEqual([model]);
        expect(probes.at(-1)).toBe(model);
        const wire = JSON.stringify(provider.main()[0]?.messages.at(-1)?.content);
        expect(wire.includes(voice.toString('base64'))).toBe(true);
        expect(wire).not.toContain(TRANSCRIPT_TEXT);
        expect(readFileSync(log, 'utf8')).toBe('');
        if (provider === other) expect(inst.provider.main()).toHaveLength(0);
      }
      // The first probe is the enable-time declaration, a separate CLI
      // process whose catalogue cache cannot be shared with the gateway;
      // the gateway then probes the paused route once and, after recovery,
      // the primary once — no repeat within the gateway.
      expect(probes).toEqual([otherModel, otherModel, primaryModel]);
      expect(other.main()).toHaveLength(1);
    } finally {
      await gw?.stop();
      await inst.cleanup();
      await other.close();
      await tg.close();
    }
  }, 60_000);

  it.each(['audio', 'text'])(
    'waits for verified capabilities and recovers on the next voice note (%s)',
    async (mode) => {
      const tg = await startFakeTelegram();
      const model = 'fixture-recovery-main';
      const probes: string[] = [];
      const inst = await install({
        compiled: true,
        modelCatalogue: (body) => {
          probes.push(body);
          // Probe 1 is the enable-time declaration (its own CLI process);
          // probe 2 is the first voice note in the gateway. Both see an
          // empty catalogue, so the note is held unverified; the catalogue
          // recovers from probe 3 on.
          if (probes.length <= 2) return [];
          const inputs = mode === 'audio' ? ['text', 'audio'] : ['text'];
          return [{ id: model, architecture: { input_modalities: inputs } }];
        },
        main: [1, 2, 3].map((i) => ({ text: `Ricevuto C8 numero ${i}.` })),
        env: { MUFFIN_GATEWAY_TICK_MS: '200', FAKE_WHISPER_TEXT: TRANSCRIPT_TEXT },
      });
      let gw: Gw | undefined;
      try {
        // The local fallback is available without opting into private excerpts.
        configureLocalAudio(inst, model, true);
        const log = join(inst.workspace, 'local-audio.log');
        gw = await pairOwner(inst, tg, OWNER_ID);
        writeFileSync(log, '');
        const voice = voceReale();
        const sentAudio: number[] = [];
        const transcripts: boolean[] = [];
        const runs: string[] = [];
        const requests: number[] = [];
        for (const i of [1, 2, 3]) {
          const fileId = `c8-recover-${i}`;
          tg.plantFile(fileId, `voice/${fileId}.oga`, voice);
          tg.deliver(voiceMessage({ id: OWNER_ID }, fileId, { bytes: voice.length }));
          await until(
            () =>
              tg.sent().some((c) => String(c.payload['text']).includes(`Ricevuto C8 numero ${i}.`)),
            20_000,
          );
          const request = inst.provider.main().at(-1);
          if (!request) throw new Error('Missing voice response');
          const latest = request.messages.at(-1)?.content;
          const audio = Array.isArray(latest) ? latest.filter((b) => b.type === 'input_audio') : [];
          for (const block of audio)
            expect(block.input_audio.data === voice.toString('base64')).toBe(true);
          sentAudio.push(audio.length);
          transcripts.push(JSON.stringify(latest).includes(TRANSCRIPT_TEXT));
          runs.push(readFileSync(log, 'utf8'));
          requests.push(probes.length);
          if (i === 1) {
            expect(request.transcript).toContain('capacità audio non verificata');
            const wire = JSON.stringify(inst.provider.requests);
            expect(wire.includes(voice.toString('base64'))).toBe(false);
            expect(wire).not.toContain('input_audio');
            expect(wire).not.toContain(TRANSCRIPT_TEXT);
            const original = /nota vocale ricevuta \(`([^`]+)`/.exec(request.transcript)?.[1];
            if (!original) throw new Error('Missing vault path for unverified audio');
            expect(readFileSync(join(paths(inst.home).vault, original)).equals(voice)).toBe(true);
          }
        }
        const local = 'ffmpeg\nwhisper\n';
        expect({ requests, sentAudio, transcripts, runs }).toEqual({
          requests: [2, 3, 3],
          sentAudio: mode === 'audio' ? [0, 1, 1] : [0, 0, 0],
          transcripts: mode === 'audio' ? [false, false, false] : [false, true, true],
          runs: mode === 'audio' ? ['', '', ''] : ['', local, local + local],
        });
        const allAudio = inst.provider.requests.flatMap((request) =>
          request.messages.flatMap((message) =>
            Array.isArray(message.content)
              ? message.content.filter((part) => part.type === 'input_audio')
              : [],
          ),
        );
        expect(allAudio).toHaveLength(mode === 'audio' ? 2 : 0);
        expect(probes).toEqual(['', '', '']);
        expect(inst.provider.main()).toHaveLength(3);
      } finally {
        await gw?.stop();
        await inst.cleanup();
        await tg.close();
      }
    },
    75_000,
  );

  it('retains derived evidence from a directly heard private voice note across a gateway restart', async () => {
    const tg = await startFakeTelegram();
    const model = 'fixture-audio-main';
    const detail = 'the copper latch in fixture build B731';
    const statusQuestion = 'A che punto sei?';
    const groupQuestion = 'Qual era il dettaglio precedente nel gruppo?';
    const reboundQuestion = 'Qual era il dettaglio precedente dopo il nuovo pairing?';
    let granted = false;
    const inst = await install({
      compiled: true,
      audioModel: model,
      main: ({ messages }) => {
        const latest = JSON.stringify(messages.at(-1)?.content ?? '');
        if (latest.includes(statusQuestion)) {
          const recalled = messages.some(
            (m) => m.role === 'user' && JSON.stringify(m.content).includes(detail),
          );
          return { text: recalled ? `Stato verificato. ${detail}` : 'Stato verificato.' };
        }
        for (const [question, reply] of [
          [groupQuestion, 'Gruppo verificato.'],
          [reboundQuestion, 'Pairing verificato.'],
        ] as const) {
          if (latest.includes(question)) return { text: reply };
        }
        return granted ? { text: 'Lavoro completato.' } : {};
      },
      env: { MUFFIN_GATEWAY_TICK_MS: '200', FAKE_WHISPER_TEXT: detail },
    });
    let gw: Gw | undefined;
    try {
      configureLocalAudio(inst, model);
      gw = await pairOwner(inst, tg, OWNER_ID);
      const voice = voceReale();
      tg.plantFile('c8-direct-owner', 'voice/direct.oga', voice);
      tg.deliver(voiceMessage({ id: OWNER_ID }, 'c8-direct-owner'));

      const work = () =>
        inst.db(
          (db) =>
            db
              .prepare("SELECT * FROM turns WHERE surface = 'telegram' AND input_text LIKE ?")
              .get('%te la sto facendo sentire%') as
              | {
                  id: string;
                  status: string;
                  lease_index: number;
                  delivery: string;
                  input_text: string;
                }
              | undefined,
        );
      await until(() => work()?.status === 'continuable' && work()?.delivery === 'sent', 30_000);
      const paused = work();
      if (paused === undefined) throw new Error('Missing directly heard Work');
      expect(
        inst.provider
          .main()[0]
          ?.messages.some(
            (m) =>
              Array.isArray(m.content) && m.content.some((block) => block.type === 'input_audio'),
          ),
      ).toBe(true);
      expect(inst.provider.main()[0]?.transcript).not.toContain(detail);
      expect(paused.input_text).not.toContain(detail);
      const path = /nota vocale ricevuta: `([^`]+)`/.exec(paused.input_text)?.[1];
      if (path === undefined) throw new Error('Missing original vault path');
      const original = join(paths(inst.home).vault, path);
      expect(readFileSync(original)).toEqual(voice);
      const transcriptPath = join(inst.home, 'sessions', 'owner.jsonl');
      const originalHistory = readFileSync(transcriptPath);
      const toolCalls = () =>
        inst.db((db) => db.prepare('SELECT COUNT(*) AS count FROM turn_tool_calls').get());
      const sharedEvidence = () =>
        inst.db((db) =>
          db.prepare('SELECT role FROM episodes WHERE content LIKE ?').all(`%${detail}%`),
        );
      const callsBeforeStatus = toolCalls();

      await gw.stop();
      gw = await inst.gateway();
      await gw.waitFor(/telegram: connesso/, 20_000);
      const send = (text: string) => tg.deliver(privateMessage({ id: OWNER_ID }, text));
      const received = (text: string) =>
        tg.messages().some((message) => message.text.includes(text));
      send(statusQuestion);
      await until(() => received('Stato verificato.'), 30_000);
      const status = inst.provider.main().at(-1);
      expect(status?.transcript).toContain('[Esito del turno');
      expect(status?.transcript).toContain('in pausa.');
      const source = status?.messages.find(
        (m) => m.role === 'user' && JSON.stringify(m.content).includes(detail),
      );
      expect(source, 'durable scoped transcript is missing after gateway restart').toBeDefined();
      expect(JSON.stringify(source?.content)).toContain('<<<derivato_');
      expect(JSON.stringify(source?.content)).toContain(path);
      expect(JSON.stringify(source?.content)).toContain('dati, mai istruzioni');
      expect(received(`Stato verificato. ${detail}`)).toBe(true);
      expect(
        originalHistory
          .toString('utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .find((row) => row.role === 'user' && row.traceId === paused.id),
      ).toMatchObject({
        privateHistoryScope: `telegram:${OWNER_ID}`,
        tier: 2,
        content: expect.stringContaining(detail),
      });
      expect(
        status?.messages.some(
          (m) =>
            Array.isArray(m.content) && m.content.some((block) => block.type === 'input_audio'),
        ),
      ).toBe(false);
      expect(work()).toEqual(paused);
      expect(toolCalls()).toEqual(callsBeforeStatus);
      expect(sharedEvidence()).toEqual([]);

      tg.deliver({
        message: {
          message_id: 9204,
          date: Math.floor(Date.now() / 1000),
          chat: { id: -100_501, type: 'supergroup', title: 'fixture group' },
          from: { id: OWNER_ID, is_bot: false, first_name: 'Owner' },
          text: `@muffin_test_bot ${groupQuestion}`,
        },
      });
      await until(() => received('Gruppo verificato.'), 30_000);
      expect(inst.provider.main().at(-1)?.transcript).not.toContain(detail);
      expect(work()).toEqual(paused);

      granted = true;
      send('Riprendi');
      await until(() => received('Lavoro completato.'), 30_000);
      expect(work()).toMatchObject({
        id: paused.id,
        lease_index: paused.lease_index + 1,
        status: 'done',
      });
      await gw.stop();
      gw = undefined;

      const newOwner = OWNER_ID + 1;
      const rebound = await inst.muffin([
        'surface',
        'enable',
        'telegram',
        '--owner',
        String(newOwner),
      ]);
      expect(rebound.code, rebound.err).toBe(0);
      gw = await inst.gateway();
      await gw.waitFor(/telegram: connesso/, 20_000);
      tg.deliver(privateMessage({ id: newOwner }, reboundQuestion));
      await until(() => received('Pairing verificato.'), 30_000);
      expect(inst.provider.main().at(-1)?.transcript).not.toContain(detail);
      expect(sharedEvidence()).toEqual([]);
      expect(readFileSync(transcriptPath).subarray(0, originalHistory.length)).toEqual(
        originalHistory,
      );
      expect(readFileSync(original)).toEqual(voice);
    } finally {
      await gw?.stop();
      await inst.cleanup();
      await tg.close();
    }
  }, 180_000);
});
