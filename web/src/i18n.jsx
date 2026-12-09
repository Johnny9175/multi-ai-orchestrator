import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { vi, en } from './i18n-dict.js';

const LANG_KEY = 'mao.lang';
const DICTS = { vi, en };
const LOCALES = { vi: 'vi-VN', en: 'en-US' };

function readInitialLang() {
  try {
    const v = window.localStorage.getItem(LANG_KEY);
    return v === 'vi' || v === 'en' ? v : 'vi';
  } catch {
    return 'vi';
  }
}

function translate(lang, key, params) {
  const own = (dict) => (Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined);
  let text = own(DICTS[lang]);
  if (text === undefined) text = own(en);
  if (text === undefined) text = own(vi);
  if (text === undefined) return key;
  if (!params) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match,
  );
}

const I18nContext = createContext({
  lang: 'vi',
  setLang: () => {},
  t: (key, params) => translate('vi', key, params),
  locale: LOCALES.vi,
});

export function I18nProvider({ children }) {
  const [lang, setLangState] = useState(readInitialLang);

  useEffect(() => {
    try {
      window.localStorage.setItem(LANG_KEY, lang);
    } catch {
      // ignore storage errors
    }
    document.documentElement.lang = lang;
  }, [lang]);

  const setLang = useCallback((next) => {
    setLangState(next === 'en' ? 'en' : 'vi');
  }, []);

  const t = useCallback((key, params) => translate(lang, key, params), [lang]);

  const value = useMemo(() => ({ lang, setLang, t, locale: LOCALES[lang] }), [lang, setLang, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  return useContext(I18nContext);
}
