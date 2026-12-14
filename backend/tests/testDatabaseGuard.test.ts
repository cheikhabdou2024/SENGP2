import { assertSafeTestDatabaseUrl } from './integration/testDatabaseGuard';

describe('assertSafeTestDatabaseUrl : les tests d\'intégration ne visent que des bases locales _test', () => {
  it.each([
    'postgres://postgres:postgres@localhost:5432/sengp_test',
    'postgresql://postgres:postgres@127.0.0.1:54329/sengp_test',
    'postgres://postgres:postgres@[::1]:5432/sengp_test',
    'postgres://postgres:p%40ss@LOCALHOST/sengp_test?sslmode=disable',
  ])('accepte une base locale finissant par _test : %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).not.toThrow();
  });

  it.each([
    'postgres://postgres:pw@db.example.com:5432/sengp_test',
    'postgres://postgres:pw@sengp-db.abc123.us-east-1.rds.amazonaws.com:5432/sengp_test',
    'postgres://postgres:pw@10.0.0.12:5432/sengp_test',
    'postgres://postgres:pw@192.168.1.20:5432/sengp_test',
    'postgres://postgres:pw@0.0.0.0:5432/sengp_test',
  ])('refuse une base DISTANTE même si son nom finit par _test : %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).toThrow(/hôte/);
  });

  it.each([
    'postgres://localhost@evil.example.com/sengp_test',
    'postgres://postgres:pw@localhost.evil.example.com/sengp_test',
    'postgres://postgres:pw@127.0.0.1.evil.example.com/sengp_test',
    'postgres://postgres:pw@evil.example.com/sengp_test?host=localhost',
  ])('refuse les hôtes déguisés en local : %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).toThrow(/hôte/);
  });

  it.each([
    'postgres://postgres:pw@localhost:5432/sengp_test?host=db.example.com',
    'postgres://postgres:pw@localhost:5432/sengp_test?hostaddr=10.0.0.5',
    'postgres://postgres:pw@localhost:5432/sengp_test?host=localhost,db.example.com',
    'postgres://postgres:pw@localhost:5432/sengp_test?host=/var/run/postgresql',
  ])('refuse un paramètre host/hostaddr non local qui remplacerait l\'hôte : %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).toThrow(/non local/);
  });

  it('accepte un paramètre host local explicite', () => {
    expect(() => assertSafeTestDatabaseUrl('postgres://postgres:pw@localhost:5432/sengp_test?host=127.0.0.1')).not.toThrow();
  });

  it.each([
    'postgres://postgres:postgres@localhost:5432/sengp_db',
    'postgres://postgres:postgres@localhost:5432/sengp_test_prod',
    'postgres://postgres:postgres@localhost:5432/',
    'postgres://postgres:postgres@localhost:5432/test_sengp',
  ])('refuse une base locale dont le nom ne finit pas par _test : %s', (url) => {
    expect(() => assertSafeTestDatabaseUrl(url)).toThrow(/_test/);
  });

  it('refuse un protocole autre que PostgreSQL', () => {
    expect(() => assertSafeTestDatabaseUrl('mysql://root:pw@localhost:3306/sengp_test')).toThrow(/postgres/);
    expect(() => assertSafeTestDatabaseUrl('http://localhost/sengp_test')).toThrow(/postgres/);
  });

  it('refuse une URL absente ou invalide', () => {
    expect(() => assertSafeTestDatabaseUrl(undefined)).toThrow(/TEST_DATABASE_URL/);
    expect(() => assertSafeTestDatabaseUrl('')).toThrow(/TEST_DATABASE_URL/);
    expect(() => assertSafeTestDatabaseUrl('pas une url')).toThrow(/valide/);
  });
});
