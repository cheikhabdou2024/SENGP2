/* Gestion des superviseurs (liste) : API Enquête réservée à l'administrateur (GET /supervisors). Recherche, filtres statut et zone,
 * pagination, indicateurs calculés par le serveur sur TOUS les superviseurs, effectifs d'équipe réels (supervisor_id), suspension /
 * réactivation avec confirmation (les enquêteurs rattachés ne sont jamais modifiés).
 * Aucune donnée dynamique n'est injectée en HTML (textContent uniquement). */
(function () {
  'use strict';
  var I = window.SurveyInvestigators;   // règles communes (statuts, pagination, requêtes)
  var S = window.SurveySupervisors;     // propre aux superviseurs
  var $ = function (id) { return document.getElementById(id); };

  var state = { q: '', status: '', zone: '', offset: 0, limit: I.PAGE_SIZE };
  var data = null;
  var seq = 0;
  var timer = null;
  var pending = null;   // action en attente de confirmation : { account, to }
  var busy = false;     // protection contre la double soumission

  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  function icon(id, cls) {
    var NS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('class', cls || 'ic');
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS(NS, 'use');
    use.setAttribute('href', 'img/icons.svg#' + id);
    svg.appendChild(use);
    return svg;
  }
  function clear(n) { while (n.firstChild) n.removeChild(n.firstChild); }
  function fill(sel, options) {
    clear(sel);
    options.forEach(function (o) {
      var opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      sel.appendChild(opt);
    });
  }

  fill($('status'), I.STATUS_OPTIONS);
  fill($('zone'), [{ value: '', label: 'Toutes les zones' }]);

  function reload(resetPage) {
    if (resetPage) state.offset = 0;
    return load();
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
  $('zone').addEventListener('change', function () { state.zone = $('zone').value; reload(true); });
  $('prev').addEventListener('click', function () { state.offset = Math.max(0, state.offset - state.limit); load(); });
  $('next').addEventListener('click', function () { state.offset += state.limit; load(); });
  $('retry').addEventListener('click', function () { load(); });

  // ---- Messages ----
  function setNotice(msg) {
    var n = $('notice');
    n.textContent = msg || '';
    n.hidden = !msg;
  }
  function setBanner(msg) {
    $('banner-text').textContent = msg || '';
    $('banner').hidden = !msg;
  }
  function setState(msg, action) {
    var s = $('state');
    clear(s);
    s.hidden = !msg;
    if (msg) s.appendChild(document.createTextNode(msg));
    if (action) { s.appendChild(document.createTextNode(' ')); s.appendChild(action); }
  }

  // ---- Chargement ----
  function load() {
    var mine = ++seq;
    setBanner('');
    $('contenu').setAttribute('aria-busy', 'true');
    setState('Chargement des superviseurs…');
    return window.SurveyApi.supervisors(I.buildParams(state)).then(function (r) {
      if (mine !== seq) return;
      $('contenu').setAttribute('aria-busy', 'false');
      if (!r.ok) {
        data = null;
        setBanner(S.listError(r));
        clear($('rows'));
        renderCards(null);
        setState('Données indisponibles.');
        $('pager').hidden = true;
        return;
      }
      data = r.data;
      // Page devenue vide (comptes modifiés ailleurs) : retour à la dernière page existante.
      if (!data.items.length && data.total > 0 && state.offset > 0) {
        state.offset = Math.max(0, Math.floor((data.total - 1) / state.limit) * state.limit);
        return load();
      }
      render();
    });
  }

  function renderCards(summary) {
    var cards = S.cards(summary);
    ['total', 'active', 'suspended', 'disabled'].forEach(function (k, i) {
      $('card-' + k).textContent = cards ? I.formatInt(cards[i].value) : '—';
    });
  }

  function renderZones(zones) {
    var sel = $('zone');
    var list = (zones || []).slice();
    // La zone filtrée reste proposée même si plus aucun superviseur ne l'utilise : le filtre ne change pas sous les yeux.
    if (state.zone && list.indexOf(state.zone) < 0) list.push(state.zone);
    fill(sel, [{ value: '', label: 'Toutes les zones' }].concat(list.map(function (z) { return { value: z, label: z }; })));
    sel.value = state.zone;
  }

  function cell(tr, label, cls) {
    var td = el('td', cls || '');
    td.setAttribute('data-label', label);
    tr.appendChild(td);
    return td;
  }

  // ---- Menu d'actions d'une ligne ----
  var openMenu = null;
  function closeMenu(refocus) {
    if (!openMenu) return;
    openMenu.menu.hidden = true;
    openMenu.btn.setAttribute('aria-expanded', 'false');
    if (refocus) openMenu.btn.focus();
    openMenu = null;
  }
  document.addEventListener('click', function (e) {
    if (openMenu && !(openMenu.wrap.contains && openMenu.wrap.contains(e.target))) closeMenu(false);
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    if (openMenu) closeMenu(true);
    else if (!$('confirm').hidden) closeConfirm(true);
  });

  function profileHref(a, hash) { return 'profil-superviseur.html?id=' + encodeURIComponent(a.id) + (hash || ''); }

  function actionsCell(td, a) {
    var wrap = el('div', 'row-actions');
    var btn = el('button', 'btn-line more');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'true');
    btn.setAttribute('aria-expanded', 'false');
    btn.setAttribute('aria-label', 'Actions pour ' + a.full_name);
    btn.appendChild(icon('i-dots'));
    var menu = el('ul', 'row-menu');
    menu.hidden = true;
    menu.setAttribute('role', 'menu');
    function item(node) { var li = el('li'); li.setAttribute('role', 'none'); node.setAttribute('role', 'menuitem'); li.appendChild(node); menu.appendChild(li); }
    var view = el('a', '', 'Voir la fiche');
    view.href = profileHref(a);
    item(view);
    if (a.status === 'active' || a.status === 'suspended') {
      var to = a.status === 'active' ? 'suspended' : 'active';
      var st = el('button', 'warn', to === 'suspended' ? 'Suspendre le compte' : 'Réactiver le compte');
      st.type = 'button';
      st.addEventListener('click', function () { closeMenu(false); askConfirm(a, to); });
      item(st);
    }
    var pw = el('a', '', 'Réinitialiser le mot de passe');
    pw.href = profileHref(a, '#mot-de-passe');
    item(pw);
    btn.addEventListener('click', function (e) {
      e.stopPropagation();
      var wasOpen = openMenu && openMenu.btn === btn;
      closeMenu(false);
      if (wasOpen) return;
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      openMenu = { btn: btn, menu: menu, wrap: wrap };
    });
    wrap.appendChild(btn);
    wrap.appendChild(menu);
    td.appendChild(wrap);
  }

  function renderRow(a) {
    var st = I.statusInfo(a.status);
    var tr = el('tr', 'row ' + st.cls);
    var who = cell(tr, 'Superviseur', 'inv-who');
    var av = el('span', 'inv-avatar');
    av.appendChild(icon('i-user'));
    who.appendChild(av);
    var link = el('a', 'inv-name', a.full_name);
    link.href = profileHref(a);
    who.appendChild(link);

    var zone = cell(tr, 'Zone', 'inv-zone');
    if (a.zone) { zone.appendChild(icon('i-pin')); zone.appendChild(el('span', '', a.zone)); }
    else zone.appendChild(el('span', 'cnt none', '—'));

    var mail = cell(tr, 'Adresse e-mail', 'inv-mail');
    mail.appendChild(icon('i-mail'));
    mail.appendChild(el('span', '', a.email));

    var team = cell(tr, 'Enquêteurs rattachés', 'num sup-team');
    var t = a.team || { total: 0 };
    var cnt = el('span', 'cnt' + (t.total ? '' : ' none'));
    cnt.title = t.total ? S.teamLabel(t) + ' — ' + S.teamBreakdown(t) : 'Aucun enquêteur rattaché';
    cnt.appendChild(icon('i-users'));
    cnt.appendChild(el('span', '', I.formatInt(t.total)));
    team.appendChild(cnt);
    if (t.total) team.appendChild(el('small', 'team-sub', S.teamBreakdown(t)));

    var stc = cell(tr, 'Statut');
    stc.appendChild(el('span', 'status ' + st.cls, st.label));

    actionsCell(cell(tr, 'Actions', 'act'), a);
    return tr;
  }

  function render() {
    renderCards(data.summary);
    renderZones(data.zones);
    clear($('rows'));
    data.items.forEach(function (a) { $('rows').appendChild(renderRow(a)); });
    if (!data.items.length) {
      if (I.hasFilters(state)) {
        var reset = el('button', 'link-btn inline', 'Réinitialiser les filtres');
        reset.type = 'button';
        reset.addEventListener('click', function () {
          state.q = ''; state.status = ''; state.zone = '';
          $('q').value = ''; $('status').value = ''; $('zone').value = '';
          reload(true);
        });
        setState('Aucun superviseur ne correspond à votre recherche.', reset);
      } else {
        setState('Aucun superviseur pour l’instant. Créez le premier avec « Nouveau superviseur ».');
      }
      $('pager').hidden = true;
      return;
    }
    setState('');
    renderPager();
  }

  function renderPager() {
    $('pager').hidden = false;
    $('range').textContent = S.rangeLabel(data.offset, data.items.length, data.total);
    var current = Math.floor(data.offset / state.limit) + 1;
    var total = Math.max(1, Math.ceil(data.total / state.limit));
    var box = $('pages');
    clear(box);
    I.pageWindow(current, total).forEach(function (n) {
      var b = el('button', 'pg num' + (n === current ? ' is-current' : ''), String(n));
      b.type = 'button';
      b.setAttribute('aria-label', 'Page ' + n);
      if (n === current) b.setAttribute('aria-current', 'page');
      b.addEventListener('click', function () { if (n === current) return; state.offset = (n - 1) * state.limit; load(); });
      box.appendChild(b);
    });
    $('prev').disabled = current <= 1;
    $('next').disabled = current >= total;
  }

  // ---- Confirmation d'un changement de statut ----
  function askConfirm(a, to) {
    pending = { account: a, to: to };
    setNotice('');
    var suspend = to === 'suspended';
    $('confirm-title').textContent = (suspend ? 'Suspendre le compte de ' : 'Réactiver le compte de ') + a.full_name + ' ?';
    $('confirm-text').textContent = suspend
      ? 'Le superviseur sera déconnecté immédiatement et ne pourra plus se connecter tant que le compte restera suspendu. Ses enquêteurs restent rattachés et ne sont pas modifiés.'
      : 'Le superviseur pourra de nouveau se connecter avec son mot de passe actuel. Ses rattachements ne changent pas.';
    $('confirm-ok-label').textContent = suspend ? 'Suspendre' : 'Réactiver';
    $('confirm').hidden = false;
    $('confirm').focus();
  }
  function closeConfirm() {
    if (busy) return;
    pending = null;
    $('confirm').hidden = true;
  }
  $('confirm-cancel').addEventListener('click', function () { closeConfirm(); });
  $('confirm-ok').addEventListener('click', function () {
    if (busy || !pending) return;
    var p = pending;
    busy = true;
    $('confirm-ok').disabled = true;
    $('confirm-cancel').disabled = true;
    $('confirm-ok-label').textContent = 'En cours…';
    window.SurveyApi.setSupervisorStatus(p.account.id, p.to).then(function (r) {
      busy = false;
      $('confirm-ok').disabled = false;
      $('confirm-cancel').disabled = false;
      pending = null;
      $('confirm').hidden = true;
      if (!r.ok) {
        setNotice('');
        // L'état affiché doit refléter la réalité (statut changé ailleurs, compte supprimé…) : on recharge, PUIS on affiche le message
        // (le rechargement efface les bandeaux).
        load().then(function () { setBanner(S.statusError(r)); });
        return;
      }
      setBanner('');
      setNotice(p.to === 'suspended'
        ? 'Le compte de ' + p.account.full_name + ' est suspendu. Ses sessions ont été fermées ; ses enquêteurs restent rattachés.'
        : 'Le compte de ' + p.account.full_name + ' est réactivé.');
      load();
    });
  });

  load();
})();
