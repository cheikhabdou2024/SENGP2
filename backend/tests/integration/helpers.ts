import request from 'supertest';
import app from '../../src/app';
import pool from '../../src/config/database';
import { initDatabase } from '../../src/config/initDatabase';

export const api = () => request(app);

/** Crée le schéma (même chemin que le démarrage réel) et vérifie qu'il est complet. */
export async function setupDatabase(): Promise<void> {
  await initDatabase();
  const r = await pool.query(`SELECT to_regclass('public.users') AS users`);
  if (!r.rows[0].users) {
    throw new Error('Le schéma de test n\'a pas été créé correctement.');
  }
}

/** Vide les données de test. */
export async function resetData(): Promise<void> {
  // Deuxième barrière avant toute suppression : la base réellement connectée doit être une base `_test`.
  const db = await pool.query('SELECT current_database() AS name');
  if (!/_test$/.test(db.rows[0].name)) {
    throw new Error(`Refus de vider la base "${db.rows[0].name}" : le nom doit se terminer par "_test".`);
  }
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
