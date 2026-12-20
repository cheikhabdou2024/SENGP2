/* SEN GP Survey : déroulement d'un entretien (sans DOM, testable).
 * Étapes : identité du répondant -> consentement -> questions visibles (sections A, B, C) -> relecture.
 * Les questions masquées par les conditions n'existent pas dans le parcours (Q6 à Q8 si Q5 <> Oui). */
(function (root, factory) {
  var lib = factory(typeof module === 'object' && module.exports ? require('./engine.js') : root.SurveyEngine);
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyFlow = lib;
})(typeof window !== 'undefined' ? window : globalThis, function (Engine) {
  'use strict';

  /** Liste ordonnée des étapes pour les réponses données. Chaque étape a une clé stable. */
  function buildSteps(def, answers) {
    var steps = [{ key: 'identity', kind: 'identity' }, { key: 'consent', kind: 'consent' }];
    def.sections.forEach(function (section) {
      section.questions.forEach(function (q) {
        if (Engine.isVisible(q.visible_if, answers)) {
          steps.push({ key: q.id, kind: 'question', question: q, section: section });
        }
      });
    });
    steps.push({ key: 'review', kind: 'review' });
    return steps;
  }

  function indexOf(steps, key) {
    for (var i = 0; i < steps.length; i++) if (steps[i].key === key) return i;
    return 0;
  }

  /** Clé de l'étape suivante / précédente (la liste est recalculée à chaque réponse). */
  function nextKey(def, answers, key) {
    var steps = buildSteps(def, answers);
    var i = indexOf(steps, key);
    return steps[Math.min(i + 1, steps.length - 1)].key;
  }
  function prevKey(def, answers, key) {
    var steps = buildSteps(def, answers);
    var i = indexOf(steps, key);
    return steps[Math.max(i - 1, 0)].key;
  }

  /** Progression affichée : « Étape X sur Y » et pourcentage. */
  function progress(def, answers, key) {
    var steps = buildSteps(def, answers);
    var i = indexOf(steps, key);
    return { current: i + 1, total: steps.length, percent: Math.round(((i + 1) / steps.length) * 100) };
  }

  /** Problèmes bloquant le passage à l'étape suivante (en français). Vide = on peut avancer. */
  function stepIssues(def, state, key) {
    if (key === 'identity') {
      return Engine.validate(def, { respondent: state.respondent, answers: {}, contact: null }).issues
        .filter(function (i) { return i.field.indexOf('respondent.') === 0; });
    }
    if (key === 'consent') {
      return state.consent === true ? [] : [{ field: 'consent', code: 'required', message: "Le consentement de la personne interrogée est obligatoire pour commencer." }];
    }
    if (key === 'review') {
      return Engine.validate(def, { respondent: state.respondent, answers: state.answers, contact: state.contact }).issues;
    }
    var q = Engine.allQuestions(def).filter(function (x) { return x.id === key; })[0];
    return q ? Engine.validateQuestion(def, q, state.answers, state.contact) : [];
  }

  /** Premier pas du parcours qui bloque encore, pour envoyer l'enquêteur au bon endroit depuis la relecture. */
  function firstBlockingStep(def, state) {
    var steps = buildSteps(def, state.answers);
    for (var i = 0; i < steps.length - 1; i++) {
      if (stepIssues(def, state, steps[i].key).length) return steps[i].key;
    }
    return null;
  }

  /** Corps envoyé à l'API : réponses élaguées, enquêteur absent (il vient du jeton). */
  function buildPayload(def, questionnaire, state, clientUuid) {
    return {
      client_uuid: clientUuid,
      erasure_reference: state.erasureReference,
      questionnaire_id: questionnaire.id,
      questionnaire_version: questionnaire.version,
      consent_given: state.consent === true,
      consent_text_version: def.consent.version,
      language: (def && typeof def.language === 'string' && def.language) || 'fr',
      started_at: state.startedAt || null,
      respondent: { first_name: state.respondent.first_name || '', last_name: state.respondent.last_name || '' },
      answers: Engine.prune(def, state.answers),
      contact: Engine.contactVisible(def, state.answers) ? (state.contact || '') : '',
    };
  }

  return {
    buildSteps: buildSteps,
    nextKey: nextKey,
    prevKey: prevKey,
    progress: progress,
    stepIssues: stepIssues,
    firstBlockingStep: firstBlockingStep,
    buildPayload: buildPayload,
  };
});
