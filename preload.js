const { contextBridge, ipcRenderer } = require('electron');

const ALLOWED_EVENTS = [
  'peers:update',
  'chat:message',
  'file:offer',
  'file:progress',
  'file:status',
  'screen:invite',
  'screen:frame',
  'screen:event',
  'win:state',
  'app:notice'
];

contextBridge.exposeInMainWorld('nexusAPI', {
  getSelfInfo: () => ipcRenderer.invoke('self:info'),
  setDisplayName: (name) => ipcRenderer.invoke('self:set-name', name),
  getPeers: () => ipcRenderer.invoke('peers:list'),
  addPeerByIp: (ip) => ipcRenderer.invoke('peers:add-ip', ip),
  refreshDiscovery: () => ipcRenderer.invoke('peers:refresh'),

  winMinimize: () => ipcRenderer.invoke('win:minimize'),
  winToggleCompact: () => ipcRenderer.invoke('win:toggle-compact'),
  winToggleMaximize: () => ipcRenderer.invoke('win:toggle-maximize'),
  winTogglePin: () => ipcRenderer.invoke('win:toggle-pin'),
  winClose: () => ipcRenderer.invoke('win:close'),
  winQuit: () => ipcRenderer.invoke('win:quit'),

  sendMessage: (payload) => ipcRenderer.invoke('chat:send', payload),
  sendBroadcast: (text) => ipcRenderer.invoke('chat:broadcast', text),

  pickAndSendFile: (peerIp) => ipcRenderer.invoke('file:pick-send', peerIp),
  acceptFile: (transferId) => ipcRenderer.invoke('file:accept', transferId),
  rejectFile: (transferId) => ipcRenderer.invoke('file:reject', transferId),
  cancelFile: (transferId) => ipcRenderer.invoke('file:cancel', transferId),
  showInFolder: (filePath) => ipcRenderer.send('file:show-in-folder', filePath),

  getScreenSources: () => ipcRenderer.invoke('screen:get-sources'),
  setScreenSource: (sourceId) => ipcRenderer.invoke('screen:set-source', sourceId),
  setCaptureHidden: (hidden) => ipcRenderer.invoke('screen:set-capture-hidden', !!hidden),

  startScreenHost: (payload) => ipcRenderer.invoke('screen:host-start', payload),
  stopScreenHost: () => ipcRenderer.invoke('screen:host-stop'),
  sendScreenFrame: (bytes) => ipcRenderer.send('screen:frame', bytes),

  connectScreenStream: (payload) => ipcRenderer.invoke('screen:viewer-connect', payload),
  disconnectScreenStream: () => ipcRenderer.invoke('screen:viewer-disconnect'),
  declineScreenInvite: (hostIp) => ipcRenderer.invoke('screen:decline', hostIp),
  sendScreenControl: (obj) => ipcRenderer.send('screen:control', obj),

  setRemoteControlEnabled: (enabled) => ipcRenderer.invoke('remote:set-enabled', !!enabled),

  on: (channel, handler) => {
    if (!ALLOWED_EVENTS.includes(channel)) return;
    ipcRenderer.on(channel, (_event, data) => handler(data));
  }
});
