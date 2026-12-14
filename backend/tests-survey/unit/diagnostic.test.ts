import crypto from 'crypto';
import request from 'supertest';
import { createDiagnosticApp } from '../../src/survey/diagnostic';

const TOKEN = 'one-time-diagnostic-token-0123456789';
const mac = (ip: string) => crypto.createHmac('sha256', TOKEN).update(ip).digest('hex');

/** Capture tout ce que le diagnostic écrit sur stdout. */
function capture(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const orig = process.stdout.write.bind(process.stdout);
  (process.stdout as unknown as { write: unknown }).write = (chunk: string | Uint8Array) => {
    lines.push(String(chunk));
    return true;
  };
  return { lines, restore: () => ((process.stdout as unknown as { write: unknown }).write = orig) };
}

describe('diagnostic proxy (image A uniquement)', () => {
  it('sans jeton valide : 404 identique aux autres routes', async () => {
    const app = createDiagnosticApp(TOKEN);
    for (const h of [undefined, 'wrong']) {
      const r = await request(app).get('/api/v1/survey/_proxy-diagnostic').set(h ? { 'X-Diag-Token': h } : {});
      expect(r.status).toBe(404);
    }
  });

  it('compare des HMAC, n\'écrit que des booléens et un nombre, jamais d\'IP ni d\'en-tête brut, et ne sert qu\'une fois', async () => {
    const app = createDiagnosticApp(TOKEN);
    const real = '198.51.100.23';
    const spoof = '203.0.113.7';
    const c = capture();
    let first;
    let second;
    try {
      first = await request(app)
        .get('/api/v1/survey/_proxy-diagnostic')
        .set('X-Diag-Token', TOKEN)
        .set('X-Forwarded-For', `${spoof}, ${real}`)
        .set('X-Diag-Expect', mac(real))
        .set('X-Diag-Spoof', mac(spoof));
      second = await request(app).get('/api/v1/survey/_proxy-diagnostic').set('X-Diag-Token', TOKEN);
    } finally {
      c.restore();
    }
    expect(first.status).toBe(204);
    expect(first.text).toBe('');
    expect(second.status).toBe(404);
    const out = c.lines.join('');
    const evt = JSON.parse(out.trim().split('\n').filter((l) => l.includes('proxy_diagnostic'))[0]);
    // XFF = « falsifié, vrai » : avec 1 saut de confiance, le candidat est la dernière entrée (la vraie).
    expect(evt).toMatchObject({ event: 'proxy_diagnostic', xff_entries: 2, match_0: false, match_1: true, match_2: false, spoof_match_1: false, spoof_match_2: true });
    for (const v of Object.values(evt)) expect(['string', 'boolean', 'number']).toContain(typeof v);
    expect(out).not.toContain(real);
    expect(out).not.toContain(spoof);
    expect(out).not.toContain('127.0.0.1');
    expect(out).not.toContain(TOKEN);
  });

  it('/health constant ; aucune route métier', async () => {
    const app = createDiagnosticApp(TOKEN);
    expect((await request(app).get('/api/v1/survey/health')).body).toEqual({ status: 'ok' });
    expect((await request(app).get('/api/v1/survey/campaigns')).status).toBe(404);
    expect((await request(app).post('/api/v1/survey/auth/login').send({})).status).toBe(404);
  });
});
