import bcrypt from 'bcryptjs';
import { getSurveyPool } from './db';
import { SurveyError } from './errors';
import { SURVEY_ROLES, SurveyRole } from './permissions';

const MIN_PASSWORD = 10;
const MAX_PASSWORD = 72; // limite de bcrypt

// En production, le coût factice doit être identique au coût des comptes réels afin de limiter l'énumération par temporisation.
const rounds = (): number => {
  const raw = process.env.BCRYPT_ROUNDS || '12';
  if (!/^\d+$/.test(raw)) throw new Error('BCRYPT_ROUNDS must be an integer');
  const value = Number(raw);
  const minimum = process.env.NODE_ENV === 'production' ? 10 : 4;
  if (!Number.isInteger(value) || value < minimum || value > 14) throw new Error(`BCRYPT_ROUNDS must be between ${minimum} and 14`);
  return value;
};
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', rounds());

export interface SurveyAccount {
  id: string;
  email: string;
  full_name: string;
  phone: string | null;
  role: SurveyRole;
  status: 'active' | 'suspended' | 'disabled';
  supervisor_id: string | null;
  zone: string | null;
  must_change_password: boolean;
  last_login_at: string | null;
  created_at: string;
}

const PUBLIC_COLUMNS = `id, email, full_name, phone, role, status, supervisor_id, zone,
  must_change_password, last_login_at, created_at`;

export function checkPasswordPolicy(password: unknown): string {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
    throw new SurveyError(400, `Password must be at least ${MIN_PASSWORD} characters long`);
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_PASSWORD) {
    throw new SurveyError(400, `Password must be at most ${MAX_PASSWORD} bytes long`);
  }
  return password;
}

export interface CreateAccountInput {
  email: string;
  full_name: string;
  role: SurveyRole;
  password: string;
  phone?: string | null;
  zone?: string | null;
  supervisor_id?: string | null;
}

async function assertSupervisor(supervisorId: string): Promise<void> {
  const r = await getSurveyPool().query(
    `SELECT 1 FROM survey.accounts WHERE id = $1 AND role = 'supervisor' AND status = 'active'`,
    [supervisorId]
  );
  if (!r.rowCount) throw new SurveyError(400, 'supervisor_id must reference an active supervisor');
}

export async function createAccount(input: CreateAccountInput, createdBy: string | null): Promise<SurveyAccount> {
  if (!SURVEY_ROLES.includes(input.role)) throw new SurveyError(400, 'Invalid role');
  checkPasswordPolicy(input.password);
  const email = String(input.email).trim().toLowerCase();
  if (input.supervisor_id) {
    if (input.role !== 'investigator') throw new SurveyError(400, 'Only an investigator can have a supervisor');
    await assertSupervisor(input.supervisor_id);
  }
  const hash = await bcrypt.hash(input.password, rounds());
  try {
    const r = await getSurveyPool().query(
      `INSERT INTO survey.accounts (email, full_name, phone, password_hash, role, zone, supervisor_id, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       RETURNING ${PUBLIC_COLUMNS}`,
      [email, input.full_name.trim(), input.phone || null, hash, input.role, input.zone || null, input.supervisor_id || null, createdBy]
    );
    return r.rows[0];
  } catch (e: any) {
    if (e?.code === '23505') throw new SurveyError(409, 'An account with this email already exists');
    throw e;
  }
}

export async function getAccount(id: string): Promise<SurveyAccount | null> {
  const r = await getSurveyPool().query(`SELECT ${PUBLIC_COLUMNS} FROM survey.accounts WHERE id = $1`, [id]);
  return r.rows[0] || null;
}

/** Un supervisor ne voit que son équipe ; un survey_admin voit tout le monde. */
export async function listAccounts(viewer: { id: string; role: SurveyRole }): Promise<SurveyAccount[]> {
  if (viewer.role === 'survey_admin') {
    return (await getSurveyPool().query(`SELECT ${PUBLIC_COLUMNS} FROM survey.accounts ORDER BY created_at`)).rows;
  }
  return (
    await getSurveyPool().query(
      `SELECT ${PUBLIC_COLUMNS} FROM survey.accounts WHERE supervisor_id = $1 ORDER BY created_at`,
      [viewer.id]
    )
  ).rows;
}

