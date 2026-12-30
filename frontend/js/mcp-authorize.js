(function () {
  try {
    var theme = localStorage.getItem('theme') || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {}
})();

document.addEventListener('DOMContentLoaded', function () {
  var API_BASE = '/api';
  var OAUTH = API_BASE + '/mcp/oauth';

  var params = new URLSearchParams(window.location.search);
  var requestId = params.get('request') || '';
  var request = null;
  var expiryTimer = null;
  var busy = false;

  var announcer = document.getElementById('mcpa-announcer');
  var panels = Array.prototype.slice.call(document.querySelectorAll('[data-state]'));

  var loginForm = document.getElementById('mcpa-login-form');
  var emailInput = document.getElementById('mcpa-email');
  var passwordInput = document.getElementById('mcpa-password');
  var loginSubmit = document.getElementById('mcpa-login-submit');
  var loginStatus = document.getElementById('mcpa-login-status');

  var otpForm = document.getElementById('mcpa-otp-form');
  var otpInput = document.getElementById('mcpa-otp');
  var otpSubmit = document.getElementById('mcpa-otp-submit');
  var otpBack = document.getElementById('mcpa-otp-back');
  var otpStatus = document.getElementById('mcpa-otp-status');

  var allowRead = document.getElementById('mcpa-allow-read');
  var allowWrite = document.getElementById('mcpa-allow-write');
  var allowWriteDesc = document.getElementById('mcpa-allow-write-desc');
  var denyBtn = document.getElementById('mcpa-deny');
  var consentStatus = document.getElementById('mcpa-consent-status');

  var noPermissionCancel = document.getElementById('mcpa-no-permission-cancel');
  var loginCancel = document.getElementById('mcpa-login-cancel');
  var otpCancel = document.getElementById('mcpa-otp-cancel');
  var noPermissionStatus = document.getElementById('mcpa-no-permission-status');

  var STATE_ANNOUNCEMENTS = {
    loading: 'Checking the connection request.',
    expired: 'This connection request has expired.',
    login: 'Sign in to continue.',
    otp: 'We emailed you a verification code.',
    'no-permission': 'The AI connector is not turned on for your permission group.',
    consent: 'Choose what the AI app may do.',
    done: 'Done. You can close this tab.'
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
    var focusTarget = null;
    if (state === 'login') focusTarget = emailInput;
    else if (state === 'otp') focusTarget = otpInput;
    else focusTarget = heading;
    if (focusTarget) focusTarget.focus();
    announce(message || STATE_ANNOUNCEMENTS[state] || '');
  }

  function setStatus(el, message, kind) {
    el.textContent = message;
    el.classList.remove('is-error', 'is-success');
    el.classList.add('is-visible', kind === 'success' ? 'is-success' : 'is-error');
  }

  function clearStatus(el) {
    el.textContent = '';
    el.classList.remove('is-visible', 'is-error', 'is-success');
  }

  function setInvalid(inputs, invalid) {
    inputs.forEach(function (input) {
      if (invalid) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    });
  }

  function setText(selector, text) {
    Array.prototype.forEach.call(document.querySelectorAll(selector), function (el) {
      el.textContent = text;
    });
  }

  function parseJson(res) {
    return res.text().then(function (text) {
      var data = {};
      try { data = text ? JSON.parse(text) : {}; } catch (e) { data = {}; }
      return { status: res.status, data: data };
    });
  }

  function post(path, body) {
    return fetch(OAUTH + path, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(parseJson);
  }

  function showExpired(message) {
    if (expiryTimer) window.clearTimeout(expiryTimer);
    var el = document.getElementById('mcpa-expired-message');
    if (message) el.textContent = message;
    showState('expired');
  }

  function handleCommonFailure(result) {
    if (result.status === 404) {
      showExpired();
      return true;
    }
    if (result.status === 503) {
      showExpired('The AI connector is turned off for this site. Ask an administrator to turn it on.');
      return true;
    }
    return false;
  }

  function scheduleExpiry(expiresAt) {
    if (expiryTimer) window.clearTimeout(expiryTimer);
    var ms = new Date(expiresAt).getTime() - Date.now();
    if (!isFinite(ms)) return;
    expiryTimer = window.setTimeout(function () { showExpired(); }, Math.max(ms, 0));
  }

  function canAskForWrite() {
    return !request.scopes.length || request.scopes.indexOf('admin.write') !== -1;
  }

  function showSignedIn(signedIn) {
    setText('.mcpa-admin-name', signedIn.name);
    setText('.mcpa-admin-email', signedIn.email);
    document.getElementById('mcpa-admin-group').textContent = signedIn.permissionGroup || 'None assigned';
    if (!signedIn.hasAiPermission) {
      showState('no-permission');
      return;
    }
    var write = canAskForWrite();
    allowWrite.hidden = !write;
    allowWriteDesc.hidden = !write;
    clearStatus(consentStatus);
    showState('consent');
  }

  function render() {
    setText('.mcpa-client-name', request.clientName);
    document.getElementById('mcpa-redirect-host').textContent = request.redirectHost;
    scheduleExpiry(request.expiresAt);
    if (request.signedIn) showSignedIn(request.signedIn);
    else showState('login');
  }

  function load() {
    if (!requestId) {
      showExpired('This page needs a connection request from your AI app. Start the connection again from the app.');
      return;
    }
    fetch(OAUTH + '/requests/' + encodeURIComponent(requestId), { credentials: 'include' })
      .then(parseJson)
      .then(function (result) {
        if (handleCommonFailure(result)) return;
        if (result.status !== 200) {
          showExpired('We could not load this connection request. Go back to your AI app and try again.');
          return;
        }
        request = result.data;
        render();
      })
      .catch(function () {
        showExpired('We could not reach the admin site. Check your connection and reload this page.');
      });
  }

  function durationInputs() {
    return Array.prototype.slice.call(document.querySelectorAll('input[name="mcpa-duration"]'));
  }

  function selectedDuration() {
    var checked = durationInputs().filter(function (input) { return input.checked; })[0];
    return checked ? checked.value : '1d';
  }

  function setChoicesDisabled(disabled) {
    [allowRead, allowWrite, denyBtn, noPermissionCancel, loginCancel, otpCancel].concat(durationInputs()).forEach(function (btn) {
      btn.disabled = disabled;
    });
  }

  function decide(decision, scopes, statusEl) {
    if (busy) return;
    busy = true;
    clearStatus(statusEl);
    setChoicesDisabled(true);
    var body = { requestId: requestId, decision: decision, scopes: scopes };
    if (decision === 'allow') body.duration = selectedDuration();
    post('/decision', body)
      .then(function (result) {
        if (result.status === 200 && result.data && result.data.redirect) {
          if (expiryTimer) window.clearTimeout(expiryTimer);
          var allowed = decision === 'allow';
          document.getElementById('mcpa-done-title').textContent = allowed ? 'Connected' : 'Request denied';
          document.getElementById('mcpa-done-message').textContent = allowed
            ? 'Sending you back to ' + request.redirectHost + '. You can close this tab.'
            : 'Nothing was shared. Sending you back to ' + request.redirectHost + '. You can close this tab.';
          showState('done', allowed ? 'Connected. You can close this tab.' : 'Request denied. You can close this tab.');
          window.location.assign(result.data.redirect);
          return;
        }
        busy = false;
        setChoicesDisabled(false);
        if (handleCommonFailure(result)) return;
        if (result.status === 401) {
          showState('login', 'Your sign-in has ended. Sign in again to continue.');
          return;
        }
        if (result.status === 403 && result.data && result.data.reason === 'missing_ai_permission') {
          showState('no-permission');
          return;
        }
        setStatus(statusEl, (result.data && result.data.error) || 'Something went wrong. Please try again.', 'error');
      })
      .catch(function () {
        busy = false;
        setChoicesDisabled(false);
        setStatus(statusEl, 'Something went wrong while saving your choice. Please try again.', 'error');
      });
  }

  loginForm.addEventListener('submit', function (event) {
    event.preventDefault();
    clearStatus(loginStatus);
    var email = emailInput.value.trim();
    var password = passwordInput.value;
    if (!email || !password) {
      setInvalid([emailInput, passwordInput].filter(function (i) { return !i.value.trim(); }), true);
      setStatus(loginStatus, 'Please enter both email and password.', 'error');
      return;
    }
    setInvalid([emailInput, passwordInput], false);
    var original = loginSubmit.textContent;
    loginSubmit.disabled = true;
    loginSubmit.textContent = 'Logging in…';
    post('/login', { requestId: requestId, email: email, password: password })
      .then(function (result) {
        if (result.status === 200 && result.data && result.data.otpRequired) {
          passwordInput.value = '';
          otpInput.value = '';
          clearStatus(otpStatus);
          showState('otp');
          return;
        }
        if (handleCommonFailure(result)) return;
        if (result.status === 401) setInvalid([emailInput, passwordInput], true);
        setStatus(loginStatus, (result.data && result.data.error) || 'Something went wrong. Please try again.', 'error');
      })
      .catch(function () {
        setStatus(loginStatus, 'Something went wrong while signing in. Please try again.', 'error');
      })
      .finally(function () {
        loginSubmit.disabled = false;
        loginSubmit.textContent = original;
      });
  });

  otpForm.addEventListener('submit', function (event) {
    event.preventDefault();
    clearStatus(otpStatus);
    var otp = otpInput.value.trim();
    if (!otp) {
      setInvalid([otpInput], true);
      setStatus(otpStatus, 'Please enter the verification code.', 'error');
      return;
    }
    setInvalid([otpInput], false);
    var original = otpSubmit.textContent;
    otpSubmit.disabled = true;
    otpSubmit.textContent = 'Verifying…';
    post('/verify-otp', { requestId: requestId, otp: otp })
      .then(function (result) {
        if (result.status === 200 && result.data && result.data.signedIn) {
          request.signedIn = result.data.signedIn;
          showSignedIn(result.data.signedIn);
          return;
        }
        if (handleCommonFailure(result)) return;
        if (result.status === 401) setInvalid([otpInput], true);
        setStatus(otpStatus, (result.data && result.data.error) || 'Something went wrong. Please try again.', 'error');
      })
      .catch(function () {
        setStatus(otpStatus, 'Something went wrong while verifying the code. Please try again.', 'error');
      })
      .finally(function () {
        otpSubmit.disabled = false;
        otpSubmit.textContent = original;
      });
  });

  otpBack.addEventListener('click', function () {
    clearStatus(loginStatus);
    showState('login');
  });

  allowRead.addEventListener('click', function () {
    decide('allow', ['admin.read'], consentStatus);
  });

  allowWrite.addEventListener('click', function () {
    decide('allow', ['admin.read', 'admin.write'], consentStatus);
  });

  denyBtn.addEventListener('click', function () {
    decide('deny', [], consentStatus);
  });

  noPermissionCancel.addEventListener('click', function () {
    decide('deny', [], noPermissionStatus);
  });

  loginCancel.addEventListener('click', function () {
    decide('deny', [], loginStatus);
  });

  otpCancel.addEventListener('click', function () {
    decide('deny', [], otpStatus);
  });

  load();
});
