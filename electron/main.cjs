/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-unused-vars */
// Electron 主进程：启动窗口、注册 IPC，并桥接笔记变更事件。
const path = require("node:path")
const fs = require("node:fs")
const http = require("node:http")
const { pathToFileURL } = require("node:url")
const { app, BrowserWindow, dialog, ipcMain, net, protocol, safeStorage, session, shell } = require("electron")
const { createSyncRuntime } = require("./sync-runtime.cjs")
const updater = require("./updater.cjs")

let mainWindow = null
let db = null
let space = null
let mail = null
let syncRuntime = null
const DEFAULT_RENDERER_PORT = Number(process.env.HORA_RENDERER_PORT || 3000)

// 单实例锁：重复启动时聚焦已有窗口，避免两个实例同时写同一空间数据库互相覆盖。
const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on("second-instance", () => {
    const win = mainWindow || BrowserWindow.getAllWindows()[0]
    if (win) {
      if (win.isMinimized()) win.restore()
      win.show()
      win.focus()
    }
  })
}

// hora-asset:// 协议必须在 app ready 前声明为特权协议，供笔记图片/附件读取与渲染层 fetch。
protocol.registerSchemesAsPrivileged([
  {
    scheme: "hora-asset",
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
])

// 注册本地资产协议：hora-asset://vault/<相对路径> 读取空间内文件，严格限制在 vault 目录内。
function registerAssetProtocol() {
  protocol.handle("hora-asset", (request) => {
    try {
      const url = new URL(request.url)
      if (url.host !== "vault") {
        return new Response("forbidden", { status: 403 })
      }
      const relativePath = decodeURIComponent(url.pathname).replace(/^\/+/, "")
      const absPath = db?.resolveVaultAssetPath(relativePath)
      if (!absPath) {
        return new Response("not found", { status: 404 })
      }
      return net.fetch(pathToFileURL(absPath).toString())
    } catch (error) {
      console.error("[hora] asset protocol error:", error)
      return new Response("error", { status: 500 })
    }
  })
}

// 生产包日志：安装版没有终端，写文件后才能排查“点击没反应”的真实原因。
function installPackagedLogger() {
  if (!app.isPackaged) return

  const logDir = path.join(app.getPath("userData"), "logs")
  const logPath = path.join(logDir, "hora-main.log")
  fs.mkdirSync(logDir, { recursive: true })

  const writeLog = (level, values) => {
    const text = values
      .map((value) => {
        if (value instanceof Error) return value.stack || value.message
        if (typeof value === "string") return value
        try {
          return JSON.stringify(value)
        } catch {
          return String(value)
        }
      })
      .join(" ")

    fs.appendFileSync(logPath, `[${new Date().toISOString()}] [${level}] ${text}\n`)
  }

  for (const level of ["log", "warn", "error"]) {
    const originalConsole = console[level]
    console[level] = (...values) => {
      writeLog(level, values)
      originalConsole(...values)
    }
  }

  console.log("[hora] packaged log path:", logPath)
}

// 生产包错误提示：避免启动失败时静默退出，让用户知道日志在哪里。
function showPackagedStartupError(title, error) {
  const message = error instanceof Error ? error.stack || error.message : String(error)
  console.error(title, message)

  if (app.isPackaged) {
    dialog.showErrorBox(title, `${message}\n\n日志目录：${path.join(app.getPath("userData"), "logs")}`)
  }
}

// 延迟加载运行时模块：better-sqlite3 等原生模块失败时，必须先有日志系统才能定位安装包问题。
function loadRuntimeModules() {
  db = require("./db.cjs")
  space = require("./space.cjs")
  mail = require("./mail.cjs")
}

// 根据运行环境选择真实文件路径，避免把图标路径指向 asar 内部。
function getAppIconPath() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, "icon", "hora_space_icon.png")
  }

  return path.join(app.getAppPath(), "icon", "hora_space_icon.png")
}

// 广播笔记变更：通知所有渲染进程刷新侧边栏目录。
function notifyNotesChanged() {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("notes-changed")
  }
}

// 广播空间变化：左上角切换器、设置页和首次引导会一起刷新。
function notifySpacesChanged() {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("spaces-changed")
  }
}

