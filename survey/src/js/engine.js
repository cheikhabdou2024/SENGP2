/* SEN GP Survey : moteur de questionnaire (application de l'enquêteur).
 * Jumeau de backend/src/survey/questionnaire/engine.ts : affichage conditionnel et validation.
 * Les deux moteurs passent les mêmes cas (backend/tests/fixtures/survey-conformance.json).
 * Le questionnaire lui-même est un schéma versionné reçu du serveur : aucune question n'est écrite ici. */
(function (root, factory) {
  var lib = factory();
  if (typeof module === 'object' && module.exports) module.exports = lib;
  else root.SurveyEngine = lib;
})(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  var CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

  var MESSAGES = {
    required: 'Cette information est obligatoire.',
    invalid_type: 'Valeur invalide.',
    invalid_option: 'Choix inconnu.',
    too_many: 'Un seul choix est possible.',
    duplicate: 'Choix en double.',
    not_applicable: "Cette question ne s'applique pas aux réponses précédentes.",
    unknown_question: 'Question inconnue.',
    too_long: 'Texte trop long.',
    invalid_characters: 'Caractères non autorisés.',
    text_not_allowed: 'Cette option n\'a pas de zone de précision.',
    text_without_selection: 'Précision donnée pour un choix non sélectionné.',
  };

  function allQuestions(def) {
    var out = [];
    def.sections.forEach(function (s) { s.questions.forEach(function (q) { out.push(q); }); });
    return out;
  }

  function selectedOf(answers, id) {
    var a = answers && answers[id];
    return a && Array.isArray(a.selected) ? a.selected : [];
  }

  function isVisible(cond, answers) {
    if (!cond) return true;
    return selectedOf(answers, cond.question).indexOf(cond.equals) !== -1;
  }

  function visibleQuestions(def, answers) {
    return allQuestions(def).filter(function (q) { return isVisible(q.visible_if, answers); });
  }

  /** Le champ de contact (Q14) n'apparaît que si la réponse l'autorise. */
  function contactVisible(def, answers) {
    var q = allQuestions(def).filter(function (x) { return x.contact_field; })[0];
    return !!q && isVisible(q.visible_if, answers) && isVisible(q.contact_field.visible_if, answers);
  }

  /** Retire les réponses aux questions devenues non applicables (à faire avant l'envoi). */
  function prune(def, answers) {
    var clean = {};
    // Les conditions ne dépendent que de questions plus anciennes : un seul passage dans l'ordre suffit.
    allQuestions(def).forEach(function (q) {
      if (answers[q.id] !== undefined && isVisible(q.visible_if, clean)) clean[q.id] = answers[q.id];
    });
    return clean;
  }

  function cleanText(value, max) {
    if (typeof value !== 'string') return { code: 'invalid_type' };
    var v = value.trim();
    if (CONTROL_CHARS.test(v)) return { code: 'invalid_characters' };
    if (v.length > max) return { code: 'too_long' };
    return { value: v };
  }

  function issue(field, code) { return { field: field, code: code, message: MESSAGES[code] || code }; }

  /** @returns {{issues: Array<{field:string, code:string, message:string}>, clean: object}} */
  function validate(def, input) {
    var issues = [];
    var clean = { respondent: { first_name: '', last_name: '' }, answers: {}, contact: null };
    var respondent = input.respondent && typeof input.respondent === 'object' ? input.respondent : {};

    def.respondent_fields.forEach(function (f) {
      var raw = respondent[f.id];
      if (raw === undefined || raw === null || raw === '') {
        if (f.required) issues.push(issue('respondent.' + f.id, 'required'));
        return;
      }
      var t = cleanText(raw, f.max);
      if (t.code) issues.push(issue('respondent.' + f.id, t.code));
      else if (!t.value) { if (f.required) issues.push(issue('respondent.' + f.id, 'required')); }
      else clean.respondent[f.id] = t.value;
    });

    var rawAnswers = input.answers && typeof input.answers === 'object' && !Array.isArray(input.answers) ? input.answers : {};
    var known = {};
    allQuestions(def).forEach(function (q) { known[q.id] = q; });
    Object.keys(rawAnswers).forEach(function (id) { if (!known[id]) issues.push(issue('answers.' + id, 'unknown_question')); });

    allQuestions(def).forEach(function (q) {
      var field = 'answers.' + q.id;
      var given = rawAnswers[q.id];
      var present = given !== undefined && given !== null;
      if (!isVisible(q.visible_if, clean.answers)) {
        if (present) issues.push(issue(field, 'not_applicable'));
        return;
      }
      if (!present) { if (q.required) issues.push(issue(field, 'required')); return; }
      if (typeof given !== 'object' || Array.isArray(given) || !Array.isArray(given.selected)) { issues.push(issue(field, 'invalid_type')); return; }
      var sel = given.selected;
      if (!sel.every(function (s) { return typeof s === 'string'; })) { issues.push(issue(field, 'invalid_type')); return; }
      if (sel.filter(function (s, i) { return sel.indexOf(s) !== i; }).length) { issues.push(issue(field, 'duplicate')); return; }
      if (q.type === 'single' && sel.length > 1) { issues.push(issue(field, 'too_many')); return; }
      var valid = q.options.map(function (o) { return o.value; });
      if (!sel.every(function (s) { return valid.indexOf(s) !== -1; })) { issues.push(issue(field, 'invalid_option')); return; }
      if (sel.length === 0) { if (q.required) issues.push(issue(field, 'required')); return; }

      var answer = { selected: sel.slice() };
      var texts = given.text === undefined || given.text === null ? {} : given.text;
      if (typeof texts !== 'object' || Array.isArray(texts)) { issues.push(issue(field + '.text', 'invalid_type')); return; }
      var cleanTexts = {};
      Object.keys(texts).forEach(function (key) {
        var opt = q.options.filter(function (o) { return o.value === key; })[0];
        if (!opt || !opt.text) { issues.push(issue(field + '.text.' + key, 'text_not_allowed')); return; }
        if (sel.indexOf(key) === -1) { issues.push(issue(field + '.text.' + key, 'text_without_selection')); return; }
        var t = cleanText(texts[key], opt.text.max);
        if (t.code) issues.push(issue(field + '.text.' + key, t.code));
        else if (t.value) cleanTexts[key] = t.value;
      });
      q.options.forEach(function (opt) {
        if (opt.text && opt.text.required && sel.indexOf(opt.value) !== -1 && !cleanTexts[opt.value]) {
          issues.push(issue(field + '.text.' + opt.value, 'required'));
        }
      });
      if (Object.keys(cleanTexts).length) answer.text = cleanTexts;
      clean.answers[q.id] = answer;
    });

    var cq = allQuestions(def).filter(function (x) { return x.contact_field; })[0];
    if (cq) {
      var cf = cq.contact_field;
      var shown = isVisible(cf.visible_if, clean.answers);
      var raw = input.contact;
      if (raw !== undefined && raw !== null && raw !== '') {
        if (!shown) issues.push(issue('contact', 'not_applicable'));
        else {
          var t = cleanText(raw, cf.max);
          if (t.code) issues.push(issue('contact', t.code));
          else clean.contact = t.value || null;
        }
      } else if (shown && cf.required) issues.push(issue('contact', 'required'));
    } else if (input.contact !== undefined && input.contact !== null && input.contact !== '') {
      issues.push(issue('contact', 'not_applicable'));
    }
    return { issues: issues, clean: clean };
  }

  /** Valide uniquement la question affichée (utilisé à chaque clic sur « Suivant »). */
  function validateQuestion(def, q, answers, contact) {
    var all = validate(def, {
      respondent: { first_name: 'x', last_name: 'x' }, answers: answers, contact: contact,
    }).issues;
    var prefix = 'answers.' + q.id;
    return all.filter(function (i) { return i.field === prefix || i.field.indexOf(prefix + '.') === 0 || (q.contact_field && i.field === 'contact'); });
  }

  return {
    allQuestions: allQuestions,
    isVisible: isVisible,
    visibleQuestions: visibleQuestions,
    contactVisible: contactVisible,
    prune: prune,
    validate: validate,
    validateQuestion: validateQuestion,
    messageFor: function (code) { return MESSAGES[code] || 'Valeur invalide.'; },
  };
});
