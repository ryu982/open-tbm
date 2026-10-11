import { contextBridge, ipcRenderer } from 'electron';

const IPC_CHANNEL = 'tbm-desktop:request';

type DesktopRequest = Readonly<{
  path: string;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  bodyBase64?: string;
  headers?: Record<string, string>;
}>;

type DesktopResponse = Readonly<{
  status: number;
  headers: Record<string, string>;
  bodyBase64: string;
}>;

const desktopApi = Object.freeze({
  request(input: DesktopRequest): Promise<DesktopResponse> {
    return ipcRenderer.invoke(IPC_CHANNEL, input) as Promise<DesktopResponse>;
  },
});

contextBridge.exposeInMainWorld('tbmDesktop', desktopApi);