// 广播更新状态：设置页可实时展示检查结果和新版信息。
function notifyUpdateStatus(status) {
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send("updates:status-changed", status)
  }
}

// 判断 URL 是否来自本应用的渲染进程（Next 开发服务或生产 standalone 服务都监听本机回环地址）。
// 远程页面即使被导航进窗口，其 senderFrame 也不在回环地址上，从而无法调用本地 IPC。
function isTrustedRendererUrl(url) {
  return typeof url === "string"
    && (url.startsWith("http://127.0.0.1:") || url.startsWith("http://localhost:"))
}

// 只允许受控协议走系统浏览器打开，避免渲染层传入 file://、自定义协议等危险地址。
function isAllowedExternalUrl(url) {
  try {
    const parsed = new URL(String(url))
    return ["http:", "https:", "mailto:"].includes(parsed.protocol)
  } catch {
    return false
  }
}

// 受控 IPC 注册：所有本地能力入口先校验调用方来源，再执行 handler。
function handleIpc(channel, handler) {
  // 仅同步成功提交的业务写入。文件监视另外负责外部 Markdown 修改。
  const syncMutation = /^db:(?:(?:projects|requirements|tasks):(?:create|update|updateStatus|delete|restore|reorder)|noteLinks:(?:link|unlink)(?:Project|Requirement|Task)|notes:(?:save|create|rename|delete|move|trash:restore))$/.test(channel)
  ipcMain.handle(channel, (event, ...args) => {
    if (!isTrustedRendererUrl(event.senderFrame?.url)) {
      throw new Error("拒绝来自未知来源的 IPC 调用")
    }
    if (!syncMutation) return handler(event, ...args)
    return Promise.resolve(handler(event, ...args)).then((result) => {
      syncRuntime?.onEdit()
      return result
    })
  })
}

// 注入 CSP：即使笔记内容绕过净化，也无法加载远程脚本、嵌入子页面或弹出表单。
// Next.js 在 HTML 中使用内联脚本，因此 script-src 必须允许 'unsafe-inline'；开发模式额外放开 eval 和 HMR 通道。
function installContentSecurityPolicy() {
  const csp = [
    "default-src 'self'",
    app.isPackaged
      ? "script-src 'self' 'unsafe-inline'"
      : "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: hora-asset:",
    "font-src 'self' data:",
    app.isPackaged
      ? "connect-src 'self' hora-asset:"
      : "connect-src 'self' hora-asset: ws://127.0.0.1:* ws://localhost:*",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
  ].join("; ")

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    try {
      if (isTrustedRendererUrl(details.url)) {
        callback({
          responseHeaders: {
            ...details.responseHeaders,
            "Content-Security-Policy": [csp],
          },
        })
        return
      }
    } catch {
      // 头部注入失败时保持原响应，避免影响渲染层加载。
    }
    callback({})
  })
}

// 对同一窗口只发起一次保存握手，失败或超时后允许用户留在窗口并重试。
let closeFlushPending = false

function requestWindowFlush(win, onSuccess) {
  if (closeFlushPending) return
  closeFlushPending = true
  const contents = win.webContents
  const requestId = require("node:crypto").randomUUID()

  const complete = (error) => {
    clearTimeout(timeout)
    ipcMain.removeListener("app:close-flushed", handleResult)
    closeFlushPending = false
    if (win.isDestroyed()) return
    if (error) {
      void dialog.showMessageBox(win, {
        type: "warning",
        message: "窗口保持打开，笔记尚未确认保存",
        detail: error,
        buttons: ["继续编辑"],
      })
      return
    }
    onSuccess()
  }
  const handleResult = (event, result) => {
    // 仅接受当前窗口对本次请求的回执，忽略超时请求的迟到响应。
    if (event.sender !== contents || result?.requestId !== requestId) return
    complete(result.ok ? null : "请检查保存错误，保存成功后再关闭或重启。")
  }
  const timeout = setTimeout(() => complete("保存等待超时，请稍后重试。"), 10000)
  ipcMain.on("app:close-flushed", handleResult)
  contents.send("app:before-close", requestId)
}

function interceptWindowClose(win) {
  win.on("close", (event) => {
    if (win.webContents.isDestroyed()) return
    event.preventDefault()
    requestWindowFlush(win, () => win.destroy())
  })
}

