'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { counters } = require('../src/js/counters');

const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: String(i), created_at: new Date().toISOString() }));

test('totaux EXACTS du serveur : jamais déduits de la liste, même tronquée', () => {
  const c = counters(rows(50), { total: 137, today: 12 }, 50);
  assert.deepEqual(c, { total: '137', today: '12', exact: true });
});

test('zéro réel : affiché 0, pas un tiret ni un nombre inventé', () => {
  assert.deepEqual(counters([], { total: 0, today: 0 }, 50), { total: '0', today: '0', exact: true });
});

test('sans total certain et liste pleine : borne basse « ≥ N » pour les deux compteurs, jamais un chiffre exact trompeur', () => {
  const c = counters(rows(50), undefined, 50);
  assert.equal(c.total, '≥ 50');
  assert.match(c.today, /^≥ \d+$/);
  assert.equal(c.exact, false);
});

test('sans total certain et liste non pleine : la liste est complète, donc exacte', () => {
  const c = counters(rows(7), null, 50);
  assert.deepEqual({ total: c.total, exact: c.exact }, { total: '7', exact: true });
});

test('une méta incomplète ou invalide n\'est pas crue', () => {
  for (const meta of [{ total: '10', today: '1' }, { total: -1, today: 0 }, { total: 1.5, today: 0 }, { total: 5 }, {}]) {
    assert.equal(counters(rows(50), meta, 50).total, '≥ 50');
  }
});
