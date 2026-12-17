import { checkDefinition, QuestionnaireDefinition } from './engine';

/**
 * Validation de schéma d'un questionnaire pour l'éditeur (phase 6). Fonction PURE et défensive : elle accepte n'importe quel JSON et ne lève jamais.
 * Un brouillon peut être incomplet (il est enregistré avec la liste des problèmes) ; la PUBLICATION exige zéro problème.
 * Types fermés : choix unique, choix multiple (avec « Autre, précisez » facultatif). Une logique conditionnelle ne peut viser qu'une question PRÉCÉDENTE.
 */
export interface Issue { path: string; code: string }

export const LANGUAGES = ['fr', 'wo', 'en', 'pt', 'ar'] as const;
export const LIMITS = { sections: 20, questions: 60, options: 15, consentParagraphs: 20 } as const;

const ID = /^[a-z][a-z0-9_]{0,29}$/;
const SECTION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const VALUE = /^[a-z0-9][a-z0-9_]{0,39}$/;
const CONSENT_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const FAMILY_KEY = /^[a-z][a-z0-9-]{2,59}$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.trim().length >= min && v.length <= max;
// eslint-disable-next-line no-control-regex
const NO_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const clean = (v: unknown, min: number, max: number): boolean => text(v, min, max) && !NO_CONTROL.test(v as string);

export function validateDefinition(input: unknown): Issue[] {
  const issues: Issue[] = [];
  const bad = (path: string, code: string) => issues.push({ path, code });
  if (!isObj(input)) return [{ path: '', code: 'not_an_object' }];
  const d = input;
  if (!clean(d.title, 3, 160)) bad('title', 'title_required');
  if (!(LANGUAGES as readonly unknown[]).includes(d.language)) bad('language', 'language_invalid');

  const c = d.consent;
  if (!isObj(c)) bad('consent', 'consent_required');
  else {
    if (typeof c.version !== 'string' || !CONSENT_VERSION.test(c.version)) bad('consent.version', 'consent_version_invalid');
    if (!clean(c.title, 3, 160)) bad('consent.title', 'consent_title_required');
    if (c.intro !== undefined && !clean(c.intro, 0, 400)) bad('consent.intro', 'consent_intro_invalid');
    if (!Array.isArray(c.text) || c.text.length < 1 || c.text.length > LIMITS.consentParagraphs) bad('consent.text', 'consent_text_required');
    else c.text.forEach((p, i) => { if (!clean(p, 1, 1000)) bad(`consent.text[${i}]`, 'consent_paragraph_invalid'); });
    if (!clean(c.confirm_label, 3, 200)) bad('consent.confirm_label', 'consent_confirm_required');
  }

  if (!Array.isArray(d.sections) || d.sections.length < 1) { bad('sections', 'sections_required'); return issues; }
  if (d.sections.length > LIMITS.sections) bad('sections', 'too_many_sections');
  let total = 0;
  const sectionIds = new Set<string>();
  const seen = new Map<string, { number: number; values: Set<string> }>();
  d.sections.slice(0, LIMITS.sections).forEach((s, si) => {
    const sp = `sections[${si}]`;
    if (!isObj(s)) { bad(sp, 'section_invalid'); return; }
    if (typeof s.id !== 'string' || !SECTION_ID.test(s.id)) bad(`${sp}.id`, 'section_id_invalid');
    else if (sectionIds.has(s.id)) bad(`${sp}.id`, 'section_id_duplicate');
    else sectionIds.add(s.id);
    if (!clean(s.title, 1, 160)) bad(`${sp}.title`, 'section_title_required');
    if (!Array.isArray(s.questions) || s.questions.length < 1) { bad(`${sp}.questions`, 'section_empty'); return; }
    s.questions.forEach((q, qi) => {
      const qp = `${sp}.questions[${qi}]`;
      total += 1;
      if (total > LIMITS.questions) { if (total === LIMITS.questions + 1) bad('sections', 'too_many_questions'); return; }
      if (!isObj(q)) { bad(qp, 'question_invalid'); return; }
      if (typeof q.id !== 'string' || !ID.test(q.id)) bad(`${qp}.id`, 'question_id_invalid');
      else if (seen.has(q.id)) bad(`${qp}.id`, 'question_id_duplicate');
      if (q.number !== total) bad(`${qp}.number`, 'question_number_order');
      if (q.type !== 'single' && q.type !== 'multiple') bad(`${qp}.type`, 'question_type_invalid');
      if (typeof q.required !== 'boolean') bad(`${qp}.required`, 'required_flag_missing');
      if (typeof q.sensitive !== 'boolean') bad(`${qp}.sensitive`, 'sensitive_flag_missing');
      if (!clean(q.label, 3, 400)) bad(`${qp}.label`, 'question_label_required');
      const values = new Set<string>();
      if (!Array.isArray(q.options) || q.options.length < 2) bad(`${qp}.options`, 'options_min_two');
      else if (q.options.length > LIMITS.options) bad(`${qp}.options`, 'too_many_options');
      else q.options.forEach((o, oi) => {
        const op = `${qp}.options[${oi}]`;
        if (!isObj(o)) { bad(op, 'option_invalid'); return; }
        if (typeof o.value !== 'string' || !VALUE.test(o.value)) bad(`${op}.value`, 'option_value_invalid');
        else if (values.has(o.value)) bad(`${op}.value`, 'option_value_duplicate');
        else values.add(o.value);
        if (!clean(o.label, 1, 200)) bad(`${op}.label`, 'option_label_required');
        if (o.text !== undefined) {
          const t = o.text;
          if (!isObj(t) || !clean(t.label, 1, 120) || typeof t.required !== 'boolean' || !Number.isInteger(t.max) || (t.max as number) < 1 || (t.max as number) > 500) bad(`${op}.text`, 'option_text_invalid');
        }
      });
      if (q.visible_if !== undefined) {
        const v = q.visible_if;
        if (!isObj(v) || typeof v.question !== 'string' || typeof v.equals !== 'string') bad(`${qp}.visible_if`, 'visible_if_invalid');
        else {
          const dep = seen.get(v.question);
          if (!dep) bad(`${qp}.visible_if`, 'visible_if_unknown_or_later_question');
          else if (!dep.values.has(v.equals)) bad(`${qp}.visible_if`, 'visible_if_unknown_option');
        }
      }
      if (q.contact_field !== undefined) {
        const f = q.contact_field;
        if (!isObj(f) || !clean(f.label, 1, 160) || typeof f.id !== 'string' || !isObj(f.visible_if) || typeof f.required !== 'boolean' || !Number.isInteger(f.max) || (f.max as number) < 1 || (f.max as number) > 500) bad(`${qp}.contact_field`, 'contact_field_invalid');
      }
      if (typeof q.id === 'string' && ID.test(q.id) && !seen.has(q.id)) seen.set(q.id, { number: total, values });
    });
  });
  // Contrôles croisés du moteur (identifiants, conditions, numérotation) seulement si la forme est correcte.
  if (!issues.length) {
    for (const p of checkDefinition(d as unknown as QuestionnaireDefinition)) bad('', p.replace(/[^a-z0-9_ :.-]/gi, '').slice(0, 120));
  }
  return issues;
}

