(function () {
  try {
    var theme = localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {}
})();

document.addEventListener('DOMContentLoaded', function () {
  var API_BASE = '/api';
  var UPLOAD = API_BASE + '/mcp/upload';
  var MULTIPART_ROOM = 8192;
  var MB = 1000 * 1000;

  var token = '';
  try {
    token = decodeURIComponent((window.location.hash || '').replace(/^#/, '')).trim();
  } catch (e) {
    token = '';
  }
  if (window.location.hash) {
    try {
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
    } catch (e) {}
  }

  var announcer = document.getElementById('mcpu-announcer');
  var panels = Array.prototype.slice.call(document.querySelectorAll('[data-state]'));
  var problemTitle = document.getElementById('mcpu-problem-title');
  var problemMessage = document.getElementById('mcpu-problem-message');
  var adminEl = document.getElementById('mcpu-admin');
  var clientEl = document.getElementById('mcpu-client');
  var purposeLabel = document.getElementById('mcpu-purpose-label');
  var purposeEl = document.getElementById('mcpu-purpose');
  var expiresEl = document.getElementById('mcpu-expires');
  var countEl = document.getElementById('mcpu-count');
  var limitEl = document.getElementById('mcpu-limit');
  var dropBtn = document.getElementById('mcpu-drop');
  var dropSub = document.getElementById('mcpu-drop-sub');
  var fileInput = document.getElementById('mcpu-file');
  var noticeEl = document.getElementById('mcpu-notice');
  var filesList = document.getElementById('mcpu-files');

  var info = null;
  var limitBytes = 0;
  var limitApprox = false;
  var expiresAtMs = NaN;
  var queue = [];
  var uploading = false;
  var stopped = false;

  var PROBLEMS = {
    link_not_found: ['This link is not valid', 'This upload link was not found. Check you copied the whole link, or ask your AI app for a new one.'],
    link_expired: ['This link has expired', 'Upload links last 30 minutes. Ask your AI app for a new link.'],
    connection_ended: ['The AI connection has ended', 'The AI app that made this link was disconnected or its access ended, so the link no longer accepts files. Connect the app again and ask for a new link.'],
    turned_off: ['Uploads are turned off', 'The AI connector is turned off on this site right now, so files cannot be uploaded. Ask an admin.'],
    rate_limited: ['Too many requests', 'Wait a minute, then reload this page.'],
    unknown: ['Something went wrong', 'We could not check this upload link. Reload the page to try again.']
  };

  function announce(message) {
    announcer.textContent = '';
    window.setTimeout(function () { announcer.textContent = message; }, 50);
  }

  function showState(state, message) {
    panels.forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-state') !== state;
    });
    var active = document.querySelector('[data-state="' + state + '"]');
    var heading = active && active.querySelector('h1');
    if (heading) heading.focus();
    if (message) announce(message);
  }

  function showProblem(key) {
    var problem = PROBLEMS[key] || PROBLEMS.unknown;
    problemTitle.textContent = problem[0];
    problemMessage.textContent = problem[1];
    showState('problem', problem[0] + '. ' + problem[1]);
  }

  function problemKey(status, data) {
    var reason = data && data.reason;
    if (reason && PROBLEMS[reason]) return reason;
    if (status === 404) return 'link_not_found';
    if (status === 410) return 'link_expired';
    if (status === 503) return 'turned_off';
    if (status === 429) return 'rate_limited';
    return 'unknown';
  }

  function formatMb(bytes) {
    var value = Math.round((bytes / MB) * 10) / 10;
    return (value % 1 === 0 ? value.toFixed(0) : value.toFixed(1)) + ' MB';
  }

  function limitText() {
    return (limitApprox ? 'about ' : '') + formatMb(limitBytes);
  }

  function formatIst(value) {
    var date = new Date(value);
    if (isNaN(date.getTime())) return '';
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

  function remaining() {
    return info ? Math.max(0, info.maxFiles - info.filesUploaded) : 0;
  }

  function renderCount() {
    countEl.textContent = info.filesUploaded + ' of ' + info.maxFiles;
    var left = remaining();
    if (!left) {
      dropBtn.disabled = true;
      dropSub.textContent = 'This link has all the files it accepts.';
      noticeEl.textContent = 'This link already has ' + info.maxFiles + ' files, the most it accepts. Ask your AI app for a new link if you need to add more.';
    } else if (!stopped) {
      dropSub.textContent = 'Up to ' + left + (left === 1 ? ' more file' : ' more files') + ', ' + limitText() + ' each.';
    }
  }

  function stopUploads(message) {
    stopped = true;
    dropBtn.disabled = true;
    noticeEl.textContent = message;
    dropSub.textContent = 'This link no longer accepts files.';
  }

  function request(method, url, body) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open(method, url, true);
      xhr.setRequestHeader('Authorization', 'Bearer ' + token);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.withCredentials = false;
      xhr.responseType = 'text';
      if (body && body.onProgress) {
        xhr.upload.addEventListener('progress', function (event) {
          if (event.lengthComputable) body.onProgress(event.loaded / event.total);
        });
      }
      xhr.onload = function () {
        var data = {};
        try { data = JSON.parse(xhr.responseText || '{}'); } catch (e) { data = {}; }
        resolve({ status: xhr.status, data: data });
      };
      xhr.onerror = function () { reject(new Error('network')); };
      xhr.send(body ? body.form : null);
    });
  }

  function addRow(file) {
    var li = document.createElement('li');
    li.className = 'mcpu-file';
    var name = document.createElement('span');
    name.className = 'mcpu-file-name';
    name.textContent = file.name;
    var status = document.createElement('span');
    status.className = 'mcpu-file-status';
    status.textContent = 'Waiting…';
    li.appendChild(name);
    li.appendChild(status);
    filesList.appendChild(li);
    return { li: li, status: status };
  }

  function setRow(row, kind, text) {
    row.li.classList.remove('is-done', 'is-error');
    if (kind) row.li.classList.add(kind);
    row.status.textContent = text;
  }

  function uploadError(status, data) {
    var reason = data && data.reason;
    if (reason === 'file_too_large' || status === 413) return 'Too large. Each file must be ' + limitText() + ' or smaller.';
    if (reason === 'link_full') return 'Not uploaded: the link already has ' + info.maxFiles + ' files.';
    if (reason === 'rate_limited' || status === 429) return 'Not uploaded: too many uploads. Wait a minute and try again.';
    if (reason === 'link_expired') return 'Not uploaded: the link has expired.';
    if (reason === 'connection_ended') return 'Not uploaded: the AI connection has ended.';
    if (status === 503) return 'Not uploaded: uploads are turned off.';
    if (data && typeof data.error === 'string' && data.error) return 'Not uploaded: ' + data.error;
    return 'Not uploaded. Please try again.';
  }

  function finishQueue(row, message) {
    queue.forEach(function (item) { setRow(item.row, 'is-error', message); });
    queue = [];
    if (row) setRow(row, 'is-error', message);
  }

  function next() {
    if (!queue.length) {
      uploading = false;
      if (!stopped && !isNaN(expiresAtMs) && expiresAtMs <= Date.now()) {
        stopUploads(PROBLEMS.link_expired[0] + '. ' + PROBLEMS.link_expired[1]);
      }
      return;
    }
    uploading = true;
    var item = queue.shift();
    var row = item.row;

    if (stopped) {
      setRow(row, 'is-error', 'Not uploaded: the link no longer accepts files.');
      next();
      return;
    }
    if (!remaining()) {
      finishQueue(row, 'Not uploaded: the link already has ' + info.maxFiles + ' files.');
      renderCount();
      uploading = false;
      return;
    }

    var form = new FormData();
    form.append('file', item.file);
    setRow(row, null, 'Uploading…');

    request('POST', UPLOAD, {
      form: form,
      onProgress: function (fraction) { setRow(row, null, 'Uploading… ' + Math.round(fraction * 100) + '%'); }
    })
      .then(function (result) {
        if (result.status === 201) {
          info.filesUploaded += 1;
          setRow(row, 'is-done', '\u2713 Uploaded');
          announce(item.file.name + ' uploaded. ' + info.filesUploaded + ' of ' + info.maxFiles + ' files used.');
          renderCount();
          next();
          return;
        }
        var reason = result.data && result.data.reason;
        var message = uploadError(result.status, result.data);
        setRow(row, 'is-error', message);
        announce(item.file.name + ': ' + message);
        if (reason === 'link_full') {
          info.filesUploaded = info.maxFiles;
          finishQueue(null, message);
          renderCount();
          uploading = false;
          return;
        }
        if (reason === 'link_expired' || reason === 'connection_ended' || reason === 'link_not_found' || result.status === 503) {
          var problem = PROBLEMS[problemKey(result.status, result.data)];
          stopUploads(problem[0] + '. ' + problem[1]);
          finishQueue(null, 'Not uploaded: the link no longer accepts files.');
          uploading = false;
          return;
        }
        next();
      })
      .catch(function () {
        setRow(row, 'is-error', 'Not uploaded: could not reach the site. Check your connection and try again.');
        announce(item.file.name + ' was not uploaded.');
        next();
      });
  }

  function addFiles(fileList) {
    if (!info || stopped) return;
    var files = Array.prototype.slice.call(fileList || []);
    if (!files.length) return;
    var slots = remaining() - queue.length - (uploading ? 1 : 0);
    var accepted = 0;
    files.forEach(function (file) {
      var row = addRow(file);
      if (!file.size) {
        setRow(row, 'is-error', 'Not uploaded: the file is empty.');
        return;
      }
      if (file.size > limitBytes) {
        setRow(row, 'is-error', 'Too large. Each file must be ' + limitText() + ' or smaller.');
        announce(file.name + ' is too large to upload.');
        return;
      }
      if (slots <= 0) {
        setRow(row, 'is-error', 'Not uploaded: the link accepts ' + info.maxFiles + ' files in total.');
        return;
      }
      slots -= 1;
      accepted += 1;
      queue.push({ file: file, row: row });
    });
    if (accepted) announce('Uploading ' + accepted + (accepted === 1 ? ' file.' : ' files.'));
    if (!uploading) next();
  }

  dropBtn.addEventListener('click', function () {
    if (!dropBtn.disabled) fileInput.click();
  });

  fileInput.addEventListener('change', function () {
    var files = fileInput.files;
    addFiles(files);
    fileInput.value = '';
  });

  ['dragenter', 'dragover'].forEach(function (type) {
    dropBtn.addEventListener(type, function (event) {
      event.preventDefault();
      if (!dropBtn.disabled) dropBtn.classList.add('is-over');
    });
  });

  ['dragleave', 'dragend'].forEach(function (type) {
    dropBtn.addEventListener(type, function () { dropBtn.classList.remove('is-over'); });
  });

  dropBtn.addEventListener('drop', function (event) {
    event.preventDefault();
    dropBtn.classList.remove('is-over');
    if (dropBtn.disabled) return;
    addFiles(event.dataTransfer && event.dataTransfer.files);
  });

  document.addEventListener('dragover', function (event) { event.preventDefault(); });
  document.addEventListener('drop', function (event) { event.preventDefault(); });

  function showInfo(data) {
    info = {
      filesUploaded: Number(data.filesUploaded) || 0,
      maxFiles: Number(data.maxFiles) || 10
    };
    var maxBytes = Number(data.maxBytes) || 10 * 1024 * 1024;
    var requestLimit = Number(data.requestLimitBytes) || maxBytes;
    limitBytes = Math.min(maxBytes, requestLimit - MULTIPART_ROOM);
    limitApprox = limitBytes < maxBytes;

    adminEl.textContent = data.adminName || 'an admin';
    clientEl.textContent = data.clientName || 'an AI app';
    var hasPurpose = typeof data.purpose === 'string' && data.purpose.trim() !== '';
    purposeLabel.hidden = !hasPurpose;
    purposeEl.hidden = !hasPurpose;
    purposeEl.textContent = hasPurpose ? data.purpose : '';
    expiresEl.textContent = formatIst(data.expiresAt);
    limitEl.textContent = limitText();
    renderCount();
    showState('ready', 'Upload files for ' + adminEl.textContent + ' via ' + clientEl.textContent + '.');

    var expiresAt = new Date(data.expiresAt).getTime();
    expiresAtMs = expiresAt;
    if (!isNaN(expiresAt)) {
      var wait = expiresAt - Date.now();
      if (wait <= 0) {
        stopUploads(PROBLEMS.link_expired[0] + '. ' + PROBLEMS.link_expired[1]);
      } else if (wait < 2147483647) {
        window.setTimeout(function () {
          if (!uploading) stopUploads(PROBLEMS.link_expired[0] + '. ' + PROBLEMS.link_expired[1]);
        }, wait);
      }
    }
  }

  if (!token) {
    showProblem('link_not_found');
    return;
  }

  request('GET', UPLOAD + '/info')
    .then(function (result) {
      if (result.status === 200 && result.data && result.data.expiresAt) {
        showInfo(result.data);
        return;
      }
      showProblem(problemKey(result.status, result.data));
    })
    .catch(function () { showProblem('unknown'); });
});
