const assert = require("node:assert/strict")
const { test } = require("node:test")
const { merge, resolve } = require("../sync/protocol.cjs")
const { newRecoveryKey, seal, open } = require("../electron/sync-crypto.cjs")
const { SyncRepository } = require("../electron/sync-repository.cjs")

// 模拟两台设备，不读写真实空间，也不访问任何仓库。
const note = (fields, deleted = false) => ({ id: "906dd065-00f0-4fce-a359-7f8a127925b1", kind: "note", deleted, fields: { body: "", ...fields } })

test("不同字段收敛，同一字段与删除冲突保留双方", () => {
  const base = note({ title: "原名", body: "内容" })
  const local = note({ title: "新名", body: "内容" })
  const remote = note({ title: "原名", body: "新内容" })
  assert.deepEqual(merge([base], [local], [remote]), {
    records: [note({ title: "新名", body: "新内容" })], conflicts: [],
  })
  assert.deepEqual(merge([base], [local], [note({ title: "另一名称", body: "内容" })]).conflicts[0].fields, ["title"])
  const result = merge([base], [local], [note({}, true)])
  assert.equal(result.conflicts[0].local.fields.title, "新名")
  assert.equal(result.conflicts[0].remote.deleted, true)
})

test("解决字段冲突时保留两端独立改动及清除操作", () => {
  const base = note({ title: "原名", body: "旧正文", start: "2026-12-01", due: "2026-12-07" })
  const local = note({ title: "本机标题", body: "旧正文", start: "2026-12-04" })
  const remote = note({ title: "仓库标题", body: "仓库正文", start: "2026-12-01", due: "2026-12-07" })
  const comparison = merge([base], [local], [remote])
  assert.deepEqual(comparison.conflicts[0].fields, ["title"])
  const choice = (side) => resolve(comparison, [{ conflict: comparison.conflicts[0], side }])
  assert.deepEqual(choice("remote").records, [note({ title: "仓库标题", body: "仓库正文", start: "2026-12-04" })])
  assert.deepEqual(choice("local").records, [note({ title: "本机标题", body: "仓库正文", start: "2026-12-04" })])
  const deleted = note({ ...base.fields }, true)
  const removed = merge([base], [local], [deleted])
  assert.deepEqual(resolve(removed, [{ conflict: removed.conflicts[0], side: "remote" }]).records, [deleted])
})

// 一端明确取消关系时，另一端回收笔记产生的暂时隐藏不能覆盖该操作。
test("明确取消关联优先于另一端暂时隐藏", () => {
  const active = { id: "link-note-project", kind: "link", deleted: false,
    fields: { noteID: "note", targetID: "project" } }
  const removed = { ...active, deleted: true }
  const suspended = { ...removed, fields: { ...active.fields, suspended: "1" } }
  assert.deepEqual(merge([active], [removed], [suspended]), { records: [removed], conflicts: [] })
  assert.deepEqual(merge([active], [suspended], [removed]), { records: [removed], conflicts: [] })
})

test("已知记录必须使用删除墓碑，缺失不会静默覆盖", () => {
  const base = note({ body: "内容" })
  const tombstone = note({}, true)
  assert.equal(merge([base], [tombstone], [base]).records[0].deleted, true)
  assert.equal(merge([base], [], [base]).conflicts.length, 1)
})

test("随机密钥和随机 nonce，错误密钥或替换对象不能解密", () => {
  const key = newRecoveryKey()
  const a = seal(Buffer.from("笔记"), key, "space", "note_1")
  const b = seal(Buffer.from("笔记"), key, "space", "note_1")
  assert.notDeepEqual(a, b)
  assert.equal(open(a, key, "space", "note_1").toString(), "笔记")
  assert.throws(() => open(a, key, "space", "note_2"))
  assert.throws(() => open(a, newRecoveryKey(), "space", "note_1"))
})

test("GitHub 验证私有仓库，以读取时的 SHA 更新索引", async () => {
  const calls = []
  const repo = new SyncRepository("https://github.com/example/private.git", "mock", async (url, options) => {
    calls.push([url, options])
    return options.method === "GET" ? Response.json({ private: true, default_branch: "main" }) : new Response(null, { status: 409 })
  })
  const branch = await repo.privateBranch()
  assert.equal(await repo.write("index.bin", branch, Buffer.alloc(28), "old-sha"), "conflict")
  assert.equal(JSON.parse(calls[1][1].body).sha, "old-sha")
  assert.ok(!calls[1][0].includes("mock"))
})