export interface UpdateAccountInput {
  full_name?: string;
  email?: string;
  phone?: string | null;
  zone?: string | null;
  role?: SurveyRole;
  status?: 'active' | 'suspended' | 'disabled';
  supervisor_id?: string | null;
}

/** Garde-fou : le dernier survey_admin actif ne peut être ni rétrogradé ni suspendu. */
async function assertNotLastAdmin(id: string): Promise<void> {
  const r = await getSurveyPool().query(
    `SELECT COUNT(*)::int AS n FROM survey.accounts WHERE role = 'survey_admin' AND status = 'active' AND id <> $1`,
    [id]
  );
  if (r.rows[0].n === 0) throw new SurveyError(409, 'The last active survey_admin cannot be demoted or suspended');
}

export async function updateAccount(id: string, patch: UpdateAccountInput, actorId: string): Promise<SurveyAccount> {
  const current = await getAccount(id);
  if (!current) throw new SurveyError(404, 'Account not found');
  const roleChanges = patch.role !== undefined && patch.role !== current.role;
  const statusChanges = patch.status !== undefined && patch.status !== current.status;
  if (id === actorId && (roleChanges || statusChanges)) {
    throw new SurveyError(403, 'You cannot change your own role or status');
  }
  if (patch.role !== undefined && !SURVEY_ROLES.includes(patch.role)) throw new SurveyError(400, 'Invalid role');
  const nextRole = patch.role ?? current.role;
  if (current.role === 'survey_admin' && ((roleChanges && nextRole !== 'survey_admin') || (statusChanges && patch.status !== 'active'))) {
    await assertNotLastAdmin(id);
  }
  let supervisorId = patch.supervisor_id === undefined ? current.supervisor_id : patch.supervisor_id;
  if (nextRole !== 'investigator') supervisorId = null;
  if (supervisorId && supervisorId !== current.supervisor_id) await assertSupervisor(supervisorId);

  // Un changement de rôle ou de statut coupe aussitôt les sessions ouvertes de ce compte.
  const bump = roleChanges || statusChanges;
  const nextEmail = patch.email === undefined ? null : String(patch.email).trim().toLowerCase();
  let r;
  try {
    r = await getSurveyPool().query(
    `UPDATE survey.accounts SET
        full_name = COALESCE($2, full_name),
        email = COALESCE($11, email),
        phone = CASE WHEN $3::boolean THEN $4 ELSE phone END,
        zone = CASE WHEN $5::boolean THEN $6 ELSE zone END,
        role = $7, status = $8, supervisor_id = $9,
        token_version = token_version + $10, updated_at = NOW()
      WHERE id = $1
      RETURNING ${PUBLIC_COLUMNS}`,
    [
      id,
      patch.full_name?.trim() || null,
      patch.phone !== undefined, patch.phone ?? null,
      patch.zone !== undefined, patch.zone ?? null,
      nextRole, patch.status ?? current.status, supervisorId,
      bump ? 1 : 0,
      nextEmail,
    ]
  );
  } catch (e: any) {
    if (e?.code === '23505') throw new SurveyError(409, 'An account with this email already exists');
    throw e;
  }
  return r.rows[0];
}

// ---------------------------------------------------------------------------------------------
// Enquêteurs (phase 3.5). Mêmes table, mêmes règles et mêmes fonctions que les comptes : ces fonctions ne font que RESTREINDRE
// aux comptes de rôle `investigator` (le rôle est imposé ici, jamais choisi par l'appelant) et ajouter la lecture filtrée.
// ---------------------------------------------------------------------------------------------
export const ACCOUNT_STATUSES = ['active', 'suspended', 'disabled'] as const;
export type AccountStatus = (typeof ACCOUNT_STATUSES)[number];

export interface InvestigatorListOptions {
  q?: string;
  status?: AccountStatus;
  zone?: string;
  limit: number;
  offset: number;
}

/**
 * Liste paginée des enquêteurs (rôle `investigator` UNIQUEMENT). La recherche porte sur le nom et l'e-mail, sans casse ni accents
 * (survey.fold_text) et littéralement (aucun caractère générique). Le récapitulatif et la liste des zones couvrent TOUS les
 * enquêteurs, quels que soient la recherche, les filtres et la page : ce sont des agrégats PostgreSQL, pas un décompte de la page.
 */
