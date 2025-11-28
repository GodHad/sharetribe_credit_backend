const Stripe = require('stripe');
const { stripeSecretKey, frontendURL } = require('../config');
const { query } = require('../db');
const walletService = require('./walletService');
const planService = require('./planService');

const stripeClient = Stripe(stripeSecretKey);

async function getActivePlanPurchaseForWallet(walletId) {
  const res = await query(
    `SELECT * FROM plan_purchases
       WHERE wallet_id = $1 AND status = 'active'
       ORDER BY started_at DESC
       LIMIT 1`,
    [walletId]
  );
  return res.rows[0] || null;
}

async function createCheckoutSessionForPlan(sharetribeUserId, planSlug) {
  const plan = await planService.getPlanBySlug(planSlug);
  const wallet = await walletService.ensureWallet(sharetribeUserId);

  let customerId = wallet.stripe_customer_id;

  if (!customerId) {
    const customer = await stripeClient.customers.create({
      metadata: { sharetribeUserId },
    });

    customerId = customer.id;
    await walletService.setStripeCustomerId(wallet.id, customerId);
  }

  const session = await stripeClient.checkout.sessions.create({
    mode: 'subscription',
    customer: customerId,
    line_items: [
      {
        price: plan.stripe_price_id,
        quantity: 1,
      },
    ],
    success_url: `${frontendURL}/pricing?success=true`,
    cancel_url: `${frontendURL}/pricing?cancel=true`,
    client_reference_id: sharetribeUserId,
  });

  return session;
}

async function changeSubscriptionPlan(sharetribeUserId, newPlanSlug) {
  const wallet = await walletService.ensureWallet(sharetribeUserId);
  const active = await getActivePlanPurchaseForWallet(wallet.id);
  console.log(active, 'active wallet')

  if (!active || !active.stripe_subscription_id) {
    throw new Error('No active subscription to change');
  }

  const newPlan = await planService.getPlanBySlug(newPlanSlug);

  const subscription = await stripeClient.subscriptions.retrieve(
    active.stripe_subscription_id
  );

  const currentItem = subscription.items.data[0];
  if (!currentItem) {
    throw new Error('Subscription has no items');
  }

  const updated = await stripeClient.subscriptions.update(subscription.id, {
    cancel_at_period_end: false,
    proration_behavior: 'always_invoice',
    items: [
      {
        id: currentItem.id,
        price: newPlan.stripe_price_id,
      },
    ],
  });

  await query(
    `UPDATE plan_purchases
       SET plan_id = $2,
           price_cents = $3,
           updated_at = NOW()
     WHERE id = $1`,
    [active.id, newPlan.id, newPlan.price_cents]
  );

  return updated;
}

async function cancelSubscriptionForWallet(sharetribeUserId) {
  const wallet = await walletService.ensureWallet(sharetribeUserId);
  const active = await getActivePlanPurchaseForWallet(wallet.id);

  if (!active || !active.stripe_subscription_id) {
    return null;
  }

  const canceled = await stripeClient.subscriptions.cancel(
    active.stripe_subscription_id
  );

  await query(
    `UPDATE plan_purchases
       SET status = 'canceled',
           ends_at = NOW(),
           updated_at = NOW()
     WHERE id = $1`,
    [active.id]
  );

  return canceled;
}

