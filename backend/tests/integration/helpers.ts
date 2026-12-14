import request from 'supertest';
import app from '../../src/app';
import pool from '../../src/config/database';
import { initDatabase } from '../../src/config/initDatabase';
import { assertConnectedToTestDatabase } from './testDatabaseGuard';

export const api = () => request(app);

/** Crée le schéma (même chemin que le démarrage réel) et vérifie qu'il est complet. */
export async function setupDatabase(): Promise<void> {
  // Avant toute écriture : initDatabase() crée le schéma, donc la base connectée est vérifiée d'abord.
  await assertConnectedToTestDatabase(sql => pool.query(sql));
  await initDatabase();
  const r = await pool.query(`SELECT to_regclass('public.users') AS users`);
  if (!r.rows[0].users) {
    throw new Error('Le schéma de test n\'a pas été créé correctement.');
  }
}

/** Vide les données de test. */
export async function resetData(): Promise<void> {
  // Avant toute suppression : la base réellement connectée doit être une base `_test`.
  await assertConnectedToTestDatabase(sql => pool.query(sql));
  await pool.query('TRUNCATE users RESTART IDENTITY CASCADE');
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

export interface TestUser {
  id: string;
  token: string;
  email: string;
}

let counter = 0;

/** Inscription conforme au contrat réel de `main` : e-mail, téléphone, mot de passe, type, prénom, nom. */
export async function registerUser(type: 'expediteur' | 'gp'): Promise<TestUser> {
  counter += 1;
  const email = `${type}${counter}@test.sengp`;
  const res = await api().post('/api/v1/auth/register').send({
    email,
    phone: `+22177000${String(counter).padStart(4, '0')}`,
    password: 'Passw0rd!x',
    user_type: type,
    first_name: 'Test',
    last_name: type,
  });
  if (res.status !== 201) {
    throw new Error(`register ${type} a échoué (${res.status}) : ${JSON.stringify(res.body)}`);
  }
  return { id: res.body.data.user.id, token: res.body.data.token, email };
}
