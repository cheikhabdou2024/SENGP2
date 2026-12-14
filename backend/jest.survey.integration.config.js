/**
 * Tests d'intégration de SEN GP Survey : vraie base PostgreSQL JETABLE (local, nom finissant par `_test`), vraie application Survey.
 * Lancement : TEST_DATABASE_URL=postgres://user:pw@localhost:5432/sengp_test npm run test:survey:integration
 */
/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests-survey/integration'],
  testMatch: ['**/*.test.ts'],
  setupFiles: ['<rootDir>/tests-survey/integration/env.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tests-survey/tsconfig.json' }] },
  testTimeout: 60000,
  maxWorkers: 1,
};
