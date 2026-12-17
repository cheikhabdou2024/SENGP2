import { NextFunction, Request, Response } from 'express';
import { ErasureKeyError, ErasureKeyring, loadErasureKeyring } from './erasureKeys';
import { SurveyError } from './http';

/**
 * Prérequis de COLLECTE : la clé d'effacement courante (SURVEY_ERASURE_HMAC_KEY) doit être présente ET valide.
 *
 * Sans elle, le service HTTP démarre quand même (connexion, comptes, brouillons de campagnes, supervision), mais tout ce qui touche à la collecte
 * répond 503 `COLLECTION_DISABLED` avant d'ouvrir la moindre transaction : aucune référence d'effacement ne peut être émise ni vérifiée,
 * donc aucun entretien n'est enregistré. Une clé présente mais invalide fait en revanche échouer le démarrage (voir `startupCollectionState`).
 * Aucune clé provisoire n'est jamais générée.
 */
export const COLLECTION_DISABLED = 'COLLECTION_DISABLED';
export const COLLECTION_DISABLED_MESSAGE = 'Collection is not enabled';

export type CollectionState =
  | { enabled: true; keyring: ErasureKeyring }
  | { enabled: false; reason: 'erasure_key_absent' | 'erasure_key_invalid' };

/** État courant de la collecte. Une clé invalide compte comme « désactivée » (fermé par défaut), jamais comme « activée ». */
export function collectionState(env: NodeJS.ProcessEnv = process.env): CollectionState {
  try {
    const keyring = loadErasureKeyring(env);
    return keyring ? { enabled: true, keyring } : { enabled: false, reason: 'erasure_key_absent' };
  } catch (e) {
    if (e instanceof ErasureKeyError) return { enabled: false, reason: 'erasure_key_invalid' };
    throw e;
  }
}

/** Trousseau d'effacement, ou 503 COLLECTION_DISABLED. À appeler AVANT toute requête SQL d'une opération de collecte. */
export function requireCollectionKeyring(env: NodeJS.ProcessEnv = process.env): ErasureKeyring {
  const state = collectionState(env);
  if (!state.enabled) throw new SurveyError(503, COLLECTION_DISABLED_MESSAGE, COLLECTION_DISABLED);
  return state.keyring;
}

/**
 * Politique de démarrage. En production : clé absente = démarrage autorisé, collecte désactivée ; clé présente mais invalide
 * (trop courte, égale à un secret de jetons, version ou JSON invalide…) = ErasureKeyError, donc échec du démarrage.
 * Hors production, rien n'est exigé (comportement historique des tests).
 */
export function startupCollectionState(production: boolean, env: NodeJS.ProcessEnv = process.env): CollectionState {
  if (!production) return collectionState(env);
  const keyring = loadErasureKeyring(env); // lève ErasureKeyError si une clé est présente mais invalide
  return keyring ? { enabled: true, keyring } : { enabled: false, reason: 'erasure_key_absent' };
}

/** Garde de route : refuse la requête (503) avant toute validation de corps ou accès à la base si la collecte est désactivée. */
export function collectionGate(_req: Request, res: Response, next: NextFunction): void {
  if (collectionState().enabled) return next();
  res.status(503).json({ success: false, error: COLLECTION_DISABLED_MESSAGE, message: COLLECTION_DISABLED_MESSAGE, code: COLLECTION_DISABLED });
}

/**
 * Prérequis de PUBLICATION (CLI seed-questionnaire) : clé d'effacement valide, confirmation juridique explicite, registre d'effacement désigné.
 * Retourne la liste des prérequis manquants (vide = autorisé). Ne vérifie PAS l'existence réelle de la table de registre (aucun accès AWS ici).
 */
export function publicationPrerequisitesMissing(env: NodeJS.ProcessEnv, ledgerConfigured: boolean): string[] {
  const missing: string[] = [];
  if (!collectionState(env).enabled) missing.push('SURVEY_ERASURE_HMAC_KEY (present and valid)');
  if (env.SURVEY_CONFIRM_PUBLISH_V1 !== 'legal-consent-validated') missing.push('SURVEY_CONFIRM_PUBLISH_V1=legal-consent-validated');
  if (!ledgerConfigured) missing.push('--ledger-table <name> (or --ledger-file <path> for synthetic tests)');
  return missing;
}
