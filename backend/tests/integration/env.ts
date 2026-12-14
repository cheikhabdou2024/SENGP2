/**
 * Exécuté avant tout import de l'application. Redirige l'appli vers la base de test
 * et refuse de démarrer si la cible n'est pas une base locale dont le nom finit par `_test`.
 */
import { assertSafeTestDatabaseUrl } from './testDatabaseGuard';

// Refuse toute base distante, tout protocole non PostgreSQL et tout nom ne finissant pas par `_test`.
assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);
const url = process.env.TEST_DATABASE_URL as string;

process.env.NODE_ENV = 'test';
process.env.DATABASE_URL = url;
// Un RDS_HOSTNAME hérité de l'environnement prendrait le pas sur DATABASE_URL.
process.env.RDS_HOSTNAME = '';
process.env.JWT_SECRET = 'integration-test-secret';
process.env.BCRYPT_ROUNDS = '4';
process.env.RATE_LIMIT_MAX_REQUESTS = '100000';
// Origine web autorisée pour les tests CORS (les origines des applications natives restent autorisées).
process.env.FRONTEND_URL = 'https://allowed.example';
