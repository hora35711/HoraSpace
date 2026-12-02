# HoraSpace iPhone 本地版

打开 `HoraMobile.xcodeproj`，选择 `HoraMobile` Scheme。此目录包含 SwiftUI 应用、自己的本地存储、离线 Markdown 渲染资源和存储回归检查。

## 已实现

| 功能 | 当前实现 |
| --- | --- |
| 工作区 | 创建和切换本机空间，手动导入、导出本地备份。导入的空间单独加入。 |
| 项目、需求和任务 | 项目列表／卡片／甘特；项目详情列表／看板／甘特；任务按项目、状态和优先级筛选，支持列表／看板／甘特。 |
| 看板 | 项目筛选、7／30／90 天切换、统计卡、待办提醒、活动趋势、完成环、优先级条形图、状态双环、完成趋势。 |
| 笔记 | 文件夹、移动、搜索、Markdown 源码编辑、离线预览、附件、Markdown 和 HTML 导出，以及从 Files 导入 Markdown。 |
| 绘图 | PencilKit 触屏画布，保留画稿与附件。 |
| 邮件 | 本地写信草稿、收件人、附件和草稿提醒。发送通过 iOS 系统邮件编辑器，需要系统邮箱账号。 |
| 通知 | 对任务和邮件草稿设置、取消本地提醒。 |
| 设置与回收 | 外观、日期格式、插件 JSON 配置、软删除和恢复。 |

应用数据独立存放在应用的 Application Support，使用原子写入。iPhone 本地备份与桌面数据库是不同格式。手动导入 Markdown 可迁移文本内容。跨设备同步、账号服务器和签名属于后续工作。

## 仍待补齐的桌面能力

- 桌面 IMAP/SMTP 邮箱管理、收件箱、文件夹同步、收件提醒、自动归档和屏蔽规则。
- 富文本编辑、Mermaid、KaTeX、Excalidraw 文件互通，以及笔记附件随 Markdown 一并导出。
- 完整甘特交互、批量操作、桌面插件运行与多语言界面。
- 现有桌面空间数据库和全部附件的一键导入。

## Duo 与普通 iPhone 布局

- 展开后，侧栏顶部显示当前空间，工作区和邮件各自有导航。看板卡片自动分栏。
- 当内容区足够宽时，任务、笔记和邮件草稿同时显示清单及详情。外屏、普通 iPhone 和尺寸受限的窗口使用单栏，切换尺寸时保留当前记录、筛选和视图选择。
- 邮件视图基于现有本地草稿，提供写信入口；系统邮件发送流程沿用原实现。

## 设备与构建

最低部署版本为 iOS 16.0，覆盖运行 iOS 16 的 iPhone X。目标使用 iOS 27.2 SDK 构建，iPhone Duo 内外屏使用同一套原生 NavigationSplitView、安全区和系统导航，并按可用尺寸调整分栏。通过编译检查无法替代 iPhone X、iPhone 18 系列、Duo 内外屏的操作验收。

在仓库根目录执行无签名构建：

```sh
# 只验证编译和资源打包。
xcodebuild -project iPhone/HoraMobile.xcodeproj -scheme HoraMobile \
  -destination 'generic/platform=iOS' -derivedDataPath /tmp/hora-ios-build \
  CODE_SIGNING_ALLOWED=NO build
```

在仓库根目录执行存储回归：

```sh
# 使用临时空间验证原子写入、隔离和导入，结束后自动清理测试数据。
xcrun swiftc iPhone/HoraMobile/Workspace.swift iPhone/Tests/WorkspaceChecks.swift \
  -o /tmp/hora-workspace-checks
/tmp/hora-workspace-checks
```

本机无签名设备构建和存储测试已验证。Xcode 27.2 当前无法连接本机 CoreSimulator，日志显示 CoreSimulator 版本低于 Xcode 所需版本，尚未完成实际屏幕操作验收。
