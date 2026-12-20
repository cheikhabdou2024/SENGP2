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
  /** Échecs de connexion par couple (e-mail normalisé, adresse) : un tiers ne peut pas bloquer un compte depuis une autre adresse (migration 017). */
  loginPairFailure: { limit: 5, alert: 4 },
  /** Plafond global d'échecs par compte (e-mail normalisé), toutes adresses confondues : garde-fou contre une attaque répartie. */
  loginAccountFailure: { limit: 50, alert: 40 },
  /** Échecs de connexion par adresse (IPv6 regroupée en /64). */
  loginIpFailure: { limit: 150, alert: 75 },
  /** Toutes les tentatives de connexion par adresse, succès compris. */
  loginIpTotal: { limit: 300, alert: 150 },
  /** Lectures authentifiées par compte. */
  read: { limit: 600 },
  /** Écritures authentifiées par compte. */
  write: { limit: 120 },
} as const satisfies Record<string, Threshold>;
