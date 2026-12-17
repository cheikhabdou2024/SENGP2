import fs from 'fs';
import path from 'path';
import { allQuestions, checkDefinition, validateSubmission, visibleQuestions } from '../../src/survey/questionnaire/engine';
import { QUESTIONNAIRE_V1 as def } from '../../src/survey/questionnaire/seed';

const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'survey-conformance.json'), 'utf8'));

const resolve = (v: any): any => (v && typeof v === 'object' && '$repeat' in v ? String(v.$repeat).repeat(v.times) : v);

/** Construit l'entretien d'un cas à partir de `base`. Le moteur de l'application de l'enquêteur fait la même chose. */
function build(c: any) {
  const respondent: any = { ...fixture.base.respondent };
  for (const [k, v] of Object.entries(c.respondent_set || {})) respondent[k] = resolve(v);
  const answers: any = JSON.parse(JSON.stringify(fixture.base.answers));
  for (const [k, v] of Object.entries(c.answers_set || {})) answers[k] = v;
  for (const k of c.answers_unset || []) delete answers[k];
  const contact = c.contact !== undefined ? c.contact : fixture.base.contact;
  return { respondent, answers, contact };
}

describe('questionnaire v1 : fidélité au PDF', () => {
  it('contient exactement les 14 questions du PDF, dans l\'ordre et sans ajout', () => {
    const labels = allQuestions(def).map((q) => `${q.number}. ${q.label}`);
    expect(labels).toEqual([
      '1. Quel âge avez-vous ?',
      '2. Votre résidence principale :',
      '3. Quelle est votre destination la plus fréquente ?',
      '4. À quelle fréquence voyagez-vous à l’international ?',
      '5. Avez-vous déjà transporté un colis ou un paquet pour une autre personne ?',
      '6. Si oui, à quelle fréquence ?',
      '7. Quel type de colis avez-vous déjà transporté ?',
      '8. Comment avez-vous été mis en relation avec l’expéditeur ?',
      '9. Seriez-vous intéressé(e) par un service qui vous permet de transporter un colis déclaré et vérifié, avec une rémunération annoncée à l’avance ?',
      '10. Quel montant vous semblerait intéressant pour un petit colis, selon le poids et la destination ?',
      '11. Qu’est-ce qui vous rassurerait le plus ?',
      '12. Quelles seraient vos principales préoccupations ?',
      '13. Accepteriez-vous de créer un profil GP et de vérifier votre identité ?',
      '14. Souhaitez-vous être contacté(e) pour tester le service ?',
    ]);
  });

  it('garde les trois sections d\'origine, dans l\'ordre', () => {
    expect(def.sections.map((s) => `${s.id}. ${s.title}`)).toEqual([
      'A. Profil du répondant',
      'B. Habitudes de transport',
      'C. Intérêt pour SEN GP',
    ]);
    expect(def.sections.map((s) => s.questions.map((q) => q.number))).toEqual([[1, 2, 3, 4], [5, 6, 7, 8], [9, 10, 11, 12, 13, 14]]);
  });

  it('conserve les choix de réponse du PDF', () => {
    const labels = (id: string) => allQuestions(def).find((q) => q.id === id)!.options.map((o) => o.label);
    expect(labels('q1')).toEqual(['18–24', '25–34', '35–44', '45–54', '55 ans et plus']);
    expect(labels('q2')).toEqual(['Sénégal', 'Autre pays']);
    expect(labels('q3')).toEqual(['France', 'Canada', 'États-Unis', 'Autre']);
    expect(labels('q4')).toEqual(['1 fois/an ou moins', '2–3 fois/an', '4 fois/an ou plus']);
    expect(labels('q5')).toEqual(['Oui', 'Non']);
    expect(labels('q6')).toEqual(['Rarement', 'Parfois', 'Souvent']);
    expect(labels('q7')).toEqual(['Documents', 'Vêtements', 'Produits autorisés', 'Autre']);
    expect(labels('q8')).toEqual(['Famille/amis', 'Réseaux sociaux', 'Groupe communautaire', 'Autre']);
    expect(labels('q9')).toEqual(['Oui', 'Peut-être', 'Non']);
    expect(labels('q10')).toEqual(['À définir selon le colis', '5 000–10 000 FCFA', '10 000–20 000 FCFA', 'Autre']);
    expect(labels('q11')).toEqual(['Identité vérifiée', 'Contenu déclaré et contrôlé', 'Paiement sécurisé', 'Suivi du colis', 'Assistance en cas de problème']);
    expect(labels('q12')).toEqual(['Sécurité', 'Douanes/réglementation', 'Responsabilité en cas de perte', 'Retard', 'Paiement', 'Autre']);
    expect(labels('q13')).toEqual(['Oui', 'Peut-être', 'Non']);
    expect(labels('q14')).toEqual(['Oui', 'Non']);
  });

  it('le schéma est cohérent (conditions, numéros, options)', () => {
    expect(checkDefinition(def)).toEqual([]);
  });

  it('documente l\'interprétation choix unique / multiple et facultatif / obligatoire', () => {
    const t = (id: string) => allQuestions(def).find((q) => q.id === id)!;
    expect(['q7', 'q8', 'q12'].every((id) => t(id).type === 'multiple')).toBe(true);
    expect(t('q11').type).toBe('single');
    expect(['q1', 'q2', 'q10', 'q13'].every((id) => !t(id).required && t(id).sensitive)).toBe(true);
    expect((def as any).interpretation_notes.join(' ')).toMatch(/choix multiples/);
    expect((def as any).interpretation_notes.join(' ')).toMatch(/facultatives/);
  });

  it('les conditions d\'affichage sont celles du PDF', () => {
    const q = (id: string) => allQuestions(def).find((x) => x.id === id)!;
    for (const id of ['q6', 'q7', 'q8']) expect(q(id).visible_if).toEqual({ question: 'q5', equals: 'oui' });
    expect(q('q14').contact_field).toMatchObject({ visible_if: { question: 'q14', equals: 'oui' }, required: false });
    expect(q('q1').visible_if).toBeUndefined();
  });
});

describe('moteur du questionnaire : cas partagés avec l\'application de l\'enquêteur', () => {
  for (const c of fixture.cases) {
    it(c.name, () => {
      const input = build(c);
      if (c.visible) expect(visibleQuestions(def, input.answers).map((q) => q.id)).toEqual(c.visible);
      const { issues } = validateSubmission(def, input);
      expect(issues.map((i) => `${i.field}|${i.code}`).sort()).toEqual([...c.issues].sort());
      if (c.contact_visible !== undefined) {
        const shown = visibleQuestions(def, input.answers).some((q) => q.id === 'q14') && (input.answers.q14?.selected || []).includes('oui');
        expect(shown).toBe(c.contact_visible);
      }
    });
  }

  it('renvoie une version nettoyée (espaces retirés, contact séparé)', () => {
    const { issues, clean } = validateSubmission(def, {
      respondent: { first_name: '  Awa ', last_name: ' Diop' },
      answers: { ...fixture.base.answers, q14: { selected: ['oui'] } },
      contact: '  +221771234567 ',
    });
    expect(issues).toEqual([]);
    expect(clean.respondent).toEqual({ first_name: 'Awa', last_name: 'Diop' });
    expect(clean.contact).toBe('+221771234567');
    expect(JSON.stringify(clean.answers)).not.toContain('Awa');
    expect(JSON.stringify(clean.answers)).not.toContain('221771234567');
  });
});
