/**
 * Exécuté avant tout import. Refuse toute base qui ne soit pas locale avec un nom finissant par `_test` (le garde-fou du backend
 * principal est réutilisé tel quel) et pose l'environnement du service Survey. Aucune variable de SEN GP n'est utilisée.
 */
import { assertSafeTestDatabaseUrl } from '../../tests/integration/testDatabaseGuard';

assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);

process.env.NODE_ENV = 'test';
process.env.BCRYPT_ROUNDS = '4';
process.env.JWT_SECRET = 'integration-main-secret-different-from-survey';
process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789abcdef';
delete process.env.SURVEY_DB_CA_FILE;

// Journaux JSON du service : silencieux pendant les tests (les tests qui les inspectent installent leur propre sortie).
import { setLogSink } from '../../src/survey/log';
setLogSink(() => undefined);
