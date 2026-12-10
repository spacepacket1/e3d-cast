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

  // ---- footage link: several video clips, each with a label ------------------------------------------------
  // One link takes up to maxFiles clips. Each clip is sent with its own PUT (label in the query string) and
  // becomes its own upload. Text from the user is only ever put in the page with textContent.
  function startFootage(info) {
    var clipsBox = document.getElementById('clips');
    var clipInput = document.getElementById('clipfiles');
    var clipDrop = document.getElementById('clipdrop');
    var list = document.getElementById('cliplist');
    var go = document.getElementById('clipgo');
    var summary = document.getElementById('clipsummary');
    var hint = document.getElementById('cliphint');
    var perFile = info.maxBytes || 0;
    var serverRemaining = typeof info.remainingFiles === 'number' ? info.remainingFiles : (info.maxFiles || 10);
    var added = (info.clips || []).length;
    var rows = [];
    var sending = false;

    document.querySelector('h1').textContent = 'Add your video clips';
    document.title = 'Add your video clips to Cast';
    var fine = document.getElementById('fineprint');
    if (fine) fine.textContent = 'This link stays open for 30 minutes after it was created. Your clips are converted for your video and deleted within 24 hours. They are never sent to an AI provider.';
    intro.textContent = 'Add up to ' + (info.maxFiles || 10) + ' clips (mp4, mov or webm; each up to ' + mb(perFile) + ' and ' + (info.maxSeconds || 60) + ' seconds). Give each one a short label, like "muscle-up", so Cast can match it to your script.';
    clipsBox.classList.remove('hidden');
    refreshSummary();

    function pendingCount() {
      return rows.filter(function (r) { return !r.dropped && (r.state === 'new' || r.state === 'sending' || r.state === 'error'); }).length;
    }
    function refreshSummary() {
      var open = serverRemaining - pendingCount();
      summary.textContent = added + ' clip' + (added === 1 ? '' : 's') + ' added' + (open > 0 ? ', room for ' + open + ' more.' : '. This link is full.');
      go.classList.toggle('hidden', !rows.some(function (r) { return r.state === 'new' || r.state === 'error'; }));
      go.disabled = sending;
      hint.textContent = open > 0 ? 'or click to choose them (mp4, mov or webm)' : 'This link is full.';
    }

    function addFiles(files) {
      Array.prototype.slice.call(files || []).forEach(function (file) {
        if (pendingCount() >= serverRemaining) return;
        var row = { file: file, state: 'new' };
        var li = document.createElement('li');
        li.className = 'clip-row';
        var name = document.createElement('div');
        name.className = 'name';
        name.textContent = file.name;
        var label = document.createElement('input');
        label.type = 'text';
        label.maxLength = 60;
        label.setAttribute('aria-label', 'Label for ' + file.name);
        label.value = file.name.replace(/\.[^.]*$/, '').slice(0, 60);
        var state = document.createElement('div');
        state.className = 'state';
        li.appendChild(name); li.appendChild(label); li.appendChild(state);
        list.appendChild(li);
        row.label = label; row.stateEl = state;
        if (perFile && file.size > perFile) { setState(row, 'error', 'That clip is ' + Math.ceil(file.size / 1048576) + ' MB. The limit is ' + mb(perFile) + ' per clip.'); row.dropped = true; }
        rows.push(row);
      });
      refreshSummary();
    }
    function setState(row, state, text) {
      row.state = state;
      row.stateEl.textContent = text || '';
      row.stateEl.className = 'state' + (state === 'error' ? ' error' : state === 'ready' ? ' ok' : '');
      if (state === 'ready') row.label.disabled = true;
    }
    function sendOne(row) {
      return new Promise(function (resolve) {
        if (row.dropped) return resolve();
        setState(row, 'sending', 'Uploading…');
        var xhr = new XMLHttpRequest();
        xhr.open('PUT', '/ui-api/uploads/' + match[1] + '?label=' + encodeURIComponent(row.label.value.trim().slice(0, 60)));
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = function (event) {
          if (event.lengthComputable) row.stateEl.textContent = 'Uploading… ' + Math.round((event.loaded / event.total) * 100) + '%' + (event.loaded === event.total ? ' (processing)' : '');
        };
        xhr.onload = function () {
          var body = {};
          try { body = JSON.parse(xhr.responseText); } catch (e) { /* not JSON */ }
          if (xhr.status === 201) {
            added = typeof body.clipCount === 'number' ? body.clipCount : added + 1;
            if (typeof body.remainingFiles === 'number') serverRemaining = body.remainingFiles; else serverRemaining -= 1;
            setState(row, 'ready', 'Added (' + Math.round(body.durationSeconds || 0) + ' s).');
          } else {
            setState(row, 'error', body.error || 'The upload failed (' + xhr.status + ').');
            if (xhr.status === 409 || xhr.status === 410 || xhr.status === 404) row.dropped = true;
          }
          resolve();
        };
        xhr.onerror = function () { setState(row, 'error', 'The connection dropped. Try again.'); resolve(); };
        xhr.send(row.file);
      });
    }
    function sendAll() {
      if (sending) return;
      sending = true;
      refreshSummary();
      var queue = rows.filter(function (r) { return (r.state === 'new' || r.state === 'error') && !r.dropped; });
      queue.reduce(function (p, row) { return p.then(function () { return sendOne(row); }); }, Promise.resolve()).then(function () {
        sending = false;
        refreshSummary();
        if (rows.some(function (r) { return r.state === 'ready'; }) && !rows.some(function (r) { return r.state === 'new' || (r.state === 'error' && !r.dropped); })) {
          say('Done. You can close this tab and tell your assistant the clips are ready.', 'ok');
        }
      });
    }
    clipInput.addEventListener('change', function () { addFiles(clipInput.files); clipInput.value = ''; });
    go.addEventListener('click', sendAll);
    ['dragenter', 'dragover'].forEach(function (name) { clipDrop.addEventListener(name, function (event) { event.preventDefault(); clipDrop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (name) { clipDrop.addEventListener(name, function (event) { event.preventDefault(); clipDrop.classList.remove('over'); }); });
    clipDrop.addEventListener('drop', function (event) { addFiles(event.dataTransfer && event.dataTransfer.files); });
    clipDrop.addEventListener('keydown', function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); clipInput.click(); } });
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
      if (info.kind === 'footage') return startFootage(info);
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