export async function listInvestigators(o: InvestigatorListOptions) {
  const pool = getSurveyPool();
  const where: string[] = [`role = 'investigator'`];
  const params: unknown[] = [];
  const add = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (o.q) {
    const p = add(o.q);
    where.push(`(strpos(survey.fold_text(full_name), survey.fold_text(${p})) > 0 OR strpos(survey.fold_text(email), survey.fold_text(${p})) > 0)`);
  }
  if (o.status) where.push(`status = ${add(o.status)}`);
  if (o.zone) where.push(`zone = ${add(o.zone)}`);
  const w = `WHERE ${where.join(' AND ')}`;
  const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.accounts ${w}`, params)).rows[0].n as number;
  const items = (
    await pool.query(
      `SELECT ${PUBLIC_COLUMNS} FROM survey.accounts ${w}
        ORDER BY survey.fold_text(full_name), created_at, id LIMIT ${add(o.limit)} OFFSET ${add(o.offset)}`,
      params
    )
  ).rows as SurveyAccount[];
  const summary = (
    await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended,
              COUNT(*) FILTER (WHERE status = 'disabled')::int AS disabled
         FROM survey.accounts WHERE role = 'investigator'`
    )
  ).rows[0];
  const zones = (
    await pool.query(`SELECT DISTINCT zone FROM survey.accounts WHERE role = 'investigator' AND zone IS NOT NULL AND zone <> '' ORDER BY zone`)
  ).rows.map((r) => r.zone as string);
  return { items, total, limit: o.limit, offset: o.offset, summary, zones };
}

export interface InvestigatorDetail extends SurveyAccount {
  supervisor: { id: string; full_name: string; status: AccountStatus } | null;
}

/** Fiche d'un enquêteur. Un identifiant qui n'est pas celui d'un enquêteur (administrateur, superviseur) donne 404 : ces comptes n'existent pas pour cet écran. */
export async function getInvestigator(id: string): Promise<InvestigatorDetail> {
  const r = await getSurveyPool().query(
    `SELECT ${PUBLIC_COLUMNS.split(',').map((c) => `a.${c.trim()}`).join(', ')},
            s.id AS sup_id, s.full_name AS sup_name, s.status AS sup_status
       FROM survey.accounts a LEFT JOIN survey.accounts s ON s.id = a.supervisor_id
      WHERE a.id = $1 AND a.role = 'investigator'`,
    [id]
  );
  if (!r.rowCount) throw new SurveyError(404, 'Investigator not found');
  const { sup_id, sup_name, sup_status, ...account } = r.rows[0];
  return { ...(account as SurveyAccount), supervisor: sup_id ? { id: sup_id, full_name: sup_name, status: sup_status } : null };
}

export interface CreateInvestigatorInput {
  email: string;
  full_name: string;
  password: string;
  zone?: string | null;
  supervisor_id?: string | null;
}

/** Création : le rôle est FIXÉ à `investigator` ici ; mot de passe, e-mail unique et superviseur actif sont contrôlés par createAccount (must_change_password reste TRUE). */
export async function createInvestigator(input: CreateInvestigatorInput, createdBy: string): Promise<SurveyAccount> {
  return createAccount(
    { email: input.email, full_name: input.full_name, password: input.password, zone: input.zone?.trim() || null, supervisor_id: input.supervisor_id || null, role: 'investigator' },
    createdBy
  );
}

export interface UpdateInvestigatorInput {
  full_name?: string;
  email?: string;
  zone?: string | null;
  supervisor_id?: string | null;
}

/** Modification des informations d'un enquêteur : ni le rôle ni le statut ne passent par ici. */
export async function updateInvestigator(id: string, patch: UpdateInvestigatorInput, actorId: string): Promise<InvestigatorDetail> {
  await getInvestigator(id); // 404 si ce n'est pas un enquêteur
  await updateAccount(
    id,
    {
      full_name: patch.full_name,
      email: patch.email,
      zone: patch.zone === undefined ? undefined : patch.zone?.trim() || null,
      supervisor_id: patch.supervisor_id,
    },
    actorId
  );
  return getInvestigator(id);
}

