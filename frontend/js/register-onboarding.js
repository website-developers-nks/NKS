(function () {
  'use strict';

  var API_BASE = '/api/admin';
  var ADMIN_PAGE = 'administrator.html';

  var PREVIEW_STORAGE_KEY = 'nk-onboarding-form-preview';

  function parseJson(res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      return { status: res.status, data: data };
    });
  }

  function getParam(name) {
    try {
      return new URLSearchParams(window.location.search).get(name);
    } catch (e) {
      return null;
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    var panels = Array.prototype.slice.call(document.querySelectorAll('.admin-panel'));

    function showPanel(panelId) {
      panels.forEach(function (panel) { panel.hidden = panel.id !== panelId; });
    }

    function goToLogin() {
      window.location.replace(ADMIN_PAGE);
    }

    var markdownPreviewModal = document.getElementById('markdown-preview-modal');

    function closeMarkdownPreview() {
      if (markdownPreviewModal) markdownPreviewModal.hidden = true;
    }

    if (markdownPreviewModal) {
      Array.prototype.forEach.call(markdownPreviewModal.querySelectorAll('[data-modal-close]'), function (el) {
        el.addEventListener('click', closeMarkdownPreview);
      });
    }

    var formPreviewModal = document.getElementById('form-preview-modal');
    var formPreviewFrame = document.getElementById('form-preview-frame');

    function closeFormPreview() {
      if (formPreviewModal) formPreviewModal.hidden = true;
      if (formPreviewFrame) formPreviewFrame.removeAttribute('src');
      document.body.style.overflow = '';
      document.documentElement.style.overflow = '';
    }

    if (formPreviewModal) {
      Array.prototype.forEach.call(formPreviewModal.querySelectorAll('[data-modal-close]'), function (el) {
        el.addEventListener('click', closeFormPreview);
      });
    }

    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && formPreviewModal && !formPreviewModal.hidden) closeFormPreview();
    });

    var logoutButtons = [
      document.getElementById('admin-logout-btn'),
      document.getElementById('admin-logout-btn-mobile')
    ].filter(Boolean);

    function showLogout(visible) {
      logoutButtons.forEach(function (btn) { btn.classList.toggle('is-visible', !!visible); });
    }

    logoutButtons.forEach(function (btn) {
      btn.addEventListener('click', function () {
        logoutButtons.forEach(function (b) { b.disabled = true; });

        fetch(API_BASE + '/logout', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Accept': 'application/json' }
        })
          .catch(function (err) { console.error('[register-onboarding] logout failed:', err); })
          .finally(goToLogin);
      });
    });

    var toastContainer = document.getElementById('toast-container');
    var TOAST_VISIBLE_MS = 5000;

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
      setTimeout(dismiss, TOAST_VISIBLE_MS);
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

    function setFormStatus(el, message, type) {
      el.textContent = message;
      el.classList.remove('is-success', 'is-error');
      el.classList.add('is-visible', type === 'success' ? 'is-success' : 'is-error');
    }

    function clearFormStatus(el) {
      el.classList.remove('is-visible', 'is-success', 'is-error');
      el.textContent = '';
    }

    function sessionLengthToSeconds(value) {
      var match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value || '');
      if (!match) return null;
      return parseInt(match[1], 10) * 3600 + parseInt(match[2], 10) * 60;
    }

    function secondsToSessionLength(totalSeconds) {
      var hours = Math.floor(totalSeconds / 3600);
      var minutes = Math.floor((totalSeconds % 3600) / 60);
      return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0');
    }

    function parseEmailListInput(value) {
      if (!value) return undefined;
      var list = value.split(/[,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
      if (!list.length) return undefined;
      return list.length === 1 ? list[0] : list;
    }

    function markdownToHtml(markdown) {
      return window.NKSMarkdown ? window.NKSMarkdown.toEmailHtml(markdown) : '';
    }

    var userIdSelect = document.getElementById('ro-user-id');

    function setUserSelectMessage(message) {
      userIdSelect.innerHTML = '';
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = message;
      opt.disabled = true;
      opt.selected = true;
      userIdSelect.appendChild(opt);
    }

    function populateUserOptions(users) {
      if (!users || !users.length) {
        setUserSelectMessage('No users available');
        return;
      }

      userIdSelect.innerHTML = '';
      var placeholder = document.createElement('option');
      placeholder.value = '';
      placeholder.textContent = 'Select a user…';
      placeholder.disabled = true;
      placeholder.selected = true;
      placeholder.defaultSelected = true;
      userIdSelect.appendChild(placeholder);

      users.forEach(function (user) {
        var opt = document.createElement('option');
        opt.value = user.id;
        var name = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
        opt.textContent = name ? name + ' — ' + user.email : user.email;
        userIdSelect.appendChild(opt);
      });
    }

    var usersReady = Promise.resolve();

    function loadUserList(selectUserId) {
      setUserSelectMessage('Loading users…');

      usersReady = fetch(API_BASE + '/get-user-list', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (handleApiFailure(result)) {
            setUserSelectMessage('Could not load users');
            return;
          }
          if (result.status !== 200 || !Array.isArray(result.data)) {
            setUserSelectMessage('Could not load users');
            return;
          }
          populateUserOptions(result.data);
          if (selectUserId) userIdSelect.value = selectUserId;
          syncInviteSubjectPlaceholder();
        })
        .catch(function (err) {
          console.error('[register-onboarding] get-user-list failed:', err);
          setUserSelectMessage('Could not load users');
        });
      return usersReady;
    }

    var titleInput = document.getElementById('ro-title');
    var titleHint = document.getElementById('ro-title-hint');
    var COMPANY_EMAIL_NAMES = {
      nksecurities: 'NK Securities Research',
      'nk securities research & tech': 'NKS Research & Technology'
    };

    var TITLE_HINT_DEFAULT = 'Blank uses the subject shown in the box. The name always leads, so each candidate gets their own email thread.';

    function inviteeName() {
      var selected = userIdSelect.options[userIdSelect.selectedIndex];
      return selected && selected.value ? String(selected.textContent).split(' — ')[0].trim() : '';
    }

    function defaultInviteSubject() {
      var companyName = COMPANY_EMAIL_NAMES[document.getElementById('ro-company').value] || 'NK Securities Research';
      return (inviteeName() || 'Full Name') + ' | Complete your onboarding - ' + companyName;
    }

    function syncInviteSubjectPlaceholder() {
      if (titleInput) titleInput.placeholder = defaultInviteSubject();
      if (!titleHint) return;

      var custom = titleInput ? titleInput.value.trim() : '';
      titleHint.textContent = custom
        ? 'Subject: ' + (inviteeName() || 'Full Name') + ' | ' + custom
        : TITLE_HINT_DEFAULT;
    }

    ['ro-company', 'ro-user-id'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.addEventListener('change', syncInviteSubjectPlaceholder);
    });

    if (titleInput) titleInput.addEventListener('input', syncInviteSubjectPlaceholder);

    var extraFieldsDraft = [];
    var extraFieldsList = document.getElementById('ro-extra-fields-list');
    var extraFieldForm = document.getElementById('admin-extra-field-form');
    var extraFieldStatus = document.getElementById('admin-extra-field-status');
    var extraFieldTypeSelect = document.getElementById('ef-type');

    var EXTRA_TYPE_LABELS = {
      text: 'Short text',
      textarea: 'Long text',
      number: 'Number',
      date: 'Date',
      select: 'Choice',
      checkbox: 'Yes / no',
      document: 'Document'
    };

    function syncExtraFieldConstraints() {
      var type = extraFieldTypeSelect.value;
      Array.prototype.forEach.call(document.querySelectorAll('[data-ef-constraint]'), function (group) {
        group.hidden = group.dataset.efConstraint.split(' ').indexOf(type) === -1;
      });
    }

    if (extraFieldTypeSelect) extraFieldTypeSelect.addEventListener('change', syncExtraFieldConstraints);

    function describeExtraField(field) {
      var parts = [EXTRA_TYPE_LABELS[field.type] || field.type];
      if (field.required) parts.push('required');
      if (field.type === 'select' && field.options) parts.push(field.options.length + ' choices');
      if (field.type === 'number') {
        if (field.min !== undefined) parts.push('min ' + field.min);
        if (field.max !== undefined) parts.push('max ' + field.max);
      }
      if ((field.type === 'text' || field.type === 'textarea') && field.maxLength) {
        parts.push('max ' + field.maxLength + ' chars');
      }
      return parts.join(' · ');
    }

    function renderExtraFields() {
      if (!extraFieldsList) return;
      extraFieldsList.innerHTML = '';

      extraFieldsDraft.forEach(function (field, index) {
        var li = document.createElement('li');
        li.className = 'ro-attachment-item';

        var name = document.createElement('span');
        name.className = 'ro-attachment-name';
        name.textContent = field.label;
        li.appendChild(name);

        var meta = document.createElement('span');
        meta.className = 'ro-attachment-size';
        meta.textContent = describeExtraField(field);
        li.appendChild(meta);

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ro-attachment-remove';
        remove.setAttribute('aria-label', 'Remove ' + field.label);
        remove.textContent = '✕';
        remove.addEventListener('click', function () {
          extraFieldsDraft.splice(index, 1);
          renderExtraFields();
        });
        li.appendChild(remove);

        extraFieldsList.appendChild(li);
      });
    }

    function resetExtraFieldsDraft() {
      extraFieldsDraft = [];
      renderExtraFields();
    }

    var addExtraFieldBtn = document.getElementById('ro-add-extra-field-btn');
    if (addExtraFieldBtn) {
      addExtraFieldBtn.addEventListener('click', function () {
        extraFieldForm.reset();
        clearFormStatus(extraFieldStatus);
        syncExtraFieldConstraints();
        var modal = document.getElementById('admin-extra-field-modal');
        if (modal) modal.hidden = false;
        document.getElementById('ef-label').focus();
      });
    }

    function closeExtraFieldModal() {
      var modal = document.getElementById('admin-extra-field-modal');
      if (modal) modal.hidden = true;
    }

    Array.prototype.forEach.call(
      document.querySelectorAll('#admin-extra-field-modal [data-modal-close]'),
      function (el) { el.addEventListener('click', closeExtraFieldModal); }
    );

    if (extraFieldForm) {
      extraFieldForm.addEventListener('submit', function (event) {
        event.preventDefault();
        clearFormStatus(extraFieldStatus);

        var label = document.getElementById('ef-label').value.trim();
        var type = extraFieldTypeSelect.value;

        if (!label) {
          setFormStatus(extraFieldStatus, 'Please name the field.', 'error');
          return;
        }

        var duplicate = extraFieldsDraft.some(function (f) {
          return f.label.toLowerCase() === label.toLowerCase();
        });
        if (duplicate) {
          setFormStatus(extraFieldStatus, 'There is already a field with that name.', 'error');
          return;
        }

        var field = {
          label: label,
          type: type,
          required: document.getElementById('ef-required').checked
        };

        var help = document.getElementById('ef-help').value.trim();
        if (help) field.help = help;

        if (type === 'text' || type === 'textarea') {
          var maxLength = parseInt(document.getElementById('ef-maxlength').value, 10);
          if (!isNaN(maxLength) && maxLength > 0) field.maxLength = maxLength;
        }

        if (type === 'number') {
          var min = document.getElementById('ef-min').value.trim();
          var max = document.getElementById('ef-max').value.trim();
          if (min !== '') field.min = Number(min);
          if (max !== '') field.max = Number(max);
          if (field.min !== undefined && field.max !== undefined && field.min > field.max) {
            setFormStatus(extraFieldStatus, 'The minimum is above the maximum.', 'error');
            return;
          }
        }

        if (type === 'select') {
          var options = document.getElementById('ef-options').value
            .split('\n').map(function (o) { return o.trim(); }).filter(Boolean);
          if (options.length < 2) {
            setFormStatus(extraFieldStatus, 'Please give at least two choices, one per line.', 'error');
            return;
          }
          field.options = options;
        }

        extraFieldsDraft.push(field);
        renderExtraFields();
        closeExtraFieldModal();
        showToast('Extra field added.', 'success');
      });
    }

    var sheetSelect = document.getElementById('ro-sheet');
    var sheetsCache = [];

    function renderSheetOptions(selectedId) {
      if (!sheetSelect) return;
      sheetSelect.innerHTML = '';

      var none = document.createElement('option');
      none.value = '';
      none.textContent = sheetsCache.length ? "Don't record in a sheet" : 'No sheets set up yet';
      sheetSelect.appendChild(none);

      sheetsCache.forEach(function (sheet) {
        var opt = document.createElement('option');
        opt.value = sheet.id;
        opt.textContent = sheet.name + ' — ' + sheet.tabName;
        sheetSelect.appendChild(opt);
      });

      sheetSelect.value = selectedId || '';
    }

    var driveSelect = document.getElementById('ro-drive');

    function loadDriveConfigs(selectedId) {
      if (!driveSelect) return Promise.resolve();

      return fetch(API_BASE + '/drive', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (result.status !== 200 || !result.data || !Array.isArray(result.data.configs)) return;

          var configs = result.data.configs;
          driveSelect.innerHTML = '';

          var none = document.createElement('option');
          none.value = '';
          none.textContent = configs.length ? "Don't file documents" : 'No Drive sync set up yet';
          driveSelect.appendChild(none);

          configs.forEach(function (config) {
            var usable = config.mappedCount || config.defaultFolderId;
            var opt = document.createElement('option');
            opt.value = config.id;
            opt.textContent = usable ? config.name : config.name + ' — no folders set';
            opt.disabled = !usable;
            driveSelect.appendChild(opt);
          });

          driveSelect.value = selectedId || '';
          driveSelect.dataset.loaded = 'true';
        })
        .catch(function (err) {
          console.error('[register-onboarding] drive fetch failed:', err);
        });
    }

    function loadSheets(selectedId) {
      return fetch(API_BASE + '/sheets', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (result.status !== 200 || !result.data || !Array.isArray(result.data.sheets)) {
            handleApiFailure(result);
            return;
          }
          sheetsCache = result.data.sheets;
          renderSheetOptions(selectedId);
          sheetSelect.dataset.loaded = 'true';
        })
        .catch(function (err) {
          console.error('[register-onboarding] sheets fetch failed:', err);
        });
    }

    var extraContentInput = document.getElementById('ro-extra-content');
    var markdownPreviewBody = document.getElementById('markdown-preview-body');

    var mdEditor = document.getElementById('md-editor');
    var mdTabs = Array.prototype.slice.call(document.querySelectorAll('[data-md-tab]'));
    var mdPanels = Array.prototype.slice.call(document.querySelectorAll('[data-md-panel]'));

    function renderMarkdownPreview() {
      markdownPreviewBody.innerHTML = markdownToHtml(extraContentInput.value);
    }

    function selectMarkdownTab(name) {
      mdTabs.forEach(function (tab) {
        var active = tab.dataset.mdTab === name;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      mdPanels.forEach(function (panel) { panel.hidden = panel.dataset.mdPanel !== name; });

      if (name === 'preview') {
        renderMarkdownPreview();
      } else if (mdEditor) {
        mdEditor.focus();
      }
    }

    mdTabs.forEach(function (tab) {
      tab.addEventListener('click', function () { selectMarkdownTab(tab.dataset.mdTab); });
    });

    if (mdEditor) {
      mdEditor.addEventListener('input', function () {
        extraContentInput.value = mdEditor.value;
      });
    }

    function openMarkdownPopup(tab) {
      if (!markdownPreviewModal) return;
      if (mdEditor) mdEditor.value = extraContentInput.value;
      hideTemplateSaveRow();
      selectMarkdownTab(tab);
      markdownPreviewModal.hidden = false;
      if (tab === 'editor' && mdEditor) mdEditor.focus();
    }

    var previewBtn = document.getElementById('ro-preview-btn');
    if (previewBtn) {
      previewBtn.addEventListener('click', function () { openMarkdownPopup('preview'); });
    }

    var expandBtn = document.getElementById('ro-expand-btn');
    if (expandBtn) {
      expandBtn.addEventListener('click', function () { openMarkdownPopup('editor'); });
    }

    var templateSelect = document.getElementById('ro-template');
    var templatesCache = [];

    function renderTemplateOptions(selectedId) {
      if (!templateSelect) return;
      templateSelect.innerHTML = '';

      var none = document.createElement('option');
      none.value = '';
      none.textContent = templatesCache.length ? 'No template' : 'No templates saved yet';
      templateSelect.appendChild(none);

      templatesCache.forEach(function (template) {
        var opt = document.createElement('option');
        opt.value = template.id;
        opt.textContent = template.name;
        templateSelect.appendChild(opt);
      });

      templateSelect.value = selectedId || '';
    }

    function loadTemplates(selectedId) {
      if (!templateSelect) return Promise.resolve();

      return fetch(API_BASE + '/message-templates', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status !== 200 || !Array.isArray(result.data)) {
            console.error('[register-onboarding] templates fetch failed:', result.status);
            return;
          }
          templatesCache = result.data;
          renderTemplateOptions(selectedId);
        })
        .catch(function (err) {
          console.error('[register-onboarding] templates fetch failed:', err);
        });
    }

    if (templateSelect) {
      templateSelect.addEventListener('change', function () {
        var template = templatesCache.filter(function (t) { return t.id === templateSelect.value; })[0];
        if (!template) return;

        var current = extraContentInput.value.trim();
        if (current && current !== template.content.trim() &&
            !window.confirm('Replace the current message with the "' + template.name + '" template?')) {
          templateSelect.value = '';
          return;
        }

        extraContentInput.value = template.content;
        extraContentInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    var saveTemplateBtn = document.getElementById('md-save-template-btn');
    var saveTemplateRow = document.getElementById('md-save-template-row');
    var templateNameInput = document.getElementById('md-template-name');
    var saveTemplateConfirmBtn = document.getElementById('md-save-template-confirm');
    var saveTemplateCancelBtn = document.getElementById('md-save-template-cancel');

    function hideTemplateSaveRow() {
      if (!saveTemplateRow) return;
      saveTemplateRow.hidden = true;
      templateNameInput.value = '';
    }

    if (saveTemplateBtn) {
      saveTemplateBtn.addEventListener('click', function () {
        if (!extraContentInput.value.trim()) {
          showToast('There is nothing to save - write a message first.', 'error');
          return;
        }
        saveTemplateRow.hidden = false;
        templateNameInput.focus();
      });
    }

    if (saveTemplateCancelBtn) {
      saveTemplateCancelBtn.addEventListener('click', hideTemplateSaveRow);
    }

    function saveTemplate() {
      var name = templateNameInput.value.trim();
      var content = extraContentInput.value;

      if (!name) {
        showToast('Please name the template.', 'error');
        templateNameInput.focus();
        return;
      }

      var originalText = saveTemplateConfirmBtn.textContent;
      saveTemplateConfirmBtn.disabled = true;
      saveTemplateConfirmBtn.textContent = 'Saving…';

      fetch(API_BASE + '/message-templates', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: name, content: content })
      })
        .then(parseJson)
        .then(function (result) {
          if (handleApiFailure(result)) return;

          if (result.status === 201 && result.data && result.data.id) {
            hideTemplateSaveRow();
            showToast('Template saved.', 'success');
            loadTemplates(result.data.id);
            return;
          }

          showToast((result.data && result.data.error) || 'Could not save the template.', 'error');
        })
        .catch(function (err) {
          console.error('[register-onboarding] save template failed:', err);
          showToast('Could not save the template.', 'error');
        })
        .finally(function () {
          saveTemplateConfirmBtn.disabled = false;
          saveTemplateConfirmBtn.textContent = originalText;
        });
    }

    if (saveTemplateConfirmBtn) saveTemplateConfirmBtn.addEventListener('click', saveTemplate);

    if (templateNameInput) {
      templateNameInput.addEventListener('keydown', function (event) {
        if (event.key === 'Enter') {
          event.preventDefault();
          saveTemplate();
        }
      });
    }

    if (window.NKSMarkdown) window.NKSMarkdown.initToolbars();

    var registerOnboardingForm = document.getElementById('admin-register-onboarding-form');
    var registerOnboardingSubmitBtn = document.getElementById('admin-register-onboarding-submit');
    var registerOnboardingStatus = document.getElementById('admin-register-onboarding-status');

    var expirationDateInput = document.getElementById('ro-expiration-date');
    if (expirationDateInput) {
      var tomorrow = new Date();
      tomorrow.setDate(tomorrow.getDate() + 1);
      var minYear = tomorrow.getFullYear();
      var minMonth = String(tomorrow.getMonth() + 1).padStart(2, '0');
      var minDay = String(tomorrow.getDate()).padStart(2, '0');
      expirationDateInput.min = minYear + '-' + minMonth + '-' + minDay;
    }

    ['ro-ttl', 'ro-expiration-date'].forEach(function (id) {
      var el = document.getElementById(id);
      if (el && typeof el.showPicker === 'function') {
        el.addEventListener('click', function () {
          try { el.showPicker(); } catch (e) {}
        });
      }
    });

    var attachmentsInput = document.getElementById('ro-attachments');
    var attachmentsList = document.getElementById('ro-attachments-list');
    var roAttachments = [];
    var roAttachmentsUploading = 0;

    function formatAttachmentSize(bytes) {
      if (!bytes) return '0 KB';
      var kb = bytes / 1024;
      return kb < 1024 ? Math.round(kb) + ' KB' : (kb / 1024).toFixed(1) + ' MB';
    }

    function renderAttachmentsList() {
      if (!attachmentsList) return;
      attachmentsList.innerHTML = '';

      roAttachments.forEach(function (att) {
        var li = document.createElement('li');
        li.className = 'ro-attachment-item' + (att.error ? ' is-error' : '');

        var name = document.createElement('span');
        name.className = 'ro-attachment-name';
        name.textContent = att.originalName;
        li.appendChild(name);

        var status = document.createElement('span');
        if (att.error) {
          status.className = 'ro-attachment-status';
          status.textContent = att.error;
        } else if (att.uploading) {
          status.className = 'ro-attachment-status';
          status.textContent = 'Uploading…';
        } else {
          status.className = 'ro-attachment-size';
          status.textContent = formatAttachmentSize(att.sizeBytes);
        }
        li.appendChild(status);

        var removeBtn = document.createElement('button');
        removeBtn.type = 'button';
        removeBtn.className = 'ro-attachment-remove';
        removeBtn.setAttribute('aria-label', 'Remove ' + att.originalName);
        removeBtn.disabled = !!att.uploading;
        removeBtn.textContent = '✕';
        removeBtn.addEventListener('click', function () { removeAttachment(att); });
        li.appendChild(removeBtn);

        attachmentsList.appendChild(li);
      });
    }

    function removeAttachment(att) {
      roAttachments = roAttachments.filter(function (a) { return a !== att; });
      renderAttachmentsList();

      if (!att.id || att.kept) return;

      fetch(API_BASE + '/attachments/' + encodeURIComponent(att.id), {
        method: 'DELETE',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      }).catch(function (err) { console.error('[register-onboarding] attachment delete failed:', err); });
    }

    function resetAttachments() {
      roAttachments = [];
      roAttachmentsUploading = 0;
      if (attachmentsInput) attachmentsInput.value = '';
      renderAttachmentsList();
    }

    function uploadAttachment(file) {
      var att = { originalName: file.name, sizeBytes: file.size, uploading: true };
      roAttachments.push(att);
      roAttachmentsUploading += 1;
      renderAttachmentsList();

      var formData = new FormData();
      formData.append('file', file);

      fetch(API_BASE + '/attachments', {
        method: 'POST',
        credentials: 'include',
        body: formData
      })
        .then(parseJson)
        .then(function (result) {
          att.uploading = false;
          roAttachmentsUploading -= 1;

          if (handleApiFailure(result)) {
            att.error = 'Upload failed.';
            renderAttachmentsList();
            return;
          }

          if (result.status === 201 && result.data && result.data.id) {
            att.id = result.data.id;
          } else {
            att.error = (result.data && result.data.error) || 'Upload failed.';
          }
          renderAttachmentsList();
        })
        .catch(function (err) {
          console.error('[register-onboarding] attachment upload failed:', err);
          att.uploading = false;
          roAttachmentsUploading -= 1;
          att.error = 'Upload failed.';
          renderAttachmentsList();
        });
    }

    if (attachmentsInput) {
      attachmentsInput.addEventListener('change', function () {
        var files = Array.prototype.slice.call(attachmentsInput.files);
        attachmentsInput.value = '';
        files.forEach(uploadAttachment);
      });
    }

    if (registerOnboardingForm) {
      registerOnboardingForm.addEventListener('submit', function (event) {
        event.preventDefault();
        clearFormStatus(registerOnboardingStatus);

        var company = document.getElementById('ro-company').value.trim();
        var userId = document.getElementById('ro-user-id').value.trim();
        var location = document.getElementById('ro-location').value.trim();
        var department = document.getElementById('ro-department').value.trim();
        var employmentType = document.getElementById('ro-employment-type').value.trim();
        var ttl = sessionLengthToSeconds(document.getElementById('ro-ttl').value);
        var expirationDate = document.getElementById('ro-expiration-date').value;
        if (!company || !userId || !location || !department || !employmentType || !ttl || ttl <= 0 || !expirationDate) {
          setFormStatus(registerOnboardingStatus, 'Please select a company, a user, a location, a department, an employment type, enter a valid session length (HH:MM), and choose an expiration date.', 'error');
          return;
        }

        if (new Date(openDraft ? draftExpiryValue(expirationDate) : expirationDate).getTime() <= Date.now()) {
          setFormStatus(registerOnboardingStatus, 'Expiration date must be in the future.', 'error');
          return;
        }

        if (roAttachmentsUploading > 0) {
          setFormStatus(registerOnboardingStatus, 'Please wait for attachments to finish uploading.', 'error');
          return;
        }

        if (roAttachments.some(function (a) { return a.error; })) {
          setFormStatus(registerOnboardingStatus, 'Remove the failed attachment(s) before submitting.', 'error');
          return;
        }

        if (openDraft) {
          sendOpenDraft();
          return;
        }

        var cc = parseEmailListInput(document.getElementById('ro-cc').value);
        var bcc = parseEmailListInput(document.getElementById('ro-bcc').value);
        var extraContentRaw = document.getElementById('ro-extra-content').value.trim();
        var attachmentIds = roAttachments.filter(function (a) { return a.id; }).map(function (a) { return a.id; });

        var sheetId = sheetSelect ? sheetSelect.value : '';
        var driveId = driveSelect ? driveSelect.value : '';

        var payload = { userId: userId, location: location, department: department, employmentType: employmentType, company: company, ttl: ttl, expirationDate: expirationDate };
        if (sheetId) payload.sheetId = sheetId;
        if (driveId) payload.driveId = driveId;
        if (extraFieldsDraft.length) payload.extraFields = extraFieldsDraft;

        var title = titleInput ? titleInput.value.trim() : '';
        if (title) payload.title = title;
        if (cc) payload.cc = cc;
        if (bcc) payload.bcc = bcc;
        if (extraContentRaw) {
          payload.extraContent = markdownToHtml(extraContentRaw);
          payload.extraContentMarkdown = extraContentRaw;
        }
        if (attachmentIds.length) payload.attachmentIds = attachmentIds;

        var originalText = registerOnboardingSubmitBtn.textContent;
        registerOnboardingSubmitBtn.disabled = true;
        registerOnboardingSubmitBtn.textContent = 'Registering…';

        fetch(API_BASE + '/register-onboarding', {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        })
          .then(parseJson)
          .then(function (result) {
            if (handleApiFailure(result)) return;

            if (result.status === 201 && result.data && result.data.onboardingKey) {
              var link = window.location.origin + '/verify-onboarding.html?id=' + encodeURIComponent(result.data.onboardingKey);
              registerOnboardingForm.reset();
              resetAttachments();
              resetExtraFieldsDraft();
              registerOnboardingStatus.textContent = '';
              registerOnboardingStatus.appendChild(document.createTextNode('Onboarding link ready:'));
              registerOnboardingStatus.appendChild(document.createElement('br'));
              var linkEl = document.createElement('span');
              linkEl.className = 'admin-result-value';
              linkEl.textContent = link;
              registerOnboardingStatus.appendChild(linkEl);
              registerOnboardingStatus.classList.remove('is-error');
              registerOnboardingStatus.classList.add('is-visible', 'is-success');
              return;
            }

            setFormStatus(registerOnboardingStatus, (result.data && result.data.error) || 'Something went wrong. Please try again.', 'error');
          })
          .catch(function (err) {
            console.error('[register-onboarding] register failed:', err);
            setFormStatus(registerOnboardingStatus, 'Something went wrong while registering onboarding. Please try again.', 'error');
          })
          .finally(function () {
            registerOnboardingSubmitBtn.disabled = false;
            registerOnboardingSubmitBtn.textContent = originalText;
          });
      });
    }

    var DRAFTS_URL = API_BASE + '/onboarding-drafts';
    var DRAFTS_PAGE_SIZE = 25;
    var draftsBody = document.getElementById('ro-drafts-body');
    var draftsTable = document.getElementById('ro-drafts-table');
    var draftsMessage = document.getElementById('ro-drafts-message');
    var draftsMoreBtn = document.getElementById('ro-drafts-more');
    var draftsSendBtn = document.getElementById('ro-drafts-send');
    var draftsResults = document.getElementById('ro-drafts-results');
    var draftsTitle = document.getElementById('ro-drafts-title');
    var draftBanner = document.getElementById('ro-draft-banner');
    var draftBannerText = document.getElementById('ro-draft-banner-text');
    var draftCloseBtn = document.getElementById('ro-draft-close');
    var saveDraftBtn = document.getElementById('ro-save-draft-btn');
    var submitDefaultText = registerOnboardingSubmitBtn ? registerOnboardingSubmitBtn.textContent.replace(/\s+/g, ' ').trim() : 'Register Onboarding';
    var openDraft = null;
    var draftsCache = [];
    var draftsCursor = null;
    var draftsLoading = false;
    var draftsInFlight = Promise.resolve();
    var draftsReloadQueued = false;
    var draftsLimitHint = document.getElementById('ro-drafts-limit');
    var MAX_SEND_SELECTED = 50;

    function jsonRequest(method, url, body) {
      var options = { method: method, credentials: 'include', headers: { 'Accept': 'application/json' } };
      if (body !== undefined) {
        options.headers['Content-Type'] = 'application/json';
        options.body = JSON.stringify(body);
      }
      return fetch(url, options).then(parseJson);
    }

    function errorText(result, fallback) {
      return (result && result.data && typeof result.data.error === 'string' && result.data.error) || fallback;
    }

    function formatIst(value) {
      var date = new Date(value);
      if (!value || isNaN(date.getTime())) return '';
      return date.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true
      }) + ' IST';
    }

    function personLabel(person) {
      if (!person) return 'Unknown person';
      return person.name ? person.name + ' (' + person.email + ')' : person.email;
    }

    function preparedBy(draft) {
      var admin = draft.createdBy ? (draft.createdBy.name || draft.createdBy.email) : 'An admin';
      if (draft.createdVia === 'ai') return admin + ' via AI (' + (draft.mcpClientName || 'AI app') + ')';
      return admin;
    }

    var COMPANY_LABELS = {
      nksecurities: 'NKSR',
      'nk securities research & tech': 'NKSRT'
    };

    function draftStatusNote(draft) {
      if (draft.needsAttention) return draft.attention || 'This draft needs attention.';
      if (draft.missing && draft.missing.length) return 'Missing: ' + draft.missing.join(', ');
      return 'Ready to send';
    }

    function selectedDraftIds() {
      return Array.prototype.map.call(draftsBody.querySelectorAll('input[type="checkbox"]:checked'), function (box) {
        return box.value;
      });
    }

    function syncSendSelected() {
      var count = selectedDraftIds().length;
      var tooMany = count > MAX_SEND_SELECTED;
      draftsSendBtn.disabled = count === 0 || tooMany;
      draftsSendBtn.textContent = count ? 'Send selected (' + count + ')' : 'Send selected';
      draftsLimitHint.hidden = !tooMany;
      draftsLimitHint.textContent = tooMany ? 'You can send at most ' + MAX_SEND_SELECTED + ' drafts at a time. Untick ' + (count - MAX_SEND_SELECTED) + ' to continue.' : '';
    }

    function cell(row, text, tag) {
      var el = document.createElement(tag || 'td');
      if (tag === 'th') el.setAttribute('scope', 'row');
      if (text !== undefined && text !== null) el.textContent = text;
      row.appendChild(el);
      return el;
    }

    function renderDraftRow(draft) {
      var row = document.createElement('tr');
      row.dataset.draftId = draft.id;
      if (draft.needsAttention) row.className = 'is-attention';

      var selectCell = cell(row);
      if (!draft.needsAttention) {
        var box = document.createElement('input');
        box.type = 'checkbox';
        box.value = draft.id;
        box.className = 'ro-draft-check';
        box.setAttribute('aria-label', 'Select the draft for ' + personLabel(draft.person));
        box.addEventListener('change', syncSendSelected);
        selectCell.appendChild(box);
      }

      var personCell = cell(row, null, 'th');
      var name = document.createElement('span');
      name.className = 'ro-draft-person';
      name.textContent = draft.person ? (draft.person.name || draft.person.email) : 'Unknown person';
      personCell.appendChild(name);
      if (draft.person && draft.person.name) {
        var email = document.createElement('span');
        email.className = 'ro-draft-email';
        email.textContent = draft.person.email;
        personCell.appendChild(email);
      }

      cell(row, draft.company ? (COMPANY_LABELS[draft.company] || draft.company) : 'Not set');
      cell(row, preparedBy(draft));
      cell(row, formatIst(draft.createdAt));
      cell(row, String((draft.attachments || []).length));
      var statusCell = cell(row, draftStatusNote(draft));
      statusCell.className = draft.needsAttention ? 'ro-draft-status is-attention' : (draft.missing && draft.missing.length ? 'ro-draft-status is-missing' : 'ro-draft-status');

      var actions = cell(row);
      actions.className = 'ro-draft-actions';
      if (!draft.needsAttention) {
        var openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'onboarding-row-btn';
        openBtn.textContent = 'Open';
        openBtn.setAttribute('aria-label', 'Open the draft for ' + personLabel(draft.person));
        openBtn.addEventListener('click', function () { openDraftById(draft.id); });
        actions.appendChild(openBtn);

        var deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'onboarding-row-btn is-danger';
        deleteBtn.textContent = 'Delete';
        deleteBtn.setAttribute('aria-label', 'Delete the draft for ' + personLabel(draft.person));
        deleteBtn.addEventListener('click', function () { deleteDraft(draft); });
        actions.appendChild(deleteBtn);
      }

      draftsBody.appendChild(row);
    }

    function renderDrafts() {
      draftsBody.textContent = '';
      draftsCache.forEach(renderDraftRow);
      draftsTable.hidden = draftsCache.length === 0;
      draftsMessage.hidden = draftsCache.length !== 0;
      if (!draftsCache.length) draftsMessage.textContent = 'No drafts waiting. Use Save as draft below to keep an onboarding for later.';
      draftsMoreBtn.hidden = !draftsCursor;
      syncSendSelected();
    }

    function loadDrafts(more) {
      if (draftsLoading) {
        if (!more) draftsReloadQueued = true;
        return draftsInFlight;
      }
      draftsLoading = true;
      var url = DRAFTS_URL + '?status=&limit=' + DRAFTS_PAGE_SIZE;
      if (more && draftsCursor) url += '&cursor=' + encodeURIComponent(draftsCursor);
      if (!more) {
        draftsMessage.hidden = draftsCache.length !== 0;
        if (!draftsCache.length) draftsMessage.textContent = 'Loading drafts…';
      }

      draftsInFlight = jsonRequest('GET', url)
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if (result.status !== 200 || !result.data || !Array.isArray(result.data.drafts)) {
            draftsCache = more ? draftsCache : [];
            renderDrafts();
            draftsMessage.hidden = false;
            draftsMessage.textContent = errorText(result, 'Could not load drafts.');
            return;
          }
          var kept = more ? selectedDraftIds() : [];
          draftsCache = more ? draftsCache.concat(result.data.drafts) : result.data.drafts;
          draftsCursor = result.data.nextCursor || null;
          renderDrafts();
          kept.forEach(function (id) {
            var box = draftsBody.querySelector('input[value="' + id + '"]');
            if (box) box.checked = true;
          });
          syncSendSelected();
        })
        .catch(function (err) {
          console.error('[register-onboarding] drafts fetch failed:', err);
          draftsMessage.hidden = false;
          draftsMessage.textContent = 'Could not load drafts.';
        })
        .finally(function () {
          draftsLoading = false;
          if (draftsReloadQueued) {
            draftsReloadQueued = false;
            return loadDrafts();
          }
        });
      return draftsInFlight;
    }

    draftsMoreBtn.addEventListener('click', function () { loadDrafts(true); });

    var confirmModal = document.getElementById('ro-confirm-modal');
    var confirmTitle = document.getElementById('ro-confirm-title');
    var confirmMessage = document.getElementById('ro-confirm-message');
    var confirmList = document.getElementById('ro-confirm-list');
    var confirmOkBtn = document.getElementById('ro-confirm-ok');
    var confirmResolver = null;
    var confirmReturnFocus = null;

    function settleConfirm(value) {
      if (confirmModal.hidden) return;
      confirmModal.hidden = true;
      var resolve = confirmResolver;
      confirmResolver = null;
      if (confirmReturnFocus && document.contains(confirmReturnFocus)) confirmReturnFocus.focus();
      confirmReturnFocus = null;
      if (resolve) resolve(value);
    }

    function askConfirm(opts) {
      return new Promise(function (resolve) {
        confirmReturnFocus = document.activeElement;
        confirmResolver = resolve;
        confirmTitle.textContent = opts.title;
        confirmMessage.textContent = opts.message || '';
        confirmList.textContent = '';
        (opts.items || []).forEach(function (item) {
          var li = document.createElement('li');
          li.textContent = item;
          confirmList.appendChild(li);
        });
        confirmList.hidden = !(opts.items && opts.items.length);
        confirmOkBtn.textContent = opts.confirmLabel || 'Confirm';
        confirmOkBtn.classList.toggle('is-danger', !!opts.danger);
        confirmModal.hidden = false;
        confirmOkBtn.focus();
      });
    }

    Array.prototype.forEach.call(confirmModal.querySelectorAll('[data-confirm-cancel]'), function (el) {
      el.addEventListener('click', function () { settleConfirm(false); });
    });
    confirmOkBtn.addEventListener('click', function () { settleConfirm(true); });

    document.addEventListener('keydown', function (event) {
      if (confirmModal.hidden) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        settleConfirm(false);
        return;
      }
      if (event.key === 'Tab') {
        var cancelBtn = document.getElementById('ro-confirm-cancel');
        var target = document.activeElement === confirmOkBtn ? cancelBtn : confirmOkBtn;
        event.preventDefault();
        event.stopPropagation();
        target.focus();
      }
    }, true);

    function focusDraftsTitle() {
      if (draftsTitle) draftsTitle.focus();
    }

    function deleteDraft(draft) {
      askConfirm({
        title: 'Delete this draft?',
        message: 'The draft for ' + personLabel(draft.person) + ' will be removed. Nothing has been sent to them.',
        confirmLabel: 'Delete draft',
        danger: true
      }).then(function (ok) {
        if (!ok) return;
        jsonRequest('DELETE', DRAFTS_URL + '/' + encodeURIComponent(draft.id))
          .then(function (result) {
            if (handleApiFailure(result)) return;
            if (result.status !== 200) {
              showToast(errorText(result, 'Could not delete the draft.'), 'error');
              loadDrafts();
              return;
            }
            showToast('Draft deleted.', 'success');
            if (openDraft && openDraft.id === draft.id) resetToBlankForm();
            loadDrafts().then(focusDraftsTitle);
          })
          .catch(function (err) {
            console.error('[register-onboarding] draft delete failed:', err);
            showToast('Could not delete the draft.', 'error');
          });
      });
    }

    function resultLine(entry) {
      var who = personLabel(entry.person);
      if (entry.status === 'sent') return who + ': sent' + (entry.error ? ' (' + entry.error + ')' : '.');
      if (entry.status === 'not_reached') return who + ': not reached in time, still a draft. Send it again.';
      return who + ': not sent. ' + (entry.error || 'The invite could not be sent.');
    }

    function showSendResults(data) {
      draftsResults.textContent = '';
      var summary = document.createElement('p');
      summary.className = 'ro-drafts-summary';
      var parts = [data.sent + ' sent'];
      if (data.failed) parts.push(data.failed + ' failed');
      if (data.notReached) parts.push(data.notReached + ' not reached');
      summary.textContent = 'Send selected: ' + parts.join(', ') + '.';
      draftsResults.appendChild(summary);

      var list = document.createElement('ul');
      list.className = 'ro-drafts-result-list';
      (data.results || []).forEach(function (entry) {
        var li = document.createElement('li');
        li.className = 'is-' + entry.status.replace('_', '-');
        li.textContent = resultLine(entry);
        list.appendChild(li);
      });
      draftsResults.appendChild(list);
    }

    draftsSendBtn.addEventListener('click', function () {
      var ids = selectedDraftIds();
      if (!ids.length) return;
      var people = ids.map(function (id) {
        var draft = draftsCache.filter(function (d) { return d.id === id; })[0];
        return draft ? personLabel(draft.person) : id;
      });
      askConfirm({
        title: ids.length === 1 ? 'Send 1 onboarding invite?' : 'Send ' + ids.length + ' onboarding invites?',
        message: 'Each person gets their invite email now. Drafts with missing details are skipped and stay drafts.',
        items: people,
        confirmLabel: ids.length === 1 ? 'Send invite' : 'Send invites'
      }).then(function (ok) {
        if (!ok) return;
        draftsSendBtn.disabled = true;
        draftsSendBtn.textContent = 'Sending…';
        draftsResults.textContent = 'Sending ' + ids.length + (ids.length === 1 ? ' invite…' : ' invites…');
        jsonRequest('POST', DRAFTS_URL + '/send', { ids: ids })
          .then(function (result) {
            if (handleApiFailure(result)) return;
            if (result.status !== 200 || !result.data || !Array.isArray(result.data.results)) {
              draftsResults.textContent = errorText(result, 'Could not send the drafts.');
              draftsResults.focus();
              return;
            }
            showSendResults(result.data);
            draftsResults.focus();
            if (openDraft && result.data.results.some(function (r) { return r.id === openDraft.id && r.status === 'sent'; })) {
              resetToBlankForm();
            }
          })
          .catch(function (err) {
            console.error('[register-onboarding] send selected failed:', err);
            draftsResults.textContent = 'Could not send the drafts. Check the onboardings list before trying again.';
            draftsResults.focus();
          })
          .finally(function () { loadDrafts(); });
      });
    });

    function setSelectValue(id, value) {
      var el = document.getElementById(id);
      if (!el) return;
      el.value = value || '';
      if (el.value !== (value || '')) el.value = '';
    }

    function dateInputValue(value) {
      if (!value) return '';
      var date = new Date(value);
      return isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    }

    function draftExpiryValue(value) {
      if (!value) return null;
      if (openDraft && openDraft.expirationDate && value === dateInputValue(openDraft.expirationDate)) {
        return new Date(openDraft.expirationDate).toISOString();
      }
      return value + 'T23:59:59+05:30';
    }

    function keptConfig(select, stored) {
      if (openDraft && select && select.dataset.loaded !== 'true') return stored || null;
      return select && select.value ? select.value : null;
    }

    function listValue(id) {
      var parsed = parseEmailListInput(document.getElementById(id).value);
      if (!parsed) return [];
      return Array.isArray(parsed) ? parsed : [parsed];
    }

    function draftPayload() {
      var value = function (id) { return document.getElementById(id).value.trim(); };
      var ttl = sessionLengthToSeconds(document.getElementById('ro-ttl').value);
      var markdown = extraContentInput.value.trim();
      return {
        userId: value('ro-user-id'),
        company: value('ro-company') || null,
        location: value('ro-location') || null,
        department: value('ro-department') || null,
        employmentType: value('ro-employment-type') || null,
        expirationDate: draftExpiryValue(value('ro-expiration-date')),
        ttl: ttl && ttl > 0 ? ttl : null,
        title: titleInput && titleInput.value.trim() ? titleInput.value.trim() : null,
        extraContent: markdown ? markdownToHtml(markdown) : null,
        extraContentMarkdown: markdown || null,
        cc: listValue('ro-cc'),
        bcc: listValue('ro-bcc'),
        attachmentIds: roAttachments.filter(function (a) { return a.id; }).map(function (a) { return a.id; }),
        extraFields: extraFieldsDraft.length ? extraFieldsDraft : null,
        sheetId: keptConfig(sheetSelect, openDraft && openDraft.sheetId),
        driveId: keptConfig(driveSelect, openDraft && openDraft.driveId)
      };
    }

    function putOpenDraft() {
      return jsonRequest('PUT', DRAFTS_URL + '/' + encodeURIComponent(openDraft.id), draftPayload());
    }

    function showDraftMode(draft) {
      openDraft = draft;
      draftBannerText.textContent = 'Editing draft prepared by ' + preparedBy(draft) + ' for ' + personLabel(draft.person) + ' — Save keeps it as a draft, Send sends the invite.';
      draftBanner.hidden = false;
      saveDraftBtn.textContent = 'Save draft';
      registerOnboardingSubmitBtn.textContent = 'Send invite';
      roAttachments.forEach(function (att) { if (att.id) att.kept = true; });
    }

    function hideDraftMode() {
      openDraft = null;
      draftBanner.hidden = true;
      draftBannerText.textContent = '';
      saveDraftBtn.textContent = 'Save as draft';
      registerOnboardingSubmitBtn.textContent = submitDefaultText;
    }

    function clearFormFields() {
      registerOnboardingForm.reset();
      resetAttachments();
      resetExtraFieldsDraft();
      if (templateSelect) templateSelect.value = '';
    }

    function resetToBlankForm() {
      hideDraftMode();
      clearFormFields();
      clearFormStatus(registerOnboardingStatus);
      if (sheetSelect) sheetSelect.value = '';
      if (driveSelect) driveSelect.value = '';
      syncInviteSubjectPlaceholder();
    }

    draftCloseBtn.addEventListener('click', function () {
      resetToBlankForm();
      document.getElementById('ro-company').focus();
    });

    function fillFormFromDraft(draft) {
      clearFormFields();
      clearFormStatus(registerOnboardingStatus);
      setSelectValue('ro-company', draft.company);
      setSelectValue('ro-location', draft.location);
      setSelectValue('ro-department', draft.department);
      setSelectValue('ro-employment-type', draft.employmentType);
      if (draft.ttl) document.getElementById('ro-ttl').value = secondsToSessionLength(draft.ttl);
      document.getElementById('ro-expiration-date').value = dateInputValue(draft.expirationDate);
      if (titleInput) titleInput.value = draft.title || '';
      document.getElementById('ro-cc').value = (draft.cc || []).join(', ');
      document.getElementById('ro-bcc').value = (draft.bcc || []).join(', ');
      extraContentInput.value = draft.extraContentMarkdown || draft.extraContent || '';

      extraFieldsDraft = (draft.extraFields || []).map(function (f) {
        return { label: f.label, type: f.type, required: !!f.required, help: f.help,
          maxLength: f.maxLength, min: f.min, max: f.max, options: f.options };
      });
      renderExtraFields();

      roAttachments = (draft.attachments || []).map(function (a) {
        return { id: a.id, originalName: a.originalName, sizeBytes: a.sizeBytes, kept: true };
      });
      renderAttachmentsList();

      if (sheetSelect) sheetSelect.value = draft.sheetId || '';
      if (driveSelect) driveSelect.value = draft.driveId || '';
      saveDraftBtn.disabled = true;
      registerOnboardingSubmitBtn.disabled = true;
      Promise.all([
        loadSheets(draft.sheetId || undefined),
        loadDriveConfigs(draft.driveId || undefined),
        usersReady.catch(function () {})
      ]).then(function () {
        if (openDraft && openDraft.id === draft.id) {
          saveDraftBtn.disabled = false;
          registerOnboardingSubmitBtn.disabled = false;
        }
      });

      var userId = draft.person ? draft.person.id : '';
      usersReady.then(function () {
        if (!userId) return;
        var exists = Array.prototype.some.call(userIdSelect.options, function (o) { return o.value === userId; });
        if (!exists) {
          var opt = document.createElement('option');
          opt.value = userId;
          opt.textContent = draft.person.name ? draft.person.name + ' — ' + draft.person.email : draft.person.email;
          userIdSelect.appendChild(opt);
        }
        userIdSelect.value = userId;
        syncInviteSubjectPlaceholder();
      });

      showDraftMode(draft);
      syncInviteSubjectPlaceholder();
    }

    function openDraftById(id, onFail) {
      jsonRequest('GET', DRAFTS_URL + '/' + encodeURIComponent(id))
        .then(function (result) {
          if (handleApiFailure(result)) { if (onFail) onFail(); return; }
          if (result.status !== 200 || !result.data || !result.data.id) {
            showToast(errorText(result, 'Could not open the draft.'), 'error');
            loadDrafts();
            if (onFail) onFail();
            return;
          }
          if (result.data.status !== 'draft') {
            showToast('This draft was already sent.', 'error');
            loadDrafts();
            if (onFail) onFail();
            return;
          }
          fillFormFromDraft(result.data);
          draftBanner.scrollIntoView({ block: 'start', behavior: 'smooth' });
          draftBanner.focus({ preventScroll: true });
        })
        .catch(function (err) {
          console.error('[register-onboarding] draft fetch failed:', err);
          showToast('Could not open the draft.', 'error');
          if (onFail) onFail();
        });
    }

    function handleDraftGone(result) {
      if (result.status !== 409 && result.status !== 404) return false;
      var message = result.status === 409
        ? 'This draft was already sent, so it can no longer be changed. The form has been cleared.'
        : 'This draft was deleted, so it can no longer be changed. The form has been cleared.';
      resetToBlankForm();
      setFormStatus(registerOnboardingStatus, message, 'error');
      loadDrafts();
      return true;
    }

    function saveDraft() {
      clearFormStatus(registerOnboardingStatus);
      if (!document.getElementById('ro-user-id').value.trim()) {
        setFormStatus(registerOnboardingStatus, 'Choose the user this onboarding is for before saving a draft.', 'error');
        document.getElementById('ro-user-id').focus();
        return;
      }
      if (roAttachmentsUploading > 0) {
        setFormStatus(registerOnboardingStatus, 'Please wait for attachments to finish uploading.', 'error');
        return;
      }
      if (roAttachments.some(function (a) { return a.error; })) {
        setFormStatus(registerOnboardingStatus, 'Remove the failed attachment(s) before saving.', 'error');
        return;
      }

      var wasOpen = !!openDraft;
      var originalText = saveDraftBtn.textContent;
      saveDraftBtn.disabled = true;
      registerOnboardingSubmitBtn.disabled = true;
      saveDraftBtn.textContent = 'Saving…';

      var request = wasOpen ? putOpenDraft() : jsonRequest('POST', DRAFTS_URL, draftPayload());
      request
        .then(function (result) {
          if (handleApiFailure(result)) return;
          if ((result.status === 200 || result.status === 201) && result.data && result.data.id) {
            showDraftMode(result.data);
            originalText = saveDraftBtn.textContent;
            var missing = result.data.missing || [];
            setFormStatus(registerOnboardingStatus, (wasOpen ? 'Draft updated.' : 'Draft saved.') +
              (missing.length ? ' Still needed before sending: ' + missing.join(', ') + '.' : ' It is ready to send.'), 'success');
            loadDrafts();
            return;
          }
          if (wasOpen && handleDraftGone(result)) {
            originalText = saveDraftBtn.textContent;
            return;
          }
          setFormStatus(registerOnboardingStatus, errorText(result, 'Could not save the draft.'), 'error');
        })
        .catch(function (err) {
          console.error('[register-onboarding] draft save failed:', err);
          setFormStatus(registerOnboardingStatus, 'Could not save the draft. Please try again.', 'error');
        })
        .finally(function () {
          saveDraftBtn.disabled = false;
          registerOnboardingSubmitBtn.disabled = false;
          saveDraftBtn.textContent = originalText;
        });
    }

    saveDraftBtn.addEventListener('click', saveDraft);

    function sendOpenDraft() {
      var draftId = openDraft.id;
      registerOnboardingSubmitBtn.disabled = true;
      saveDraftBtn.disabled = true;
      registerOnboardingSubmitBtn.textContent = 'Sending…';

      putOpenDraft()
        .then(function (saved) {
          if (handleApiFailure(saved)) return null;
          if (saved.status !== 200 || !saved.data || !saved.data.id) {
            if (handleDraftGone(saved)) return null;
            setFormStatus(registerOnboardingStatus, errorText(saved, 'Could not save the draft before sending.'), 'error');
            return null;
          }
          showDraftMode(saved.data);
          return jsonRequest('POST', DRAFTS_URL + '/' + encodeURIComponent(draftId) + '/send');
        })
        .then(function (result) {
          if (!result || handleApiFailure(result)) return;
          if (result.status === 200 && result.data && result.data.status === 'sent') {
            var who = personLabel(result.data.person || (openDraft && openDraft.person));
            resetToBlankForm();
            setFormStatus(registerOnboardingStatus, 'Onboarding invite sent to ' + who + '. The draft is marked as sent.', 'success');
            if (result.data.onboardingKey) {
              registerOnboardingStatus.appendChild(document.createElement('br'));
              registerOnboardingStatus.appendChild(document.createTextNode('Onboarding link ready:'));
              registerOnboardingStatus.appendChild(document.createElement('br'));
              var sentLinkEl = document.createElement('span');
              sentLinkEl.className = 'admin-result-value';
              sentLinkEl.textContent = window.location.origin + '/verify-onboarding.html?id=' + encodeURIComponent(result.data.onboardingKey);
              registerOnboardingStatus.appendChild(sentLinkEl);
            }
            loadDrafts();
            return;
          }
          if (result.status === 409 || result.status === 404) {
            handleDraftGone(result);
            return;
          }
          setFormStatus(registerOnboardingStatus, errorText(result, 'Could not send the invite. The draft was saved.'), 'error');
          loadDrafts();
        })
        .catch(function (err) {
          console.error('[register-onboarding] draft send failed:', err);
          setFormStatus(registerOnboardingStatus, 'Something went wrong while sending. Check the onboardings list before trying again.', 'error');
          loadDrafts();
        })
        .finally(function () {
          registerOnboardingSubmitBtn.disabled = false;
          saveDraftBtn.disabled = false;
          registerOnboardingSubmitBtn.textContent = openDraft ? 'Send invite' : submitDefaultText;
        });
    }

    var previewFormBtn = document.getElementById('ro-preview-form-btn');

    if (previewFormBtn) {
      previewFormBtn.addEventListener('click', function () {
        var location = document.getElementById('ro-location').value.trim();
        if (!location) {
          showToast('Choose a location first - it decides which fields the form shows.', 'error');
          document.getElementById('ro-location').focus();
          return;
        }

        var department = document.getElementById('ro-department').value.trim();
        if (!department) {
          showToast('Choose a department first - it decides which fields the form shows.', 'error');
          document.getElementById('ro-department').focus();
          return;
        }

        var employmentType = document.getElementById('ro-employment-type').value.trim();
        if (!employmentType) {
          showToast('Choose an employment type first - it decides which fields the form shows.', 'error');
          document.getElementById('ro-employment-type').focus();
          return;
        }

        var config = {
          location: location,
          department: department,
          employmentType: employmentType,
          company: document.getElementById('ro-company').value.trim(),
          extraFields: extraFieldsDraft.map(function (field, index) {
            return {
              key: 'preview_' + index,
              label: field.label,
              type: field.type,
              required: !!field.required,
              help: field.help,
              maxLength: field.maxLength,
              min: field.min,
              max: field.max,
              options: field.options
            };
          }),
          savedAt: Date.now()
        };

        try {
          window.localStorage.setItem(PREVIEW_STORAGE_KEY, JSON.stringify(config));
        } catch (e) {
          showToast('Could not open the preview - browser storage is unavailable.', 'error');
          return;
        }

        if (!formPreviewModal || !formPreviewFrame) return;

        formPreviewFrame.src = 'onboarding-form.html?preview=1&t=' + Date.now();
        formPreviewModal.hidden = false;
        document.body.style.overflow = 'hidden';
        document.documentElement.style.overflow = 'hidden';
      });
    }

    function prefillFromOnboarding(onboardingId) {
      fetch(API_BASE + '/onboardings/' + encodeURIComponent(onboardingId) + '/register-data', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (handleApiFailure(result)) {
            loadUserList();
            return;
          }
          if (result.status !== 200 || !result.data) {
            showToast((result.data && result.data.error) || 'Could not load onboarding details.', 'error');
            loadUserList();
            return;
          }

          var data = result.data;
          loadUserList(data.userId || undefined);
          if (data.company) document.getElementById('ro-company').value = data.company;
          if (data.location) document.getElementById('ro-location').value = data.location;
          if (data.department) document.getElementById('ro-department').value = data.department;
          if (data.employmentType) document.getElementById('ro-employment-type').value = data.employmentType;
          if (data.ttl) document.getElementById('ro-ttl').value = secondsToSessionLength(data.ttl);
          document.getElementById('ro-cc').value = (Array.isArray(data.cc) ? data.cc.join(', ') : data.cc) || '';
          document.getElementById('ro-bcc').value = (Array.isArray(data.bcc) ? data.bcc.join(', ') : data.bcc) || '';
          document.getElementById('ro-extra-content').value = data.extraContent || '';
          if (titleInput) titleInput.value = data.title || '';

          loadSheets(data.sheetId || undefined);
          loadDriveConfigs(data.driveId || undefined);

          extraFieldsDraft = Array.isArray(data.extraFields)
            ? data.extraFields.map(function (f) {
                return { label: f.label, type: f.type, required: !!f.required, help: f.help,
                  maxLength: f.maxLength, min: f.min, max: f.max, options: f.options };
              })
            : [];
          renderExtraFields();

          roAttachments = Array.isArray(data.attachments)
            ? data.attachments.map(function (a) { return { id: a.id, originalName: a.originalName, sizeBytes: a.sizeBytes }; })
            : [];
          renderAttachmentsList();

          syncInviteSubjectPlaceholder();
          showToast('Loaded the previous onboarding, including its questions, attachments and destinations. Review, then set a new expiration date.', 'success');
        })
        .catch(function (err) {
          console.error('[register-onboarding] register-data fetch failed:', err);
          showToast('Could not load onboarding details.', 'error');
          loadUserList();
        });
    }

    var noPermissionPanel = document.getElementById('ro-no-permission-panel');

    function checkAuth() {
      showPanel('ro-loading-panel');

      fetch(API_BASE + '/auth', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(parseJson)
        .then(function (result) {
          if (!result.data || !result.data.auth) {
            goToLogin();
            return;
          }

          var permissions = (result.data.user && Array.isArray(result.data.user.permissions))
            ? result.data.user.permissions
            : [];

          showLogout(true);

          if (permissions.indexOf('manage_onboardings') === -1) {
            showPanel('ro-no-permission-panel');
            return;
          }

          showPanel('ro-content-panel');
          loadDrafts();

          var from = getParam('from');
          var draftParam = from ? null : getParam('draft');
          loadTemplates();
          if (from) {
            prefillFromOnboarding(from);
          } else if (draftParam) {
            loadUserList();
          } else {
            loadUserList();
            loadSheets();
            loadDriveConfigs();
          }
          resetAttachments();
          resetExtraFieldsDraft();

          if (draftParam) {
            if (window.history && window.history.replaceState) {
              window.history.replaceState(null, '', window.location.pathname);
            }
            openDraftById(draftParam, function () {
              loadSheets();
              loadDriveConfigs();
            });
          }
        })
        .catch(function (err) {
          console.error('[register-onboarding] auth check failed:', err);
          showPanel('ro-error-panel');
        });
    }

    var retryBtn = document.getElementById('ro-retry-btn');
    if (retryBtn) retryBtn.addEventListener('click', checkAuth);

    checkAuth();
  });
})();
