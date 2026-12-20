import { evaluateInterview, minInterviewSeconds, notRejectedSql, oddHoursCheckEnabled, DEFAULT_MIN_INTERVIEW_SECONDS } from '../../src/survey/quality';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';
import { Answer } from '../../src/survey/questionnaire/engine';

const def = QUESTIONNAIRE_V1;
const at = (iso: string) => new Date(iso);
const ctx = (over: Partial<{ startedAt: Date | null; submittedAt: Date; minSeconds: number }> = {}) =>
  ({ startedAt: at('2026-12-16T10:00:00Z'), submittedAt: at('2026-12-16T10:03:00Z'), minSeconds: 60, ...over });
const a = (...selected: string[]): Answer => ({ selected });

/** Entretien varié et plausible : aucun signalement attendu. */
const normal: Record<string, Answer> = {
  q1: a('age_25_34'), q2: a('senegal'), q3: a('france'), q4: a('2_3_fois_an'), q5: a('non'), q9: a('peut_etre'),
  q10: a('5000_10000'), q11: a('paiement_securise'), q12: a('securite', 'retard'), q13: a('non'), q14: a('non'),
};

describe('contrôles qualité automatiques', () => {
  it('un entretien plausible n\'est pas signalé', () => {
    expect(evaluateInterview(def, normal, ctx())).toEqual([]);
  });

  it('too_fast : sous le seuil seulement, jamais sans heure de début', () => {
    expect(evaluateInterview(def, normal, ctx({ submittedAt: at('2026-12-16T10:00:59Z') }))).toEqual(['too_fast']);
    expect(evaluateInterview(def, normal, ctx({ submittedAt: at('2026-12-16T10:01:00Z') }))).toEqual([]);
    expect(evaluateInterview(def, normal, ctx({ startedAt: null, submittedAt: at('2026-12-16T10:00:01Z') }))).toEqual([]);
    expect(evaluateInterview(def, normal, ctx({ startedAt: at('2026-12-16T10:05:00Z') }))).toEqual([]); // début « dans le futur » : indéterminé
    expect(evaluateInterview(def, normal, ctx({ submittedAt: at('2026-12-16T10:00:59Z'), minSeconds: 30 }))).toEqual([]);
  });

  it('straight_lining : au moins 6 questions à choix unique toutes à la même position d\'option', () => {
    const firsts: Record<string, Answer> = {
      q1: a('age_18_24'), q2: a('senegal'), q3: a('france'), q4: a('1_fois_an_ou_moins'), q5: a('oui'), q6: a('rarement'),
      q9: a('oui'), q10: a('a_definir_selon_colis'), q11: a('identite_verifiee'), q13: a('oui'), q14: a('oui'),
      q7: a('documents'), q8: a('famille_amis'), q12: a('securite'),
    };
    expect(evaluateInterview(def, firsts, ctx())).toContain('straight_lining');
    expect(evaluateInterview(def, { ...firsts, q4: a('2_3_fois_an') }, ctx())).not.toContain('straight_lining');
    // Moins de 6 questions à choix unique répondues : trop peu pour conclure.
    expect(evaluateInterview(def, { q1: a('age_18_24'), q2: a('senegal'), q3: a('france'), q4: a('1_fois_an_ou_moins'), q5: a('non') }, ctx())).not.toContain('straight_lining');
  });

  it('many_skips : au moins 3 questions facultatives affichées, aucune répondue', () => {
    const required = { q3: a('france'), q4: a('2_3_fois_an'), q5: a('non'), q9: a('oui'), q11: a('suivi_colis'), q12: a('retard'), q14: a('non') };
    expect(evaluateInterview(def, required, ctx())).toContain('many_skips');
    expect(evaluateInterview(def, { ...required, q1: a('age_35_44') }, ctx())).not.toContain('many_skips');
  });

  it('odd_hours : entre 22 h et 5 h (UTC = Dakar)', () => {
    for (const [iso, flagged] of [['2026-12-16T21:59:00Z', false], ['2026-12-16T22:00:00Z', true], ['2026-12-17T04:59:00Z', true], ['2026-12-17T05:00:00Z', false], ['2026-12-16T12:00:00Z', false]] as const) {
      expect(evaluateInterview(def, normal, ctx({ startedAt: null, submittedAt: at(iso) })).includes('odd_hours')).toBe(flagged);
    }
  });

  it('odd_hours se désactive (SURVEY_ODD_HOURS_CHECK=off) sans toucher aux autres contrôles', () => {
    const night = ctx({ startedAt: null, submittedAt: at('2026-12-16T23:30:00Z') });
    expect(evaluateInterview(def, normal, night)).toEqual(['odd_hours']);
    expect(evaluateInterview(def, normal, { ...night, oddHours: false })).toEqual([]);
    expect(oddHoursCheckEnabled({})).toBe(true);
    expect(oddHoursCheckEnabled({ SURVEY_ODD_HOURS_CHECK: 'OFF' })).toBe(false);
  });

  it('seuil de durée : 60 s par défaut, réglable par SURVEY_MIN_INTERVIEW_SECONDS, valeur invalide ignorée', () => {
    expect(minInterviewSeconds({})).toBe(DEFAULT_MIN_INTERVIEW_SECONDS);
    expect(minInterviewSeconds({ SURVEY_MIN_INTERVIEW_SECONDS: '90' })).toBe(90);
    for (const bad of ['0', '-5', 'abc', '99999']) expect(minInterviewSeconds({ SURVEY_MIN_INTERVIEW_SECONDS: bad })).toBe(DEFAULT_MIN_INTERVIEW_SECONDS);
  });

  it('le fragment SQL « non rejeté » ne porte que sur les revues humaines', () => {
    const sql = notRejectedSql('x');
    expect(sql).toMatch(/rv\.response_id = x\.id/);
    expect(sql).toMatch(/rv\.reviewer_id IS NOT NULL/);
    expect(sql).toMatch(/MAX\(rv2\.id\)/);
  });
});
