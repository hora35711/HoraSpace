// 跨端 ID 为 UUID。旧版桌面 ID 以固定命名空间派生，已有笔记改名时不改变身份。
const { createHash } = require("node:crypto")
const { canonical } = require("../sync/protocol.cjs")
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const owner = "local_owner"
const workspace = "ws_local_default"
const statuses = {
  project: ["active", "paused", "done", "archived"],
  requirement: ["todo", "doing", "done", "archived"],
  task: ["todo", "doing", "done", "cancelled"],
}

// SQL 标识只来自内置映射，不从同步记录取值。
const tables = { project: "projects", requirement: "requirements", task: "tasks" }
const related = { project: "project_id", requirement: "requirement_id", task: "task_id" }

function portableID(id) {
  if (uuid.test(id)) return id.toLowerCase()
  const bytes = createHash("sha256").update("hora-legacy-id-v1\0").update(id).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 128
  bytes[8] = (bytes[8] & 63) | 128
  const hex = bytes.toString("hex")
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
}

function snapshot(db, notes, base = []) {
  const records = []
  const localIDs = new Map()
  const priorRecords = new Map(base.map((record) => [record.id, record]))
  for (const [kind, table] of Object.entries(tables)) {
    const positions = new Map()
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY sort_order ASC, updated_at DESC, id ASC`).all()) {
      const id = portableID(row.id)
      localIDs.set(id, row.id)
      const fields = { title: row.title, body: row.description || "", status: row.status, priority: row.priority }
      // 缺少字段表示旧版本还没同步颜色。空字符串表示明确清除颜色。
      if (typeof row.color === "string" && /^#[0-9a-f]{6}$/i.test(row.color)) fields.color = row.color.toUpperCase()
      else if (priorRecords.get(id)?.fields.color !== undefined) fields.color = ""
      // 用项目内相对顺序，避免桌面旧的稀疏排序号传到手机。
      if (!row.is_deleted) {
        const group = row.project_id || workspace
        const position = (positions.get(group) || 0) + 1
        positions.set(group, position)
        fields.sortOrder = String(position)
      }
      if (row.project_id) fields.parentID = portableID(row.project_id)
      if (row.requirement_id) fields.requirementID = portableID(row.requirement_id)
      for (const [key, value] of [["start", row.started_at], ["due", row.due_at], ["completed", row.completed_at]]) {
        if (value) fields[key] = value.slice(0, 10)
      }
      // 已知墓碑沿用共同基线，不因本地软删除和永久删除的存储差异反复上传。
      const previous = row.is_deleted ? priorRecords.get(id) : undefined
      records.push({ id, kind, deleted: !!row.is_deleted, fields: previous?.fields || fields })
    }
  }

  // 附件和非 Markdown 文件留在本地。文件系统正文由现有安全读取接口提供。
  for (const row of db.prepare("SELECT id FROM note_nodes WHERE is_deleted = 1").all()) {
    localIDs.set(portableID(row.id), row.id)
  }
  for (const note of notes.listNoteNodes()) {
    // 跳过隐藏文件和整棵隐藏目录，例如 IDE 的 .idea；不修改磁盘内容。
    if (note.filePath === "notes" || note.filePath.split("/").some((part) => part.startsWith("."))) continue
    if (note.nodeType !== "folder" && (!/\.md$/i.test(note.filePath) || /\.excalidraw\.md$/i.test(note.filePath))) continue
    const id = portableID(note.id)
    localIDs.set(id, note.id)
    const kind = note.nodeType === "folder" ? "folder" : "note"
    const fields = { title: note.title, body: kind === "note" ? notes.readNoteContent(note.id) : "", status: "", priority: "normal" }
    if (note.parentId) fields.parentID = portableID(note.parentId)
    records.push({ id, kind, deleted: false, fields })
  }

  const live = new Set(records.filter((record) => !record.deleted).map(({ id }) => id))
  for (const [kind, column] of Object.entries(related)) {
    for (const row of db.prepare(`SELECT note_id, ${column} AS target FROM note_${kind}_links`).all()) {
      const noteID = portableID(row.note_id)
      const targetID = portableID(row.target)
      const id = `link-${noteID}-${targetID}`
      const fields = { noteID, targetID }
      if (live.has(noteID) && live.has(targetID)) records.push({ id, kind: "link", deleted: false, fields })
      // 已同步的关联随端点移入回收站时暂时隐藏，保留恢复所需的信息。
      else if (priorRecords.has(id)) records.push({ id, kind: "link", deleted: true, fields: { ...fields, suspended: "1" } })
    }
  }
  const current = new Set(records.map(({ id }) => id))
  for (const record of base) {
    if (current.has(record.id)) continue
    if (record.kind === "link" && record.fields.suspended === "1" &&
        live.has(record.fields.noteID) && live.has(record.fields.targetID)) {
      const { noteID, targetID } = record.fields
      records.push({ ...record, deleted: true, fields: { noteID, targetID } })
    } else records.push({ ...record, deleted: true })
  }
  records.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  return { records, localIDs }
}

// 剔除并发排序产生的重复编号。旧记录没有顺序字段时保留原有排序。
function normalizedPositions(merged) {
  const groups = new Map()
  for (const row of merged) {
    if (!Object.hasOwn(tables, row.kind) || row.deleted) continue
    const group = row.kind + ":" + (row.fields.parentID || "")
    if (!groups.has(group)) groups.set(group, [])
    groups.get(group).push(row)
  }
  const positions = new Map()
  for (const group of groups.values()) {
    if (group.some(({ fields }) => fields.sortOrder === undefined)) continue
    group.sort((a, b) => Number(a.fields.sortOrder) - Number(b.fields.sortOrder) ||
      (a.id < b.id ? -1 : a.id === b.id ? 0 : 1))
    group.forEach(({ id }, index) => positions.set(id, index + 1))
  }
  return positions
}

function applyBusinessRecords(db, merged, localIDs) {
  const localID = (id) => localIDs.get(id) || id
  const timestamp = new Date().toISOString()
  const live = new Map(merged.filter((row) => !row.deleted).map((row) => [row.id, row]))
  for (const row of merged) {
    if (!Object.hasOwn(tables, row.kind) || row.deleted) continue
    const fields = row.fields
    if (!uuid.test(row.id) || typeof fields.title !== "string" || !fields.title.trim() ||
        typeof fields.body !== "string" || !statuses[row.kind].includes(fields.status) ||
        !["low", "normal", "high", "urgent"].includes(fields.priority)) {
      throw new Error("项目同步记录格式无效")
    }
    if (row.kind !== "project" && live.get(fields.parentID)?.kind !== "project") throw new Error("同步项目关系无效")
    if (fields.requirementID) {
      const requirement = live.get(fields.requirementID)
      if (row.kind !== "task" || requirement?.kind !== "requirement" || requirement.fields.parentID !== fields.parentID) {
        throw new Error("同步需求关系无效")
      }
    }
    if (fields.sortOrder !== undefined && !/^[1-9]\d{0,8}$/.test(fields.sortOrder)) throw new Error("同步排序格式无效")
    for (const key of ["start", "due", "completed"]) {
      if (fields[key] !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(fields[key])) throw new Error("同步日期格式无效")
    }
  }

  const positions = normalizedPositions(merged)
  db.transaction(() => {
    // 事务内暂时释放改名项目的唯一索引，允许合法的双项目换名。
    const releaseTitle = db.prepare("UPDATE projects SET is_deleted = 1 WHERE id = ? AND title <> ? AND is_deleted = 0")
    for (const row of merged) {
      if (row.kind === "project" && !row.deleted) releaseTitle.run(localID(row.id), row.fields.title)
    }
    for (const [kind, table] of Object.entries(tables)) {
      // 先执行同类删除，允许远端在同一版本里释放并重新使用项目名称。
      for (const record of merged.filter((row) => row.kind === kind && row.deleted)) {
        db.prepare(`UPDATE ${table} SET is_deleted = 1, updated_at = ? WHERE id = ? AND is_deleted = 0`)
          .run(timestamp, localID(record.id))
      }
      for (const record of merged.filter((row) => row.kind === kind && !row.deleted)) {
        const f = record.fields
        const values = {
          title: f.title, description: f.body || null, status: f.status, priority: f.priority,
          due_at: f.due || null, completed_at: f.completed || null, is_deleted: 0,
        }
        values.started_at = f.start || null
        if (f.color !== undefined) values.color = f.color || null
        if (positions.has(record.id)) values.sort_order = positions.get(record.id)
        if (kind === "project") values.workspace_id = workspace
        else values.project_id = localID(f.parentID)
        if (kind === "task") {
          values.requirement_id = f.requirementID ? localID(f.requirementID) : null
          values.is_completed = f.status === "done" ? 1 : 0
        }
        const id = localID(record.id)
        const previous = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id)
        // 如果自然日相同，保留现有完成时间戳和任务完成记录。
        if (previous?.completed_at?.slice(0, 10) === values.completed_at) values.completed_at = previous.completed_at
        if (previous && Object.entries(values).every(([key, value]) => previous[key] === value)) continue

        const writable = { ...values, updated_by: owner, updated_at: timestamp }
        if (previous) {
          const columns = Object.keys(writable)
          db.prepare(`UPDATE ${table} SET ${columns.map((key) => `${key} = ?`).join(", ")} WHERE id = ?`)
            .run(...Object.values(writable), id)
        } else {
          const inserted = { id, ...writable, created_by: owner, created_at: timestamp }
          db.prepare(`INSERT INTO ${table} (${Object.keys(inserted).join(", ")}) VALUES (${Object.values(inserted).map(() => "?").join(", ")})`)
            .run(...Object.values(inserted))
        }
      }
    }
  })()
}

// 同步会话应用远端前比较快照，防止上传途中覆盖桌面刚编辑的记录。
function matchesSnapshot(db, notes, base, expected) {
  return canonical(snapshot(db, notes, base).records) === canonical(expected)
}

// 主进程用同一工作区句柄核对并提交 SQLite、Markdown 及关联。
function applyWorkspaceRecords(db, notes, base, expected, merged) {
  const state = snapshot(db, notes, base)
  if (canonical(state.records) !== canonical(expected)) throw new Error("同步期间本地工作区已变化，请重试")
  const { applyNotes } = require("./sync-notes.cjs")
  applyNotes({
    db, vault: notes.getVaultPath(), current: state.records, records: merged, localIDs: state.localIDs,
    applyBusiness: () => applyBusinessRecords(db, merged, state.localIDs),
  })
}

module.exports = { portableID, snapshot, applyBusinessRecords, matchesSnapshot, applyWorkspaceRecords }
