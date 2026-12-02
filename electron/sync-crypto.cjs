// 该格式与 CryptoKit 的组合输出一致：12 字节 nonce，密文，16 字节认证标签。
const { createCipheriv, createDecipheriv, randomBytes } = require("node:crypto")
const prefix = "HORA1-"

/** 恢复密钥是随机的 32 字节，密码不直接作为仓库密钥。 */
function newRecoveryKey() {
  return prefix + randomBytes(32).toString("base64url")
}

function decodeKey(value) {
  if (typeof value !== "string" || !/^HORA1-[A-Za-z0-9_-]{43}$/.test(value)) throw new Error("恢复密钥格式无效")
  const encoded = value.slice(prefix.length)
  const key = Buffer.from(encoded, "base64url")
  if (key.length !== 32 || key.toString("base64url") !== encoded) throw new Error("恢复密钥格式无效")
  return key
}

// 认证上下文绑定空间和对象，避免把一个有效密文调换到其他记录或仓库位置。
function associatedData(spaceID, objectID) {
  for (const id of [spaceID, objectID]) {
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error("同步对象标识无效")
  }
  return Buffer.from(`hora-sync:v1:${spaceID}:${objectID}`, "utf8")
}

function seal(data, recoveryKey, spaceID, objectID) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", decodeKey(recoveryKey), nonce)
  cipher.setAAD(associatedData(spaceID, objectID))
  return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()])
}

function open(data, recoveryKey, spaceID, objectID) {
  if (!Buffer.isBuffer(data) || data.length < 28) throw new Error("同步密文格式无效")
  const decipher = createDecipheriv("aes-256-gcm", decodeKey(recoveryKey), data.subarray(0, 12))
  decipher.setAAD(associatedData(spaceID, objectID))
  decipher.setAuthTag(data.subarray(-16))
  return Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()])
}

module.exports = { newRecoveryKey, seal, open }
