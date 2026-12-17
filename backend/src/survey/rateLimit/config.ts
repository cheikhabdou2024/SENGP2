/**
 * Seuils du limiteur Survey, centralisés ICI (jamais dispersés dans les routes). Fenêtre : 15 minutes, glissante et EXACTE,
 * calculée en base sur des événements horodatés (voir migration 007). Référence de dimensionnement : 40 utilisateurs derrière
 * une seule adresse. Valeurs initiales prudentes, à éprouver : l'alerte n'enregistre ni IP ni e-mail, seulement le compartiment.
 */
export interface Threshold {
  /** Nombre maximal d'événements comptés dans la fenêtre. */
  limit: number;
  /** Seuil d'alerte (journalisé une fois, au franchissement) ; absent pour les lectures et écritures. */
  alert?: number;
}

export const RATE_WINDOW_MINUTES = 15;

export const THRESHOLDS = {
  /** Échecs de connexion par compte (e-mail normalisé). */
  loginAccountFailure: { limit: 5, alert: 4 },
  /** Échecs de connexion par adresse (IPv6 regroupée en /64). */
  loginIpFailure: { limit: 150, alert: 75 },
  /** Toutes les tentatives de connexion par adresse, succès compris. */
  loginIpTotal: { limit: 300, alert: 150 },
  /** Lectures authentifiées par compte. */
  read: { limit: 600 },
  /** Écritures authentifiées par compte. */
  write: { limit: 120 },
} as const satisfies Record<string, Threshold>;
