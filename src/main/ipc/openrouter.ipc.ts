import { ipcMain } from 'electron';
import { IPC_CHANNELS } from '../../shared/constants';
import { checkKey, listModels } from '../services/openrouter.service';
import { clearOpenRouterKey, getOpenRouterKeyStatus, setOpenRouterKey } from '../services/secrets.service';

export function registerOpenRouterHandlers() {
  ipcMain.handle(IPC_CHANNELS.GET_OPENROUTER_KEY_STATUS, () => getOpenRouterKeyStatus());

  ipcMain.handle(IPC_CHANNELS.SET_OPENROUTER_KEY, async (_event, key: string) => {
    await setOpenRouterKey(String(key));
    return getOpenRouterKeyStatus();
  });

  ipcMain.handle(IPC_CHANNELS.CLEAR_OPENROUTER_KEY, async () => {
    await clearOpenRouterKey();
    return getOpenRouterKeyStatus();
  });

  ipcMain.handle(IPC_CHANNELS.TEST_OPENROUTER_KEY, () => checkKey());

  ipcMain.handle(IPC_CHANNELS.LIST_OPENROUTER_MODELS, () => listModels());
}
