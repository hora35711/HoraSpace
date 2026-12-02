"use client"

import * as React from "react"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FolderUp } from "lucide-react"
import { useT } from "@/lib/app-language"

type SpaceDialogMode = "create" | "migrate"

type SpaceDialogProps = {
  open: boolean
  mode: SpaceDialogMode
  title: string
  description: string
  submitLabel: string
  defaultName?: string
  defaultPath?: string
  lockName?: boolean
  required?: boolean
  onOpenChange: (open: boolean) => void
  onSubmit: (input: { name: string; rootPath: string }) => Promise<void> | void
}

// 通用空间弹窗：创建空间和迁移当前空间路径共用一套表单，避免重复和样式分叉。
export function SpaceDialog({
  open,
  mode,
  title,
  description,
  submitLabel,
  defaultName = "",
  defaultPath = "",
  lockName = false,
  required = false,
  onOpenChange,
  onSubmit,
}: SpaceDialogProps) {
  const t = useT()
  const [name, setName] = React.useState(defaultName)
  const [rootPath, setRootPath] = React.useState(defaultPath)
  const [saving, setSaving] = React.useState(false)
  const [error, setError] = React.useState("")

  React.useEffect(() => {
    if (!open) return
    setName(defaultName)
    setRootPath(defaultPath)
    setError("")
    setSaving(false)
  }, [open, defaultName, defaultPath])

  async function handlePickFolder() {
    // 目录选择由桌面平台提供，失败时在当前表单说明处理方式。
    setError("")
    try {
      if (!window.horaDB?.pickSpaceDirectory) throw new Error("请在 HoraSpace 桌面应用中选择目录。")
      const result = await window.horaDB.pickSpaceDirectory({ defaultPath: rootPath || defaultPath })
      if (!result.canceled && result.filePath) setRootPath(result.filePath)
    } catch (error) {
      setError(error instanceof Error ? error.message : "目录选择失败，请重试。")
    }
  }

  async function handleSubmit() {
    const trimmedName = name.trim()
    const trimmedRootPath = rootPath.trim()

    if (!lockName && !trimmedName) {
      setError(`${t("spaceName")} 不能为空`)
      return
    }
    if (!trimmedRootPath) {
      setError(`${t("spacePath")} 不能为空`)
      return
    }

    setSaving(true)
    setError("")
    try {
      await onSubmit({
        name: lockName ? trimmedName || defaultName : trimmedName,
        rootPath: trimmedRootPath,
      })
      onOpenChange(false)
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "保存失败")
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl" showCloseButton={!required && !saving}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-1">
          <div className="grid gap-2">
            <Label htmlFor="space-name">空间名称</Label>
            <Input
              id="space-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("spaceName")}
              disabled={lockName}
            />
          </div>

          <div className="grid gap-2">
            <Label htmlFor="space-root">{t("spacePath")}</Label>
            <div className="flex gap-2">
              <Input
                id="space-root"
                value={rootPath}
                onChange={(event) => setRootPath(event.target.value)}
                placeholder={t("selectSpaceDirectory")}
              />
              <Button type="button" variant="outline" onClick={() => void handlePickFolder()}>
                <FolderUp className="mr-2 size-4" />
                {t("choose")}
              </Button>
            </div>
            {mode === "migrate" ? <p className="text-xs text-muted-foreground">选择迁移后的数据保存目录。</p> : null}
          </div>

          {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        </div>

        <DialogFooter>
          {/* 启动必须选空间时隐藏无法执行的取消操作。 */}
          {!required && <Button variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>
            {t("cancel")}
          </Button>}
          <Button onClick={() => void handleSubmit()} disabled={saving}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
