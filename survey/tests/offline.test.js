'use strict';
// Collecte hors ligne (phase 2) : file d'attente chiffrée, brouillon, envoi, classement des refus, isolation par compte.
const test = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');
const Offline = require('../src/js/offline.js');

function setup() {
  const adapter = Offline.memoryAdapter();
  const vault = Offline.createVault(adapter, nodeCrypto.webcrypto.subtle, (a) => nodeCrypto.webcrypto.getRandomValues(a));
  let t = 0;
  const svc = Offline.create({ adapter, vault, now: () => new Date(Date.UTC(2026, 11, 16, 8, 0, t++)).toISOString() });
  return { adapter, vault, svc };
}
const payload = (n, over = {}) => ({
  client_uuid: nodeCrypto.randomUUID(), erasure_reference: 'v1-aaaa-bbbb-cccc-dddd-eeee-ffff-0000-1111', questionnaire_id: 'q1', campaign_id: 'c1',
  consent_given: true, consent_text_version: 'consent-v1', respondent: { first_name: 'Fatou' + n, last_name: 'Nom-secret' + n }, answers: { q1: { selected: ['age_25_34'] } }, contact: '+221770000000', ...over,
});
const ok = { ok: true, status: 201 };

test('le contenu est chiffré : ni identité, ni contact, ni réponse en clair dans le stockage', async () => {
  const { adapter, svc } = setup();
  await svc.enqueue('acc1', payload(1));
  const stored = JSON.stringify(await adapter.all('queue'));
  for (const secret of ['Fatou1', 'Nom-secret1', '+221770000000', 'age_25_34', 'consent-v1']) assert.ok(!stored.includes(secret), `${secret} ne doit pas apparaître en clair`);
  const meta = (await svc.list('acc1'))[0];
  assert.equal(meta.blob, undefined, 'les métadonnées exposées ne contiennent pas le blob');
  assert.deepEqual(Object.keys(meta).sort(), ['account_id', 'attempts', 'campaign_id', 'created_at', 'id', 'last_attempt', 'reason', 'status']);
});

test('envoi : dans l\'ordre de saisie, supprimé de l\'appareil après confirmation, avec le même client_uuid', async () => {
  const { svc } = setup();
  const a = payload(1), b = payload(2);
  await svc.enqueue('acc1', a); await svc.enqueue('acc1', b);
  const seen = [];
  const r = await svc.flush('acc1', async (p) => { seen.push(p.client_uuid); assert.equal(p.respondent.last_name.startsWith('Nom-secret'), true); return ok; });
  assert.deepEqual(seen, [a.client_uuid, b.client_uuid]);
  assert.equal(r.sent, 2);
  assert.equal((await svc.summary('acc1')).total, 0);
});

test('réseau coupé : l\'envoi s\'arrête, rien n\'est perdu, la reprise envoie tout sans doublon', async () => {
  const { svc } = setup();
  const items = [payload(1), payload(2), payload(3)];
  for (const p of items) await svc.enqueue('acc1', p);
  let calls = 0;
  const r1 = await svc.flush('acc1', async () => { calls++; return { ok: false, status: 0 }; });
  assert.equal(calls, 1, 'on n\'insiste pas sur les autres entretiens quand le réseau est coupé');
  assert.equal(r1.stopped, 'network');
  const s1 = await svc.summary('acc1');
  assert.equal(s1.pending, 3); assert.equal(s1.items[0].attempts, 1); assert.equal(s1.items[0].reason, 'network');
  const sent = [];
  const r2 = await svc.flush('acc1', async (p) => { sent.push(p.client_uuid); return ok; });
  assert.deepEqual(sent, items.map((p) => p.client_uuid));
  assert.equal(r2.sent, 3);
});

test('réponse perdue puis renvoi : le serveur répond 200 « déjà enregistré » et l\'entretien quitte l\'appareil', async () => {
  const { svc } = setup();
  await svc.enqueue('acc1', payload(1));
  const r = await svc.flush('acc1', async () => ({ ok: true, status: 200 }));
  assert.equal(r.sent, 1);
  assert.equal((await svc.summary('acc1')).total, 0);
});

