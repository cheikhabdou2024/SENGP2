import crypto from 'crypto';
import fs from 'fs';
import {
  DbConfigError, RDS_CA_BUNDLE_SHA256, buildClientConfig, defaultCaPath, isIpAddress, parseDatabaseUrl,
} from '../../src/survey/db';

const HOST = 'sengp-db.abc123.us-east-1.rds.amazonaws.com';
const url = (q = '') => `postgres://survey_app:p%40ss@${HOST}:5432/sengp${q}`;
const prod = { production: true } as const;

describe('bundle CA RDS', () => {
  it('est présent, et son SHA-256 est celui qui est épinglé dans le code', () => {
    const bytes = fs.readFileSync(defaultCaPath());
    expect(crypto.createHash('sha256').update(bytes).digest('hex')).toBe(RDS_CA_BUNDLE_SHA256);
    expect((bytes.toString('utf8').match(/BEGIN CERTIFICATE/g) || []).length).toBeGreaterThan(50);
  });
});

describe('configuration de connexion en production (TLS strict)', () => {
  it('accepte une URL sans sslmode ou avec verify-full, par le nom DNS, et construit une configuration vérifiée', () => {
    for (const q of ['', '?sslmode=verify-full']) {
      const cfg = buildClientConfig(url(q), prod);
      expect(cfg.host).toBe(HOST);
      expect(cfg.password).toBe('p@ss');
      const ssl = cfg.ssl as { rejectUnauthorized: boolean; ca: string; servername: string };
      expect(ssl.rejectUnauthorized).toBe(true);
      expect(ssl.servername).toBe(HOST);
      expect(ssl.ca).toContain('BEGIN CERTIFICATE');
    }
  });

  it.each(['disable', 'allow', 'prefer', 'require', 'no-verify', 'verify-ca'])('refuse sslmode=%s', (mode) => {
    expect(() => buildClientConfig(url(`?sslmode=${mode}`), prod)).toThrow(DbConfigError);
  });

  it('refuse une adresse IP à la place du nom DNS (IPv4 et IPv6)', () => {
    expect(() => buildClientConfig('postgres://u:p@10.0.1.25:5432/db', prod)).toThrow(/DNS name/);
    expect(() => buildClientConfig('postgres://u:p@[::1]:5432/db', prod)).toThrow(/DNS name/);
  });

  it('refuse tout paramètre libre de l\'URL (host=, sslrootcert=, options=…)', () => {
    for (const q of ['?host=evil.example', '?sslrootcert=/tmp/x.pem', '?options=-c%20role%3Dpostgres', '?ssl=false']) {
      expect(() => buildClientConfig(url(q), prod)).toThrow(/not allowed/);
    }
  });

  it('refuse un fichier CA personnalisé en production', () => {
    expect(() => buildClientConfig(url(), { production: true, caFile: '/tmp/ca.pem' })).toThrow(/not allowed in production/);
  });

  it('refuse une URL invalide ou non PostgreSQL', () => {
    expect(() => parseDatabaseUrl('mysql://u:p@h/db')).toThrow(DbConfigError);
    expect(() => parseDatabaseUrl('not a url')).toThrow(DbConfigError);
    expect(() => parseDatabaseUrl('postgres://h/db')).toThrow(DbConfigError);
  });
});

describe('hors production', () => {
  it('sslmode=verify-full exige un fichier CA ; sinon aucune exigence TLS (base locale de test)', () => {
    expect(() => buildClientConfig(url('?sslmode=verify-full'), { production: false })).toThrow(/CA file/);
    expect(buildClientConfig('postgres://u:p@localhost:5432/db?sslmode=disable', { production: false }).ssl).toBeUndefined();
  });
});

describe('isIpAddress', () => {
  it('distingue noms DNS et adresses', () => {
    expect(isIpAddress('10.0.0.1')).toBe(true);
    expect(isIpAddress('::1')).toBe(true);
    expect(isIpAddress(HOST)).toBe(false);
    expect(isIpAddress('localhost')).toBe(false);
  });
});
