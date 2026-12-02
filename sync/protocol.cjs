// 同一份纯 JavaScript 合并规则由 Electron 和 iPhone JavaScriptCore 运行。
(function exposeProtocol(root) {
  const kinds = new Set(["project", "requirement", "task", "folder", "note", "link"])
  const validID = /^[a-zA-Z0-9_-]{1,128}$/
  const businessStatus = {
    project: ["active", "paused", "done", "archived"],
    requirement: ["todo", "doing", "done", "archived"],
    task: ["todo", "doing", "done", "cancelled"],
  }
  const portableEntityID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
  const reserved = new Set(["__proto__", "constructor", "prototype"])

  // 稳定键顺序只用于比较和版本摘要，序列化不依赖设备时间。
  function canonical(value) {
    if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value)
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value)
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]"
    if (value && typeof value === "object") {
      return "{" + Object.keys(value).sort().map((key) => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}"
    }
    throw new Error("同步记录包含不支持的值")
  }

  function index(records) {
    if (!Array.isArray(records)) throw new Error("同步记录列表无效")
    const result = new Map()
    for (const record of records) {
      if (!record || typeof record.id !== "string" || !validID.test(record.id) || !kinds.has(record.kind)
        || typeof record.deleted !== "boolean" || result.has(record.id)
        || !record.fields || typeof record.fields !== "object" || Array.isArray(record.fields)
        || Object.keys(record.fields).some((key) => reserved.has(key))) {
        throw new Error("同步记录格式无效")
      }
      canonical(record)
      result.set(record.id, record)
    }
    return result
  }

  function same(a, b) {
    return a === undefined || b === undefined ? a === b : canonical(a) === canonical(b)
  }

  // 无争议字段始终三方合并。只有双方对同一字段给出不同值时才采用用户选择。
  function mergeFields(base, local, remote, side) {
    const fields = {}
    const disputed = []
    for (const key of new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)])) {
      const l = Object.hasOwn(local, key) ? local[key] : undefined
      const r = Object.hasOwn(remote, key) ? remote[key] : undefined
      const b = Object.hasOwn(base, key) ? base[key] : undefined
      const differs = !same(l, r) && !same(l, b) && !same(r, b)
      if (differs) {
        disputed.push(key)
        if (!side) continue
      }
      const value = (differs ? side === "remote" : same(l, b)) ? r : l
      if (value !== undefined) fields[key] = value
    }
    return { fields, disputed: disputed.sort() }
  }

  // 缺失代表未出现过。删除必须是保留 ID 的墓碑，防止旧设备恢复已删除内容。
  function merge(baseRecords, localRecords, remoteRecords) {
    const base = index(baseRecords)
    const local = index(localRecords)
    const remote = index(remoteRecords)
    const records = []
    const conflicts = []

    for (const id of [...new Set([...base.keys(), ...local.keys(), ...remote.keys()])].sort()) {
      const prior = base.get(id)
      const fromLocal = local.get(id)
      const fromRemote = remote.get(id)
      let chosen
      if (prior && (!fromLocal || !fromRemote)) {
        conflicts.push({ id, fields: ["record"], base: prior, local: fromLocal ?? null, remote: fromRemote ?? null })
        continue
      }
      if (same(fromLocal, fromRemote)) chosen = fromLocal
      else if (same(prior, fromLocal)) chosen = fromRemote
      else if (same(prior, fromRemote)) chosen = fromLocal
      else if (fromLocal?.kind === "link" && fromRemote?.kind === "link" && fromLocal.deleted && fromRemote.deleted &&
        fromLocal.fields.noteID === fromRemote.fields.noteID && fromLocal.fields.targetID === fromRemote.fields.targetID &&
        (fromLocal.fields.suspended === "1") !== (fromRemote.fields.suspended === "1")) {
        // 明确取消关联优先于另一端因删除而暂时隐藏。
        chosen = fromLocal.fields.suspended === "1" ? fromRemote : fromLocal
      } else if (prior && fromLocal && fromRemote && !fromLocal.deleted && !fromRemote.deleted
        && !prior.deleted && prior.kind === fromLocal.kind && prior.kind === fromRemote.kind) {
        const { fields, disputed } = mergeFields(prior.fields, fromLocal.fields, fromRemote.fields)
        if (!disputed.length) chosen = { id, kind: prior.kind, deleted: false, fields }
        else conflicts.push({ id, fields: disputed, base: prior, local: fromLocal, remote: fromRemote })
      } else conflicts.push({ id, fields: ["record"], base: prior ?? null, local: fromLocal ?? null, remote: fromRemote ?? null })
      if (chosen) records.push(chosen)
    }
    return { records, conflicts }
  }

  // 只接受用户已看过的冲突版本。任何一项变化都要求重新确认整批。
  function resolve(result, choices) {
    if (!Array.isArray(choices) || !result.conflicts.length || choices.length !== result.conflicts.length) return result
    const selected = []
    for (const conflict of result.conflicts) {
      const choice = choices.find((item) => item?.conflict?.id === conflict.id)
      if (!choice || !["local", "remote"].includes(choice.side) || !conflict[choice.side] ||
        canonical({ ...choice.conflict, base: choice.conflict.base ?? null, local: choice.conflict.local ?? null,
          remote: choice.conflict.remote ?? null }) !== canonical(conflict)) return result
      const { base, local, remote } = conflict
      if (conflict.fields.includes("record")) {
        // 记录级冲突涉及删除或类型变化，需保留所选的整条记录。
        selected.push(conflict[choice.side])
      } else {
        const { fields } = mergeFields(base.fields, local.fields, remote.fields, choice.side)
        selected.push({ ...conflict[choice.side], fields })
      }
    }
    return {
      conflicts: [],
      records: [...result.records, ...selected].sort((left, right) => left.id < right.id ? -1 : left.id === right.id ? 0 : 1),
    }
  }

  // Markdown 文件名需能在 Windows、macOS 和移动端间保持同一含义。
  function validNoteTitle(title, kind) {
    return typeof title === "string" && title.length > 0 && title.trim() === title && !title.startsWith(".") &&
      !/[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(title) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(title) &&
      (kind !== "note" || !/\.excalidraw$/i.test(title))
  }

  function relationError(row, live) {
    const { parentID, requirementID, noteID, targetID } = row.fields
    if (row.kind === "link") {
      if (row.id !== `link-${noteID}-${targetID}` || live.get(noteID)?.kind !== "note" ||
          !Object.hasOwn(businessStatus, live.get(targetID)?.kind)) return "笔记关联指向已删除或不存在的记录"
    } else if (row.kind === "requirement" || row.kind === "task") {
      if (live.get(parentID)?.kind !== "project") return "需求或任务缺少所属项目"
      if (requirementID) {
        const requirement = live.get(requirementID)
        if (row.kind !== "task" || requirement?.kind !== "requirement" ||
            requirement.fields.parentID !== parentID) return "任务的需求与所属项目不一致"
      }
    } else if ((row.kind === "note" || row.kind === "folder") && parentID && live.get(parentID)?.kind !== "folder") {
      return "笔记或文件夹缺少有效的上级文件夹"
    }
    return ""
  }

  // 合并两个各自有效的版本后，再检查跨记录规则，避免发布无法写回的版本。
  function validateWorkspace(records) {
    const live = new Map([...index(records)].filter(([, row]) => !row.deleted))
    const projectTitles = new Set()
    const fileNames = new Set()
    for (const row of live.values()) {
      const { title, body, status, priority, parentID, sortOrder } = row.fields
      const relation = relationError(row, live)
      if (relation) return relation
      if (row.kind === "link") continue
      if (!portableEntityID.test(row.id) || typeof title !== "string" || !title.trim() || typeof body !== "string") {
        return "项目、任务、需求或笔记的格式无效"
      }
      for (const key of ["start", "due", "completed"]) {
        const value = row.fields[key]
        if (value !== undefined) {
          const parsed = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(value + "T00:00:00Z") : null
          if (!parsed || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
            return `「${title}」含有无效日期`
          }
        }
      }
      if (Object.hasOwn(businessStatus, row.kind)) {
        if (!businessStatus[row.kind].includes(status) || !["low", "normal", "high", "urgent"].includes(priority) ||
            (sortOrder !== undefined && !/^[1-9]\d{0,8}$/.test(sortOrder))) return "项目、需求或任务的状态、优先级或顺序无效"
        if (row.fields.color !== undefined && !/^(?:#[0-9a-f]{6})?$/i.test(row.fields.color)) {
          return `「${title}」的颜色格式无效`
        }
        if (row.kind === "project") {
          if (projectTitles.has(title)) return `项目「${title}」重名，请先重命名其中一项`
          projectTitles.add(title)
        }
      } else {
        if (!validNoteTitle(title, row.kind)) return `笔记或文件夹「${title}」的名称无法跨设备使用`
        const filename = (row.kind === "note" ? title + ".md" : title).normalize("NFC").toLowerCase()
        const key = JSON.stringify([parentID || null, filename])
        if (fileNames.has(key)) return `同一文件夹内有同名项「${filename}」，请先重命名其中一项`
        fileNames.add(key)
      }
    }

    // 每个文件夹最多遍历一次，可识别两台设备并发移动形成的环。
    const checked = new Set()
    for (const row of live.values()) {
      if (row.kind !== "folder" || checked.has(row.id)) continue
      const chain = new Set()
      let current = row
      while (current && !checked.has(current.id)) {
        if (chain.has(current.id)) return "文件夹移动产生循环，请先在其中一端调整目录关系"
        chain.add(current.id)
        current = live.get(current.fields.parentID)
      }
      for (const id of chain) checked.add(id)
    }
    return ""
  }

  const protocol = { canonical, merge, resolve, validateWorkspace, validNoteTitle }
  if (typeof module === "object" && module.exports) module.exports = protocol
  else root.horaSyncProtocol = protocol
})(globalThis)
