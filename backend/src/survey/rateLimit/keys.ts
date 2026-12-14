import crypto from 'crypto';
import net from 'net';

/**
 * Clés du limiteur : HMAC-SHA-256 d'une valeur normalisée, avec une sous-clé issue de HKDF-SHA-256 à partir de SURVEY_JWT_SECRET
 * et d'un contexte propre à Survey. Les domaines `ip`, `email`, `account` et `erasure` sont SÉPARÉS : la même valeur ne donne pas la même clé.
 * Aucune adresse IP ni adresse e-mail n'est stockée ou journalisée en clair.
 */
export type KeyDomain = 'ip' | 'email' | 'account' | 'erasure';

const SALT = Buffer.from('sengp-survey/rate-limiter/v1', 'utf8');
const derived = new Map<string, Buffer>();

function subkey(secret: string, domain: KeyDomain): Buffer {
  const id = `${domain}:${crypto.createHash('sha256').update(secret).digest('hex')}`;
  let k = derived.get(id);
  if (!k) {
    k = Buffer.from(crypto.hkdfSync('sha256', secret, SALT, `domain:${domain}`, 32));
    derived.set(id, k);
  }
  return k;
}

export function hmacKey(secret: string, domain: KeyDomain, value: string): Buffer {
  return crypto.createHmac('sha256', subkey(secret, domain)).update(value, 'utf8').digest();
}

/** Même normalisation partout : espaces retirés aux extrémités, minuscules. */
export function normalizeEmail(email: string): string {
  return String(email).trim().toLowerCase();
}

function expandIPv6(addr: string): number[] | null {
  const a = addr.split('%')[0];
  if (!net.isIPv6(a)) return null;
  let head = a;
  let tailV4: number[] = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (m) {
    const o = m[2].split('.').map(Number);
    tailV4 = [(o[0] << 8) | o[1], (o[2] << 8) | o[3]];
    head = m[1] + '0:0';
  }
  const [l, r = ''] = head.split('::');
  const left = l ? l.split(':') : [];
  const right = head.includes('::') ? (r ? r.split(':') : []) : [];
  const fill = head.includes('::') ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(Math.max(fill, 0)).fill('0'), ...right].map((g) => parseInt(g || '0', 16));
  if (tailV4.length) {
    groups[6] = tailV4[0];
    groups[7] = tailV4[1];
  }
  return groups.length === 8 ? groups : null;
}

/**
 * Valeur normalisée d'une adresse cliente : IPv4 telle quelle ; IPv4 « mappée » ramenée à l'IPv4 ; IPv6 regroupée sur ses 64
 * premiers bits (un même abonné reçoit un /64 entier). Valeur absente ou illisible : `unknown` (compartiment commun, jamais exemptée).
 */
export function normalizeIp(raw: string | undefined | null): string {
  if (!raw) return 'unknown';
  const v = raw.trim();
  if (net.isIPv4(v)) return v;
  const g = expandIPv6(v);
  if (!g) return 'unknown';
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  return 'v6:' + g.slice(0, 4).map((x) => x.toString(16).padStart(4, '0')).join(':');
}