/**
 * Suspension / réactivation d'un enquêteur : active <-> suspended uniquement. Un compte désactivé n'est jamais réactivé (ni
 * suspendu) depuis ici. Écriture atomique (le statut lu est celui qui est remplacé) ; token_version est incrémenté : les sessions
 * ouvertes du compte sont coupées dès la requête suivante.
 */
export async function setInvestigatorStatus(id: string, to: 'active' | 'suspended') {
  const current = await getInvestigator(id);
  await switchStatus(id, 'investigator', current.status, to);
  return { account: await getInvestigator(id), from: current.status };
}

/** Règles communes de suspension / réactivation (enquêteurs et superviseurs) : active <-> suspended, jamais depuis `disabled`, écriture atomique. */
async function switchStatus(id: string, role: SurveyRole, from: AccountStatus, to: 'active' | 'suspended'): Promise<void> {
  if (from === 'disabled') {
    throw new SurveyError(409, 'A disabled account cannot be changed from this screen', 'ACCOUNT_DISABLED');
  }
  if (from === to) throw new SurveyError(409, `The account is already ${to}`, 'ALREADY_IN_STATUS');
  // UNE seule ligne est modifiée : le compte ciblé. Les enquêteurs rattachés à un superviseur ne sont jamais touchés.
  const r = await getSurveyPool().query(
    `UPDATE survey.accounts SET status = $2, token_version = token_version + 1, updated_at = NOW()
      WHERE id = $1 AND role = $4 AND status = $3`,
    [id, to, from, role]
  );
  if (!r.rowCount) throw new SurveyError(409, 'The account status has just changed; reload and retry', 'STATUS_CONFLICT');
}

// ---------------------------------------------------------------------------------------------
// Superviseurs (phase 3.6). Même organisation que les enquêteurs : mêmes table, règles et fonctions, restreintes au rôle `supervisor`
// (imposé ici). Un superviseur n'a jamais de superviseur ; sa suspension ne touche AUCUN enquêteur (rattachements et statuts conservés).
// ---------------------------------------------------------------------------------------------
export interface TeamCounts {
  total: number;
  active: number;
  suspended: number;
  disabled: number;
}
export interface SupervisorListItem extends SurveyAccount {
  /** Enquêteurs rattachés (supervisor_id), par statut : relations réelles, quel que soit le statut du superviseur. */
  team: TeamCounts;
}
const TEAM_JOIN = `LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE i.status = 'active')::int AS active,
           COUNT(*) FILTER (WHERE i.status = 'suspended')::int AS suspended,
           COUNT(*) FILTER (WHERE i.status = 'disabled')::int AS disabled
      FROM survey.accounts i WHERE i.supervisor_id = a.id AND i.role = 'investigator'
  ) t ON TRUE`;
const A_COLUMNS = PUBLIC_COLUMNS.split(',').map((c) => `a.${c.trim()}`).join(', ');
const teamOf = (r: { total: number; active: number; suspended: number; disabled: number }): TeamCounts => ({
  total: r.total, active: r.active, suspended: r.suspended, disabled: r.disabled,
});

/** Liste paginée des superviseurs (rôle `supervisor` UNIQUEMENT), avec l'effectif de chaque équipe. Récapitulatif et zones : agrégats sur TOUS les superviseurs. */
export async function listSupervisors(o: InvestigatorListOptions) {
  const pool = getSurveyPool();
  const where: string[] = [`a.role = 'supervisor'`];
  const params: unknown[] = [];
  const add = (v: unknown) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (o.q) {
    const p = add(o.q);
    where.push(`(strpos(survey.fold_text(a.full_name), survey.fold_text(${p})) > 0 OR strpos(survey.fold_text(a.email), survey.fold_text(${p})) > 0)`);
  }
  if (o.status) where.push(`a.status = ${add(o.status)}`);
  if (o.zone) where.push(`a.zone = ${add(o.zone)}`);
  const w = `WHERE ${where.join(' AND ')}`;
  const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM survey.accounts a ${w}`, params)).rows[0].n as number;
  const rows = (
    await pool.query(
      `SELECT ${A_COLUMNS}, t.total, t.active, t.suspended, t.disabled
         FROM survey.accounts a ${TEAM_JOIN} ${w}
        ORDER BY survey.fold_text(a.full_name), a.created_at, a.id LIMIT ${add(o.limit)} OFFSET ${add(o.offset)}`,
      params
    )
  ).rows;
  const items: SupervisorListItem[] = rows.map(({ total: t, active, suspended, disabled, ...account }) => ({
    ...(account as SurveyAccount),
    team: teamOf({ total: t, active, suspended, disabled }),
  }));
  const summary = (
    await pool.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended,
              COUNT(*) FILTER (WHERE status = 'disabled')::int AS disabled
         FROM survey.accounts WHERE role = 'supervisor'`
    )
  ).rows[0];
  const zones = (
    await pool.query(`SELECT DISTINCT zone FROM survey.accounts WHERE role = 'supervisor' AND zone IS NOT NULL AND zone <> '' ORDER BY zone`)
  ).rows.map((r) => r.zone as string);
  return { items, total, limit: o.limit, offset: o.offset, summary, zones };
}

