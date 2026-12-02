const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { DatabaseSync } = require("node:sqlite")
const test = require("node:test")
const { runInNewContext } = require("node:vm")

// 在内存数据库执行实际应用 SQL 和初始化脚本，不读写用户空间。
function openFixture(t) {
  const database = new DatabaseSync(":memory:")
  t.after(() => database.close())
  const root = path.join(__dirname, "../electron")
  database.exec(fs.readFileSync(path.join(root, "resources/sql/init_local_full.sql"), "utf8"))
  database.exec(fs.readFileSync(path.join(__dirname, "fixtures/workspace-demo.sql"), "utf8"))
  const filename = path.join(root, "db.cjs")
  const module = { exports: {} }
  runInNewContext(fs.readFileSync(filename, "utf8") + "\ngetDb = () => database", {
    require(name) { return name.startsWith("node:") ? require(name) : {} },
    module,
    database,
  }, { filename })
  return { database, db: module.exports }
}

test("旧邮件可分页和搜索，已排队的移动在同步后保留", (t) => {
  const { database, db } = openFixture(t)
  database.exec(`
    INSERT INTO mail_accounts (id, email_address, imap_host, smtp_host, username)
      VALUES ('account', 'user@example.test', 'imap.example.test', 'smtp.example.test', 'user');
    INSERT INTO mail_folders (id, account_id, path, name) VALUES ('inbox', 'account', 'INBOX', 'Inbox');
  `)
  for (let index = 1; index <= 110; index += 1) {
    const time = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString()
    db.upsertMailMessage({ id: `mail-${index}`, accountId: "account", folderId: "inbox", messageUid: index,
      subject: `Mail ${index}`, receivedAt: time }, { skipCountRefresh: true })
  }
  db.saveMailBody({ messageId: "mail-1", textBody: "独立正文关键字" })
  assert.equal(db.listMailMessages({ folderId: "inbox", limit: 50, offset: 100 }).length, 10)
  assert.equal(db.listMailMessages({ folderId: "inbox", search: "正文关键字" })[0].id, "mail-1")

  db.updateMailMessageSyncResult("mail-1", { ok: false, pendingAction: "move:archive", lastError: "网络中断" })
  db.upsertMailMessage({ accountId: "account", folderId: "inbox", messageUid: 1 }, { skipCountRefresh: true })
  db.updateMailMessageState({ messageId: "mail-1", isRead: true })
  assert.equal(db.getMailMessage("mail-1").pendingAction, "move:archive")
})

test("任务撤销只恢复仍属于有效项目的软删除记录", (t) => {
  const { database, db } = openFixture(t)
  database.exec(`
    INSERT INTO projects (id, workspace_id, title) VALUES ('project', 'ws_local_default', 'Project');
    INSERT INTO tasks (id, project_id, title) VALUES ('task', 'project', 'Task');
  `)
  assert.equal(db.restoreTask("task"), false)
  db.deleteTask("task")
  assert.equal(db.restoreTask("task"), true)
  db.deleteTask("task")
  database.exec("UPDATE projects SET is_deleted = 1 WHERE id = 'project'")
  assert.equal(db.restoreTask("task"), false)
})

