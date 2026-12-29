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
