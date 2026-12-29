import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopAPI } from '../src/shared/desktop-api';
import { CHANNELS } from './channels';
import { APP_INFO_CHANNEL, assertNoArguments } from './security';

// The main process validates every argument; the preload only fixes the arity so a
// renderer cannot smuggle extra values through a known method.
function call(channel: string, count: number) {
  return (...args: unknown[]) => {
    if (args.length !== count) return Promise.reject(new Error('桌面请求参数无效'));
    return ipcRenderer.invoke(channel, ...args);
  };
}

let closeHandler: (() => void) | null = null;
ipcRenderer.on(CHANNELS.closeRequest, () => closeHandler?.());

const api: DesktopAPI = Object.freeze({
  getAppInfo: (...args: unknown[]) => {
    assertNoArguments(args);
    return ipcRenderer.invoke(APP_INFO_CHANNEL);
  },
  openWorkspace: call(CHANNELS.openWorkspace, 0),
  openMarkdownFile: call(CHANNELS.openMarkdownFile, 0),
  readTree: call(CHANNELS.readTree, 0),
  readFile: call(CHANNELS.readFile, 1),
  statFile: call(CHANNELS.statFile, 1),
  readImage: call(CHANNELS.readImage, 1),
  saveFile: call(CHANNELS.saveFile, 1),
  createFile: call(CHANNELS.createFile, 2),
  createDirectory: call(CHANNELS.createDirectory, 2),
  renameEntry: call(CHANNELS.renameEntry, 2),
  trashEntry: call(CHANNELS.trashEntry, 1),
  saveDraft: call(CHANNELS.saveDraft, 3),
  readDraft: call(CHANNELS.readDraft, 1),
  discardDraft: call(CHANNELS.discardDraft, 1),
  listDrafts: call(CHANNELS.listDrafts, 0),
  getRecentFiles: call(CHANNELS.getRecentFiles, 0),
  setRecentFiles: call(CHANNELS.setRecentFiles, 1),
  getSettings: call(CHANNELS.getSettings, 0),
  setSettings: call(CHANNELS.setSettings, 1),
  setDirty: call(CHANNELS.setDirty, 1),
  confirmClose: call(CHANNELS.confirmClose, 0),
  onCloseRequest: (handler: () => void) => {
    if (typeof handler !== 'function') throw new TypeError('关闭请求处理函数无效');
    closeHandler = handler; // Single subscriber: the editor shell.
    return () => { if (closeHandler === handler) closeHandler = null; };
  },
});

// Do not expose ipcRenderer, channel names, events, filesystem paths or generic invoke.
contextBridge.exposeInMainWorld('desktop', api);
