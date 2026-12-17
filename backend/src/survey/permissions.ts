export type SurveyRole = 'survey_admin' | 'supervisor' | 'investigator';

export const SURVEY_ROLES: readonly SurveyRole[] = ['survey_admin', 'supervisor', 'investigator'];

/**
 * Droits par rôle. Ils sont lus dans ce fichier (pas dans le jeton) : changer un rôle ou ce
 * tableau agit dès la requête suivante.
 *
 *  - survey_admin : gère les comptes et les campagnes, voit toutes les réponses.
 *  - supervisor   : voit son équipe (les enquêteurs qui lui sont rattachés).
 *  - investigator : crée ses réponses et ne voit que les siennes.
 */
const PERMISSIONS: Record<SurveyRole, readonly string[]> = {
  survey_admin: ['accounts:read', 'accounts:write', 'responses:read:all', 'questionnaires:read', 'campaigns:read', 'campaigns:write', 'zones:read', 'zones:write', 'reviews:all', 'reports:all', 'reports:export', 'questionnaires:write', 'compliance:manage'],
  supervisor: ['accounts:read:team', 'responses:read:team', 'questionnaires:read', 'campaigns:progress:team', 'campaigns:read:assigned', 'zones:read', 'reviews:team', 'reports:team'],
  investigator: ['responses:create', 'responses:read:own', 'questionnaires:read', 'campaigns:read:assigned', 'zones:read'],
};

export function permissionsOf(role: SurveyRole): readonly string[] {
  return PERMISSIONS[role] || [];
}

export function can(role: SurveyRole | undefined, permission: string): boolean {
  return !!role && permissionsOf(role).includes(permission);
}
