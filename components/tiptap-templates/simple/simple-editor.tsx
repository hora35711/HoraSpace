"use client"

// SimpleEditor：基于 Tiptap 官方 simple template，支持外部内容接入与保存回调。

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react"
import {
  EditorContent,
  EditorContext,
  ReactNodeViewRenderer,
  useCurrentEditor,
  useEditorState,
  useEditor,
} from "@tiptap/react"
import { CodeBlockLowlight } from "@tiptap/extension-code-block-lowlight"
import { Mathematics } from "@tiptap/extension-mathematics"
import { Markdown } from "@tiptap/markdown"

// --- Tiptap Core Extensions ---
import { StarterKit } from "@tiptap/starter-kit"
import { Image } from "@tiptap/extension-image"
import { TaskItem, TaskList } from "@tiptap/extension-list"
import { Typography } from "@tiptap/extension-typography"
import { Highlight } from "@tiptap/extension-highlight"
import { Subscript } from "@tiptap/extension-subscript"
import { Superscript } from "@tiptap/extension-superscript"
import { Table } from "@tiptap/extension-table"
import { TableCell } from "@tiptap/extension-table-cell"
import { TableHeader } from "@tiptap/extension-table-header"
import { TableRow } from "@tiptap/extension-table-row"
import { CharacterCount, Placeholder, Selection } from "@tiptap/extensions"
import { common, createLowlight } from "lowlight"

// --- UI Primitives ---
import { Button } from "@/components/tiptap-ui-primitive/button"
import { Spacer } from "@/components/tiptap-ui-primitive/spacer"
import {
  Toolbar,
  ToolbarGroup,
  ToolbarSeparator,
} from "@/components/tiptap-ui-primitive/toolbar"

// --- Tiptap Node ---
import { ImageUploadNode } from "@/components/tiptap-node/image-upload-node/image-upload-node-extension"
import { HorizontalRule } from "@/components/tiptap-node/horizontal-rule-node/horizontal-rule-node-extension"
import { CodeBlockNodeView } from "@/components/tiptap-node/code-block-node/code-block-node-view"
import "@/components/tiptap-node/blockquote-node/blockquote-node.scss"
import "@/components/tiptap-node/code-block-node/code-block-node.scss"
import "@/components/tiptap-node/horizontal-rule-node/horizontal-rule-node.scss"
import "@/components/tiptap-node/list-node/list-node.scss"
import "@/components/tiptap-node/image-node/image-node.scss"
import "@/components/tiptap-node/heading-node/heading-node.scss"
import "@/components/tiptap-node/paragraph-node/paragraph-node.scss"

// --- Tiptap UI ---
import { HeadingDropdownMenu } from "@/components/tiptap-ui/heading-dropdown-menu"
import { ImageUploadButton } from "@/components/tiptap-ui/image-upload-button"
import { ListDropdownMenu } from "@/components/tiptap-ui/list-dropdown-menu"
import { BlockquoteButton } from "@/components/tiptap-ui/blockquote-button"
import { CodeBlockButton } from "@/components/tiptap-ui/code-block-button"
import {
  LinkPopover,
  LinkContent,
  LinkButton,
} from "@/components/tiptap-ui/link-popover"
import { MarkButton } from "@/components/tiptap-ui/mark-button"
import { UndoRedoButton } from "@/components/tiptap-ui/undo-redo-button"

// --- Icons ---
import { ArrowLeftIcon } from "@/components/tiptap-icons/arrow-left-icon"
import { HighlighterIcon } from "@/components/tiptap-icons/highlighter-icon"
import { LinkIcon } from "@/components/tiptap-icons/link-icon"
import { ListIcon } from "@/components/tiptap-icons/list-icon"
import { TrashIcon } from "@/components/tiptap-icons/trash-icon"

// --- Hooks ---
import { useIsBreakpoint } from "@/hooks/use-is-breakpoint"
import { useWindowSize } from "@/hooks/use-window-size"
import { useCursorVisibility } from "@/hooks/use-cursor-visibility"

// --- Components ---
import { ThemeToggle } from "@/components/tiptap-templates/simple/theme-toggle"

