/**
 * The one-tap connect contract shared by Calendar (C9) and the auth
 * reconnect cards (#1342): a prepared, owner-DM-bound consent flow.
 * Preparation is local only — no provider call, no browser, no egress
 * change — until the owner taps. Every outcome is a plain-words chat
 * text; no outcome carries a secret, an email, an authorize URL or a
 * terminal remedy. The service catalog (`catalog.ts`) is not extended
 * by auth providers: they are logins, not service connections.
 */

export type ConnectProvider = 'calendar' | 'chatgpt' | 'xai';

export type ConnectOutcome =
  | { state: 'connected'; text: string }
  | { state: 'failed'; kind: string; text: string };

export type PreparedConnect<Outcome extends ConnectOutcome = ConnectOutcome> = {
  provider: ConnectProvider;
  /** True while the card state this connect was prepared from still holds. */
  current(): boolean;
  /**
   * Run the one flow. `browserOpened` fires when the provider's consent
   * screen is on the host browser. `stillAuthorized` rechecks the
   * owner-DM actor immediately before anything is exchanged or saved.
   * A second run, from any prepared ticket for the same Home, never
   * starts a second consent flow.
   */
  run(
    signal: AbortSignal,
    browserOpened: () => void,
    stillAuthorized?: () => boolean,
  ): Promise<Outcome>;
};

/** One consent flow per Home, across every provider, ticket and card. */
const runningHomes = new Set<string>();

/**
 * Claim the Home's single consent slot. Returns the release, or null
 * when a consent flow (any provider) is already running for this Home.
 */
export function claimConsentFlow(home: string): (() => void) | null {
  if (runningHomes.has(home)) return null;
  runningHomes.add(home);
  return () => {
    runningHomes.delete(home);
  };
}
