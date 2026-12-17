const { Client } = require(require('path').resolve(__dirname, '../../backend/node_modules/pg'));
(async () => { const c = new Client({ connectionString: process.env.E2E_DB || 'postgres://postgres:postgres@127.0.0.1:54329/sengp_test' }); await c.connect();
await c.query('TRUNCATE survey.responses, survey.answers, survey.respondent_identity, survey.respondent_contacts, survey.idempotency_keys CASCADE'); await c.query(`UPDATE survey.campaigns SET status='active' WHERE status='paused'`); await c.end(); console.log('reset ok'); })();
