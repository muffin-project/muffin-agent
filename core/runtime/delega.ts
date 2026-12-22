import type Database from 'better-sqlite3';

/** Historical Work and job values (#740). Never consulted to authorize an action. */
export type DelegationMode = 'manual' | 'auto' | 'yolo';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS delegation_modes (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  turn_id TEXT NOT NULL,
  mode    TEXT NOT NULL CHECK (mode IN ('manual','auto','yolo')),
  set_by  TEXT NOT NULL,
  set_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delegation_modes_turn ON delegation_modes(turn_id, id);
`;

/** Una riga della storia: `delegation_mode_changed`, durevole e ispezionabile. */
export type DelegationChange = {
  mode: DelegationMode;
  setBy: string;
  setAt: string;
};

export class Delega {
  private readonly modeStmt: Database.Statement;
  private readonly sinceStmt: Database.Statement;

  constructor(private readonly db: Database.Database) {
    db.exec(SCHEMA);
    this.modeStmt = db.prepare(
      `SELECT mode FROM delegation_modes WHERE turn_id = ? ORDER BY id DESC LIMIT 1`,
    );
    this.sinceStmt = db.prepare(
      `SELECT set_at FROM delegation_modes WHERE turn_id = ? ORDER BY id DESC LIMIT 1`,
    );
  }

  /** Last recorded value, including legacy rows. */
  modo(turnId: string): DelegationMode {
    const row = this.modeStmt.get(turnId) as { mode: string } | undefined;
    return row?.mode === 'auto' || row?.mode === 'yolo' ? row.mode : 'manual';
  }

  /** Timestamp of the last recorded change. */
  da(turnId: string): string | null {
    const row = this.sinceStmt.get(turnId) as { set_at: string } | undefined;
    return row?.set_at ?? null;
  }

  /** Append history without rewriting earlier choices. */
  metti(turnId: string, mode: DelegationMode, setBy: string, at: Date = new Date()): void {
    this.db
      .prepare(`INSERT INTO delegation_modes (turn_id, mode, set_by, set_at) VALUES (?, ?, ?, ?)`)
      .run(turnId, mode, setBy, at.toISOString());
  }
}
