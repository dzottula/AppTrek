import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ru, type TranslationKey } from './ru';
import { en } from './en';

export type Language = 'ru' | 'en';
export type { TranslationKey };

const dictionaries: Record<Language, Record<TranslationKey, string>> = { ru, en };
const STORAGE_KEY = 'apptrek.lang';

interface I18nContextValue {
  lang: Language;
  setLang: (lang: Language) => void;
  toggleLang: () => void;
  t: (key: TranslationKey) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

function readInitialLang(): Language {
  try {
    const stored = localStorage.getItem(STORAGE_KEY);
    if (stored === 'ru' || stored === 'en') {
      return stored;
    }
  } catch {
    // localStorage may be unavailable; fall back to the default.
  }
  return 'ru';
}

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Language>(readInitialLang);

  useEffect(() => {
    document.documentElement.lang = lang;
    try {
      localStorage.setItem(STORAGE_KEY, lang);
    } catch {
      // Persisting the choice is best-effort.
    }
  }, [lang]);

  const toggleLang = useCallback(() => {
    setLang((current) => (current === 'ru' ? 'en' : 'ru'));
  }, []);

  const value = useMemo<I18nContextValue>(
    () => ({
      lang,
      setLang,
      toggleLang,
      t: (key: TranslationKey) => dictionaries[lang][key],
    }),
    [lang, toggleLang],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const context = useContext(I18nContext);
  if (!context) {
    throw new Error('useI18n must be used within an I18nProvider');
  }
  return context;
}

export function useT(): (key: TranslationKey) => string {
  return useI18n().t;
}
