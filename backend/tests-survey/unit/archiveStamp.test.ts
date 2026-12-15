// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stampZipComment } = require('../../../scripts/make-survey-archive.js') as { stampZipComment: (zip: Buffer, commit: string) => Buffer };

const COMMIT = 'a4f74b6ede4348678dfe3edebce5d48ffbb88cc5';
/** ZIP vide valide : seul l'enregistrement de fin de 22 octets, sans commentaire. */
const emptyZip = () => {
  const b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0);
  return b;
};

describe('commentaire du ZIP de build = SHA du commit', () => {
  it('ajoute exactement les 40 caractères du commit et la longueur de commentaire 40', () => {
    const z = stampZipComment(emptyZip(), COMMIT);
    expect(z.length).toBe(22 + 40);
    expect(z.readUInt16LE(20)).toBe(40);
    expect(z.subarray(z.length - 40).toString('ascii')).toBe(COMMIT);
  });
  it('est lisible comme le fait le buildspec (62 derniers octets : signature 504b0506, longueur 2800, commentaire)', () => {
    const z = stampZipComment(emptyZip(), COMMIT);
    const tail = z.subarray(z.length - 62);
    expect(tail.subarray(0, 4).toString('hex')).toBe('504b0506');
    expect(tail.subarray(20, 22).toString('hex')).toBe('2800');
    expect(tail.subarray(22).toString('ascii')).toBe(COMMIT);
  });
  it('refuse un commit invalide, un ZIP déjà commenté et un fichier sans enregistrement de fin', () => {
    expect(() => stampZipComment(emptyZip(), 'abc')).toThrow(/40-character/);
    expect(() => stampZipComment(emptyZip(), COMMIT.toUpperCase())).toThrow();
    expect(() => stampZipComment(stampZipComment(emptyZip(), COMMIT), COMMIT)).toThrow(/end record/);
    expect(() => stampZipComment(Buffer.from('not a zip at all, but long enough......'), COMMIT)).toThrow(/end record/);
  });
});
