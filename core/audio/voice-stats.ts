import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { VoiceStageTimings } from './trascrivi.js';

/**
 * The last voice note, measured — never its content.
 *
 * One small record in the home (`voice-last.json`), overwritten per note:
 * when, which branch, how long each stage took, declared duration. No
 * transcript, no audio path, no sender. It exists so `muffin doctor` can
 * answer "did the last voice note work, and where did the time go" with
 * numbers instead of impressions, and so the deadline/model choices can be
 * retuned from evidence. Best-effort both ways: recording must never break
 * a voice note, and a corrupt record reads as no record.
 */
export type VoiceOutcomeRecord = {
  at: string;
  outcome: 'direct' | 'local' | 'failed';
  durationSeconds?: number;
  timings: VoiceStageTimings;
};

export function voiceStatsPath(home: string): string {
  return join(home, 'voice-last.json');
}

export function recordVoiceOutcome(home: string, record: VoiceOutcomeRecord): void {
  try {
    const path = voiceStatsPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const part = `${path}.part`;
    writeFileSync(part, `${JSON.stringify(record)}\n`);
    renameSync(part, path);
  } catch {
    // Measurement is never worth losing the note over.
  }
}

export function readVoiceOutcome(home: string): VoiceOutcomeRecord | null {
  try {
    const path = voiceStatsPath(home);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<VoiceOutcomeRecord>;
    if (
      typeof parsed.at !== 'string' ||
      (parsed.outcome !== 'direct' && parsed.outcome !== 'local' && parsed.outcome !== 'failed') ||
      typeof parsed.timings !== 'object' ||
      parsed.timings === null
    )
      return null;
    const timings: VoiceStageTimings = {};
    for (const key of ['probeMs', 'ffmpegMs', 'whisperMs', 'totalMs'] as const) {
      const value = parsed.timings[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) timings[key] = value;
    }
    return {
      at: parsed.at,
      outcome: parsed.outcome,
      ...(typeof parsed.durationSeconds === 'number' && parsed.durationSeconds > 0
        ? { durationSeconds: parsed.durationSeconds }
        : {}),
      timings,
    };
  } catch {
    return null;
  }
}

/** One honest line for doctor: when, branch, total and stage split. */
export function describeVoiceOutcome(record: VoiceOutcomeRecord): string {
  const branch =
    record.outcome === 'direct'
      ? 'inviato al modello'
      : record.outcome === 'local'
        ? 'trascritto in casa'
        : 'NON capito';
  const stages = (
    [
      ['sonda', record.timings.probeMs],
      ['ffmpeg', record.timings.ffmpegMs],
      ['whisper', record.timings.whisperMs],
    ] as const
  )
    .flatMap(([name, ms]) => (ms === undefined ? [] : [`${name} ${Math.round(ms)}ms`]))
    .join(' · ');
  const total =
    record.timings.totalMs === undefined
      ? ''
      : ` in ${(record.timings.totalMs / 1000).toFixed(1)}s`;
  const duration =
    record.durationSeconds === undefined ? '' : `, nota di ${record.durationSeconds}s`;
  return `ultimo vocale ${record.at}: ${branch}${total}${duration}${stages === '' ? '' : ` (${stages})`}`;
}

/**
 * The last voice **out**, measured — never its content (#1319).
 *
 * Mirror of the inbound record above: when, which trigger, how many
 * characters were spoken (a count, never the text), stage timings
 * (synthesis, transcode, upload). One small record overwritten per
 * attempt, so `muffin doctor` can answer "did the last spoken reply
 * work, and where did the time go" — and so the mirror default can be
 * judged from evidence (L3), not impressions.
 */
export type VoiceOutTimings = {
  piperMs?: number;
  ffmpegMs?: number;
  uploadMs?: number;
  totalMs?: number;
};

export type VoiceOutOutcomeRecord = {
  at: string;
  outcome: 'sent' | 'failed' | 'too-long';
  trigger: 'specchio' | 'richiesta';
  chars: number;
  timings: VoiceOutTimings;
};

export function voiceOutStatsPath(home: string): string {
  return join(home, 'voice-out-last.json');
}

export function recordVoiceOutOutcome(home: string, record: VoiceOutOutcomeRecord): void {
  try {
    const path = voiceOutStatsPath(home);
    mkdirSync(dirname(path), { recursive: true });
    const part = `${path}.part`;
    writeFileSync(part, `${JSON.stringify(record)}\n`);
    renameSync(part, path);
  } catch {
    // Measurement is never worth losing the reply over.
  }
}

export function readVoiceOutOutcome(home: string): VoiceOutOutcomeRecord | null {
  try {
    const path = voiceOutStatsPath(home);
    if (!existsSync(path)) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<VoiceOutOutcomeRecord>;
    if (
      typeof parsed.at !== 'string' ||
      (parsed.outcome !== 'sent' && parsed.outcome !== 'failed' && parsed.outcome !== 'too-long') ||
      (parsed.trigger !== 'specchio' && parsed.trigger !== 'richiesta') ||
      typeof parsed.chars !== 'number' ||
      !Number.isFinite(parsed.chars) ||
      parsed.chars < 0 ||
      typeof parsed.timings !== 'object' ||
      parsed.timings === null
    )
      return null;
    const timings: VoiceOutTimings = {};
    for (const key of ['piperMs', 'ffmpegMs', 'uploadMs', 'totalMs'] as const) {
      const value = parsed.timings[key];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) timings[key] = value;
    }
    return {
      at: parsed.at,
      outcome: parsed.outcome,
      trigger: parsed.trigger,
      chars: parsed.chars,
      timings,
    };
  } catch {
    return null;
  }
}

/** One honest line for doctor: when, trigger, outcome and stage split. */
export function describeVoiceOutOutcome(record: VoiceOutOutcomeRecord): string {
  const esito =
    record.outcome === 'sent'
      ? 'bolla vocale inviata'
      : record.outcome === 'too-long'
        ? 'risposta troppo lunga per la voce, solo testo'
        : 'voce NON riuscita, solo testo';
  const stages = (
    [
      ['piper', record.timings.piperMs],
      ['ffmpeg', record.timings.ffmpegMs],
      ['upload', record.timings.uploadMs],
    ] as const
  )
    .flatMap(([name, ms]) => (ms === undefined ? [] : [`${name} ${Math.round(ms)}ms`]))
    .join(' · ');
  const total =
    record.timings.totalMs === undefined
      ? ''
      : ` in ${(record.timings.totalMs / 1000).toFixed(1)}s`;
  return `ultima voce in uscita ${record.at}: ${esito} (${record.trigger}, ${record.chars} caratteri)${total}${stages === '' ? '' : ` (${stages})`}`;
}
