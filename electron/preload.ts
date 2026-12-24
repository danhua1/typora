import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopAPI } from '../src/shared/desktop-api';
import { APP_INFO_CHANNEL, assertNoArguments } from './security';

const api: DesktopAPI = Object.freeze({
  getAppInfo: (...args: unknown[]) => {
    assertNoArguments(args);
    return ipcRenderer.invoke(APP_INFO_CHANNEL);
  },
});

// Do not expose ipcRenderer, channel names, events, filesystem paths or generic invoke.
contextBridge.exposeInMainWorld('desktop', api);