// --- Lib ---
import { handleImageUpload, MAX_FILE_SIZE, resolveImageSrcForDisplay } from "@/lib/tiptap-utils"
import { useT } from "@/lib/app-language"
import { cn } from "@/lib/utils"
import { Button as UiButton } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"

// --- Styles ---
import "@/components/tiptap-templates/simple/simple-editor.scss"
import "katex/dist/katex.min.css"

// SimpleEditor 入参：支持外部注入内容、监听变化、触发保存。
type SimpleEditorProps = {
  contentKey?: string
  initialMarkdown?: string
  onMarkdownChange?: (markdown: string) => void
  // 内容一旦修改立即回调（不序列化，仅用于置脏标记），保存入口会通过 flushMarkdown 拿到最新 Markdown。
  onDirtyChange?: () => void
  onSave?: () => void
  typewriterMode?: boolean
  focusMode?: boolean
  // 图片上传时读取当前笔记 ID（用于计算相对路径）。
  getUploadNoteId?: () => string | null
  // 当前笔记所在目录（相对 vault），用于把图片相对路径解析为显示地址。
  assetBaseDir?: string | null
}

// 暴露给父页面的命令式句柄：保存前同步取最新序列化结果。
export type SimpleEditorHandle = {
  flushMarkdown: () => string
}

type EditorStats = {
  characters: number
  words: number
}

// 当前笔记目录（相对 vault）：图片相对路径按它解析成 hora-asset:// 显示地址。
// NodeView 在渲染时创建，模块级变量由组件 effect 实时同步。
let currentAssetBaseDir: string | null = null

// 图片节点：Markdown 中存相对路径（Obsidian 兼容），显示时解析为本地资产协议地址。
const HoraImage = Image.extend({
  addNodeView() {
    return ({ node }) => {
      const dom = document.createElement("img")
      const src = String(node.attrs.src || "")
      dom.src = resolveImageSrcForDisplay(src, currentAssetBaseDir)
      dom.setAttribute("alt", String(node.attrs.alt || ""))
      dom.className = "hora-editor-image"
      dom.style.maxWidth = "100%"
      dom.style.borderRadius = "8px"
      return { dom }
    }
  },
})

type MathEditorTarget = {
  latex: string
  pos: number
  type: "inline" | "block"
}

const lowlight = createLowlight(common)

// 按代码内容中最长的反引号串选择围栏长度：
// 代码里出现单独一行 ``` 时用 4 个反引号包裹，避免序列化后提前闭合围栏吞掉后续正文。
function renderFencedCode(language: string, content: string): string {
  const maxRun = Math.max(0, ...Array.from(content.matchAll(/`+/g), (match) => match[0].length))
  const fence = "`".repeat(Math.max(3, maxRun + 1))
  return `${fence}${language}\n${content}\n${fence}`
}

// 扩展 Lowlight 代码块：普通代码继续高亮，Mermaid 使用 React 节点视图渲染图形。
const HoraCodeBlock = CodeBlockLowlight.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView, {
      // 光标进入代码内容时同步 selected，Mermaid 才展开其源码编辑区。
      selectedOnTextSelection: true,
    })
  },
  // 覆盖默认的固定 ``` 序列化，围栏长度随内容自适应。
  renderMarkdown: (node, helpers) => {
    const language = String(node.attrs?.language || "")
    const content = node.content ? helpers.renderChildren(node.content) : ""
    return renderFencedCode(language, content)
  },
})

// 统计信息集中读取，后续如果加阅读时间也只需要改这里。
function getEditorStats(editor: ReturnType<typeof useEditor>): EditorStats {
  return {
    characters: editor?.storage.characterCount.characters() ?? 0,
    words: editor?.storage.characterCount.words() ?? 0,
  }
}

