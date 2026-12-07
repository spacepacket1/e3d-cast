'use strict';

// Upload page for a one-time link (/u/<token>). The token is read from this page's own address and
// is only ever sent to this origin's /ui-api/uploads/<token>.
(function () {
  var match = /^\/u\/([A-Za-z0-9_-]{43})$/.exec(window.location.pathname);
  var intro = document.getElementById('intro');
  var drop = document.getElementById('drop');
  var input = document.getElementById('file');
  var bar = document.getElementById('bar');
  var fill = document.getElementById('fill');
  var msg = document.getElementById('msg');
  var maxBytes = 0;
  var busy = false;

  function say(text, kind) {
    msg.textContent = text;
    msg.className = 'msg' + (kind ? ' ' + kind : '');
  }
  function lock(reason) {
    drop.setAttribute('aria-disabled', 'true');
    input.disabled = true;
    drop.classList.add('hidden');
    if (reason) intro.textContent = reason;
  }
  function mb(bytes) { return Math.floor(bytes / 1048576) + ' MB'; }

  function start(file) {
    if (busy || !file) return;
    if (maxBytes && file.size > maxBytes) return say('That file is ' + Math.ceil(file.size / 1048576) + ' MB. The limit is ' + mb(maxBytes) + '.', 'error');
    busy = true;
    say('Uploading ' + file.name + '…');
    bar.classList.remove('hidden');
    fill.style.width = '0%';
    var xhr = new XMLHttpRequest();
    xhr.open('PUT', '/ui-api/uploads/' + match[1]);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = function (event) {
      if (event.lengthComputable) {
        var pct = Math.round((event.loaded / event.total) * 100);
        fill.style.width = pct + '%';
        bar.setAttribute('aria-valuenow', String(pct));
      }
    };
    xhr.onload = function () {
      busy = false;
      var body = {};
      try { body = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
      if (xhr.status === 201) {
        fill.style.width = '100%';
        lock('Done.');
        say('Uploaded. You can close this tab and tell your assistant it is ready.', 'ok');
        return;
      }
      bar.classList.add('hidden');
      say(body.error || 'The upload failed (' + xhr.status + ').', 'error');
      if (xhr.status === 409 || xhr.status === 410 || xhr.status === 404) lock('This link can no longer be used.');
    };
    xhr.onerror = function () {
      busy = false;
      bar.classList.add('hidden');
      say('The connection dropped. Try again.', 'error');
    };
    xhr.send(file);
  }

  if (!match) {
    lock('This upload link is not valid.');
    return;
  }
  fetch('/ui-api/uploads/' + match[1], { cache: 'no-store', referrerPolicy: 'no-referrer' })
    .then(function (response) { return response.json().then(function (body) { return { status: response.status, body: body }; }); })
    .then(function (result) {
      var info = result.body;
      if (result.status !== 200) return lock(info && info.error ? info.error : 'This upload link is not valid.');
      if (info.state === 'ready') return lock('A file was already uploaded with this link. Tell your assistant it is ready.');
      if (info.state === 'expired') return lock('This link has expired. Ask your assistant for a new one.');
      maxBytes = info.maxBytes || 0;
      intro.textContent = info.fileName && info.fileName !== 'audio'
        ? 'Your assistant is expecting: ' + info.fileName + ' (up to ' + mb(maxBytes) + ').'
        : 'Choose the audio file for your Cast video (up to ' + mb(maxBytes) + ').';
      drop.classList.remove('hidden');
      if (info.lastError) say('The last file was not accepted: ' + info.lastError + ' Try another file.', 'error');
    })
    .catch(function () { lock('Could not reach Cast. Reload the page to try again.'); });

  input.addEventListener('change', function () { start(input.files && input.files[0]); input.value = ''; });
  ['dragenter', 'dragover'].forEach(function (name) {
    drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (name) {
    drop.addEventListener(name, function (event) { event.preventDefault(); drop.classList.remove('over'); });
  });
  drop.addEventListener('drop', function (event) { start(event.dataTransfer && event.dataTransfer.files[0]); });
  drop.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); input.click(); } });
})();
