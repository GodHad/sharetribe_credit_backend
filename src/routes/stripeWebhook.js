const bodyParser = require('body-parser');
const Stripe = require('stripe');
const { stripeSecretKey, stripeWebhookSecret } = require('../config');
const stripeService = require('../services/stripeService');

const stripeClient = Stripe(stripeSecretKey);

// raw body for Stripe
const rawBodyParser = bodyParser.raw({ type: 'application/json' });

async function handler(req, res) {
  const sig = req.headers['stripe-signature'];

  let event;
  try {
    event = stripeClient.webhooks.constructEvent(
      req.body,
      sig,
      stripeWebhookSecret
    );
  } catch (err) {
    console.error('Stripe webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    console.log('Stripe event received:', event.type);

    switch (event.type) {
      case 'invoice.payment_succeeded':
        await stripeService.handleInvoicePaymentSucceeded(event.data.object);
        break;

      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await stripeService.handleSubscriptionUpdated(event.data.object);
        break;

      case 'checkout.session.completed':
        console.log('Checkout session completed:', event.data.object.id);
        break;

      default:
        break;
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Error handling Stripe webhook event', event.type, err);
    res.status(500).send('Webhook handler error');
  }
}

module.exports = { rawBodyParser, handler };
