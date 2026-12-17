import { retentionState } from '../../src/survey/retention.service';

const NOW = new Date('2027-01-15T12:00:00Z');
const inDays = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

describe('état de conservation d\'une campagne close', () => {
  it('conservée au-delà de 30 jours', () => {
    expect(retentionState(inDays(200), 40, NOW)).toEqual({ days_left: 200, state: 'retained' });
    expect(retentionState(inDays(31), 40, NOW).state).toBe('retained');
  });
  it('suppression proche : 30 jours ou moins, entretiens encore présents', () => {
    expect(retentionState(inDays(30), 3, NOW)).toEqual({ days_left: 30, state: 'due_soon' });
    expect(retentionState(inDays(1), 3, NOW).state).toBe('due_soon');
  });
  it('échéance passée : purge attendue s\'il reste des entretiens, sinon vide', () => {
    expect(retentionState(inDays(-1), 3, NOW).state).toBe('purge_pending');
    expect(retentionState(inDays(-1), 0, NOW).state).toBe('empty');
    expect(retentionState(inDays(0), 2, NOW).state).toBe('purge_pending');
  });
  it('rien à supprimer : une campagne sans entretien n\'est jamais « proche »', () => {
    expect(retentionState(inDays(5), 0, NOW).state).toBe('retained');
  });
});
