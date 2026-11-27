import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';
import { ConfigProvider } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { boardLocalTheme, darkBoardLocalTheme, darkTheme, theme } from './theme.js';

const DarkScheme = createContext(false);
const QUERY = '(prefers-color-scheme: dark)';

function subscribe(onChange: () => void): () => void {
  const media = window.matchMedia(QUERY);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

function systemIsDark(): boolean {
  return window.matchMedia(QUERY).matches;
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const dark = useSyncExternalStore(subscribe, systemIsDark);
  return (
    <DarkScheme.Provider value={dark}>
      <ConfigProvider locale={zhCN} theme={dark ? darkTheme : theme} button={{ autoInsertSpace: false }}>
        {children}
      </ConfigProvider>
    </DarkScheme.Provider>
  );
}

export function BoardConfigProvider({ children }: { children: ReactNode }) {
  const dark = useContext(DarkScheme);
  return <ConfigProvider theme={dark ? darkBoardLocalTheme : boardLocalTheme}>{children}</ConfigProvider>;
}