export interface TeamMember {
  id: string;
  full_name: string;
  zone: string | null;
  status: AccountStatus;
}
export interface SupervisorDetail extends SurveyAccount {
  team: TeamCounts & { members: TeamMember[]; truncated: boolean };
}
export const TEAM_MEMBERS_MAX = 50;

/**
 * Fiche d'un superviseur + équipe rattachée (lecture seule : nom, zone, statut — jamais d'e-mail, de réponse ni de donnée de collecte).
 * Un identifiant qui n'est pas celui d'un superviseur (administrateur, enquêteur) donne 404. L'équipe reste visible même si le superviseur est suspendu.
 */
export async function getSupervisor(id: string): Promise<SupervisorDetail> {
  const pool = getSurveyPool();
  const r = await pool.query(
    `SELECT ${A_COLUMNS}, t.total, t.active, t.suspended, t.disabled FROM survey.accounts a ${TEAM_JOIN} WHERE a.id = $1 AND a.role = 'supervisor'`,
    [id]
  );
  if (!r.rowCount) throw new SurveyError(404, 'Supervisor not found');
  const { total, active, suspended, disabled, ...account } = r.rows[0];
  const members = (
    await pool.query(
      `SELECT id, full_name, zone, status FROM survey.accounts WHERE supervisor_id = $1 AND role = 'investigator'
        ORDER BY survey.fold_text(full_name), created_at, id LIMIT ${TEAM_MEMBERS_MAX + 1}`,
      [id]
    )
  ).rows as TeamMember[];
  return {
    ...(account as SurveyAccount),
    team: { ...teamOf({ total, active, suspended, disabled }), members: members.slice(0, TEAM_MEMBERS_MAX), truncated: members.length > TEAM_MEMBERS_MAX },
  };
}

export interface CreateSupervisorInput {
  email: string;
  full_name: string;
  password: string;
  zone?: string | null;
}

/** Création : le rôle est FIXÉ à `supervisor` et aucun superviseur n'est rattaché (supervisor_id reste NULL) ; mot de passe, e-mail unique et changement obligatoire : createAccount. */
export async function createSupervisor(input: CreateSupervisorInput, createdBy: string): Promise<SurveyAccount> {
  return createAccount(
    { email: input.email, full_name: input.full_name, password: input.password, zone: input.zone?.trim() || null, role: 'supervisor' },
    createdBy
  );
}

export interface UpdateSupervisorInput {
  full_name?: string;
  email?: string;
  zone?: string | null;
}

/** Modification des informations d'un superviseur : ni le rôle, ni le statut, ni un rattachement ne passent par ici. */
export async function updateSupervisor(id: string, patch: UpdateSupervisorInput, actorId: string): Promise<SupervisorDetail> {
  await getSupervisor(id); // 404 si ce n'est pas un superviseur
  await updateAccount(
    id,
    { full_name: patch.full_name, email: patch.email, zone: patch.zone === undefined ? undefined : patch.zone?.trim() || null },
    actorId
  );
  return getSupervisor(id);
}

/** Suspension / réactivation : mêmes règles que pour un enquêteur. Les enquêteurs rattachés ne sont ni suspendus, ni réaffectés, ni modifiés. */
export async function setSupervisorStatus(id: string, to: 'active' | 'suspended') {
  const current = await getSupervisor(id);
  await switchStatus(id, 'supervisor', current.status, to);
  return { account: await getSupervisor(id), from: current.status };
}

