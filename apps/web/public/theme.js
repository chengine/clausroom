// Applies the saved or system theme before first paint, so there is no flash.
// Names saved by earlier versions map onto light and dark (see src/theme.ts).
(function () {
  var saved = null;
  try {
    saved = window.localStorage.getItem('clausroom.theme');
  } catch (e) {
    /* storage unavailable: follow the system */
  }
  var theme = { light: 'light', academic: 'light', dark: 'dark', coral: 'dark', blueprint: 'dark' }[saved];
  if (!theme) {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  document.documentElement.dataset.theme = theme;
})();
