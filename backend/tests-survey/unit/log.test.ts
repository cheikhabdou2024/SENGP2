import { LOG_FIELDS, log, sanitizeEntry, setLogSink } from '../../src/survey/log';

describe('journalisation JSON Survey', () => {
  it('ne conserve que les champs de la liste blanche', () => {
    const out = sanitizeEntry({
      event: 'request', request_id: 'r1', actor: 'abc', role: 'investigator', route: '/api/v1/survey/campaigns/:id', status: 200, duration_ms: 3,
      email: 'a@b.sn', password: 'x', token: 't', ip: '203.0.113.7', body: { a: 1 }, full_name: 'Awa Diop', phone: '+221770000000', answers: {}, message: 'raw db error',
    });
    expect(Object.keys(out).sort()).toEqual(['actor', 'duration_ms', 'event', 'request_id', 'role', 'route', 'status'].sort());
    expect(JSON.stringify(out)).not.toMatch(/a@b\.sn|203\.0\.113|Awa|\+2217|raw db/);
  });

  it('écrit une ligne JSON par événement (info sur stdout, erreurs sur stderr)', () => {
    const lines: Array<[string, string]> = [];
    const restore = setLogSink((l, s) => lines.push([l, s]));
    try {
      log.info({ event: 'a' });
      log.warn({ event: 'b' });
      log.error({ event: 'c', error_category: 'db_unavailable', secret: 'nope' });
    } finally {
      restore();
    }
    expect(lines.map((l) => l[1])).toEqual(['out', 'err', 'err']);
    const parsed = lines.map((l) => JSON.parse(l[0]));
    expect(parsed[2]).toMatchObject({ level: 'error', service: 'sengp-survey', event: 'c', error_category: 'db_unavailable' });
    expect(parsed[2].secret).toBeUndefined();
    expect(parsed[0].ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('tronque les chaînes longues et ignore les objets', () => {
    const out = sanitizeEntry({ event: 'x'.repeat(500), route: { a: 1 } as unknown as string });
    expect(String(out.event)).toHaveLength(120);
    expect(out.route).toBeUndefined();
  });

  it('la liste blanche ne contient aucun champ à risque', () => {
    for (const f of LOG_FIELDS) expect(f).not.toMatch(/mail|name|phone|ip$|token|password|body|answer|message/i);
  });
});
