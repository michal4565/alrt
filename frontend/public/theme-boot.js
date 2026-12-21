// Applies the saved colour theme before the first paint so the page never flashes the wrong theme.
(function () {
  var pref = 'dark';
  try {
    pref = localStorage.getItem('orion-pulse.theme') || 'dark';
  } catch (e) {}
  var dark = pref === 'dark' || (pref !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
