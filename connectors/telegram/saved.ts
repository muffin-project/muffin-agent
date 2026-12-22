import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { isContinuationAsk } from '../../agent/loop/continuation.js';
import { openingPrivateHistoryAdmission } from '../../agent/loop/private-history.js';
import { providerMessages } from '../../agent/loop/provider-checkpoint.js';
import { isActivityId } from '../../core/activity/snapshot.js';
import {
  isOwnerActivityAutonomous,
  OWNER_ACTIVITY_RECOVERABLE_REASONS,
} from '../../core/turns/activity-allowance.js';
import type { TurnRecord, TurnStore } from '../../core/turns/store.js';

type Reply = { receipt: string; text: string };
const unavailable = {
  receipt: 'unavailable',
  text: 'Operazione non disponibile. Chiedimi «Cosa posso archiviare?» o «Cosa posso ripristinare?».',
};
const instruction = 'Rispondi a questo messaggio con «conferma».';

function blocked(db: Database.Database, turns: TurnStore, t: TurnRecord): string | null {
  const r = t.continuableReason;
  if (
    t.status !== 'continuable' ||
    t.outcome !== null ||
    t.claimToken !== null ||
    t.claimedBy !== null ||
    t.waitFor !== null ||
    t.wakeAt !== null ||
    !t.counters.contextBuilt ||
    !r ||
    r.lease !== t.leaseIndex ||
    !Number.isFinite(Date.parse(r.at))
  )
    return 'Lavoro attivo o senza una pausa verificata.';
  const a = t.counters.activityAllowance;
  if (
    r.class === 'activity_budget'
      ? !a || (a.modelCallsUsed < a.maxModelCalls && a.toolCallsUsed < a.maxToolCalls)
      : !OWNER_ACTIVITY_RECOVERABLE_REASONS.some((c) => c === r.class) ||
        isOwnerActivityAutonomous(t)
  )
    return 'Ripresa automatica o pausa non idonea.';
  if (
    db
      .prepare(
        'SELECT 1 FROM approvals WHERE turn_id=? AND (telegram_question_pending!=0 OR (withdrawn_at IS NULL AND consumed_at IS NULL)) LIMIT 1',
      )
      .get(t.id)
  )
    return 'Approvazione ancora aperta.';
  if (turns.uncertainCalls(t.id).length) return 'Effetto non verificato.';
  // Lease close snapshots precede transport. Automatic retries can leave
  // 'pending' on lease zero without any send. Require a sent final Work,
  // a native send on the current lease and certainty for every actual part.
  if (
    t.delivery !== 'sent' ||
    !db
      .prepare(`SELECT 1 FROM turn_leases l WHERE turn_id=@id AND lease_index=@lease AND outcome=@reason
 AND NOT EXISTS (SELECT 1 FROM turn_leases WHERE turn_id=@id AND (julianday(ended_at) IS NULL OR lease_index>@lease OR delivery NOT IN ('pending','sent')))
 AND EXISTS (SELECT 1 FROM telegram_delivery_parts WHERE turn_id=@id AND lease_index=@lease AND operation='send')
 AND NOT EXISTS (SELECT 1 FROM telegram_delivery_parts WHERE turn_id=@id AND (status!='sent' OR thread_id IS NOT NULL OR chat_id IS NOT @chat OR COALESCE(telegram_message_id,0)<=0))`)
      .get({ id: t.id, lease: t.leaseIndex, reason: r.class, chat: t.replyTo?.chatId })
  )
    return 'Chiusura o consegna non verificata.';
  return null;
}

