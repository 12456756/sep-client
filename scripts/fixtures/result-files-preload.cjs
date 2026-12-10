// Sandboxed Electron preloads use CommonJS.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('electronAPI', {
  platform: 'win32',
  previewArrangementDocument: input => ipcRenderer.invoke('result-test:document-preview', input),
  previewResultFile: input => ipcRenderer.invoke('result-test:preview', input),
  requestCadPreviewTool: input => ipcRenderer.invoke('result-test:cad-preview-tool', input),
  previewAttachment: input => ipcRenderer.invoke('result-test:attachment-image', input),
  releaseResultFilePreview: input => ipcRenderer.invoke('result-test:release', input),
  revealResultFile: input => ipcRenderer.invoke('result-test:reveal', input),
  runResultFileAction: async input => {
    const result = await ipcRenderer.invoke('result-test:action', input)
    return input.action === 'open-with' && result.success ? { success: true, cancelled: result.data.cancelled } : result
  },
  getTaskMedia: taskId => ipcRenderer.invoke('result-test:images', taskId),
  getTaskVideo: taskId => ipcRenderer.invoke('result-test:videos', taskId),
  beginAttachmentImport: ({ target }) => target.composerId === 'attachment-preview-test' ? ipcRenderer.invoke('result-test:select-attachments') : Promise.resolve({ success: true, data: { schemaVersion: 1, sessionId: 'result-test-attachment', owner: { memberId: 'member', enterpriseId: 'enterprise' }, target, status: 'open', createdAt: Date.now(), expiresAt: Date.now() + 3600000, attachments: [], revision: 0 } }),
  selectAttachments: ({ sessionId }) => sessionId === 'result-test-attachment' ? Promise.resolve({ success: true, data: [] }) : ipcRenderer.invoke('result-test:select-attachments'),
  listAttachments: ({ sessionId }) => sessionId === 'result-test-attachment' ? Promise.resolve({ success: true, data: [] }) : ipcRenderer.invoke('result-test:select-attachments'),
  removeAttachment: input => ipcRenderer.invoke('result-test:remove-attachment', input),
  cancelAttachmentImport: async () => ({ success: true }),
  bindAttachmentPaste: () => () => {},
  onAttachmentPaste: () => () => {},
  getArrangementDiscussion: async taskId => ({ success: true, discussion: { taskId, messages: [] } }),
  getTaskTimeline: async () => ({ success: true, data: [] }),
  listTaskRuns: async () => ({ success: true, runs: [] }),
  conversationQueue: async ({ taskId, action }) => {
    if (action !== 'get') throw new Error('Result fixture must not replay a conversation')
    const replay = taskId.startsWith('conversation-replay-')
    return { success: true, queue: { paused: replay, items: [], failed: replay ? { id: 'failed-message', prompt: '原生成请求',
      attachmentNames: [], createdAt: 1, recoveryConfirmationRequired: taskId === 'conversation-replay-video' } : null } }
  },
  onTaskUpdated: () => () => {},
  onPiEvent: () => () => {},
})
contextBridge.exposeInMainWorld('resultTest', {
  secure: () => ipcRenderer.invoke('result-test:secure'),
  state: () => ipcRenderer.invoke('result-test:state'),
  logout: () => ipcRenderer.invoke('result-test:logout'),
  replace: () => ipcRenderer.invoke('result-test:replace'),
  attachments: () => ipcRenderer.invoke('result-test:attachments'),
})
