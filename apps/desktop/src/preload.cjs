const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("kb", {
  getConfig: () => ipcRenderer.invoke("config:get"),
  setConfig: (next) => ipcRenderer.invoke("config:set", next),
  testConfig: (draft) => ipcRenderer.invoke("config:test", draft),
  listModels: (draft) => ipcRenderer.invoke("models:list", draft),
  inspectModel: (draft) => ipcRenderer.invoke("models:inspect", draft),
  listNotebooks: () => ipcRenderer.invoke("notebooks:list"),
  createNotebook: (opts) => ipcRenderer.invoke("notebooks:create", opts),
  switchNotebook: (id) => ipcRenderer.invoke("notebooks:switch", id),
  renameNotebook: (id, newName) => ipcRenderer.invoke("notebooks:rename", id, newName),
  deleteNotebook: (id, removeManagedFiles) => ipcRenderer.invoke("notebooks:delete", id, removeManagedFiles),
  pickNotebook: () => ipcRenderer.invoke("notebook:pick"),
  scan: () => ipcRenderer.invoke("notebook:scan"),
  listSources: () => ipcRenderer.invoke("sources:list"),
  importFilesDialog: () => ipcRenderer.invoke("sources:importDialog"),
  importPaths: (paths) => ipcRenderer.invoke("sources:importPaths", paths),
  removeSource: (fileId) => ipcRenderer.invoke("sources:remove", fileId),
  getPathForFile: (file) => webUtils.getPathForFile(file),
  generateInsights: () => ipcRenderer.invoke("insights:generate"),
  listSections: () => ipcRenderer.invoke("sections:list"),
  generateSections: (opts) => ipcRenderer.invoke("sections:generate", opts),
  updateSectionSummary: (payload) => ipcRenderer.invoke("sections:update", payload),
  onSectionsProgress: (cb) => ipcRenderer.on("sections:progress", (_e, progress) => cb(progress)),
  saveNote: (question, answer, citations) => ipcRenderer.invoke("note:save", question, answer, citations),
  readSource: (chunkId, radius) => ipcRenderer.invoke("source:read", chunkId, radius),
  ask: (question, allowedFileIds, conversationId, requestId, deepMode) =>
    ipcRenderer.invoke("chat:ask", question, allowedFileIds, conversationId, requestId, deepMode),
  chatAbort: (requestId) => ipcRenderer.invoke("chat:abort", requestId),
  chatMode: (allowedFileIds, deepMode) => ipcRenderer.invoke("chat:mode", allowedFileIds, deepMode),
  listConversations: () => ipcRenderer.invoke("chat:list"),
  getConversation: (id) => ipcRenderer.invoke("chat:get", id),
  deleteConversation: (id) => ipcRenderer.invoke("chat:delete", id),
  latestConversation: () => ipcRenderer.invoke("chat:latest"),
  newConversation: () => ipcRenderer.invoke("chat:new"),
  onToken: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("chat:token", handler);
    return () => ipcRenderer.removeListener("chat:token", handler);
  },
  onChatReasoning: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("chat:reasoning", handler);
    return () => ipcRenderer.removeListener("chat:reasoning", handler);
  },
  onChatStep: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on("chat:step", handler);
    return () => ipcRenderer.removeListener("chat:step", handler);
  },
  onScanProgress: (cb) => ipcRenderer.on("scan:progress", (_e, progress) => cb(progress)),
  onScanError: (cb) => ipcRenderer.on("scan:error", (_e, message) => cb(message)),
  getUpdateState: () => ipcRenderer.invoke("update:state"),
  checkUpdate: () => ipcRenderer.invoke("update:check"),
  downloadUpdate: () => ipcRenderer.invoke("update:download"),
  installUpdate: () => ipcRenderer.invoke("update:install"),
  openReleases: () => ipcRenderer.invoke("update:open"),
  onUpdateStatus: (cb) => ipcRenderer.on("update:status", (_e, state) => cb(state)),
  getMcpStatus: () => ipcRenderer.invoke("mcp:status"),
  rotateMcpToken: () => ipcRenderer.invoke("mcp:rotateToken"),
  getMcpLogs: (limit) => ipcRenderer.invoke("mcp:logs", limit),
  onBridgeCommand: (cb) => ipcRenderer.on("bridge:command", (_e, cmd) => cb(cmd)),
  replyBridgeResult: (callId, result, error) => ipcRenderer.send("bridge:reply", { callId, result, error }),
});
