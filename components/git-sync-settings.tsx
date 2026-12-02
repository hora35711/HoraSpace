"use client"

import * as React from "react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { formatDateTime } from "@/lib/format-date"

// Reuse the bridge types so settings stay in sync with Electron IPC.
type HoraDBBridge = NonNullable<Window["horaDB"]>
type GitSyncStatus = Awaited<ReturnType<HoraDBBridge["gitSyncStatus"]>>
type Conflict = GitSyncStatus["conflicts"][number]
type Side = "local" | "remote"

const fieldLabels: Record<string, string> = {
  title: "名称", body: "正文", status: "状态", priority: "优先级", parentID: "上级",
  requirementID: "需求", start: "开始日期", due: "截止日期", completed: "完成日期",
  noteID: "笔记", targetID: "关联目标", color: "颜色", sortOrder: "顺序",
}

// 字段冲突只比较将要采用的值，删除等记录冲突展示整条记录。
function ConflictVersion({ record, fields }: { record: Conflict[Side]; fields: string[] }) {
  if (!record) return <p className="text-sm text-muted-foreground">该版本缺失</p>
  if (record.deleted) return <p className="text-sm text-muted-foreground">此版本已删除</p>
  const keys = fields.includes("record") ? Object.keys(record.fields) : fields
  return (
    <dl className="flex max-h-64 flex-col gap-2 overflow-y-auto text-sm">
      {keys.map((field) => (
        <div key={field}>
          <dt className="text-muted-foreground">{fieldLabels[field] ?? field}</dt>
          <dd className="whitespace-pre-wrap break-words">{record.fields[field] || "空"}</dd>
        </div>
      ))}
    </dl>
  )
}

function ConflictReview({ conflicts, disabled, onSubmit }: {
  conflicts: Conflict[]
  disabled: boolean
  onSubmit: (choices: Array<{ conflict: Conflict; side: Side }>) => void
}) {
  // 选择绑定到原始冲突内容，远端或本机变化后旧选项不会预选。
  const [selection, setSelection] = React.useState<Record<string, { conflict: Conflict; side: Side }>>({})
  const choices = conflicts.flatMap((conflict) => {
    const selected = selection[conflict.id]
    return selected && JSON.stringify(selected.conflict) === JSON.stringify(conflict) ? [selected] : []
  })
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="同步冲突">
      <p className="text-sm">请选择冲突项要采用的版本，其余改动会自动合并。</p>
      {conflicts.map((conflict) => (
        <fieldset key={conflict.id} className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
          <legend className="max-w-full break-words px-1 text-sm font-medium">
            {conflict.local?.fields.title || conflict.remote?.fields.title || "关联或记录"}
          </legend>
          <div className="grid min-w-0 gap-3 @min-[520px]:grid-cols-2">
            {(["local", "remote"] as const).map((side) => (
              <div key={side} className="flex min-w-0 flex-col gap-2 rounded-md border p-2">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="radio" name={`conflict-${conflict.id}`}
                    checked={choices.some((choice) => choice.conflict.id === conflict.id && choice.side === side)}
                    disabled={disabled || !conflict[side]}
                    onChange={() => setSelection((previous) => ({ ...previous, [conflict.id]: { conflict, side } }))} />
                  {side === "local" ? "保留本机版本" : "保留仓库版本"}
                </label>
                <ConflictVersion record={conflict[side]} fields={conflict.fields} />
              </div>
            ))}
          </div>
        </fieldset>
      ))}
      <Button className="self-start" disabled={disabled || choices.length !== conflicts.length}
        onClick={() => onSubmit(choices)}>应用选择并同步</Button>
    </section>
  )
}

const stateNames = {
  idle: "未连接",
  ready: "连接已保存 · 等待首次同步",
  syncing: "同步中",
  synced: "已同步",
  conflict: "有冲突",
  error: "同步失败",
  locked: "需要恢复本机连接",
}

