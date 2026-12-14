import cors from 'cors';

/**
 * CORS de Survey : UNE seule origine. Ni sengp.co, ni www.sengp.co, ni enquete.sengp.co, ni *.vercel.app, ni localhost, ni « * ».
 * CORS ne protège que les navigateurs : ce n'est ni une authentification ni une défense contre les clients non navigateurs.
 */
export const SURVEY_ALLOWED_ORIGIN = 'https://campagne.sengp.co';

export const surveyCors = cors({
  origin: (origin, callback) => callback(null, origin === SURVEY_ALLOWED_ORIGIN ? SURVEY_ALLOWED_ORIGIN : false),
  credentials: false,
  methods: ['GET', 'POST', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Authorization', 'Content-Type', 'Idempotency-Key'],
  exposedHeaders: ['Idempotency-Replayed', 'Retry-After'],
  maxAge: 600,
});
