(function () {
  'use strict';

  var API_BASE = '/api/admin';

  var ADMIN_PAGE = 'administrator';
  var GROUPS_PAGE = 'manage-users#groups';

  function parseJson(res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      return { status: res.status, data: data };
    });
  }

  function request(method, path, body) {
    var options = {
      method: method,
      credentials: 'include',
      headers: { 'Accept': 'application/json' }
    };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    return fetch(API_BASE + path, options).then(parseJson);
  }

  function plural(count, word) {
    return count + ' ' + word + (count === 1 ? '' : 's');
  }

  function people(count) {
    return count + (count === 1 ? ' person' : ' people');
  }

  function fullName(user) {
    return [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  }

  document.addEventListener('DOMContentLoaded', function () {
    var groupId = new URLSearchParams(window.location.search).get('id');
    var panels = Array.prototype.slice.call(document.querySelectorAll('.admin-panel'));
    var myPermissions = [];
    var group = null;

    function can(permission) {
      return myPermissions.indexOf(permission) !== -1;
    }

    function showPanel(panelId) {
      panels.forEach(function (panel) { panel.hidden = panel.id !== panelId; });
    }

    function goToLogin() {
      window.location.replace(ADMIN_PAGE);
    }

    function handleApiFailure(result) {
      if (result.status === 401) {
        goToLogin();
        return true;
      }
      if (result.status === 403) {
        var reason = result.data && result.data.reason;
        if (reason === 'missing_permission' || reason === 'no_permission_group') {
          showToast((result.data && result.data.error) || 'You do not have permission to do this.', 'error');
          return true;
        }
        goToLogin();
        return true;
      }
      return false;
    }

    var openModal = null;

    function closeModal() {
      if (!openModal) return;
      openModal.hidden = true;
      document.body.style.overflow = '';
      document.documentElement.style.overflow = '';
      openModal = null;
    }

    function showModal(modalId) {
      closeModal();
      var modal = document.getElementById(modalId);
      if (!modal) return;
      modal.hidden = false;
      document.body.style.overflow = 'hidden';
      document.documentElement.style.overflow = 'hidden';
      openModal = modal;
    }

    Array.prototype.forEach.call(document.querySelectorAll('.admin-modal [data-modal-close]'), function (el) {
      el.addEventListener('click', closeModal);
    });

    var logoutButtons = [
      document.getElementById('admin-logout-btn'),
      document.getElementById('admin-logout-btn-mobile')
    ].filter(Boolean);

    logoutButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        logoutButtons.forEach(function (b) { b.disabled = true; });
        request('POST', '/logout')
          .catch(function (err) { console.error('[user-group] logout failed:', err); })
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
        setTimeout(function () {
          if (toast.parentNode) toast.parentNode.removeChild(toast);
        }, 250);
      }
      toast.addEventListener('click', dismiss);
      setTimeout(dismiss, 5000);
    }

    function setFormStatus(el, message, type) {
      el.textContent = message;
      el.classList.remove('is-success', 'is-error');
      el.classList.add('is-visible', type === 'success' ? 'is-success' : 'is-error');
    }

    function clearFormStatus(el) {
      el.classList.remove('is-visible', 'is-success', 'is-error');
      el.textContent = '';
    }

    function setListMessage(el, message) {
      el.innerHTML = '';
      var p = document.createElement('p');
      p.className = 'onboardings-message';
      p.textContent = message;
      el.appendChild(p);
    }

    var tabs = Array.prototype.slice.call(document.querySelectorAll('.admin-tab[data-tab]'));
    var tabPanels = Array.prototype.slice.call(document.querySelectorAll('.admin-tab-panel[data-tab-panel]'));

    function selectTab(name) {
      tabs.forEach(function (tab) {
        var active = tab.dataset.tab === name;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      tabPanels.forEach(function (panel) { panel.hidden = panel.dataset.tabPanel !== name; });
      if (name === 'emails') loadEmails();
      if (name === 'details') renderDetails();
    }

    function panelShown(name) {
      return tabPanels.some(function (panel) { return panel.dataset.tabPanel === name && !panel.hidden; });
    }

    tabs.forEach(function (tab) {
      tab.addEventListener('click', function () { selectTab(tab.dataset.tab); });
    });

    var composer = window.NKSEmailComposer.create({
      apiBase: API_BASE,
      showModal: showModal,
      closeModal: closeModal,
      showToast: showToast,
      setFormStatus: setFormStatus,
      clearFormStatus: clearFormStatus,
      handleApiFailure: handleApiFailure,
      parseJson: parseJson
    });

    var nameEl = document.getElementById('gp-name');
    var descriptionEl = document.getElementById('gp-description');
    var metaEl = document.getElementById('gp-meta');
    var actionsEl = document.getElementById('gp-actions');
    var membersList = document.getElementById('gp-members-list');
    var memberSearch = document.getElementById('gp-member-search');
    var addMembersBtn = document.getElementById('gp-add-members-btn');
    var emailsList = document.getElementById('gp-emails-list');
    var emailsTab = document.getElementById('gp-tab-emails');

    function renderHeader() {
      document.title = group.name + ' - NK Securities Research';
      nameEl.textContent = group.name;
      descriptionEl.textContent = group.description || '';
      descriptionEl.hidden = !group.description;
      metaEl.textContent = [
        plural(group.members.length, 'member'),
        group.createdAt ? 'Created ' + new Date(group.createdAt).toLocaleDateString() : '',
        group.createdBy ? 'by ' + group.createdBy.name : ''
      ].filter(Boolean).join(' · ').replace(' · by ', ' by ');
    }

    function requireMembers() {
      if (group.members.length) return true;
      showToast('This group has no members yet. Add some first.', 'error');
      return false;
    }

    function emailGroup(kind, replyTo) {
      if (!requireMembers()) return;
      if (detailsDirty && !window.confirm('You have unsaved changes on the Details tab. Emails use the saved details only. Continue without your changes?')) return;
      var combined = kind === 'combined';
      composer.open({
        kind: kind,
        users: group.members,
        fields: group.fields || [],
        url: API_BASE + '/user-groups/' + encodeURIComponent(group.id) + '/send-email',
        payload: { mode: kind },
        memberCc: !combined,
        memberFiles: !combined,
        replyTo: replyTo || null,
        heading: replyTo ? 'Reply to Group Email' : combined ? 'Email Whole Group' : 'Email Each Member',
        description: combined
          ? 'One email to all ' + plural(group.members.length, 'member') + ' of "' + group.name + '". Choose below whether they can see each other\'s addresses.'
          : 'Each of the ' + plural(group.members.length, 'member') + ' of "' + group.name + '" gets their own separate email. Use Personalize to add their name.',
        onSent: function () { if (panelShown('emails')) loadEmails(); }
      });
    }

    function renderActions() {
      actionsEl.innerHTML = '';
      var items = [];

      if (can('email_users')) {
        items.push({ label: 'Email whole group (one combined email)', onSelect: function () { emailGroup('combined'); } });
        items.push({ label: 'Email each member separately', onSelect: function () { emailGroup('separate'); } });
      }
      if (can('manage_users')) {
        items.push({ label: 'Add members', onSelect: openAddMembers });
        items.push({ label: 'Edit name and description', onSelect: openEdit });
        items.push({ label: 'Delete group', danger: true, onSelect: deleteGroup });
      }
      if (!items.length) return;

      var menu = window.NKSRowMenu.build(items);
      var button = menu.querySelector('.row-menu-btn');
      button.classList.add('group-actions-btn');
      button.textContent = 'Actions';
      button.setAttribute('aria-label', 'Group actions');
      actionsEl.appendChild(menu);
    }

    function renderMemberRow(user) {
      var row = document.createElement('div');
      row.className = 'onboarding-row';

      var info = document.createElement('div');
      info.className = 'onboarding-row-info';
      var name = document.createElement('div');
      name.className = 'onboarding-row-name';
      name.textContent = fullName(user) || user.email;
      info.appendChild(name);
      var meta = document.createElement('div');
      meta.className = 'onboarding-row-meta';
      meta.textContent = [user.email, user.createdAt ? 'Added ' + new Date(user.createdAt).toLocaleDateString() : '']
        .filter(Boolean).join(' · ');
      info.appendChild(meta);
      row.appendChild(info);

      var actions = document.createElement('div');
      actions.className = 'onboarding-row-actions';
      if (user.isAdmin) {
        var badge = document.createElement('span');
        badge.className = 'user-badge is-admin';
        badge.textContent = 'Admin';
        actions.appendChild(badge);
      }
      if (can('manage_users')) {
        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'onboarding-row-btn is-danger';
        remove.textContent = 'Remove';
        remove.setAttribute('aria-label', 'Remove ' + (fullName(user) || user.email) + ' from the group');
        remove.addEventListener('click', function () { removeMember(user, remove); });
        actions.appendChild(remove);
      }
      row.appendChild(actions);
      return row;
    }

    function renderMembers() {
      var term = memberSearch.value.trim().toLowerCase();
      var shown = group.members.filter(function (user) {
        return !term || (fullName(user) + ' ' + user.email).toLowerCase().indexOf(term) !== -1;
      });

      membersList.innerHTML = '';
      if (!shown.length) {
        setListMessage(membersList, group.members.length
          ? 'No members match your search.'
          : (can('manage_users') ? 'No members yet. Use "Add members" to add people.' : 'No members yet.'));
        return;
      }
      shown.forEach(function (user) { membersList.appendChild(renderMemberRow(user)); });
    }

    memberSearch.addEventListener('input', renderMembers);

    function removeMember(user, btn) {
      var label = fullName(user) || user.email;
      if (!window.confirm('Remove ' + label + ' from "' + group.name + '"? Their account is not affected.')) return;

      btn.disabled = true;
      btn.textContent = 'Removing…';
      request('DELETE', '/user-groups/' + encodeURIComponent(group.id) + '/members/' + encodeURIComponent(user.id))
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200) {
            showToast('Removed ' + label + ' from the group.', 'success');
            loadGroup();
            return;
          }
          showToast((result.data && result.data.error) || 'Could not remove that member.', 'error');
          btn.disabled = false;
          btn.textContent = 'Remove';
        })
        .catch(function (err) {
          console.error('[user-group] remove member failed:', err);
          showToast('Could not remove that member.', 'error');
          btn.disabled = false;
          btn.textContent = 'Remove';
        });
    }

    var addList = document.getElementById('gp-add-list');
    var addSearch = document.getElementById('gp-add-search');
    var addSince = document.getElementById('gp-add-since');
    var addSelectAll = document.getElementById('gp-add-select-all');
    var addCount = document.getElementById('gp-add-count');
    var addSubmit = document.getElementById('gp-add-submit');
    var candidates = [];
    var shownCandidates = [];
    var chosen = {};

    function updateAddSelection() {
      var count = Object.keys(chosen).length;
      var shownChosen = shownCandidates.filter(function (user) { return chosen[user.id]; }).length;
      addCount.textContent = count ? count + ' selected' : 'None selected';
      addSubmit.disabled = !count;
      addSubmit.textContent = count ? 'Add ' + count + ' to group' : 'Add to group';
      addSelectAll.disabled = !shownCandidates.length;
      addSelectAll.checked = shownCandidates.length > 0 && shownChosen === shownCandidates.length;
      addSelectAll.indeterminate = shownChosen > 0 && shownChosen < shownCandidates.length;
    }

    function renderCandidates() {
      var term = addSearch.value.trim().toLowerCase();
      var since = addSince.value ? new Date(addSince.value + 'T00:00:00') : null;
      shownCandidates = candidates.filter(function (user) {
        if (since && !(user.createdAt && new Date(user.createdAt) >= since)) return false;
        return !term || (fullName(user) + ' ' + user.email).toLowerCase().indexOf(term) !== -1;
      });

      addList.innerHTML = '';
      if (!shownCandidates.length) {
        setListMessage(addList, candidates.length ? 'No one matches your search.' : 'Everyone is already in this group.');
      }
      shownCandidates.forEach(function (user) {
        var row = document.createElement('label');
        row.className = 'onboarding-row is-clickable' + (chosen[user.id] ? ' is-selected' : '');

        var main = document.createElement('div');
        main.className = 'user-row-main';
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.className = 'user-select';
        box.checked = !!chosen[user.id];
        box.addEventListener('change', function () {
          if (box.checked) chosen[user.id] = user;
          else delete chosen[user.id];
          row.classList.toggle('is-selected', box.checked);
          updateAddSelection();
        });
        main.appendChild(box);

        var info = document.createElement('div');
        info.className = 'onboarding-row-info';
        var name = document.createElement('div');
        name.className = 'onboarding-row-name';
        name.textContent = fullName(user) || user.email;
        info.appendChild(name);
        var meta = document.createElement('div');
        meta.className = 'onboarding-row-meta';
        meta.textContent = [user.email, user.createdAt ? 'Added ' + new Date(user.createdAt).toLocaleDateString() : '']
          .filter(Boolean).join(' · ');
        info.appendChild(meta);
        main.appendChild(info);
        row.appendChild(main);
        addList.appendChild(row);
      });
      updateAddSelection();
    }

    addSearch.addEventListener('input', renderCandidates);
    addSince.addEventListener('change', renderCandidates);

    addSelectAll.addEventListener('change', function () {
      shownCandidates.forEach(function (user) {
        if (addSelectAll.checked) chosen[user.id] = user;
        else delete chosen[user.id];
      });
      renderCandidates();
    });

    function openAddMembers() {
      chosen = {};
      candidates = [];
      addSearch.value = '';
      addSince.value = '';
      setListMessage(addList, 'Loading users…');
      updateAddSelection();
      showModal('gp-add-members-modal');

      request('GET', '/users')
        .then(function (result) {
          if (result.status !== 200 || !Array.isArray(result.data)) {
            handleApiFailure(result);
            setListMessage(addList, (result.data && result.data.error) || 'Could not load users.');
            return;
          }
          var memberIds = {};
          group.members.forEach(function (user) { memberIds[user.id] = true; });
          candidates = result.data.filter(function (user) { return !user.isAdmin && !memberIds[user.id]; });
          renderCandidates();
          addSearch.focus();
        })
        .catch(function (err) {
          console.error('[user-group] users fetch failed:', err);
          setListMessage(addList, 'Could not load users.');
        });
    }

    addMembersBtn.addEventListener('click', openAddMembers);

    addSubmit.addEventListener('click', function () {
      var ids = Object.keys(chosen);
      if (!ids.length) return;

      addSubmit.disabled = true;
      addSubmit.textContent = 'Adding…';
      request('POST', '/user-groups/' + encodeURIComponent(group.id) + '/members', { userIds: ids })
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200 && result.data) {
            closeModal();
            showToast('Added ' + people(result.data.added) + ' to the group.', 'success');
            loadGroup();
            return;
          }
          showToast((result.data && result.data.error) || 'Could not add those people.', 'error');
          updateAddSelection();
        })
        .catch(function (err) {
          console.error('[user-group] add members failed:', err);
          showToast('Could not add those people.', 'error');
          updateAddSelection();
        });
    });

    var editForm = document.getElementById('gp-edit-form');
    var editStatus = document.getElementById('gp-edit-status');
    var editSubmit = document.getElementById('gp-edit-submit');
    var editName = document.getElementById('gp-edit-name');
    var editDescription = document.getElementById('gp-edit-description');

    function openEdit() {
      clearFormStatus(editStatus);
      editName.value = group.name;
      editDescription.value = group.description || '';
      showModal('gp-edit-modal');
      editName.focus();
    }

    editForm.addEventListener('submit', function (event) {
      event.preventDefault();
      clearFormStatus(editStatus);
      var name = editName.value.trim();
      if (!name) {
        setFormStatus(editStatus, 'Please name the group.', 'error');
        return;
      }

      editSubmit.disabled = true;
      request('PATCH', '/user-groups/' + encodeURIComponent(group.id), { name: name, description: editDescription.value.trim() })
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200 && result.data) {
            closeModal();
            showToast('Group updated.', 'success');
            loadGroup();
            return;
          }
          setFormStatus(editStatus, (result.data && result.data.error) || 'Could not update the group.', 'error');
        })
        .catch(function (err) {
          console.error('[user-group] update failed:', err);
          setFormStatus(editStatus, 'Something went wrong. Please try again.', 'error');
        })
        .finally(function () { editSubmit.disabled = false; });
    });

    function deleteGroup() {
      if (!window.confirm('Delete the group "' + group.name + '"? The people in it keep their accounts, and emails already sent or scheduled are not affected.')) return;

      request('DELETE', '/user-groups/' + encodeURIComponent(group.id))
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200) {
            window.location.href = GROUPS_PAGE;
            return;
          }
          showToast((result.data && result.data.error) || 'Could not delete the group.', 'error');
        })
        .catch(function (err) {
          console.error('[user-group] delete failed:', err);
          showToast('Could not delete the group.', 'error');
        });
    }

    var detailsWrap = document.getElementById('gp-details-wrap');
    var detailsState = document.getElementById('gp-details-state');
    var addFieldBtn = document.getElementById('gp-add-field-btn');
    var pasteBtn = document.getElementById('gp-paste-btn');
    var saveDetailsBtn = document.getElementById('gp-save-details-btn');
    var RESERVED_KEYS = ['firstname', 'lastname', 'fullname', 'email', 'if', 'else'];
    var draftFields = [];
    var draftValues = {};
    var detailsDirty = false;
    var newFieldCount = 0;

    function keyFromLabel(label) {
      var words = String(label || '').normalize('NFKD').replace(/[^A-Za-z0-9 ]+/g, ' ').trim().split(/\s+/).filter(Boolean);
      var key = words.map(function (word, index) {
        return (index === 0 ? word.charAt(0).toLowerCase() : word.charAt(0).toUpperCase()) + word.slice(1);
      }).join('');
      return /^[0-9]/.test(key) ? 'field' + key : key;
    }

    function fieldKey(field) {
      return field.key || keyFromLabel(field.label);
    }

    function resetDetailsDraft() {
      draftFields = (group.fields || []).map(function (field) { return { id: field.key, key: field.key, label: field.label }; });
      draftValues = {};
      group.members.forEach(function (member) {
        draftValues[member.id] = {};
        draftFields.forEach(function (field) { draftValues[member.id][field.id] = (member.values && member.values[field.key]) || ''; });
      });
      setDetailsDirty(false);
    }

    function setDetailsDirty(dirty) {
      detailsDirty = dirty;
      saveDetailsBtn.disabled = !dirty;
      detailsState.textContent = dirty ? 'Unsaved changes' : (draftFields.length ? 'All changes saved' : '');
      detailsState.classList.toggle('is-dirty', dirty);
    }

    function renderDetails() {
      if (!group) return;
      detailsWrap.innerHTML = '';
      if (!group.members.length) {
        var none = document.createElement('p');
        none.className = 'group-details-empty';
        none.textContent = 'Add members to the group first, then fill in their details here.';
        detailsWrap.appendChild(none);
        return;
      }
      if (!draftFields.length) {
        var empty = document.createElement('p');
        empty.className = 'group-details-empty';
        empty.textContent = 'No details yet. Use "Add detail" to add a column such as Roommate, or "Paste from spreadsheet" to bring in several at once.';
        detailsWrap.appendChild(empty);
        return;
      }

      var table = document.createElement('table');
      table.className = 'group-details-table';
      var head = document.createElement('thead');
      var headRow = document.createElement('tr');
      var memberHead = document.createElement('th');
      memberHead.className = 'group-details-member';
      memberHead.scope = 'col';
      memberHead.textContent = 'Member';
      headRow.appendChild(memberHead);

      draftFields.forEach(function (field) {
        var th = document.createElement('th');
        th.scope = 'col';
        var line = document.createElement('div');
        line.className = 'group-details-head';
        var label = document.createElement('input');
        label.type = 'text';
        label.maxLength = 60;
        label.value = field.label;
        label.setAttribute('aria-label', 'Detail name');
        var code = document.createElement('span');
        code.className = 'group-details-key';
        code.textContent = '{{' + fieldKey(field) + '}}';
        label.addEventListener('input', function () {
          field.label = label.value;
          code.textContent = fieldKey(field) ? '{{' + fieldKey(field) + '}}' : 'Use letters or numbers';
          setDetailsDirty(true);
        });
        line.appendChild(label);
        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'group-details-remove';
        remove.innerHTML = '&#10005;';
        remove.setAttribute('aria-label', 'Remove the ' + (field.label || 'new') + ' detail');
        remove.addEventListener('click', function () {
          if (!window.confirm('Remove "' + (field.label || 'this detail') + '" and its values for everyone? This takes effect when you save.')) return;
          draftFields = draftFields.filter(function (entry) { return entry !== field; });
          setDetailsDirty(true);
          renderDetails();
        });
        line.appendChild(remove);
        th.appendChild(line);
        th.appendChild(code);
        headRow.appendChild(th);
      });
      head.appendChild(headRow);
      table.appendChild(head);

      var body = document.createElement('tbody');
      group.members.forEach(function (member) {
        var row = document.createElement('tr');
        var who = document.createElement('th');
        who.scope = 'row';
        who.className = 'group-details-member';
        var name = document.createElement('div');
        name.className = 'group-details-member-name';
        name.textContent = fullName(member) || member.email;
        who.appendChild(name);
        var mail = document.createElement('div');
        mail.className = 'group-details-member-email';
        mail.textContent = member.email;
        who.appendChild(mail);
        row.appendChild(who);

        draftFields.forEach(function (field) {
          var cell = document.createElement('td');
          var input = document.createElement('input');
          input.type = 'text';
          input.maxLength = 1000;
          input.value = (draftValues[member.id] || {})[field.id] || '';
          input.setAttribute('aria-label', (field.label || 'Detail') + ' for ' + (fullName(member) || member.email));
          input.addEventListener('input', function () {
            draftValues[member.id] = draftValues[member.id] || {};
            draftValues[member.id][field.id] = input.value;
            setDetailsDirty(true);
          });
          cell.appendChild(input);
          row.appendChild(cell);
        });
        body.appendChild(row);
      });
      table.appendChild(body);
      detailsWrap.appendChild(table);
    }

    function addField(label) {
      newFieldCount += 1;
      var field = { id: 'new-' + newFieldCount, key: '', label: label || '' };
      draftFields.push(field);
      setDetailsDirty(true);
      return field;
    }

    addFieldBtn.addEventListener('click', function () {
      addField('');
      renderDetails();
      var inputs = detailsWrap.querySelectorAll('thead input');
      if (inputs.length) inputs[inputs.length - 1].focus();
    });

    function detailsProblem() {
      var seen = {};
      for (var i = 0; i < draftFields.length; i++) {
        var label = draftFields[i].label.trim();
        if (!label) return 'Every detail needs a name.';
        var key = fieldKey(draftFields[i]);
        if (!key) return '"' + label + '" needs at least one letter or number in its name.';
        if (RESERVED_KEYS.indexOf(key.toLowerCase()) !== -1) return '"' + label + '" is already available as {{' + key + '}}. Pick another name.';
        if (seen[key.toLowerCase()] || seen['label:' + label.toLowerCase()]) return 'There are two details called "' + label + '". Give each a different name.';
        seen[key.toLowerCase()] = true;
        seen['label:' + label.toLowerCase()] = true;
      }
      return null;
    }

    saveDetailsBtn.addEventListener('click', function () {
      var problem = detailsProblem();
      if (problem) {
        showToast(problem, 'error');
        return;
      }
      var fields = draftFields.map(function (field) {
        return field.key ? { key: field.key, label: field.label.trim() } : { label: field.label.trim() };
      });
      var values = {};
      group.members.forEach(function (member) {
        var own = {};
        draftFields.forEach(function (field) {
          var value = ((draftValues[member.id] || {})[field.id] || '').trim();
          if (value) own[fieldKey(field)] = value;
        });
        if (Object.keys(own).length) values[member.id] = own;
      });

      saveDetailsBtn.disabled = true;
      saveDetailsBtn.textContent = 'Saving…';
      request('PUT', '/user-groups/' + encodeURIComponent(group.id) + '/fields', { fields: fields, values: values })
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200 && result.data) {
            group.fields = result.data.fields;
            group.members.forEach(function (member) { member.values = result.data.values[member.id] || {}; });
            resetDetailsDraft();
            renderDetails();
            showToast('Details saved.', 'success');
            return;
          }
          showToast((result.data && result.data.error) || 'Could not save the details.', 'error');
          saveDetailsBtn.disabled = false;
        })
        .catch(function (err) {
          console.error('[user-group] save details failed:', err);
          showToast('Could not save the details.', 'error');
          saveDetailsBtn.disabled = false;
        })
        .finally(function () { saveDetailsBtn.textContent = 'Save details'; });
    });

    window.addEventListener('beforeunload', function (event) {
      if (!detailsDirty) return;
      event.preventDefault();
      event.returnValue = '';
    });

    var pasteForm = document.getElementById('gp-paste-form');
    var pasteInput = document.getElementById('gp-paste-input');
    var pasteStatus = document.getElementById('gp-paste-status');

    pasteBtn.addEventListener('click', function () {
      clearFormStatus(pasteStatus);
      pasteInput.value = '';
      showModal('gp-paste-modal');
      pasteInput.focus();
    });

    function splitRows(text) {
      var delimiter = text.indexOf('\t') !== -1 ? '\t' : ',';
      var rows = [];
      var row = [];
      var cell = '';
      var quoted = false;
      for (var i = 0; i < text.length; i++) {
        var ch = text[i];
        if (quoted) {
          if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
          else if (ch === '"') quoted = false;
          else cell += ch;
        } else if (ch === '"' && cell === '') quoted = true;
        else if (ch === delimiter) { row.push(cell); cell = ''; }
        else if (ch === '\n' || ch === '\r') {
          if (ch === '\r' && text[i + 1] === '\n') i++;
          row.push(cell); rows.push(row); row = []; cell = '';
        } else cell += ch;
      }
      if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
      return rows
        .map(function (cells) { return cells.map(function (value) { return value.trim(); }); })
        .filter(function (cells) { return cells.some(Boolean); });
    }

    pasteForm.addEventListener('submit', function (event) {
      event.preventDefault();
      clearFormStatus(pasteStatus);
      var rows = splitRows(pasteInput.value);
      if (rows.length < 2) {
        setFormStatus(pasteStatus, 'Paste the header row and at least one row of values.', 'error');
        return;
      }
      var header = rows[0];
      var emailCol = -1;
      var nameCol = -1;
      header.forEach(function (title, index) {
        var lower = title.toLowerCase().replace(/[^a-z]/g, '');
        if (emailCol === -1 && /^(email|emailaddress|emailid|mail)$/.test(lower)) emailCol = index;
        else if (nameCol === -1 && /^(name|fullname|member|intern|employee|candidate)$/.test(lower)) nameCol = index;
      });
      if (emailCol === -1 && nameCol === -1) {
        setFormStatus(pasteStatus, 'Add a column called Email or Name so each row can be matched to a member.', 'error');
        return;
      }

      var byEmail = {};
      var byName = {};
      group.members.forEach(function (member) {
        byEmail[String(member.email || '').toLowerCase()] = member;
        var name = fullName(member).toLowerCase().replace(/\s+/g, ' ');
        if (name) byName[name] = byName[name] === undefined ? member : null;
      });

      var columns = [];
      header.forEach(function (title, index) {
        if (index === emailCol || index === nameCol || !title) return;
        var existing = draftFields.filter(function (field) { return field.label.trim().toLowerCase() === title.toLowerCase(); })[0];
        columns.push({ index: index, field: existing || null, title: title });
      });
      if (!columns.length) {
        setFormStatus(pasteStatus, 'There are no detail columns to fill in besides Email and Name.', 'error');
        return;
      }

      var matched = [];
      var unmatched = [];
      rows.slice(1).forEach(function (cells) {
        var member = emailCol !== -1 && cells[emailCol] ? byEmail[cells[emailCol].toLowerCase()] : null;
        if (!member && nameCol !== -1 && cells[nameCol]) member = byName[cells[nameCol].toLowerCase().replace(/\s+/g, ' ')] || null;
        if (!member) {
          unmatched.push(cells[emailCol] || cells[nameCol] || 'a row');
          return;
        }
        matched.push({ member: member, cells: cells });
      });
      if (!matched.length) {
        setFormStatus(pasteStatus, 'None of the rows matched a member of this group. Check the emails or names.', 'error');
        return;
      }

      columns.forEach(function (column) { if (!column.field) column.field = addField(column.title); });
      matched.forEach(function (entry) {
        draftValues[entry.member.id] = draftValues[entry.member.id] || {};
        columns.forEach(function (column) { draftValues[entry.member.id][column.field.id] = entry.cells[column.index] || ''; });
      });
      setDetailsDirty(true);
      renderDetails();
      closeModal();
      var message = 'Filled in ' + people(matched.length) + '. Check the table, then click Save details.';
      if (unmatched.length) {
        message += ' Not matched: ' + unmatched.slice(0, 5).join(', ') + (unmatched.length > 5 ? ' and ' + (unmatched.length - 5) + ' more' : '') + '.';
      }
      showToast(message, unmatched.length ? 'error' : 'success');
    });

    var STATUS_BADGES = {
      sent: { className: 'status-completed', label: 'Sent' },
      pending: { className: 'status-pending', label: 'Scheduled' },
      partial: { className: 'status-pending', label: 'Sending' },
      failed: { className: 'status-expired', label: 'Failed' },
      cancelled: { className: 'status-cancelled', label: 'Cancelled' }
    };

    function emailState(email) {
      if (email.pending && email.sent) return 'partial';
      if (email.pending) return 'pending';
      if (email.sent) return 'sent';
      if (email.failed) return 'failed';
      return 'cancelled';
    }

    function cancelGroupEmail(email, btn) {
      var separate = email.kind === 'separate';
      var question = separate
        ? 'Cancel this email for the ' + people(email.pending) + ' it has not gone to yet?'
        : 'Cancel this scheduled email to the whole group?';
      if (!window.confirm(question)) return;

      btn.disabled = true;
      btn.textContent = 'Cancelling…';
      var path = separate
        ? '/email-batches/' + encodeURIComponent(email.id) + '/cancel'
        : '/user-groups/' + encodeURIComponent(group.id) + '/emails/' + encodeURIComponent(email.id) + '/cancel';

      request('POST', path)
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200) {
            var message = separate
              ? 'Cancelled ' + plural(result.data.cancelled, 'scheduled email') + '.' +
                (result.data.stillSending ? ' ' + result.data.stillSending + ' were already being sent.' : '')
              : 'Scheduled email cancelled.';
            showToast(message, 'success');
            loadEmails();
            return;
          }
          showToast((result.data && result.data.error) || 'Could not cancel that email.', 'error');
          loadEmails();
        })
        .catch(function (err) {
          console.error('[user-group] cancel failed:', err);
          showToast('Could not cancel that email.', 'error');
          btn.disabled = false;
          btn.textContent = 'Cancel';
        });
    }

    function editGroupEmail(email, btn) {
      var separate = email.kind === 'separate';
      var path = separate
        ? '/email-batches/' + encodeURIComponent(email.id)
        : '/user-groups/' + encodeURIComponent(group.id) + '/emails/' + encodeURIComponent(email.id);

      btn.disabled = true;
      btn.textContent = 'Opening…';
      request('GET', path + '/edit')
        .then(function (result) {
          btn.disabled = false;
          btn.textContent = 'Edit';
          if (handleApiFailure(result)) return;
          if (result.status !== 200 || !result.data) {
            showToast((result.data && result.data.error) || 'Could not open that email.', 'error');
            loadEmails();
            return;
          }
          var data = result.data;
          composer.open({
            kind: separate ? 'separate' : 'combined',
            users: data.people,
            fields: separate ? data.fields : [],
            edit: data,
            method: 'PATCH',
            url: API_BASE + path,
            description: separate
              ? 'Changes go to the ' + people(data.pending) + ' this email has not been sent to yet. Their own CC, files and conversation stay as they are.'
              : 'One email to ' + people(data.recipients) + ' of "' + group.name + '". The recipients stay the same.',
            onSent: function () { if (panelShown('emails')) loadEmails(); }
          });
        })
        .catch(function (err) {
          console.error('[user-group] open email editor failed:', err);
          showToast('Could not open that email.', 'error');
          btn.disabled = false;
          btn.textContent = 'Edit';
        });
    }

    function enableReplies(email, btn) {
      btn.disabled = true;
      btn.textContent = 'Checking Sent mail…';
      request('POST', '/user-groups/' + encodeURIComponent(group.id) + '/emails/' + encodeURIComponent(email.id) + '/recover')
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status === 200 && result.data) {
            var data = result.data;
            var message = data.recovered === data.total
              ? 'Replies enabled for ' + people(data.recovered) + '.'
              : 'Replies enabled for ' + data.recovered + ' of ' + data.total + '. ' + data.notFound +
                ' could not be found in the Sent folder of ' + data.mailbox + ', so they stay as they are.';
            showToast(message, data.recovered ? 'success' : 'error');
            loadEmails();
            return;
          }
          showToast((result.data && result.data.error) || 'Could not enable replies for that email.', 'error');
          btn.disabled = false;
          btn.textContent = 'Enable replies';
        })
        .catch(function (err) {
          console.error('[user-group] enable replies failed:', err);
          showToast('Could not enable replies for that email.', 'error');
          btn.disabled = false;
          btn.textContent = 'Enable replies';
        });
    }

    function renderEmailRow(email) {
      var row = document.createElement('div');
      row.className = 'onboarding-row';

      var info = document.createElement('div');
      info.className = 'onboarding-row-info';
      var title = document.createElement('div');
      title.className = 'onboarding-row-name';
      title.textContent = email.title;
      info.appendChild(title);

      var kind = email.kind === 'separate'
        ? 'Separate emails to ' + people(email.recipients)
        : 'One email to ' + people(email.recipients) +
          (email.addressing === 'bcc' ? ' (BCC)' : ' (To)');
      var parts = [kind];
      if (email.isReply) parts.unshift('Reply');
      if (email.attachmentCount) parts.push(email.attachmentCount + (email.attachmentCount === 1 ? ' attachment' : ' attachments'));
      var state = emailState(email);
      if (state === 'pending') parts.push('Scheduled for ' + new Date(email.scheduledAt).toLocaleString());
      if (email.kind === 'separate' && (state === 'partial' || email.failed || email.cancelled)) {
        parts.push([
          email.sent ? email.sent + ' sent' : '',
          email.pending ? email.pending + ' waiting' : '',
          email.failed ? email.failed + ' failed' : '',
          email.cancelled ? email.cancelled + ' cancelled' : ''
        ].filter(Boolean).join(', '));
      }
      if (email.lastSentAt && state !== 'pending') parts.push('Sent ' + new Date(email.lastSentAt).toLocaleString());
      if (email.sentBy) parts.push('by ' + email.sentBy);
      if (email.createdVia === 'ai') parts.push('Sent via AI' + (email.mcpClientName ? ' (' + email.mcpClientName + ')' : ''));

      var meta = document.createElement('div');
      meta.className = 'onboarding-row-meta';
      meta.textContent = parts.join(' · ').replace(' · by ', ' by ');
      info.appendChild(meta);

      if (email.failed && email.lastError) {
        var error = document.createElement('div');
        error.className = 'onboarding-row-error';
        error.textContent = email.lastError;
        info.appendChild(error);
      }
      row.appendChild(info);

      var actions = document.createElement('div');
      actions.className = 'onboarding-row-actions';
      if (email.missingThread && can('email_users')) {
        var recover = document.createElement('button');
        recover.type = 'button';
        recover.className = 'onboarding-row-btn';
        recover.textContent = 'Enable replies';
        recover.setAttribute('aria-label', 'Enable replies to ' + email.title);
        recover.addEventListener('click', function () { enableReplies(email, recover); });
        actions.appendChild(recover);
      }
      if (email.replyable && can('email_users')) {
        var reply = document.createElement('button');
        reply.type = 'button';
        reply.className = 'onboarding-row-btn';
        reply.textContent = 'Reply';
        reply.setAttribute('aria-label', 'Reply to ' + email.title);
        reply.addEventListener('click', function () {
          emailGroup(email.kind, { id: email.id, title: email.title, isReply: email.isReply });
        });
        actions.appendChild(reply);
      }
      if (email.pending && can('email_users')) {
        var edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'onboarding-row-btn';
        edit.textContent = 'Edit';
        edit.setAttribute('aria-label', 'Edit ' + email.title);
        edit.addEventListener('click', function () { editGroupEmail(email, edit); });
        actions.appendChild(edit);
        var cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'onboarding-row-btn is-danger';
        cancel.textContent = 'Cancel';
        cancel.addEventListener('click', function () { cancelGroupEmail(email, cancel); });
        actions.appendChild(cancel);
      }
      var style = STATUS_BADGES[state];
      var badge = document.createElement('span');
      badge.className = 'onboarding-badge ' + style.className;
      badge.textContent = style.label;
      actions.appendChild(badge);
      row.appendChild(actions);
      return row;
    }

    function loadEmails() {
      if (!group || !can('email_users')) return;
      setListMessage(emailsList, 'Loading emails…');
      request('GET', '/user-groups/' + encodeURIComponent(group.id) + '/emails')
        .then(function (result) {
          if (result.status !== 200 || !Array.isArray(result.data)) {
            handleApiFailure(result);
            setListMessage(emailsList, (result.data && result.data.error) || 'Could not load emails.');
            return;
          }
          emailsList.innerHTML = '';
          if (!result.data.length) {
            setListMessage(emailsList, 'Nothing has been emailed to this group yet.');
            return;
          }
          result.data.forEach(function (email) { emailsList.appendChild(renderEmailRow(email)); });
        })
        .catch(function (err) {
          console.error('[user-group] emails fetch failed:', err);
          setListMessage(emailsList, 'Could not load emails.');
        });
    }

    function loadGroup() {
      return request('GET', '/user-groups/' + encodeURIComponent(groupId))
        .then(function (result) {
          if (result.status === 404 || result.status === 400) {
            showPanel('gp-missing-panel');
            return;
          }
          if (result.status !== 200 || !result.data || !result.data.id) {
            if (handleApiFailure(result)) return;
            showPanel('gp-error-panel');
            return;
          }
          var firstLoad = !group;
          group = result.data;
          group.fields = group.fields || [];
          renderHeader();
          renderMembers();
          if (detailsDirty) {
            group.members.forEach(function (member) { draftValues[member.id] = draftValues[member.id] || {}; });
          } else {
            resetDetailsDraft();
          }
          if (panelShown('details')) renderDetails();
          if (firstLoad) {
            renderActions();
            showPanel('gp-content-panel');
          }
        })
        .catch(function (err) {
          console.error('[user-group] group fetch failed:', err);
          showPanel('gp-error-panel');
        });
    }

    function checkAuth() {
      showPanel('gp-loading-panel');
      if (!groupId) {
        showPanel('gp-missing-panel');
        return;
      }

      request('GET', '/auth')
        .then(function (result) {
          if (!result.data || !result.data.auth) {
            goToLogin();
            return;
          }
          logoutButtons.forEach(function (btn) { btn.classList.add('is-visible'); });

          var user = result.data.user || {};
          myPermissions = Array.isArray(user.permissions) ? user.permissions : [];

          if (!can('manage_users') && !can('email_users')) {
            showPanel('gp-denied-panel');
            return;
          }

          addMembersBtn.hidden = !can('manage_users');
          emailsTab.hidden = !can('email_users');
          loadGroup();
        })
        .catch(function (err) {
          console.error('[user-group] auth check failed:', err);
          showPanel('gp-error-panel');
        });
    }

    var retryBtn = document.getElementById('gp-retry-btn');
    if (retryBtn) retryBtn.addEventListener('click', checkAuth);

    checkAuth();
  });
})();