/** Définition de départ d'un nouveau questionnaire (à compléter par l'administrateur). */
export function templateDefinition(title: string, language = 'fr'): Record<string, unknown> {
  return {
    schema_version: 1, title, language,
    consent: {
      version: 'consent-v1', title: 'Consentement de la personne interrogée',
      intro: 'Lisez ce texte à voix haute à la personne interrogée, puis confirmez uniquement si elle est d\'accord.',
      text: ['Répondre est volontaire. Vous pouvez ne pas répondre à une question et arrêter l\'entretien à tout moment.'],
      confirm_label: 'La personne a compris et accepte de répondre.',
    },
    sections: [{ id: 'section_1', title: 'Questions', questions: [{ id: 'q1', number: 1, type: 'single', required: true, sensitive: false, label: 'Première question', options: [{ value: 'oui', label: 'Oui' }, { value: 'non', label: 'Non' }] }] }],
  };
}

const KEEP_STRINGS = ['campaign_name', 'source', 'indicative_duration', 'interpretation_notes'] as const;

/** Forme enregistrée : clés connues seulement ; la famille, la version et l'identité du répondant sont fixées par le serveur. */
export function normalizeDefinition(input: unknown, family: string, version: number): Record<string, unknown> {
  const d = isObj(input) ? input : {};
  const out: Record<string, unknown> = {
    schema_version: 1, key: family, version,
    title: d.title, language: d.language, consent: d.consent,
    respondent_fields: [
      { id: 'first_name', label: 'Prénom du répondant', required: true, max: 80, autocomplete: 'off' },
      { id: 'last_name', label: 'Nom du répondant', required: true, max: 80, autocomplete: 'off' },
    ],
    sections: d.sections,
  };
  for (const k of KEEP_STRINGS) if (typeof d[k] === 'string') out[k] = d[k];
  return out;
}