// 配置凭据只用于提交，恢复密钥在配对成功或主动查看时展示。
export function GitSyncSettings() {
  const [status, setStatus] = React.useState<GitSyncStatus>()
  const [url, setURL] = React.useState("")
  const [token, setToken] = React.useState("")
  const [editingToken, setEditingToken] = React.useState(false)
  const [newToken, setNewToken] = React.useState("")
  const [key, setKey] = React.useState("")
  const [generatedKey, setGeneratedKey] = React.useState("")
  const [allowMerge, setAllowMerge] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState("")
  const [copied, setCopied] = React.useState(false)
  const [notice, setNotice] = React.useState("")

  // 从主进程读取初始状态，并接收自动同步与空间切换的通知。
  React.useEffect(() => {
    const bridge = window.horaDB
    if (!bridge?.onGitSyncStatus || !bridge?.gitSyncStatus || !bridge?.configureGitSync) {
      setError("请重启新版 Hora 桌面应用后再配置同步。")
      return
    }
    let active = true
    let receivedStatus = false
    const unsubscribe = bridge.onGitSyncStatus((next) => {
      receivedStatus = true
      setStatus(next)
      // 清除跨空间的临时凭据与恢复密钥。
      if (!next.repository) {
        setNotice("")
        setGeneratedKey("")
        setEditingToken(false)
        setNewToken("")
      }
    })
    void bridge.gitSyncStatus().then((next) => {
      if (active && !receivedStatus) setStatus(next)
    }).catch((reason: Error) => {
      if (active && !receivedStatus) setError(reason.message)
    })
    return () => {
      active = false
      unsubscribe()
    }
  }, [])

  // 互斥处理按钮操作，并保留可供用户重试的错误状态。
  async function perform(action: (bridge: HoraDBBridge) => Promise<void>) {
    const bridge = window.horaDB
    if (!bridge) return
    setBusy(true)
    setError("")
    setNotice("")
    try {
      await action(bridge)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "操作失败，请重试。")
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Git 加密同步</CardTitle>
        <CardDescription>将当前空间的项目、任务、需求和笔记加密后同步到私有仓库。</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {status && <p role="status">{stateNames[status.state]}{status.lastSynced ? ` · ${formatDateTime(status.lastSynced)}` : ""}</p>}
        {status?.repository ? (
          <div className="flex min-w-0 flex-col gap-3">
            <p className="break-all text-sm text-muted-foreground">{status.repository}</p>
            {status.branch && <p className="break-all text-sm text-muted-foreground">默认分支 · {status.branch}</p>}
            {generatedKey && (
              <div className="flex flex-col gap-2">
                <Label htmlFor="sync-generated-key">保存这把恢复密钥，再用它连接其他设备</Label>
                <Input id="sync-generated-key" value={generatedKey} readOnly />
                <Button type="button" variant="outline" className="self-start" onClick={() => void perform(async () => {
                  await navigator.clipboard.writeText(generatedKey)
                  setCopied(true)
                })}>{copied ? "已复制" : "复制恢复密钥"}</Button>
              </div>
            )}
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={busy} onClick={() => {
                if (generatedKey) {
                  setGeneratedKey("")
                  setCopied(false)
                  return
                }
                void perform(async (bridge) => setGeneratedKey(await bridge.revealGitSyncRecoveryKey()))
              }}>{generatedKey ? "隐藏恢复密钥" : "查看恢复密钥"}</Button>
              <Button disabled={busy || status.state === "syncing"} onClick={() => void perform(async (bridge) => {
                setStatus(await bridge.runGitSync())
              })}>立即同步</Button>
              <Button variant="outline" disabled={busy || status.state === "syncing"} onClick={() => {
                setNewToken("")
                setEditingToken((value) => !value)
              }}>{editingToken ? "取消更新" : "更新访问令牌"}</Button>
              <Button variant="outline" disabled={busy || status.state === "syncing"} onClick={() => {
                if (!window.confirm("断开当前空间的 Git 同步？本机和仓库里的数据仍可保留。")) return
                void perform(async (bridge) => setStatus(await bridge.disconnectGitSync()))
              }}>断开连接</Button>
            </div>
            {editingToken && (
              <form className="flex flex-col gap-2" onSubmit={(event) => {
                event.preventDefault()
                void perform(async (bridge) => {
                  setStatus(await bridge.updateGitSyncToken(newToken))
                  setNewToken("")
                  setEditingToken(false)
                  setNotice("新访问令牌已保存")
                })
              }}>
                <Label htmlFor="sync-new-token">新访问令牌</Label>
                <Input id="sync-new-token" type="password" autoComplete="off" value={newToken}
                  onChange={(event) => setNewToken(event.target.value)} required />
                <Button type="submit" className="self-start" disabled={busy || status.state === "syncing" || !newToken.trim()}>
                  {busy ? "正在验证…" : "保存并同步"}
                </Button>
              </form>
            )}
          </div>
        ) : status && (
          <form noValidate className="flex flex-col gap-4" onSubmit={(event) => {
            event.preventDefault()
            void perform(async (bridge) => {
              // 交给主进程校验 HTTPS 地址和仓库权限，避免浏览器拦截后没有反馈。
              if (!url.trim() || !token.trim()) throw new Error("请填写仓库 HTTPS 地址和访问令牌")
              const recoveryKey = key.trim()
              const result = await bridge.configureGitSync({ url: url.trim(), token: token.trim(), recoveryKey, allowMerge, repair: status.state === "locked" })
              setStatus(result.status)
              setGeneratedKey(recoveryKey ? "" : result.recoveryKey)
              setCopied(false)
              setToken("")
              setKey("")
              setNotice("仓库地址和访问令牌已保存")
              // 首次配对和添加设备都在保存后自动同步。
              setStatus(await bridge.runGitSync())
            })
          }}>
            <div className="flex flex-col gap-2">
              <Label htmlFor="sync-repository">GitHub 或 Gitee 私有仓库地址</Label>
              <p className="text-sm text-muted-foreground">创建私有仓库时勾选添加 README。Hora 自动识别默认分支。</p>
              <Input id="sync-repository" type="url" value={url} onChange={(event) => setURL(event.target.value)} required />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="sync-token">仓库访问令牌</Label>
              <p className="text-sm text-muted-foreground">GitHub 只选此仓库，Contents 设为 Read and write。Gitee 选择仓库读写权限。</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" variant="outline" size="sm" onClick={() => void window.horaDB?.openExternalLink("https://github.com/settings/personal-access-tokens/new")}>创建 GitHub 令牌</Button>
                <Button type="button" variant="outline" size="sm" onClick={() => void window.horaDB?.openExternalLink("https://gitee.com/profile/personal_access_tokens")}>创建 Gitee 令牌</Button>
              </div>
              <Input id="sync-token" type="password" autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} required />
            </div>
            <div className="flex flex-col gap-2">
              <Label htmlFor="sync-recovery-key">恢复密钥</Label>
              <p className="text-sm text-muted-foreground">{status.state === "locked"
                ? "请填写原仓库地址、访问令牌和原恢复密钥。也可以从已配对的 iPhone 查看密钥。"
                : "第一台设备留空，由 Hora 生成。其他设备使用第一台设备同步设置里的「查看恢复密钥」。"}</p>
              <Input id="sync-recovery-key" type="password" autoComplete="off" value={key} onChange={(event) => setKey(event.target.value)} placeholder="新建同步可留空" />
            </div>
            {key.trim() && (
              <div className="flex items-center gap-2">
                <Checkbox id="sync-merge-existing" checked={allowMerge} onCheckedChange={(value) => setAllowMerge(value === true)} />
                <Label htmlFor="sync-merge-existing">合并两端已有数据</Label>
              </div>
            )}
            <Button type="submit" className="self-start" disabled={busy}>{busy ? "正在验证并保存…" : status.state === "locked" ? "备份旧配置并重新连接" : "连接并保存"}</Button>
          </form>
        )}
        {status?.state === "conflict" && status.conflicts.length > 0 && (
          <ConflictReview conflicts={status.conflicts} disabled={busy} onSubmit={(choices) => {
            void perform(async (bridge) => setStatus(await bridge.runGitSync(choices)))
          }} />
        )}
        {notice && <p role="status" className="text-sm">{notice}</p>}
        {(error || status?.message) && <p role="alert" className="text-sm text-destructive">{error || status?.message}</p>}
      </CardContent>
    </Card>
  )
}
