import { api, closeDatabase, registerUser, resetData, setupDatabase } from './helpers';

// Tests de fumée du socle : l'application démarre, la base est créée par le chemin réel de démarrage,
// la santé répond, l'inscription et la connexion fonctionnent, et le CORS applique la liste blanche.
// (Le limiteur d'authentification de `main` autorise 5 appels par 15 min et par IP : au plus 5 appels
// à /auth/register et /auth/login dans ce fichier.)
beforeAll(async () => {
  await setupDatabase();
  await resetData();
});

afterAll(async () => {
  await closeDatabase();
});

describe('santé', () => {
  it('GET /health répond 200 sans dépendre de la base', async () => {
    const res = await api().get('/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

describe('inscription et connexion', () => {
  it('inscrit un expéditeur (201, jeton) puis le connecte (200, jeton)', async () => {
    const user = await registerUser('expediteur');
    expect(user.token).toEqual(expect.any(String));

    const login = await api().post('/api/v1/auth/login').send({ email: user.email, password: 'Passw0rd!x' });
    expect(login.status).toBe(200);
    expect(login.body.data.token).toEqual(expect.any(String));
    expect(login.body.data.user.email).toBe(user.email);
  });

  it('refuse une inscription sans téléphone (400)', async () => {
    const res = await api().post('/api/v1/auth/register').send({
      email: 'sans-telephone@test.sengp',
      password: 'Passw0rd!x',
      user_type: 'expediteur',
      first_name: 'Test',
      last_name: 'Sans',
    });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('refuse un mauvais mot de passe (401)', async () => {
    const res = await api().post('/api/v1/auth/login').send({ email: 'expediteur1@test.sengp', password: 'mauvais-mot-de-passe' });
    expect(res.status).toBe(401);
  });
});

describe('CORS (liste blanche)', () => {
  it('une origine autorisée reçoit Access-Control-Allow-Origin', async () => {
    const res = await api().options('/api/v1/auth/login')
      .set('Origin', 'https://allowed.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBe('https://allowed.example');
  });

  it('une origine non autorisée ne reçoit aucun en-tête CORS (et pas d\'erreur serveur)', async () => {
    const res = await api().get('/health').set('Origin', 'https://evil.example');
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('les webviews des applications natives restent autorisées', async () => {
    const res = await api().get('/health').set('Origin', 'capacitor://localhost');
    expect(res.headers['access-control-allow-origin']).toBe('capacitor://localhost');
  });
});
