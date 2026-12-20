import crypto from 'crypto';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { AuditActor, surveyAudit } from './audit';
import { createAccount } from './accounts.service';
import { inviteAccount } from './tokens.service';

/**
 * Import CSV de comptes (phase 5, administrateur). Deux temps : APERÇU (aucune écriture, rapport ligne par ligne) puis CRÉATION (mêmes contrôles refaits,
 * superviseurs d'abord, puis enquêteurs rattachés ; chaque compte reçoit une invitation et un mot de passe aléatoire que personne ne connaît).
 * Colonnes : email, full_name, role (investigator | supervisor), supervisor_email (facultatif, enquêteurs), zone (facultatif). Séparateur « ; » ou « , ».
 */
export const IMPORT_MAX_ROWS = 40; // chiffrement des mots de passe : 100 comptes dépassent 120 s (504) sur l'instance actuelle, 40 passent en 30 à 60 s (mesuré en formation, 17/12/2026)
export const IMPORT_MAX_BYTES = 100_000;

export interface ImportRow {
  line: number;
  email: string;
  full_name: string;
  role: string;
  supervisor_email: string;
  zone: string;
  status: 'ok' | 'error';
  errors: string[];
  result?: 'created' | 'failed';
  invitation_sent?: boolean;
}

/** Analyse CSV (guillemets, séparateur détecté, sauts de ligne CRLF/LF). */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const first = src.split(/\r?\n/, 1)[0] || '';
  const sep = (first.match(/;/g) || []).length >= (first.match(/,/g) || []).length ? ';' : ',';
  const rows: string[][] = [];
  let row: string[] = [], cell = '', q = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += c;
    } else if (c === '"') q = true;
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const EMAIL = /^[^\s@<>"]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;
const ROLE: Record<string, 'investigator' | 'supervisor'> = { investigator: 'investigator', enqueteur: 'investigator', 'enquêteur': 'investigator', supervisor: 'supervisor', superviseur: 'supervisor' };
/** Neutralise l'injection de formule si le rapport d'erreurs est rouvert dans un tableur. */
const clean = (s: string) => s.trim().replace(/^[=+\-@\t\r]+/, '');

export async function validateImport(csv: string): Promise<{ rows: ImportRow[]; ok: number; errors: number }> {
  if (typeof csv !== 'string' || !csv.trim()) throw new SurveyError(400, 'The file is empty', 'IMPORT_EMPTY');
  if (Buffer.byteLength(csv, 'utf8') > IMPORT_MAX_BYTES) throw new SurveyError(413, 'The file is too large', 'IMPORT_TOO_LARGE');
  const table = parseCsv(csv);
  const header = table[0].map((h) => h.trim().toLowerCase());
  for (const need of ['email', 'full_name', 'role']) if (!header.includes(need)) throw new SurveyError(400, `Missing column: ${need}`, 'IMPORT_BAD_HEADER');
  const data = table.slice(1);
  if (!data.length) throw new SurveyError(400, 'The file has no data row', 'IMPORT_EMPTY');
  if (data.length > IMPORT_MAX_ROWS) throw new SurveyError(413, `At most ${IMPORT_MAX_ROWS} rows per import`, 'IMPORT_TOO_LARGE');
  const col = (r: string[], name: string) => (r[header.indexOf(name)] || '').trim();
  const pool = getSurveyPool();
  const existing = new Set((await pool.query(`SELECT lower(email) AS e FROM survey.accounts`)).rows.map((r) => r.e as string));
  const sups = new Map<string, boolean>((await pool.query(`SELECT lower(email) AS e FROM survey.accounts WHERE role = 'supervisor' AND status = 'active'`)).rows.map((r) => [r.e as string, true]));
  const seen = new Set<string>();
  const rows: ImportRow[] = data.map((r, i) => {
    const row: ImportRow = { line: i + 2, email: col(r, 'email').toLowerCase(), full_name: clean(col(r, 'full_name')), role: '', supervisor_email: col(r, 'supervisor_email').toLowerCase(), zone: clean(col(r, 'zone')), status: 'ok', errors: [] };
    const role = ROLE[col(r, 'role').toLowerCase()];
    row.role = role || col(r, 'role');
    if (!EMAIL.test(row.email)) row.errors.push('invalid_email');
    else if (existing.has(row.email)) row.errors.push('email_already_used');
    else if (seen.has(row.email)) row.errors.push('duplicate_in_file');
    seen.add(row.email);
    if (row.full_name.length < 2 || row.full_name.length > 160) row.errors.push('invalid_full_name');
    if (!role) row.errors.push('invalid_role');
    if (row.zone.length > 120) row.errors.push('invalid_zone');
    if (role === 'supervisor' && row.supervisor_email) row.errors.push('supervisor_cannot_have_supervisor');
    return row;
  });
  // Les superviseurs du fichier (sans erreur) peuvent être référencés par les enquêteurs du même fichier.
  for (const r of rows) if (r.role === 'supervisor' && !r.errors.length) sups.set(r.email, true);
  for (const r of rows) {
    if (r.role === 'investigator' && r.supervisor_email && !sups.has(r.supervisor_email)) r.errors.push('unknown_supervisor');
    r.status = r.errors.length ? 'error' : 'ok';
  }
  return { rows, ok: rows.filter((r) => r.status === 'ok').length, errors: rows.filter((r) => r.status === 'error').length };
}

/** Création : refusée en bloc s'il reste une erreur (aucune création partielle surprise) ; sinon superviseurs puis enquêteurs, avec invitation. */
export async function commitImport(csv: string, actor: AuditActor) {
  const v = await validateImport(csv);
  if (v.errors) throw new SurveyError(409, 'Fix the errors reported by the preview first', 'IMPORT_HAS_ERRORS', v.rows.filter((r) => r.status === 'error').map((r) => ({ field: `line ${r.line}`, code: r.errors.join(',') })));
  const pool = getSurveyPool();
  const ids = new Map<string, string>();
  const order = [...v.rows.filter((r) => r.role === 'supervisor'), ...v.rows.filter((r) => r.role === 'investigator')];
  for (const r of order) {
    try {
      let supervisorId: string | null = null;
      if (r.role === 'investigator' && r.supervisor_email) {
        supervisorId = ids.get(r.supervisor_email) || (await pool.query(`SELECT id FROM survey.accounts WHERE lower(email) = $1 AND role = 'supervisor' AND status = 'active'`, [r.supervisor_email])).rows[0]?.id || null;
      }
      const acc = await createAccount({ email: r.email, full_name: r.full_name, role: r.role as 'investigator' | 'supervisor', password: crypto.randomBytes(24).toString('base64url'), zone: r.zone || null, supervisor_id: supervisorId }, actor.id);
      ids.set(r.email, acc.id);
      r.result = 'created';
      r.invitation_sent = (await inviteAccount(acc.id, actor.id)).sent;
    } catch {
      r.result = r.result || 'failed';
    }
  }
  const created = v.rows.filter((r) => r.result === 'created').length;
  await surveyAudit(actor, 'accounts.imported', undefined, undefined, { rows: v.rows.length, created, failed: v.rows.length - created });
  return { rows: v.rows.sort((a, b) => a.line - b.line), created, failed: v.rows.length - created, invitations_sent: v.rows.filter((r) => r.invitation_sent).length };
}