test('campagne en pause : l\'entretien est CONSERVÉ avec son motif, les suivants sont tout de même tentés', async () => {
  const { svc } = setup();
  const a = payload(1), b = payload(2);
  await svc.enqueue('acc1', a); await svc.enqueue('acc1', b);
  const r = await svc.flush('acc1', async (p) => p.client_uuid === a.client_uuid ? { ok: false, status: 409, code: 'CAMPAIGN_PAUSED' } : ok);
  assert.equal(r.sent, 1);
  const s = await svc.summary('acc1');
  assert.equal(s.total, 1);
  assert.deepEqual([s.items[0].status, s.items[0].reason], ['pending', 'CAMPAIGN_PAUSED']);
  assert.match(Offline.reasonText('CAMPAIGN_PAUSED'), /reprise/);
});

test('entretien refusé (invalide ou conflit) : « à examiner », jamais renvoyé automatiquement, remis en file à la demande', async () => {
  const { svc } = setup();
  const a = payload(1);
  await svc.enqueue('acc1', a);
  await svc.flush('acc1', async () => ({ ok: false, status: 400, code: 'VALIDATION_FAILED' }));
  let s = await svc.summary('acc1');
  assert.deepEqual([s.items[0].status, s.items[0].reason, s.attention, s.pending], ['attention', 'VALIDATION_FAILED', 1, 0]);
  let calls = 0;
  await svc.flush('acc1', async () => { calls++; return ok; });
  assert.equal(calls, 0, 'un entretien « à examiner » n\'est pas renvoyé tout seul');
  await svc.retry(a.client_uuid);
  await svc.flush('acc1', async () => ok);
  assert.equal((await svc.summary('acc1')).total, 0);
  await svc.enqueue('acc1', payload(2));
  await svc.flush('acc1', async () => ({ ok: false, status: 409, code: undefined }));
  assert.equal((await svc.summary('acc1')).items[0].status, 'attention');
});

test('session expirée (401) : arrêt immédiat, entretiens conservés', async () => {
  const { svc } = setup();
  await svc.enqueue('acc1', payload(1)); await svc.enqueue('acc1', payload(2));
  let calls = 0;
  const r = await svc.flush('acc1', async () => { calls++; return { ok: false, status: 401 }; });
  assert.equal(calls, 1); assert.equal(r.stopped, 'auth');
  assert.equal((await svc.summary('acc1')).pending, 2);
});

test('isolation par compte : un compte n\'envoie, ne voit et ne supprime que ses propres entretiens', async () => {
  const { svc } = setup();
  const mine = payload(1), theirs = payload(2);
  await svc.enqueue('acc1', mine); await svc.enqueue('acc2', theirs);
  const sent = [];
  await svc.flush('acc1', async (p) => { sent.push(p.client_uuid); return ok; });
  assert.deepEqual(sent, [mine.client_uuid]);
  assert.equal((await svc.summary('acc1')).total, 0);
  assert.equal((await svc.summary('acc2')).total, 1);
});

test('un blob déplacé vers un autre entretien ou un autre compte ne se déchiffre pas : « illisible », jamais envoyé', async () => {
  const { adapter, svc } = setup();
  const a = payload(1), b = payload(2);
  await svc.enqueue('acc1', a); await svc.enqueue('acc1', b);
  const ia = await adapter.get('queue', a.client_uuid);
  const ib = await adapter.get('queue', b.client_uuid);
  ib.blob = ia.blob; // le contenu de A glissé dans l'entrée B
  await adapter.put('queue', b.client_uuid, ib);
  const sent = [];
  await svc.flush('acc1', async (p) => { sent.push(p.client_uuid); return ok; });
  assert.deepEqual(sent, [a.client_uuid]);
  const left = (await svc.summary('acc1')).items;
  assert.deepEqual([left[0].id, left[0].status, left[0].reason], [b.client_uuid, 'attention', 'unreadable']);
});

test('un seul envoi à la fois : un second appel pendant l\'envoi ne renvoie rien', async () => {
  const { svc } = setup();
  await svc.enqueue('acc1', payload(1));
  let release;
  const gate = new Promise((r) => { release = r; });
  const first = svc.flush('acc1', async () => { await gate; return ok; });
  await new Promise((r) => setImmediate(r));
  const second = await svc.flush('acc1', async () => { throw new Error('ne doit pas être appelé'); });
  assert.equal(second.busy, true);
  release();
  assert.equal((await first).sent, 1);
});

