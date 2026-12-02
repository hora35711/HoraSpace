// Markdown 写回与 SQLite 使用同一同步提交。落盘操作保留逆操作，数据库失败时回滚。
const fs = require("node:fs")
const path = require("node:path")
const { createHash, randomUUID } = require("node:crypto")
const { beginFileTransaction } = require("./sync-file-transaction.cjs")

const { validNoteTitle } = require("../sync/protocol.cjs")

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

function planNotes(records) {
  const notes = new Map(records.filter((item) => !item.deleted && ["folder", "note"].includes(item.kind)).map((item) => [item.id, item]))
  const planned = new Map()
  const names = new Set()
  const visiting = new Set()

  function resolve(id) {
    if (planned.has(id)) return planned.get(id)
    const item = notes.get(id)
    if (!item || !uuid.test(id) || visiting.has(id)) throw new Error("同步笔记的目录关系无效")
    const { title, body, parentID } = item.fields
    // Windows 与 macOS 都能落盘，保留原样以避免同步回环产生重命名。
    if (!validNoteTitle(title, item.kind) || typeof body !== "string") throw new Error("同步笔记名称或正文无效")
    visiting.add(id)
    if (parentID && notes.get(parentID)?.kind !== "folder") throw new Error("同步笔记缺少父目录")
    const parent = parentID ? resolve(parentID).relative : "notes"
    const filename = item.kind === "folder" ? title : title + ".md"
    const relative = path.posix.join(parent, filename)
    const normalized = relative.normalize("NFC").toLowerCase()
    if (names.has(normalized)) throw new Error("同步笔记在同一目录中重名")
    names.add(normalized)
    visiting.delete(id)
    const result = { item, relative }
    planned.set(id, result)
    return result
  }

  for (const id of notes.keys()) resolve(id)
  return planned
}

