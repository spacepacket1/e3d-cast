/* Cast session helper: the one place that knows whether this browser has a
   credit key. Used by the nav status pill on every page and by account.html.
   The key lives inside the workspace's shared localStorage blob, so every
   write here merges into that blob instead of replacing it. */
(function () {
  'use strict';

  var STORAGE_KEY = 'cast-ui-state-v1';
  var BALANCE_CACHE_KEY = 'cast-balance-cache-v1';
  var CACHE_MS = 60 * 1000;
  var KEY_PATTERN = /^e3d_cast_pay_[0-9a-f]{32,}$/i;

  function readState() {
    try {
      return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
    } catch (_error) {
      return {};
    }
  }

  function writeKey(key) {
    var state = readState();
    if (key) state.creditKey = key;
    else delete state.creditKey;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    try { sessionStorage.removeItem(BALANCE_CACHE_KEY); } catch (_error) { /* ignore */ }
    window.dispatchEvent(new CustomEvent('cast-session-change'));
  }

  function getKey() {
    return readState().creditKey || '';
  }

  function maskKey(key) {
    if (!key) return '';
    return key.slice(0, 14) + '…' + key.slice(-4);
  }

  // Resolves to { ok, credits, kind } where kind is one of:
  // 'ok' | 'none' | 'invalid' | 'error'. Never throws.
  function fetchBalance(key, options) {
    var force = options && options.force;
    if (!key) return Promise.resolve({ ok: false, kind: 'none' });
    if (!force) {
      try {
        var cached = JSON.parse(sessionStorage.getItem(BALANCE_CACHE_KEY) || 'null');
        if (cached && cached.key === key && Date.now() - cached.at < CACHE_MS) {
          return Promise.resolve({ ok: true, kind: 'ok', credits: cached.credits, detail: cached.detail });
        }
      } catch (_error) { /* ignore */ }
    }
    return fetch('/api/payments/credits/balance?product=cast', {
      headers: { authorization: 'Bearer ' + key },
    }).then(function (response) {
      if (response.status === 404 || response.status === 401 || response.status === 403) {
        return { ok: false, kind: 'invalid' };
      }
      if (!response.ok) return { ok: false, kind: 'error' };
      return response.json().then(function (data) {
        try {
          sessionStorage.setItem(BALANCE_CACHE_KEY, JSON.stringify({ key: key, at: Date.now(), credits: data.credits, detail: data }));
        } catch (_error) { /* ignore */ }
        return { ok: true, kind: 'ok', credits: data.credits, detail: data };
      });
    }).catch(function () {
      return { ok: false, kind: 'error' };
    });
  }

  window.CastSession = {
    KEY_PATTERN: KEY_PATTERN,
    getKey: getKey,
    setKey: writeKey,
    clearKey: function () { writeKey(''); },
    maskKey: maskKey,
    fetchBalance: fetchBalance,
  };

  // ---- Nav status pill -------------------------------------------------
  function formatCredits(n) {
    return Number(n).toLocaleString();
  }

  function mountPill() {
    var host = document.querySelector('.topbar-actions');
    if (!host || host.querySelector('.session-pill')) return null;
    var pill = document.createElement('a');
    pill.className = 'session-pill';
    pill.href = '/account.html';
    pill.innerHTML = '<span class="session-dot" aria-hidden="true"></span><span class="session-label"></span>';
    host.insertBefore(pill, host.firstChild);
    return pill;
  }

  function setPill(pill, state, label, title) {
    pill.dataset.state = state;
    pill.querySelector('.session-label').textContent = label;
    pill.title = title;
    pill.setAttribute('aria-label', title);
  }

  function renderPill(pill) {
    var key = getKey();
    if (!key) {
      setPill(pill, 'out', 'Not signed in', 'No credit key on this device. Open the account page to add one.');
      return;
    }
    setPill(pill, 'loading', 'Signed in', 'Signed in with a credit key. Checking balance…');
    fetchBalance(key).then(function (result) {
      if (getKey() !== key) return; // key changed while the request was in flight
      if (result.kind === 'ok') {
        setPill(pill, 'in', formatCredits(result.credits) + ' credits', 'Signed in with a credit key. Open the account page.');
      } else if (result.kind === 'invalid') {
        setPill(pill, 'bad', 'Key not recognized', 'The saved credit key was not recognized. Open the account page to fix it.');
      } else {
        setPill(pill, 'warn', 'Signed in', 'Signed in, but the balance could not be loaded right now.');
      }
    });
  }

  function init() {
    var pill = mountPill();
    if (!pill) return;
    var last = getKey();
    renderPill(pill);
    window.addEventListener('cast-session-change', function () { last = getKey(); renderPill(pill); });
    window.addEventListener('storage', function (event) {
      if (event.key === STORAGE_KEY) { last = getKey(); renderPill(pill); }
    });
    // The workspace saves a freshly purchased key from the same tab, which
    // fires no event, so notice it cheaply.
    setInterval(function () {
      var now = getKey();
      if (now !== last) { last = now; renderPill(pill); }
    }, 1500);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
