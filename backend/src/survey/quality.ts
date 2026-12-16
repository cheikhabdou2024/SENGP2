import { Answer, QuestionnaireDefinition, allQuestions } from './questionnaire/engine';

/**
 * Contrôle qualité des entretiens (phase 3).
 *
 * Principe : les réponses ne sont jamais modifiées. Le contrôle ajoute des revues en ajout seul (table survey.response_reviews) ; le statut d'un
 * entretien est le DERNIER événement de revue HUMAINE (valider, signaler, rejeter), à défaut un signalement automatique, à défaut « soumis ».
 * Seul un entretien REJETÉ par un humain cesse d'être compté (avancement, objectifs, tableaux de bord) ; il reste conservé (l'effacement reste la procédure dédiée).
 */

export const AUTO_REASONS = ['too_fast', 'straight_lining', 'many_skips', 'probable_duplicate', 'odd_hours'] as const;
export const FLAG_REASONS = ['incoherent_answers', 'suspected_fabrication', 'confirmed_duplicate', 'consent_doubt', 'other'] as const;
export type AutoReason = (typeof AUTO_REASONS)[number];
export type FlagReason = (typeof FLAG_REASONS)[number];
export const DECISIONS = ['valid', 'flagged', 'rejected'] as const;
export type Decision = (typeof DECISIONS)[number];

/** Seuils par défaut (réglables sans changer le code : SURVEY_MIN_INTERVIEW_SECONDS). */
export const DEFAULT_MIN_INTERVIEW_SECONDS = 60;
export const STRAIGHT_LINING_MIN_QUESTIONS = 6;
export const MANY_SKIPS_MIN_OPTIONAL = 3;
export const ODD_HOURS_UTC = { from: 22, to: 5 }; // Dakar = UTC : 22 h – 5 h

export const oddHoursCheckEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => (env.SURVEY_ODD_HOURS_CHECK || '').trim().toLowerCase() !== 'off';

export function minInterviewSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const n = parseInt(env.SURVEY_MIN_INTERVIEW_SECONDS || '', 10);
  return Number.isFinite(n) && n >= 1 && n <= 3600 ? n : DEFAULT_MIN_INTERVIEW_SECONDS;
}

/**
 * Fragment SQL : l'entretien `alias` n'est PAS rejeté par un humain (dernière décision humaine ≠ « rejected »).
 * À ajouter à tout calcul d'avancement ou de total.
 */
export const notRejectedSql = (alias = 'r') =>
  `NOT EXISTS (SELECT 1 FROM survey.response_reviews rv WHERE rv.response_id = ${alias}.id AND rv.reviewer_id IS NOT NULL AND rv.decision = 'rejected'
     AND rv.id = (SELECT MAX(rv2.id) FROM survey.response_reviews rv2 WHERE rv2.response_id = ${alias}.id AND rv2.reviewer_id IS NOT NULL))`;

export interface QualityContext {
  startedAt: Date | null;
  submittedAt: Date;
  minSeconds: number;
  /** Contrôle des heures inhabituelles (défaut : actif). Désactivable par SURVEY_ODD_HOURS_CHECK=off (tests, ou terrain de nuit assumé). */
  oddHours?: boolean;
}

const isVisible = (visible: { question: string; equals: string } | undefined, answers: Record<string, Answer>): boolean =>
  !visible || (answers[visible.question]?.selected || []).includes(visible.equals);

/**
 * Signalements automatiques d'un entretien (hors doublon probable, qui exige la base). Fonction pure et déterministe.
 *  - too_fast : durée (début → envoi) inférieure au seuil ; indicative (l'heure de début vient de l'appareil) ;
 *  - straight_lining : au moins 6 questions à choix unique, toutes répondues par la MÊME position d'option ;
 *  - many_skips : au moins 3 questions facultatives affichées et AUCUNE répondue ;
 *  - odd_hours : envoi entre 22 h et 5 h (UTC = Dakar).
 */
export function evaluateInterview(def: QuestionnaireDefinition, answers: Record<string, Answer>, ctx: QualityContext): AutoReason[] {
  const out: AutoReason[] = [];
  if (ctx.startedAt) {
    const seconds = (ctx.submittedAt.getTime() - ctx.startedAt.getTime()) / 1000;
    if (seconds >= 0 && seconds < ctx.minSeconds) out.push('too_fast');
  }
  const questions = allQuestions(def);
  const positions: number[] = [];
  for (const q of questions) {
    if (q.type !== 'single') continue;
    const given = answers[q.id]?.selected?.[0];
    if (given === undefined) continue;
    const idx = q.options.findIndex((o) => o.value === given);
    if (idx >= 0) positions.push(idx);
  }
  if (positions.length >= STRAIGHT_LINING_MIN_QUESTIONS && positions.every((p) => p === positions[0])) out.push('straight_lining');
  const optionalShown = questions.filter((q) => !q.required && isVisible(q.visible_if, answers));
  if (optionalShown.length >= MANY_SKIPS_MIN_OPTIONAL && optionalShown.every((q) => !(answers[q.id]?.selected || []).length)) out.push('many_skips');
  const hour = ctx.submittedAt.getUTCHours();
  if (ctx.oddHours !== false && (hour >= ODD_HOURS_UTC.from || hour < ODD_HOURS_UTC.to)) out.push('odd_hours');
  return out;
}