function diskPath(vault, relative) {
  const root = path.resolve(vault)
  if (!relative.startsWith("notes/") && relative !== "notes") throw new Error("同步文件不在笔记目录")
  const resolved = path.resolve(root, relative)
  if (!resolved.startsWith(root + path.sep)) throw new Error("同步文件路径无效")
  // 同步不沿符号链接读写，以免本地链接把远端数据写到 vault 之外。
  let cursor = root
  for (const part of path.relative(root, resolved).split(path.sep)) {
    cursor = path.join(cursor, part)
    if (fs.lstatSync(cursor, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("同步目录包含符号链接")
  }
  return resolved
}

function applyNotes({ db, vault, records, current, localIDs, applyBusiness }) {
  const planned = planNotes(records)
  const liveNoteIDs = new Set(planned.keys())
  const previous = new Map(current.filter((row) => !row.deleted && ["folder", "note"].includes(row.kind)).map((row) => [row.id, row]))
  const paths = new Map()
  const remaining = new Set(records.map((row) => row.id))
  for (const id of previous.keys()) {
    if (!remaining.has(id)) throw new Error("同步删除笔记缺少删除标记")
    const row = db.prepare("SELECT file_path FROM note_nodes WHERE id = ? AND is_deleted = 0").get(localIDs.get(id))
    if (!row?.file_path) throw new Error("笔记索引已变化，请重试")
    paths.set(id, row.file_path)
  }

  const actions = []
  for (const id of previous.keys()) {
    const dest = planned.get(id)?.relative
    if (dest !== paths.get(id)) actions.push({ id, source: paths.get(id), dest })
  }
  // 先把需要移动的子项取出，随后移动父目录。未纳入同步的文件随目录保留。
  actions.sort((a, b) => b.source.split("/").length - a.source.split("/").length)
  const journal = beginFileTransaction(db, vault)
  const now = new Date().toISOString()
  const staged = new Map()

  try {
    db.transaction(() => {
      applyBusiness()
      for (const action of actions) {
        const target = path.join(journal.directory, action.id)
        journal.move(diskPath(vault, action.source), target)
        staged.set(action.id, target)
      }

      // 已排除的绘图等文件不随远端删除。存在非同步子项时保留整个原目录。
      for (const action of actions) {
        if (!action.dest && previous.get(action.id).kind === "folder" &&
            fs.readdirSync(staged.get(action.id)).length) throw new Error("远端删除的文件夹含有仅本地文件")
      }

      // 释放旧唯一索引，允许两个笔记互换位置。
      for (const action of actions) db.prepare("UPDATE note_nodes SET is_deleted = 1 WHERE id = ?").run(localIDs.get(action.id))

      for (const [id, { item, relative }] of planned) {
        const localID = localIDs.get(id) || id
        const parentID = item.fields.parentID ? (localIDs.get(item.fields.parentID) || item.fields.parentID) : null
        const target = diskPath(vault, relative)
        const hasPrevious = previous.has(id)
        if (staged.has(id)) journal.move(staged.get(id), target)
        else if (!hasPrevious && fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("同步目标与本地文件冲突")
        if (item.kind === "folder") journal.mkdir(target)

        const body = item.fields.body
        if (item.kind === "note" && (!hasPrevious || previous.get(id).fields.body !== body)) {
          const existing = fs.existsSync(target)
          const original = existing ? fs.readFileSync(target) : null
          if (hasPrevious && (!original || !original.equals(Buffer.from(previous.get(id).fields.body)))) {
            throw new Error("本地笔记在同步期间被修改")
          }
          journal.replace(target, body, original)
        }

        if (hasPrevious && relative === paths.get(id) && previous.get(id).fields.body === body &&
            (previous.get(id).fields.parentID || null) === (item.fields.parentID || null)) continue
        const hash = item.kind === "note" ? createHash("sha256").update(body).digest("hex") : null
        db.prepare(`
          INSERT INTO note_nodes (id, workspace_id, parent_id, node_type, title, file_path,
            file_size, file_hash, created_by, updated_by, updated_at, is_deleted)
          VALUES (?, 'ws_local_default', ?, ?, ?, ?, ?, ?, 'local_owner', 'local_owner', ?, 0)
          ON CONFLICT(id) DO UPDATE SET parent_id = excluded.parent_id, title = excluded.title,
            file_path = excluded.file_path, file_size = excluded.file_size, file_hash = excluded.file_hash,
            updated_at = excluded.updated_at, is_deleted = 0
        `).run(localID, parentID, item.kind === "folder" ? "folder" : "file", item.fields.title,
          relative, item.kind === "note" ? Buffer.byteLength(body) : 0, hash, now)
        localIDs.set(id, localID)
      }

      // 文件夹搬移后，留在目录里且未参与同步的本地记录也更新路径。
      const movedFolders = actions.filter(({ id, dest }) => dest && previous.get(id).kind === "folder")
      const syncedLocalIDs = new Set([...previous.keys(), ...planned.keys()].map((id) => localIDs.get(id)))
      if (movedFolders.length) {
        const localRows = db.prepare("SELECT id, file_path FROM note_nodes WHERE is_deleted = 0").all()
        for (const row of localRows) {
          if (syncedLocalIDs.has(row.id) || !row.file_path) continue
          const move = movedFolders.find(({ source }) => row.file_path.startsWith(source + "/"))
          if (move) db.prepare("UPDATE note_nodes SET file_path = ?, updated_at = ? WHERE id = ?")
            .run(move.dest + row.file_path.slice(move.source.length), now, row.id)
        }
      }
      const trash = path.join(vault, ".hora-trash")
      for (const action of actions.filter(({ id }) => !liveNoteIDs.has(id))) {
        const row = previous.get(action.id)
        const itemName = "sync-" + randomUUID() + "-" + path.basename(action.source)
        const destination = path.join(trash, itemName)
        if (fs.lstatSync(trash, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("回收站不能是符号链接")
        journal.mkdir(trash)
        journal.move(staged.get(action.id), destination)
        const meta = destination + ".meta.json"
        journal.replace(meta, JSON.stringify({
          originalPath: action.source, nodeId: localIDs.get(action.id),
          nodeType: row.kind === "folder" ? "folder" : "file", deletedAt: now,
        }))
      }
      applyLinks(db, records, localIDs, liveNoteIDs)
      journal.checkpoint()
    })()
  } catch (error) {
    try { journal.finish(false) }
    catch (failure) { throw new AggregateError([error, failure], "同步写回失败，恢复日志已保留") }
    throw error
  }
  // 若退出发生在 SQLite 提交之后，下次打开只需清理已完成日志。
  journal.finish(true)
}

function applyLinks(db, records, localIDs, liveNoteIDs) {
  const business = new Map(records.filter((row) => ["project", "requirement", "task"].includes(row.kind)).map((item) => [item.id, item]))
  for (const row of records.filter(({ kind }) => kind === "link")) {
    const { noteID, targetID } = row.fields
    if (row.id !== `link-${noteID}-${targetID}`) throw new Error("同步笔记关联 ID 无效")
    const target = business.get(targetID)
    const note = localIDs.get(noteID)
    const entity = localIDs.get(targetID) || targetID
    if (row.deleted && (!target || !note)) continue
    if (!target || !note || (!row.deleted && (!liveNoteIDs.has(noteID) || target.deleted))) throw new Error("同步笔记关联失效")
    const table = `note_${target.kind}_links`
    const column = `${target.kind}_id`
    if (row.deleted && row.fields.suspended !== "1") {
      db.prepare(`DELETE FROM ${table} WHERE note_id = ? AND ${column} = ?`).run(note, entity)
    } else if (!row.deleted || db.prepare(`SELECT id FROM ${target.kind}s WHERE id = ?`).get(entity)) {
      // 暂时隐藏的关联仍保留在数据库中，恢复端点后可重新发布。
      db.prepare(`INSERT OR IGNORE INTO ${table} (note_id, ${column}) VALUES (?, ?)`).run(note, entity)
    }
  }
}

module.exports = { applyNotes, planNotes, diskPath }
