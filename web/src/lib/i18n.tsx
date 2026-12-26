import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { m } from "../paraglide/messages";
import { getLocale, type Locale, setLocale } from "../paraglide/runtime";

interface I18nContextValue {
  locale: Locale;
  changeLocale: (next: Locale) => void;
}

const I18nContext = createContext<I18nContextValue>({
  locale: "zh-CN",
  changeLocale: () => {},
});

export function I18nProvider({ children }: { children: React.ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => getLocale());

  const changeLocale = useCallback((next: Locale) => {
    setLocale(next, { reload: false });
    setLocaleState(next);
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
    document.title = m.app_name();
  }, [locale]);

  return (
    <I18nContext.Provider value={{ locale, changeLocale }}>
      <div key={locale} className="contents">
        {children}
      </div>
    </I18nContext.Provider>
  );
}

export function useI18n(): I18nContextValue {
  return useContext(I18nContext);
}
