import '../integration/env';
import bcrypt from 'bcryptjs';
import { adminPool, resetSurveyDatabase, seed, appUrl, closeAll } from '../integration/harness';
import { createAccount } from '../../src/survey/accounts.service';

(async () => {
  await resetSurveyDatabase();
  const s = await seed();
  const pool = adminPool();
  const hash = await bcrypt.hash('E2e-Passw0rd!', 4);
  await pool.query(`INSERT INTO survey.accounts (email, full_name, password_hash, role, must_change_password) VALUES ('admin@e2e.test', 'Admin E2E', $1, 'survey_admin', FALSE)`, [hash]);
  const inv = await createAccount({ email: 'enq@e2e.test', full_name: 'Enquêteur E2E', role: 'investigator', password: 'E2e-Passw0rd!' }, null);
  await pool.query('UPDATE survey.accounts SET must_change_password = FALSE WHERE id = $1', [inv.id]);
  await pool.query(`INSERT INTO survey.campaign_assignments (campaign_id, investigator_id, target_interviews) VALUES ($1, $2, 20)`, [s.campaignId, inv.id]);
  console.log(JSON.stringify({ appUrl: appUrl(), campaignId: s.campaignId, investigatorId: inv.id }));
  await closeAll();
})().catch((e) => { console.error(e); process.exit(1); });
