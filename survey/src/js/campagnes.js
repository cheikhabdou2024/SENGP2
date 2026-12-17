/* Gestion des campagnes (liste) : chargement par l'API Enquête (réservée à l'administrateur), recherche, filtres, tri, pagination.
 * « Nouvelle campagne » mène au formulaire de création ; « Voir » ouvre le détail de la campagne (detail-campagne.html?id=…).
 * Le menu « ⋮ » garde son apparence mais n'ouvre aucun écran : il sera branché quand l'interface correspondante aura été validée. */
(function () {
  'use strict';
  var C = window.SurveyCampaigns;
  var $ = function (id) { return document.getElementById(id); };

  var state = { q: '', status: '', period: 'all', sort: 'created', dir: 'desc', offset: 0, limit: C.PAGE_SIZE };
  var data = null;       // dernière réponse valide de l'API
  var seq = 0;           // ignore les réponses périmées (frappe rapide, changement de filtre)
  var timer = null;

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function icon(id) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', 'ic');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(NS, 'use');
    use.setAttribute('href', 'img/icons.svg#' + id);
    svg.appendChild(use);
    return svg;
  }

  // ---- Filtres ----
  function fill(sel, options) {
    options.forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    });
  }
  fill($('status'), C.STATUS_OPTIONS);
  fill($('period'), C.PERIOD_OPTIONS);

  function reload(resetPage) {
    if (resetPage) state.offset = 0;
    load();
  }
  $('filters').addEventListener('submit', function (e) { e.preventDefault(); });
  $('q').addEventListener('input', function () {
    clearTimeout(timer);
    timer = setTimeout(function () {
      var v = $('q').value;
      if (v.trim() === state.q.trim()) return;
      state.q = v;
      reload(true);
    }, 300);
  });
  $('status').addEventListener('change', function () { state.status = $('status').value; reload(true); });
  $('period').addEventListener('change', function () { state.period = $('period').value; reload(true); });
  $('view').disabled = true; // une seule vue (tableau) pour l'instant

  // ---- Tri ----
  Array.prototype.forEach.call(document.querySelectorAll('button.sort'), function (b) {
    b.addEventListener('click', function () {
      var key = b.getAttribute('data-sort');
      if (state.sort === key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
      else { state.sort = key; state.dir = 'asc'; }
      reload(true);
    });
  });
  function markSort() {
    Array.prototype.forEach.call(document.querySelectorAll('button.sort'), function (b) {
      var th = b.parentNode;
      var on = state.sort === b.getAttribute('data-sort');
      th.setAttribute('aria-sort', on ? (state.dir === 'asc' ? 'ascending' : 'descending') : 'none');
    });
  }

  // ---- Pagination ----
  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - state.limit); load(); });
  $('next').addEventListener('click', function () { state.offset += state.limit; load(); });

  // ---- Actions non branchées : seul le menu « ⋮ » (apparence conservée, aucun écran inventé) ----
  var NOTICES = {
    more: 'Les actions sur une campagne ne sont pas encore disponibles : cet écran sera conçu à une prochaine étape.',
  };
  function notice(kind) {
    var n = $('notice');
    n.textContent = NOTICES[kind];
    n.hidden = false;
  }
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-action]') : null;
    if (!t) return;
    e.preventDefault();
    notice(t.getAttribute('data-action'));
  });

  // ---- Chargement ----
  $('retry').addEventListener('click', function () { load(); });

  function load() {
    var mine = ++seq;
    $('banner').hidden = true;
    setState('Chargement des campagnes…');
    markSort();
    return window.SurveyApi.campaigns(C.buildParams(state, Date.now())).then(function (r) {
      if (mine !== seq) return; // une requête plus récente est en cours
      if (!r.ok) {
        data = null;
        $('banner-text').textContent = r.status === 0 ? r.message : 'Impossible de charger les campagnes.';
        $('banner').hidden = false;
        clearRows();
        renderCards(null);
        setState('Données indisponibles.');
        $('pager').hidden = true;
        return;
      }
      data = r.data;
      // Page devenue vide (ex. campagnes supprimées ailleurs) : retour à la dernière page existante.
      if (!data.items.length && data.total > 0 && state.offset > 0) {
        state.offset = Math.max(0, Math.floor((data.total - 1) / state.limit) * state.limit);
        return load();
      }
      render();
    });
  }

  function setState(msg, action) {
    var s = $('state');
    while (s.firstChild) s.removeChild(s.firstChild);
    s.hidden = !msg;
    if (msg) s.appendChild(document.createTextNode(msg));
    if (action) {
      s.appendChild(document.createTextNode(' '));
      s.appendChild(action);
    }
  }

  function renderCards(summary) {
    var cards = C.cards(summary);
    ['total', 'active', 'draft', 'closed'].forEach(function (k, i) {
      $('card-' + k).textContent = cards ? C.formatInt(cards[i].value) : '—';
    });
  }

  function clearRows() {
    var body = $('rows');
    while (body.firstChild) body.removeChild(body.firstChild);
  }

  function cell(tr, label, cls) {
    var td = el('td', cls || '');
    td.setAttribute('data-label', label);
    tr.appendChild(td);
    return td;
  }
  function count(td, icon_, n, title, unavailableTitle) {
    td.className += ' num';
    if (n === null || n === undefined) {
      // Valeur indisponible (calcul non fiable) : jamais présentée comme 0.
      var u = el('span', 'cnt na', 'N/D');
      u.title = unavailableTitle || 'Indisponible';
      td.appendChild(u);
    } else if (n > 0) {
      var w = el('span', 'cnt');
      w.appendChild(icon(icon_));
      w.appendChild(el('span', '', C.formatInt(n)));
      td.appendChild(w);
    } else {
      var d = el('span', 'cnt none', '—');
      d.title = title;
      td.appendChild(d);
    }
  }

  function renderRow(c) {
    var st = C.STATUS[c.status] || { label: c.status, cls: '', icon: 'i-doc' };
    var tr = el('tr', 'row ' + st.cls);
    var name = cell(tr, 'Campagne', 'camp-name');
    name.appendChild(el('b', '', c.name));
    if (c.description) name.appendChild(el('span', 'camp-desc', c.description));

    var per = cell(tr, 'Période', 'camp-period');
    C.periodLines(c).forEach(function (line, i) { per.appendChild(el('span', i === 0 ? 'p1' : 'p2', line)); });

    var none = 'Aucun entretien soumis : aucune équipe observée';
    count(cell(tr, 'Superviseurs'), 'i-users', c.supervisors, none, 'Indisponible : le rattachement des enquêteurs a changé depuis le début de la campagne, le calcul ne serait pas fiable');
    count(cell(tr, 'Enquêteurs'), 'i-users', c.investigators, none);
    var ent = cell(tr, 'Entretiens', 'num');
    ent.appendChild(el('span', 'cnt strong', C.formatInt(c.interviews)));

    var stc = cell(tr, 'Statut');
    var pill = el('span', 'status ' + st.cls);
    pill.appendChild(icon(st.icon));
    pill.appendChild(el('span', '', st.label));
    stc.appendChild(pill);

    var act = cell(tr, 'Actions', 'act');
    var view = el('a', 'btn-line');
    view.href = 'detail-campagne.html?id=' + encodeURIComponent(c.id);
    view.setAttribute('data-id', c.id);
    view.setAttribute('aria-label', 'Voir la campagne ' + c.name);
    view.appendChild(icon('i-eye'));
    view.appendChild(el('span', '', 'Voir'));
    var more = el('button', 'btn-line more');
    more.type = 'button';
    more.setAttribute('data-action', 'more');
    more.setAttribute('data-id', c.id);
    more.setAttribute('aria-disabled', 'true');
    more.setAttribute('aria-label', 'Autres actions pour ' + c.name);
    more.title = 'Les actions arrivent dans une prochaine étape';
    more.appendChild(icon('i-dots'));
    act.appendChild(view);
    act.appendChild(more);
    return tr;
  }

  function render() {
    renderCards(data.summary);
    clearRows();
    data.items.forEach(function (c) { $('rows').appendChild(renderRow(c)); });

    if (!data.items.length) {
      if (C.hasFilters(state)) {
        var reset = el('button', 'link-btn inline', 'Réinitialiser les filtres');
        reset.type = 'button';
        reset.addEventListener('click', function () {
          state.q = ''; state.status = ''; state.period = 'all';
          $('q').value = ''; $('status').value = ''; $('period').value = 'all';
          reload(true);
        });
        setState('Aucune campagne ne correspond à votre recherche.', reset);
      } else {
        setState('Aucune campagne pour l’instant.');
      }
      $('pager').hidden = true;
      return;
    }
    setState('');
    $('pager').hidden = false;
    $('range').textContent = C.rangeLabel(data.offset, data.items.length, data.total);
    $('prev').disabled = data.offset <= 0;
    $('next').disabled = data.offset + data.items.length >= data.total;
  }

  load();
})();
