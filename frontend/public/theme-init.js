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
})();