test("桌面工作区快照保留旧记录 ID，应用项目和任务时保持外键与现有色彩", (t) => {
  const { database } = openFixture(t)
  const { applyBusinessRecords, portableID, snapshot, matchesSnapshot } = require("../electron/sync-workspace.cjs")
  const sql = {
    prepare: (...args) => database.prepare(...args),
    transaction: (action) => () => {
      database.exec("BEGIN")
      try {
        action()
        database.exec("COMMIT")
      } catch (error) {
        database.exec("ROLLBACK")
        throw error
      }
    },
  }
  const notes = { listNoteNodes: () => [], readNoteContent: () => "" }
  database.exec("INSERT INTO projects (id, workspace_id, title, color) VALUES ('legacy-project', 'ws_local_default', 'PC 项目', '#123456')")
  const state = snapshot(sql, notes)
  const parent = portableID("legacy-project")
  const taskID = "906dd065-00f0-4fce-a359-7f8a127925b1"
  const records = [
    ...state.records.map((row) => row.id === parent ? { ...row, fields: { ...row.fields, title: "手机改名" } } : row),
    { id: taskID, kind: "task", deleted: false, fields: { parentID: parent, title: "手机任务", body: "", status: "todo", priority: "normal" } },
  ]
  applyBusinessRecords(sql, records, state.localIDs)
  assert.equal(database.prepare("SELECT title, color FROM projects WHERE id = 'legacy-project'").get().title, "手机改名")
  assert.equal(database.prepare("SELECT color FROM projects WHERE id = 'legacy-project'").get().color, "#123456")
  assert.equal(database.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskID).project_id, "legacy-project")
  assert.equal(matchesSnapshot(sql, notes, [], state.records), false)
  const current = snapshot(sql, notes)
  assert.throws(() => applyBusinessRecords(sql, records.map((row) => row.id === taskID
    ? { ...row, fields: { ...row.fields, parentID: taskID } } : row), current.localIDs), /关系/)
  assert.equal(database.prepare("SELECT project_id FROM tasks WHERE id = ?").get(taskID).project_id, "legacy-project")
  // 旧记录不带颜色时保留本机颜色，明确空值才表示清除。
  const legacy = current.records.map((row) => {
    if (row.id !== parent) return row
    const { color, ...fields } = row.fields
    return { ...row, fields }
  })
  applyBusinessRecords(sql, legacy, current.localIDs)
  assert.equal(database.prepare("SELECT color FROM projects WHERE id = 'legacy-project'").get().color, "#123456")
  const colored = current.records.map((row) => row.id === parent ? { ...row, fields: { ...row.fields, color: "#8CC9A1" } } : row)
  applyBusinessRecords(sql, colored, current.localIDs)
  assert.equal(snapshot(sql, notes).records.find((row) => row.id === parent).fields.color, "#8CC9A1")
  const cleared = colored.map((row) => row.id === parent ? { ...row, fields: { ...row.fields, color: "" } } : row)
  applyBusinessRecords(sql, cleared, current.localIDs)
  assert.equal(database.prepare("SELECT color FROM projects WHERE id = 'legacy-project'").get().color, null)
  assert.equal(snapshot(sql, notes, colored).records.find((row) => row.id === parent).fields.color, "")
})

// 使用实际工作区适配器验证排序号和需求日期的往返持久化。
test("桌面同步项目内顺序、需求开始日期和删除标记", (t) => {
  const { database, db } = openFixture(t)
  const { snapshot, applyBusinessRecords, portableID } = require("../electron/sync-workspace.cjs")
  const sql = {
    prepare: (...args) => database.prepare(...args),
    transaction: (action) => () => {
      database.exec("BEGIN")
      try { action(); database.exec("COMMIT") }
      catch (error) { database.exec("ROLLBACK"); throw error }
    },
  }
  const notes = { listNoteNodes: () => [] }
  database.exec(`
    INSERT INTO projects (id, workspace_id, title) VALUES ('project', 'ws_local_default', '项目');
    INSERT INTO requirements (id, project_id, title, sort_order) VALUES
      ('first', 'project', '第一个', 9), ('second', 'project', '第二个', 20);
  `)
  const prior = snapshot(sql, notes)
  const first = portableID("first")
  const second = portableID("second")
  assert.equal(prior.records.find(({ id }) => id === first).fields.sortOrder, "1")
  const modified = prior.records.map((row) => row.id === first
    ? { ...row, fields: { ...row.fields, sortOrder: "2", start: "2026-12-05" } }
    : row.id === second ? { ...row, fields: { ...row.fields, sortOrder: "1" } } : row)
  applyBusinessRecords(sql, modified, prior.localIDs)
  assert.deepEqual(database.prepare("SELECT id FROM requirements WHERE project_id = 'project' ORDER BY sort_order").all().map(({ id }) => id),
    ["second", "first"])
  assert.deepEqual(snapshot(sql, notes).records, modified)
  database.exec("UPDATE requirements SET is_deleted = 1 WHERE id = 'first'")
  const tombstone = snapshot(sql, notes, modified).records.find(({ id }) => id === first)
  assert.equal(tombstone.deleted, true)
  assert.deepEqual(tombstone.fields, modified.find(({ id }) => id === first).fields)
  const own = db.createRequirement({ projectId: "project", title: "桌面日期", startedAt: "2026-12-06", dueAt: "2026-12-07" })
  assert.equal(own.startedAt, "2026-12-06")
  const cleared = db.updateRequirement({ id: own.id, startedAt: null })
  assert.equal(cleared.startedAt, null)
  assert.equal(cleared.dueAt, "2026-12-07")
})

