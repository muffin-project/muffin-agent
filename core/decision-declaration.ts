/**
 * The one structured-declaration machinery (#1329): a model verdict
 * declared on the first line (`TOKEN: action reason_code`), parsed and
 * stripped by code. Routine deviation (#1311), group intervention
 * (#1315) and anchor initiative (#1329) are three contracts over this
 * single mechanism — model judgment inside the turn, deterministic
 * enforcement outside it. No second copy of the strip/parse rules.
 */

/**
 * Remove every machinery line for `token`, wherever it sits. The
 * declaration is code's contract, never owner-facing text: a model that
 * emits it mid-message, twice, malformed, or where no judge armed it
 * must not leak it. Unconditional by design — callers on every delivery
 * path apply this, not only the happy parse.
 */
export function stripDecision(text: string, tokenName: string, actions: readonly string[]): string {
  // Markdown/case variants are still machinery: `**token:**`, `_token:_`,
  // `> Token:`, a backticked or bulleted line, decorations (`_*~`) after
  // the token, or the token trailing real text on the same line. Cut from
  // the token to end of line; a decoration-only prefix (`**`, `> -`) goes
  // with it, real text before the token stays. The lookbehind keeps an
  // identifier that merely contains the token owner-facing.
  const base = tokenName.replace(/_DECISION$/, '');
  const token = new RegExp(
    `(?<![A-Za-z0-9]_*)${base}[_-]DECISION[\\s*_~\`]*(?::|：|\\s+(?:${actions.join('|')})\\b)`,
    'i',
  );
  return text
    .split('\n')
    .flatMap((line) => {
      const match = token.exec(line);
      if (match === null) return [line];
      const prefix = line
        .slice(0, match.index)
        .trimEnd()
        .replace(/\s*[*_~`]+$/, '');
      return /[^\s*_~`>#+\-[\]()]/.test(prefix) ? [prefix] : [];
    })
    .join('\n')
    .trim();
}

/** Parse the structured first line. Anything else is not a declaration. */
export function parseDecision<A extends string, R extends string>(
  text: string,
  tokenName: string,
  actions: readonly A[],
  reasons: readonly R[],
): { action: A; reason: R; rest: string } | null {
  const match = new RegExp(
    `^\\s*${tokenName}:\\s*(${actions.join('|')})\\s+([a-z_]+)\\s*\\n?`,
  ).exec(text);
  if (match === null) return null;
  const reason = match[2] as R;
  if (!reasons.includes(reason)) return null;
  return {
    action: match[1] as A,
    reason,
    rest: stripDecision(text.slice(match[0].length), tokenName, actions),
  };
}

/** Every declaration token, for delivery paths that must leak none. */
const DECLARATIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['ROUTINE_DECISION', ['execute', 'adapt', 'skip']],
  ['GROUP_DECISION', ['speak', 'silence', 'move_private']],
  ['INITIATIVE_DECISION', ['share', 'silence']],
];

export function stripDecisionMachinery(text: string): string {
  return DECLARATIONS.reduce((out, [token, actions]) => stripDecision(out, token, actions), text);
}

/**
 * The one owner-feedback attribution window (#1329): routine and group
 * ledgers judge the most recent occurrence inside it. One constant, one
 * place — twin hardcoded windows drift apart silently.
 */
export const FEEDBACK_WINDOW_MS = 48 * 60 * 60 * 1000;