// 打开邮件详情页：系统通知点击后聚焦窗口并跳转到对应邮件所在文件夹。
function openMailMessage(message) {
  const win = mainWindow || BrowserWindow.getAllWindows()[0]
  if (!win || !message?.accountId || !message?.folderId) return

  const mailUrl = `/mail/${message.accountId}/${message.folderId}?messageId=${message.id}`
  win.show()
  win.focus()
  win.webContents.send("mail:open-message", { href: mailUrl, messageId: message.id })
}

// 切换空间后重建 DB 和监听器，避免旧路径继续占用。
function reloadCurrentSpaceRuntime() {
  if (!db || !space || !mail) {
    throw new Error("运行时模块尚未初始化")
  }

  mail.stopMailScheduler()
  db.resetRuntime()
  try {
    db.syncVaultToDatabase()
  } catch (error) {
    // 同步失败不阻断空间切换：目录数据以文件系统为准，后续文件事件会重试同步。
    console.error("[hora] 空间切换后同步失败:", error)
  }
  db.startNotesWatcher(() => {
    notifyNotesChanged()
    syncRuntime?.onEdit()
  })
  syncRuntime?.switchSpace()
  mail.startMailScheduler()
  notifySpacesChanged()
  notifyNotesChanged()
}

// 注册 IPC：渲染层通过 preload 调用本地数据库方法。
function registerDbIpc() {
  if (!db || !space) {
    throw new Error("运行时模块尚未初始化")
  }

  // 凭据留在主进程，恢复密钥仅在配置或用户主动查看时返回。
  handleIpc("git-sync:online", () => syncRuntime.onReconnect())
  handleIpc("git-sync:status", () => syncRuntime.readStatus())
  handleIpc("git-sync:configure", (_event, input) => syncRuntime.configure(input))
  handleIpc("git-sync:update-token", (_event, token) => syncRuntime.updateToken(token))
  handleIpc("git-sync:recovery-key", () => syncRuntime.revealRecoveryKey())
  handleIpc("git-sync:run", (_event, choices) => syncRuntime.run(choices))
  handleIpc("git-sync:disconnect", () => syncRuntime.disconnect())

  handleIpc("shell:notes:showInFinder", (_event, noteId) => {
    const note = db.getNoteById(noteId)
    if (!note || !note.filePath) {
      throw new Error("目标节点不存在")
    }

    const targetPath = path.join(db.getVaultPath(), note.filePath)
    if (!fs.existsSync(targetPath)) {
      throw new Error("目标路径不存在")
    }

    // 只让系统 Finder 定位当前文件或文件夹，不触发目录刷新或路由变化。
    shell.showItemInFolder(targetPath)
    return true
  })

  handleIpc("shell:notes:openDefault", async (_event, noteId) => {
    const note = db.getNoteById(noteId)
    if (!note || !note.filePath) {
      throw new Error("目标节点不存在")
    }

    const targetPath = path.join(db.getVaultPath(), note.filePath)
    if (!fs.existsSync(targetPath)) {
      throw new Error("目标路径不存在")
    }

    // 使用系统默认应用打开 PDF/Word/Excel 等不适合直接进入编辑器的文件。
    const errorMessage = await shell.openPath(targetPath)
    if (errorMessage) {
      throw new Error(errorMessage)
    }
    return true
  })

  handleIpc("db:projects:list", () => db.listProjects())
  handleIpc("db:projects:create", (_event, input) => db.createProject(input))
  handleIpc("db:projects:get", (_event, projectId) => db.getProjectById(projectId))
  handleIpc("db:projects:update", (_event, input) => db.updateProject(input))
  handleIpc("db:projects:delete", (_event, projectId) => db.deleteProject(projectId))
  handleIpc("db:projects:reorder", (_event, input) => db.reorderProjects(input))

  handleIpc("db:requirements:listByProject", (_event, projectId) =>
    db.listRequirementsByProject(projectId),
  )
  handleIpc("db:requirements:create", (_event, input) =>
    db.createRequirement(input),
  )
  handleIpc("db:requirements:update", (_event, input) =>
    db.updateRequirement(input),
  )
  handleIpc("db:requirements:delete", (_event, requirementId) => db.deleteRequirement(requirementId))
  handleIpc("db:requirements:reorder", (_event, input) => db.reorderRequirements(input))

  handleIpc("db:tasks:listByProject", (_event, projectId) => db.listTasksByProject(projectId))
  handleIpc("db:tasks:listAll", (_event, filters) => db.listAllTasks(filters))
  handleIpc("db:tasks:create", (_event, input) => db.createTask(input))
  handleIpc("db:tasks:update", (_event, input) => db.updateTask(input))
  handleIpc("db:tasks:updateStatus", (_event, input) => db.updateTaskStatus(input))
  handleIpc("db:tasks:delete", (_event, taskId) => db.deleteTask(taskId))
  handleIpc("db:tasks:restore", (_event, taskId) => db.restoreTask(taskId))
  handleIpc("db:tasks:reorder", (_event, input) => db.reorderTasks(input))

  // 插件管理：设置页通过这些接口同步插件目录与配置。
  handleIpc("db:plugins:list", () => db.listPlugins())
  handleIpc("db:plugins:get", (_event, pluginKey) => db.getPluginByKey(pluginKey))
  handleIpc("db:plugins:refresh", () => db.refreshPlugins())
  handleIpc("db:plugins:update", (_event, input) => db.updatePlugin(input))
  handleIpc("db:plugins:setEnabled", (_event, pluginKey, enabled) => db.setPluginEnabled(pluginKey, enabled))
  handleIpc("db:plugins:reorder", (_event, input) => db.reorderPlugins(input))
  handleIpc("db:plugins:updateSettings", (_event, input) => db.updatePluginSettings(input))
  handleIpc("db:plugins:getRootPath", () => db.getPluginsRootPath())
  handleIpc("db:plugins:import", async () => {
    // 让用户选择一个插件文件夹，导入后提示重启以便完成菜单注册。
    const result = await dialog.showOpenDialog({
      title: "导入插件包",
      properties: ["openDirectory", "createDirectory"],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { imported: false, reason: "canceled" }
    }

    const sourceDir = result.filePaths[0]
    const targetDir = db.importPluginPackage(sourceDir)
    const plugins = db.refreshPlugins()
    return {
      imported: true,
      targetDir,
      plugins,
      restartRecommended: true,
    }
  })
  handleIpc("app:restart", () => {
    // 重启和直接关窗使用同一套保存确认。
    const doRestart = () => {
      app.relaunch()
      app.exit(0)
    }
    const win = mainWindow
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      requestWindowFlush(win, doRestart)
    } else {
      doRestart()
    }
    return true
  })

  handleIpc("updates:getSettings", () => updater.getUpdateSnapshot())
  handleIpc("updates:setSettings", (_event, input) => updater.setUpdateSettings(input))
  handleIpc("updates:checkNow", () => updater.checkForUpdates("manual"))
  handleIpc("updates:openReleasePage", (_event, releaseUrl) => updater.openReleasePage(releaseUrl))

  // 邮件服务：账号、文件夹、离线列表、正文、草稿和发送都通过主进程执行。
  handleIpc("mail:accounts:list", () => db.listMailAccounts())
  handleIpc("mail:accounts:save", (_event, input) => mail.saveMailAccount(input))
  handleIpc("mail:accounts:test", (_event, input) => mail.testMailAccount(input))
  handleIpc("mail:accounts:delete", (_event, accountId) => mail.deleteMailAccount(accountId))
  handleIpc("mail:accounts:sync", (_event, accountId) => mail.syncMailAccount(accountId))
  handleIpc("mail:tree:list", () => db.listMailTree())
  handleIpc("mail:folders:list", (_event, accountId) => db.listMailFolders(accountId))
  handleIpc("mail:folders:create", (_event, input) => mail.createMailFolder(input))
  handleIpc("mail:folders:rename", (_event, input) => mail.renameMailFolder(input))
  handleIpc("mail:folders:delete", (_event, input) => mail.deleteMailFolder(input))
  handleIpc("mail:messages:list", (_event, input) => db.listMailMessages(input))
  handleIpc("mail:messages:history", (_event, input) => mail.loadMailHistory(input))
  handleIpc("mail:messages:listReminders", () => db.listMailReminderMessages())
  handleIpc("mail:messages:get", (_event, messageId) => db.getMailMessage(messageId))
  handleIpc("mail:messages:updateState", (_event, input) => mail.updateMailMessageState(input))
  handleIpc("mail:messages:move", (_event, input) => mail.moveMailMessage(input))
  handleIpc("mail:messages:delete", (_event, messageId) => mail.deleteMailMessage(messageId))
  handleIpc("mail:folders:markRead", (_event, folderId) => mail.markMailFolderRead(folderId))
  handleIpc("mail:reminders:save", (_event, input) => mail.saveMailReminder(input))
  handleIpc("mail:rules:list", (_event, accountId) => db.listMailRules(accountId))
  handleIpc("mail:rules:save", (_event, input) => mail.saveMailRule(input))
  handleIpc("mail:rules:delete", (_event, ruleId) => db.deleteMailRule(ruleId))
  handleIpc("mail:rules:blockSender", (_event, input) => mail.blockMailSender(input))
  handleIpc("mail:notifications:get", () => mail.getMailNotificationSettings())
  handleIpc("mail:notifications:save", (_event, input) => mail.saveMailNotificationSettings(input))
  handleIpc("mail:drafts:list", (_event, accountId) => db.listMailDrafts(accountId))
  handleIpc("mail:drafts:save", (_event, input) => db.saveMailDraft(input))
  handleIpc("mail:drafts:delete", (_event, draftId) => db.deleteMailDraft(draftId))
  handleIpc("mail:send", (_event, input) => mail.sendMail(input))
  // 附件：打开/另存都走主进程校验，路径严格限制在邮件缓存目录内。
  handleIpc("mail:attachments:open", (_event, input) => mail.openMailAttachment(input))
  handleIpc("mail:attachments:saveAs", (_event, input) => mail.saveMailAttachmentAs(input))

  // 空间管理：账号级注册表，和空间数据路径分开存放。
  handleIpc("db:spaces:bootstrapState", () => space.getSpaceBootstrapState())
  handleIpc("db:spaces:list", () => space.listSpaces())
  handleIpc("db:spaces:getCurrent", () => space.getCurrentSpace())
  handleIpc("db:spaces:pickDirectory", async (_event, input) => {
    const result = await dialog.showOpenDialog({
      title: "选择空间目录",
      defaultPath: input?.defaultPath || app.getPath("documents"),
      properties: ["openDirectory", "createDirectory"],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true, filePath: "" }
    }

    return { canceled: false, filePath: result.filePaths[0] }
  })
  handleIpc("db:spaces:create", (_event, input) => {
    const result = space.createSpace(input)
    reloadCurrentSpaceRuntime()
    return result
  })
  handleIpc("db:spaces:switch", (_event, spaceId) => {
    const result = space.switchSpace(spaceId)
    reloadCurrentSpaceRuntime()
    return result
  })
  handleIpc("db:spaces:rename", (_event, input) => {
    const result = space.renameSpace(input.spaceId, input.name)
    notifySpacesChanged()
    return result
  })
  handleIpc("db:spaces:delete", (_event, spaceId) => {
    const currentSpace = space.getCurrentSpace()
    if (currentSpace?.id === spaceId) {
      // 删除当前空间前先关闭数据库和文件监听，避免 hora.db 被运行时占用。
      db.resetRuntime()
    }
    const result = space.deleteSpace(spaceId)
    reloadCurrentSpaceRuntime()
    return result
  })
  handleIpc("db:spaces:migrateCurrent", (_event, input) => {
    // 迁移前先关闭数据库、文件监听与邮件调度，避免 Windows 上文件占用导致迁移失败或数据不一致。
    mail.stopMailScheduler()
    db.resetRuntime()
    const result = space.moveCurrentSpaceRootPath(input.rootPath)
    reloadCurrentSpaceRuntime()
    return result
  })
  handleIpc("db:spaces:reload", () => {
    reloadCurrentSpaceRuntime()
    return space.getSpaceBootstrapState()
  })

  handleIpc("db:noteLinks:listByProject", (_event, projectId) => db.listNotesByProject(projectId))
  handleIpc("db:noteLinks:listByRequirement", (_event, requirementId) => db.listNotesByRequirement(requirementId))
  handleIpc("db:noteLinks:listByTask", (_event, taskId) => db.listNotesByTask(taskId))
  handleIpc("db:noteLinks:linkProject", (_event, noteId, projectId) => db.linkNoteToProject(noteId, projectId))
  handleIpc("db:noteLinks:unlinkProject", (_event, noteId, projectId) => db.unlinkNoteFromProject(noteId, projectId))
  handleIpc("db:noteLinks:linkRequirement", (_event, noteId, requirementId) => db.linkNoteToRequirement(noteId, requirementId))
  handleIpc("db:noteLinks:unlinkRequirement", (_event, noteId, requirementId) => db.unlinkNoteFromRequirement(noteId, requirementId))
  handleIpc("db:noteLinks:linkTask", (_event, noteId, taskId) => db.linkNoteToTask(noteId, taskId))
  handleIpc("db:noteLinks:unlinkTask", (_event, noteId, taskId) => db.unlinkNoteFromTask(noteId, taskId))

  handleIpc("db:notes:list", () => db.listNoteNodes())
  // 看板聚合：一次返回所有项目的任务/需求/关联笔记，替代渲染层数百次 IPC。
  handleIpc("db:dashboard:snapshot", (_event, projectIds) => db.getDashboardSnapshot(projectIds))
  handleIpc("db:notes:get", (_event, noteId) => db.getNoteById(noteId))
  handleIpc("db:notes:read", (_event, noteId) => db.readNoteContent(noteId))
  handleIpc("db:notes:save", (_event, input) => db.saveNoteContent(input))
  // 图片上传：写入空间 attachments 目录，返回相对路径（写入 Markdown）与显示 URL。
  handleIpc("db:notes:saveImage", (_event, input) => db.saveNoteImage(input))
  handleIpc("db:notes:create", (_event, input) => {
    const result = db.createNoteNode(input)
    notifyNotesChanged()
    return result
  })
  handleIpc("db:notes:rename", (_event, input) => {
    const result = db.renameNoteNode(input)
    notifyNotesChanged()
    return result
  })
  handleIpc("db:notes:delete", (_event, input) => {
    const result = db.deleteNoteNode(input)
    notifyNotesChanged()
    return result
  })
  // 回收站：删除移入 .hora-trash，支持恢复与永久清理。
  handleIpc("db:notes:trash:list", () => db.listTrashEntries())
  handleIpc("db:notes:trash:restore", (_event, itemName) => {
    const result = db.restoreTrashEntry(itemName)
    notifyNotesChanged()
    return result
  })
  handleIpc("db:notes:trash:purge", (_event, itemName) => {
    const result = db.permanentlyDeleteTrashEntry(itemName)
    notifyNotesChanged()
    return result
  })
  handleIpc("db:notes:trash:purgeAll", () => {
    const result = db.purgeAllTrash()
    notifyNotesChanged()
    return result
  })
  handleIpc("db:notes:move", (_event, input) => {
    const result = db.moveNoteNode(input)
    notifyNotesChanged()
    return result
  })

  // 受控外链打开：预览/编辑器中的 http/https/mailto 链接走系统默认浏览器，绝不导航主窗口。
  handleIpc("shell:openExternal", (_event, url) => {
    if (!isAllowedExternalUrl(url)) {
      throw new Error("拒绝打开不受支持的链接协议")
    }
    void shell.openExternal(String(url))
    return true
  })
}