// 最终名称唯一时，允许两个项目在一批同步写回中交换名称。
test("桌面同步保留合法的项目换名批次", (t) => {
  const { database } = openFixture(t)
  const { snapshot, applyBusinessRecords, portableID } = require("../electron/sync-workspace.cjs")
  const sql = {
    prepare: (...args) => database.prepare(...args),
    transaction: (action) => () => {
      database.exec("BEGIN")
      try { action(); database.exec("COMMIT") }
      catch (error) { database.exec("ROLLBACK"); throw error }
    },
  }
  database.exec(`
    INSERT INTO projects (id, workspace_id, title) VALUES
      ('swap-a', 'ws_local_default', '编号甲'), ('swap-b', 'ws_local_default', '编号乙');
  `)
  const prior = snapshot(sql, { listNoteNodes: () => [] })
  const names = new Map([[portableID("swap-a"), "编号乙"], [portableID("swap-b"), "编号甲"]])
  const merged = prior.records.map((row) => names.has(row.id)
    ? { ...row, fields: { ...row.fields, title: names.get(row.id) } } : row)
  applyBusinessRecords(sql, merged, prior.localIDs)
  assert.deepEqual(database.prepare("SELECT title FROM projects WHERE id LIKE 'swap-%' ORDER BY id").all()
    .map(({ title }) => title), ["编号乙", "编号甲"])
})

test("桌面同步写回 Markdown、移动目录、保存关联，并回滚错误批次", (t) => {
  const { database } = openFixture(t)
  const os = require("node:os")
  const { snapshot, applyWorkspaceRecords, portableID } = require("../electron/sync-workspace.cjs")
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), "hora-sync-notes-"))
  t.after(() => fs.rmSync(vault, { recursive: true, force: true }))
  // 用保存点模拟 better-sqlite3 的嵌套事务。
  let depth = 0
  const sql = {
    exec: (...args) => database.exec(...args),
    prepare: (...args) => database.prepare(...args),
    transaction: (action) => () => {
      const name = "sync_" + (++depth)
      database.exec("SAVEPOINT " + name)
      try {
        action()
        database.exec("RELEASE " + name)
      } catch (error) {
        database.exec("ROLLBACK TO " + name)
        database.exec("RELEASE " + name)
        throw error
      } finally {
        depth -= 1
      }
    },
  }
  const notes = {
    getVaultPath: () => vault,
    listNoteNodes: () => database.prepare("SELECT id, node_type AS nodeType, title, parent_id AS parentId, file_path AS filePath FROM note_nodes WHERE is_deleted = 0 AND file_path IS NOT NULL").all(),
    readNoteContent: (id) => fs.readFileSync(path.join(vault, database.prepare("SELECT file_path FROM note_nodes WHERE id = ?").get(id).file_path), "utf8"),
  }
  const folder = "906dd065-00f0-4fce-a359-7f8a127925b1"
  const note = "906dd065-00f0-4fce-a359-7f8a127925b2"
  const project = portableID("legacy-sync-project")
  database.exec("INSERT INTO projects (id, workspace_id, title) VALUES ('legacy-sync-project', 'ws_local_default', '同步项目')")
  fs.mkdirSync(path.join(vault, "notes"))
  const base = snapshot(sql, notes).records
  const created = [
    ...base,
    { id: folder, kind: "folder", deleted: false, fields: { title: "原目录", body: "", status: "", priority: "normal" } },
    { id: note, kind: "note", deleted: false, fields: { title: "笔记", body: "手机创建", parentID: folder, status: "", priority: "normal" } },
    { id: `link-${note}-${project}`, kind: "link", deleted: false, fields: { noteID: note, targetID: project } },
  ]
  applyWorkspaceRecords(sql, notes, [], base, created)
  assert.equal(fs.readFileSync(path.join(vault, "notes", "原目录", "笔记.md"), "utf8"), "手机创建")
  assert.equal(database.prepare("SELECT project_id FROM note_project_links WHERE note_id = ?").get(note).project_id, "legacy-sync-project")

  const beforeMove = snapshot(sql, notes).records
  const moved = beforeMove.map((row) => row.id === folder ? { ...row, fields: { ...row.fields, title: "新目录" } }
    : row.id === note ? { ...row, fields: { ...row.fields, body: "手机修改" } } : row)
  const invalid = moved.map((row) => row.kind === "link" ? { ...row, id: "invalid-link" } : row)
  assert.throws(() => applyWorkspaceRecords(sql, notes, [], beforeMove, invalid), /关联/)
  assert.equal(fs.readFileSync(path.join(vault, "notes", "原目录", "笔记.md"), "utf8"), "手机创建")
  assert.equal(fs.existsSync(path.join(vault, "notes", "新目录")), false)
  assert.deepEqual(snapshot(sql, notes).records, beforeMove)

  applyWorkspaceRecords(sql, notes, [], beforeMove, moved)
  assert.equal(fs.readFileSync(path.join(vault, "notes", "新目录", "笔记.md"), "utf8"), "手机修改")
  assert.equal(database.prepare("SELECT parent_id FROM note_nodes WHERE id = ?").get(note).parent_id, folder)
  const beforeDelete = snapshot(sql, notes).records
  applyWorkspaceRecords(sql, notes, [], beforeDelete,
    beforeDelete.map((row) => row.id === note || row.kind === "link" ? { ...row, deleted: true } : row))
  assert.equal(fs.existsSync(path.join(vault, "notes", "新目录", "笔记.md")), false)
  assert.equal(database.prepare("SELECT is_deleted FROM note_nodes WHERE id = ?").get(note).is_deleted, 1)
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM note_project_links WHERE note_id = ?").get(note).count, 0)
})

