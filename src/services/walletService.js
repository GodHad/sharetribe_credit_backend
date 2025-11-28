const { query } = require('../db');

async function ensureWallet(sharetribeUserId) {
  const existing = await query(
    'SELECT * FROM credit_wallets WHERE sharetribe_user_id = $1',
    [sharetribeUserId]
  );
  if (existing.rows.length > 0) return existing.rows[0];

  const res = await query(
    `INSERT INTO credit_wallets (sharetribe_user_id, currency)
     VALUES ($1, 'USD')
     RETURNING *`,
    [sharetribeUserId]
  );
  return res.rows[0];
}

async function setStripeCustomerId(walletId, customerId) {
  await query(
    'UPDATE credit_wallets SET stripe_customer_id = $2 WHERE id = $1',
    [walletId, customerId]
  );
}

async function getWalletStripeCustomer(stripeCustomerId) {
  const res = await query(
    'SELECT * FROM credit_wallets WHERE stripe_customer_id = $1',
    [stripeCustomerId]
  );
  return res.rows[0] || null;
}

async function addTransaction({
  walletId,
  amountCents,
  direction,
  type,
  reason,
  planPurchaseId,
  sharetribeTransactionId,
  stripeInvoiceId,
  status = 'paid',
}) {
  const res = await query(
    `INSERT INTO credit_transactions
       (wallet_id,
        amount_cents,
        direction,
        type,
        reason,
        plan_purchase_id,
        sharetribe_transaction_id,
        stripe_invoice_id,
        status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
     RETURNING *`,
    [
      walletId,
      amountCents,
      direction,
      type,
      reason || null,
      planPurchaseId || null,
      sharetribeTransactionId || null,
      stripeInvoiceId || null,
      status,
    ]
  );
  return res.rows[0];
}

async function getBalance(walletId) {
  const res = await query(
    `SELECT COALESCE(
        SUM(
          CASE
            WHEN direction = 'credit' THEN amount_cents
            WHEN direction = 'debit'  THEN -amount_cents
            ELSE 0
          END
        ),
        0
      ) AS balance
     FROM credit_transactions
     WHERE wallet_id = $1
       AND status = 'paid'`,
    [walletId]
  );
  return Number(res.rows[0].balance) || 0;
}

async function getHistory(walletId) {
  const res = await query(
    `SELECT id,
            created_at,
            type,
            reason,
            amount_cents,
            direction,
            status,
            sharetribe_transaction_id,
            stripe_invoice_id
       FROM credit_transactions
      WHERE wallet_id = $1 AND status = 'paid'
      ORDER BY created_at DESC`,
    [walletId]
  );
  return res.rows;
}

async function useCreditsForBooking(walletId, amountCents, bookingId) {
  const paidBalance = await getBalance(walletId);

  const pendingRes = await query(
    `SELECT COALESCE(SUM(amount_cents),0) AS pending
       FROM credit_transactions
      WHERE wallet_id = $1
        AND type = 'booking_use'
        AND status = 'pending'`,
    [walletId]
  );
  const pending = Number(pendingRes.rows[0].pending) || 0;
  const available = paidBalance - pending;

  if (available < amountCents) {
    const err = new Error('Insufficient credits');
    err.code = 'INSUFFICIENT_CREDITS';
    throw err;
  }

  await addTransaction({
    walletId,
    amountCents,
    direction: 'debit',
    type: 'booking_use',
    reason: 'Booking credit usage',
    sharetribeTransactionId: bookingId,
    status: 'pending',
  });

  return paidBalance;
}

async function finalizeBookingCredits(walletId, bookingId, decision) {
  const res = await query(
    `SELECT *
       FROM credit_transactions
      WHERE wallet_id = $1
        AND type = 'booking_use'
        AND sharetribe_transaction_id = $2
        AND status = 'pending'
      ORDER BY created_at ASC
      LIMIT 1`,
    [walletId, bookingId]
  );

  if (res.rows.length === 0) {
    return await getBalance(walletId);
  }

  const tx = res.rows[0];

  if (decision === 'accepted') {
    await query(
      `UPDATE credit_transactions
          SET status = 'paid'
        WHERE id = $1`,
      [tx.id]
    );
  } else {
    await query(
      `UPDATE credit_transactions
          SET status = 'cancelled'
        WHERE id = $1`,
      [tx.id]
    );
  }

  const newBalance = await getBalance(walletId);
  return newBalance;
}

module.exports = {
  ensureWallet,
  setStripeCustomerId,
  getWalletStripeCustomer,
  addTransaction,
  getBalance,
  getHistory,
  useCreditsForBooking,
  finalizeBookingCredits,
};
