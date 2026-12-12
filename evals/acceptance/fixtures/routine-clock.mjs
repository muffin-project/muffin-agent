// Anchor only the CLI child's wall clock. Timers, HTTP and the harness keep
// advancing normally. Every gateway boot can start at a different instant.
const WallClock = Date;
const offset = WallClock.parse(process.env.ROUTINE_NOW) - WallClock.now();
if (!Number.isFinite(offset)) throw new Error('Missing routine fixture instant');
globalThis.Date = class extends WallClock {
  constructor(...args) {
    super(...(args.length ? args : [WallClock.now() + offset]));
  }
  static now() {
    return WallClock.now() + offset;
  }
};
