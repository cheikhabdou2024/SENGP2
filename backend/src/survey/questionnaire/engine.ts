/**
 * Moteur de questionnaire (serveur) : affichage conditionnel et validation d'un entretien.
 *
 * Le questionnaire est un SCHÉMA VERSIONNÉ (`v1.json`, copié en base dans survey.questionnaires) :
 * aucune question n'est codée en dur ailleurs. L'application web de l'enquêteur a un moteur jumeau
 * (survey/src/js/engine.js) ; les deux sont vérifiés par les mêmes cas de test
 * (backend/tests/fixtures/survey-conformance.json).
 */

export interface VisibleIf {
  question: string;
  equals: string;
}

export interface OptionText {
  label: string;
  required: boolean;
  max: number;
}

export interface QuestionOption {
  value: string;
  label: string;
  text?: OptionText;
}

export interface ContactField {
  id: string;
  label: string;
  hint?: string;
  visible_if: VisibleIf;
  required: boolean;
  max: number;
}

export interface Question {
  id: string;
  number: number;
  type: 'single' | 'multiple';
  label: string;
  required: boolean;
  sensitive: boolean;
  options: QuestionOption[];
  visible_if?: VisibleIf;
  contact_field?: ContactField;
}

export interface Section {
  id: string;
  title: string;
  questions: Question[];
}

export interface QuestionnaireDefinition {
  schema_version: number;
  key: string;
  version: number;
  campaign_name: string;
  title: string;
  consent: { version: string; title: string; text: string[]; confirm_label: string; intro?: string };
  respondent_fields: Array<{ id: 'first_name' | 'last_name'; label: string; required: boolean; max: number }>;
  sections: Section[];
}

/** Réponse à une question : options choisies (une seule pour « single ») et précisions « Autre ». */
export interface Answer {
  selected: string[];
  text?: Record<string, string>;
}

export interface Submission {
  respondent: { first_name?: unknown; last_name?: unknown };
  answers: Record<string, unknown>;
  contact?: unknown;
}

export interface ValidationIssue {
  field: string;
  code: string;
  message: string;
}

export interface CleanSubmission {
  respondent: { first_name: string; last_name: string };
  answers: Record<string, Answer>;
  contact: string | null;
}

export function allQuestions(def: QuestionnaireDefinition): Question[] {
  return def.sections.flatMap((s) => s.questions);
}

function selectedOf(answers: Record<string, any>, id: string): string[] {
  const a = answers[id];
  return a && Array.isArray(a.selected) ? a.selected : [];
}

export function isVisible(cond: VisibleIf | undefined, answers: Record<string, any>): boolean {
  if (!cond) return true;
  return selectedOf(answers, cond.question).includes(cond.equals);
}

