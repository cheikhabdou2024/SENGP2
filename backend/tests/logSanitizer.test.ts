import { isSensitiveKey, safeError, sanitizeValue, scrubString, stackFrames } from '../src/utils/logSanitizer';

class PgError extends Error {
  severity = 'ERROR';
  code = '23505';
  detail = 'Key (email)=(awa.diop@example.com) already exists.';
  where = 'SQL statement "INSERT INTO users (email) VALUES (\'awa.diop@example.com\')"';
  query = 'INSERT INTO users (email, password_hash) VALUES ($1, $2)';
  parameters = ['awa.diop@example.com', '$2a$10$hash'];
  constraint = 'users_email_key';
  table = 'users';
  constructor(message: string) {
    super(message);
    this.name = 'error';
  }
}

describe('scrubString', () => {
  it('masque les adresses e-mail, les JWT et les en-têtes Bearer', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
    const out = scrubString(`login awa.diop@example.com avec ${jwt} et Bearer abc.def-ghi`);
    expect(out).not.toMatch(/awa\.diop|example\.com/);
    expect(out).not.toContain('eyJ');
    expect(out).not.toContain('abc.def-ghi');
    expect(out).toContain('[email]');
  });
});

describe('scrubString : téléphones', () => {
  it('masque les numéros au format international dans un message, sans toucher aux simples nombres', () => {
    expect(scrubString('appel de +221 77 000 11 22 refusé')).toBe('appel de [phone] refusé');
    expect(scrubString('contact +33(0)6-12-34-56-78')).not.toMatch(/12-34|6-12/);
    expect(scrubString('mission 20260001 durée 3600 ms port 5000')).toBe('mission 20260001 durée 3600 ms port 5000');
  });
});

describe('isSensitiveKey : noms de champs', () => {
  it.each([
    'phone', 'phoneNumber', 'phone_number', 'Phone-Number', 'PHONENUMBER', 'mobile', 'mobileNumber', 'telephone', 'tel', 'msisdn', 'whatsapp',
    'password', 'passwordHash', 'password_hash', 'passwd', 'pwd', 'newPassword', 'oldPassword',
    'email', 'emailAddress', 'e-mail', 'userEmail', 'mail',
    'token', 'accessToken', 'refresh_token', 'tokenVersion', 'authorization', 'Authorization', 'cookie', 'Set-Cookie', 'apiKey', 'api_key', 'secret', 'clientSecret',
    'otp', 'iban', 'cardNumber', 'cvv', 'referer', 'Referrer', 'jwt', 'sessionId',
  ])('masque %s', key => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    'userId', 'requestId', 'action', 'status', 'method', 'route', 'durationMs', 'errorName', 'errorMessage', 'code', 'severity', 'constraint',
    'table', 'stack', 'level', 'message', 'timestamp', 'service', 'userType', 'port', 'footprint',
  ])('conserve %s', key => {
    expect(isSensitiveKey(key)).toBe(false);
  });

  it('sanitizeValue masque ces variantes à toute profondeur', () => {
    const out: any = sanitizeValue({ phoneNumber: '+221770001122', nested: { passwordHash: 'x', mobile: '77', fine: 'ok' } });
    expect(out.phoneNumber).toBe('[redacted]');
    expect(out.nested).toEqual({ passwordHash: '[redacted]', mobile: '[redacted]', fine: 'ok' });
  });
});

describe('safeError : liste blanche', () => {
  it('conserve le SQLSTATE, la gravité, la contrainte et la table, jamais detail / where / query / paramètres', () => {
    const out = safeError(new PgError('duplicate key value violates unique constraint "users_email_key"'));
    expect(out).toMatchObject({ code: '23505', severity: 'ERROR', constraint: 'users_email_key', table: 'users' });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/awa\.diop|example\.com|password_hash|\$2a\$|INSERT/);
    for (const key of ['detail', 'where', 'query', 'parameters']) expect(out).not.toHaveProperty(key);
  });

  it('retire la valeur citée dans le message d\'une erreur PostgreSQL (ex. entrée invalide)', () => {
    const e = new PgError('invalid input syntax for type uuid: "secret-valeur-saisie"');
    e.code = '22P02';
    expect(JSON.stringify(safeError(e))).not.toContain('secret-valeur-saisie');
  });

  it('reconstruit la pile sans l\'en-tête (qui reprend le message) : seulement des lignes « at »', () => {
    const out = safeError(new Error('contact awa.diop@example.com'));
    expect(String(out.errorMessage)).not.toContain('awa.diop');
    expect(String(out.stack)).not.toMatch(/awa\.diop|contact/);
    expect(String(out.stack).split('\n').every(l => l.startsWith('at '))).toBe(true);
  });

  it('accepte une valeur qui n\'est pas une erreur', () => {
    expect(safeError('boom awa.diop@example.com')).toEqual({ errorName: 'NonError', errorMessage: 'boom [email]' });
    expect(safeError(undefined)).toMatchObject({ errorName: 'NonError' });
  });

  it('stackFrames borne le nombre de lignes', () => {
    const stack = ['Error: x', ...Array.from({ length: 40 }, (_, i) => `    at f${i} (/app/x.js:1:1)`)].join('\n');
    expect(stackFrames(stack).split('\n')).toHaveLength(12);
  });
});

describe('sanitizeValue', () => {
  it('masque les clés sensibles à toute profondeur et les valeurs sensibles dans les chaînes', () => {
    const out: any = sanitizeValue({
      action: 'login',
      email: 'awa.diop@example.com',
      password: 'Passw0rd!x',
      headers: { authorization: 'Bearer abc.def', cookie: 'sid=1', 'x-ok': 'visible', Referer: 'https://x/?token=zzz' },
      nested: { api_key: 'k', refresh_token: 't', note: 'écrit à awa.diop@example.com' },
      list: [{ phone: '+221770000000' }],
    });
    expect(out.action).toBe('login');
    expect(out.email).toBe('[redacted]');
    expect(out.password).toBe('[redacted]');
    expect(out.headers.authorization).toBe('[redacted]');
    expect(out.headers.cookie).toBe('[redacted]');
    expect(out.headers.Referer).toBe('[redacted]');
    expect(out.headers['x-ok']).toBe('visible');
    expect(out.nested.api_key).toBe('[redacted]');
    expect(out.nested.refresh_token).toBe('[redacted]');
    expect(out.nested.note).toBe('écrit à [email]');
    expect(out.list[0].phone).toBe('[redacted]');
  });

  it('gère les références circulaires et borne la profondeur', () => {
    const a: any = { name: 'a' };
    a.self = a;
    expect((sanitizeValue(a) as any).self).toBe('[circular]');
    expect(JSON.stringify(sanitizeValue({ l1: { l2: { l3: { l4: { l5: 'x' } } } } }))).toContain('[truncated]');
  });

  it('retire les champs PostgreSQL porteurs de valeurs même sur un objet ordinaire', () => {
    const out: any = sanitizeValue({ code: '23505', detail: 'Key (email)=(a@b.cd)', where: 'ctx', query: 'SELECT 1' });
    expect(out).toEqual({ code: '23505' });
  });
});
