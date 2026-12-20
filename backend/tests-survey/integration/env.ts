/**
 * Exécuté avant tout import. Refuse toute base qui ne soit pas locale avec un nom finissant par `_test` (le garde-fou du backend
 * principal est réutilisé tel quel) et pose l'environnement du service Survey. Aucune variable de SEN GP n'est utilisée.
 */
import { assertSafeTestDatabaseUrl } from '../../tests/integration/testDatabaseGuard';

assertSafeTestDatabaseUrl(process.env.TEST_DATABASE_URL);

process.env.NODE_ENV = 'test';
process.env.BCRYPT_ROUNDS = '4';
// Phase 5 : la plupart des tests n'enrôlent pas de second facteur ni ne lisent la boîte d'envoi ; les tests dédiés les réactivent.
process.env.SURVEY_REQUIRE_ADMIN_2FA = 'off';
process.env.SURVEY_MAIL_TRANSPORT = 'memory';
process.env.JWT_SECRET = 'integration-main-secret-different-from-survey';
process.env.SURVEY_JWT_SECRET = 'survey-integration-test-secret-0123456789abcdef';
process.env.SURVEY_ERASURE_HMAC_KEY = 'erasure-integration-test-key-0123456789abcdef-1';
process.env.SURVEY_ERASURE_HMAC_KEY_VERSION = '1';
delete process.env.SURVEY_ERASURE_HMAC_KEYS_RETIRED;
delete process.env.SURVEY_DB_CA_FILE;

// Journaux JSON du service : silencieux pendant les tests (les tests qui les inspectent installent leur propre sortie).
import { setLogSink } from '../../src/survey/log';
setLogSink(() => undefined);
