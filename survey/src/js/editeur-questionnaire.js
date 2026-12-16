/* Éditeur de questionnaire : construit la définition (JSON) à partir de formulaires ; le SERVEUR valide (schéma, logique conditionnelle, consentement).
 * Types fermés : choix unique / choix multiple. Aucune donnée n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  if (!window.SurveySession.load()) return;
  var id = new URLSearchParams(location.search).get('id');
  if (!id) { location.replace('questionnaires.html'); return; }

  var st = { q: null, def: null, editable: false };
  var STATUS = { draft: 'Brouillon', published: 'Publié (immuable)', retired: 'Retiré (immuable)' };
  var MSG = {
    title_required: 'Le titre est obligatoire (3 caractères au moins).', language_invalid: 'Choisissez la langue.', consent_required: 'Le consentement est obligatoire.',
    consent_version_invalid: 'Identifiant de consentement invalide (lettres, chiffres, point, tiret, 40 caractères au plus).', consent_title_required: 'Titre du consentement obligatoire.',
    consent_text_required: 'Le texte du consentement est obligatoire.', consent_paragraph_invalid: 'Un paragraphe du consentement est invalide.', consent_confirm_required: 'Libellé de confirmation obligatoire.',
    consent_version_reused_with_other_text: 'Cet identifiant de consentement est déjà utilisé par un autre texte : changez l\'identifiant.',
    sections_required: 'Ajoutez au moins une section.', section_empty: 'Une section est vide.', section_title_required: 'Une section n\'a pas de titre.',
    question_label_required: 'Une question n\'a pas de libellé (3 caractères au moins).', options_min_two: 'Chaque question a au moins deux réponses.', option_label_required: 'Une réponse n\'a pas de libellé.',
    option_value_duplicate: 'Deux réponses d\'une même question sont identiques.', visible_if_unknown_or_later_question: 'Une condition d\'affichage vise une question qui n\'est pas AVANT.',
    visible_if_unknown_option: 'Une condition d\'affichage vise une réponse qui n\'existe plus.', too_many_questions: 'Trop de questions (60 au plus).', too_many_options: 'Trop de réponses (15 au plus).',
    too_many_sections: 'Trop de sections (20 au plus).', option_text_invalid: 'Le champ « Précisez » est invalide.',
  };

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined && text !== null) e.textContent = text; return e; }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function say(t) { $('msg').textContent = t || ''; }
  function slug(s) { return s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36) || 'option'; }
  function allQuestions() { return st.def.sections.reduce(function (a, s) { return a.concat(s.questions); }, []); }
  function renumber() { var n = 0; st.def.sections.forEach(function (s) { s.questions.forEach(function (q) { n += 1; q.number = n; }); }); }
  function nextQuestionId() { var max = 0; allQuestions().forEach(function (q) { var m = /^q(\d+)$/.exec(q.id); if (m) max = Math.max(max, +m[1]); }); return 'q' + (max + 1); }
  function nextSectionId() { var ids = st.def.sections.map(function (s) { return s.id; }); var i = ids.length + 1; while (ids.indexOf('section_' + i) >= 0) i += 1; return 'section_' + i; }
  function fixConditions() {
    var seen = {};
    allQuestions().forEach(function (q) {
      if (q.visible_if && !(seen[q.visible_if.question] && seen[q.visible_if.question].indexOf(q.visible_if.equals) >= 0)) delete q.visible_if;
      seen[q.id] = q.options.map(function (o) { return o.value; });
    });
  }

  /* ---------- consentement et en-tête (lecture des champs) ---------- */
  function readHead() {
    var d = st.def;
    d.title = $('f-title').value; d.language = $('f-lang').value;
    d.consent = {
      version: $('c-version').value.trim(), title: $('c-title').value, text: $('c-text').value.split(/\r?\n/).map(function (s) { return s.trim(); }).filter(Boolean), confirm_label: $('c-confirm').value,
    };
    var intro = $('c-intro').value.trim();
    if (intro) d.consent.intro = intro;
  }
  function fillHead() {
    var d = st.def;
    $('f-title').value = d.title || ''; $('f-lang').value = d.language || 'fr';
    var c = d.consent || {};
    $('c-version').value = c.version || ''; $('c-title').value = c.title || ''; $('c-intro').value = c.intro || '';
    $('c-text').value = (c.text || []).join('\n'); $('c-confirm').value = c.confirm_label || '';
    ['f-title', 'f-lang', 'c-version', 'c-title', 'c-intro', 'c-text', 'c-confirm'].forEach(function (i) { $(i).disabled = !st.editable; });
  }

  /* ---------- sections, questions, réponses ---------- */
  function field(label, input) { var w = el('div', 'field'); w.appendChild(el('label', null, label)); w.appendChild(input); return w; }
  function textInput(value, max, onChange) { var i = el('input'); i.type = 'text'; i.maxLength = max; i.value = value || ''; i.disabled = !st.editable; i.addEventListener('input', function () { onChange(i.value); }); return i; }
  function btn(label, fn, cls) { var b = el('button', cls || 'secondary', label); b.type = 'button'; b.disabled = !st.editable; b.addEventListener('click', fn); return b; }
  function move(arr, i, d) { var j = i + d; if (j < 0 || j >= arr.length) return false; var t = arr[i]; arr[i] = arr[j]; arr[j] = t; return true; }
  function rerender() { renumber(); fixConditions(); renderSections(); }

  function renderQuestion(sec, q, qi) {
    var box = el('div', 'qbox');
    box.appendChild(el('h4', null, 'Question ' + q.number));
    box.appendChild(field('Libellé', textInput(q.label, 400, function (v) { q.label = v; })));
    var type = el('select'); type.disabled = !st.editable;
    [['single', 'Choix unique'], ['multiple', 'Choix multiple']].forEach(function (p) { var o = el('option', null, p[1]); o.value = p[0]; type.appendChild(o); });
    type.value = q.type; type.addEventListener('change', function () { q.type = type.value; });
    box.appendChild(field('Type', type));
    [['required', 'Réponse obligatoire'], ['sensitive', 'Question sensible (protégée dans les résultats)']].forEach(function (p) {
      var l = el('label', 'inline'); var c = el('input'); c.type = 'checkbox'; c.checked = !!q[p[0]]; c.disabled = !st.editable;
      c.addEventListener('change', function () { q[p[0]] = c.checked; }); l.appendChild(c); l.appendChild(document.createTextNode(' ' + p[1])); box.appendChild(l);
    });
    // Logique conditionnelle : seulement vers une question précédente.
    var earlier = []; var idx = 0;
    allQuestions().forEach(function (x) { if (x.number < q.number) earlier.push(x); idx += 1; });
    var cond = el('select'); cond.disabled = !st.editable;
    var none = el('option', null, 'Toujours affichée'); none.value = ''; cond.appendChild(none);
    earlier.forEach(function (x) { x.options.forEach(function (o) { var op = el('option', null, 'Si Q' + x.number + ' = « ' + o.label + ' »'); op.value = x.id + '|' + o.value; cond.appendChild(op); }); });
    cond.value = q.visible_if ? q.visible_if.question + '|' + q.visible_if.equals : '';
    cond.addEventListener('change', function () { if (!cond.value) delete q.visible_if; else { var p = cond.value.split('|'); q.visible_if = { question: p[0], equals: p.slice(1).join('|') }; } });
    box.appendChild(field('Affichage', cond));
    var ul = el('ul', 'opts');
    q.options.forEach(function (o, oi) {
      var li = el('li');
      li.appendChild(textInput(o.label, 200, function (v) { o.label = v; }));
      var other = el('label', 'inline'); var c = el('input'); c.type = 'checkbox'; c.checked = !!o.text; c.disabled = !st.editable;
      c.addEventListener('change', function () { if (c.checked) o.text = { label: 'Précisez', required: false, max: 120 }; else delete o.text; });
      other.appendChild(c); other.appendChild(document.createTextNode(' « Précisez »')); li.appendChild(other);
      li.appendChild(btn('↑', function () { if (move(q.options, oi, -1)) rerender(); }));
      li.appendChild(btn('↓', function () { if (move(q.options, oi, 1)) rerender(); }));
      li.appendChild(btn('Retirer', function () { q.options.splice(oi, 1); rerender(); }));
      ul.appendChild(li);
    });
    box.appendChild(ul);
    box.appendChild(btn('+ Réponse', function () {
      var n = q.options.length + 1; var label = 'Réponse ' + n; var v = slug(label); var used = q.options.map(function (o) { return o.value; });
      var k = n; while (used.indexOf(v) >= 0) { k += 1; v = slug('Réponse ' + k); }
      q.options.push({ value: v, label: label }); rerender();
    }));
    var row = el('div', 'actions');
    row.appendChild(btn('Question ↑', function () { if (move(sec.questions, qi, -1)) rerender(); }));
    row.appendChild(btn('Question ↓', function () { if (move(sec.questions, qi, 1)) rerender(); }));
    row.appendChild(btn('Supprimer la question', function () { if (window.confirm('Supprimer cette question ?')) { sec.questions.splice(qi, 1); rerender(); } }));
    box.appendChild(row);
    if (q.contact_field) box.appendChild(el('p', 'hint', 'Cette question déclenche aussi la saisie d\'un contact (conservé à part des réponses).'));
    return box;
  }

  function renderSections() {
    var host = $('sections'); clear(host);
    st.def.sections.forEach(function (sec, si) {
      var card = el('section', 'card');
      card.appendChild(el('h2', null, 'Section ' + (si + 1)));
      card.appendChild(field('Titre de la section', textInput(sec.title, 160, function (v) { sec.title = v; })));
      sec.questions.forEach(function (q, qi) { card.appendChild(renderQuestion(sec, q, qi)); });
      var row = el('div', 'actions');
      row.appendChild(btn('+ Question', function () {
        sec.questions.push({ id: nextQuestionId(), number: 0, type: 'single', required: true, sensitive: false, label: '', options: [{ value: 'oui', label: 'Oui' }, { value: 'non', label: 'Non' }] }); rerender();
      }));
      row.appendChild(btn('Section ↑', function () { if (move(st.def.sections, si, -1)) rerender(); }));
      row.appendChild(btn('Section ↓', function () { if (move(st.def.sections, si, 1)) rerender(); }));
      row.appendChild(btn('Supprimer la section', function () { if (window.confirm('Supprimer cette section et ses questions ?')) { st.def.sections.splice(si, 1); rerender(); } }));
      card.appendChild(row);
      host.appendChild(card);
    });
  }

  /* ---------- aperçu ---------- */
  function renderPreview() {
    readHead();
    var host = $('preview-body'); clear(host);
    host.appendChild(el('h3', null, st.def.consent.title || 'Consentement'));
    (st.def.consent.text || []).forEach(function (p) { host.appendChild(el('p', null, p)); });
    host.appendChild(el('p', 'hint', '☐ ' + (st.def.consent.confirm_label || '')));
    st.def.sections.forEach(function (s) {
      host.appendChild(el('h3', null, s.title));
      s.questions.forEach(function (q) {
        host.appendChild(el('p', null, q.number + '. ' + q.label + (q.required ? ' *' : '') + (q.visible_if ? '  (affichée sous condition)' : '')));
        var ul = el('ul');
        q.options.forEach(function (o) { ul.appendChild(el('li', null, (q.type === 'single' ? '○ ' : '☐ ') + o.label + (o.text ? ' …' : ''))); });
        host.appendChild(ul);
      });
    });
    $('preview').hidden = false;
  }

  /* ---------- problèmes renvoyés par le serveur ---------- */
  function showIssues(issues) {
    var box = $('issues'); clear(box);
    if (!issues || !issues.length) { box.hidden = true; return; }
    box.hidden = false;
    box.appendChild(el('b', null, 'À corriger avant de publier :'));
    var ul = el('ul');
    issues.forEach(function (i) { ul.appendChild(el('li', null, MSG[i.code] || ('Problème : ' + i.code + (i.path ? ' (' + i.path + ')' : '')))); });
    box.appendChild(ul);
  }

  function apply(q) {
    st.q = q; st.def = q.definition; st.editable = q.status === 'draft';
    st.def.sections = st.def.sections || [];
    $('status-line').textContent = (STATUS[q.status] || q.status) + ' · Version ' + q.version + ' · ' + q.campaigns + ' campagne(s) l\'utilisent';
    fillHead(); renumber(); renderSections(); showIssues(q.issues);
    ['save'].forEach(function (b) { $(b).hidden = !st.editable; });
    $('add-section').disabled = !st.editable;
    $('publish-box').hidden = !st.editable;
    $('new-version').hidden = q.status === 'draft';
    $('retire').hidden = q.status !== 'published';
  }

  function load() { Api.questionnaireGet(id).then(function (r) { if (!r.ok) { say(r.message || 'Chargement impossible.'); return; } apply(r.data); }); }

  function save() {
    readHead(); renumber();
    return Api.questionnaireSave(id, st.def).then(function (r) {
      if (!r.ok) { say(r.status === 409 ? 'Ce questionnaire n\'est plus modifiable.' : (r.message || 'Enregistrement impossible.')); return null; }
      showIssues(r.data.issues);
      say(r.data.issues.length ? 'Brouillon enregistré, avec des points à corriger.' : 'Brouillon enregistré. Aucun problème détecté : vous pouvez publier.');
      return r.data;
    });
  }

  $('add-section').addEventListener('click', function () { st.def.sections.push({ id: nextSectionId(), title: 'Nouvelle section', questions: [] }); rerender(); });
  $('save').addEventListener('click', function () { save(); });
  $('show-preview').addEventListener('click', renderPreview);
  $('legal').addEventListener('change', function () { $('publish').disabled = !$('legal').checked; });
  $('publish').addEventListener('click', function () {
    if (!window.confirm('Publier cette version ? Elle ne pourra plus être modifiée.')) return;
    save().then(function (res) {
      if (!res) return;
      if (res.issues.length) { say('Corrigez d\'abord les points signalés.'); return; }
      Api.questionnairePublish(id, true).then(function (r) {
        if (!r.ok) { if (r.errors) showIssues(r.errors.map(function (e) { return { code: e.code, path: e.field }; })); say(r.message || 'Publication impossible.'); return; }
        say('Version publiée.'); load();
      });
    });
  });
  $('new-version').addEventListener('click', function () {
    Api.questionnaireCreate({ title: st.def.title, copy_from: id, as: 'new_version' }).then(function (r) {
      if (!r.ok) { say(r.code === 'DRAFT_EXISTS' ? 'Un brouillon existe déjà pour cette enquête : terminez-le d\'abord.' : (r.message || 'Création impossible.')); return; }
      location.href = 'editeur-questionnaire.html?id=' + encodeURIComponent(r.data.id);
    });
  });
  $('retire').addEventListener('click', function () {
    if (!window.confirm('Retirer cette version ? Elle ne sera plus proposée aux nouvelles campagnes (les campagnes existantes continuent).')) return;
    Api.questionnaireRetire(id).then(function (r) { if (!r.ok) { say(r.message || 'Retrait impossible.'); return; } say('Version retirée.'); load(); });
  });
  load();
})();