// 在独立进程内走真实写回路径，并在 SQLite 提交前后分别发送 SIGKILL。
test("桌面强制结束后恢复 Markdown 与 SQLite 一致", { skip: process.platform === "win32" }, (t) => {
  const { spawnSync } = require("node:child_process")
  const os = require("node:os")
  const { recoverFileTransactions } = require("../electron/sync-file-transaction.cjs")
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "hora-kill-sync-"))
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }))
  const vault = path.join(fixture, "vault")
  const databasePath = path.join(fixture, "hora.db")
  const noteID = "906dd065-00f0-4fce-a359-7f8a127925b2"
  const oldPath = path.join(vault, "notes", "初始.md")
  const newPath = path.join(vault, "notes", "改名.md")
  const modulePath = require.resolve("../electron/sync-notes.cjs")
  const recoveryModule = require.resolve("../electron/sync-file-transaction.cjs")
  fs.mkdirSync(path.dirname(oldPath), { recursive: true })
  fs.writeFileSync(oldPath, "原始笔记")
  const sql = fs.readFileSync(path.join(__dirname, "../electron/resources/sql/init_local_full.sql"), "utf8")
  const initial = new DatabaseSync(databasePath)
  initial.exec(sql)
  initial.prepare(`INSERT INTO note_nodes (id, workspace_id, node_type, title, file_path, created_by, updated_by)
    VALUES (?, 'ws_local_default', 'file', '初始', 'notes/初始.md', 'local_owner', 'local_owner')`).run(noteID)
  initial.close()

  const child = `
    const fs = require("node:fs")
    const { DatabaseSync } = require("node:sqlite")
    const { applyNotes } = require(process.argv[1])
    const [databasePath, vault, mode, noteID, newPath, recoveryModule] = process.argv.slice(2)
    const database = new DatabaseSync(databasePath)
    if (mode === "during-recovery") {
      const rename = fs.renameSync
      fs.renameSync = (source, destination) => {
        rename(source, destination)
        if (require("node:path").basename(source).startsWith("restore-")) process.kill(process.pid, "SIGKILL")
      }
      require(recoveryModule).recoverFileTransactions(database, vault)
      process.exit(0)
    }
    let depth = 0
    const sql = {
      exec: (...args) => database.exec(...args),
      prepare: (...args) => database.prepare(...args),
      transaction: (action) => () => {
        const savepoint = "write_" + ++depth
        database.exec("SAVEPOINT " + savepoint)
        action()
        database.exec("RELEASE " + savepoint)
        if (--depth === 0 && mode === "after-commit") process.kill(process.pid, "SIGKILL")
      },
    }
    if (mode === "before-commit") {
      const rename = fs.renameSync
      fs.renameSync = (source, destination) => {
        rename(source, destination)
        if (destination === newPath && require("node:path").basename(source).startsWith("new-")) {
          process.kill(process.pid, "SIGKILL")
        }
      }
    }
    const prior = { id: noteID, kind: "note", deleted: false, fields: { title: "初始", body: "原始笔记" } }
    const updated = { ...prior, fields: { title: "改名", body: "同步正文" } }
    applyNotes({ db: sql, vault, records: [updated], current: [prior], localIDs: new Map([[noteID, noteID]]), applyBusiness() {} })
  `

  for (const mode of ["before-commit", "after-commit"]) {
    const result = spawnSync(process.execPath, ["-e", child, modulePath, databasePath, vault, mode, noteID, newPath, recoveryModule])
    assert.equal(result.signal, "SIGKILL", result.stderr?.toString())
    assert.equal(fs.readFileSync(newPath, "utf8"), "同步正文")
    assert.equal(fs.existsSync(oldPath), false)
    if (mode === "before-commit") {
      // 再次中断逆操作，下次启动仍能从已经恢复的正文继续。
      const interrupted = spawnSync(process.execPath,
        ["-e", child, modulePath, databasePath, vault, "during-recovery", noteID, newPath, recoveryModule])
      assert.equal(interrupted.signal, "SIGKILL", interrupted.stderr?.toString())
      assert.equal(fs.readFileSync(newPath, "utf8"), "原始笔记")
    }
    const reopened = new DatabaseSync(databasePath)
    try {
      recoverFileTransactions(reopened, vault)
      recoverFileTransactions(reopened, vault)
      const committed = mode === "after-commit"
      assert.equal(fs.readFileSync(committed ? newPath : oldPath, "utf8"), committed ? "同步正文" : "原始笔记")
      assert.equal(fs.existsSync(committed ? oldPath : newPath), false)
      assert.equal(reopened.prepare("SELECT file_path FROM note_nodes WHERE id = ?").get(noteID).file_path,
        committed ? "notes/改名.md" : "notes/初始.md")
      assert.deepEqual(fs.readdirSync(vault), ["notes"])
    } finally { reopened.close() }
  }
})

