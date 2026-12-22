import { existsSync } from 'node:fs';

// Anchor only the CLI child's wall clock. Timers, HTTP and the harness keep
// advancing normally. Every gateway boot can start at a different instant.
const WallClock = Date;
const offset = WallClock.parse(process.env.ROUTINE_NOW) - WallClock.now();
if (!Number.isFinite(offset)) throw new Error('Missing routine fixture instant');
const step = process.env.ROUTINE_NEXT_MINUTE;
const now = () => WallClock.now() + offset + (step && existsSync(step) ? 60_000 : 0);
globalThis.Date = class extends WallClock {
  constructor(...args) {
    super(...(args.length ? args : [now()]));
  }
  static now() {
    return now();
  }
};
