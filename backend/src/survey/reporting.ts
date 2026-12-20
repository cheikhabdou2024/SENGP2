/**
 * Résultats (phase 4) : règles PURES de confidentialité et de mise en forme. Aucune base de données ici.
 *
 * Seuil de confidentialité : une cellule dont l'effectif est strictement compris entre 0 et 4 n'est JAMAIS exposée (valeur nulle) ;
 * un zéro est exact et reste affiché. Pour une répartition à choix UNIQUE dont le total est connu, une seule cellule masquée se déduirait
 * du total : la plus petite autre cellule non nulle est alors masquée aussi (suppression complémentaire).
 */
export const PRIVACY_THRESHOLD = 5;

export type Basis = 'retained' | 'valid' | 'all';
export const BASES: readonly Basis[] = ['retained', 'valid', 'all'];

export interface SuppressedCounts {
  counts: Array<number | null>;
  /** Vrai si au moins une cellule a été masquée (seuil ou suppression complémentaire). */
  suppressed: boolean;
}

/** Masque les effectifs inférieurs au seuil. `exclusive` : les cellules sont exclusives entre elles et leur total est affiché (choix unique). */
export function suppressCounts(counts: number[], exclusive: boolean, k: number = PRIVACY_THRESHOLD): SuppressedCounts {
  const out: Array<number | null> = counts.map((c) => (c > 0 && c < k ? null : c));
  let masked = out.filter((c) => c === null).length;
  if (exclusive && masked === 1) {
    // Le total étant affiché, la cellule masquée serait déduite : on masque aussi la plus petite autre cellule non nulle.
    let best = -1;
    out.forEach((c, i) => { if (c !== null && c > 0 && (best < 0 || c < (out[best] as number))) best = i; });
    if (best >= 0) { out[best] = null; masked += 1; }
  }
  return { counts: out, suppressed: masked > 0 };
}

/**
 * Tableau croisé : masque les cellules sous le seuil, puis applique la suppression COMPLÉMENTAIRE sur chaque ligne (si les cellules d'une ligne se partagent les mêmes
 * personnes : question en colonne à choix unique) et sur chaque colonne (question en ligne à choix unique), jusqu'à stabilité. Les effectifs de chaque option sont publiés
 * ailleurs (répartition par question) : sans cela, une cellule masquée seule se déduirait par différence (revue de sécurité du 17/12/2026).
 */
export function suppressTable(table: number[][], rowLinesExclusive: boolean, colLinesExclusive: boolean, k: number = PRIVACY_THRESHOLD): Array<Array<number | null>> {
  const out: Array<Array<number | null>> = table.map((r) => r.map((c) => (c > 0 && c < k ? null : c)));
  const nRows = out.length;
  const nCols = nRows ? out[0].length : 0;
  const fix = (cells: Array<[number, number]>): boolean => {
    if (cells.filter(([i, j]) => out[i][j] === null).length !== 1) return false;
    let best: [number, number] | null = null;
    for (const [i, j] of cells) {
      const v = out[i][j];
      if (v !== null && v > 0 && (!best || v < (out[best[0]][best[1]] as number))) best = [i, j];
    }
    if (!best) return false;
    out[best[0]][best[1]] = null;
    return true;
  };
  let changed = true;
  while (changed) {
    changed = false;
    if (rowLinesExclusive) for (let i = 0; i < nRows; i++) changed = fix(Array.from({ length: nCols }, (_, j) => [i, j] as [number, number])) || changed;
    if (colLinesExclusive) for (let j = 0; j < nCols; j++) changed = fix(Array.from({ length: nRows }, (_, i) => [i, j] as [number, number])) || changed;
  }
  return out;
}

/** Pourcentage entier d'une cellule visible parmi les répondants à la question ; null si la cellule ou le total est masqué. */
export function percent(count: number | null, answered: number | null): number | null {
  if (count === null || !answered) return null;
  return Math.round((count / answered) * 100);
}

// --- CSV -------------------------------------------------------------------------------------------

/** Neutralise l'injection de formule dans un tableur (=, +, -, @, tabulation, retour chariot en tête de cellule). */
export function csvCell(value: unknown, sep: string): string {
  let s = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return s.includes('"') || s.includes(sep) || s.includes('\n') || s.includes('\r') ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: unknown[][], sep: string): string {
  return rows.map((r) => r.map((v) => csvCell(v, sep)).join(sep)).join('\r\n') + '\r\n';
}

/** Colonnes de l'export de données (aucune donnée d'identité : ni nom, ni contact, ni référence d'effacement, ni texte libre). */
export const EXPORT_BASE_COLUMNS = [
  'response_id', 'campaign_id', 'investigator_id', 'zone', 'submitted_date', 'duration_seconds', 'language', 'questionnaire_version', 'review_status', 'auto_flags',
] as const;
