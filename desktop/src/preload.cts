import { contextBridge, ipcRenderer } from 'electron';

export interface LoginItemStatus {
  supported: boolean;
  enabled: boolean;
  reason?: string;
}

export interface ShiyeDesktopBridge {
  getLoginItem: () => Promise<LoginItemStatus>;
  setLoginItem: (enabled: boolean) => Promise<LoginItemStatus>;
  onLoginItemChange: (listener: (status: LoginItemStatus) => void) => () => void;
}

const bridge: ShiyeDesktopBridge = {
  getLoginItem: () => ipcRenderer.invoke('desktop:login-item:get') as Promise<LoginItemStatus>,
  setLoginItem: (enabled: boolean) => ipcRenderer.invoke('desktop:login-item:set', enabled) as Promise<LoginItemStatus>,
  onLoginItemChange: (listener) => {
    const wrapped = (_event: unknown, status: LoginItemStatus) => listener(status);
    ipcRenderer.on('desktop:login-item-changed', wrapped);
    return () => {
      ipcRenderer.removeListener('desktop:login-item-changed', wrapped);
    };
  },
};

contextBridge.exposeInMainWorld('shiyeDesktop', bridge);