export function savedReply(
  db: Database.Database,
  turns: TurnStore,
  chat: number,
  input: string,
  quote: number | undefined,
  authorize: (t: TurnRecord) => boolean,
): Reply | null {
  const line = input.trim();
  if (
    quote !== undefined &&
    isContinuationAsk(line) &&
    db
      .prepare(
        `SELECT 1 FROM telegram_delivery_parts p JOIN turn_visibility v ON v.turn_id=p.turn_id AND v.lease_index=p.lease_index WHERE p.chat_id=? AND p.telegram_message_id=? AND p.thread_id IS NULL AND p.status='sent' AND p.operation='send' LIMIT 1`,
      )
      .get(chat, quote)
  )
    return { receipt: 'retired', text: 'Invito non più valido. Consulta il lavoro con /stato ID.' };
  const list = /^(?:che )?cosa posso (archiviare|ripristinare)\??$/i.exec(line);
  const select = /^(archivia|ripristina)\s+([\w-]+)$/i.exec(line);
  const confirm = quote !== undefined && /^conferma$/i.test(line);
  if (!list && !select && !confirm)
    return /^(archivia|ripristina)\s+[\w-]{12,}[,;\s]/i.test(line) ? unavailable : null;
  const inspect = (id: string) => {
    if (!isActivityId(id)) return null;
    const t = turns.get(id);
    if (!t || t.sessionId !== 'owner' || t.projectSelection !== undefined || !authorize(t))
      return null;
    const messages = providerMessages(t);
    if (
      openingPrivateHistoryAdmission(messages) !== `telegram:${chat}` ||
      messages.find((m) => m.role === 'user' && (m.origin === 'owner' || m.origin === 'external'))
        ?.origin !== 'owner'
    )
      return null;
    const reason = blocked(db, turns, t);
    if (reason) return { reason };
    const latest = db
      .prepare(
        'SELECT action,seq FROM turn_visibility WHERE turn_id=? AND lease_index=? ORDER BY seq DESC LIMIT 1',
      )
      .get(id, t.leaseIndex) as { action: string; seq: number } | undefined;
    const archived = latest?.action === 'archive';
    const revision = createHash('sha256')
      .update(
        JSON.stringify([id, t.leaseIndex, t.updatedAt, t.continuableReason, latest?.seq ?? 0]),
      )
      .digest('hex');
    return {
      reason: null,
      archived,
      lease: t.leaseIndex,
      date: t.updatedAt.slice(0, 10),
      receipt: `${archived ? 'restore' : 'archive'} ${id} ${revision}`,
    };
  };
  const tx = db.transaction((): Reply | null => {
    if (list) {
      const archived = list[1]?.toLowerCase() === 'ripristinare';
      const entries: string[] = [];
      const rows = db
        .prepare(
          `SELECT id FROM turns WHERE surface='telegram' AND tenant='host' AND session_id='owner' AND status='continuable' AND job_id IS NULL AND project_selection IS NULL ORDER BY updated_at DESC,id`,
        )
        .iterate() as Iterable<{ id: string }>;
      for (const { id } of rows) {
        const item = inspect(id);
        if (item?.reason === null && item.archived === archived)
          entries.push(`• ${id} · ${item.date}`);
        if (entries.length === 10) break;
      }
      return {
        receipt: 'overview',
        text: entries.length
          ? [
              ...entries,
              `Per i dettagli usa /stato ID. Scrivi «${archived ? 'ripristina' : 'archivia'} ID» con un solo ID completo.`,
            ].join('\n')
          : 'Nessun lavoro disponibile.',
      };
    }
    if (select) {
      const id = select[2] ?? '';
      const item = inspect(id);
      if (!item) return unavailable;
      if (item.reason !== null) return { receipt: 'blocked', text: item.reason };
      if (item.archived !== (select[1]?.toLowerCase() === 'ripristina')) return unavailable;
      return {
        receipt: item.receipt,
        text:
          (item.archived
            ? `Ripristinare ${id} del ${item.date} senza farlo ripartire?`
            : `Archiviare ${id} del ${item.date}? Sparirà da /stato e da «riprendi». Storia e ricevute restano disponibili.`) +
          '\n' +
          instruction,
      };
    }
    // Bind the operation to the native sent message, never to quoted words.
    const parts = db
      .prepare(
        `SELECT html FROM telegram_delivery_parts WHERE chat_id=? AND telegram_message_id=? AND thread_id IS NULL AND status='sent' AND operation='send' AND turn_id GLOB 'saved-update:*' AND lease_index=0 AND part_index=0 LIMIT 2`,
      )
      .all(chat, quote) as { html: string }[];
    if (!parts.length) return null;
    const receipt = parts[0]?.html;
    if (!receipt || parts.length !== 1) return unavailable;
    const [action, id] = receipt.split(' ');
    if (!id) return unavailable;
    const item = inspect(id);
    if (item?.reason !== null || item.receipt !== receipt) return unavailable;
    db.prepare(
      'INSERT INTO turn_visibility(turn_id,lease_index,action,recorded_at) VALUES (?,?,?,?)',
    ).run(id, item.lease, action, new Date().toISOString());
    return {
      receipt: 'result',
      text: item.archived
        ? `Ripristinato ${id}. Il lavoro non è ripartito.`
        : `Archiviato ${id}. Usa /stato ${id} o «ripristina ${id}».`,
    };
  });
  return confirm ? tx.immediate() : tx();
}