// 创建窗口：开发态加载 Next dev server，打包态加载本地占位页面。
function createMainWindow(rendererUrl) {
  // 每个新窗口都重新启用关窗保存握手（macOS 关闭窗口后可能再次通过 activate 创建）。
  closeFlushPending = false
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 1080,
    minHeight: 720,
    // 窗口标题直接使用 HoraSpace，保证系统标题栏、任务栏和打包包名一致。
    title: "HoraSpace",
    // 先隐藏，等首帧渲染完成再显示，避免 mac 上出现“只有菜单栏、窗口没露出来”的错觉。
    show: false,
    // 统一使用 HoraSpace 品牌图标，确保窗口标题栏、任务栏和快捷方式视觉一致。
    icon: getAppIconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  mainWindow = win
  win.setTitle("HoraSpace")

  const devUrl = process.env.ELECTRON_RENDERER_URL
  const targetUrl = devUrl || rendererUrl
  let loadRetryCount = 0

  // 只允许窗口停留在应用自身的渲染地址；任何其它导航（外部站点、file:// 拖放）一律拦截。
  let appOrigin = null
  try {
    appOrigin = new URL(targetUrl).origin
  } catch {
    appOrigin = null
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    // 拒绝弹出新窗口：外链交给系统浏览器，应用内导航继续在主窗口完成。
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }
    return { action: "deny" }
  })

  win.webContents.on("will-navigate", (event, url) => {
    try {
      if (appOrigin && new URL(url).origin === appOrigin) return
    } catch {
      // 无法解析的地址一律拦截。
    }
    event.preventDefault()
    if (isAllowedExternalUrl(url)) {
      void shell.openExternal(url)
    }
  })

  // 关窗前先让渲染层把未保存内容落盘，再销毁窗口。
  interceptWindowClose(win)

  function loadRendererUrl() {
    // 统一加载渲染层 URL；开发态和生产态都允许短暂失败后重试，避免白屏卡死。
    win.loadURL(targetUrl)
  }

  loadRendererUrl()

  // 页面准备完成后再展示，减少白屏和后台窗口不显形的问题。
  win.once("ready-to-show", () => {
    if (!win.isDestroyed()) {
      win.show()
      win.focus()
    }
  })

  // 少数 Windows 显卡/页面首帧事件异常时，兜底展示窗口，避免用户以为应用没启动。
  setTimeout(() => {
    if (!win.isDestroyed() && !win.isVisible()) {
      win.show()
      win.focus()
    }
  }, 5000)

  // 记录渲染层加载情况，便于区分“窗口没出来”和“页面加载失败”。
  win.webContents.on("did-finish-load", () => {
    console.log("[hora] renderer loaded:", win.webContents.getURL())
  })
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    console.error("[hora] renderer failed to load:", {
      errorCode,
      errorDescription,
      validatedURL,
    })

    if (errorCode !== -3 && loadRetryCount < 30) {
      loadRetryCount += 1
      setTimeout(() => {
        if (!win.isDestroyed()) {
          console.warn(`[hora] retry renderer load ${loadRetryCount}/30: ${targetUrl}`)
          loadRendererUrl()
        }
      }, 500)
    }
  })
  win.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    // 把渲染层报错同步到主进程日志，安装版白屏时可以直接看 hora-main.log。
    if (level >= 2) {
      console.error("[hora] renderer console:", { level, message, line, sourceId })
    }
  })
  let rendererReloadCount = 0
  win.webContents.on("render-process-gone", (_event, details) => {
    console.error("[hora] renderer process gone:", details)
    // 渲染进程崩溃后自动恢复一次，避免用户面对白屏无路可走；连续崩溃不无限重载。
    if (details.reason === "clean-exit" || rendererReloadCount >= 2) return
    rendererReloadCount += 1
    setTimeout(() => {
      if (!win.isDestroyed()) {
        console.warn(`[hora] 渲染进程崩溃，自动恢复 ${rendererReloadCount}/2`)
        win.webContents.reload()
      }
    }, 500)
  })
  win.on("unresponsive", () => {
    console.error("[hora] main window became unresponsive")
  })
}