test("电脑与手机模拟共享仓库，只上传改动的记录，冲突不会更新远端索引", async () => {
  const { reconcile, createObjectCache } = require("../electron/sync-session.cjs")
  const files = new Map()
  const writes = []
  const reads = []
  const cache = createObjectCache()
  let sequence = 0
  const repository = {
    privateBranch: async () => "main",
    read: async (name) => { reads.push(name); return files.get(name) ?? null },
    async write(name, _branch, data, revision) {
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { revision: String(++sequence), data })
      writes.push(name)
      return "written"
    },
  }
  const recoveryKey = newRecoveryKey()
  const run = (base, local, cachedObjects) => reconcile({ repository, recoveryKey, spaceID: "space", base, local, cachedObjects })
  const initial = [note({ title: "原名", body: "初始正文" }), { id: "906dd065-00f0-4fce-a359-7f8a127925b2", kind: "note", deleted: false, fields: { title: "另一条笔记", body: "不改动" } }]
  const pc = await run([], initial)
  assert.equal(pc.status, "synced")
  assert.equal(writes.length, 4)
  const phone = await run([], [], cache)
  assert.deepEqual(phone.records, initial)
  assert.equal(writes.length, 4)

  reads.length = 0
  await run(phone.records, phone.records, cache)
  assert.deepEqual(reads, ["index.bin"])

  const pcEdit = [note({ title: "电脑标题", body: "初始正文" }), initial[1]]
  await run(pc.records, pcEdit)
  assert.equal(writes.length, 7)
  const phoneEdit = [note({ title: "原名", body: "手机正文" }), initial[1]]
  const combined = await run(phone.records, phoneEdit)
  assert.deepEqual(combined.records[0], note({ title: "电脑标题", body: "手机正文" }))
  assert.equal(writes.length, 10)

  const conflict = await run(pcEdit, [note({ title: "电脑标题", body: "另一正文" }), initial[1]])
  assert.equal(conflict.status, "conflict")
  assert.equal(writes.length, 10)
  assert.ok([...files.values()].every(({ data }) => !data.includes(Buffer.from("手机正文"))))
})

