import { LIMITS, normalizeDefinition, templateDefinition, validateDefinition } from '../../src/survey/questionnaire/validate';
import { QUESTIONNAIRE_V1 } from '../../src/survey/questionnaire/seed';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const codes = (d: unknown) => validateDefinition(d).map((i) => i.code);
const withQ = (mut: (q: any, d: any) => void) => { const d: any = templateDefinition('Enquête test'); mut(d.sections[0].questions[0], d); return d; };

describe('validation de schéma d\'un questionnaire', () => {
  it('le modèle de départ est valide', () => expect(validateDefinition(templateDefinition('Enquête test'))).toEqual([]));

  it('la version 1 réelle (copiée, langue ajoutée) est valide : logique conditionnelle, « Autre, précisez » et contact compris', () => {
    const d: any = clone(QUESTIONNAIRE_V1);
    d.language = 'fr';
    expect(validateDefinition(d)).toEqual([]);
  });

  it('accepte n\'importe quelle entrée sans lever d\'exception', () => {
    for (const v of [null, undefined, 1, 'x', [], {}, { sections: 'x' }, { sections: [null] }, { sections: [{ questions: [1] }] }, { consent: [], sections: [] }]) {
      expect(() => validateDefinition(v)).not.toThrow();
      expect(validateDefinition(v).length).toBeGreaterThan(0);
    }
  });

  it('exige titre, langue connue, consentement complet', () => {
    expect(codes({ ...templateDefinition('x'), title: '' })).toContain('title_required');
    expect(codes({ ...templateDefinition('Enquête'), language: 'xx' })).toContain('language_invalid');
    const d: any = templateDefinition('Enquête');
    d.consent.version = 'avec espace'; d.consent.text = []; d.consent.confirm_label = '';
    expect(codes(d)).toEqual(expect.arrayContaining(['consent_version_invalid', 'consent_text_required', 'consent_confirm_required']));
    delete d.consent;
    expect(codes(d)).toContain('consent_required');
  });

  it('questions : type fermé, drapeaux obligatoires, libellé, au moins deux options, valeurs uniques et sûres', () => {
    expect(codes(withQ((q) => { q.type = 'text'; }))).toContain('question_type_invalid');
    expect(codes(withQ((q) => { delete q.required; delete q.sensitive; }))).toEqual(expect.arrayContaining(['required_flag_missing', 'sensitive_flag_missing']));
    expect(codes(withQ((q) => { q.label = ' '; }))).toContain('question_label_required');
    expect(codes(withQ((q) => { q.options = [q.options[0]]; }))).toContain('options_min_two');
    expect(codes(withQ((q) => { q.options[1].value = q.options[0].value; }))).toContain('option_value_duplicate');
    expect(codes(withQ((q) => { q.options[0].value = 'Avec Espace'; }))).toContain('option_value_invalid');
    expect(codes(withQ((q) => { q.options = Array.from({ length: LIMITS.options + 1 }, (_, i) => ({ value: `o${i}`, label: `O ${i}` })); }))).toContain('too_many_options');
    expect(codes(withQ((q) => { q.id = 'Q 1'; }))).toContain('question_id_invalid');
    expect(codes(withQ((q) => { q.number = 3; }))).toContain('question_number_order');
    expect(codes(withQ((q) => { q.label = 'a\u0000b label'; }))).toContain('question_label_required');
  });

  it('logique conditionnelle : seulement vers une question PRÉCÉDENTE et une option existante', () => {
    const d: any = templateDefinition('Enquête');
    d.sections[0].questions.push({ id: 'q2', number: 2, type: 'single', required: false, sensitive: false, label: 'Seconde question', visible_if: { question: 'q1', equals: 'oui' }, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] });
    expect(validateDefinition(d)).toEqual([]);
    d.sections[0].questions[1].visible_if = { question: 'q1', equals: 'peut_etre' };
    expect(codes(d)).toContain('visible_if_unknown_option');
    d.sections[0].questions[1].visible_if = { question: 'q9', equals: 'oui' };
    expect(codes(d)).toContain('visible_if_unknown_or_later_question');
    d.sections[0].questions[1].visible_if = { question: 'q2', equals: 'a' }; // vers elle-même
    expect(codes(d)).toContain('visible_if_unknown_or_later_question');
    d.sections[0].questions[0].visible_if = { question: 'q2', equals: 'a' }; // vers une question suivante
    d.sections[0].questions[1].visible_if = undefined;
    expect(codes(d)).toContain('visible_if_unknown_or_later_question');
  });

  it('identifiants de questions et de sections uniques ; limites de taille', () => {
    const d: any = templateDefinition('Enquête');
    d.sections.push({ id: 'section_1', title: 'Doublon', questions: [{ ...clone(d.sections[0].questions[0]), number: 2 }] });
    expect(codes(d)).toEqual(expect.arrayContaining(['section_id_duplicate', 'question_id_duplicate']));
    const big: any = templateDefinition('Enquête');
    big.sections[0].questions = Array.from({ length: LIMITS.questions + 1 }, (_, i) => ({ id: `q${i + 1}`, number: i + 1, type: 'single', required: false, sensitive: false, label: `Question ${i + 1}`, options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }));
    expect(codes(big)).toContain('too_many_questions');
    expect(codes({ ...templateDefinition('Enquête'), sections: [{ id: 's', title: 'Vide', questions: [] }] })).toContain('section_empty');
  });

  it('« Autre, précisez » : la forme du champ texte est contrôlée', () => {
    expect(codes(withQ((q) => { q.options[0].text = { label: 'Précisez', required: false, max: 120 }; }))).toEqual([]);
    expect(codes(withQ((q) => { q.options[0].text = { label: '', required: 'x', max: 0 }; }))).toContain('option_text_invalid');
  });
});

describe('forme enregistrée', () => {
  it('fixe la famille, la version et l\'identité du répondant ; ignore les clés inconnues ; garde les textes d\'accompagnement', () => {
    const n: any = normalizeDefinition({ ...templateDefinition('Enquête'), key: 'pirate', version: 99, extra: { x: 1 }, source: 'Équipe SEN GP', respondent_fields: [] }, 'mon-enquete', 3);
    expect(n.key).toBe('mon-enquete');
    expect(n.version).toBe(3);
    expect(n.extra).toBeUndefined();
    expect(n.source).toBe('Équipe SEN GP');
    expect(n.respondent_fields.map((f: { id: string }) => f.id)).toEqual(['first_name', 'last_name']);
    expect(n.schema_version).toBe(1);
  });
  it('tolère une entrée absurde', () => expect(() => normalizeDefinition(null, 'a-b-c', 1)).not.toThrow());
});