// Tiptap 暂未内建脚注节点，会把普通文本中的 [^id] 转义；仅在代码围栏外恢复其 Markdown 语义。
function normalizeSerializedMarkdown(markdown: string) {
  let activeFence: string | null = null

  return markdown
    .split(/\r?\n/)
    .map((line) => {
      // 围栏跟踪同时记录字符与长度：4 反引号围栏内的 3 反引号行不会被误判成闭合。
      const fenceMatch = /^\s*((```+|~~~+))/.exec(line)
      if (fenceMatch) {
        const fence = fenceMatch[1]
        activeFence = activeFence === fence ? null : activeFence ?? fence
        return line
      }
      if (activeFence) return line

      return line.replace(/\\\[\^([^\]\r\n]+)\\\]/g, "[^$1]")
    })
    .join("\n")
}

// 打字机模式：把当前光标滚动到编辑器中线附近，减少长文档写作时的视线跳动。
function scrollEditorCursorToCenter(editor: ReturnType<typeof useEditor> | null) {
  if (!editor) return

  const { from } = editor.state.selection
  const cursorCoords = editor.view.coordsAtPos(from)
  // 正文容器独立滚动，统计浮层固定在外层时打字机模式也必须滚动正文而不是整个编辑器。
  const editorScroller = editor.view.dom.closest(".simple-editor-content")
  if (!(editorScroller instanceof HTMLElement)) return

  const scrollerRect = editorScroller.getBoundingClientRect()
  const targetTop = cursorCoords.top - scrollerRect.top + editorScroller.scrollTop - scrollerRect.height / 2
  editorScroller.scrollTo({
    top: Math.max(0, targetTop),
    behavior: "smooth",
  })
}

// 默认色高亮开关：代替多彩高亮弹窗，保证看到的效果与保存到 Markdown 的效果一致。
const HighlightToggleButton = () => {
  const { editor } = useCurrentEditor()
  const active = Boolean(editor?.isActive("highlight"))

  return (
    <Button
      variant={active ? "primary" : "ghost"}
      tooltip="高亮"
      onClick={() => {
        if (!editor) return
        editor.chain().focus().toggleHighlight().run()
      }}
      disabled={!editor?.can().toggleHighlight()}
    >
      <HighlighterIcon className="tiptap-button-icon" />
    </Button>
  )
}

const TableToolbarContent = () => {
  const { editor } = useCurrentEditor()
  const t = useT()
  // 光标移进或移出表格时重新计算按钮状态。
  const isInTable = useEditorState({ editor, selector: ({ editor }) => Boolean(editor?.isActive("table")) })

  return (
    <ToolbarGroup>
      <Button
        tooltip={t("editorInsertTable")}
        onClick={() => editor?.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()}
      >
        {/* 表格入口仅显示图标，按钮名称由 tooltip 提供。 */}
        <ListIcon className="tiptap-button-icon" />
      </Button>
      <Button
        tooltip={t("editorAddRow")}
        disabled={!isInTable}
        onClick={() => editor?.chain().focus().addRowAfter().run()}
      >
        <span className="tiptap-button-text">{t("editorRow")}</span>
      </Button>
      <Button
        tooltip={t("editorAddColumn")}
        disabled={!isInTable}
        onClick={() => editor?.chain().focus().addColumnAfter().run()}
      >
        <span className="tiptap-button-text">{t("editorColumn")}</span>
      </Button>
      <Button
        tooltip={t("editorDeleteTable")}
        disabled={!isInTable}
        onClick={() => editor?.chain().focus().deleteTable().run()}
      >
        <TrashIcon className="tiptap-button-icon" />
      </Button>
    </ToolbarGroup>
  )
}

// 数学工具栏直接插入官方 Mathematics 节点，节点会按 Markdown 的 $...$ / $$...$$ 往返保存。
const MathToolbarContent = () => {
  const { editor } = useCurrentEditor()
  const t = useT()

  return (
    <ToolbarGroup>
      <Button
        tooltip={t("editorInsertInlineMath")}
        onClick={() => editor?.chain().focus().insertInlineMath({ latex: "x" }).run()}
      >
        <span className="tiptap-button-text">∑</span>
      </Button>
      <Button
        tooltip={t("editorInsertBlockMath")}
        onClick={() => editor?.chain().focus().insertBlockMath({ latex: "x^2" }).run()}
      >
        <span className="tiptap-button-text">∫</span>
      </Button>
    </ToolbarGroup>
  )
}

const MainToolbarContent = ({
  onHighlighterClick,
  onLinkClick,
  isMobile,
}: {
  onHighlighterClick: () => void
  onLinkClick: () => void
  isMobile: boolean
}) => {
  return (
    <>
      <Spacer />

      <ToolbarGroup>
        <UndoRedoButton action="undo" />
        <UndoRedoButton action="redo" />
      </ToolbarGroup>

      <ToolbarSeparator />

      <ToolbarGroup>
        <HeadingDropdownMenu modal={false} levels={[1, 2, 3, 4]} />
        <ListDropdownMenu
          modal={false}
          types={["bulletList", "orderedList", "taskList"]}
        />
        <BlockquoteButton />
        <CodeBlockButton />
      </ToolbarGroup>

      <ToolbarSeparator />

      <ToolbarGroup>
        <MarkButton type="bold" />
        <MarkButton type="italic" />
        <MarkButton type="strike" />
        <MarkButton type="code" />
        <MarkButton type="underline" />
        {/* 高亮仅保留默认色（多彩高亮无法写入 Markdown，保存后会丢失颜色）。 */}
        {!isMobile ? (
          <HighlightToggleButton />
        ) : (
          <Button variant="ghost" onClick={onHighlighterClick} tooltip="高亮">
            <HighlighterIcon className="tiptap-button-icon" />
          </Button>
        )}
        {!isMobile ? <LinkPopover /> : <LinkButton onClick={onLinkClick} />}
      </ToolbarGroup>

      <ToolbarSeparator />

      <ToolbarGroup>
        <MarkButton type="superscript" />
        <MarkButton type="subscript" />
      </ToolbarGroup>

      <ToolbarSeparator />

      {/* 对齐格式无法写入 Markdown，保存后会丢失，因此不提供对齐按钮。 */}

      <MathToolbarContent />

      <ToolbarSeparator />

      <ToolbarGroup>
        {/* 图片按钮仅保留图标，完整名称继续通过 tooltip 和 aria-label 提供。 */}
        <ImageUploadButton />
      </ToolbarGroup>

      <ToolbarSeparator />

      <TableToolbarContent />

      <Spacer />

      {isMobile && <ToolbarSeparator />}

      <ToolbarGroup>
        <ThemeToggle />
      </ToolbarGroup>
    </>
  )
}

const MobileToolbarContent = ({
  type,
  onBack,
}: {
  type: "highlighter" | "link"
  onBack: () => void
}) => (
  <>
    <ToolbarGroup>
      <Button variant="ghost" onClick={onBack}>
        <ArrowLeftIcon className="tiptap-button-icon" />
        {type === "highlighter" ? (
          <HighlighterIcon className="tiptap-button-icon" />
        ) : (
          <LinkIcon className="tiptap-button-icon" />
        )}
      </Button>
    </ToolbarGroup>

    <ToolbarSeparator />

    {type === "highlighter" ? (
      <HighlightToggleButton />
    ) : (
      <LinkContent />
    )}
  </>
)

export const SimpleEditor = forwardRef<SimpleEditorHandle, SimpleEditorProps>(function SimpleEditor(
  {
    contentKey,
    initialMarkdown,
    onMarkdownChange,
    onDirtyChange,
    onSave,
    typewriterMode = false,
    focusMode = false,
    getUploadNoteId,
    assetBaseDir,
  }: SimpleEditorProps,
  ref,
) {
  const isMobile = useIsBreakpoint()
  const t = useT()
  const { height } = useWindowSize()
  const [mobileView, setMobileView] = useState<"main" | "highlighter" | "link">(
    "main"
  )
  const [editorStats, setEditorStats] = useState<EditorStats>({ characters: 0, words: 0 })
  const [mathEditorTarget, setMathEditorTarget] = useState<MathEditorTarget | null>(null)
  const [mathDraft, setMathDraft] = useState("")
  const [toolbarHeight, setToolbarHeight] = useState(0)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const typewriterModeRef = useRef(typewriterMode)
  // 编辑器实例引用：粘贴/拖拽图片时异步回调需要访问最新实例。
  const editorRef = useRef<ReturnType<typeof useEditor>>(null)
  // 防抖序列化定时器：输入停止 250ms 后才做整篇 Markdown 序列化与字数统计。
  const markdownSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 上传时读取当前笔记 ID，避免闭包拿到过期值。
  const getUploadNoteIdRef = useRef(getUploadNoteId)
  // useEditor 已使用首次内容创建文档，先记录它可避免挂载 effect 再 setContent 并触发 React flushSync 警告。
  const lastAppliedContentRef = useRef<{ key?: string; content?: string }>({
    key: contentKey,
    content: initialMarkdown,
  })

  // 同步图片显示用的笔记目录与上传 ID 读取函数。
  useEffect(() => {
    currentAssetBaseDir = assetBaseDir ?? null
    getUploadNoteIdRef.current = getUploadNoteId
  }, [assetBaseDir, getUploadNoteId])

  // 统一上传入口：真实写入空间 attachments 目录，返回相对路径存入 Markdown。
  const uploadImageFile = useCallback(
    (
      file: File,
      onProgress?: (event: { progress: number }) => void,
      abortSignal?: AbortSignal
    ) => handleImageUpload(file, onProgress, abortSignal, getUploadNoteIdRef.current?.() ?? null),
    []
  )

  // 粘贴/拖拽图片：按顺序插入到当前光标处，失败保留已有内容并打印错误。
  const insertImageFiles = useCallback(async (files: File[]) => {
    for (const file of files) {
      try {
        const src = await uploadImageFile(file)
        editorRef.current?.chain().focus().setImage({ src, alt: file.name }).run()
      } catch (error) {
        console.error("粘贴/拖拽图片失败:", error)
      }
    }
  }, [uploadImageFile])

  const setToolbarNode = useCallback((node: HTMLDivElement | null) => {
    // 工具栏高度只在挂载后读取，避免渲染阶段直接访问 ref 影响 React Compiler。
    toolbarRef.current = node
    setToolbarHeight(node?.getBoundingClientRect().height ?? 0)
  }, [])

  const editor = useEditor({
    immediatelyRender: false,
    editorProps: {
      attributes: {
        autocomplete: "off",
        autocorrect: "off",
        autocapitalize: "off",
        "aria-label": t("editorAriaLabel"),
        class: "simple-editor",
      },
      handleKeyDown: (_view, event) => {
        // 保留保存快捷键：Cmd/Ctrl + S。
        const isCommand = event.metaKey || event.ctrlKey
        if (isCommand && event.key.toLowerCase() === "s") {
          event.preventDefault()
          onSave?.()
          return true
        }
        if (typewriterModeRef.current) {
          // 等 Tiptap 完成当前按键事务后再滚动，保证使用最新光标坐标。
          window.requestAnimationFrame(() => scrollEditorCursorToCenter(editor))
        }
        return false
      },
      handlePaste: (_view, event) => {
        // 截图/复制图片粘贴：读取剪贴板图片文件，落盘后按顺序插入。
        const files = Array.from(event.clipboardData?.files ?? [])
        const imageFiles = files.filter((file) => file.type.startsWith("image/"))
        if (imageFiles.length === 0) return false
        event.preventDefault()
        void insertImageFiles(imageFiles)
        return true
      },
      handleDrop: (_view, event, _slice, moved) => {
        // 从文件管理器拖入图片：拦截默认文件拖放行为，避免应用窗口被导航走。
        if (moved) return false
        const files = Array.from(event.dataTransfer?.files ?? [])
        const imageFiles = files.filter((file) => file.type.startsWith("image/"))
        if (imageFiles.length === 0) return false
        event.preventDefault()
        void insertImageFiles(imageFiles)
        return true
      },
    },
    extensions: [
      StarterKit.configure({
        codeBlock: false,
        horizontalRule: false,
        link: {
          openOnClick: false,
          enableClickSelection: true,
        },
      }),
      HoraCodeBlock.configure({
        // lowlight 负责根据 codeBlock 的 language 属性生成 hljs-* 标记，样式由 SCSS 统一接管。
        lowlight,
      }),
      Markdown.configure({
        // GFM 让任务列表、表格、删除线和围栏代码块直接通过 Tiptap JSON 往返。
        // 普通软换行保留为 Markdown 段内文本，只有显式换行转换为硬换行。
        markedOptions: { gfm: true, breaks: false },
      }),
      Mathematics.configure({
        katexOptions: {
          throwOnError: false,
          strict: "ignore",
        },
        inlineOptions: {
          onClick: (node, pos) => {
            // 点击公式打开统一编辑弹窗，不使用浏览器 prompt，保持应用交互一致。
            const latex = String(node.attrs.latex || "")
            setMathDraft(latex)
            setMathEditorTarget({ latex, pos, type: "inline" })
          },
        },
        blockOptions: {
          onClick: (node, pos) => {
            // 块公式与行内公式共用同一编辑器，只在应用命令时区分节点类型。
            const latex = String(node.attrs.latex || "")
            setMathDraft(latex)
            setMathEditorTarget({ latex, pos, type: "block" })
          },
        },
      }),
      HorizontalRule,
      TaskList,
      TaskItem.configure({ nested: true }),
      // 高亮只保留默认色：多彩高亮序列化为 Markdown 时会丢失颜色信息，用户看到的效果与保存结果不一致。
      Highlight,
      HoraImage,
      Typography,
      Superscript,
      Subscript,
      Selection,
      Placeholder.configure({
        // 只在整篇文档为空且位于第一段时提示，按回车进入后续空行不再重复显示。
        placeholder: ({ editor: currentEditor, pos }) => (
          currentEditor.isEmpty && pos === 0 ? t("editorPlaceholder") : ""
        ),
      }),
      CharacterCount,
      Table.configure({
        resizable: true,
        allowTableNodeSelection: true,
      }),
      TableRow,
      TableHeader,
      TableCell,
      ImageUploadNode.configure({
        accept: "image/*",
        maxSize: MAX_FILE_SIZE,
        limit: 3,
        upload: uploadImageFile,
        onError: (error) => console.error("Upload failed:", error),
      }),
    ],
    // 原生 Markdown 管线直接解析文件正文，避免 HTML/Turndown 往返破坏扩展语法。
    content: initialMarkdown ?? "",
    contentType: "markdown",
    onCreate: ({ editor: nextEditor }) => {
      // 初始化时同步一次统计，避免刚打开文件底部显示 0。
      setEditorStats(getEditorStats(nextEditor))
    },
    onUpdate: ({ editor: nextEditor }) => {
      // 每次按键不再同步执行整篇 Markdown 序列化与全文统计：
      // 立即置脏，序列化/字数统计防抖 250ms，保存入口通过 flushMarkdown 同步取最新结果。
      onDirtyChange?.()
      if (markdownSyncTimerRef.current) clearTimeout(markdownSyncTimerRef.current)
      markdownSyncTimerRef.current = setTimeout(() => {
        markdownSyncTimerRef.current = null
        onMarkdownChange?.(normalizeSerializedMarkdown(nextEditor.getMarkdown()))
        setEditorStats(getEditorStats(nextEditor))
      }, 250)
    },
  })

  useEffect(() => {
    // Tiptap editorProps 不随 React props 自动重建，用 ref 持有最新打字机状态。
    typewriterModeRef.current = typewriterMode
  }, [typewriterMode])

  useEffect(() => {
    // 粘贴/拖拽图片的异步回调需要访问最新编辑器实例。
    editorRef.current = editor
  }, [editor])

  // 保存前同步取最新 Markdown：清除未触发的防抖并立即序列化回传给父页面。
  useImperativeHandle(ref, () => ({
    flushMarkdown: () => {
      if (markdownSyncTimerRef.current) {
        clearTimeout(markdownSyncTimerRef.current)
        markdownSyncTimerRef.current = null
      }
      const currentEditor = editorRef.current
      if (!currentEditor) return ""
      const markdown = normalizeSerializedMarkdown(currentEditor.getMarkdown())
      onMarkdownChange?.(markdown)
      setEditorStats(getEditorStats(currentEditor))
      return markdown
    },
  }), [onMarkdownChange])

  useEffect(() => () => {
    // 卸载时清理未触发的防抖序列化，避免定时器回调访问已销毁的编辑器。
    if (markdownSyncTimerRef.current) clearTimeout(markdownSyncTimerRef.current)
  }, [])

  // 当外部切换笔记时，同步更新编辑器内容。
  useEffect(() => {
    if (!editor) return
    if (typeof initialMarkdown !== "string") return
    if (
      lastAppliedContentRef.current.key === contentKey &&
      lastAppliedContentRef.current.content === initialMarkdown
    ) {
      return
    }

    // 把外部内容同步安排到下一帧，避免 React effect 生命周期内创建 NodeView 时触发 flushSync 警告。
    const frameId = window.requestAnimationFrame(() => {
      if (editor.isDestroyed) return
      // contentKey 让同内容的不同文件也能强制刷新到编辑器。
      editor.commands.setContent(initialMarkdown, { contentType: "markdown", emitUpdate: false })
      setEditorStats(getEditorStats(editor))
      lastAppliedContentRef.current = { key: contentKey, content: initialMarkdown }
    })
    return () => window.cancelAnimationFrame(frameId)
  }, [contentKey, editor, initialMarkdown])

  const handleApplyMath = useCallback(() => {
    if (!editor || !mathEditorTarget || !mathDraft.trim()) return
    const chain = editor.chain().setNodeSelection(mathEditorTarget.pos)
    if (mathEditorTarget.type === "inline") {
      chain.updateInlineMath({ latex: mathDraft.trim() }).focus().run()
    } else {
      chain.updateBlockMath({ latex: mathDraft.trim() }).focus().run()
    }
    setMathEditorTarget(null)
  }, [editor, mathDraft, mathEditorTarget])

  const rect = useCursorVisibility({
    editor,
    overlayHeight: toolbarHeight,
  })

  // 桌面端始终展示完整工具栏，移动端才进入高亮/链接的二级工具栏。
  const activeMobileView = isMobile ? mobileView : "main"

  return (
    <div className={cn("simple-editor-wrapper", focusMode && "simple-editor-focus-mode")}>
      <EditorContext.Provider value={{ editor }}>
        <Toolbar
          ref={setToolbarNode}
          style={{
            ...(isMobile
              ? {
                  bottom: `calc(100% - ${height - rect.y}px)`,
                }
              : {}),
          }}
        >
          {activeMobileView === "main" ? (
            <MainToolbarContent
              onHighlighterClick={() => setMobileView("highlighter")}
              onLinkClick={() => setMobileView("link")}
              isMobile={isMobile}
            />
          ) : (
            <MobileToolbarContent
              type={activeMobileView === "highlighter" ? "highlighter" : "link"}
              onBack={() => setMobileView("main")}
            />
          )}
        </Toolbar>

        <EditorContent
          editor={editor}
          role="presentation"
          className="simple-editor-content"
        />
        <div className="simple-editor-status" aria-label={t("editorStatsLabel")}>
          <span>{editorStats.words} {t("editorWords")}</span>
          <span>{editorStats.characters} {t("editorCharacters")}</span>
        </div>

        <Dialog
          open={Boolean(mathEditorTarget)}
          onOpenChange={(open) => {
            if (!open) setMathEditorTarget(null)
          }}
        >
          <DialogContent className="sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{t("editorMathDialogTitle")}</DialogTitle>
              <DialogDescription>{t("editorMathDialogDescription")}</DialogDescription>
            </DialogHeader>
            <Textarea
              value={mathDraft}
              onChange={(event) => setMathDraft(event.target.value)}
              className="min-h-28 font-mono"
              aria-label={t("editorMathLatex")}
              spellCheck={false}
            />
            <DialogFooter>
              <UiButton type="button" variant="outline" onClick={() => setMathEditorTarget(null)}>
                {t("cancel")}
              </UiButton>
              <UiButton type="button" onClick={handleApplyMath} disabled={!mathDraft.trim()}>
                {t("save")}
              </UiButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </EditorContext.Provider>
    </div>
  )
})