// 从运行层入口完成两次设备连接，并模拟远端已提交、本地写回失败后重启。
test("桌面同步运行层恢复待应用版本，并在连接前检查恢复密钥", async (t) => {
  const fs = require("node:fs")
  const os = require("node:os")
  const path = require("node:path")
  const { createSyncRuntime } = require("../electron/sync-runtime.cjs")
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "hora-run-sync-"))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const files = new Map()
  let serial = 0
  let losePublishResponse = false
  const repository = {
    privateBranch: async () => "main",
    read: async (name) => files.get(name) || null,
    async write(name, _branch, data, revision) {
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { data, revision: String(++serial) })
      if (name === "index.bin" && losePublishResponse) {
        losePublishResponse = false
        throw new Error("提交已成功，客户端未收到响应")
      }
      return "written"
    },
  }
  const token = "mock-token"
  let acceptedToken = token
  const url = "https://github.com/example/private"
  const first = [note({ title: "电脑", body: "待恢复正文" })]
  const branchStorage = newRecoveryKey()
  // 使用真实加密原语模拟系统凭据库，不依赖开发机登录钥匙串。
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => seal(Buffer.from(value), branchStorage, "test", "local"),
    decryptString: (value) => open(value, branchStorage, "test", "local").toString(),
  }
  function device(name, initial) {
    const directory = path.join(parent, name)
    fs.mkdirSync(directory)
    let records = initial
    let failWrite = false
    const db = {
      getHoraDataPath: () => directory,
      getWorkspaceSyncRecords: () => records,
      applyWorkspaceSyncRecords(_base, expected, merged) {
        assert.deepEqual(records, expected)
        if (failWrite) throw new Error("磁盘暂时不可写")
        records = merged
      },
    }
    const makeRuntime = () => createSyncRuntime({
      db, storage, onStatus() {}, onApplied() {}, foreground: () => true,
      repositoryFactory: (_url, token) => ({
        ...repository,
        privateBranch: async () => {
          if (token !== acceptedToken) throw new Error("令牌无效")
          return "main"
        },
      }),
    })
    return { directory, makeRuntime, records: () => records, edit(next) { records = next }, fail: (value) => { failWrite = value } }
  }
  const pc = device("pc", first)
  const desktop = pc.makeRuntime()
  const { recoveryKey } = await desktop.configure({ url, token })
  assert.ok(!fs.readFileSync(path.join(pc.directory, ".hora-git-sync")).includes(Buffer.from(token)))
  // 设置页重新打开时仍能读取已保存的地址，重启后无需再次输入令牌。
  const reopened = pc.makeRuntime()
  assert.equal(reopened.readStatus().repository, url)
  assert.equal(reopened.revealRecoveryKey(), recoveryKey)
  assert.equal((await desktop.run()).state, "synced")

  const second = device("second", [])
  const extra = second.makeRuntime()
  await assert.rejects(extra.configure({ url, token, recoveryKey: newRecoveryKey() }))
  await extra.configure({ url, token, recoveryKey })
  second.fail(true)
  assert.equal((await extra.run()).state, "error")
  assert.deepEqual(second.records(), [])
  second.fail(false)
  assert.equal((await second.makeRuntime().run()).state, "synced")
  assert.deepEqual(second.records(), first)

  // 另一台设备随后发布新版本。本机重启必须找回已提交的基线并保留离线编辑。
  pc.edit([note({ title: "电脑", body: "第一次编辑" })])
  losePublishResponse = true
  assert.equal((await desktop.run()).state, "error")
  assert.throws(() => desktop.disconnect(), /待应用/)
  const other = second.makeRuntime()
  assert.equal((await other.run()).state, "synced")
  second.edit([note({ title: "远端新标题", body: "第一次编辑" })])
  assert.equal((await other.run()).state, "synced")
  pc.edit([note({ title: "电脑", body: "本机离线再次编辑" })])
  assert.equal((await pc.makeRuntime().run()).state, "synced")
  assert.deepEqual(pc.records(), [note({ title: "远端新标题", body: "本机离线再次编辑" })])
  assert.equal((await other.run()).state, "synced")
  assert.deepEqual(second.records(), pc.records())

  // 一端令牌失效时保留已有基线。换入正确令牌后同步离线编辑。
  const reconnected = pc.makeRuntime()
  acceptedToken = "renewed"
  pc.edit([note({ title: "离线更新标题", body: "本机离线再次编辑" })])
  assert.equal((await reconnected.run()).state, "error")
  await assert.rejects(reconnected.updateToken("invalid"), /令牌无效/)
  assert.equal(reconnected.revealRecoveryKey(), recoveryKey)
  assert.equal((await reconnected.updateToken("renewed")).state, "synced")
  assert.equal(reconnected.revealRecoveryKey(), recoveryKey)
  assert.equal((await other.updateToken("renewed")).state, "synced")
  assert.deepEqual(second.records(), pc.records())
})

// 网络在一次请求尚未结束时恢复，正常入口自动补一轮并上传离线编辑。
test("重连会排队补同步，保留等待网络期间的编辑", async (t) => {
  const fs = require("node:fs")
  const os = require("node:os")
  const path = require("node:path")
  const { createSyncRuntime } = require("../electron/sync-runtime.cjs")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hora-reconnect-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  let records = [note({ title: "离线笔记", body: "初稿" })]
  const db = {
    getHoraDataPath: () => root,
    getWorkspaceSyncRecords: () => records,
    applyWorkspaceSyncRecords(_base, _expected, result) { records = result },
  }
  const key = newRecoveryKey()
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => seal(Buffer.from(value), key, "fixture", "ledger"),
    decryptString: (data) => open(data, key, "fixture", "ledger").toString(),
  }
  const files = new Map()
  let blocked
  let didSync
  let runs = 0
  const repository = {
    async privateBranch() {
      runs += 1
      if (blocked) await blocked
      return "main"
    },
    read: async (name) => files.get(name) || null,
    async write(name, _branch, data, revision) {
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { data, revision: String(runs) })
      return "written"
    },
  }
  const runtime = createSyncRuntime({
    db, storage, foreground: () => true, onApplied() {}, repositoryFactory: () => repository,
    onStatus(status) { if (status.state === "synced") didSync?.() },
  })
  t.after(() => runtime.stop())
  await runtime.configure({ url: "https://github.com/example/private", token: "fixture" })
  let recoverNetwork
  blocked = new Promise((resolve, reject) => { recoverNetwork = () => reject(new Error("连接中断")) })
  const offline = runtime.run()
  records = [note({ title: "离线笔记", body: "等网络时又保存" })]
  const synced = new Promise((resolve) => { didSync = resolve })
  runtime.onReconnect()
  runtime.onReconnect()
  await new Promise((resolve) => setTimeout(resolve, 550))
  blocked = null
  recoverNetwork()
  assert.equal((await offline).state, "error")
  let watchdog
  try {
    await Promise.race([synced, new Promise((_, reject) => {
      watchdog = setTimeout(() => reject(new Error("恢复联网没有自动补同步")), 2_000)
    })])
  } finally { clearTimeout(watchdog) }
  assert.equal(runs, 3)
  assert.equal(runtime.readStatus().state, "synced")
  assert.equal(records[0].fields.body, "等网络时又保存")
  assert.ok(files.has("index.bin"))
})

