(function () {
  'use strict';

  // Audit Logs page (audit-logs.html), reached from the "Audit Logs" card on
  // administrator.html. Backed by backend/src/routes/admin.router.ts:
  //   GET /api/admin/auth            -> same session check the dashboard does;
  //                                     anything other than { auth: true } sends
  //                                     the admin back to administrator.html.
  //                                     user.permissions must include
  //                                     'view_audit_logs' to see this page.
  //   GET /api/admin/audit-logs/meta -> view_audit_logs
  //                                     { categories: [{value,label}], actions: [{value,label}] }
  //   GET /api/admin/audit-logs      -> view_audit_logs
  //                                     query: page, limit, category, action, outcome, q, from, to
  //                                     { entries: [...], page, limit, total, totalPages }
  var API_BASE = '/api/admin';
  var ADMIN_PAGE = 'administrator.html';
  var PAGE_SIZE = 50;
  var VIEW_PERMISSION = 'view_audit_logs';

  function parseJson(res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      return { status: res.status, ok: res.ok, data: data || {} };
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var panels = [
      document.getElementById('al-loading-panel'),
      document.getElementById('al-content-panel'),
      document.getElementById('al-denied-panel'),
      document.getElementById('al-error-panel')
    ].filter(Boolean);

    function showPanel(panelId) {
      panels.forEach(function (panel) { panel.hidden = panel.id !== panelId; });
    }

    function goToLogin() {
      window.location.replace(ADMIN_PAGE);
    }

    function handleApiFailure(result) {
      if (result.status === 401) { goToLogin(); return true; }
      if (result.status === 403) {
        var reason = result.data && result.data.reason;
        if (reason === 'missing_permission' || reason === 'no_permission_group') {
          showPanel('al-denied-panel');
          return true;
        }
        goToLogin();
        return true;
      }
      return false;
    }

    // ---- Logout ----
    var logoutButtons = [
      document.getElementById('admin-logout-btn'),
      document.getElementById('admin-logout-btn-mobile')
    ].filter(Boolean);

    logoutButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        logoutButtons.forEach(function (b) { b.disabled = true; });
        fetch(API_BASE + '/logout', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Accept': 'application/json' }
        })
          .catch(function (err) { console.error('[audit-logs] logout failed:', err); })
          .finally(goToLogin);
      });
    });

    // ---- Toasts ----
    var toastContainer = document.getElementById('toast-container');
    function showToast(message, type) {
      if (!toastContainer) return;
      var toast = document.createElement('div');
      toast.className = 'toast' + (type === 'success' ? ' is-success' : '');
      toast.textContent = message;
      toastContainer.appendChild(toast);
      requestAnimationFrame(function () { toast.classList.add('is-visible'); });
      var dismissed = false;
      function dismiss() {
        if (dismissed) return;
        dismissed = true;
        toast.classList.remove('is-visible');
        setTimeout(function () { if (toast.parentNode) toast.parentNode.removeChild(toast); }, 250);
      }
      toast.addEventListener('click', dismiss);
      setTimeout(dismiss, 5000);
    }

    // ---- Elements ----
    var listEl = document.getElementById('al-list');
    var searchEl = document.getElementById('al-search');
    var categoryEl = document.getElementById('al-category');
    var actionEl = document.getElementById('al-action');
    var outcomeEl = document.getElementById('al-outcome');
    var viaAiEl = document.getElementById('al-via-ai');
    var fromEl = document.getElementById('al-from');
    var toEl = document.getElementById('al-to');
    var paginationEl = document.getElementById('al-pagination');
    var prevBtn = document.getElementById('al-prev');
    var nextBtn = document.getElementById('al-next');
    var pageInfoEl = document.getElementById('al-page-info');
    var retryBtn = document.getElementById('al-retry-btn');

    var state = { page: 1, totalPages: 1, loading: false };

    function setListMessage(message) {
      listEl.textContent = '';
      var p = document.createElement('p');
      p.className = 'onboardings-message';
      p.textContent = message;
      listEl.appendChild(p);
    }

    function formatDate(iso) {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return iso;
      return d.toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric',
        hour: '2-digit', minute: '2-digit', second: '2-digit'
      });
    }

    function makeSpan(className, text) {
      var s = document.createElement('span');
      s.className = className;
      s.textContent = text;
      return s;
    }

    function renderEntry(entry) {
      var row = document.createElement('div');
      row.className = 'audit-row';

      var main = document.createElement('div');
      main.className = 'audit-row-main';
      main.appendChild(makeSpan('audit-badge audit-cat-' + String(entry.category || 'other'), entry.categoryLabel || entry.category || '—'));
      main.appendChild(makeSpan('audit-action', entry.actionLabel || entry.action || '—'));
      if (entry.outcome === 'failure') {
        main.appendChild(makeSpan('audit-outcome is-failure', 'Failure'));
      }
      row.appendChild(main);

      var meta = document.createElement('div');
      meta.className = 'audit-row-meta';
      var who = entry.actorLabel || 'unknown';
      if (entry.actorEmail && entry.actorEmail !== entry.actorLabel) {
        who += ' (' + entry.actorEmail + ')';
      }
      meta.appendChild(makeSpan('audit-actor', who));
      if (entry.targetLabel) {
        meta.appendChild(makeSpan('audit-target', '→ ' + entry.targetLabel));
      }
      row.appendChild(meta);

      var sub = document.createElement('div');
      sub.className = 'audit-row-sub';
      sub.appendChild(makeSpan('audit-time', formatDate(entry.createdAt)));
      if (entry.ip) sub.appendChild(makeSpan('audit-ip', entry.ip));
      if (entry.userAgent) {
        var ua = makeSpan('audit-ua', entry.userAgent);
        ua.title = entry.userAgent;
        sub.appendChild(ua);
      }
      row.appendChild(sub);

      return row;
    }

    function buildQuery() {
      var params = [];
      params.push('page=' + state.page);
      params.push('limit=' + PAGE_SIZE);
      if (categoryEl.value) params.push('category=' + encodeURIComponent(categoryEl.value));
      if (actionEl.value) params.push('action=' + encodeURIComponent(actionEl.value));
      if (outcomeEl.value) params.push('outcome=' + encodeURIComponent(outcomeEl.value));
      if (viaAiEl && viaAiEl.checked) params.push('viaAi=true');
      if (searchEl.value.trim()) params.push('q=' + encodeURIComponent(searchEl.value.trim()));
      if (fromEl.value) params.push('from=' + encodeURIComponent(fromEl.value));
      if (toEl.value) {
        // include the whole 'to' day
        params.push('to=' + encodeURIComponent(toEl.value + 'T23:59:59.999'));
      }
      return params.join('&');
    }

    function updatePagination(result) {
      state.totalPages = result.totalPages || 1;
      if (result.total > PAGE_SIZE || state.page > 1) {
        paginationEl.hidden = false;
        pageInfoEl.textContent = 'Page ' + result.page + ' of ' + result.totalPages +
          ' · ' + result.total + ' entr' + (result.total === 1 ? 'y' : 'ies');
        prevBtn.disabled = result.page <= 1;
        nextBtn.disabled = result.page >= result.totalPages;
      } else {
        paginationEl.hidden = true;
      }
    }

    function loadLogs() {
      if (state.loading) return;
      state.loading = true;
      setListMessage('Loading…');

      fetch(API_BASE + '/audit-logs?' + buildQuery(), {
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          state.loading = false;
          if (!result.ok) {
            if (handleApiFailure(result)) return;
            setListMessage('Could not load audit logs.');
            return;
          }
          var entries = (result.data && result.data.entries) || [];
          listEl.textContent = '';
          if (!entries.length) {
            setListMessage('No audit entries match these filters.');
            paginationEl.hidden = true;
            return;
          }
          entries.forEach(function (entry) { listEl.appendChild(renderEntry(entry)); });
          updatePagination(result.data);
        })
        .catch(function (err) {
          state.loading = false;
          console.error('[audit-logs] load failed:', err);
          setListMessage('Could not load audit logs.');
        });
    }

    function reload() {
      state.page = 1;
      loadLogs();
    }

    // ---- Filter wiring ----
    var searchTimer = null;
    searchEl.addEventListener('input', function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(reload, 300);
    });
    [categoryEl, actionEl, outcomeEl, viaAiEl, fromEl, toEl].forEach(function (el) {
      el.addEventListener('change', reload);
    });
    prevBtn.addEventListener('click', function () {
      if (state.page > 1) { state.page -= 1; loadLogs(); }
    });
    nextBtn.addEventListener('click', function () {
      if (state.page < state.totalPages) { state.page += 1; loadLogs(); }
    });

    function fillSelect(selectEl, items) {
      items.forEach(function (item) {
        var opt = document.createElement('option');
        opt.value = item.value;
        opt.textContent = item.label;
        selectEl.appendChild(opt);
      });
    }

    function loadMeta() {
      return fetch(API_BASE + '/audit-logs/meta', {
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (result.ok && result.data) {
            fillSelect(categoryEl, result.data.categories || []);
            fillSelect(actionEl, result.data.actions || []);
          }
        })
        .catch(function (err) { console.error('[audit-logs] meta failed:', err); });
    }

    // ---- Session check, then load ----
    function checkSession() {
      showPanel('al-loading-panel');
      fetch(API_BASE + '/auth', {
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (!result.ok || !result.data || result.data.auth !== true) {
            if (result.status >= 500) { showPanel('al-error-panel'); return; }
            goToLogin();
            return;
          }
          var user = result.data.user || {};
          var permissions = Array.isArray(user.permissions) ? user.permissions : [];
          if (permissions.indexOf(VIEW_PERMISSION) === -1) {
            showPanel('al-denied-panel');
            return;
          }
          showPanel('al-content-panel');
          loadMeta().finally(loadLogs);
        })
        .catch(function (err) {
          console.error('[audit-logs] auth check failed:', err);
          showPanel('al-error-panel');
        });
    }

    if (retryBtn) retryBtn.addEventListener('click', checkSession);

    checkSession();
  });
})();
