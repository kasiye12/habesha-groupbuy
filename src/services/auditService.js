const crypto = require('crypto');
const { pool } = require('../db/pool');

async function logAudit(
  { actorId = null, actorRole = 'system', action, entityType, entityId = null, transactionId = null, ipAddress = null, details = {} },
  conn = pool
) {
  await conn.query(
    `INSERT INTO audit_logs (actor_id, actor_role, action, entity_type, entity_id, transaction_id, ip_address, details_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      actorId,
      actorRole,
      action,
      entityType,
      entityId !== null && entityId !== undefined ? String(entityId) : null,
      transactionId || null,
      ipAddress || null,
      JSON.stringify(details || {}),
    ]
  );
}

/**
 * Append-only double-entry journal posting.
 * Strictly enforces SUM(DEBIT) == SUM(CREDIT) to the cent.
 */
async function postJournalEntry(conn, { orderId = null, description, referenceType, referenceId = null, createdBy = null, lines }) {
  if (!Array.isArray(lines) || lines.length < 2) {
    throw new Error('Double-entry journal requires at least 2 lines.');
  }

  let debitCents = 0;
  let creditCents = 0;
  for (const line of lines) {
    const cents = Math.round(Number(line.amount) * 100);
    if (cents < 0) throw new Error('Ledger line amount must be non-negative.');
    if (cents === 0) continue;
    if (line.type === 'DEBIT') debitCents += cents;
    else if (line.type === 'CREDIT') creditCents += cents;
    else throw new Error(`Invalid ledger entry type: ${line.type}`);
  }

  if (debitCents === 0 || debitCents !== creditCents) {
    throw new Error(`Unbalanced ledger journal! Debits=${debitCents}c, Credits=${creditCents}c`);
  }

  const entryGroupUuid = crypto.randomUUID();
  for (const line of lines) {
    const amt = Math.round(Number(line.amount) * 100) / 100;
    if (amt <= 0) continue;
    await conn.query(
      `INSERT INTO ledger_entries
       (entry_group_uuid, order_id, account_code, entry_type, amount, currency, description, reference_type, reference_id, created_by)
       VALUES (?, ?, ?, ?, ?, 'ETB', ?, ?, ?, ?)`,
      [entryGroupUuid, orderId, line.account, line.type, amt, description, referenceType, referenceId, createdBy]
    );
  }
  return entryGroupUuid;
}

module.exports = { logAudit, postJournalEntry };
