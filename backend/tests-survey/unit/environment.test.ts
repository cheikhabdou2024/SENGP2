import { allowedOrigin, SURVEY_ALLOWED_ORIGIN, SURVEY_FORMATION_ORIGIN } from '../../src/survey/cors';
import { assertEnvironmentMatchesDatabase, databaseNameOf, EnvironmentError, surveyEnvironment } from '../../src/survey/environment';

const url = (db: string) => `postgres://survey_app:pw@host.example:5432/${db}?sslmode=verify-full`;

describe('environnement Survey (production / formation)', () => {
  it('absent ou « production » : production ; « formation » : formation ; toute autre valeur est refusée', () => {
    expect(surveyEnvironment({})).toBe('production');
    expect(surveyEnvironment({ SURVEY_ENV: 'production' })).toBe('production');
    expect(surveyEnvironment({ SURVEY_ENV: ' Formation ' })).toBe('formation');
    for (const bad of ['prod', 'staging', 'test', 'formation2']) expect(() => surveyEnvironment({ SURVEY_ENV: bad })).toThrow(EnvironmentError);
  });

  it('lit le nom de la base sans exposer le reste de l\'URL', () => {
    expect(databaseNameOf(url('sengp_survey'))).toBe('sengp_survey');
    expect(databaseNameOf('not a url')).toBe('');
    expect(databaseNameOf(undefined)).toBe('');
  });

  it('production sur la base de production : accepté ; sur une base « formation » : refusé', () => {
    expect(assertEnvironmentMatchesDatabase({ SURVEY_DATABASE_URL: url('sengp_survey') })).toBe('production');
    expect(() => assertEnvironmentMatchesDatabase({ SURVEY_DATABASE_URL: url('sengp_survey_formation') })).toThrow(/cannot be used by the production/);
    expect(() => assertEnvironmentMatchesDatabase({ SURVEY_ENV: 'production', SURVEY_DATABASE_URL: url('Formation_X') })).toThrow(EnvironmentError);
  });

  it('formation sur une base « formation » : accepté ; sur la base de production ou sans URL : refusé', () => {
    expect(assertEnvironmentMatchesDatabase({ SURVEY_ENV: 'formation', SURVEY_DATABASE_URL: url('sengp_survey_formation') })).toBe('formation');
    expect(() => assertEnvironmentMatchesDatabase({ SURVEY_ENV: 'formation', SURVEY_DATABASE_URL: url('sengp_survey') })).toThrow(/requires a database/);
    expect(() => assertEnvironmentMatchesDatabase({ SURVEY_ENV: 'formation' })).toThrow(EnvironmentError);
  });

  it('l\'origine CORS suit l\'environnement : une seule origine, jamais élargie (valeur invalide = production)', () => {
    expect(allowedOrigin({})).toBe(SURVEY_ALLOWED_ORIGIN);
    expect(allowedOrigin({ SURVEY_ENV: 'formation' })).toBe(SURVEY_FORMATION_ORIGIN);
    expect(allowedOrigin({ SURVEY_ENV: 'nimporte' })).toBe(SURVEY_ALLOWED_ORIGIN);
    expect(SURVEY_FORMATION_ORIGIN).not.toBe(SURVEY_ALLOWED_ORIGIN);
  });
});