test("Gitee 创建使用 POST，更新失败会核对读取版本", async () => {
  const calls = []
  const repo = new SyncRepository("https://gitee.com/example/private", "mock", async (url, options) => {
    calls.push([url, options])
    if (options.method === "POST") return new Response(null, { status: 201 })
    if (options.method === "PUT") return new Response(null, { status: 400 })
    return Response.json({ encoding: "base64", sha: "new-sha", content: Buffer.alloc(28).toString("base64") })
  })
  assert.equal(await repo.write("index.bin", "main", Buffer.alloc(28)), "written")
  assert.equal(await repo.write("index.bin", "main", Buffer.alloc(28), "old-sha"), "conflict")
  assert.equal(JSON.parse(calls[1][1].body).sha, "old-sha")
  assert.ok(calls.every(([url, options]) => url.startsWith("https://gitee.com/api/v5/") &&
    !url.includes("mock") && options.headers.Authorization === "Bearer mock"))
})

// GitHub 422 只有确认文件已被另一设备创建时才是并发冲突。
test("仓库文件创建错误和并发冲突分开处理，禁用缓存", async () => {
  let mode = "absent"
  const repo = new SyncRepository("https://github.com/example/private", "mock", async (_url, options) => {
    assert.equal(options.cache, "no-store")
    assert.equal(options.redirect, "error")
    if (options.method === "PUT") return new Response(null, { status: 422 })
    if (mode === "absent") return new Response(null, { status: 404 })
    return Response.json({ sha: "concurrent-sha", encoding: "base64",
      content: mode === "bad" ? "!!!!" : Buffer.alloc(28).toString("base64") })
  })
  await assert.rejects(repo.write("index.bin", "main", Buffer.alloc(28)), /422/)
  mode = "present"
  assert.equal(await repo.write("index.bin", "main", Buffer.alloc(28)), "conflict")
  mode = "bad"
  await assert.rejects(repo.read("index.bin", "main"), /编码/)
})

// 旧选择不能用于已变更的仓库内容；重新确认后仅覆盖对应冲突项。
test("同步冲突选择按看到的版本校验，并拒绝过期选择", async () => {
  const { reconcile } = require("../electron/sync-session.cjs")
  const files = new Map()
  let serial = 0
  const repo = {
    privateBranch: async () => "main",
    read: async (name) => files.get(name) ?? null,
    async write(name, _branch, data, revision) {
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { data, revision: String(++serial) })
      return "written"
    },
  }
  const recoveryKey = newRecoveryKey()
  const run = (base, local, choices) => reconcile({ repository: repo, recoveryKey, spaceID: "select", base, local, choices })
  const base = [note({ title: "起点" })]
  const local = [note({ title: "本机" })]
  const remote = [note({ title: "远端" })]
  await run([], base)
  await run(base, remote)
  const first = await run(base, local)
  assert.equal(first.status, "conflict")
  await run(remote, [note({ title: "远端再次编辑" })])
  const revision = files.get("index.bin").revision
  const stale = await run(base, local, [{ conflict: first.conflicts[0], side: "local" }])
  assert.equal(stale.status, "conflict")
  assert.equal(files.get("index.bin").revision, revision)
  const chosen = await run(base, local, [{ conflict: stale.conflicts[0], side: "local" }])
  assert.deepEqual(chosen.records, local)
  assert.notEqual(files.get("index.bin").revision, revision)
})

