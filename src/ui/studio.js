/* Cast Studio: one section at a time. The left panel (a step bar on narrow screens) picks which section is
   shown; the sticky bottom bar keeps the latest quote price and the Create video button in view. The creation
   logic itself (quote, jobs, payments) lives in app.js, which calls CastStudio.show() to bring a section forward. */
(function () {
  'use strict';

  var SECTIONS = ['input', 'visuals', 'style', 'review', 'videos', 'credits'];
  var buttons = Array.prototype.slice.call(document.querySelectorAll('.studio-step[data-section]'));
  var panels = Array.prototype.slice.call(document.querySelectorAll('[data-section-panel]'));
  var current = '';

  function show(id, options) {
    if (SECTIONS.indexOf(id) === -1) id = 'input';
    var userAction = !!(options && options.focus);
    current = id;
    panels.forEach(function (panel) { panel.hidden = panel.dataset.sectionPanel !== id; });
    buttons.forEach(function (button) {
      if (button.dataset.section === id) button.setAttribute('aria-current', 'step');
      else button.removeAttribute('aria-current');
    });
    var active = buttons.filter(function (button) { return button.dataset.section === id; })[0];
    if (active && active.scrollIntoView) active.scrollIntoView({ block: 'nearest', inline: 'center' });
    try { history.replaceState(null, '', location.pathname + location.search + '#' + id); } catch (_error) { /* ignore */ }
    window.dispatchEvent(new CustomEvent('cast:section', { detail: { section: id } }));
    window.scrollTo(0, 0);
    if (userAction) {
      var heading = document.querySelector('[data-section-panel="' + id + '"] h1');
      if (heading) { heading.setAttribute('tabindex', '-1'); heading.focus({ preventScroll: true }); }
    }
  }

  window.CastStudio = { show: function (id) { show(id, { focus: true }); }, current: function () { return current; } };

  buttons.forEach(function (button) {
    button.addEventListener('click', function () { show(button.dataset.section, { focus: true }); });
  });
  document.addEventListener('click', function (event) {
    var target = event.target.closest ? event.target.closest('[data-go-section]') : null;
    if (target) show(target.dataset.goSection, { focus: true });
  });

  // The summary bar mirrors the latest quote (app.js fires cast:render after every render).
  var price = document.getElementById('summary-price');
  window.addEventListener('cast:render', function (event) {
    var quote = event.detail && event.detail.quote;
    if (!price) return;
    price.textContent = quote && quote.estimatedCredits != null
      ? Number(quote.estimatedCredits).toLocaleString() + ' credits'
      : 'No quote yet';
  });

  var params = new URLSearchParams(location.search);
  var initial = params.get('section') || location.hash.replace('#', '');
  show(SECTIONS.indexOf(initial) === -1 ? (params.has('stripe_session_id') || params.has('stripe_cancelled') ? 'credits' : 'input') : initial, {});
})();
