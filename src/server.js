const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const { port } = require('./config');

const creditsRoutes = require('./routes/credits');
const stripeWebhook = require('./routes/stripeWebhook');

const app = express();

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

app.use(cors());

app.post('/api/stripe/webhook', stripeWebhook.rawBodyParser, stripeWebhook.handler);

app.use(bodyParser.json());

app.use('/api/credits', creditsRoutes);
app.get('/health', (req, res) => {
    res.json({ok: true})
});

app.listen(port, () => {
    console.log(`Credits backend listening on port ${port}`);
})