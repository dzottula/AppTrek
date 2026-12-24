// AppTrek: ранняя установка темы до монтирования React (ТЗ UX-01 §4.5).
// Без inline-скриптов: подключается как внешний файл из index.html,
// поэтому CSP не ослабляется. Повторяет логику ThemeProvider: ключ
// «apptrek.theme», по умолчанию — Observatory (dark).
(function () {
  try {
    var stored = localStorage.getItem('apptrek.theme');
    document.documentElement.setAttribute(
      'data-theme',
      stored === 'light' || stored === 'dark' ? stored : 'dark',
    );
  } catch (error) {
    document.documentElement.setAttribute('data-theme', 'dark');
  }

  // Favicon следует за темой (UX-BRAND-01): ThemeProvider позже переключает
  // data-theme на <html>, поэтому достаточно следить за этим атрибутом.
  function syncFavicon() {
    var link = document.getElementById('app-favicon');
    if (!link) {
      return;
    }
    var theme = document.documentElement.getAttribute('data-theme');
    link.setAttribute(
      'href',
      theme === 'light'
        ? '/brand/favicon-light.svg'
        : '/brand/favicon-dark.svg',
    );
  }

  syncFavicon();

  if (typeof MutationObserver === 'function') {
    new MutationObserver(syncFavicon).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
  }
})();
