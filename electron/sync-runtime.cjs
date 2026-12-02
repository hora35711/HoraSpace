// 工作区同步编排只运行于 Electron 主进程。凭据与版本日志不可由渲染器读取。
const fs = require("node:fs")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")
const { SyncRepository } = require("./sync-repository.cjs")
const { reconcile, createObjectCache, verifyPublication } = require("./sync-session.cjs")
const { newRecoveryKey, open, seal } = require("./sync-crypto.cjs")
const { merge, canonical, resolve, validateWorkspace } = require("../sync/protocol.cjs")

const editDelay = 15_000
const foregroundInterval = 300_000
const focusInterval = 60_000

function createSyncRuntime({ db, storage, onStatus, onApplied, foreground, repositoryFactory = (url, token) => new SyncRepository(url, token) }) {
  let timer
  let interval
  let running
  let queuedGeneration = null
  let netDebounce
  let updatingToken = false
  let lastCheck = 0
  let cache = createObjectCache()
  let generation = 0
  let status = { state: "idle", repository: null, branch: null, lastSynced: null, message: "", conflicts: [] }

  function root() { return db.getHoraDataPath() }
  function workingFile(directory) { return path.join(directory, ".hora-git-sync") }

  function secureStorage() {
    if (!storage.isEncryptionAvailable() || storage.getSelectedStorageBackend?.() === "basic_text") {
      throw new Error("系统凭据库不可用，无法保存同步配置")
    }
  }

  function load(directory) {
    const file = workingFile(directory)
    if (!fs.existsSync(file)) return null
    secureStorage()
    // 区分磁盘访问和解密故障。只有后者允许凭原恢复密钥重新绑定。
    const encrypted = fs.readFileSync(file)
    try { return JSON.parse(storage.decryptString(encrypted)) }
    catch {
      const error = new Error("本机钥匙串无法解开旧同步配置。可用原来保存配置的 Hora 版本重试，或使用原恢复密钥重新连接。")
      error.code = "HORA_SYNC_CREDENTIALS_UNREADABLE"
      throw error
    }
  }

  function bindingForSetup(directory, repair) {
    try {
      if (load(directory)) throw new Error("当前空间已有同步配置，请先断开")
      return null
    } catch (error) {
      if (!repair || error.code !== "HORA_SYNC_CREDENTIALS_UNREADABLE") throw error
      return fs.readFileSync(workingFile(directory))
    }
  }

  function save(directory, state) {
    secureStorage()
    const temporary = workingFile(directory) + "-" + randomUUID()
    try {
      const fd = fs.openSync(temporary, "wx", 0o600)
      try {
        fs.writeFileSync(fd, storage.encryptString(JSON.stringify(state)))
        fs.fsyncSync(fd)
      } finally {
        fs.closeSync(fd)
      }
      fs.renameSync(temporary, workingFile(directory))
    } catch {
      throw new Error("无法保存同步配置，请检查系统钥匙串和空间目录的写入权限")
    } finally {
      fs.rmSync(temporary, { force: true })
    }
  }

  function publish(state, settings, message = "", conflicts = []) {
    status = { state, repository: settings?.url || null, branch: settings?.branch || null, lastSynced: settings?.lastSynced || null, message, conflicts }
    onStatus(status)
    return status
  }

  async function configure({ url, token, recoveryKey, allowMerge, repair }) {
    if (running || updatingToken) throw new Error("同步进行中，请稍后再试")
    const directory = root()
    const previous = bindingForSetup(directory, repair === true)
    const cleanURL = typeof url === "string" ? url.trim() : ""
    const cleanToken = typeof token === "string" ? token.trim() : ""
    const repository = repositoryFactory(cleanURL, cleanToken)
    const suppliedKey = typeof recoveryKey === "string" ? recoveryKey.trim() : ""
    if (previous && !suppliedKey) throw new Error("请填写这个仓库原来的恢复密钥")
    const key = suppliedKey || newRecoveryKey()
    // 密钥格式与仓库权限在存储之前校验。始终由恢复码派生同一空间同步标识。
    const spaceID = createHash("sha256").update("hora-sync-space-v1\0").update(key).digest("hex")
    seal(Buffer.alloc(0), key, spaceID, "index")
    const startGeneration = generation
    const branch = await repository.privateBranch()
    if (root() !== directory || startGeneration !== generation) throw new Error("配置期间空间已切换")
    // 绑定已有仓库先验证密钥，首次合并已有本地内容需要明确授权。
    const head = await repository.read("index.bin", branch)
    if (previous && !head) throw new Error("无法找到原仓库的同步索引，旧配置已保留")
    if (head) {
      try { open(head.data, key, spaceID, "index") }
      catch { throw new Error("恢复密钥与仓库数据不匹配，请检查后重试") }
    }
    if (root() !== directory || startGeneration !== generation) throw new Error("配置期间空间已切换")
    const current = bindingForSetup(directory, repair === true)
    if (Boolean(current) !== Boolean(previous) || (current && !current.equals(previous))) {
      throw new Error("验证期间本机同步配置已变化，请重试")
    }
    if (head && db.getWorkspaceSyncRecords([]).length && allowMerge !== true) {
      throw new Error("本地和仓库已有内容。请使用空白空间，或确认合并两端数据。")
    }
    // 验证成功后保留旧密文。写入失败时原配置仍在原位。
    if (previous) fs.writeFileSync(workingFile(directory) + ".backup-" + randomUUID(), previous, { flag: "wx", mode: 0o600 })
    save(directory, { url: cleanURL, token: cleanToken, key, spaceID, branch, base: [], lastSynced: null, pending: null })
    publish("ready", { url: cleanURL, branch })
    return { status, recoveryKey: key }
  }

  // 令牌轮换保留同步基线和待写回记录，旧令牌在新凭据验证成功前仍可用。
  async function updateToken(rawToken) {
    if (running || updatingToken) throw new Error("同步正在处理，请稍后再试")
    const token = typeof rawToken === "string" ? rawToken.trim() : ""
    if (!token) throw new Error("请输入新令牌")
    const directory = root()
    const startGeneration = generation
    const settings = load(directory)
    if (!settings) throw new Error("当前空间尚未连接同步")
    updatingToken = true
    try {
      const repository = repositoryFactory(settings.url, token)
      if (await repository.privateBranch() !== settings.branch) throw new Error("仓库默认分支已变化，请核对仓库配置")
      const head = await repository.read("index.bin", settings.branch)
      if (head) open(head.data, settings.key, settings.spaceID, "index")
      if (directory !== root() || generation !== startGeneration) throw new Error("验证令牌期间空间已切换")
      save(directory, { ...settings, token })
    } finally {
      updatingToken = false
      if (generation !== startGeneration) void run()
    }
    return run()
  }

  function recover(directory, settings, choices) {
    if (!settings.pending) return { settings, conflicts: [] }
    const { expected, records } = settings.pending
    const local = db.getWorkspaceSyncRecords(settings.base)
    // 本机可能在网络返回后又有编辑。以提交前快照进行三方合并，独立改动留待下一轮上传。
    const applied = resolve(merge(expected, local, records), choices)
    if (applied.conflicts.length) return applied
    const issue = validateWorkspace(applied.records)
    if (issue) throw new Error(issue)
    if (canonical(local) !== canonical(applied.records)) {
      db.applyWorkspaceSyncRecords(settings.base, local, applied.records)
      onApplied()
    }
    const next = { ...settings, pending: null, base: records, lastSynced: new Date().toISOString() }
    save(directory, next)
    return { settings: next, conflicts: [] }
  }

  async function run(choices) {
    if (updatingToken) return status
    if (running) {
      if (choices) throw new Error("同步进行中，请稍后提交选择")
      return running
    }
    const directory = root()
    const startGeneration = generation
    const stillCurrent = () => startGeneration === generation && directory === root()
    const task = async () => {
      let settings
      try {
        settings = load(directory)
        if (!settings) return publish("idle", null)
        lastCheck = Date.now()
        publish("syncing", settings)
        const repository = repositoryFactory(settings.url, settings.token)
        if (settings.intent) {
          const intent = settings.intent
          const published = await verifyPublication({
            repository, branch: settings.branch, recoveryKey: settings.key, spaceID: settings.spaceID, intent,
          })
          if (!stillCurrent()) return status
          settings = { ...settings, intent: null, pending: published ? { expected: intent.expected, records: intent.records } : null }
          save(directory, settings)
        }
        const wasPending = Boolean(settings.pending)
        const recovered = recover(directory, settings, choices)
        if (recovered.conflicts.length) return publish("conflict", settings, "两端版本均已保留，请选择要保留的版本。", recovered.conflicts)
        settings = recovered.settings
        // 已用于待应用版本的选择不可用于更新后的仓库冲突。
        const remoteChoices = wasPending ? undefined : choices
        const expected = db.getWorkspaceSyncRecords(settings.base)
        const result = await reconcile({
          repository, recoveryKey: settings.key,
          spaceID: settings.spaceID, base: settings.base, local: expected, expectedBranch: settings.branch, choices: remoteChoices, cachedObjects: cache,
          onIntent: (intent) => {
            if (!fs.existsSync(workingFile(directory))) throw new Error("同步空间已移除或迁移")
            settings = { ...settings, intent: intent ? { ...intent, expected } : null }
            save(directory, settings)
          },
        })
        // 即便切换空间，也只把已发布结果记录到原空间。回到原空间时继续应用。
        if (result.conflicts.length) {
          return stillCurrent() ? publish("conflict", settings, "两端版本均已保留，请选择要保留的版本。", result.conflicts) : status
        }
        if (directory !== root() || startGeneration !== generation) {
          // 空间可能已被迁移或删除，不能重新创建旧路径或向新空间写入。
          if (fs.existsSync(workingFile(directory))) {
            settings.intent = null
            settings.pending = { expected, records: result.records }
            save(directory, settings)
          }
          return status
        }
        settings.intent = null
        settings.pending = { expected, records: result.records }
        save(directory, settings)
        const applied = recover(directory, settings)
        if (applied.conflicts.length) return publish("conflict", settings, "同步期间内容又有修改，请查看最新冲突。", applied.conflicts)
        return publish("synced", applied.settings)
      } catch (error) {
        return stillCurrent() ? publish(error.code === "HORA_SYNC_CREDENTIALS_UNREADABLE" ? "locked" : "error", settings, error instanceof Error ? error.message : "同步失败") : status
      }
    }
    running = task()
    try { return await running } finally {
      running = null
      if (queuedGeneration === generation) {
        queuedGeneration = null
        void run()
      }
    }
  }

  // 运行中的请求不会吃掉新的编辑或重连事件，最多补一轮。
  function requestAutomaticRun() {
    if (running) queuedGeneration = generation
    else if (!updatingToken) void run()
  }

  function onReconnect() {
    clearTimeout(netDebounce)
    // 多个渲染窗口可能同时报告系统恢复联网。
    netDebounce = setTimeout(() => { if (foreground()) requestAutomaticRun() }, 500)
    netDebounce.unref?.()
  }

  function onEdit() {
    clearTimeout(timer)
    timer = setTimeout(requestAutomaticRun, editDelay)
    timer.unref?.()
  }

  function onFocus() {
    if (Date.now() - lastCheck >= focusInterval) void run()
  }

  function switchSpace() {
    generation += 1
    cache = createObjectCache()
    clearTimeout(timer)
    clearTimeout(netDebounce)
    lastCheck = 0
    publish("idle", null)
    requestAutomaticRun()
  }

  function start() {
    if (interval) return
    interval = setInterval(() => { if (foreground()) void run() }, foregroundInterval)
    interval.unref?.()
    void run()
  }

  function disconnect() {
    if (running || updatingToken) throw new Error("请在同步完成后断开")
    const directory = root()
    const settings = load(directory)
    if (settings?.pending || settings?.intent) throw new Error("还有待应用的同步版本，暂时无法断开")
    fs.rmSync(workingFile(directory), { force: true })
    cache = createObjectCache()
    clearTimeout(timer)
    return publish("idle", null)
  }

  function readStatus() {
    let settings
    try { settings = load(root()) } catch (error) {
      if (error.code !== "HORA_SYNC_CREDENTIALS_UNREADABLE") throw error
      return { ...status, state: "locked", repository: null, branch: null, message: error.message, conflicts: [] }
    }
    if (settings && !status.repository) return { ...status, state: "ready", repository: settings.url, branch: settings.branch, lastSynced: settings.lastSynced }
    return status
  }

  // 允许仍拥有授权的设备重新备份恢复密钥。
  function revealRecoveryKey() {
    const settings = load(root())
    if (!settings) throw new Error("当前空间尚未连接同步")
    return settings.key
  }

  function stop() {
    queuedGeneration = null
    clearTimeout(netDebounce)
    clearTimeout(timer)
    clearInterval(interval)
    interval = null
  }

  return { configure, updateToken, run, disconnect, readStatus, start, stop, switchSpace, onEdit, onFocus, onReconnect, revealRecoveryKey }
}

module.exports = { createSyncRuntime }
