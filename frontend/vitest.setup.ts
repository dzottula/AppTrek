import '@testing-library/jest-dom';
import { configure } from '@testing-library/dom';

// Each screen is rendered inside real providers (i18n, theme, SSE), so under
// parallel workers a cold render can exceed the 1s default and assertions fail
// intermittently. Give the async helpers room instead of loosening the checks.
configure({ asyncUtilTimeout: 5000 });
