import { PRIVACY_THRESHOLD, csvCell, percent, suppressCounts, suppressTable, toCsv } from '../../src/survey/reporting';

describe('seuil de confidentialité', () => {
  it('le seuil est de 5', () => expect(PRIVACY_THRESHOLD).toBe(5));

  it('masque les effectifs de 1 à 4, conserve 0 et les effectifs ≥ 5', () => {
    expect(suppressCounts([0, 1, 4, 5, 9], false)).toEqual({ counts: [0, null, null, 5, 9], suppressed: true });
    expect(suppressCounts([0, 5, 6], false)).toEqual({ counts: [0, 5, 6], suppressed: false });
  });

  it('choix unique : une seule cellule masquée se déduirait du total, la plus petite autre cellule non nulle l\'est aussi', () => {
    expect(suppressCounts([3, 7, 12, 0], true)).toEqual({ counts: [null, null, 12, 0], suppressed: true });
    // Deux cellules déjà masquées : rien de plus.
    expect(suppressCounts([3, 2, 12], true).counts).toEqual([null, null, 12]);
    // Choix multiples (cellules non exclusives) : pas de suppression complémentaire.
    expect(suppressCounts([3, 7, 12], false).counts).toEqual([null, 7, 12]);
  });

  it('jamais d\'effectif exposé entre 1 et 4, quelle que soit la combinaison (exhaustif sur 4 cellules de 0 à 8)', () => {
    for (let a = 0; a <= 8; a++) for (let b = 0; b <= 8; b++) for (let c = 0; c <= 8; c++) for (let d = 0; d <= 8; d++) {
      for (const ex of [true, false]) {
        for (const v of suppressCounts([a, b, c, d], ex).counts) expect(v === null || v === 0 || v >= 5).toBe(true);
        // Choix unique : jamais exactement UNE cellule masquée avec un total déductible, sauf s'il n'y a rien d'autre à masquer.
        if (ex) {
          const out = suppressCounts([a, b, c, d], true).counts;
          const masked = out.filter((v) => v === null).length;
          const otherNonZero = out.filter((v) => v !== null && v > 0).length;
          if (masked === 1) expect(otherNonZero).toBe(0);
        }
      }
    }
  });

  it('pourcentage : entier, nul si la cellule ou le total est masqué', () => {
    expect(percent(7, 18)).toBe(39);
    expect(percent(null, 18)).toBeNull();
    expect(percent(7, null)).toBeNull();
    expect(percent(0, 10)).toBe(0);
  });
});

describe('CSV', () => {
  it('échappe guillemets, séparateurs et retours à la ligne', () => {
    expect(csvCell('a;b', ';')).toBe('"a;b"');
    expect(csvCell('a,b', ',')).toBe('"a,b"');
    expect(csvCell('a,b', ';')).toBe('a,b');
    expect(csvCell('dit "oui"', ',')).toBe('"dit ""oui"""');
    expect(csvCell('l1\nl2', ',')).toBe('"l1\nl2"');
    expect(csvCell(null, ',')).toBe('');
    expect(csvCell(42, ',')).toBe('42');
  });

  it('neutralise l\'injection de formule dans un tableur', () => {
    for (const v of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '\tx', '\rx']) expect(csvCell(v, ';').replace(/^"|"$/g, '')).toMatch(/^'/);
    expect(csvCell('normal', ';')).toBe('normal');
  });

  it('assemble des lignes terminées par CRLF', () => {
    expect(toCsv([['a', 'b'], [1, 'x;y']], ';')).toBe('a;b\r\n1;"x;y"\r\n');
  });
});

describe('suppressTable : recoupement avec les effectifs publiés par ailleurs', () => {

  it('une cellule masquée seule dans une ligne partagée est complétée par la plus petite autre cellule non nulle', () => {
    expect(suppressTable([[2, 6, 9], [10, 10, 10]], true, false)).toEqual([[null, null, 9], [10, 10, 10]]);
  });
  it('idem sur les colonnes, et jusqu\'à stabilité (le complément peut créer un nouveau cas)', () => {
    const t = suppressTable([[2, 8, 9], [7, 8, 9], [9, 9, 9]], true, true);
    for (let i = 0; i < 3; i++) { expect(t[i].filter((v: number | null) => v === null).length).not.toBe(1); }
    for (let j = 0; j < 3; j++) { expect(t.map((r: Array<number | null>) => r[j]).filter((v: number | null) => v === null).length).not.toBe(1); }
  });
  it('sans partage (choix multiples) : seulement le seuil, aucune cellule en plus', () => {
    expect(suppressTable([[2, 6, 9]], false, false)).toEqual([[null, 6, 9]]);
  });
  it('les zéros ne sont jamais masqués ni utilisés comme complément', () => {
    expect(suppressTable([[2, 0, 9]], true, false)).toEqual([[null, 0, null]]);
  });
});
