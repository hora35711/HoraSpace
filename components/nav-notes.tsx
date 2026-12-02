"use client"

import * as React from "react"
import { useRouter } from "next/navigation"
import { FilePlus2, FolderPlus, PenLine, Plus, RotateCcw, Trash2 } from "lucide-react"
import { NotesTree } from "@/components/notes-tree"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"

import {
  SidebarGroup,
  SidebarGroupLabel,
  SidebarGroupContent,
  SidebarMenu,
} from "@/components/ui/sidebar"

import { type NoteTreeNode } from "@/components/sidebar-data"
import { useT } from "@/lib/app-language"

type NavNotesProps = {
  tree: NoteTreeNode[]
}

// 拉平目录节点：给移动弹窗提供目标目录列表。
function collectFolderTargets(nodes: NoteTreeNode[]): NoteTreeNode[] {
  return nodes.flatMap((node) => {
    const children = collectFolderTargets(node.children)
    return node.nodeType === "folder" ? [node, ...children] : children
  })
}

type TrashEntry = {
  itemName: string
  originalPath: string
  nodeType: string
  deletedAt: string
  exists: boolean
}

// 回收站：删除的笔记/文件夹移入 .hora-trash，这里提供恢复与永久清理入口。
function TrashSection() {
  const [expanded, setExpanded] = React.useState(false)
  const [entries, setEntries] = React.useState<TrashEntry[]>([])
  const [error, setError] = React.useState<string | null>(null)
  const [busy, setBusy] = React.useState(false)
  // 清空回收站采用两步确认，避免误点后全部条目永久丢失。
  const [confirmingPurgeAll, setConfirmingPurgeAll] = React.useState(false)

  const loadTrash = React.useCallback(async () => {
    setError(null)
    try {
      const rows = (await window.horaDB?.listTrashEntries()) || []
      setEntries(rows)
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取回收站失败")
    }
  }, [])

  React.useEffect(() => {
    if (!expanded) return
    void loadTrash()
  }, [expanded, loadTrash])

  const runEntryAction = async (action: () => unknown) => {
    setBusy(true)
    setError(null)
    try {
      await action()
      await loadTrash()
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作失败")
    } finally {
      setBusy(false)
    }
  }

  const handlePurgeAll = async () => {
    if (!confirmingPurgeAll) {
      setConfirmingPurgeAll(true)
      setTimeout(() => setConfirmingPurgeAll(false), 3000)
      return
    }
    setConfirmingPurgeAll(false)
    await runEntryAction(() => window.horaDB?.purgeAllTrash())
  }

  return (
    <div className="border-b border-border/60 pb-1">
      <button
        type="button"
        onClick={() => setExpanded((value) => !value)}
        className="flex w-full items-center justify-between px-2 py-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <span>回收站{entries.length > 0 ? `（${entries.length}）` : ""}</span>
        <span className="text-[10px]">{expanded ? "收起" : "展开"}</span>
      </button>

      {expanded ? (
        <div className="space-y-1 px-2 pb-2">
          {error ? <p className="text-[11px] text-destructive dark:text-red-400">{error}</p> : null}
          {entries.length === 0 && !error ? (
            <p className="text-[11px] text-muted-foreground">回收站是空的</p>
          ) : null}
          {entries.length > 0 ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void handlePurgeAll()}
              className="w-full justify-center text-[11px]"
            >
              {confirmingPurgeAll ? "再次点击确认清空回收站" : "清空回收站"}
            </Button>
          ) : null}
          {entries.map((entry) => (
            <div key={entry.itemName} className="flex items-center justify-between gap-1 rounded-md border px-2 py-1">
              <div className="min-w-0">
                <div className="truncate text-[11px]">{entry.originalPath.split("/").pop()}</div>
                <div className="truncate text-[10px] text-muted-foreground">{entry.originalPath}</div>
                <div className="truncate text-[10px] text-muted-foreground/70">
                  {entry.deletedAt ? entry.deletedAt.slice(0, 16).replace("T", " ") : ""}
                </div>
              </div>
              <div className="flex shrink-0 gap-1">
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  disabled={busy || !entry.exists}
                  aria-label={`恢复 ${entry.originalPath}`}
                  title="恢复"
                  onClick={() => void runEntryAction(() => window.horaDB?.restoreTrashEntry(entry.itemName))}
                >
                  <RotateCcw className="size-3" />
                </Button>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="outline"
                  disabled={busy}
                  aria-label={`永久删除 ${entry.originalPath}`}
                  title="永久删除"
                  onClick={() => void runEntryAction(() => window.horaDB?.purgeTrashEntry(entry.itemName))}
                >
                  <Trash2 className="size-3 text-destructive" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

// Notes 分组：渲染带 id 的目录树。
export function NavNotes({ tree }: NavNotesProps) {
  const t = useT()
  const router = useRouter()
  // 根目录新建文件夹弹层状态。
  const [open, setOpen] = React.useState(false)
  // 根目录文件夹名称输入。
  const [folderName, setFolderName] = React.useState("新建文件夹")
  // 提交中状态，避免重复点击。
  const [submitting, setSubmitting] = React.useState(false)
  // 所有可作为移动目标的文件夹。
  const folderTargets = React.useMemo(() => collectFolderTargets(tree), [tree])
  // 保留匹配节点的祖先，搜索结果仍显示其原目录层级。
  const [search, setSearch] = React.useState("")
  const query = search.trim().toLocaleLowerCase()
  const matchingTree = React.useMemo(() => {
    function filterNodes(nodes: NoteTreeNode[]): NoteTreeNode[] {
      return nodes.flatMap((node) => {
        if (node.title.toLocaleLowerCase().includes(query)) return [node]
        const children = filterNodes(node.children || [])
        return children.length ? [{ ...node, children }] : []
      })
    }
    return query ? filterNodes(tree) : tree
  }, [tree, query])

  // 打开弹层时重置默认名称。
  const handleOpenCreateRootFolder = () => {
    setFolderName("新建文件夹")
    setOpen(true)
  }

  // 创建根目录文件夹：parentId 传 null，且 nodeType 固定 folder。
  const handleCreateRootFolder = async () => {
    if (submitting) return
    const nextName = folderName.trim()
    if (!nextName) return
    setSubmitting(true)
    try {
      await window.horaDB?.createNoteNode({
        parentId: null,
        nodeType: "folder",
        title: nextName,
      })
      setOpen(false)
      setFolderName("新建文件夹")
    } finally {
      setSubmitting(false)
    }
  }

  // 在根目录直接新建笔记/绘图并打开：新用户不再需要先建文件夹、再右键文件夹新建文件。
  const handleCreateRootFile = async (kind: "markdown" | "drawing") => {
    try {
      const created = await window.horaDB?.createNoteNode({
        parentId: null,
        nodeType: "file",
        fileKind: kind,
        title: kind === "drawing" ? "新建绘图" : "新建笔记",
      }) as { id?: string } | null | undefined

      if (created?.id) {
        router.push(`/notes/${created.id}`)
      }
    } catch (error) {
      console.error("根目录新建笔记失败", error)
    }
  }

  return (
    <SidebarGroup>
      {/* Notes 标题行右侧加号：下拉菜单提供新建笔记/绘图/文件夹入口。 */}
      <SidebarGroupLabel className="flex items-center justify-between">
        <span>{t("notes")}</span>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              className="h-6 w-6"
              aria-label="在根目录新建"
            >
              <Plus className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void handleCreateRootFile("markdown")}>
              <FilePlus2 className="size-4" />
              新建笔记
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => void handleCreateRootFile("drawing")}>
              <PenLine className="size-4" />
              新建绘图
            </DropdownMenuItem>
            <DropdownMenuItem onClick={handleOpenCreateRootFolder}>
              <FolderPlus className="size-4" />
              {t("createFolder")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarGroupLabel>

      <SidebarGroupContent>
        <SidebarMenu>
          <Input aria-label="搜索笔记" placeholder="搜索笔记" value={search} onChange={(event) => setSearch(event.target.value)} className="mb-1 group-data-[collapsible=icon]:hidden" />
          {query && !matchingTree.length ? <p role="status" className="px-2 text-sm text-muted-foreground">没有匹配的笔记</p> : null}
          {matchingTree.map((item) => (
            <NotesTree key={item.id} item={item} folderTargets={folderTargets} revealMatches={Boolean(query)} />
          ))}
        </SidebarMenu>
      </SidebarGroupContent>

      <TrashSection />

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("createFolder")}</DialogTitle>
            <DialogDescription>将在 Notes 根目录创建文件夹。</DialogDescription>
          </DialogHeader>

          <Input
            autoFocus
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
            placeholder={t("folderName")}
            // 回车直接确认创建，减少额外点击。
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault()
                void handleCreateRootFolder()
              }
            }}
          />

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setOpen(false)}
              disabled={submitting}
            >
              {t("cancel")}
            </Button>
            <Button type="button" onClick={() => void handleCreateRootFolder()} disabled={submitting}>
              {t("confirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SidebarGroup>
  )
}
