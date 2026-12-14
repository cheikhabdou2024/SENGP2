import { hmacKey, normalizeEmail, normalizeIp } from '../../src/survey/rateLimit/keys';

const S = 'unit-test-secret-0123456789abcdef-0123';

describe('normalisation', () => {
  it('e-mail : espaces retirés, minuscules', () => {
    expect(normalizeEmail('  Foo.Bar@Example.COM ')).toBe('foo.bar@example.com');
  });
  it('IPv4 inchangée, IPv4 mappée ramenée à l\'IPv4', () => {
    expect(normalizeIp('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeIp('::ffff:cb00:7107')).toBe('203.0.113.7');
  });
  it('IPv6 regroupée en /64 : deux adresses du même /64 donnent la même valeur, deux /64 différents non', () => {
    const a = normalizeIp('2001:db8:abcd:12:1:2:3:4');
    expect(a).toBe('v6:2001:0db8:abcd:0012');
    expect(normalizeIp('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe(a);
    expect(normalizeIp('2001:DB8:ABCD:12::1')).toBe(a);
    expect(normalizeIp('2001:db8:abcd:13::1')).not.toBe(a);
    expect(normalizeIp('2001:db8:abcd:12::1%eth0')).toBe(a);
    expect(normalizeIp('::1')).toBe('v6:0000:0000:0000:0000');
  });
  it('valeur absente ou illisible : compartiment commun « unknown »', () => {
    for (const v of [undefined, null, '', 'not-an-ip', '999.1.1.1']) expect(normalizeIp(v as string)).toBe('unknown');
  });
});

describe('clés HMAC', () => {
  it('32 octets, déterministes, sans valeur en clair', () => {
    const k = hmacKey(S, 'ip', '203.0.113.7');
    expect(k).toHaveLength(32);
    expect(hmacKey(S, 'ip', '203.0.113.7').equals(k)).toBe(true);
    expect(k.toString('latin1')).not.toContain('203.0.113.7');
  });
  it('domaines séparés : la même valeur ne donne pas la même clé', () => {
    const v = 'same-value';
    const ks = (['ip', 'email', 'account', 'erasure'] as const).map((d) => hmacKey(S, d, v).toString('hex'));
    expect(new Set(ks).size).toBe(4);
  });
  it('dépend du secret', () => {
    expect(hmacKey(S, 'ip', 'x').equals(hmacKey(S + '!', 'ip', 'x'))).toBe(false);
  });
});
