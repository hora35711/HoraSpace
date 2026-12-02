const { createHash } = require("node:crypto")
const { canonical, merge, resolve, validateWorkspace } = require("../sync/protocol.cjs")
const { seal, open } = require("./sync-crypto.cjs")

// 仅在内存中保存已验签的不可变对象，按字节限制缓存。
function createObjectCache() {
  const entries = new Map()
  let bytes = 0
  return {
    get(hash) { return entries.get(hash)?.record },
    set(hash, record) {
      if (entries.has(hash)) return
      const size = Buffer.byteLength(canonical(record))
      entries.set(hash, { record, size })
      bytes += size
      while (bytes > 8_000_000 || entries.size > 1024) {
        const oldest = entries.keys().next().value
        bytes -= entries.get(oldest).size
        entries.delete(oldest)
      }
    },
  }
}

const chunkBytes = 700_000
const maxRecordBytes = 8_000_000
const maxObjectBytes = 750_000
const envelopeBytes = 28

// 大记录的加密清单引用按顺序验证的密文分段。小记录沿用原格式。
function recordObjects(repository, branch, key, spaceID) {
  async function read(hash, type) {
    const data = await readVerifiedObject(repository, hash, branch)
    return open(data, key, spaceID, type)
  }

  async function write(bytes, type) {
    const data = seal(bytes, key, spaceID, type)
    const hash = digest(data)
    if (await repository.write(`${hash}.bin`, branch, data) !== "written") throw new Error("无法写入同步对象")
    return hash
  }

  return {
    async readRecord(hash) {
      const value = JSON.parse((await read(hash, "record")).toString("utf8"))
      if (value?.format !== "chunks-v1" || Object.hasOwn(value, "id")) return value
      const { size, chunks } = value
      if (!Number.isSafeInteger(size) || size <= maxObjectBytes - envelopeBytes || size > maxRecordBytes ||
          !Array.isArray(chunks) || chunks.length !== Math.ceil(size / chunkBytes) ||
          !chunks.every(isDigest) || new Set(chunks).size !== chunks.length) {
        throw new Error("远端同步分段清单无效")
      }
      const ordered = []
      let remaining = size
      for (const part of chunks) {
        const bytes = await read(part, "record-chunk")
        if (bytes.length !== Math.min(remaining, chunkBytes)) throw new Error("远端同步分段长度无效")
        ordered.push(bytes)
        remaining -= bytes.length
      }
      return JSON.parse(Buffer.concat(ordered, size).toString("utf8"))
    },
    async writeRecord(bytes) {
      if (bytes.length <= maxObjectBytes - envelopeBytes) return write(bytes, "record")
      if (bytes.length > maxRecordBytes) throw new Error("单条记录超过 8 MB 同步上限，请拆分内容后重试")
      const chunks = []
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
        chunks.push(await write(bytes.subarray(offset, offset + chunkBytes), "record-chunk"))
      }
      return write(Buffer.from(canonical({ format: "chunks-v1", size: bytes.length, chunks })), "record")
    },
  }
}

// 旧索引是数组，新索引附带上一个加密索引的 SHA-256。
function decodeIndex(data, key, spaceID) {
  const value = JSON.parse(open(data, key, spaceID, "index").toString("utf8"))
  const legacy = Array.isArray(value)
  const records = legacy ? value : value?.records
  const parent = legacy ? null : value?.parent ?? null
  if ((!legacy && value?.version !== 2) || (parent !== null && !isDigest(parent)) ||
    !Array.isArray(records) || new Set(records).size !== records.length || !records.every(isDigest)) {
    throw new Error("远端同步索引格式无效")
  }
  return { records, parent }
}

function isDigest(hash) {
  return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash)
}

