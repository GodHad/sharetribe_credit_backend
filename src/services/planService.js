const { query } = require('../db');

async function getPlanBySlug(slug) {
  const res = await query(
    'SELECT * FROM credit_plans WHERE slug = $1 AND is_active = TRUE',
    [slug]
  );
  if (res.rows.length === 0) {
    throw new Error(`Plan not found or inactive: ${slug}`);
  }
  return res.rows[0];
}

async function getPlanByPriceId(priceId) {
  const res = await query(
    'SELECT * FROM credit_plans WHERE stripe_price_id = $1 AND is_active = TRUE',
    [priceId]
  );
  if (res.rows.length === 0) {
    throw new Error('Plan not found or inactive');
  }
  return res.rows[0];
}

async function getActivePlanForWallet(walletId) {
  const res = await query(
    `
    SELECT cp.slug
    FROM plan_purchases pp
    JOIN credit_plans cp ON cp.id = pp.plan_id
    WHERE pp.wallet_id = $1
      AND pp.status = 'active'
    ORDER BY pp.started_at DESC
    LIMIT 1
    `,
    [walletId]
  );
  return res.rows[0] || null;
}

module.exports = {
  getPlanBySlug,
  getPlanByPriceId,
  getActivePlanForWallet
};
