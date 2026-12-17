/* Notifications internes. Aucune donnée de l'API n'est injectée en HTML (textContent seulement). */
(function () {
  'use strict';
  var Api = window.SurveyApi;
  var $ = function (id) { return document.getElementById(id); };
  var session = window.SurveySession.load();
  if (!session) return;
  $('back').setAttribute('href', window.SurveySession.homeFor(session.account.role));
  var SAFE_LINK = /^[a-z0-9-]+\.html(\?[A-Za-z0-9=&_-]*)?$/;

  function when(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }) + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  }

  function load() {
    Api.notifications({ limit: 50 }).then(function (r) {
      var ul = $('list');
      while (ul.firstChild) ul.removeChild(ul.firstChild);
      if (!r.ok) { $('msg').textContent = r.message || 'Chargement impossible.'; return; }
      $('summary').textContent = r.data.unread ? r.data.unread + ' non lue(s)' : 'Tout est lu.';
      $('msg').textContent = r.data.items.length ? '' : 'Aucune notification pour le moment.';
      $('all').hidden = !r.data.unread;
      r.data.items.forEach(function (n) {
        var li = document.createElement('li');
        var left = document.createElement('div');
        var t = document.createElement('div');
        t.className = 'when';
        t.textContent = (n.read_at ? '' : '● ') + n.title;
        left.appendChild(t);
        var sub = document.createElement('div');
        sub.className = 'sub';
        sub.textContent = when(n.created_at) + (n.body ? ' · ' + n.body : '');
        left.appendChild(sub);
        li.appendChild(left);
        var right = document.createElement('div');
        if (n.link && SAFE_LINK.test(n.link)) {
          var a = document.createElement('a');
          a.className = 'btn secondary';
          a.href = n.link;
          a.textContent = 'Ouvrir';
          a.addEventListener('click', function () { Api.notificationsRead({ id: n.id }); });
          right.appendChild(a);
        }
        if (!n.read_at) {
          var b = document.createElement('button');
          b.type = 'button'; b.className = 'secondary'; b.textContent = 'Lu';
          b.addEventListener('click', function () { Api.notificationsRead({ id: n.id }).then(load); });
          right.appendChild(b);
        }
        li.appendChild(right);
        ul.appendChild(li);
      });
    });
  }
  $('all').addEventListener('click', function () { Api.notificationsRead({ all: true }).then(load); });
  load();
})();
