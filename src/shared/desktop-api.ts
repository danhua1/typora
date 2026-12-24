export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  platform: string;
}

export interface DesktopAPI {
  getAppInfo: () => Promise<AppInfo>;
}
