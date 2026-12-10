// Homepage "free first video": type a topic, get one real watermarked video, no signup and no card.
// Spec: docs/specs/02-free-first-video.md. Self-contained on purpose (does not touch app.js internals).
//
// Flow: GET /api/cast/welcome (is it on?) -> Turnstile -> POST /api/cast/welcome (one-time credit key)
//       -> POST /api/cast/prompt-to-podcast -> poll the job -> play the video.
// If the offer is off, capped or the API is unreachable the block hides or shows a buy prompt: it never breaks the page.
(function () {
  'use strict';

  var root = document.getElementById('welcome-hero');
  if (!root) return;

  var APP_STATE_KEY = 'cast-ui-state-v1'; // same key app.js uses, so the rest of the site sees the new credit key
  var JOB_KEY = 'cast-welcome-job-v1';
  var els = {
    form: root.querySelector('[data-welcome-form]'),
    topic: root.querySelector('[data-welcome-topic]'),
    submit: root.querySelector('[data-welcome-submit]'),
    examples: root.querySelectorAll('[data-welcome-example]'),
    note: root.querySelector('[data-welcome-note]'),
    captcha: root.querySelector('[data-welcome-captcha]'),
    progress: root.querySelector('[data-welcome-progress]'),
    progressText: root.querySelector('[data-welcome-progress-text]'),
    result: root.querySelector('[data-welcome-result]'),
    video: root.querySelector('[data-welcome-video]'),
    download: root.querySelector('[data-welcome-download]'),
    keyBox: root.querySelector('[data-welcome-key]'),
    keyText: root.querySelector('[data-welcome-key-text]'),
    keyCopy: root.querySelector('[data-welcome-key-copy]'),
    error: root.querySelector('[data-welcome-error]'),
    buy: root.querySelectorAll('[data-welcome-buy]'),
    capped: root.querySelector('[data-welcome-capped]'),
  };
  var offer = null;
  var busy = false;

  function show(el, on) { if (el) el.hidden = !on; }
  function setError(message) {
    if (!els.error) return;
    els.error.textContent = message || '';
    show(els.error, !!message);
  }
  function setProgress(text) {
    show(els.progress, !!text);
    if (els.progressText) els.progressText.textContent = text || '';
  }

  function api(url, options) {
    return fetch(url, options).then(function (response) {
      return response.json().catch(function () { return {}; }).then(function (data) {
        if (!response.ok) {
          var error = new Error(data.error || ('Request failed: ' + response.status));
          error.code = data.code || '';
          error.status = response.status;
          throw error;
        }
        return data;
      });
    });
  }

  function friendly(error) {
    var code = error && error.code;
    if (code === 'WELCOME_CAP') return 'All of today’s free videos are claimed. Come back tomorrow, or start with the $9 Starter pack.';
    if (code === 'WELCOME_ALREADY_CLAIMED') return 'A free first video was already claimed from this browser or network today.';
    if (code === 'CAPTCHA_FAILED') return 'We could not verify you are human. Please try again.';
    if (code === 'WELCOME_KEY_EXPIRED') return 'Your free first video has expired. Buy credits to keep making videos.';
    if (code === 'WELCOME_UNAVAILABLE' || code === 'WELCOME_DISABLED') return 'The free first video is not available right now.';
    return (error && error.message) || 'Something went wrong. Please try again.';
  }

  // ---- storage ----------------------------------------------------------

  function saveCreditKey(creditKey) {
    try {
      var raw = JSON.parse(localStorage.getItem(APP_STATE_KEY) || '{}');
      raw.creditKey = creditKey;
      raw.welcomeKey = creditKey; // the free video's key: app.js hides features it cannot use (your own clips)
      localStorage.setItem(APP_STATE_KEY, JSON.stringify(raw));
    } catch (_error) { /* storage unavailable: the key is still shown once on screen */ }
  }
  function readJob() {
    try { return JSON.parse(localStorage.getItem(JOB_KEY) || 'null'); } catch (_error) { return null; }
  }
  function writeJob(job) {
    try { localStorage.setItem(JOB_KEY, JSON.stringify(job)); } catch (_error) { /* ignore */ }
  }

  // ---- captcha ----------------------------------------------------------

  var turnstileReady = null;
  function loadTurnstile() {
    if (turnstileReady) return turnstileReady;
    turnstileReady = new Promise(function (resolve, reject) {
      if (window.turnstile) return resolve(window.turnstile);
      var script = document.createElement('script');
      script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
      script.async = true;
      script.onload = function () { resolve(window.turnstile); };
      script.onerror = function () { turnstileReady = null; reject(new Error('Could not load the verification check.')); };
      document.head.appendChild(script);
    });
    return turnstileReady;
  }

  function getCaptchaToken() {
    var siteKey = offer && offer.captcha && offer.captcha.siteKey;
    if (!siteKey) return Promise.resolve(''); // local development without Turnstile (the server decides if that is allowed)
    return loadTurnstile().then(function (turnstile) {
      return new Promise(function (resolve, reject) {
        show(els.captcha, true);
        els.captcha.innerHTML = '';
        turnstile.render(els.captcha, {
          sitekey: siteKey,
          appearance: 'interaction-only',
          callback: function (token) { show(els.captcha, false); resolve(token); },
          'error-callback': function () { show(els.captcha, false); reject(new Error('Verification failed. Please try again.')); },
          'timeout-callback': function () { show(els.captcha, false); reject(new Error('Verification timed out. Please try again.')); },
        });
      });
    });
  }

  // ---- job flow ---------------------------------------------------------

  function authHeaders(creditKey, extra) {
    return Object.assign({ authorization: 'Bearer ' + creditKey }, extra || {});
  }

  function sameOriginApiPath(url) {
    // artifact URLs come back absolute; only ever fetch them through this site's /api/ proxy
    try {
      var parsed = new URL(url, window.location.href);
      return parsed.pathname.indexOf('/api/') === 0 ? parsed.pathname + parsed.search : '';
    } catch (_error) { return ''; }
  }

  function wait(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

  var PHASES = {
    queued: 'In the queue…',
    running: 'Rendering your video…',
    script: 'Writing the script…',
    audio: 'Recording the voices…',
    video: 'Assembling the video…',
  };

  function pollJob(job) {
    var started = Date.now();
    function tick() {
      return api('/api/cast/jobs/' + encodeURIComponent(job.jobId), { headers: authHeaders(job.creditKey) }).then(function (status) {
        if (status.status === 'succeeded') return status;
        if (status.status === 'failed' || status.status === 'canceled') {
          var error = new Error('The render did not finish, and your free credits were returned. Please try again with a different topic.');
          error.code = 'RENDER_FAILED';
          throw error;
        }
        var minutes = Math.max(1, Math.round((Date.now() - started) / 60000));
        var phase = PHASES[status.progressPhase] || PHASES[status.status] || PHASES.running;
        setProgress(phase + ' This usually takes a few minutes' + (Date.now() - started > 120000 ? ' (' + minutes + ' min so far)' : '') + '.');
        return wait(4000).then(tick);
      });
    }
    return tick();
  }

  function showResult(job) {
    return api('/api/cast/jobs/' + encodeURIComponent(job.jobId) + '/artifacts', { headers: authHeaders(job.creditKey) }).then(function (data) {
      var artifacts = data.artifacts || [];
      var videoArtifact = artifacts.filter(function (a) { return a.artifactId === 'video'; })[0];
      var path = videoArtifact && sameOriginApiPath(videoArtifact.downloadUrl);
      if (!path) throw new Error('Your video is ready but its file is not available yet. Open it from your workspace.');
      return fetch(path, { headers: authHeaders(job.creditKey) }).then(function (response) {
        if (!response.ok) throw new Error('Could not load your video.');
        return response.blob();
      }).then(function (blob) {
        var url = URL.createObjectURL(blob);
        els.video.src = url;
        els.download.href = url;
        els.download.download = 'cast-first-video.mp4';
        setProgress('');
        show(els.form, false);
        show(els.result, true);
        els.keyText.textContent = job.creditKey;
        show(els.keyBox, true);
      });
    });
  }

  function run(job) {
    busy = true;
    els.submit.disabled = true;
    setError('');
    setProgress('Starting…');
    return pollJob(job).then(function () { return showResult(job); }).catch(function (error) {
      setProgress('');
      setError(friendly(error));
      if (error.code === 'RENDER_FAILED' || error.status === 401 || error.status === 403 || error.status === 404) { try { localStorage.removeItem(JOB_KEY); } catch (_e) { /* ignore */ } }
    }).then(function () {
      busy = false;
      els.submit.disabled = false;
    });
  }

  function start() {
    if (busy) return;
    var topic = (els.topic.value || '').trim();
    if (topic.length < 3) { setError('Tell us what the video should be about.'); return; }
    busy = true;
    els.submit.disabled = true;
    setError('');
    setProgress('Checking you are human…');
    var created;
    getCaptchaToken().then(function (captchaToken) {
      setProgress('Getting your free video ready…');
      return api('/api/cast/welcome', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ captchaToken: captchaToken }),
      });
    }).then(function (grant) {
      created = grant;
      saveCreditKey(grant.creditKey);
      setProgress('Writing the script…');
      return api('/api/cast/prompt-to-podcast', {
        method: 'POST',
        headers: authHeaders(grant.creditKey, { 'content-type': 'application/json', 'idempotency-key': 'welcome-' + Date.now() }),
        body: JSON.stringify({
          topic: topic.slice(0, 500),
          preset: 'transcript_short',
          options: { subtitleStyle: 'bold_mobile', generateThumbnail: true, brandEndCard: true },
        }),
      });
    }).then(function (result) {
      var job = { jobId: result.jobId, creditKey: created.creditKey };
      writeJob(job);
      busy = false;
      return run(job);
    }).catch(function (error) {
      busy = false;
      els.submit.disabled = false;
      setProgress('');
      setError(friendly(error));
      if (error.code === 'WELCOME_CAP') showCapped();
    });
  }

  function showCapped() {
    show(els.form, false);
    show(els.capped, true);
  }

  // ---- wiring -----------------------------------------------------------

  function wire() {
    els.form.addEventListener('submit', function (event) { event.preventDefault(); start(); });
    els.examples.forEach(function (button) {
      button.addEventListener('click', function () { els.topic.value = button.textContent.trim(); els.topic.focus(); });
    });
    els.buy.forEach(function (button) {
      button.addEventListener('click', function () {
        var cta = document.getElementById('hero-buy-starter');
        if (cta) cta.click();
      });
    });
    if (els.keyCopy) {
      els.keyCopy.addEventListener('click', function () {
        if (navigator.clipboard) navigator.clipboard.writeText(els.keyText.textContent).then(function () { els.keyCopy.textContent = 'Copied'; });
      });
    }
  }

  function init() {
    api('/api/cast/welcome').then(function (status) {
      offer = status;
      var resumable = readJob();
      if (resumable && resumable.jobId && resumable.creditKey) {
        // a visitor who refreshed mid-render: keep polling instead of offering a second grant
        show(root, true);
        wire();
        return run(resumable);
      }
      if (status.reason === 'cap_reached') { show(root, true); wire(); showCapped(); return null; }
      if (!status.available) return null; // off or misconfigured: the page looks exactly as before
      show(root, true);
      wire();
      return null;
    }).catch(function () { /* API unreachable: leave the block hidden */ });
  }

  init();
})();