// 并发创建重名项目时，两端各自有效，合并版不能进入加密索引。
test("共享校验拒绝重名、失效关联和目录循环，且不写入远端", async () => {
  const { reconcile } = require("../electron/sync-session.cjs")
  const { validateWorkspace } = require("../sync/protocol.cjs")
  const makeProject = (id) => ({ id, kind: "project", deleted: false,
    fields: { title: "同一个项目", body: "", status: "active", priority: "normal" } })
  const left = makeProject("906dd065-00f0-4fce-a359-7f8a127925b1")
  const right = makeProject("906dd065-00f0-4fce-a359-7f8a127925b2")
  const files = new Map()
  let writes = 0
  const repository = {
    privateBranch: async () => "main",
    read: async (name) => files.get(name) ?? null,
    async write(name, _branch, data, revision) {
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { data, revision: String(++writes) })
      return "written"
    },
  }
  const recoveryKey = newRecoveryKey()
  const run = (local) => reconcile({ repository, recoveryKey, spaceID: "invalid-publish", base: [], local })
  await run([left])
  const count = writes
  await assert.rejects(run([right]), /重名/)
  assert.equal(writes, count)

  const asFolder = (row, parentID) => ({ ...row, kind: "folder", fields: { title: row.id, body: "", parentID } })
  assert.match(validateWorkspace([asFolder(left, right.id), asFolder(right, left.id)]), /循环/)
  const source = { ...note({ title: "关联笔记" }), id: "906dd065-00f0-4fce-a359-7f8a127925b3" }
  const link = { id: `link-${source.id}-${left.id}`, kind: "link", deleted: false,
    fields: { noteID: source.id, targetID: left.id } }
  assert.match(validateWorkspace([source, link, { ...left, deleted: true }]), /关联/)
})

// 上传超过单文件限制的正文，检查分段密文、拉取还原与篡改检测。
test("大笔记分段加密往返，缺块或篡改时不发布新索引", async () => {
  const { reconcile } = require("../electron/sync-session.cjs")
  const files = new Map()
  let writes = 0
  const repo = {
    privateBranch: async () => "main",
    read: async (name) => files.get(name) ?? null,
    async write(name, _branch, data, revision) {
      assert.ok(data.length <= 750_000)
      if (files.get(name)?.revision !== revision) return "conflict"
      files.set(name, { data, revision: String(++writes) })
      return "written"
    },
  }
  const recoveryKey = newRecoveryKey()
  const spaceID = "chunk-test"
  const run = (base, local) => reconcile({ repository: repo, recoveryKey, spaceID, base, local })
  const records = [note({ title: "大笔记", body: "跨字节📒".repeat(75_000) })]
  await run([], records)
  assert.deepEqual((await run([], [])).records, records)
  const current = files.get("index.bin")
  const index = JSON.parse(open(current.data, recoveryKey, spaceID, "index"))
  const manifest = JSON.parse(open(files.get(index.records[0] + ".bin").data, recoveryKey, spaceID, "record"))
  assert.equal(manifest.format, "chunks-v1")
  assert.ok(manifest.chunks.length > 1)
  assert.ok([...files.values()].every(({ data }) => !data.includes(Buffer.from("跨字节📒"))))
  const target = manifest.chunks[1] + ".bin"
  const original = files.get(target)
  files.delete(target)
  await assert.rejects(run([], []), /对象缺失或损坏/)
  files.set(target, { data: Buffer.from(original.data), revision: original.revision })
  files.get(target).data[0] ^= 1
  await assert.rejects(run([], []), /对象缺失或损坏/)
  assert.equal(files.get("index.bin").revision, current.revision)
})

