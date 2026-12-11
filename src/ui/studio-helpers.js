/* Small pure helpers shared by app.js (browser) and the node tests. No DOM access in here. */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.CastHelpers = api;
}(typeof window !== 'undefined' ? window : globalThis, function () {
  'use strict';

  // Example copy that used to be pre-filled into the Input boxes. Submitting it by accident produced a video
  // about wormholes instead of the user's own script, so it is now placeholder-only and cleared from old saved state.
  var OLD_DEFAULT_TOPIC = 'Interview a time traveller about wormhole physics';
  var OLD_DEFAULT_CARD = 'Jamie is turning 30 and loves hiking, board games, and terrible puns.';
  var OLD_DEFAULT_TRANSCRIPT = 'Title: Time Tunnel\nHost: Welcome Time Traveller. Tell us your story.\nGuest: There I was, speeding through a wormhole, tumbling, and turning along the way.\nHost: It must have been scary. How long did it last?\nGuest: It felt like an eternity, but it really only lasted for a couple of seconds.\nHost: Do you remember any details?';

  function norm(text) { return String(text == null ? '' : text).replace(/\r\n/g, '\n').trim(); }

  function isOldDefaultTopic(text) { return norm(text) === OLD_DEFAULT_TOPIC; }

  // Clears any pre-filled example copy a saved state still carries. Returns the same object.
  function clearOldDefaults(saved) {
    if (!saved || typeof saved !== 'object') return saved;
    if (norm(saved.promptTopic) === OLD_DEFAULT_TOPIC) saved.promptTopic = '';
    if (norm(saved.cardTopic) === OLD_DEFAULT_CARD) saved.cardTopic = '';
    if (norm(saved.transcriptText) === OLD_DEFAULT_TRANSCRIPT) saved.transcriptText = '';
    return saved;
  }

  function looksLikeScript(text) {
    var value = String(text == null ? '' : text).trim();
    return value.length > 200 || value.indexOf('\n') !== -1;
  }

  // True when the user has script-like text somewhere but the mode would make AI write something else.
  function hasScriptButAiMode(state) {
    if (!state || state.mode !== 'prompt') return false;
    return norm(state.transcriptText).length > 0 || looksLikeScript(state.description);
  }

  // Extra confirm before Create video, only for the combination that caused the wormhole incident.
  function needsAiConfirm(state) {
    if (!state || state.mode !== 'prompt') return false;
    return isOldDefaultTopic(state.promptTopic) || norm(state.transcriptText).length > 0;
  }

  function clip(text, max) {
    var value = norm(text).replace(/\s+/g, ' ');
    return value.length > max ? value.slice(0, max) + '…' : value;
  }

  function wordCount(text) { var v = norm(text); return v ? v.split(/\s+/).length : 0; }

  // Plain-language lines for "What will be made". Returns { input, background, clips } (clips may be '').
  function describeWhatWillBeMade(state) {
    var input;
    if (state.mode === 'prompt') {
      input = norm(state.promptTopic) ? 'AI will write a script about: "' + clip(state.promptTopic, 120) + '"' : 'AI will write a script, but no topic is entered yet.';
    } else if (state.mode === 'transcript') {
      input = norm(state.transcriptText) ? 'Using your script (' + wordCount(state.transcriptText) + ' words): "' + clip(state.transcriptText, 80) + '"' : 'Using your script, but nothing is pasted yet.';
    } else if (state.mode === 'audio') {
      var name = state.audioSource === 'url' ? norm(state.sourceUrl) : (state.upload && (state.upload.fileName || state.upload.uploadId)) || '';
      input = 'Using your audio: ' + (name || 'none chosen yet');
    } else if (state.mode === 'card') {
      input = norm(state.cardTopic) ? 'Card about: "' + clip(state.cardTopic, 120) + '"' : 'Card, but nothing is described yet.';
    } else {
      input = '';
    }
    var clips = Array.isArray(state.clips) ? state.clips : [];
    var usingClips = state.backdrop === 'clips' && clips.length > 0;
    var background;
    if (usingClips) background = 'Background: your ' + clips.length + ' clip' + (clips.length === 1 ? '' : 's');
    else if (state.backdrop === 'stock') background = 'Background: stock footage';
    else if (state.backdrop === 'nasa') background = 'Background: NASA space images';
    else background = 'Background: automatic';
    var clipLine = '';
    if (usingClips) {
      clipLine = 'Clips: ' + clips.map(function (c, i) { return norm(c.label) || ('unnamed clip ' + (i + 1)); }).join(', ');
    }
    return { input: input, background: background, clips: clipLine };
  }

  function sameFile(a, b, withModified) {
    if (!a || !b) return false;
    var an = a.name || a.fileName, bn = b.name || b.fileName;
    if (an !== bn || a.size !== b.size) return false;
    return withModified ? a.lastModified === b.lastModified : true;
  }

  // existingClips: already-uploaded records ({fileName, size, lastModified}); queue: pending items ({file}).
  function isDuplicateFile(file, existingClips, queue) {
    var added = (existingClips || []).some(function (c) { return sameFile(file, c, true); });
    if (added) return true;
    return (queue || []).some(function (item) { return item && item.status !== 'error' && sameFile(file, item.file, false); });
  }

  return { OLD_DEFAULT_TOPIC: OLD_DEFAULT_TOPIC, OLD_DEFAULT_CARD: OLD_DEFAULT_CARD, OLD_DEFAULT_TRANSCRIPT: OLD_DEFAULT_TRANSCRIPT,
    isOldDefaultTopic: isOldDefaultTopic, clearOldDefaults: clearOldDefaults, looksLikeScript: looksLikeScript,
    hasScriptButAiMode: hasScriptButAiMode, needsAiConfirm: needsAiConfirm, describeWhatWillBeMade: describeWhatWillBeMade,
    isDuplicateFile: isDuplicateFile, wordCount: wordCount };
}));