async function handleInvoicePaymentSucceeded(invoice) {
  const customerId = invoice.customer;
  const subscriptionId = invoice.parent?.subscription_details?.subscription || invoice.subscription;
  const stripeInvoiceId = invoice.id;

  const amountPaid = invoice.amount_paid ?? invoice.total ?? 0;
  if (!amountPaid || amountPaid <= 0) {
    console.log(
      `Invoice ${stripeInvoiceId} has zero amount (${amountPaid}); skipping credit grant`
    );
    return;
  }

  const wallet = await walletService.getWalletStripeCustomer(customerId);
  if (!wallet) {
    console.warn('No wallet found for Stripe customer', customerId);
    return;
  }

  const lines = invoice.lines && invoice.lines.data;
  if (!lines || lines.length === 0) {
    console.warn('Invoice has no line items', stripeInvoiceId);
    return;
  }

  const line = lines[0];

  let priceId = null;

  if (line.price && line.price.id) {
    priceId = line.price.id;
  }

  if (!priceId && line.plan && line.plan.id) {
    priceId = line.plan.id;
  }

  if (
    !priceId &&
    line.pricing &&
    line.pricing.price_details &&
    line.pricing.price_details.price
  ) {
    priceId = line.pricing.price_details.price;
  }

  if (!priceId) {
    console.error(
      'Could not determine priceId from invoice line',
      stripeInvoiceId,
      JSON.stringify(line)
    );
    return;
  }

  const plan = await planService.getPlanByPriceId(priceId);

  const existing = await query(
    `SELECT * FROM plan_purchases
       WHERE wallet_id = $1 AND stripe_subscription_id = $2`,
    [wallet.id, subscriptionId]
  );

  const creditsAmount = plan.credits_amount;
  let planPurchase;

  if (existing.rows.length === 0) {
    const res = await query(
      `INSERT INTO plan_purchases
        (wallet_id, plan_id, price_cents, credits_granted, stripe_subscription_id, stripe_invoice_id, status, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', NOW())
       RETURNING *`,
      [
        wallet.id,
        plan.id,
        plan.price_cents,
        creditsAmount,
        subscriptionId,
        stripeInvoiceId,
      ]
    );
    planPurchase = res.rows[0];
  } else {
    const res = await query(
      `UPDATE plan_purchases
         SET price_cents = $2,
             credits_granted = $3,
             stripe_invoice_id = $4,
             status = 'active',
             updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        existing.rows[0].id,
        plan.price_cents,
        creditsAmount,
        stripeInvoiceId,
      ]
    );
    planPurchase = res.rows[0];
  }

  const existingTx = await query(
    `SELECT id FROM credit_transactions
       WHERE wallet_id = $1
         AND stripe_invoice_id = $2
         AND type = 'subscription_grant'`,
    [wallet.id, stripeInvoiceId]
  );

  if (existingTx.rows.length > 0) {
    console.log(
      `Invoice ${stripeInvoiceId} already processed for wallet ${wallet.id}; skipping duplicate grant`
    );
    return;
  }

  await walletService.addTransaction({
    walletId: wallet.id,
    planPurchaseId: planPurchase.id,
    amountCents: creditsAmount,
    direction: 'credit',
    type: 'subscription_grant',
    reason: `Subscription ${plan.slug} invoice ${stripeInvoiceId}`,
    stripeInvoiceId,
  });

  console.log(
    `Granted ${creditsAmount} credits to wallet ${wallet.id} for invoice ${stripeInvoiceId}`
  );
}

async function handleSubscriptionUpdated(subscription) {
  const subscriptionId = subscription.id;
  const status = subscription.status;

  if (
    status !== 'canceled' &&
    status !== 'incomplete_expired' &&
    status !== 'unpaid'
  ) {
    return;
  }

  const res = await query(
    `SELECT * FROM plan_purchases WHERE stripe_subscription_id = $1`,
    [subscriptionId]
  );
  if (res.rows.length === 0) return;

  const planPurchase = res.rows[0];

  await query(
    `UPDATE plan_purchases
       SET status = 'canceled',
           ends_at = NOW(),
           updated_at = NOW()
     WHERE id = $1`,
    [planPurchase.id]
  );

  console.log(
    `Subscription ${subscriptionId} canceled (credits kept) for wallet ${planPurchase.wallet_id}`
  );
}

async function createBillingPortalSession(sharetribeUserId) {
  const wallet = await walletService.ensureWallet(sharetribeUserId);

  if (!wallet.stripe_customer_id) {
    const err = new Error('No Stripe customer found for this wallet');
    err.code = 'NO_STRIPE_CUSTOMER';
    throw err;
  }

  const session = await stripeClient.billingPortal.sessions.create({
    customer: wallet.stripe_customer_id,
    return_url: `${frontendURL}/pricing?portal_return=true`,
  });

  return session;
}

module.exports = {
  createCheckoutSessionForPlan,
  handleInvoicePaymentSucceeded,
  handleSubscriptionUpdated,
  changeSubscriptionPlan,
  cancelSubscriptionForWallet,
  createBillingPortalSession
};
