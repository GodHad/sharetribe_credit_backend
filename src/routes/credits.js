const express = require('express');
const router = express.Router();
const walletService = require('../services/walletService');
const stripeService = require('../services/stripeService');
const { query } = require('../db'); // ⬅️ for subscription info

function getSharetribeUserId(req) {
  return (
    req.header('x-sharetribe-user-id') ||
    req.query.sharetribeUserId ||
    (req.body && req.body.sharetribeUserId)
  );
}

// GET /api/credits/me
router.get('/me', async (req, res) => {
  try {
    const sharetribeUserId = getSharetribeUserId(req);
    if (!sharetribeUserId) {
      return res.status(400).json({ error: 'Missing SharetribeUserId' });
    }

    const wallet = await walletService.ensureWallet(sharetribeUserId);
    const balance = await walletService.getBalance(wallet.id);

    res.json({
      sharetribeUserId,
      balanceCents: balance,
      balance: balance / 100,
      currency: wallet.currency,
    });
  } catch (err) {
    console.error('Get /credits/me error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/credits/history
router.get('/history', async (req, res) => {
  try {
    const sharetribeUserId = getSharetribeUserId(req);
    if (!sharetribeUserId) {
      return res.status(400).json({ error: 'Missing sharetribeUserId' });
    }
    const wallet = await walletService.ensureWallet(sharetribeUserId);
    const rawHistory = await walletService.getHistory(wallet.id);

    const history = rawHistory.filter(tx => tx.type !== 'expiration');

    res.json({ history });
  } catch (err) {
    console.error('Get /credits/history error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// NEW: GET /api/credits/subscription
router.get('/subscription', async (req, res) => {
  try {
    const sharetribeUserId = getSharetribeUserId(req);
    if (!sharetribeUserId) {
      return res.status(400).json({ error: 'Missing sharetribeUserId' });
    }

    const wallet = await walletService.ensureWallet(sharetribeUserId);

    const result = await query(
      `SELECT pp.id,
              pp.status,
              pp.stripe_subscription_id,
              pp.started_at,
              pp.updated_at,
              p.slug AS plan_slug
       FROM plan_purchases pp
       JOIN credit_plans p ON pp.plan_id = p.id
       WHERE pp.wallet_id = $1
       ORDER BY pp.started_at DESC
       LIMIT 1`,
      [wallet.id]
    );

    if (result.rows.length === 0) {
      return res.json({ active: false });
    }

    const row = result.rows[0];

    res.json({
      active: row.status === 'active',
      status: row.status,
      planSlug: row.plan_slug,
      subscriptionId: row.stripe_subscription_id,
    });
  } catch (err) {
    console.error('Get /credits/subscription error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/credits/purchase
router.post('/purchase', async (req, res) => {
  try {
    const { sharetribeUserId, planSlug } = req.body;
    if (!sharetribeUserId || !planSlug) {
      return res
        .status(400)
        .json({ error: 'Missing sharetribeUserId or planSlug' });
    }
    const session = await stripeService.createCheckoutSessionForPlan(
      sharetribeUserId,
      planSlug
    );
    res.json({ checkoutSessionId: session.id, url: session.url });
  } catch (err) {
    console.error('POST /credits/purchase error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// NEW: POST /api/credits/change-plan
router.post('/change-plan', async (req, res) => {
  try {
    const { sharetribeUserId, planSlug } = req.body;

    if (!sharetribeUserId || !planSlug) {
      return res
        .status(400)
        .json({ error: 'Missing sharetribeUserId or planSlug' });
    }

    const wallet = await walletService.ensureWallet(sharetribeUserId);
    const activeResult = await query(
      `SELECT * FROM plan_purchases
         WHERE wallet_id = $1 AND status = 'active'
         ORDER BY started_at DESC
         LIMIT 1`,
      [wallet.id]
    );

    if (activeResult.rows.length === 0) {
      return res
        .status(400)
        .json({ error: 'You do not have an active subscription yet.' });
    }

    await stripeService.cancelSubscriptionForWallet(sharetribeUserId);

    const session = await stripeService.createCheckoutSessionForPlan(
      sharetribeUserId,
      planSlug
    );

    return res.json({ checkoutSessionId: session.id, url: session.url });
  } catch (err) {
    console.error('POST /credits/change-plan error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/credits/use-for-booking
router.post('/use-for-booking', async (req, res) => {
  try {
    const { sharetribeUserId, bookingId, creditsToUseCents } = req.body;
    if (!sharetribeUserId || !bookingId || !creditsToUseCents) {
      return res
        .status(400)
        .json({
          error:
            'Missing sharetribeUserId, bookingId, or creditsToUseCents',
        });
    }
    const wallet = await walletService.ensureWallet(sharetribeUserId);
    const newBalance = await walletService.useCreditsForBooking(
      wallet.id,
      Number(creditsToUseCents),
      bookingId
    );

    res.json({
      balanceCents: newBalance,
      balance: newBalance / 100,
    });
  } catch (err) {
    if (err.code == 'INSUFFICIENT_CREDITS') {
      return res.status(400).json({ error: 'Insufficient credits' });
    }
    console.error('POST /credits/use-for-booking error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/credits/booking-finalize
router.post('/booking-finalize', async (req, res) => {
  try {
    const { sharetribeUserId, bookingId, decision } = req.body;
    if (!sharetribeUserId || !bookingId || !decision) {
      return res
        .status(400)
        .json({ error: 'Missing sharetribeUserId, bookingId, or decision' });
    }
    if (!['accepted', 'declined'].includes(decision)) {
      return res.status(400).json({ error: 'Invalid decision' });
    }

    const wallet = await walletService.ensureWallet(sharetribeUserId);
    const newBalance = await walletService.finalizeBookingCredits(
      wallet.id,
      bookingId,
      decision
    );

    res.json({
      balanceCents: newBalance,
      balance: newBalance / 100,
    });
  } catch (err) {
    console.error('POST /credits/booking-finalize error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/credits/cancel-subscription
router.post('/cancel-subscription', async (req, res) => {
  try {
    const sharetribeUserId =
      getSharetribeUserId(req) || (req.body && req.body.sharetribeUserId);

    if (!sharetribeUserId) {
      return res.status(400).json({ error: 'Missing sharetribeUserId' });
    }

    await stripeService.cancelSubscriptionForWallet(sharetribeUserId);

    return res.json({ ok: true });
  } catch (err) {
    console.error('POST /credits/cancel-subscription error', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

module.exports = router;