// 生产态启动 Next standalone 服务，并等待端口可用。
async function startPackagedRendererServer() {
  // standalone 需要作为真实目录存在，不能被塞进 asar。
  const serverPath = path.join(process.resourcesPath, "standalone", "server.js")
  if (!fs.existsSync(serverPath)) {
    throw new Error(`未找到生产渲染器入口：${serverPath}`)
  }

  const rendererPort = await findAvailablePort(DEFAULT_RENDERER_PORT)

  // 直接在 Electron 主进程内加载 standalone 服务，避免额外 Node 图标和第二个进程。
  process.env.NODE_ENV = "production"
  process.env.HOSTNAME = "127.0.0.1"
  process.env.PORT = String(rendererPort)

  await import(pathToFileURL(serverPath).href)

  console.log("[hora] packaged renderer server:", {
    serverPath,
    port: rendererPort,
  })

  return `http://127.0.0.1:${rendererPort}`
}

// 安装版避免固定占用 3000：Windows 上端口冲突会让 standalone 直接退出，看起来像双击没反应。
function findAvailablePort(preferredPort) {
  return new Promise((resolve, reject) => {
    const server = http.createServer()

    server.once("error", (error) => {
      if (error.code === "EADDRINUSE") {
        findAvailablePort(0).then(resolve, reject)
        return
      }

      reject(error)
    })

    server.listen(preferredPort, "127.0.0.1", () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === "object") {
          resolve(address.port)
          return
        }

        reject(new Error("无法获取可用本地端口"))
      })
    })
  })
}