test('brouillon : repris tel quel, propre au compte, effaçable ; illisible = ignoré', async () => {
  const { adapter, svc } = setup();
  const content = { key: 'q5', state: { respondent: { first_name: 'Awa', last_name: 'Diop' }, answers: { q1: { selected: ['age_18_24'] } } } };
  await svc.saveDraft('acc1', { questionnaire_id: 'q1', version: 1 }, content);
  assert.ok(!JSON.stringify(await adapter.all('draft')).includes('Awa'));
  const d = await svc.loadDraft('acc1');
  assert.deepEqual(d.content, content);
  assert.deepEqual([d.questionnaire_id, d.version], ['q1', 1]);
  assert.equal(await svc.loadDraft('acc2'), null);
  const raw = await adapter.get('draft', 'acc1');
  raw.blob.data = raw.blob.data.slice(0, -4) + 'AAAA'; // altération
  await adapter.put('draft', 'acc1', raw);
  assert.equal(await svc.loadDraft('acc1'), null);
  await svc.saveDraft('acc1', { questionnaire_id: 'q1', version: 1 }, content);
  await svc.clearDraft('acc1');
  assert.equal(await svc.loadDraft('acc1'), null);
});

test('la clé persiste : un nouveau service sur le même stockage relit les entretiens ; deux services concurrents partagent la MÊME clé', async () => {
  const adapter = Offline.memoryAdapter();
  const mkVault = () => Offline.createVault(adapter, nodeCrypto.webcrypto.subtle, (a) => nodeCrypto.webcrypto.getRandomValues(a));
  const v1 = mkVault(), v2 = mkVault();
  const [e1] = await Promise.all([v1.encrypt({ x: 1 }, 'aad'), v2.encrypt({ x: 2 }, 'aad')]);
  assert.deepEqual(await v2.decrypt(e1, 'aad'), { x: 1 });
  assert.deepEqual(await mkVault().decrypt(e1, 'aad'), { x: 1 });
  await assert.rejects(v1.decrypt(e1, 'autre-aad'));
});

test('cache du questionnaire : par compte et par campagne, sans donnée personnelle', async () => {
  const { svc } = setup();
  await svc.cacheQuestionnaire('acc1', '', { id: 'q1', version: 1 });
  await svc.cacheQuestionnaire('acc1', 'c2', { id: 'q2', version: 3 });
  assert.equal((await svc.getCachedQuestionnaire('acc1', '')).data.id, 'q1');
  assert.equal((await svc.getCachedQuestionnaire('acc1', 'c2')).data.version, 3);
  assert.equal(await svc.getCachedQuestionnaire('acc2', ''), null);
});

test('classement des réponses du serveur', () => {
  const c = Offline.classify;
  assert.equal(c({ ok: true, status: 201 }).kind, 'sent');
  assert.deepEqual(c({ ok: false, status: 0 }), { kind: 'retry', reason: 'network' });
  assert.deepEqual(c({ ok: false, status: 503 }), { kind: 'retry', reason: 'server' });
  assert.deepEqual(c({ ok: false, status: 429 }), { kind: 'retry', reason: 'server' });
  assert.deepEqual(c({ ok: false, status: 503, code: 'COLLECTION_DISABLED' }), { kind: 'blocked', reason: 'COLLECTION_DISABLED' });
  assert.deepEqual(c({ ok: false, status: 403, code: 'NOT_ASSIGNED' }), { kind: 'blocked', reason: 'NOT_ASSIGNED' });
  assert.deepEqual(c({ ok: false, status: 409, code: 'CAMPAIGN_OUT_OF_PERIOD' }), { kind: 'blocked', reason: 'CAMPAIGN_OUT_OF_PERIOD' });
  assert.equal(c({ ok: false, status: 400, code: 'VALIDATION_FAILED' }).kind, 'invalid');
  assert.equal(c({ ok: false, status: 409 }).kind, 'conflict');
  assert.equal(c({ ok: false, status: 401 }).kind, 'auth');
  for (const reason of Object.keys(Offline.REASONS)) assert.ok(Offline.reasonText(reason).length > 10);
});

test('sans IndexedDB ou WebCrypto : aucun service (la collecte reste possible sans conservation locale)', () => {
  assert.equal(Offline.fromWindow({}), null);
  assert.equal(Offline.fromWindow({ indexedDB: {}, crypto: {} }), null);
});