// 执行应用真实初始化入口，并把 SQLite 接口映射到测试运行时。
test("桌面空白空间实际初始化成功，可接收已有仓库且迁移时保留同步日志", async (t) => {
  const os = require("node:os")
  const { createSyncRuntime } = require("../electron/sync-runtime.cjs")
  const { reconcile } = require("../electron/sync-session.cjs")
  const { newRecoveryKey, seal, open } = require("../electron/sync-crypto.cjs")
  const { createHash } = require("node:crypto")
  const electron = path.join(__dirname, "../electron")
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "hora-pairing-space-"))
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }))
  const app = { getAppPath: () => path.join(electron, ".."), getPath: () => fixture, isPackaged: false }
  const modules = { electron: { app } }
  function load(name) {
    const filename = path.join(electron, name)
    const module = { exports: {} }
    runInNewContext(fs.readFileSync(filename, "utf8"), {
      module, process, Buffer, TextDecoder, Error, console,
      require: (specifier) => modules[specifier] ?? (specifier.startsWith(".")
        ? require(path.join(electron, specifier)) : require(specifier)),
    }, { filename })
    return module.exports
  }
  class TestDB {
    constructor(name) { this.database = new DatabaseSync(name); this.depth = 0 }
    prepare(query) { return this.database.prepare(query) }
    exec(query) { return this.database.exec(query) }
    close() { this.database.close() }
    pragma(command, options) {
      const statement = this.database.prepare("PRAGMA " + command)
      return options?.simple ? Object.values(statement.get() || {})[0] : statement.all()
    }
    transaction(action) {
      return () => {
        const point = "test_" + ++this.depth
        this.exec("SAVEPOINT " + point)
        try { action(); this.exec("RELEASE " + point) }
        catch (error) {
          this.exec("ROLLBACK TO " + point)
          this.exec("RELEASE " + point)
          throw error
        } finally { this.depth -= 1 }
      }
    }
  }
  const space = load("space.cjs")
  modules["./space.cjs"] = space
  modules["better-sqlite3"] = TestDB
  modules.chokidar = {}
  const db = load("db.cjs")
  const source = path.join(fixture, "first")
  const target = path.join(fixture, "moved")
  space.createSpace({ name: "测试配对", rootPath: source })
  db.syncVaultToDatabase()
  assert.equal(db.getWorkspaceSyncRecords([]).length, 0)
  assert.deepEqual(fs.readdirSync(path.join(source, "vault", "notes")), [])

  // 两端共用隔离目录，使用内容摘要模拟 Git 的文件版本。
  const found = path.join(fixture, "repository")
  fs.mkdirSync(found)
  const swiftFixture = process.env.HORA_SYNC_SWIFT_FIXTURE
  const workspaceFile = path.join(fixture, "phone", "workspaces.json")
  const { execFileSync } = require("node:child_process")
  const repository = {
    privateBranch: async () => "main",
    async read(name) {
      const file = path.join(found, name)
      if (!fs.existsSync(file)) return null
      const data = fs.readFileSync(file)
      return { data, revision: createHash("sha256").update(data).digest("hex") }
    },
    async write(name, _branch, data, expected) {
      if ((await this.read(name))?.revision !== expected) return "conflict"
      fs.writeFileSync(path.join(found, name), data)
      return "written"
    },
  }
  const recoveryKey = newRecoveryKey()
  const spaceID = createHash("sha256").update("hora-sync-space-v1\0").update(recoveryKey).digest("hex")
  const runPhone = (base, action) => JSON.parse(execFileSync(swiftFixture, {
    input: JSON.stringify({ folder: found, key: recoveryKey, spaceID, base, local: [], loseResponse: false, workspaceFile, ...action }),
    encoding: "utf8",
  }))
  const key = newRecoveryKey()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => seal(Buffer.from(value), key, "desktop", "ledger"),
    decryptString: (value) => open(value, key, "desktop", "ledger").toString(),
  }
  const start = () => createSyncRuntime({
    db, storage, foreground: () => true, onStatus() {}, onApplied() {}, repositoryFactory: () => repository,
  })
  const noteID = "906dd065-00f0-4fce-a359-7f8a127925b2"
  const projectID = "906dd065-00f0-4fce-a359-7f8a127925b3"
  const linkID = `link-${noteID}-${projectID}`
  const records = [
    { id: noteID, kind: "note", deleted: false,
      fields: { title: "手机笔记", body: "从手机发布", status: "", priority: "normal" } },
    { id: projectID, kind: "project", deleted: false,
      fields: { title: "同步项目", body: "", status: "active", priority: "normal", sortOrder: "1" } },
    { id: linkID, kind: "link", deleted: false, fields: { noteID, targetID: projectID } },
  ]
  await reconcile({ repository, recoveryKey, spaceID, base: [], local: records })
  const runtime = start()
  await runtime.configure({ url: "https://github.com/example/private", token: "fixture", recoveryKey })
  const firstSync = await runtime.run()
  assert.equal(firstSync.state, "synced", firstSync.message)
  assert.equal(fs.readFileSync(path.join(source, "vault", "notes", "手机笔记.md"), "utf8"), "从手机发布")

  if (swiftFixture) {
    assert.deepEqual(runPhone([]).records, records)
    assert.match(fs.readFileSync(workspaceFile, "utf8"), /从手机发布/)
  }

  // 更换路径后使用原有配置接续拉取，且保留根目录中的用户文件。
  const state = fs.readFileSync(path.join(source, ".hora-git-sync"))
  fs.writeFileSync(path.join(source, "user-keeps.txt"), "保留")
  db.resetRuntime()
  space.moveCurrentSpaceRootPath(target)
  assert.deepEqual(fs.readFileSync(path.join(target, ".hora-git-sync")), state)
  assert.equal(fs.existsSync(path.join(source, ".hora-git-sync")), false)
  assert.equal(fs.readFileSync(path.join(source, "user-keeps.txt"), "utf8"), "保留")
  db.syncVaultToDatabase()
  const changed = records.map((record) => record.id === noteID
    ? { ...record, fields: { ...record.fields, body: "迁移后继续拉取" } } : record)
  if (swiftFixture) {
    // 在新的 Swift 进程里打开已保存的 iPhone 空间并修改正文。
    assert.deepEqual(runPhone(records, { noteEdit: { id: noteID, body: "迁移后继续拉取" } }).records, changed)
  } else {
    await reconcile({ repository, recoveryKey, spaceID, base: records, local: changed })
  }
  const resumed = await start().run()
  assert.equal(resumed.state, "synced", resumed.message)
  assert.equal(fs.readFileSync(path.join(target, "vault", "notes", "手机笔记.md"), "utf8"), "迁移后继续拉取")
  if (swiftFixture) {
    db.saveNoteContent({ noteId: noteID, content: "电脑又修改了正文" })
    const returned = await start().run()
    assert.equal(returned.state, "synced", returned.message)
    const roundTrip = runPhone(changed)
    assert.equal(roundTrip.records.find(({ id }) => id === noteID).fields.body, "电脑又修改了正文")
    assert.match(fs.readFileSync(workspaceFile, "utf8"), /电脑又修改了正文/)

    // 另一台设备离线仍持有旧正文时，手机删除必须传播墓碑。
    const beforeDelete = roundTrip.records
    const removed = runPhone(beforeDelete, { trashNote: noteID })
    assert.equal(removed.records.find(({ id }) => id === noteID).deleted, true)
    const suspendedLink = removed.records.find(({ id }) => id === linkID)
    assert.equal(suspendedLink.deleted, true)
    assert.equal(suspendedLink.fields.suspended, "1")
    const deleted = await start().run()
    assert.equal(deleted.state, "synced", deleted.message)
    assert.equal(fs.existsSync(path.join(target, "vault", "notes", "手机笔记.md")), false)
    const trash = db.listTrashEntries().find((item) => item.originalPath === "notes/手机笔记.md")
    assert.ok(trash?.exists)
    const stale = await reconcile({ repository, recoveryKey, spaceID, base: beforeDelete, local: beforeDelete })
    assert.equal(stale.records.find(({ id }) => id === noteID).deleted, true)
    const offlineEdit = beforeDelete.map((item) => item.id === noteID
      ? { ...item, fields: { ...item.fields, body: "旧设备离线编辑" } } : item)
    const conflict = await reconcile({ repository, recoveryKey, spaceID, base: beforeDelete, local: offlineEdit })
    assert.equal(conflict.status, "conflict")
    assert.equal(conflict.conflicts[0].remote.deleted, true)

    // 只有用户明确从回收站恢复，才会重新发布同一笔记 ID。
    assert.equal(db.restoreTrashEntry(trash.itemName), true)
    const restored = await start().run()
    assert.equal(restored.state, "synced", restored.message)
    const phoneRestored = runPhone(removed.records)
    assert.equal(phoneRestored.records.find(({ id }) => id === noteID).deleted, false)
    assert.equal(phoneRestored.records.find(({ id }) => id === noteID).fields.body, "电脑又修改了正文")
    assert.deepEqual(phoneRestored.records.find(({ id }) => id === linkID), records.find(({ id }) => id === linkID))
    // 笔记在回收站期间，另一端明确取消关联；再次恢复不应重新关联。
    const removedAgain = runPhone(phoneRestored.records, { trashNote: noteID })
    const explicit = removedAgain.records.map((item) => item.id === linkID
      ? { ...item, fields: { noteID, targetID: projectID } } : item)
    await reconcile({ repository, recoveryKey, spaceID, base: removedAgain.records, local: explicit })
    assert.equal((await start().run()).state, "synced")
    const afterUnlink = runPhone(removedAgain.records)
    assert.equal(afterUnlink.records.find(({ id }) => id === linkID).fields.suspended, undefined)
    const secondTrash = db.listTrashEntries().find((item) => item.originalPath === "notes/手机笔记.md")
    assert.equal(db.restoreTrashEntry(secondTrash.itemName), true)
    assert.equal((await start().run()).state, "synced")
    const afterRestore = runPhone(afterUnlink.records)
    assert.equal(afterRestore.records.find(({ id }) => id === linkID).deleted, true)
  }
  db.resetRuntime()
})