/** Questions à poser, dans l'ordre du schéma, selon les réponses déjà données. */
export function visibleQuestions(def: QuestionnaireDefinition, answers: Record<string, any>): Question[] {
  return allQuestions(def).filter((q) => isVisible(q.visible_if, answers));
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function cleanText(value: unknown, max: number): { ok: true; value: string } | { ok: false; code: string } {
  if (typeof value !== 'string') return { ok: false, code: 'invalid_type' };
  const v = value.trim();
  if (CONTROL_CHARS.test(v)) return { ok: false, code: 'invalid_characters' };
  if (v.length > max) return { ok: false, code: 'too_long' };
  return { ok: true, value: v };
}

const MESSAGES: Record<string, string> = {
  required: 'This field is required',
  invalid_type: 'Invalid value',
  invalid_option: 'Unknown option',
  too_many: 'Only one option can be selected',
  duplicate: 'Duplicate option',
  not_applicable: 'This question does not apply given the previous answers',
  unknown_question: 'Unknown question',
  too_long: 'Value is too long',
  invalid_characters: 'Invalid characters',
  text_not_allowed: 'This option has no free-text field',
  text_without_selection: 'Free text given for an option that is not selected',
};

const issue = (field: string, code: string): ValidationIssue => ({ field, code, message: MESSAGES[code] || code });

/**
 * Valide un entretien complet. Renvoie la liste des problèmes (vide si tout est correct) et la
 * version nettoyée à enregistrer. Les réponses à une question non applicable sont REFUSÉES
 * (le client doit les retirer) : cela détecte un client défaillant ou une altération.
 */
export function validateSubmission(
  def: QuestionnaireDefinition,
  input: Submission
): { issues: ValidationIssue[]; clean: CleanSubmission } {
  const issues: ValidationIssue[] = [];
  const clean: CleanSubmission = { respondent: { first_name: '', last_name: '' }, answers: {}, contact: null };

  // Identité du répondant (deux champs distincts)
  const respondent = (input.respondent && typeof input.respondent === 'object' ? input.respondent : {}) as Record<string, unknown>;
  for (const f of def.respondent_fields) {
    const raw = respondent[f.id];
    if (raw === undefined || raw === null || raw === '') {
      if (f.required) issues.push(issue(`respondent.${f.id}`, 'required'));
      continue;
    }
    const t = cleanText(raw, f.max);
    if (!t.ok) issues.push(issue(`respondent.${f.id}`, t.code));
    else if (!t.value) {
      if (f.required) issues.push(issue(`respondent.${f.id}`, 'required'));
    } else clean.respondent[f.id] = t.value;
  }

  const rawAnswers = (input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers) ? input.answers : {}) as Record<string, any>;
  const known = new Map(allQuestions(def).map((q) => [q.id, q]));
  for (const id of Object.keys(rawAnswers)) {
    if (!known.has(id)) issues.push(issue(`answers.${id}`, 'unknown_question'));
  }

  // On valide dans l'ordre du schéma ; la visibilité dépend des réponses déjà nettoyées.
  for (const q of allQuestions(def)) {
    const field = `answers.${q.id}`;
    const given = rawAnswers[q.id];
    const present = given !== undefined && given !== null;
    const visible = isVisible(q.visible_if, clean.answers);

    if (!visible) {
      if (present) issues.push(issue(field, 'not_applicable'));
      continue;
    }
    if (!present) {
      if (q.required) issues.push(issue(field, 'required'));
      continue;
    }
    if (typeof given !== 'object' || Array.isArray(given) || !Array.isArray(given.selected)) {
      issues.push(issue(field, 'invalid_type'));
      continue;
    }
    const selected: unknown[] = given.selected;
    if (!selected.every((s) => typeof s === 'string')) {
      issues.push(issue(field, 'invalid_type'));
      continue;
    }
    const sel = selected as string[];
    if (new Set(sel).size !== sel.length) {
      issues.push(issue(field, 'duplicate'));
      continue;
    }
    if (q.type === 'single' && sel.length > 1) {
      issues.push(issue(field, 'too_many'));
      continue;
    }
    const valid = new Set(q.options.map((o) => o.value));
    if (!sel.every((s) => valid.has(s))) {
      issues.push(issue(field, 'invalid_option'));
      continue;
    }
    if (sel.length === 0) {
      if (q.required) issues.push(issue(field, 'required'));
      continue;
    }

    // Précisions libres (« Autre : ____ »)
    const answer: Answer = { selected: sel };
    const texts = given.text === undefined || given.text === null ? {} : given.text;
    if (typeof texts !== 'object' || Array.isArray(texts)) {
      issues.push(issue(`${field}.text`, 'invalid_type'));
      continue;
    }
    const cleanTexts: Record<string, string> = {};
    for (const key of Object.keys(texts)) {
      const opt = q.options.find((o) => o.value === key);
      if (!opt || !opt.text) {
        issues.push(issue(`${field}.text.${key}`, 'text_not_allowed'));
        continue;
      }
      if (!sel.includes(key)) {
        issues.push(issue(`${field}.text.${key}`, 'text_without_selection'));
        continue;
      }
      const t = cleanText(texts[key], opt.text.max);
      if (!t.ok) issues.push(issue(`${field}.text.${key}`, t.code));
      else if (t.value) cleanTexts[key] = t.value;
    }
    for (const opt of q.options) {
      if (opt.text && opt.text.required && sel.includes(opt.value) && !cleanTexts[opt.value]) {
        issues.push(issue(`${field}.text.${opt.value}`, 'required'));
      }
    }
    if (Object.keys(cleanTexts).length) answer.text = cleanTexts;
    clean.answers[q.id] = answer;
  }

  // Contact facultatif (Q14), enregistré à part
  const cq = allQuestions(def).find((q) => q.contact_field);
  if (cq && cq.contact_field) {
    const cf = cq.contact_field;
    const raw = input.contact;
    const shown = isVisible(cf.visible_if, clean.answers);
    if (raw !== undefined && raw !== null && raw !== '') {
      if (!shown) issues.push(issue('contact', 'not_applicable'));
      else {
        const t = cleanText(raw, cf.max);
        if (!t.ok) issues.push(issue('contact', t.code));
        else clean.contact = t.value || null;
      }
    } else if (shown && cf.required) {
      issues.push(issue('contact', 'required'));
    }
  } else if (input.contact !== undefined && input.contact !== null && input.contact !== '') {
    issues.push(issue('contact', 'not_applicable'));
  }

  return { issues, clean };
}

/** Contrôle de cohérence d'un schéma (utilisé avant publication et par les tests). */
export function checkDefinition(def: QuestionnaireDefinition): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const numbers: number[] = [];
  for (const q of allQuestions(def)) {
    if (ids.has(q.id)) problems.push(`duplicate question id ${q.id}`);
    ids.add(q.id);
    numbers.push(q.number);
    if (!['single', 'multiple'].includes(q.type)) problems.push(`${q.id}: bad type`);
    const values = q.options.map((o) => o.value);
    if (new Set(values).size !== values.length) problems.push(`${q.id}: duplicate option values`);
    if (q.visible_if) {
      const dep = allQuestions(def).find((x) => x.id === q.visible_if!.question);
      if (!dep) problems.push(`${q.id}: visible_if refers to an unknown question`);
      else if (dep.number >= q.number) problems.push(`${q.id}: visible_if must refer to an earlier question`);
      else if (!dep.options.some((o) => o.value === q.visible_if!.equals)) problems.push(`${q.id}: visible_if refers to an unknown option`);
    }
  }
  if (numbers.some((n, i) => n !== i + 1)) problems.push('question numbers must run 1..N in order');
  return problems;
}
