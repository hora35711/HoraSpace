"use client"

import { DATE_FORMAT_STORAGE_KEY, formatDateTime as formatPreferredDateTime } from "@/lib/format-date"

import * as React from "react"

import {
  getPlugin,
  getPluginRootPath,
  getUpdateSnapshot,
  importPluginPackage,
  listPlugins,
  checkForUpdates,
  openReleasePage,
  refreshPlugins,
  reorderPlugins,
  restartApp,
  setPluginEnabled,
  setUpdateSettings,
  updatePlugin,
  deleteSpace,
  type PluginRecord,
  type PluginUiMode,
  type UpdateSettings,
  type UpdateStatus,
} from "@/lib/hora-db"

import { GitSyncSettings } from "@/components/git-sync-settings"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { ShimmerDemo } from "@/components/ui/shimmer"
import { ArrowDown, ArrowUp, ExternalLink, FolderUp, Mail, RefreshCw, Settings2, SlidersHorizontal, Trash2 } from "lucide-react"
import { SpaceDialog } from "@/components/space-dialog"
import { MailSettingsPanel } from "@/components/mail-client"
import { getLanguageOptions, useAppLanguage, useT } from "@/lib/app-language"

import {
  getCurrentSpace,
  getSpaceBootstrapState,
  listSpaces,
  createSpace,
  migrateCurrentSpace,
  type SpaceRecord,
} from "@/lib/hora-db"

type SettingsSection = "general" | "language" | "location" | "mail" | "plugins" | "git-sync"

type PluginDraft = {
  pluginKey: string
  displayName: string
  description: string
  version: string
  uiMode: PluginUiMode
  settingsJson: string
}

const DEFAULT_DRAFT: PluginDraft = {
  pluginKey: "",
  displayName: "",
  description: "",
  version: "1.0.0",
  uiMode: "panel",
  settingsJson: "{}",
}

const DEFAULT_UPDATE_SETTINGS: UpdateSettings = {
  enabled: false,
  schedule: "daily",
  dailyHour: 10,
  lastCheckedAt: null,
}

const DEFAULT_UPDATE_STATUS: UpdateStatus = {
  state: "idle",
  currentVersion: "0.0.0",
  update: null,
  error: null,
  checkedAt: null,
}

function formatDateTime(value: string | null) {
  // 设置页仅做轻量展示，非法日期直接显示“暂未记录”。
  if (!value) return "暂未记录"
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return "暂未记录"
  return formatPreferredDateTime(date.toISOString())
}

function updateStateLabel(state: UpdateStatus["state"]) {
  const labels: Record<UpdateStatus["state"], string> = {
    idle: "尚未检查",
    checking: "正在检查",
    available: "发现新版本",
    "not-available": "已是最新",
    error: "检查失败",
  }
  return labels[state]
}

function safeParseManifest(raw: string): PluginRecord["manifest"] {
  // 清单解析失败时不阻断页面，直接回退到空结构。
  try {
    const manifest = JSON.parse(raw) as PluginRecord["manifest"] | null
    // 老版本插件可能没有模块或权限字段，列表仍能显示并提供编辑入口。
    if (!manifest) throw new Error("Missing manifest")
    return {
      ...manifest,
      modules: Array.isArray(manifest.modules) ? manifest.modules : [],
      permissions: {
        read: Array.isArray(manifest.permissions?.read) ? manifest.permissions.read : [],
        write: Array.isArray(manifest.permissions?.write) ? manifest.permissions.write : [],
      },
    }
  } catch {
    return {
      name: "",
      displayName: "",
      version: "1.0.0",
      description: null,
      sourcePath: "",
      uiMode: "panel",
      orderIndex: 0,
      permissions: { read: [], write: [] },
      modules: [],
    }
  }
}

function buildOrderUpdate(items: PluginRecord[], movingKey: string, direction: -1 | 1) {
  const index = items.findIndex((item) => item.pluginKey === movingKey)
  if (index < 0) return items

  const targetIndex = index + direction
  if (targetIndex < 0 || targetIndex >= items.length) return items

  const next = [...items]
  const [current] = next.splice(index, 1)
  next.splice(targetIndex, 0, current)

  return next.map((item, nextIndex) => ({
    pluginKey: item.pluginKey,
    orderIndex: nextIndex,
  }))
}