// 等待本地服务可用：避免窗口过早打开导致空白页。
function waitForServer(url, timeoutMs = 30000) {
  const startedAt = Date.now()

  return new Promise((resolve, reject) => {
    const probe = () => {
      const request = http.get(url, (response) => {
        response.resume()
        resolve(true)
      })

      request.on("error", (error) => {
        if (Date.now() - startedAt > timeoutMs) {
          reject(error)
          return
        }
        setTimeout(probe, 300)
      })
    }

    probe()
  })
}

app.whenReady().then(async () => {
  installPackagedLogger()
  installContentSecurityPolicy()
  registerAssetProtocol()
  updater.setUpdateStatusBroadcaster(notifyUpdateStatus)

  try {
    loadRuntimeModules()
  } catch (error) {
    showPackagedStartupError("加载本地运行时模块失败", error)
    app.quit()
    return
  }

  // 启动后先做一次同步，保证 UI 初次读取就是最新目录。
  try {
    db.syncVaultToDatabase()
  } catch (error) {
    // 同步失败不再阻断启动：目录数据以文件系统为准，后续文件事件会重试同步。
    console.error("[hora] 初次同步失败(以文件系统为准继续启动):", error)
    if (app.isPackaged) {
      dialog.showErrorBox(
        "目录同步失败",
        `部分文件未能同步到索引，应用将继续启动。\n\n${error instanceof Error ? error.message : String(error)}\n\n日志目录：${path.join(app.getPath("userData"), "logs")}`,
      )
    }
  }

  try {
    // 空间配置与业务数据库共用同一个空间生命周期。
    const broadcastSync = (channel, value) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send(channel, value)
    }
    syncRuntime = createSyncRuntime({
      db, storage: safeStorage, foreground: () => Boolean(BrowserWindow.getFocusedWindow()),
      onStatus: (status) => broadcastSync("git-sync:status", status),
      onApplied: () => {
        notifyNotesChanged()
        broadcastSync("git-sync:applied")
      },
    })
    // 启动文件监听：任何 notes 目录变化都推送前端刷新。
    db.startNotesWatcher(() => {
      notifyNotesChanged()
      syncRuntime.onEdit()
    })
    mail.setNotificationClickHandler(openMailMessage)
    mail.startMailScheduler()

    registerDbIpc()
    syncRuntime.start()
    updater.scheduleConfiguredUpdateCheck()
  } catch (error) {
    showPackagedStartupError("初始化本地数据失败", error)
    app.quit()
    return
  }

  let rendererUrl = process.env.ELECTRON_RENDERER_URL || "http://localhost:3000"
  if (app.isPackaged) {
    try {
      rendererUrl = await startPackagedRendererServer()
    } catch (error) {
      showPackagedStartupError("启动生产渲染服务失败", error)
      app.quit()
      return
    }
  }

  if (app.isPackaged) {
    waitForServer(rendererUrl)
      .then(() => {
        createMainWindow(rendererUrl)
      })
      .catch((error) => {
        showPackagedStartupError("等待生产渲染服务失败", error)
        app.quit()
      })
  } else {
    createMainWindow(rendererUrl)
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(rendererUrl)
    }
  })
})

process.on("uncaughtException", (error) => {
  console.error("[hora] uncaughtException:", error)
})

process.on("unhandledRejection", (reason) => {
  console.error("[hora] unhandledRejection:", reason)
})

// Cmd+Q 同样先确认数据落盘，只有确定退出后才停止邮件调度。
app.on("before-quit", (event) => {
  const win = mainWindow
  if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
    event.preventDefault()
    requestWindowFlush(win, () => {
      win.destroy()
      app.quit()
    })
    return
  }
  syncRuntime?.stop()
  mail?.stopMailScheduler?.()
})

// 前台恢复时补拉一次，运行层会限制短时间重复检查。
app.on("browser-window-focus", () => syncRuntime?.onFocus())

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit()
  }
})
