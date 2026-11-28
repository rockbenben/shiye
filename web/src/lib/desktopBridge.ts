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

declare global {
  interface Window {
    shiyeDesktop?: ShiyeDesktopBridge;
  }
}

/** 仅 Electron 桌面端 preload 会注入该桥接对象；纯网页 / 移动端返回 null。 */
export function getDesktopBridge(): ShiyeDesktopBridge | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.shiyeDesktop;
  if (!bridge || typeof bridge.getLoginItem !== 'function' || typeof bridge.setLoginItem !== 'function') {
    return null;
  }
  return bridge;
}