function MenuButton({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean
  icon: React.ReactNode
  label: string
  onClick: () => void
}) {
  // 描述移到对应的内容区，导航只保留可换行的分类名称。
  return (
    <Button
      variant={active ? "secondary" : "ghost"}
      className="h-auto min-w-0 max-w-full justify-start gap-2 whitespace-normal px-3 py-2 text-left"
      aria-current={active ? "true" : undefined}
      onClick={onClick}
    >
      {icon}
      <span className="min-w-0 [overflow-wrap:anywhere]">{label}</span>
    </Button>
  )
}

export default function SettingsPage() {
  const t = useT()
  const { language, setLanguage } = useAppLanguage()
  const [section, setSection] = React.useState<SettingsSection>("plugins")
  const [plugins, setPlugins] = React.useState<PluginRecord[]>([])
  const [loading, setLoading] = React.useState(true)
  const [savingKey, setSavingKey] = React.useState<string | null>(null)
  const [editorOpen, setEditorOpen] = React.useState(false)
  const [restartOpen, setRestartOpen] = React.useState(false)
  const [spaceRestartOpen, setSpaceRestartOpen] = React.useState(false)
  const [deleteSpaceOpen, setDeleteSpaceOpen] = React.useState(false)
  // 删除空间前必须输入空间名确认，防止误删整个空间数据。
  const [deleteSpaceConfirmInput, setDeleteSpaceConfirmInput] = React.useState("")
  const [deletingSpace, setDeletingSpace] = React.useState(false)
  const [spaceDialogOpen, setSpaceDialogOpen] = React.useState(false)
  const [spaceDialogMode, setSpaceDialogMode] = React.useState<"create" | "migrate">("create")
  const [currentSpace, setCurrentSpace] = React.useState<SpaceRecord | null>(null)
  const [spaceList, setSpaceList] = React.useState<SpaceRecord[]>([])
  const [storagePath, setStoragePath] = React.useState("")
  const [draft, setDraft] = React.useState<PluginDraft>(DEFAULT_DRAFT)
  const [updateSettings, setUpdateSettingsState] = React.useState<UpdateSettings>(DEFAULT_UPDATE_SETTINGS)
  const [updateStatus, setUpdateStatus] = React.useState<UpdateStatus>(DEFAULT_UPDATE_STATUS)
  const [checkingUpdate, setCheckingUpdate] = React.useState(false)
  // 页面级操作错误：异步操作失败时在页面顶部给出可见反馈，而不是静默失败。
  const [actionError, setActionError] = React.useState<string | null>(null)
  // 日期格式偏好：持久化保存，后续统一驱动各页面日期显示。
  const [dateFormat, setDateFormat] = React.useState(() => {
    if (typeof window === "undefined") return "YYYY-MM-DD"
    return window.localStorage.getItem(DATE_FORMAT_STORAGE_KEY) || "YYYY-MM-DD"
  })

  React.useEffect(() => {
    window.localStorage.setItem(DATE_FORMAT_STORAGE_KEY, dateFormat)
  }, [dateFormat])

  const loadPlugins = React.useCallback(async () => {
    setLoading(true)
    try {
      const rows = await listPlugins()
      setPlugins(rows)
    } catch (err) {
      // 加载失败要区分于“没有插件”：给出错误态而不是伪装成空列表。
      setActionError(err instanceof Error ? `插件列表加载失败：${err.message}` : "插件列表加载失败")
    } finally {
      setLoading(false)
    }
  }, [])

  const loadSpaceState = React.useCallback(async () => {
    // 空间信息来自账号级注册表，设置页只展示当前空间并提供迁移入口。
    try {
      const [bootstrapState, current, spaces] = await Promise.all([
        getSpaceBootstrapState(),
        getCurrentSpace(),
        listSpaces(),
      ])

      setCurrentSpace(current || bootstrapState.currentSpace)
      setSpaceList(spaces.length > 0 ? spaces : bootstrapState.spaces)
      setSpaceDialogMode("create")
      setSpaceDialogOpen(bootstrapState.bootstrapRequired || !current)
    } catch (err) {
      setActionError(err instanceof Error ? `空间信息加载失败：${err.message}` : "空间信息加载失败")
    }
  }, [])

  React.useEffect(() => {
    // 首次进入设置页时同时加载插件列表和插件存放路径。
    void loadPlugins()
    void getPluginRootPath().then((path) => setStoragePath(path))
    void loadSpaceState()
    void getUpdateSnapshot().then((snapshot) => {
      setUpdateSettingsState(snapshot.settings)
      setUpdateStatus(snapshot.status)
    })
  }, [loadPlugins, loadSpaceState])

  React.useEffect(() => {
    // 空间发生切换或迁移时刷新当前空间信息，避免设置页显示旧路径。
    const unsubscribeSpaces = window.horaDB?.onSpacesChanged?.(() => {
      void loadSpaceState()
      void getPluginRootPath().then((path) => setStoragePath(path))
    })
    const unsubscribeUpdates = window.horaDB?.onUpdateStatusChanged?.((status) => {
      setUpdateStatus(status)
      setCheckingUpdate(status.state === "checking")
    })

    return () => {
      unsubscribeSpaces?.()
      unsubscribeUpdates?.()
    }
  }, [loadSpaceState])

  async function handleRefresh() {
    setSavingKey("refresh")
    try {
      const rows = await refreshPlugins()
      setPlugins(rows)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "刷新插件失败")
    } finally {
      setSavingKey(null)
    }
  }

  async function saveUpdateSettings(input: Partial<UpdateSettings>) {
    const next = await setUpdateSettings({ ...updateSettings, ...input })
    setUpdateSettingsState(next)
  }

  async function handleCheckUpdates() {
    setCheckingUpdate(true)
    try {
      const status = await checkForUpdates()
      setUpdateStatus(status)
      const snapshot = await getUpdateSnapshot()
      setUpdateSettingsState(snapshot.settings)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "检查更新失败")
    } finally {
      setCheckingUpdate(false)
    }
  }

  async function handleOpenReleasePage() {
    await openReleasePage(updateStatus.update?.releaseUrl)
  }

  async function handleImportPlugin() {
    setSavingKey("import")
    try {
      const result = await importPluginPackage()
      if (result?.plugins) {
        setPlugins(result.plugins)
      } else {
        await loadPlugins()
      }

      if (result?.restartRecommended) {
        setRestartOpen(true)
      }
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "导入插件失败")
    } finally {
      setSavingKey(null)
    }
  }

  async function handleMigrateSpace({ rootPath }: { rootPath: string }) {
    // 迁移当前空间时只接受目标路径，名称沿用现有空间名，避免路径变更时误改结构名。
    try {
      await migrateCurrentSpace({ rootPath })
      await loadSpaceState()
      await getPluginRootPath().then((path) => setStoragePath(path))
      setSpaceRestartOpen(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "迁移空间失败")
    }
  }

  async function handleDeleteCurrentSpace() {
    if (!currentSpace || spaceList.length <= 1) return
    setDeletingSpace(true)
    try {
      // 删除空间只清理 Hora 管理的数据项，不删除用户选择的根目录本身。
      await deleteSpace(currentSpace.id)
      await loadSpaceState()
      await getPluginRootPath().then((path) => setStoragePath(path))
      setDeleteSpaceOpen(false)
      setSpaceRestartOpen(true)
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "删除空间失败")
    } finally {
      setDeletingSpace(false)
    }
  }

  function openCreateSpaceDialog() {
    setSpaceDialogMode("create")
    setSpaceDialogOpen(true)
  }

  function openMigrateSpaceDialog() {
    setSpaceDialogMode("migrate")
    setSpaceDialogOpen(true)
  }

  async function handleSpaceSubmit(input: { name: string; rootPath: string }) {
    // 根据模式区分创建与迁移，避免在迁移场景里误创建新空间记录。
    if (spaceDialogMode === "migrate") {
      await handleMigrateSpace(input)
      return
    }

    await createSpace(input)
    await loadSpaceState()
    await getPluginRootPath().then((path) => setStoragePath(path))
  }

  async function handleToggleEnabled(plugin: PluginRecord) {
    setSavingKey(plugin.pluginKey)
    try {
      const next = await setPluginEnabled(plugin.pluginKey, plugin.enabled !== 1)
      if (!next) return
      setPlugins((current) => current.map((item) => (item.pluginKey === plugin.pluginKey ? next : item)))
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "切换插件状态失败")
    } finally {
      setSavingKey(null)
    }
  }

  async function handleMove(pluginKey: string, direction: -1 | 1) {
    const nextItems = buildOrderUpdate(plugins, pluginKey, direction)
    if (nextItems.length === 0) return

    setSavingKey(pluginKey)
    try {
      await reorderPlugins({ items: nextItems })
      setPlugins((current) => {
        const orderMap = new Map(nextItems.map((item) => [item.pluginKey, item.orderIndex]))
        return [...current]
          .sort((left, right) => (orderMap.get(left.pluginKey) ?? left.orderIndex) - (orderMap.get(right.pluginKey) ?? right.orderIndex))
          .map((item, index) => ({ ...item, orderIndex: index }))
      })
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "调整插件排序失败")
    } finally {
      setSavingKey(null)
    }
  }

  async function openEditor(pluginKey: string) {
    const current = await getPlugin(pluginKey)
    if (!current) return

    setDraft({
      pluginKey: current.pluginKey,
      displayName: current.displayName,
      description: current.description ?? "",
      version: current.version,
      uiMode: current.uiMode,
      settingsJson: current.settingsJson || "{}",
    })
    setEditorOpen(true)
  }

  async function saveEditor() {
    if (!draft.pluginKey) return

    setSavingKey(draft.pluginKey)
    try {
      const next = await updatePlugin({
        pluginKey: draft.pluginKey,
        displayName: draft.displayName,
        description: draft.description,
        version: draft.version,
        uiMode: draft.uiMode,
        settingsJson: draft.settingsJson,
      })

      if (!next) return
      setPlugins((current) => current.map((item) => (item.pluginKey === next.pluginKey ? next : item)))
      setEditorOpen(false)
    } catch (err) {
      // 保存失败保持弹窗打开并在页面顶部提示，用户编辑不丢失。
      setActionError(err instanceof Error ? err.message : "保存插件失败")
    } finally {
      setSavingKey(null)
    }
  }

  const currentDraftPlugin = plugins.find((item) => item.pluginKey === draft.pluginKey) || null
  const currentDraftManifest = currentDraftPlugin ? safeParseManifest(currentDraftPlugin.manifestJson) : null
  const storagePathLabel = storagePath || "正在加载插件存放路径..."
  const currentSpaceName = currentSpace?.name || t("chooseSpace")
  const currentSpacePath = currentSpace?.rootPath || t("chooseSpaceToStart")

  return (
    <div className="@container mx-auto flex w-full min-w-0 max-w-7xl flex-col gap-4 p-2 sm:p-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <Settings2 className="size-5 text-primary" />
          <h1 className="text-2xl font-semibold tracking-tight">{t("settings")}</h1>
        </div>

        {actionError ? (
          <p role="alert" className="rounded-lg border border-destructive/30 px-3 py-2 text-sm text-destructive [overflow-wrap:anywhere]">
            {actionError}
          </p>
        ) : null}
      </div>

      {/* 按设置内容区宽度切换导航布局，主侧栏展开后也不会挤压表单。 */}
      <div className="grid min-w-0 gap-4 @min-[760px]:grid-cols-[11rem_minmax(0,1fr)]">
        <nav aria-label={t("settings")} className="flex min-w-0 flex-wrap content-start gap-1 @min-[760px]:flex-col">
            <MenuButton
              active={section === "general"}
              icon={<SlidersHorizontal className="size-4" />}
              label={t("general")}
              onClick={() => setSection("general")}
            />
            <MenuButton
              active={section === "language"}
              icon={<Settings2 className="size-4" />}
              label={t("language")}
              onClick={() => setSection("language")}
            />
            <MenuButton
              active={section === "location"}
              icon={<Settings2 className="size-4" />}
              label={t("location")}
              onClick={() => setSection("location")}
            />
            <MenuButton
              active={section === "mail"}
              icon={<Mail className="size-4" />}
              label={t("mail")}
              onClick={() => setSection("mail")}
            />
            <MenuButton
              active={section === "plugins"}
              icon={<FolderUp className="size-4" />}
              label={t("plugins")}
              onClick={() => setSection("plugins")}
            />
            {/* Git 同步配置只作用于当前空间。 */}
            <MenuButton
              active={section === "git-sync"}
              icon={<Settings2 className="size-4" />}
              label="Git 同步"
              onClick={() => setSection("git-sync")}
            />
        </nav>

        <div className="@container min-w-0 [overflow-wrap:anywhere]">
          {section === "git-sync" ? (
            <GitSyncSettings />
          ) : section === "mail" ? (
            <MailSettingsPanel />
          ) : section === "plugins" ? (
            <>
              <Card>
                <CardHeader className="flex flex-col gap-4 @min-[520px]:flex-row @min-[520px]:items-center @min-[520px]:justify-between">
                  <div>
                    <CardTitle>{t("plugins")}</CardTitle>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button variant="outline" onClick={() => void handleRefresh()} disabled={savingKey === "refresh"}>
                      <RefreshCw className="mr-2 size-4" />
                      {t("refresh")}
                    </Button>
                    <Button onClick={() => void handleImportPlugin()} disabled={savingKey === "import"}>
                      <FolderUp className="mr-2 size-4" />
                      {t("import")}
                    </Button>
                  </div>
                </CardHeader>

                <CardContent className="space-y-4">
                  {loading ? (
                    <div className="grid gap-3 @min-[720px]:grid-cols-2">
                      {[0, 1].map((item) => (
                        <Card key={item} className="p-4">
                          <div className="space-y-3">
                            <ShimmerDemo className="h-4 w-40" />
                            <ShimmerDemo className="h-4 w-3/5" />
                            <ShimmerDemo className="h-20 w-full rounded-xl" />
                          </div>
                        </Card>
                      ))}
                    </div>
                  ) : plugins.length === 0 ? (
                    <Empty className="rounded-xl border border-dashed py-10">
                      <EmptyHeader>
                        <EmptyMedia variant="icon">
                          <FolderUp className="size-4" />
                        </EmptyMedia>
                        <EmptyTitle>还没有导入任何插件</EmptyTitle>
                      </EmptyHeader>
                    </Empty>
                  ) : (
                    <div className="grid gap-4 @min-[720px]:grid-cols-2">
                      {plugins.map((plugin, index) => {
                        const manifest = safeParseManifest(plugin.manifestJson)
                        const permissionsRead = manifest.permissions.read.join(" / ") || "无"
                        const permissionsWrite = manifest.permissions.write.join(" / ") || "无"

                        return (
                          <Card key={plugin.pluginKey} className="overflow-hidden">
                            <CardHeader className="gap-3">
                              <div className="flex items-start justify-between gap-3">
                                <div className="space-y-1">
                                  <div className="flex flex-wrap items-center gap-2">
                                    <CardTitle className="text-lg">{plugin.displayName}</CardTitle>
                                    <Badge variant={plugin.enabled === 1 ? "default" : "secondary"}>
                                      {plugin.enabled === 1 ? "已启用" : "已停用"}
                                    </Badge>
                                    <Badge variant={plugin.isInstalled === 1 ? "outline" : "secondary"}>
                                      {plugin.isInstalled === 1 ? "已挂载" : "离线"}
                                    </Badge>
                                    <Badge variant="outline">{plugin.uiMode}</Badge>
                                  </div>
                                  <CardDescription className="max-w-xl">{plugin.description || "暂无描述"}</CardDescription>
                                </div>

                                <div className="flex items-center gap-2">
                                  <Switch
                                    checked={plugin.enabled === 1}
                                    onCheckedChange={() => void handleToggleEnabled(plugin)}
                                    disabled={savingKey === plugin.pluginKey}
                                  />
                                </div>
                              </div>

                              {/* 技术字段集中到可展开的详情，长路径可完整阅读。 */}
                              <details className="min-w-0 text-sm text-muted-foreground">
                                <summary className="cursor-pointer">插件详情</summary>
                                <p>{plugin.pluginKey} · {plugin.version}</p>
                                <p>{plugin.sourcePath}</p>
                              </details>
                            </CardHeader>

                            <CardContent className="space-y-4">
                              <div className="space-y-2">
                                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">插件模块</p>
                                <div className="flex flex-wrap gap-2">
                                  {manifest.modules.length > 0 ? (
                                    manifest.modules.map((module) => (
                                      <Badge key={module.id} variant="secondary">
                                        {module.title}
                                      </Badge>
                                    ))
                                  ) : (
                                    <span className="text-sm text-muted-foreground">暂无模块</span>
                                  )}
                                </div>
                              </div>

                              <div className="grid gap-3 rounded-lg border bg-muted/20 p-3 text-sm @min-[440px]:grid-cols-2">
                                <div>
                                  <p className="text-xs text-muted-foreground">读取权限</p>
                                  <p className="mt-1">{permissionsRead}</p>
                                </div>
                                <div>
                                  <p className="text-xs text-muted-foreground">写入权限</p>
                                  <p className="mt-1">{permissionsWrite}</p>
                                </div>
                              </div>

                              <div className="flex flex-wrap gap-2">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => void handleMove(plugin.pluginKey, -1)}
                                  disabled={savingKey === plugin.pluginKey || index === 0}
                                >
                                  <ArrowUp className="mr-2 size-4" />
                                  上移
                                </Button>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => void handleMove(plugin.pluginKey, 1)}
                                  disabled={savingKey === plugin.pluginKey || index === plugins.length - 1}
                                >
                                  <ArrowDown className="mr-2 size-4" />
                                  下移
                                </Button>
                                <Button size="sm" onClick={() => void openEditor(plugin.pluginKey)} disabled={savingKey === plugin.pluginKey}>
                                  编辑设置
                                </Button>
                              </div>
                            </CardContent>
                          </Card>
                        )
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            </>
          ) : section === "general" ? (
            <div className="space-y-6">
              <Card>
                <CardHeader className="flex flex-col gap-4 @min-[520px]:flex-row @min-[520px]:items-start @min-[520px]:justify-between">
                  <div>
                    <CardTitle>软件更新</CardTitle>
                  </div>
                  <Badge variant={updateStatus.state === "available" ? "default" : "secondary"}>
                    {updateStateLabel(updateStatus.state)}
                  </Badge>
                </CardHeader>
                <CardContent className="space-y-5">
                  <div className="grid gap-4 @min-[520px]:grid-cols-3">
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <p className="text-xs text-muted-foreground">当前版本</p>
                      <p className="mt-1 text-lg font-semibold">{updateStatus.currentVersion}</p>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <p className="text-xs text-muted-foreground">最近检查</p>
                      <p className="mt-1 text-sm">{formatDateTime(updateSettings.lastCheckedAt || updateStatus.checkedAt)}</p>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-3">
                      <p className="text-xs text-muted-foreground">更新源</p>
                      <p className="mt-1 truncate text-sm">GitHub Releases</p>
                    </div>
                  </div>

                  <div className="grid gap-4 @min-[520px]:grid-cols-2">
                    <div className="flex items-center justify-between gap-3 rounded-lg border p-3">
                      <div>
                        <Label>自动检查更新</Label>
                      </div>
                      <Switch
                        aria-label="自动检查更新"
                        checked={updateSettings.enabled}
                        onCheckedChange={(checked) => void saveUpdateSettings({ enabled: checked })}
                      />
                    </div>

                    <div className="grid gap-2">
                      <Label htmlFor="settings-update-schedule">检查规则</Label>
                      <Select
                        disabled={!updateSettings.enabled}
                        value={updateSettings.schedule}
                        onValueChange={(value) => void saveUpdateSettings({ schedule: value as UpdateSettings["schedule"] })}
                      >
                        <SelectTrigger id="settings-update-schedule" className="w-full">
                          <SelectValue placeholder="选择规则" />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="daily">每天固定时间</SelectItem>
                          <SelectItem value="startup">每次启动后</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>

                    <div className="grid gap-2">
                      <Label htmlFor="settings-update-time">每日检查时间</Label>
                      <Select
                        value={String(updateSettings.dailyHour)}
                        onValueChange={(value) => void saveUpdateSettings({ dailyHour: Number.parseInt(value, 10) })}
                        disabled={!updateSettings.enabled || updateSettings.schedule !== "daily"}
                      >
                        <SelectTrigger id="settings-update-time" className="w-full">
                          <SelectValue placeholder="选择时间" />
                        </SelectTrigger>
                        <SelectContent>
                          {Array.from({ length: 24 }, (_, hour) => (
                            <SelectItem key={hour} value={String(hour)}>
                              {String(hour).padStart(2, "0")}:00
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => void handleCheckUpdates()} disabled={checkingUpdate}>
                      <RefreshCw className="mr-2 size-4" />
                      {checkingUpdate ? "正在检查..." : "立即检查更新"}
                    </Button>
                    <Button
                      variant="outline"
                      onClick={() => void handleOpenReleasePage()}
                      disabled={!updateStatus.update?.releaseUrl}
                    >
                      <ExternalLink className="mr-2 size-4" />
                      前往下载
                    </Button>
                  </div>

                  {updateStatus.state === "available" && updateStatus.update ? (
                    <div className="rounded-xl border bg-card p-4">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="text-sm text-muted-foreground">发现新版本</p>
                          <h3 className="mt-1 text-xl font-semibold">{updateStatus.update.name}</h3>
                        </div>
                        <Badge variant="outline">{updateStatus.update.tagName}</Badge>
                      </div>
                      <p className="mt-3 text-sm leading-6 text-muted-foreground">{updateStatus.update.summary}</p>
                      <p className="mt-3 text-xs text-muted-foreground">
                        发布时间：{formatDateTime(updateStatus.update.publishedAt)}
                      </p>
                    </div>
                  ) : null}

                  {updateStatus.state === "not-available" ? (
                    <div className="rounded-lg border border-dashed bg-muted/20 p-4 text-sm text-muted-foreground">
                      当前已经是最新稳定版。
                    </div>
                  ) : null}

                  {updateStatus.state === "error" ? (
                    <div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm text-destructive">
                      {updateStatus.error || "检查更新失败，请稍后重试。"}
                    </div>
                  ) : null}
                </CardContent>
              </Card>

            </div>
          ) : section === "language" ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("language")}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4 @min-[440px]:grid-cols-2">
                <div className="grid gap-2">
                  <Label htmlFor="settings-language">{t("interfaceLanguage")}</Label>
                  <Select value={language} onValueChange={(value) => setLanguage(value as typeof language)}>
                    <SelectTrigger id="settings-language" className="w-full">
                      <SelectValue placeholder={t("chooseLanguage")} />
                    </SelectTrigger>
                    <SelectContent>
                      {getLanguageOptions().map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="settings-date-format">{t("dateFormat")}</Label>
                  <Select value={dateFormat} onValueChange={(value) => setDateFormat(value)}>
                    <SelectTrigger id="settings-date-format" className="w-full">
                      <SelectValue placeholder={t("selectFormat")} />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="YYYY-MM-DD">YYYY-MM-DD</SelectItem>
                      <SelectItem value="MM/DD/YYYY">MM/DD/YYYY</SelectItem>
                      <SelectItem value="DD/MM/YYYY">DD/MM/YYYY</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </CardContent>
            </Card>
          ) : section === "location" ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("location")}</CardTitle>
              </CardHeader>
              <CardContent className="grid gap-4">
                <div className="grid gap-2">
                  <Label htmlFor="settings-space-path">{t("spacePath")}</Label>
                  <Input id="settings-space-path" value={currentSpacePath} readOnly />
                </div>
                <div className="grid gap-2">
                  <Label htmlFor="settings-plugin-path">插件目录</Label>
                  <Input id="settings-plugin-path" value={storagePathLabel} readOnly />
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" disabled={!currentSpace} onClick={openMigrateSpaceDialog}>
                    迁移空间
                  </Button>
                  <Button type="button" onClick={openCreateSpaceDialog}>
                    创建空间
                  </Button>
                  <Button
                    type="button"
                    variant="destructive"
                    disabled={!currentSpace || spaceList.length <= 1}
                    onClick={() => setDeleteSpaceOpen(true)}
                  >
                    <Trash2 className="size-4" />
                    删除当前空间
                  </Button>
                </div>
              </CardContent>
            </Card>
          ) : null}
        </div>
      </div>

      <Dialog open={editorOpen} onOpenChange={setEditorOpen}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t("editSettings")}</DialogTitle>
            <DialogDescription>这里只调整插件管理元数据，不改插件内部业务逻辑。</DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-2">
            <div className="grid gap-2">
              <Label htmlFor="plugin-key">插件 key</Label>
              <Input id="plugin-key" value={draft.pluginKey} disabled />
            </div>

            <div className="grid gap-2">
              <Label htmlFor="plugin-name">显示名称</Label>
              <Input
                id="plugin-name"
                value={draft.displayName}
                onChange={(event) => setDraft((current) => ({ ...current, displayName: event.target.value }))}
              />
            </div>

            <div className="grid gap-2">
              <Label htmlFor="plugin-version">版本号</Label>
              <Input
                id="plugin-version"
                value={draft.version}
                onChange={(event) => setDraft((current) => ({ ...current, version: event.target.value }))}
              />
            </div>

            <div className="grid gap-2">
              <Label htmlFor="plugin-mode">展示模式</Label>
              <Select
                value={draft.uiMode}
                onValueChange={(value) => setDraft((current) => ({ ...current, uiMode: value as PluginUiMode }))}
              >
                <SelectTrigger id="plugin-mode">
                  <SelectValue placeholder={t("selectMode")} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="panel">panel</SelectItem>
                  <SelectItem value="editor">editor</SelectItem>
                  <SelectItem value="display">display</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <div className="grid gap-2">
              <Label htmlFor="plugin-desc">描述</Label>
              <Textarea
                id="plugin-desc"
                value={draft.description}
                onChange={(event) => setDraft((current) => ({ ...current, description: event.target.value }))}
                className="min-h-24"
              />
            </div>

            {/* 常用标量配置可直接编辑，原始 JSON 保留给嵌套结构。 */}
            <PluginSettingFields
              value={draft.settingsJson}
              onChange={(settingsJson) => setDraft((current) => ({ ...current, settingsJson }))}
            />
            <details className="rounded-lg border p-3">
              <summary className="cursor-pointer text-sm font-medium">高级插件设置</summary>
              <Label className="mt-3" htmlFor="plugin-settings">原始 JSON 配置</Label>
              <Textarea
                id="plugin-settings"
                value={draft.settingsJson}
                onChange={(event) => setDraft((current) => ({ ...current, settingsJson: event.target.value }))}
                className="mt-2 min-h-28 font-mono text-xs"
              />
            </details>

            <div className="rounded-lg border bg-muted/20 p-3 text-xs text-muted-foreground">
              {currentDraftManifest ? (
                <>当前模块：{currentDraftManifest.modules.map((module) => module.title).join(" / ") || "暂无模块"}</>
              ) : (
                "插件清单暂不可读。"
              )}
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setEditorOpen(false)}>
              {t("cancel")}
            </Button>
            <Button onClick={() => void saveEditor()} disabled={savingKey === draft.pluginKey}>
              {t("save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={restartOpen} onOpenChange={setRestartOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>插件已导入</AlertDialogTitle>
            <AlertDialogDescription>建议重启应用，让新插件的入口和菜单注册完全生效。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>稍后重启</AlertDialogCancel>
            <AlertDialogAction onClick={() => void restartApp()}>立即重启</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={spaceRestartOpen} onOpenChange={setSpaceRestartOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>空间路径已更新</AlertDialogTitle>
            <AlertDialogDescription>当前空间数据已移动到新路径，建议立刻重启应用以确保所有页面和插件都指向新目录。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>稍后重启</AlertDialogCancel>
            <AlertDialogAction onClick={() => void restartApp()}>立即重启</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={deleteSpaceOpen} onOpenChange={(open) => {
        setDeleteSpaceOpen(open)
        if (!open) setDeleteSpaceConfirmInput("")
      }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除当前空间？</AlertDialogTitle>
            <AlertDialogDescription>
              将从列表移除该空间，并把数据移入原目录下的备份文件夹。请输入「{currentSpaceName}」确认。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <Input
            value={deleteSpaceConfirmInput}
            onChange={(event) => setDeleteSpaceConfirmInput(event.target.value)}
            placeholder={currentSpaceName}
            disabled={deletingSpace}
          />
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deletingSpace}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deletingSpace || deleteSpaceConfirmInput.trim() !== currentSpaceName}
              onClick={() => void handleDeleteCurrentSpace()}
            >
              {deletingSpace ? "删除中..." : "确认删除"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <SpaceDialog
        open={spaceDialogOpen}
        mode={spaceDialogMode}
        title={spaceDialogMode === "migrate" ? "更改当前空间路径" : "创建空间"}
        description={
          spaceDialogMode === "migrate"
            ? "选择新的目录以迁移当前空间的数据与缓存。"
            : "为新空间命名并选择数据存放目录。"
        }
        submitLabel={spaceDialogMode === "migrate" ? "迁移空间" : "创建并进入"}
        defaultName={spaceDialogMode === "migrate" ? currentSpaceName : ""}
        defaultPath={spaceDialogMode === "migrate" ? (currentSpacePath === "尚未创建空间" ? "" : currentSpacePath) : ""}
        lockName={spaceDialogMode === "migrate"}
        onOpenChange={setSpaceDialogOpen}
        onSubmit={handleSpaceSubmit}
      />
    </div>
  )
}


// 旧插件无需迁移清单也能编辑现有标量字段，保留未展示的嵌套配置。
function PluginSettingFields({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  let fields: Record<string, unknown>
  try {
    const parsed = JSON.parse(value)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    fields = parsed
  } catch {
    return <p role="status" className="text-sm text-destructive">高级设置中的 JSON 格式不完整。</p>
  }
  const entries = Object.entries(fields).filter(([, item]) => ["boolean", "string", "number"].includes(typeof item))
  if (!entries.length) return null
  return (
    <div className="flex flex-col gap-2">
      {entries.map(([key, item]) => (
        <Label key={key} className="flex min-w-0 items-center justify-between gap-3">
          <span className="break-all">{key}</span>
          {typeof item === "boolean" ? (
            <input type="checkbox" checked={item} onChange={(event) => onChange(JSON.stringify({ ...fields, [key]: event.target.checked }, null, 2))} />
          ) : (
            <Input className="max-w-48" type={typeof item === "number" ? "number" : "text"} value={String(item)}
              onChange={(event) => {
                const next = typeof item === "number" ? event.target.valueAsNumber : event.target.value
                if (typeof next === "number" && !Number.isFinite(next)) return
                onChange(JSON.stringify({ ...fields, [key]: next }, null, 2))
              }} />
          )}
        </Label>
      ))}
    </div>
  )
}
