(function () {
  'use strict';

  var API_BASE = '/api/admin';
  var ADMIN_PAGE = 'administrator.html';
  var PAGE_SIZE = 25;
  var VIEW_PERMISSION = 'view_cv_submissions';
  var STATUS_LABELS = { new: 'New', reviewed: 'Reviewed', shortlisted: 'Shortlisted', rejected: 'Rejected' };

  function parseJson(res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      return { status: res.status, ok: res.ok, data: data || {} };
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var panels = ['cv-loading-panel', 'cv-content-panel', 'cv-denied-panel', 'cv-error-panel']
      .map(function (id) { return document.getElementById(id); })
      .filter(Boolean);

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
          showPanel('cv-denied-panel');
          return true;
        }
        goToLogin();
        return true;
      }
      return false;
    }

    var logoutButtons = [
      document.getElementById('admin-logout-btn'),
      document.getElementById('admin-logout-btn-mobile')
    ].filter(Boolean);

    logoutButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        logoutButtons.forEach(function (b) { b.disabled = true; });
        fetch(API_BASE + '/logout', { method: 'POST', credentials: 'include', headers: { 'Accept': 'application/json' } })
          .catch(function (err) { console.error('[cv-submissions] logout failed:', err); })
          .finally(goToLogin);
      });
    });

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

    var listEl = document.getElementById('cv-list');
    var totalEl = document.getElementById('cv-total');
    var searchEl = document.getElementById('cv-search');
    var statusEl = document.getElementById('cv-status');
    var cutoffEl = document.getElementById('cv-cutoff');
    var minCgpaEl = document.getElementById('cv-min-cgpa');
    var fromEl = document.getElementById('cv-from');
    var toEl = document.getElementById('cv-to');
    var paginationEl = document.getElementById('cv-pagination');
    var prevBtn = document.getElementById('cv-prev');
    var nextBtn = document.getElementById('cv-next');
    var pageInfoEl = document.getElementById('cv-page-info');
    var retryBtn = document.getElementById('cv-retry-btn');

    var state = { page: 1, totalPages: 1, request: 0, statusesLoaded: false };

    function setListMessage(message) {
      listEl.textContent = '';
      var p = document.createElement('p');
      p.className = 'onboardings-message';
      p.textContent = message;
      listEl.appendChild(p);
    }

    function formatDate(iso) {
      var d = new Date(iso);
      if (isNaN(d.getTime())) return '';
      return d.toLocaleString('en-IN', {
        year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata'
      });
    }

    function formatSize(bytes) {
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function el(tag, className, text) {
      var node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = text;
      return node;
    }

    function detail(list, label, value, href) {
      if (!value) return;
      list.appendChild(el('dt', null, label));
      var dd = el('dd');
      if (href) {
        var a = el('a', null, value);
        a.href = href;
        if (/^https?:/i.test(href)) {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        dd.appendChild(a);
      } else {
        dd.textContent = value;
      }
      list.appendChild(dd);
    }

    function statusBadge(status) {
      return el('span', 'audit-badge cv-status cv-status-' + status, STATUS_LABELS[status] || status);
    }

    function openFile(entry, download, button) {
      var popup = download ? null : window.open('', '_blank');
      button.disabled = true;
      fetch(API_BASE + '/cv-submissions/' + encodeURIComponent(entry.id) + '/file' + (download ? '?download=true' : ''), {
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (!result.ok || !result.data.url) {
            if (popup) popup.close();
            if (handleApiFailure(result)) return;
            showToast((result.data && result.data.error) || 'Could not open the CV.');
            return;
          }
          if (popup) {
            popup.opener = null;
            popup.location.href = result.data.url;
            return;
          }
          var link = document.createElement('a');
          link.href = result.data.url;
          link.rel = 'noopener';
          document.body.appendChild(link);
          link.click();
          link.remove();
        })
        .catch(function (err) {
          if (popup) popup.close();
          console.error('[cv-submissions] file link failed:', err);
          showToast('Could not open the CV.');
        })
        .finally(function () { button.disabled = false; });
    }

    function changeStatus(entry, select, row) {
      var previous = entry.status;
      var next = select.value;
      if (next === previous) return;
      select.disabled = true;
      fetch(API_BASE + '/cv-submissions/' + encodeURIComponent(entry.id), {
        method: 'PATCH',
        credentials: 'include',
        headers: { 'Accept': 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: next })
      })
        .then(parseJson)
        .then(function (result) {
          if (!result.ok) {
            select.value = previous;
            if (handleApiFailure(result)) return;
            showToast((result.data && result.data.error) || 'Could not change the status.');
            return;
          }
          var open = row.open;
          var replacement = renderEntry(result.data);
          replacement.open = open;
          row.parentNode.replaceChild(replacement, row);
          showToast('Marked as ' + (STATUS_LABELS[next] || next) + '.', 'success');
          loadStatuses();
        })
        .catch(function (err) {
          select.value = previous;
          console.error('[cv-submissions] status change failed:', err);
          showToast('Could not change the status.');
        })
        .finally(function () { select.disabled = false; });
    }

    function renderEntry(entry) {
      var row = el('details', 'audit-row cv-row');
      var summary = el('summary', 'cv-summary');

      var main = el('div', 'audit-row-main');
      main.appendChild(el('span', 'audit-action', entry.name));
      main.appendChild(statusBadge(entry.status));
      if (entry.belowCutoff) main.appendChild(el('span', 'audit-badge cv-below', 'Below 7.5 cut-off'));
      if (!entry.emailed && !entry.belowCutoff) main.appendChild(el('span', 'audit-badge cv-below', 'Not emailed'));
      summary.appendChild(main);

      var meta = el('div', 'audit-row-meta');
      meta.appendChild(el('span', null, entry.email));
      meta.appendChild(el('span', 'audit-target', entry.college));
      meta.appendChild(el('span', 'cv-cgpa', 'CGPA ' + entry.cgpa));
      if (entry.role) meta.appendChild(el('span', 'audit-target', entry.role));
      summary.appendChild(meta);

      var sub = el('div', 'audit-row-sub');
      sub.appendChild(el('span', null, formatDate(entry.createdAt)));
      if (entry.phone) sub.appendChild(el('span', null, entry.phone));
      summary.appendChild(sub);
      row.appendChild(summary);

      var body = el('div', 'cv-body');
      var list = el('dl', 'cv-details');
      detail(list, 'Email', entry.email, 'mailto:' + entry.email);
      detail(list, 'Phone', entry.phone, entry.phone ? 'tel:' + entry.phone.replace(/[^\d+]/g, '') : null);
      detail(list, 'College', entry.college);
      detail(list, 'CGPA', String(entry.cgpa));
      detail(list, 'Role or area', entry.role);
      if (entry.linkedin && /^https?:\/\//i.test(entry.linkedin)) detail(list, 'LinkedIn', entry.linkedin, entry.linkedin);
      detail(list, 'Received', formatDate(entry.createdAt));
      if (entry.statusChangedBy) {
        detail(list, 'Status set by', entry.statusChangedBy + (entry.statusChangedAt ? ' on ' + formatDate(entry.statusChangedAt) : ''));
      }
      body.appendChild(list);

      if (entry.message) {
        body.appendChild(el('p', 'cv-message-label', 'Message'));
        body.appendChild(el('p', 'cv-message', entry.message));
      }

      var actions = el('div', 'cv-actions');
      if (entry.file) {
        var viewBtn = el('button', 'markdown-preview-btn', 'View CV');
        viewBtn.type = 'button';
        viewBtn.addEventListener('click', function () { openFile(entry, false, viewBtn); });
        var downloadBtn = el('button', 'markdown-preview-btn', 'Download');
        downloadBtn.type = 'button';
        downloadBtn.addEventListener('click', function () { openFile(entry, true, downloadBtn); });
        actions.appendChild(viewBtn);
        actions.appendChild(downloadBtn);
        actions.appendChild(el('span', 'cv-file-name', entry.file.originalName + ' · ' + formatSize(entry.file.sizeBytes)));
      } else {
        actions.appendChild(el('span', 'cv-file-name', 'No CV file was saved for this submission.'));
      }

      var statusWrap = el('label', 'cv-status-pick');
      statusWrap.appendChild(el('span', null, 'Status'));
      var selectWrap = el('div', 'select-wrapper');
      var select = el('select');
      Object.keys(STATUS_LABELS).forEach(function (value) {
        var opt = el('option', null, STATUS_LABELS[value]);
        opt.value = value;
        select.appendChild(opt);
      });
      select.value = entry.status;
      select.addEventListener('change', function () { changeStatus(entry, select, row); });
      selectWrap.appendChild(select);
      statusWrap.appendChild(selectWrap);
      actions.appendChild(statusWrap);
      body.appendChild(actions);

      row.appendChild(body);
      return row;
    }

    function buildQuery() {
      var params = ['page=' + state.page, 'limit=' + PAGE_SIZE];
      if (searchEl.value.trim()) params.push('q=' + encodeURIComponent(searchEl.value.trim()));
      if (statusEl.value) params.push('status=' + encodeURIComponent(statusEl.value));
      params.push('cutoff=' + encodeURIComponent(cutoffEl.value || 'above'));
      if (minCgpaEl.value !== '') params.push('minCgpa=' + encodeURIComponent(minCgpaEl.value));
      if (fromEl.value) params.push('from=' + encodeURIComponent(fromEl.value));
      if (toEl.value) params.push('to=' + encodeURIComponent(toEl.value));
      return params.join('&');
    }

    function updatePagination(data) {
      state.totalPages = data.totalPages || 1;
      totalEl.textContent = data.total + ' submission' + (data.total === 1 ? '' : 's');
      if (data.totalPages > 1) {
        paginationEl.hidden = false;
        pageInfoEl.textContent = 'Page ' + data.page + ' of ' + data.totalPages;
        prevBtn.disabled = data.page <= 1;
        nextBtn.disabled = data.page >= data.totalPages;
      } else {
        paginationEl.hidden = true;
      }
    }

    function fillStatuses(statuses) {
      var current = statusEl.value;
      statusEl.textContent = '';
      var all = el('option', null, 'All statuses');
      all.value = '';
      statusEl.appendChild(all);
      statuses.forEach(function (entry) {
        var opt = el('option', null, entry.label + ' (' + entry.count + ')');
        opt.value = entry.value;
        statusEl.appendChild(opt);
      });
      statusEl.value = current;
    }

    function load() {
      state.request += 1;
      var request = state.request;
      setListMessage('Loading…');
      fetch(API_BASE + '/cv-submissions?' + buildQuery(), { credentials: 'include', headers: { 'Accept': 'application/json' } })
        .then(parseJson)
        .then(function (result) {
          if (request !== state.request) return;
          if (!result.ok) {
            if (handleApiFailure(result)) return;
            totalEl.textContent = '';
            setListMessage((result.data && result.data.error) || 'Could not load CV submissions.');
            paginationEl.hidden = true;
            return;
          }
          var data = result.data;
          if (Array.isArray(data.statuses)) fillStatuses(data.statuses);
          state.page = data.page || 1;
          updatePagination(data);
          listEl.textContent = '';
          if (!data.submissions || !data.submissions.length) {
            setListMessage('No CV submissions match these filters.');
            return;
          }
          data.submissions.forEach(function (entry) { listEl.appendChild(renderEntry(entry)); });
        })
        .catch(function (err) {
          if (request !== state.request) return;
          console.error('[cv-submissions] load failed:', err);
          setListMessage('Could not load CV submissions.');
        });
    }

    function loadStatuses() {
      fetch(API_BASE + '/cv-submissions?limit=1', { credentials: 'include', headers: { 'Accept': 'application/json' } })
        .then(parseJson)
        .then(function (result) {
          if (result.ok && Array.isArray(result.data.statuses)) fillStatuses(result.data.statuses);
        })
        .catch(function () {});
    }

    function reload() {
      state.page = 1;
      load();
    }

    var searchTimer = null;
    searchEl.addEventListener('input', function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(reload, 300);
    });
    minCgpaEl.addEventListener('input', function () {
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(reload, 400);
    });
    [statusEl, cutoffEl, fromEl, toEl].forEach(function (input) {
      input.addEventListener('change', reload);
    });
    prevBtn.addEventListener('click', function () {
      if (state.page > 1) { state.page -= 1; load(); }
    });
    nextBtn.addEventListener('click', function () {
      if (state.page < state.totalPages) { state.page += 1; load(); }
    });

    function checkSession() {
      showPanel('cv-loading-panel');
      fetch(API_BASE + '/auth', { credentials: 'include', headers: { 'Accept': 'application/json' } })
        .then(parseJson)
        .then(function (result) {
          if (!result.ok || !result.data || result.data.auth !== true) {
            if (result.status >= 500) { showPanel('cv-error-panel'); return; }
            goToLogin();
            return;
          }
          var user = result.data.user || {};
          var permissions = Array.isArray(user.permissions) ? user.permissions : [];
          if (permissions.indexOf(VIEW_PERMISSION) === -1) {
            showPanel('cv-denied-panel');
            return;
          }
          showPanel('cv-content-panel');
          load();
        })
        .catch(function (err) {
          console.error('[cv-submissions] auth check failed:', err);
          showPanel('cv-error-panel');
        });
    }

    if (retryBtn) retryBtn.addEventListener('click', checkSession);

    checkSession();
  });
})();
