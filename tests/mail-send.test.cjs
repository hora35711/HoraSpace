const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { createRequire } = require("node:module")
const test = require("node:test")
const { runInNewContext } = require("node:vm")

// 使用真实 MIME 生成器，替换 SMTP 和数据写入，避免外部发信及真实数据变动。
function createMailFixture({ smtpError, archiveError } = {}) {
  const filename = path.resolve(__dirname, "../electron/mail.cjs")
  const requireFromMail = createRequire(filename)
  const nodemailer = requireFromMail("nodemailer")
  const results = { sent: [], archived: [] }
  const db = {
    getMailAccountInternal: () => ({ id: "account", emailAddress: "sender@example.test" }),
    listMailFolders: () => [{ id: "sent", role: "sent", isRemote: false }],
    upsertMailMessage: (message) => {
      if (archiveError) throw archiveError
      results.archived.push(message)
      return { id: "local-message" }
    },
    saveMailBody: () => {},
  }
  const module = { exports: {} }
  runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    process,
    console: { warn: () => {} },
    require(name) {
      if (name === "electron") return {}
      if (name === "./db.cjs") return db
      if (name === "nodemailer") return {
        createTransport(options) {
          if (options.streamTransport) return nodemailer.createTransport(options)
          return { async sendMail(mail) {
            if (smtpError) throw smtpError
            results.sent.push(mail)
            return { rejected: [] }
          } }
        },
      }
      return requireFromMail(name)
    },
  }, { filename })
  return { sendMail: module.exports.sendMail, results }
}

const message = {
  accountId: "account",
  to: ["recipient@example.test"],
  bcc: ["private@example.test"],
  subject: "测试",
  textBody: "邮件正文",
}

test("SMTP 已接受邮件时归档失败返回警告，不要求重发", async () => {
  const { sendMail, results } = createMailFixture({ archiveError: new Error("磁盘写入失败") })
  const result = await sendMail(message)
  assert.equal(result.ok, true)
  assert.match(result.warning, /邮件已发送/)
  assert.equal(results.sent.length, 1)
  assert.ok(results.sent[0].envelope.to.includes(message.bcc[0]))
  assert.doesNotMatch(results.sent[0].raw.toString(), /private@example\.test/)
})

test("SMTP 失败不创建已发送记录", async () => {
  const { sendMail, results } = createMailFixture({ smtpError: new Error("SMTP unavailable") })
  await assert.rejects(sendMail(message), /SMTP unavailable/)
  assert.equal(results.archived.length, 0)
})
