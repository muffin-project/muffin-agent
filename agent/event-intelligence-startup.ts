/**
 * Process-startup refusal for a populated Event Intelligence 0.11 home.
 *
 * This module does not import the SDK. Production entry points can recognize
 * the refusal without loading recovery code on a healthy boot.
 */

export const EVENT_INTELLIGENCE_LEGACY_STARTUP_REFUSED =
  'EVENT_INTELLIGENCE_LEGACY_STARTUP_REFUSED';

export class EventIntelligenceLegacyStartupRefused extends Error {
  readonly code = EVENT_INTELLIGENCE_LEGACY_STARTUP_REFUSED;
  readonly action = 'ABORT_AND_KEEP_OLD_RUNTIME' as const;
  readonly safeToResumeOrDeploy = false as const;
  /** True only when read-only diagnosis reported that it changed the directory. */
  readonly sourceMutatedByDiagnosis: boolean;

  constructor(message: string, options: { cause?: unknown; sourceMutatedByDiagnosis: boolean }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'EventIntelligenceLegacyStartupRefused';
    this.sourceMutatedByDiagnosis = options.sourceMutatedByDiagnosis;
  }
}

export function isEventIntelligenceLegacyStartupRefusal(
  error: unknown,
): error is EventIntelligenceLegacyStartupRefused {
  return (
    error instanceof EventIntelligenceLegacyStartupRefused ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === EVENT_INTELLIGENCE_LEGACY_STARTUP_REFUSED)
  );
}
