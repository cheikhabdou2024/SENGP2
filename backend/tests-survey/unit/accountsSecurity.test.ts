import { base32Decode, base32Encode, hotp, otpauthUri, stepAt, verifyTotp } from '../../src/survey/totp';
import { buildMessage, isMailAddress, mailTransport, sendMail } from '../../src/survey/mailer';
import { parseCsv } from '../../src/survey/accountsImport.service';
import { weekKey } from '../../src/survey/notifications.service';

describe('TOTP (RFC 6238)', () => {
  const secret = Buffer.from('12345678901234567890', 'ascii');
  it('vecteurs de test officiels (SHA-1, 6 derniers chiffres)', () => {
    // RFC 6238 Annexe B : 94287082 (t=59), 07081804 (t=1111111109), 14050471 (t=1111111111), 89005924 (t=1234567890), 69279037 (t=2000000000)
    for (const [t, code] of [[59, '287082'], [1111111109, '081804'], [1111111111, '050471'], [1234567890, '005924'], [2000000000, '279037']] as const) {
      expect(hotp(secret, stepAt(t * 1000))).toBe(code);
    }
  });
  it('base32 aller-retour et valeur connue', () => {
    expect(base32Encode(secret)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').equals(secret)).toBe(true);
    expect(() => base32Decode('abc1')).toThrow();
  });
  it('tolérance d\'un pas, refus au-delà et du rejeu', () => {
    const now = 1_700_000_000_000;
    const cur = stepAt(now);
    expect(verifyTotp(secret, hotp(secret, cur), now)).toBe(cur);
    expect(verifyTotp(secret, hotp(secret, cur - 1), now)).toBe(cur - 1);
    expect(verifyTotp(secret, hotp(secret, cur + 1), now)).toBe(cur + 1);
    expect(verifyTotp(secret, hotp(secret, cur - 2), now)).toBeNull();
    expect(verifyTotp(secret, hotp(secret, cur), now, cur)).toBeNull(); // déjà utilisé
    expect(verifyTotp(secret, '12345', now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', now)).toBeNull();
  });
  it('adresse otpauth', () => {
    const u = otpauthUri('SEN GP', 'a@b.co', secret);
    expect(u).toContain('otpauth://totp/SEN%20GP%3Aa%40b.co?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(u).toContain('digits=6');
  });
});

describe('e-mail', () => {
  it('refuse l\'injection d\'en-tête et les adresses invalides', () => {
    expect(isMailAddress('a@b.co')).toBe(true);
    for (const bad of ['a@b.co\r\nBcc: x@y.z', 'a b@c.co', '<a@b.co>', 'a@', '@b.co', '']) expect(isMailAddress(bad)).toBe(false);
    expect(() => buildMessage('no-reply@sengp.co', { to: 'a@b.co', subject: 'x\r\nBcc: z@z.zz', text: 't' })).toThrow();
    expect(() => buildMessage('no-reply@sengp.co', { to: 'a@b.co\r\nX: y', subject: 's', text: 't' })).toThrow();
  });
  it('message encodé en UTF-8 (sujet et corps)', () => {
    const m = buildMessage('no-reply@sengp.co', { to: 'a@b.co', subject: 'Réinitialisation', text: 'Bonjour é' });
    expect(m).toContain('From: SEN GP Enquête <no-reply@sengp.co>'.replace('Enquête', 'Enquête'));
    expect(m).toMatch(/Subject: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=/);
    expect(m).toContain('Content-Transfer-Encoding: base64');
    expect(m).not.toContain('Bonjour');
  });
  it('transport : désactivé par défaut ; mémoire pour les tests ; sans envoi réel', async () => {
    expect(mailTransport({})).toBe('off');
    expect(mailTransport({ SURVEY_MAIL_TRANSPORT: 'SMTP' })).toBe('smtp');
    expect(mailTransport({ SURVEY_MAIL_TRANSPORT: 'sendgrid' })).toBe('off');
    expect(await sendMail({ to: 'a@b.co', subject: 's', text: 't' }, {})).toEqual({ sent: false, transport: 'off' });
    // SMTP mal configuré : ne lève jamais, signale « non envoyé ».
    expect((await sendMail({ to: 'a@b.co', subject: 's', text: 't' }, { SURVEY_MAIL_TRANSPORT: 'smtp' })).sent).toBe(false);
  });
});

describe('analyse CSV', () => {
  it('détecte le séparateur, gère guillemets et fins de ligne', () => {
    expect(parseCsv('a;b;c\r\n1;"x;y";3\n')).toEqual([['a', 'b', 'c'], ['1', 'x;y', '3']]);
    expect(parseCsv('a,b\n"il dit ""oui""",2')).toEqual([['a', 'b'], ['il dit "oui"', '2']]);
    expect(parseCsv('﻿a;b\n\n1;2')).toEqual([['a', 'b'], ['1', '2']]);
  });
  it('semaine : clé stable', () => {
    expect(weekKey(new Date(Date.UTC(2026, 0, 3)))).toBe('2026-W0');
    expect(weekKey(new Date(Date.UTC(2026, 0, 9)))).toBe('2026-W1');
  });
});
