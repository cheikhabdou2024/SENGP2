/** Tests unitaires de SEN GP Survey (sans base de données). Lancement : npm run test:survey */
/** @type {import('jest').Config} */
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/tests-survey/unit'],
  testMatch: ['**/*.test.ts'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tests-survey/tsconfig.json' }] },
};