// 备用读取仍必须匹配索引记录的密文摘要。
async function readVerifiedObject(repository, hash, branch) {
  const name = `${hash}.bin`
  let file = await repository.read(name, branch)
  if (!file) {
    await new Promise((resolve) => setTimeout(resolve, 300))
    file = await repository.read(name, branch)
  }
  if (!file) throw new Error(`远端同步对象缺失：${name}`)
  if (file.data.length <= maxObjectBytes && digest(file.data) === hash) return file.data
  const original = await repository.readOriginalObject?.(file.revision)
  if (original && original.length <= maxObjectBytes && digest(original) === hash) return original
  throw new Error(`远端同步对象校验失败：${name}`)
}

// 从当前索引沿已发布的历史检查提交结果。孤立对象的存在不能证明索引已发布。
async function verifyPublication({ repository, branch, recoveryKey, spaceID, intent }) {
  if (await repository.privateBranch() !== branch) throw new Error("仓库默认分支已变化，请核对仓库配置")
  let snapshot = await repository.read("index.bin", branch)
  if (!snapshot && intent.parent) throw new Error("远端同步索引已移除，无法确认待恢复提交")
  const seen = new Set()
  while (snapshot) {
    const hash = digest(snapshot.data)
    if (hash === intent.head) return true
    if (hash === intent.parent) return false
    if (seen.has(hash)) throw new Error("远端同步索引历史无效")
    seen.add(hash)
    const { parent } = decodeIndex(snapshot.data, recoveryKey, spaceID)
    if (!parent) {
      if (intent.parent) throw new Error("远端历史已改写，无法确认待恢复提交")
      return false
    }
    if (parent === intent.parent) return false
    if (parent === intent.head) return true
    snapshot = { data: await readVerifiedObject(repository, parent, branch) }
  }
  return false
}

// 对象不可变，先上传对象再发布索引。并发失败后从新索引重新合并。
async function reconcile({ repository, recoveryKey, spaceID, base, local, expectedBranch, choices, cachedObjects = createObjectCache(), onIntent = () => {} }) {
  const branch = await repository.privateBranch()
  if (expectedBranch && branch !== expectedBranch) throw new Error("仓库默认分支已变化，请核对仓库配置")
  const objects = recordObjects(repository, branch, recoveryKey, spaceID)
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const head = await repository.read("index.bin", branch)
    if (!head && base.length > 0) throw new Error("远端同步索引已移除，请核对仓库")
    const remoteIndex = head ? decodeIndex(head.data, recoveryKey, spaceID).records : []
    const remote = []
    const remoteByRecord = new Map()
    for (const hash of remoteIndex) {
      let record = cachedObjects.get(hash)
      if (!record) {
        record = await objects.readRecord(hash)
        cachedObjects.set(hash, record)
      }
      remote.push(record)
      remoteByRecord.set(record.id, { record, hash })
    }
    const merged = resolve(merge(base, local, remote), choices)
    if (merged.conflicts.length) return { ...merged, status: "conflict" }
    const issue = validateWorkspace(merged.records)
    if (issue) throw new Error(issue)
    const index = []
    for (const record of merged.records) {
      const previous = remoteByRecord.get(record.id)
      if (previous && canonical(previous.record) === canonical(record)) {
        index.push(previous.hash)
        continue
      }
      const hash = await objects.writeRecord(Buffer.from(canonical(record)))
      cachedObjects.set(hash, record)
      index.push(hash)
    }
    if (head && canonical(index) === canonical(remoteIndex)) return { ...merged, status: "synced" }
    const parent = head ? digest(head.data) : null
    const data = seal(Buffer.from(canonical({ version: 2, records: index, parent })), recoveryKey, spaceID, "index")
    const next = digest(data)
    if (await repository.write(`${next}.bin`, branch, data) !== "written") throw new Error("无法写入同步索引历史")
    // 发送可能成功但响应可能丢失，先落盘完整恢复信息。
    onIntent({ head: next, parent, records: merged.records })
    if (await repository.write("index.bin", branch, data, head?.revision) === "written") {
      return { ...merged, status: "synced" }
    }
    onIntent(null)

  }
  throw new Error("仓库一直在更新，请稍后重试")
}

function digest(data) {
  return createHash("sha256").update(data).digest("hex")
}

module.exports = { reconcile, createObjectCache, verifyPublication }