/**
 * Réinitialisation par un administrateur : mot de passe provisoire, changement exigé, sessions coupées.
 * Renvoie l'e-mail du compte, pour remettre à zéro son compteur d'échecs dans le limiteur (le journal d'événements en est la seule source).
 */
export async function resetPassword(id: string, newPassword: string): Promise<string> {
  checkPasswordPolicy(newPassword);
  const hash = await bcrypt.hash(newPassword, rounds());
  const r = await getSurveyPool().query(
    `UPDATE survey.accounts SET password_hash = $2, must_change_password = TRUE,
            token_version = token_version + 1, updated_at = NOW()
      WHERE id = $1 RETURNING email`,
    [id, hash]
  );
  if (!r.rowCount) throw new SurveyError(404, 'Account not found');
  return r.rows[0].email;
}

export interface AuthResult {
  account: SurveyAccount;
  token_version: number;
}

/**
 * Vérifie e-mail + mot de passe. Le LIMITEUR (réservation puis finalisation) est géré par l'appelant : cette fonction ne tient plus
 * de compteur d'échecs ni de verrou (les colonnes failed_attempts / locked_until ne sont plus écrites). Un e-mail inconnu subit la
 * même comparaison factice et renvoie la même réponse générique qu'un mauvais mot de passe : aucune énumération de comptes.
 */
export async function verifyCredentials(emailInput: string, password: string): Promise<AuthResult> {
  const email = String(emailInput).trim().toLowerCase();
  const pool = getSurveyPool();
  const r = await pool.query(
    `SELECT ${PUBLIC_COLUMNS}, password_hash, token_version
       FROM survey.accounts WHERE lower(email) = $1`,
    [email]
  );
  const row = r.rows[0];
  const fail = new SurveyError(401, 'Invalid credentials');
  // bcrypt ne prend en compte que 72 octets : un mot de passe plus long pourrait partager le même préfixe valide.
  // Refuser AVANT toute comparaison avec le hash du compte, avec la même réponse que les autres échecs.
  if (typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD) {
    await bcrypt.compare('not-a-real-password', DUMMY_HASH);
    throw fail;
  }
  if (!row) {
    await bcrypt.compare(password, DUMMY_HASH);
    throw fail;
  }
  const ok = await bcrypt.compare(password, row.password_hash);
  if (!ok || row.status !== 'active') throw fail;
  await pool.query(`UPDATE survey.accounts SET last_login_at = NOW() WHERE id = $1`, [row.id]);
  // On ne renvoie que les colonnes publiques : ni empreinte du mot de passe, ni compteurs internes.
  const account = {} as Record<string, unknown>;
  for (const col of PUBLIC_COLUMNS.split(',').map((c) => c.trim())) account[col] = row[col];
  return { account: account as unknown as SurveyAccount, token_version: row.token_version };
}

/** Vérifie le mot de passe actuel du titulaire (opérations sensibles). */
export async function verifyOwnPassword(id: string, password: string): Promise<boolean> {
  const r = await getSurveyPool().query('SELECT password_hash FROM survey.accounts WHERE id = $1', [id]);
  if (!r.rowCount || typeof password !== 'string' || Buffer.byteLength(password, 'utf8') > MAX_PASSWORD) return false;
  return bcrypt.compare(password, r.rows[0].password_hash);
}

/** Changement de mot de passe par le titulaire. Coupe les autres sessions et renvoie la nouvelle version de jeton. */
export async function changeOwnPassword(id: string, oldPassword: string, newPassword: string): Promise<number> {
  checkPasswordPolicy(newPassword);
  const r = await getSurveyPool().query('SELECT password_hash FROM survey.accounts WHERE id = $1', [id]);
  if (!r.rowCount) throw new SurveyError(404, 'Account not found');
  if (!(await bcrypt.compare(oldPassword, r.rows[0].password_hash))) throw new SurveyError(401, 'Current password is incorrect');
  if (oldPassword === newPassword) throw new SurveyError(400, 'The new password must differ from the current one');
  const hash = await bcrypt.hash(newPassword, rounds());
  const u = await getSurveyPool().query(
    `UPDATE survey.accounts SET password_hash = $2, must_change_password = FALSE,
            token_version = token_version + 1, updated_at = NOW()
      WHERE id = $1 RETURNING token_version`,
    [id, hash]
  );
  return u.rows[0].token_version;
}
