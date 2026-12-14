// Ordre des protections du harnais d'intégration : la base connectée est vérifiée AVANT toute écriture,
// y compris la création du schéma par initDatabase().
const mockQuery = jest.fn();
const mockInitDatabase = jest.fn();

jest.mock('../src/app', () => ({ __esModule: true, default: {} }));
jest.mock('../src/config/database', () => ({ __esModule: true, default: { query: (...a: unknown[]) => mockQuery(...a), end: jest.fn() } }));
jest.mock('../src/config/initDatabase', () => ({ initDatabase: (...a: unknown[]) => mockInitDatabase(...a) }));

import { resetData, setupDatabase } from './integration/helpers';
import { assertConnectedToTestDatabase } from './integration/testDatabaseGuard';

beforeEach(() => {
  mockQuery.mockReset();
  mockInitDatabase.mockReset();
});

describe('assertConnectedToTestDatabase', () => {
  it('accepte une base dont le nom finit par _test et refuse les autres', async () => {
    await expect(assertConnectedToTestDatabase(async () => ({ rows: [{ name: 'sengp_test' }] }))).resolves.toBe('sengp_test');
    await expect(assertConnectedToTestDatabase(async () => ({ rows: [{ name: 'sengp_db' }] }))).rejects.toThrow(/sengp_db/);
    await expect(assertConnectedToTestDatabase(async () => ({ rows: [{ name: 'sengp_test_prod' }] }))).rejects.toThrow(/_test/);
    await expect(assertConnectedToTestDatabase(async () => ({ rows: [] }))).rejects.toThrow(/_test/);
  });
});

describe('setupDatabase / resetData : vérification avant écriture', () => {
  it('base non _test : setupDatabase refuse AVANT initDatabase (aucune création de schéma)', async () => {
    mockQuery.mockResolvedValue({ rows: [{ name: 'sengp_db' }] });
    await expect(setupDatabase()).rejects.toThrow(/sengp_db/);
    expect(mockInitDatabase).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(String(mockQuery.mock.calls[0][0])).toMatch(/current_database/);
  });

  it('base _test : la vérification précède initDatabase, puis le schéma est contrôlé', async () => {
    const order: string[] = [];
    mockQuery.mockImplementation(async (sql: string) => {
      order.push(/current_database/.test(sql) ? 'check' : 'other');
      return /current_database/.test(sql) ? { rows: [{ name: 'sengp_test' }] } : { rows: [{ users: 'users' }] };
    });
    mockInitDatabase.mockImplementation(async () => {
      order.push('init');
    });
    await setupDatabase();
    expect(order[0]).toBe('check');
    expect(order.indexOf('check')).toBeLessThan(order.indexOf('init'));
  });

  it('base non _test : resetData refuse AVANT le TRUNCATE', async () => {
    mockQuery.mockResolvedValue({ rows: [{ name: 'sengp_db' }] });
    await expect(resetData()).rejects.toThrow(/sengp_db/);
    expect(mockQuery.mock.calls.map(c => String(c[0])).some(s => /TRUNCATE/i.test(s))).toBe(false);
  });
});