// 可选的 macOS 测试：同一个目录由真实 Swift 和 Node 同步会话轮流读写。
const swiftSessionFixture = process.env.HORA_SYNC_SWIFT_FIXTURE
test("Swift 与 Node 可交互发布、沿历史确认丢失响应并合并离线修改", { skip: !swiftSessionFixture }, async (t) => {
  const fs = require("node:fs/promises")
  const os = require("node:os")
  const path = require("node:path")
  const { execFileSync } = require("node:child_process")
  const { createHash } = require("node:crypto")
  const { reconcile, verifyPublication } = require("../electron/sync-session.cjs")
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "hora-cross-session-"))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const recoveryKey = newRecoveryKey()
  const spaceID = "swift-node-fixture"
  const repository = {
    privateBranch: async () => "main",
    async read(name) {
      const data = await fs.readFile(path.join(folder, name)).catch((error) => {
        if (error.code === "ENOENT") return null
        throw error
      })
      return data ? { data, revision: createHash("sha256").update(data).digest("hex") } : null
    },
    async write(name, _branch, data, revision) {
      if ((await this.read(name))?.revision !== revision) return "conflict"
      await fs.writeFile(path.join(folder, name), data)
      return "written"
    },
  }
  const runSwift = (request) => execFileSync(swiftSessionFixture, {
    input: JSON.stringify({ folder, key: recoveryKey, spaceID, base: [], local: [], loseResponse: false, ...request }),
    encoding: "utf8",
    maxBuffer: 16_000_000,
  }).trim()
  const runNode = (base, local) => reconcile({ repository, recoveryKey, spaceID, base, local })
  const first = [note({ title: "原始标题", body: "正文" })]
  await runNode([], first)
  assert.deepEqual(JSON.parse(runSwift({})).records, first)

  const phoneEdit = [note({ title: "手机标题", body: "正文" })]
  assert.equal(runSwift({ base: first, local: phoneEdit, loseResponse: true }), "response-lost")
  const intent = JSON.parse(await fs.readFile(path.join(folder, "test-intent.json"), "utf8"))
  assert.ok(await verifyPublication({
    repository, branch: "main", recoveryKey, spaceID, intent: { head: intent.target, parent: intent.previous },
  }))

  const pcEdit = [note({ title: "原始标题", body: "电脑正文" })]
  const combined = [note({ title: "手机标题", body: "电脑正文" })]
  assert.deepEqual((await runNode(first, pcEdit)).records, combined)
  assert.equal(runSwift({ target: intent.target, previous: intent.previous }), "true")
  assert.deepEqual(JSON.parse(runSwift({ base: phoneEdit, local: phoneEdit })).records, combined)

  // Swift 提交选择后，仓库读取到两端对其他字段的编辑。
  const pcConflict = [note({ title: "桌面标题", body: "桌面改正文" })]
  await runNode(combined, pcConflict)
  const phoneConflict = [note({ title: "手机改名", body: "电脑正文", start: "2026-12-01" })]
  const disputed = JSON.parse(runSwift({ base: combined, local: phoneConflict }))
  assert.deepEqual(disputed.conflicts[0].fields, ["title"])
  const choice = [{ conflict: disputed.conflicts[0], side: "local" }]
  const resolved = JSON.parse(runSwift({ base: combined, local: phoneConflict, choices: choice })).records
  assert.deepEqual(resolved, [note({ title: "手机改名", body: "桌面改正文", start: "2026-12-01" })])
  assert.deepEqual((await runNode(pcConflict, pcConflict)).records, resolved)

  // 两端分别发布多字节分段，另一端可完整恢复。
  const longPC = [note({ title: "分段正文", body: "桌面📒".repeat(85_000) })]
  await runNode(resolved, longPC)
  assert.deepEqual(JSON.parse(runSwift({ base: resolved, local: resolved })).records, longPC)
  const longPhone = [note({ title: "分段正文", body: "手机📒".repeat(87_000) })]
  assert.deepEqual(JSON.parse(runSwift({ base: longPC, local: longPhone })).records, longPhone)
  assert.deepEqual((await runNode(longPC, longPC)).records, longPhone)

  // Swift 使用同一份校验，两个端各自新建同名项目后保持仓库原样。
  const project = (id) => ({ id, kind: "project", deleted: false,
    fields: { title: "重名测试", body: "", status: "active", priority: "normal" } })
  await runNode(longPhone, [...longPhone, project("906dd065-00f0-4fce-a359-7f8a127925b4")])
  const before = await repository.read("index.bin")
  assert.match(runSwift({ base: longPhone, local: [...longPhone, project("906dd065-00f0-4fce-a359-7f8a127925b5")] }), /重名/)
  assert.equal((await repository.read("index.bin")).revision, before.revision)
})
