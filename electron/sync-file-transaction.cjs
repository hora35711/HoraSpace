// 记录 Markdown 逆操作，并以同一个 SQLite 事务中的标记判定是否需要回滚。
const fs = require("node:fs")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")

const journalName = /^\.hora-sync-journal-([a-f0-9-]{36})$/
const cleanupName = /^\.hora-sync-cleanup-[a-f0-9-]{36}$/

function inspect(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (info?.isSymbolicLink()) throw new Error("文件同步日志路径包含符号链接")
  return info
}

function checksum(data) {
  return createHash("sha256").update(data).digest("hex")
}

// 使用独占创建和原子更名发布完整的逆操作条目。
function writeExclusive(file, data, mode = 0o600) {
  const fd = fs.openSync(file, "wx", mode)
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

function openJournal(vault, name) {
  const root = path.resolve(vault)
  const directory = path.join(root, name)
  let sequence = 0

  function locate(relative) {
    if (typeof relative !== "string" || relative.includes("\\") || relative.includes("\0")) {
      throw new Error("文件同步日志路径无效")
    }
    const segments = relative.split("/")
    if (!["notes", ".hora-trash", name].includes(segments[0]) ||
        segments.some((part) => !part || part === "." || part === "..") ||
        (segments.length === 1 && segments[0] !== ".hora-trash")) {
      throw new Error("文件同步日志路径越界")
    }
    let target = root
    for (const segment of segments) {
      target = path.join(target, segment)
      inspect(target)
    }
    return target
  }

  function relative(file) {
    const value = path.relative(root, file).split(path.sep).join("/")
    locate(value)
    return value
  }

  function append(entry) {
    const step = path.join(directory, String(++sequence).padStart(10, "0") + ".json")
    const temp = step + ".tmp"
    writeExclusive(temp, JSON.stringify(entry))
    fs.renameSync(temp, step)
  }

  function move(from, to) {
    const source = relative(from)
    const target = relative(to)
    if (!inspect(from) || inspect(to)) throw new Error("同步目标与本地文件冲突")
    append({ kind: "move", from: source, to: target })
    fs.renameSync(from, to)
  }

  function mkdir(target) {
    const name = relative(target)
    const existing = inspect(target)
    if (existing?.isDirectory()) return
    if (existing) throw new Error("同步目录与本地文件冲突")
    append({ kind: "mkdir", target: name })
    fs.mkdirSync(target)
  }

  function replace(target, data, original = null) {
    const relativeTarget = relative(target)
    const info = inspect(target)
    if (info && (!info.isFile() || original === null || !fs.readFileSync(target).equals(original))) {
      throw new Error("本地文件在同步期间被修改")
    }
    if (!info && original !== null) throw new Error("本地文件在同步期间被删除")
    const backup = original === null ? null : name + "/backup-" + randomUUID()
    if (backup) writeExclusive(locate(backup), original)
    const bytes = Buffer.from(data)
    const temp = path.join(directory, "new-" + randomUUID())
    writeExclusive(temp, bytes, info ? info.mode & 0o777 : 0o600)
    append({ kind: "replace", target: relativeTarget, backup,
      before: original === null ? null : checksum(original), after: checksum(bytes), mode: info ? info.mode & 0o777 : 0o600 })
    fs.renameSync(temp, target)
  }

  // 逆序恢复既可处理操作尚未发生，也可处理上次恢复在删日志前退出。
  function reverse(entry) {
    if (entry.kind === "move") {
      const from = locate(entry.from)
      const to = locate(entry.to)
      const sourceExists = Boolean(inspect(from))
      const destinationExists = Boolean(inspect(to))
      if (sourceExists === destinationExists) throw new Error("无法确认同步移动的文件位置")
      if (destinationExists) fs.renameSync(to, from)
      return
    }
    const target = locate(entry.target)
    const info = inspect(target)
    if (entry.kind === "mkdir") {
      if (info) fs.rmdirSync(target)
      return
    }
    if (entry.kind !== "replace" || (info && !info.isFile())) throw new Error("文件同步日志条目无效")
    const present = info ? checksum(fs.readFileSync(target)) : null
    if (present === entry.before) return
    if (present !== entry.after) throw new Error("文件在恢复前已被修改，同步日志已保留")
    if (entry.backup === null) fs.unlinkSync(target)
    else {
      if (!entry.backup?.startsWith(name + "/backup-")) throw new Error("文件同步备份路径无效")
      const original = fs.readFileSync(locate(entry.backup))
      if (checksum(original) !== entry.before) throw new Error("文件同步备份校验失败")
      const temp = path.join(directory, "restore-" + randomUUID())
      writeExclusive(temp, original, entry.mode)
      fs.renameSync(temp, target)
    }
  }

  function finish(committed) {
    if (!committed) {
      const entries = fs.readdirSync(directory).filter((file) => /^\d{10}\.json$/.test(file)).sort().reverse()
      for (const file of entries) {
        const step = locate(name + "/" + file)
        reverse(JSON.parse(fs.readFileSync(step, "utf8")))
        fs.unlinkSync(step)
      }
    }
    // 先更名，再删临时文件。此处再次退出只需继续清理。
    const retired = path.join(root, name.replace("journal", "cleanup"))
    if (inspect(retired)) throw new Error("同步清理目录已存在")
    fs.renameSync(directory, retired)
    fs.rmSync(retired, { recursive: true })
  }

  return { directory, move, mkdir, replace, finish }
}

function setupCheckpoint(db) {
  db.exec("CREATE TABLE IF NOT EXISTS hora_sync_file_checkpoint (slot INTEGER PRIMARY KEY CHECK (slot = 1), journal_id TEXT NOT NULL)")
}

function recoverFileTransactions(db, vault) {
  for (const name of fs.readdirSync(vault)) {
    const match = journalName.exec(name)
    if (!match && !cleanupName.test(name)) continue
    const directory = path.join(vault, name)
    if (!inspect(directory)?.isDirectory()) throw new Error("同步日志目录无效")
    if (!match) {
      fs.rmSync(directory, { recursive: true })
      continue
    }
    setupCheckpoint(db)
    const committed = db.prepare("SELECT journal_id FROM hora_sync_file_checkpoint WHERE slot = 1").get()?.journal_id
    openJournal(vault, name).finish(committed === match[1])
  }
}

function beginFileTransaction(db, vault) {
  recoverFileTransactions(db, vault)
  setupCheckpoint(db)
  const id = randomUUID()
  const name = ".hora-sync-journal-" + id
  const journal = openJournal(vault, name)
  fs.mkdirSync(journal.directory, { mode: 0o700 })
  return {
    ...journal,
    checkpoint() {
      db.prepare("INSERT OR REPLACE INTO hora_sync_file_checkpoint (slot, journal_id) VALUES (1, ?)").run(id)
    },
  }
}

module.exports = { beginFileTransaction, recoverFileTransactions }
