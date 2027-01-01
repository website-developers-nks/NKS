(function () {
  'use strict';

  var PLACEHOLDER_KEYS = ['firstName', 'lastName', 'fullName', 'email'];
  var NAME = '[A-Za-z_][A-Za-z0-9_]*';
  var TOKEN_SOURCE = '\\{\\{\\s*(?:(#if|/if|else)\\b\\s*(' + NAME + ')?|(' + NAME + '))\\s*\\}\\}';
  var ENCODED_SOURCE = '%7B%7B(?:%20)*(' + NAME + ')(?:%20)*%7D%7D';

  var THREAD_COMPANY_LABELS = {
    nksecurities: 'NK Securities',
    'nk securities research & tech': 'NKS Research & Tech'
  };
  var THREAD_LOCATION_LABELS = { gurugram: 'Gurugram', gift_city: 'GIFT City', dubai: 'Dubai', singapore: 'Singapore' };

  var EXPAND_ICONS =
    '<svg class="icon-expand" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/></svg>' +
    '<svg class="icon-collapse" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/></svg>';

  var MARKUP =
    '<div class="admin-modal-backdrop" data-modal-close></div>' +
    '<div class="admin-modal-dialog is-wide" role="dialog" aria-modal="true" aria-label="Send email">' +
      '<button type="button" class="admin-modal-action" id="se-save-template-btn">Save as template</button>' +
      '<button type="button" class="admin-modal-expand" data-modal-expand aria-label="Expand to full screen" aria-pressed="false" title="Expand">' + EXPAND_ICONS + '</button>' +
      '<button type="button" class="admin-modal-close" aria-label="Close" data-modal-close>&#10005;</button>' +
      '<h3 id="se-heading">Send Email</h3>' +
      '<p class="body-text" id="se-recipient"></p>' +
      '<p class="reply-banner" id="se-reply-banner" hidden></p>' +
      '<div class="template-save-row" id="se-save-template-row" hidden>' +
        '<input type="text" id="se-template-name" placeholder="Template name" maxlength="80">' +
        '<button type="button" class="onboarding-row-btn" id="se-save-template-confirm">Save</button>' +
        '<button type="button" class="onboarding-row-btn" id="se-save-template-cancel">Cancel</button>' +
      '</div>' +
      '<form class="admin-form" id="admin-send-email-form" novalidate>' +
        '<div class="form-group" id="se-mode-wrap">' +
          '<label for="se-mode">Send as</label>' +
          '<div class="select-wrapper"><select id="se-mode">' +
            '<option value="separate" selected>A separate email</option>' +
            '<option value="thread">A reply in an earlier conversation</option>' +
          '</select></div>' +
        '</div>' +
        '<div class="form-group" id="se-thread-wrap" hidden>' +
          '<label for="se-onboarding">Conversation</label>' +
          '<div class="select-wrapper"><select id="se-onboarding"><option value="" disabled selected>Select a conversation…</option></select></div>' +
          '<p class="markdown-hint">Pick an earlier email or onboarding invite. This email arrives as a reply to it, in the same conversation.</p>' +
        '</div>' +
        '<div class="form-group" id="se-addressing-wrap" hidden>' +
          '<label for="se-addressing">Address members as</label>' +
          '<div class="select-wrapper"><select id="se-addressing">' +
            '<option value="to" selected>To - everyone can see who else got it</option>' +
            '<option value="bcc">BCC - addresses are hidden from each other</option>' +
          '</select></div>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-title">Title</label>' +
          '<input type="text" id="se-title" name="title" maxlength="150" required>' +
          '<p class="markdown-hint">Used as both the email subject and its heading.</p>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-subtitle">Subtitle (optional)</label>' +
          '<input type="text" id="se-subtitle" name="subtitle" maxlength="200">' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-cc">CC (optional)</label>' +
          '<input type="text" id="se-cc" name="cc" placeholder="manager@nksecurities.com, other@nksecurities.com">' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-bcc">BCC (optional)</label>' +
          '<input type="text" id="se-bcc" name="bcc" placeholder="hr@nksecurities.com">' +
          '<p class="markdown-hint" id="se-copy-hint" hidden>Everyone gets their own separate email, so CC and BCC addresses receive a copy of each one.</p>' +
        '</div>' +
        '<div class="form-group" id="se-member-cc-wrap" hidden>' +
          '<label class="member-cc-toggle"><input type="checkbox" id="se-member-cc-toggle"><span>CC different people for each member</span></label>' +
          '<p class="markdown-hint">Pick extra people to copy on each person\'s email, such as their mentor. The CC above is added to every email, whether or not anyone is picked here.</p>' +
          '<div id="se-member-cc-panel" hidden>' +
            '<p class="member-cc-summary" id="se-member-cc-summary" aria-live="polite"></p>' +
            '<div class="member-cc-list" id="se-member-cc-list"></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-attachments">Attachments (optional)</label>' +
          '<input type="file" id="se-attachments" multiple>' +
          '<p class="markdown-hint" id="se-attachments-hint">Up to 10 files, 10MB each.</p>' +
          '<ul class="attachment-list" id="se-attachment-list"></ul>' +
        '</div>' +
        '<div class="form-group" id="se-member-files-wrap" hidden>' +
          '<label class="member-cc-toggle"><input type="checkbox" id="se-member-files-toggle"><span>Attach different files for each member</span></label>' +
          '<p class="markdown-hint">Add files that only that person receives, such as their own offer letter. The attachments above go to everyone.</p>' +
          '<div id="se-member-files-panel" hidden>' +
            '<p class="member-cc-summary" id="se-member-files-summary" aria-live="polite"></p>' +
            '<div class="member-cc-list" id="se-member-files-list"></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-template">Template (optional)</label>' +
          '<div class="select-wrapper"><select id="se-template"><option value="" selected>No template</option></select></div>' +
          '<p class="markdown-hint">Loads a saved message into the editor below.</p>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-content">Message</label>' +
          '<div class="admin-tabs" role="tablist">' +
            '<button type="button" class="admin-tab is-active" data-se-tab="editor" role="tab" aria-selected="true">Editor</button>' +
            '<button type="button" class="admin-tab" data-se-tab="preview" role="tab" aria-selected="false">Preview</button>' +
          '</div>' +
          '<div class="admin-tab-panel" data-se-panel="editor">' +
            '<div class="markdown-toolbar" data-md-target="se-content">' +
              '<button type="button" class="markdown-toolbar-btn" data-md="bold" title="Bold">B</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="italic" title="Italic">I</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="heading" title="Heading">H</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="ul" title="Bulleted list">&#8226;</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="ol" title="Numbered list">1.</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="quote" title="Quote">&#8221;</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="code" title="Code">&lt;/&gt;</button>' +
              '<button type="button" class="markdown-toolbar-btn" data-md="link" title="Link">&#128279;</button>' +
            '</div>' +
            '<textarea id="se-content" name="content" rows="10" placeholder="Write your message here - **markdown** is supported."></textarea>' +
            '<p class="markdown-hint">Full markdown supported: headings, lists, quotes, code, tables, links and more.</p>' +
            '<div id="se-placeholder-wrap">' +
              '<div class="placeholder-bar" role="group" aria-labelledby="se-placeholder-label">' +
                '<span class="placeholder-bar-label" id="se-placeholder-label">Personalize</span>' +
                '<button type="button" class="markdown-toolbar-btn" data-placeholder="firstName">First name</button>' +
                '<button type="button" class="markdown-toolbar-btn" data-placeholder="lastName">Last name</button>' +
                '<button type="button" class="markdown-toolbar-btn" data-placeholder="fullName">Full name</button>' +
                '<button type="button" class="markdown-toolbar-btn" data-placeholder="email">Email</button>' +
                '<span id="se-field-buttons" class="placeholder-field-buttons"></span>' +
              '</div>' +
              '<div class="placeholder-bar" id="se-condition-bar" role="group" aria-labelledby="se-condition-label" hidden>' +
                '<label class="placeholder-bar-label" id="se-condition-label" for="se-condition-field">Text that depends on</label>' +
                '<div class="select-wrapper placeholder-select"><select id="se-condition-field"></select></div>' +
                '<button type="button" class="markdown-toolbar-btn" id="se-condition-insert">Insert if / else</button>' +
              '</div>' +
              '<p class="markdown-hint" id="se-placeholder-hint">Adds a placeholder such as {{firstName}} where your cursor is, in the title, subtitle or message. Each person sees their own details.</p>' +
            '</div>' +
          '</div>' +
          '<div class="admin-tab-panel" data-se-panel="preview" hidden>' +
            '<div class="form-group preview-as" id="se-preview-as-wrap" hidden>' +
              '<label for="se-preview-as">Preview as</label>' +
              '<div class="select-wrapper"><select id="se-preview-as"></select></div>' +
            '</div>' +
            '<p class="preview-subject" id="se-preview-subject"></p>' +
            '<p class="preview-subject" id="se-preview-cc"></p>' +
            '<div class="markdown-preview-body" id="se-preview-body"></div>' +
          '</div>' +
        '</div>' +
        '<div class="form-group">' +
          '<label for="se-schedule" id="se-schedule-label">Schedule for (optional)</label>' +
          '<input type="datetime-local" id="se-schedule" name="scheduledAt">' +
          '<p class="markdown-hint" id="se-schedule-hint">Leave blank to send immediately.</p>' +
        '</div>' +
        '<button type="submit" class="form-submit" id="admin-send-email-submit">Send Email</button>' +
        '<div class="form-status" id="admin-send-email-status" role="alert" aria-live="polite"></div>' +
      '</form>' +
    '</div>';

  function TemplateError(message) { this.message = message; }

  function parseTemplate(text) {
    var root = [];
    var stack = [];
    function target() {
      var top = stack[stack.length - 1];
      if (!top) return root;
      return top.inElse ? top.node.otherwise : top.node.then;
    }
    var pattern = new RegExp(TOKEN_SOURCE, 'gi');
    var last = 0;
    var match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) target().push({ kind: 'text', text: text.slice(last, match.index) });
      last = match.index + match[0].length;
      var block = match[1] ? match[1].toLowerCase() : '';
      if (!block) {
        target().push({ kind: 'var', name: match[3], raw: match[0] });
        continue;
      }
      if (block === '#if') {
        if (!match[2]) throw new TemplateError('Every {{#if}} needs a field name, such as {{#if roommate}}.');
        var node = { kind: 'if', name: match[2], then: [], otherwise: [] };
        target().push(node);
        stack.push({ node: node, inElse: false });
        continue;
      }
      var top = stack[stack.length - 1];
      if (block === 'else') {
        if (!top || top.inElse) throw new TemplateError('There is an {{else}} without a matching {{#if …}} before it.');
        top.inElse = true;
        continue;
      }
      if (!top) throw new TemplateError('There is an {{/if}} without a matching {{#if …}} before it.');
      stack.pop();
    }
    if (last < text.length) target().push({ kind: 'text', text: text.slice(last) });
    if (stack.length) throw new TemplateError('The {{#if ' + stack[stack.length - 1].node.name + '}} block has no matching {{/if}}.');
    return root;
  }

  function collectNames(nodes, into) {
    nodes.forEach(function (node) {
      if (node.kind === 'var') into.push(node.name);
      if (node.kind === 'if') {
        into.push(node.name);
        collectNames(node.then, into);
        collectNames(node.otherwise, into);
      }
    });
  }

  function keyFinder(keys) {
    var byLower = {};
    keys.forEach(function (key) { byLower[key.toLowerCase()] = key; });
    return function (name) { return Object.prototype.hasOwnProperty.call(byLower, name.toLowerCase()) ? byLower[name.toLowerCase()] : null; };
  }

  function checkTemplates(texts, keys) {
    var find = keyFinder(keys);
    var unknown = [];
    var used = [];
    var hasTokens = false;
    for (var i = 0; i < texts.length; i++) {
      var text = texts[i];
      if (!text) continue;
      var names = [];
      try {
        var nodes = parseTemplate(text);
        if (nodes.some(function (node) { return node.kind !== 'text'; })) hasTokens = true;
        collectNames(nodes, names);
      } catch (err) {
        if (err instanceof TemplateError) return { syntaxError: err.message, unknown: [], used: [], hasTokens: true };
        throw err;
      }
      names.forEach(function (name) {
        var key = find(name);
        if (key) { if (used.indexOf(key) === -1) used.push(key); }
        else if (unknown.indexOf(name) === -1) unknown.push(name);
      });
    }
    return { unknown: unknown, used: used, hasTokens: hasTokens };
  }

  function tokens(names) {
    return names.map(function (name) { return '{{' + name + '}}'; }).join(', ');
  }

  function placeholderValues(user) {
    var firstName = (user.firstName || '').trim();
    var lastName = (user.lastName || '').trim();
    var values = {};
    var own = user.values || {};
    Object.keys(own).forEach(function (key) { values[key] = own[key] == null ? '' : String(own[key]); });
    values.firstName = firstName;
    values.lastName = lastName;
    values.fullName = [firstName, lastName].filter(Boolean).join(' ');
    values.email = (user.email || '').trim();
    return values;
  }

  function escapeHtml(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function renderNodes(nodes, find, values, escape, missing, mark) {
    var out = '';
    nodes.forEach(function (node) {
      if (node.kind === 'text') { out += node.text; return; }
      var key = find(node.name);
      var value = key ? values[key] : undefined;
      if (node.kind === 'var') {
        if (!key) { out += node.raw; return; }
        if (!String(value || '').trim()) {
          if (missing.indexOf(key) === -1) missing.push(key);
          out += mark ? mark(key) : escape(value || '');
          return;
        }
        out += escape(value);
        return;
      }
      var truthy = !!key && !!String(value || '').trim();
      out += renderNodes(truthy ? node.then : node.otherwise, find, values, escape, missing, mark);
    });
    return out;
  }

  function renderTemplate(text, values, asHtml, mark) {
    var find = keyFinder(Object.keys(values));
    var missing = [];
    var source = text;
    if (asHtml) {
      source = source.replace(new RegExp(ENCODED_SOURCE, 'gi'), function (whole, name) {
        var key = find(name);
        if (!key) return whole;
        if (!String(values[key] || '').trim() && missing.indexOf(key) === -1) missing.push(key);
        return encodeURIComponent(values[key] || '');
      });
    }
    var out = renderNodes(parseTemplate(source), find, values, asHtml ? escapeHtml : function (v) { return v; }, missing, mark);
    return { text: out, missing: missing };
  }

  function fillPlaceholders(text, values, asHtml) {
    try {
      return renderTemplate(text, values, asHtml).text;
    } catch (err) {
      if (err instanceof TemplateError) return text;
      throw err;
    }
  }

  var PLACEHOLDER_NAMES = { firstName: 'first name', lastName: 'last name', fullName: 'full name', email: 'email' };

  function readableTemplate(text, fields) {
    var labels = {};
    Object.keys(PLACEHOLDER_NAMES).forEach(function (key) { labels[key.toLowerCase()] = PLACEHOLDER_NAMES[key]; });
    (fields || []).forEach(function (field) { labels[field.key.toLowerCase()] = field.label; });
    return String(text || '').replace(new RegExp(TOKEN_SOURCE, 'gi'), function (whole, block, blockName, name) {
      if (block) return '';
      var label = labels[name.toLowerCase()];
      return label ? '[' + label + ']' : whole;
    });
  }

  function userName(user) {
    return [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  }

  function userLabel(user) {
    var name = userName(user);
    return name ? name + ' (' + user.email + ')' : user.email;
  }

  function nameList(users) {
    var names = users.slice(0, 3).map(function (user) { return userName(user) || user.email; });
    var rest = users.length - names.length;
    return names.join(', ') + (rest ? ' and ' + rest + ' more' : '');
  }

  function parseEmailListInput(value) {
    if (!value) return undefined;
    var list = value.split(/[,;]+/).map(function (s) { return s.trim(); }).filter(Boolean);
    if (!list.length) return undefined;
    return list.length === 1 ? list[0] : list;
  }

  function separateResultMessage(data) {
    if (data.scheduled) {
      return 'Scheduled ' + data.total + ' emails for ' + new Date(data.scheduledAt).toLocaleString() + '.';
    }
    if (data.sent === data.total) return 'Sent ' + data.total + ' emails.';
    var parts = ['Sent ' + data.sent + ' of ' + data.total + ' emails.'];
    if (data.queued) parts.push('The other ' + data.queued + ' will go out within a few minutes.');
    if (data.failed) parts.push(data.failed + ' could not be sent - open Sent Emails for those people to see why.');
    return parts.join(' ');
  }

  function create(deps) {
    var API_BASE = deps.apiBase;

    var modal = document.createElement('div');
    modal.className = 'admin-modal';
    modal.id = 'admin-send-email-modal';
    modal.setAttribute('data-expandable', '');
    modal.hidden = true;
    modal.innerHTML = MARKUP;
    document.body.appendChild(modal);

    if (window.NKSModalExpand) window.NKSModalExpand.init(modal.parentNode);
    if (window.NKSModalA11y) window.NKSModalA11y.scan(modal.parentNode);
    if (window.NKSMarkdown) window.NKSMarkdown.initToolbars(modal);

    Array.prototype.forEach.call(modal.querySelectorAll('[data-modal-close]'), function (el) {
      el.addEventListener('click', deps.closeModal);
    });

    function $(id) { return document.getElementById(id); }

    var form = $('admin-send-email-form');
    var submitBtn = $('admin-send-email-submit');
    var statusEl = $('admin-send-email-status');
    var headingEl = $('se-heading');
    var recipientEl = $('se-recipient');
    var seTitle = $('se-title');
    var seSubtitle = $('se-subtitle');
    var seContent = $('se-content');
    var sePreviewBody = $('se-preview-body');
    var sePreviewSubject = $('se-preview-subject');
    var sePreviewCc = $('se-preview-cc');
    var memberCcWrap = $('se-member-cc-wrap');
    var memberCcToggle = $('se-member-cc-toggle');
    var memberCcPanel = $('se-member-cc-panel');
    var memberCcList = $('se-member-cc-list');
    var memberCcSummary = $('se-member-cc-summary');
    var replyBanner = $('se-reply-banner');
    var attachmentsInput = $('se-attachments');
    var attachmentsHint = $('se-attachments-hint');
    var memberFilesWrap = $('se-member-files-wrap');
    var memberFilesToggle = $('se-member-files-toggle');
    var memberFilesPanel = $('se-member-files-panel');
    var memberFilesList = $('se-member-files-list');
    var memberFilesSummary = $('se-member-files-summary');
    var sePreviewAsWrap = $('se-preview-as-wrap');
    var sePreviewAs = $('se-preview-as');
    var seModeWrap = $('se-mode-wrap');
    var modeSelect = $('se-mode');
    var threadWrap = $('se-thread-wrap');
    var threadSelect = $('se-onboarding');
    var addressingWrap = $('se-addressing-wrap');
    var addressingSelect = $('se-addressing');
    var copyHint = $('se-copy-hint');
    var placeholderWrap = $('se-placeholder-wrap');
    var fieldButtons = $('se-field-buttons');
    var conditionBar = $('se-condition-bar');
    var conditionField = $('se-condition-field');
    var conditionInsert = $('se-condition-insert');
    var placeholderHint = $('se-placeholder-hint');
    var scheduleInput = $('se-schedule');
    var scheduleLabel = $('se-schedule-label');
    var scheduleHint = $('se-schedule-hint');
    var templateSelect = $('se-template');
    var seTabs = Array.prototype.slice.call(modal.querySelectorAll('[data-se-tab]'));
    var sePanels = Array.prototype.slice.call(modal.querySelectorAll('[data-se-panel]'));

    var current = null;
    var placeholderTarget = seContent;

    [seTitle, seSubtitle, seContent].forEach(function (field) {
      field.addEventListener('focus', function () { placeholderTarget = field; });
    });

    function insertAtCursor(token, selectFrom, selectLength) {
      var active = document.activeElement;
      var field = active === seTitle || active === seSubtitle || active === seContent
        ? active
        : (placeholderTarget || seContent);
      var start = typeof field.selectionStart === 'number' ? field.selectionStart : field.value.length;
      var end = typeof field.selectionEnd === 'number' ? field.selectionEnd : field.value.length;
      field.value = field.value.slice(0, start) + token + field.value.slice(end);
      field.focus();
      if (typeof selectFrom === 'number') field.setSelectionRange(start + selectFrom, start + selectFrom + selectLength);
      else field.setSelectionRange(start + token.length, start + token.length);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }

    function wirePlaceholderButton(btn) {
      btn.addEventListener('mousedown', function (event) { event.preventDefault(); });
      btn.addEventListener('click', function () { insertAtCursor('{{' + btn.dataset.placeholder + '}}'); });
    }

    Array.prototype.forEach.call(modal.querySelectorAll('[data-placeholder]'), wirePlaceholderButton);

    conditionInsert.addEventListener('mousedown', function (event) { event.preventDefault(); });
    conditionInsert.addEventListener('click', function () {
      var key = conditionField.value;
      if (!key) return;
      var label = (current.fields.filter(function (field) { return field.key === key; })[0] || {}).label || key;
      var filled = 'Text when ' + label + ' is filled in, e.g. {{' + key + '}}';
      var token = '{{#if ' + key + '}}' + filled + '{{else}}Text when ' + label + ' is empty{{/if}}';
      insertAtCursor(token, ('{{#if ' + key + '}}').length, filled.length);
    });

    function fieldKeys() {
      return PLACEHOLDER_KEYS.concat((current && current.fields || []).map(function (field) { return field.key; }));
    }

    function fieldLabel(key) {
      var field = (current && current.fields || []).filter(function (entry) { return entry.key === key; })[0];
      return field ? field.label : (PLACEHOLDER_NAMES[key] || key);
    }

    function renderFieldControls() {
      fieldButtons.innerHTML = '';
      conditionField.innerHTML = '';
      var fields = current.fields;
      fields.forEach(function (field) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'markdown-toolbar-btn is-field';
        btn.dataset.placeholder = field.key;
        btn.textContent = field.label;
        btn.title = '{{' + field.key + '}}';
        wirePlaceholderButton(btn);
        fieldButtons.appendChild(btn);
      });
      PLACEHOLDER_KEYS.map(function (key) { return { key: key, label: PLACEHOLDER_NAMES[key] }; })
        .concat(fields)
        .forEach(function (field, index) {
          var opt = document.createElement('option');
          opt.value = field.key;
          opt.textContent = field.label.charAt(0).toUpperCase() + field.label.slice(1);
          if (index === PLACEHOLDER_KEYS.length) opt.selected = true;
          conditionField.appendChild(opt);
        });
      conditionBar.hidden = false;
      placeholderHint.textContent = fields.length
        ? 'Adds a placeholder such as {{' + fields[0].key + '}} where your cursor is. Each person sees their own details from the group\'s Details tab. Use "Insert if / else" for text that changes depending on whether a detail is filled in.'
        : 'Adds a placeholder such as {{firstName}} where your cursor is, in the title, subtitle or message. Each person sees their own details. Add more details, such as a roommate or hotel, on the group\'s Details tab.';
      if (!current.groupFields) {
        placeholderHint.textContent = 'Adds a placeholder such as {{firstName}} where your cursor is, in the title, subtitle or message. Each person sees their own details. Use "Insert if / else" for text that changes depending on whether a detail is filled in.';
      }
    }

    function missingMark(key) {
      return '<mark class="preview-missing">[no ' + escapeHtml(fieldLabel(key)) + ']</mark>';
    }

    function personalized() {
      return current && current.kind !== 'combined';
    }

    function previewRecipient() {
      if (!current || !personalized()) return null;
      var chosen = current.users.filter(function (user) { return user.id === sePreviewAs.value; })[0];
      return chosen || current.users[0] || null;
    }

    function renderPreview() {
      if (!window.NKSMarkdown) return;
      var user = previewRecipient();
      var values = user ? placeholderValues(user) : null;
      var html = window.NKSMarkdown.toEmailHtml(seContent.value);
      var body = html;
      if (values) {
        try {
          body = renderTemplate(html, values, true, missingMark).text;
        } catch (err) {
          if (!(err instanceof TemplateError)) throw err;
          body = '<p class="preview-missing">' + escapeHtml(err.message) + '</p>' + html;
        }
      }
      sePreviewBody.innerHTML = body;

      var title = seTitle.value.trim();
      if (current && current.replyTo) {
        sePreviewSubject.textContent = current.replyTo.isReply
          ? 'Subject: the same as the conversation it replies to'
          : 'Subject: Re: ' + (values ? fillPlaceholders(current.replyTo.title, values, false) : current.replyTo.title);
      } else {
        sePreviewSubject.textContent = title
          ? 'Subject: ' + (values ? fillPlaceholders(title, values, false) : title)
          : '';
      }

      var ccList = [].concat(parseEmailListInput($('se-cc').value) || []);
      if (user && memberCcOn()) {
        (memberCcPicks[user.id] || []).forEach(function (person) {
          if (ccList.indexOf(person.email) === -1) ccList.push(person.email);
        });
      }
      sePreviewCc.textContent = ccList.length ? 'CC: ' + ccList.join(', ') : '';
    }

    sePreviewAs.addEventListener('change', renderPreview);

    function selectTab(name) {
      seTabs.forEach(function (tab) {
        var active = tab.dataset.seTab === name;
        tab.classList.toggle('is-active', active);
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      sePanels.forEach(function (panel) { panel.hidden = panel.dataset.sePanel !== name; });
      if (name === 'preview') renderPreview();
    }

    seTabs.forEach(function (tab) {
      tab.addEventListener('click', function () { selectTab(tab.dataset.seTab); });
    });

    function setThreadMessage(message) {
      threadSelect.innerHTML = '';
      var opt = document.createElement('option');
      opt.value = '';
      opt.textContent = message;
      opt.disabled = true;
      opt.selected = true;
      threadSelect.appendChild(opt);
    }

    function threadLabel(thread) {
      var date = thread.createdAt ? new Date(thread.createdAt).toLocaleDateString() : '';
      if (thread.kind === 'email') return ['Email', thread.subject, date].filter(Boolean).join(' · ');
      var label = [
        'Onboarding invite',
        THREAD_COMPANY_LABELS[thread.company] || thread.company,
        THREAD_LOCATION_LABELS[thread.location] || thread.location,
        date
      ].filter(Boolean).join(' · ');
      return thread.canReply ? label : label + ' — no thread to reply to';
    }

    function loadThreads(user) {
      setThreadMessage('Loading conversations…');

      return fetch(API_BASE + '/users/' + encodeURIComponent(user.id) + '/threads', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(deps.parseJson)
        .then(function (result) {
          if (result.status !== 200 || !Array.isArray(result.data)) {
            deps.handleApiFailure(result);
            setThreadMessage('Could not load conversations');
            return;
          }

          if (!result.data.length) {
            setThreadMessage('No earlier conversations with this user to reply to');
            return;
          }

          threadSelect.innerHTML = '';
          var placeholder = document.createElement('option');
          placeholder.value = '';
          placeholder.textContent = 'Select a conversation…';
          placeholder.disabled = true;
          placeholder.selected = true;
          threadSelect.appendChild(placeholder);

          result.data.forEach(function (thread) {
            var opt = document.createElement('option');
            opt.value = (thread.kind === 'email' ? 'email:' : 'onboarding:') + thread.id;
            opt.textContent = threadLabel(thread);
            opt.disabled = !thread.canReply;
            threadSelect.appendChild(opt);
          });
        })
        .catch(function (err) {
          console.error('[email-composer] threads fetch failed:', err);
          setThreadMessage('Could not load conversations');
        });
    }

    function syncThreadField() {
      var threaded = current && current.kind === 'single' && modeSelect.value === 'thread';
      threadWrap.hidden = !threaded;
      return threaded ? loadThreads(current.users[0]) : Promise.resolve();
    }

    modeSelect.addEventListener('change', syncThreadField);

    var templatesCache = [];

    function renderTemplateOptions() {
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

      templateSelect.value = '';
    }

    function loadTemplates() {
      return fetch(API_BASE + '/message-templates', {
        method: 'GET',
        credentials: 'include',
        headers: { 'Accept': 'application/json' }
      })
        .then(deps.parseJson)
        .then(function (result) {
          if (result.status !== 200 || !Array.isArray(result.data)) {
            console.error('[email-composer] templates fetch failed:', result.status);
            return;
          }
          templatesCache = result.data;
          renderTemplateOptions();
        })
        .catch(function (err) {
          console.error('[email-composer] templates fetch failed:', err);
        });
    }

    templateSelect.addEventListener('change', function () {
      var template = templatesCache.filter(function (t) { return t.id === templateSelect.value; })[0];
      if (!template) return;

      var existing = seContent.value.trim();
      if (existing && existing !== template.content.trim() &&
          !window.confirm('Replace the current message with the "' + template.name + '" template?')) {
        templateSelect.value = '';
        return;
      }

      seContent.value = template.content;
      selectTab('editor');
    });

    var saveTemplateBtn = $('se-save-template-btn');
    var saveTemplateRow = $('se-save-template-row');
    var templateNameInput = $('se-template-name');
    var saveTemplateConfirmBtn = $('se-save-template-confirm');
    var saveTemplateCancelBtn = $('se-save-template-cancel');

    function hideTemplateSaveRow() {
      saveTemplateRow.hidden = true;
      templateNameInput.value = '';
    }

    saveTemplateBtn.addEventListener('click', function () {
      if (!seContent.value.trim()) {
        deps.showToast('There is nothing to save - write a message first.', 'error');
        return;
      }
      saveTemplateRow.hidden = false;
      templateNameInput.focus();
    });

    saveTemplateCancelBtn.addEventListener('click', hideTemplateSaveRow);

    function saveTemplate() {
      var name = templateNameInput.value.trim();

      if (!name) {
        deps.showToast('Please name the template.', 'error');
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
        body: JSON.stringify({ name: name, content: seContent.value })
      })
        .then(deps.parseJson)
        .then(function (result) {
          if (deps.handleApiFailure(result)) return;

          if (result.status === 201 && result.data && result.data.id) {
            hideTemplateSaveRow();
            deps.showToast('Template saved.', 'success');
            loadTemplates().then(function () { templateSelect.value = result.data.id; });
            return;
          }

          deps.showToast((result.data && result.data.error) || 'Could not save the template.', 'error');
        })
        .catch(function (err) {
          console.error('[email-composer] save template failed:', err);
          deps.showToast('Could not save the template.', 'error');
        })
        .finally(function () {
          saveTemplateConfirmBtn.disabled = false;
          saveTemplateConfirmBtn.textContent = originalText;
        });
    }

    saveTemplateConfirmBtn.addEventListener('click', saveTemplate);

    templateNameInput.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveTemplate();
      }
    });

    var MAX_CC_PER_MEMBER = 10;
    var directory = null;
    var directoryRequest = null;
    var memberCcPicks = {};
    var pickerCount = 0;

    function memberCcOn() {
      return !!current && current.kind === 'separate' && !memberCcWrap.hidden && memberCcToggle.checked;
    }

    function loadDirectory() {
      if (directory) return Promise.resolve(directory);
      if (!directoryRequest) {
        directoryRequest = fetch(API_BASE + '/user-directory', {
          method: 'GET',
          credentials: 'include',
          headers: { 'Accept': 'application/json' }
        })
          .then(deps.parseJson)
          .then(function (result) {
            if (result.status !== 200 || !Array.isArray(result.data)) {
              deps.handleApiFailure(result);
              throw new Error('directory ' + result.status);
            }
            directory = result.data;
            return directory;
          })
          .catch(function (err) {
            directoryRequest = null;
            throw err;
          });
      }
      return directoryRequest;
    }

    function updateMemberCcSummary() {
      var withCc = current.users.filter(function (user) { return (memberCcPicks[user.id] || []).length; }).length;
      memberCcSummary.textContent = withCc + ' of ' + current.users.length +
        (current.users.length === 1 ? ' member has' : ' members have') + ' someone picked to CC.';
    }

    function createCcPicker(member, labelId) {
      var id = 'se-cc-picker-' + (++pickerCount);
      var selected = memberCcPicks[member.id] = [];
      var shown = [];
      var active = -1;

      var wrap = document.createElement('div');
      wrap.className = 'cc-picker';

      var chips = document.createElement('div');
      chips.className = 'cc-picker-chips';

      var input = document.createElement('input');
      input.type = 'text';
      input.className = 'cc-picker-input';
      input.placeholder = 'Search people…';
      input.autocomplete = 'off';
      input.setAttribute('role', 'combobox');
      input.setAttribute('aria-expanded', 'false');
      input.setAttribute('aria-autocomplete', 'list');
      input.setAttribute('aria-controls', id + '-list');
      input.setAttribute('aria-labelledby', labelId);

      var list = document.createElement('ul');
      list.className = 'cc-picker-options';
      list.id = id + '-list';
      list.setAttribute('role', 'listbox');
      list.hidden = true;
      list.addEventListener('mousedown', function (event) { event.preventDefault(); });

      function renderChips() {
        chips.innerHTML = '';
        selected.forEach(function (person, index) {
          var chip = document.createElement('span');
          chip.className = 'cc-chip';
          chip.title = person.email;
          var text = document.createElement('span');
          text.textContent = userName(person) || person.email;
          chip.appendChild(text);
          var remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'cc-chip-remove';
          remove.setAttribute('aria-label', 'Remove ' + (userName(person) || person.email));
          remove.innerHTML = '&#10005;';
          remove.addEventListener('click', function () {
            selected.splice(index, 1);
            renderChips();
            updateMemberCcSummary();
            input.focus();
          });
          chip.appendChild(remove);
          chips.appendChild(chip);
        });
        chips.hidden = !selected.length;
      }

      function setActive(index) {
        active = index;
        Array.prototype.forEach.call(list.children, function (item, i) {
          var on = i === active;
          item.classList.toggle('is-active', on);
          item.setAttribute('aria-selected', on ? 'true' : 'false');
          if (on) {
            input.setAttribute('aria-activedescendant', item.id);
            item.scrollIntoView({ block: 'nearest' });
          }
        });
        if (active < 0) input.removeAttribute('aria-activedescendant');
      }

      function message(text) {
        list.innerHTML = '';
        var item = document.createElement('li');
        item.className = 'cc-picker-empty';
        item.textContent = text;
        list.appendChild(item);
        shown = [];
        setActive(-1);
      }

      function renderOptions() {
        if (!directory) {
          message('Loading people…');
          loadDirectory().then(function () { if (!list.hidden) renderOptions(); }, function () { message('Could not load people.'); });
          return;
        }
        if (selected.length >= MAX_CC_PER_MEMBER) {
          message('You can CC up to ' + MAX_CC_PER_MEMBER + ' people for each member.');
          return;
        }
        var term = input.value.trim().toLowerCase();
        var taken = {};
        selected.forEach(function (person) { taken[person.id] = true; });
        shown = directory.filter(function (person) {
          if (person.id === member.id || taken[person.id]) return false;
          return !term || (userName(person) + ' ' + person.email).toLowerCase().indexOf(term) !== -1;
        }).slice(0, 8);

        if (!shown.length) {
          message(term ? 'No one matches "' + input.value.trim() + '".' : 'No one else to add.');
          return;
        }

        list.innerHTML = '';
        shown.forEach(function (person, index) {
          var item = document.createElement('li');
          item.className = 'cc-picker-option';
          item.id = id + '-opt-' + index;
          item.setAttribute('role', 'option');
          var name = document.createElement('span');
          name.className = 'cc-picker-option-name';
          name.textContent = userName(person) || person.email;
          var email = document.createElement('span');
          email.className = 'cc-picker-option-email';
          email.textContent = person.email;
          item.appendChild(name);
          item.appendChild(email);
          item.addEventListener('click', function () { choose(person); });
          list.appendChild(item);
        });
        setActive(0);
      }

      function openList() {
        list.hidden = false;
        input.setAttribute('aria-expanded', 'true');
        renderOptions();
      }

      function closeList() {
        list.hidden = true;
        input.setAttribute('aria-expanded', 'false');
        setActive(-1);
      }

      function choose(person) {
        if (selected.length >= MAX_CC_PER_MEMBER) return;
        selected.push(person);
        input.value = '';
        renderChips();
        updateMemberCcSummary();
        renderOptions();
      }

      input.addEventListener('focus', openList);
      input.addEventListener('input', openList);
      input.addEventListener('blur', closeList);
      input.addEventListener('keydown', function (event) {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          if (list.hidden) openList();
          if (!shown.length) return;
          var step = event.key === 'ArrowDown' ? 1 : -1;
          setActive((active + step + shown.length) % shown.length);
        } else if (event.key === 'Enter') {
          event.preventDefault();
          if (!list.hidden && shown[active]) choose(shown[active]);
        } else if (event.key === 'Escape') {
          if (!list.hidden) {
            event.preventDefault();
            event.stopPropagation();
            closeList();
          }
        } else if (event.key === 'Backspace' && !input.value && selected.length) {
          selected.pop();
          renderChips();
          updateMemberCcSummary();
          if (!list.hidden) renderOptions();
        }
      });

      var field = document.createElement('div');
      field.className = 'cc-picker-field';
      field.appendChild(chips);
      field.appendChild(input);
      field.addEventListener('mousedown', function (event) {
        if (event.target === field || event.target === chips) {
          event.preventDefault();
          input.focus();
        }
      });
      wrap.appendChild(field);
      wrap.appendChild(list);
      renderChips();
      return wrap;
    }

    function renderMemberCcList() {
      memberCcList.innerHTML = '';
      memberCcPicks = {};
      current.users.forEach(function (member, index) {
        var row = document.createElement('div');
        row.className = 'member-cc-row';
        var label = document.createElement('span');
        label.className = 'member-cc-name';
        label.id = 'se-member-cc-name-' + index;
        label.textContent = (userName(member) || member.email) + ':';
        label.title = member.email;
        row.appendChild(label);
        row.appendChild(createCcPicker(member, label.id));
        memberCcList.appendChild(row);
      });
      updateMemberCcSummary();
    }

    memberCcToggle.addEventListener('change', function () {
      memberCcPanel.hidden = !memberCcToggle.checked;
      if (memberCcToggle.checked) {
        if (!memberCcList.children.length) renderMemberCcList();
        loadDirectory().catch(function () {
          deps.showToast('Could not load the list of people to CC. Please try again.', 'error');
        });
      }
    });

    var MAX_FILES_PER_EMAIL = 10;

    function formatSize(bytes) {
      if (!bytes && bytes !== 0) return '';
      if (bytes < 1024 * 1024) return Math.max(1, Math.round(bytes / 1024)) + ' KB';
      return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
    }

    function createFileBucket(listEl, onChange) {
      var items = [];

      function render() {
        listEl.innerHTML = '';
        items.forEach(function (item) {
          var li = document.createElement('li');
          li.className = 'attachment-item' + (item.error ? ' is-error' : '');
          var name = document.createElement('span');
          name.className = 'attachment-name';
          name.textContent = item.name;
          li.appendChild(name);
          var meta = document.createElement('span');
          meta.className = 'attachment-meta';
          meta.textContent = item.uploading ? 'Uploading…' : item.error ? item.error : formatSize(item.size);
          li.appendChild(meta);
          var remove = document.createElement('button');
          remove.type = 'button';
          remove.className = 'cc-chip-remove';
          remove.setAttribute('aria-label', 'Remove ' + item.name);
          remove.innerHTML = '&#10005;';
          remove.disabled = item.uploading;
          remove.addEventListener('click', function () { removeItem(item); });
          li.appendChild(remove);
          listEl.appendChild(li);
        });
        listEl.hidden = !items.length;
        if (onChange) onChange();
      }

      function removeItem(item) {
        items = items.filter(function (other) { return other !== item; });
        if (item.id && !item.kept) {
          fetch(API_BASE + '/attachments/' + encodeURIComponent(item.id), {
            method: 'DELETE',
            credentials: 'include',
            headers: { 'Accept': 'application/json' }
          }).catch(function () {});
        }
        render();
      }

      function upload(file) {
        var item = { name: file.name, size: file.size, uploading: true };
        items.push(item);
        render();

        var data = new FormData();
        data.append('file', file);
        fetch(API_BASE + '/attachments', { method: 'POST', credentials: 'include', body: data })
          .then(deps.parseJson)
          .then(function (result) {
            item.uploading = false;
            if (deps.handleApiFailure(result)) {
              item.error = 'Upload failed';
            } else if (result.status === 201 && result.data && result.data.id) {
              item.id = result.data.id;
            } else {
              item.error = (result.data && result.data.error) || 'Upload failed';
            }
            render();
          })
          .catch(function (err) {
            console.error('[email-composer] attachment upload failed:', err);
            item.uploading = false;
            item.error = 'Upload failed';
            render();
          });
      }

      return {
        add: function (fileList) { Array.prototype.forEach.call(fileList, upload); },
        ids: function () { return items.filter(function (item) { return item.id; }).map(function (item) { return item.id; }); },
        count: function () { return items.length; },
        uploading: function () { return items.some(function (item) { return item.uploading; }); },
        failed: function () { return items.some(function (item) { return item.error; }); },
        reset: function () { items = []; render(); },
        keep: function (files) {
          items = (files || []).map(function (file) { return { id: file.id, name: file.name, size: file.sizeBytes, kept: true }; });
          render();
        }
      };
    }

    var commonFiles = createFileBucket($('se-attachment-list'));
    var memberFileBuckets = {};

    attachmentsInput.addEventListener('change', function () {
      commonFiles.add(attachmentsInput.files);
      attachmentsInput.value = '';
    });

    function memberFilesOn() {
      return !!current && current.kind === 'separate' && !memberFilesWrap.hidden && memberFilesToggle.checked;
    }

    function updateMemberFilesSummary() {
      var withFiles = current.users.filter(function (user) {
        return memberFileBuckets[user.id] && memberFileBuckets[user.id].count();
      }).length;
      memberFilesSummary.textContent = withFiles + ' of ' + current.users.length +
        (current.users.length === 1 ? ' member has' : ' members have') + ' their own files.';
    }

    function renderMemberFilesList() {
      memberFilesList.innerHTML = '';
      memberFileBuckets = {};
      current.users.forEach(function (member, index) {
        var row = document.createElement('div');
        row.className = 'member-cc-row';
        var label = document.createElement('span');
        label.className = 'member-cc-name';
        label.id = 'se-member-files-name-' + index;
        label.textContent = (userName(member) || member.email) + ':';
        label.title = member.email;
        row.appendChild(label);

        var cell = document.createElement('div');
        cell.className = 'member-files-cell';
        var input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        input.className = 'member-files-input';
        input.id = 'se-member-files-input-' + index;
        input.setAttribute('aria-labelledby', label.id);
        var button = document.createElement('label');
        button.className = 'onboarding-row-btn member-files-btn';
        button.htmlFor = input.id;
        button.textContent = 'Add files';
        var list = document.createElement('ul');
        list.className = 'attachment-list';
        var bucket = createFileBucket(list, updateMemberFilesSummary);
        memberFileBuckets[member.id] = bucket;
        input.addEventListener('change', function () {
          bucket.add(input.files);
          input.value = '';
        });
        cell.appendChild(input);
        cell.appendChild(button);
        cell.appendChild(list);
        row.appendChild(cell);
        memberFilesList.appendChild(row);
      });
      updateMemberFilesSummary();
    }

    memberFilesToggle.addEventListener('change', function () {
      memberFilesPanel.hidden = !memberFilesToggle.checked;
      if (memberFilesToggle.checked && !memberFilesList.children.length) renderMemberFilesList();
    });

    function allBuckets() {
      var buckets = [commonFiles];
      if (memberFilesOn()) {
        Object.keys(memberFileBuckets).forEach(function (id) { buckets.push(memberFileBuckets[id]); });
      }
      return buckets;
    }

    function describe(config) {
      if (config.description) return config.description;
      var users = config.users;
      if (config.kind === 'single') return 'This will be sent to ' + userLabel(users[0]) + '.';
      if (config.kind === 'combined') {
        return 'One email to all ' + users.length + ' people: ' + nameList(users) + '.';
      }
      return 'This will be sent separately to ' + users.length + ' people: ' + nameList(users) +
        '. Each person only sees their own email.';
    }

    function open(config) {
      current = {
        kind: config.kind,
        users: (config.users || []).slice(),
        url: config.url,
        payload: config.payload || {},
        replyTo: config.replyTo || null,
        fields: (config.fields || []).slice(),
        groupFields: !!config.fields,
        onSent: config.onSent,
        edit: config.edit || null,
        method: config.method || 'POST'
      };
      var edit = current.edit;
      var kind = current.kind;

      form.reset();
      deps.clearFormStatus(statusEl);
      hideTemplateSaveRow();
      placeholderTarget = seContent;

      headingEl.textContent = config.heading || (edit ? 'Edit scheduled email' : 'Send Email');
      seModeWrap.hidden = kind !== 'single';
      addressingWrap.hidden = kind !== 'combined';
      copyHint.hidden = kind !== 'separate';
      memberCcWrap.hidden = !(kind === 'separate' && config.memberCc);
      memberCcPanel.hidden = true;
      memberCcList.innerHTML = '';
      memberCcPicks = {};
      directory = null;
      directoryRequest = null;
      commonFiles.reset();
      memberFilesWrap.hidden = !(kind === 'separate' && config.memberFiles);
      memberFilesPanel.hidden = true;
      memberFilesList.innerHTML = '';
      memberFileBuckets = {};
      attachmentsHint.textContent = kind === 'single'
        ? 'Up to 10 files, 10MB each.'
        : 'Up to 10 files, 10MB each. These go to everyone.';
      replyBanner.hidden = !current.replyTo;
      replyBanner.textContent = current.replyTo
        ? (kind === 'separate'
          ? 'Replying to "' + readableTemplate(current.replyTo.title, current.fields) + '". Each person\'s email arrives in the same conversation as the one they received.'
          : 'Replying to "' + readableTemplate(current.replyTo.title, current.fields) + '". It arrives in the same conversation.')
        : '';
      if (edit && edit.replyTo && kind !== 'single') {
        replyBanner.hidden = false;
        replyBanner.textContent = 'This email is a reply' + (edit.replyTo.subject ? ' to "' + edit.replyTo.subject + '"' : '') +
          ' and stays in that conversation.';
      }
      placeholderWrap.hidden = kind === 'combined';
      renderFieldControls();
      sePreviewAsWrap.hidden = !(kind === 'separate' && current.users.length > 1);
      sePreviewAs.innerHTML = '';
      current.users.forEach(function (user) {
        var opt = document.createElement('option');
        opt.value = user.id;
        opt.textContent = userLabel(user);
        sePreviewAs.appendChild(opt);
      });

      selectTab('editor');
      if (edit) fillForEdit(edit);
      else syncThreadField();
      loadTemplates();

      recipientEl.textContent = describe(config);
      submitBtn.textContent = edit ? 'Save changes' : kind === 'separate'
        ? 'Send to ' + current.users.length + ' ' + (current.users.length === 1 ? 'person' : 'people')
        : kind === 'combined' ? 'Send one email to ' + current.users.length + ' people' : 'Send Email';
      scheduleLabel.textContent = edit ? 'Schedule for' : 'Schedule for (optional)';
      scheduleHint.textContent = edit ? 'A scheduled email needs a time in the future.' : 'Leave blank to send immediately.';

      var now = new Date();
      var pad = function (n) { return String(n).padStart(2, '0'); };
      scheduleInput.min = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
        'T' + pad(now.getHours()) + ':' + pad(now.getMinutes());

      deps.showModal('admin-send-email-modal');
      seTitle.focus();
    }

    function localDateTime(value) {
      var date = new Date(value);
      if (Number.isNaN(date.getTime())) return '';
      var pad = function (n) { return String(n).padStart(2, '0'); };
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
        'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function fillForEdit(edit) {
      seTitle.value = edit.title || '';
      seSubtitle.value = edit.subtitle || '';
      seContent.value = edit.contentMarkdown || '';
      $('se-cc').value = (edit.cc || []).join(', ');
      $('se-bcc').value = (edit.bcc || []).join(', ');
      if (edit.addressing) addressingSelect.value = edit.addressing;
      scheduleInput.value = localDateTime(edit.scheduledAt);
      commonFiles.keep(edit.attachments);
      if (current.kind !== 'single') {
        syncThreadField();
        return;
      }
      modeSelect.value = edit.replyTo ? 'thread' : 'separate';
      var threadValue = edit.replyTo ? edit.replyTo.kind + ':' + edit.replyTo.id : '';
      var editing = current;
      syncThreadField().then(function () {
        if (current !== editing || !threadValue) return;
        var exists = Array.prototype.some.call(threadSelect.options, function (opt) { return opt.value === threadValue; });
        if (exists) threadSelect.value = threadValue;
      });
    }

    function editedMessage(data) {
      var message = 'Scheduled email updated.';
      if (data && data.notUpdated) {
        message += ' ' + data.notUpdated + (data.notUpdated === 1 ? ' was' : ' were') +
          ' already being sent and kept the earlier version.';
      }
      return message;
    }

    function successMessage(kind, data) {
      if (kind === 'separate') {
        var message = separateResultMessage(data);
        if (data.unthreaded) {
          message += ' ' + data.unthreaded + (data.unthreaded === 1 ? ' person had' : ' people had') +
            ' not received the original email, so theirs started a new conversation.';
        }
        return message;
      }
      if (data.scheduled) return 'Email scheduled for ' + new Date(data.scheduledAt).toLocaleString() + '.';
      if (kind === 'combined') {
        return data.sent ? 'Email sent to ' + data.total + ' people.' : 'Email queued - it will go out within a few minutes.';
      }
      return data.queued ? 'Email queued - it will go out within a few minutes.' : 'Email sent.';
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      deps.clearFormStatus(statusEl);
      if (!current || !current.users.length) return;
      var kind = current.kind;

      var title = seTitle.value.trim();
      var subtitle = seSubtitle.value.trim();
      var markdown = seContent.value.trim();
      var scheduleValue = scheduleInput.value;

      if (!title) {
        deps.setFormStatus(statusEl, 'Please enter a title.', 'error');
        return;
      }

      if (!markdown) {
        deps.setFormStatus(statusEl, 'Please write a message.', 'error');
        return;
      }

      var found = checkTemplates([title, subtitle, markdown], fieldKeys());
      if (kind === 'combined' && found.hasTokens) {
        deps.setFormStatus(statusEl, (found.used.concat(found.unknown).length ? tokens(found.used.concat(found.unknown)) : 'Placeholders and {{#if}} blocks') +
          ' cannot be used in one combined email, because everyone receives the same message. ' +
          'Choose "Email each member separately" to personalize it.', 'error');
        return;
      }
      if (found.syntaxError) {
        deps.setFormStatus(statusEl, found.syntaxError, 'error');
        return;
      }
      if (found.unknown.length) {
        deps.setFormStatus(statusEl, tokens(found.unknown) +
          (found.unknown.length === 1 ? ' is not a placeholder' : ' are not placeholders') +
          '. Use ' + tokens(fieldKeys()) + '.', 'error');
        return;
      }
      if (kind === 'separate' && current.fields.length) {
        var customKeys = current.fields.map(function (field) { return field.key; });
        var htmlForCheck = window.NKSMarkdown ? window.NKSMarkdown.toEmailHtml(markdown) : markdown;
        var gaps = [];
        current.users.forEach(function (user) {
          var values = placeholderValues(user);
          var missing = []
            .concat(renderTemplate(title, values, false).missing)
            .concat(subtitle ? renderTemplate(subtitle, values, false).missing : [])
            .concat(renderTemplate(htmlForCheck, values, true).missing)
            .filter(function (key, index, all) { return customKeys.indexOf(key) !== -1 && all.indexOf(key) === index; });
          if (missing.length) gaps.push((userName(user) || user.email) + ' (' + missing.map(fieldLabel).join(', ') + ')');
        });
        if (gaps.length) {
          var shown = gaps.slice(0, 5).join('; ') + (gaps.length > 5 ? '; and ' + (gaps.length - 5) + ' more' : '');
          deps.setFormStatus(statusEl, (gaps.length === 1 ? 'One person is' : gaps.length + ' people are') +
            ' missing details this email needs: ' + shown + '. Fill them in on the group\'s Details tab, or put that text inside an if / else so it is skipped when empty.', 'error');
          return;
        }
      }

      var threadValue = kind === 'single' && modeSelect.value === 'thread' ? threadSelect.value : '';
      if (kind === 'single' && modeSelect.value === 'thread' && !threadValue) {
        deps.setFormStatus(statusEl, 'Please pick the conversation to reply in.', 'error');
        return;
      }

      var buckets = allBuckets();
      if (buckets.some(function (bucket) { return bucket.uploading(); })) {
        deps.setFormStatus(statusEl, 'Please wait for the attachments to finish uploading.', 'error');
        return;
      }
      if (buckets.some(function (bucket) { return bucket.failed(); })) {
        deps.setFormStatus(statusEl, 'Remove the attachments that failed to upload, then try again.', 'error');
        return;
      }
      var tooMany = commonFiles.count() > MAX_FILES_PER_EMAIL || (memberFilesOn() && Object.keys(memberFileBuckets).some(function (id) {
        return commonFiles.count() + memberFileBuckets[id].count() > MAX_FILES_PER_EMAIL;
      }));
      if (tooMany) {
        deps.setFormStatus(statusEl, 'Each email can have at most ' + MAX_FILES_PER_EMAIL + ' attachments in total.', 'error');
        return;
      }

      if (current.edit && !scheduleValue) {
        deps.setFormStatus(statusEl, 'Choose when to send it. A scheduled email needs a time in the future.', 'error');
        return;
      }

      var scheduledAt;
      if (scheduleValue) {
        var when = new Date(scheduleValue);
        if (Number.isNaN(when.getTime())) {
          deps.setFormStatus(statusEl, 'That schedule date is not valid.', 'error');
          return;
        }
        if (when.getTime() <= Date.now()) {
          deps.setFormStatus(statusEl, 'The scheduled time must be in the future.', 'error');
          return;
        }
        scheduledAt = when.toISOString();
      }

      var payload = {
        title: title,
        content: window.NKSMarkdown ? window.NKSMarkdown.toEmailHtml(markdown) : markdown,
        contentMarkdown: markdown
      };
      Object.keys(current.payload).forEach(function (key) { payload[key] = current.payload[key]; });
      if (subtitle) payload.subtitle = subtitle;
      var cc = parseEmailListInput($('se-cc').value);
      var bcc = parseEmailListInput($('se-bcc').value);
      if (cc) payload.cc = cc;
      if (bcc) payload.bcc = bcc;
      if (scheduledAt) payload.scheduledAt = scheduledAt;
      if (threadValue.indexOf('email:') === 0) payload.replyToEmailId = threadValue.slice(6);
      else if (threadValue.indexOf('onboarding:') === 0) payload.onboardingId = threadValue.slice(11);
      if (current.replyTo) payload.replyToId = current.replyTo.id;
      if (commonFiles.ids().length) payload.attachmentIds = commonFiles.ids();
      if (memberFilesOn()) {
        var memberAttachments = {};
        Object.keys(memberFileBuckets).forEach(function (memberId) {
          var ids = memberFileBuckets[memberId].ids();
          if (ids.length) memberAttachments[memberId] = ids;
        });
        if (Object.keys(memberAttachments).length) payload.memberAttachments = memberAttachments;
      }
      if (kind === 'combined') payload.addressing = addressingSelect.value;
      if (memberCcOn()) {
        var memberCc = {};
        Object.keys(memberCcPicks).forEach(function (memberId) {
          var picks = memberCcPicks[memberId];
          if (picks.length) memberCc[memberId] = picks.map(function (person) { return person.id; });
        });
        if (Object.keys(memberCc).length) payload.memberCc = memberCc;
      }

      var url = current.url || API_BASE + '/users/' + encodeURIComponent(current.users[0].id) + '/send-email';
      var sending = current;

      var originalText = submitBtn.textContent;
      submitBtn.disabled = true;
      submitBtn.textContent = sending.edit ? 'Saving…' : scheduledAt ? 'Scheduling…' : 'Sending…';

      fetch(url, {
        method: sending.method,
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
        .then(deps.parseJson)
        .then(function (result) {
          if (deps.handleApiFailure(result)) return;

          if (sending.edit && result.status === 200 && result.data) {
            form.reset();
            selectTab('editor');
            deps.closeModal();
            deps.showToast(editedMessage(result.data), 'success');
            if (sending.onSent) sending.onSent(result.data);
            return;
          }

          if (sending.edit && result.status === 409 && result.data && result.data.reason === 'not_editable') {
            deps.closeModal();
            deps.showToast(result.data.error || 'This email can no longer be edited.', 'error');
            if (sending.onSent) sending.onSent(null);
            return;
          }

          if (result.status === 201 && result.data) {
            form.reset();
            selectTab('editor');
            deps.closeModal();
            var failed = kind === 'separate' && result.data.failed;
            deps.showToast(successMessage(kind, result.data), failed ? 'error' : 'success');
            if (sending.onSent) sending.onSent(result.data);
            return;
          }

          deps.setFormStatus(statusEl, (result.data && result.data.error) ||
            (sending.edit ? 'Could not save the changes.' : 'Could not send the email.'), 'error');
        })
        .catch(function (err) {
          console.error('[email-composer] send failed:', err);
          deps.setFormStatus(statusEl, sending.edit
            ? 'Something went wrong while saving. Please try again.'
            : 'Something went wrong while sending. Please try again.', 'error');
        })
        .finally(function () {
          submitBtn.disabled = false;
          submitBtn.textContent = originalText;
        });
    });

    return { open: open };
  }

  window.NKSEmailComposer = { create: create, userLabel: userLabel };
})();
