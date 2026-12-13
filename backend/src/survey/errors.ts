/** Erreur métier du module Enquête, convertie en réponse HTTP par les routes. */
export class SurveyError extends Error {
  constructor(public status: number, message: string, public code?: string, public details?: unknown) {
    super(message);
  }
}
