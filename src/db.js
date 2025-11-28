const { Pool, DatabaseError } = require('pg');
const { databaseUrl } = require('./config');

if (!databaseUrl) {
    throw new Error('DATABASE URL is not set');
}

const pool = new Pool({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes('render.com') ? { rejectUnauthorized: false } : false,
});

async function query(text, params) {
    return pool.query(text, params);
}

module.exports = { pool, query }