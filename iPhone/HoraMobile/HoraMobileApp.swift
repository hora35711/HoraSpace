import SwiftUI
import Charts
import PencilKit
import UniformTypeIdentifiers
import MessageUI
import UserNotifications
import JavaScriptCore
import WebKit

@main
struct HoraMobileApp: App {
    @StateObject private var store = WorkspaceStore()
    @StateObject private var gitSync = MobileGitSync()
    @Environment(\.scenePhase) private var scenePhase
    @AppStorage("appearance") private var appearance = "system"

    var body: some Scene {
        WindowGroup {
            WorkspaceView()
                .environmentObject(store)
                .environmentObject(gitSync)
                .onAppear {
                    // 提交发生在主线程，闭包不持有空间存储层。
                    store.onLocalCommit = { [weak store, weak gitSync] in
                        if let store { gitSync?.scheduleEdit(store: store) }
                    }
                    gitSync.refresh(for: store.archive.activeID)
                }
                .onChange(of: store.archive.activeID) { id in
                    gitSync.pauseEdits()
                    gitSync.refresh(for: id)
                    if scenePhase == .active { Task { await gitSync.sync(store: store) } }
                }
                .task(id: scenePhase) {
                    gitSync.setForeground(scenePhase == .active, store: store)
                    guard scenePhase == .active else { return }
                    // 前台启动或唤醒时补查，保持前台时每五分钟同步一次。
                    Task { await gitSync.sync(store: store, minimumInterval: 60) }
                    while !Task.isCancelled {
                        do { try await Task.sleep(nanoseconds: 300_000_000_000) }
                        catch { break }
                        Task { await gitSync.sync(store: store) }
                    }
                }
                .preferredColorScheme(appearance == "dark" ? .dark : appearance == "light" ? .light : nil)
        }
    }
}

// 原生分栏随系统调整。展开和折叠时复用同一选择和编辑状态。
private enum Module: String, CaseIterable, Identifiable {
    case dashboard = "看板", projects = "项目", tasks = "任务", notes = "笔记", mail = "邮件", settings = "设置"
    var id: Self { self }
    var icon: String {
        switch self {
        case .dashboard: return "chart.bar.xaxis"
        case .projects: return "square.stack"
        case .tasks: return "checklist"
        case .notes: return "doc.text"
        case .mail: return "envelope"
        case .settings: return "gearshape"
        }
    }
    var kinds: [EntryKind] {
        switch self {
        case .projects: return [.project, .requirement]
        case .tasks: return [.task]
        case .notes: return [.folder, .note, .drawing]
        case .mail: return [.mail]
        default: return []
        }
    }
}

struct WorkspaceView: View {
    @EnvironmentObject private var store: WorkspaceStore
    @AppStorage("workspaceSidebarWidth") private var sidebarWidth = 225.0
    @GestureState private var sidebarDrag = CGFloat.zero
    @State private var module: Module? = .dashboard
    @State private var mailbox = false
    @State private var draft: Entry?
    @State private var selectedNoteID: UUID?
    @State private var selectedFolderID: UUID?
    @State private var requestedProjectID: UUID?

    var body: some View {
        GeometryReader { proxy in
            if proxy.size.width >= 620 {
                // Duo 展开时使用可拖动分栏，收起后复用同一个模块和笔记选择。
                let maximum = min(340, proxy.size.width - 380)
                let limit = max(168, maximum)
                let restingWidth = min(limit, max(168, sidebarWidth))
                HStack(spacing: 0) {
                    sidebar(wide: true)
                        .frame(width: min(limit, max(168, restingWidth + sidebarDrag)))
                    resizeHandle(width: restingWidth, limit: limit)
                    NavigationStack { detail(wide: true) }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                NavigationSplitView {
                    sidebar(wide: false)
                        .navigationTitle("HoraSpace")
                        .toolbar { workspaceDock }
                } detail: {
                    detail(wide: false)
                }
            }
        }
        .onChange(of: store.archive.activeID) { _ in
            selectedNoteID = nil
            selectedFolderID = nil
            requestedProjectID = nil
        }
        .sheet(item: $draft) { EntryEditor(entry: $0) }
        .alert("操作未完成", isPresented: Binding(get: { store.failure != nil }, set: {
            if !$0 { store.failure = nil }
        })) {
            Button("好", role: .cancel) { store.failure = nil }
        } message: { Text(store.failure ?? "") }
    }

    // 空间菜单留在左上。区域切换统一放在安全区底部右侧。
    private func sidebar(wide: Bool) -> some View {
        List(selection: $module) {
            Section {
                Menu {
                    ForEach(store.archive.workspaces) { space in
                        Button {
                            do { try store.selectSpace(space.id) }
                            catch { store.failure = error.localizedDescription }
                        } label: {
                            if space.id == store.archive.activeID { Label(space.name, systemImage: "checkmark") }
                            else { Text(space.name) }
                        }
                    }
                } label: { Label(store.active?.name ?? "选择空间", systemImage: "square.stack") }
            }
            Section {
                ForEach(mailbox ? [Module.mail] : [.dashboard, .projects, .tasks]) { item in
                    if wide {
                        Button { select(item) } label: { Label(item.rawValue, systemImage: item.icon) }
                            .buttonStyle(.plain)
                            .listRowBackground(module == item ? Color.accentColor.opacity(0.13) : Color.clear)
                    } else {
                        NavigationLink(value: item) { Label(item.rawValue, systemImage: item.icon) }
                    }
                }
            } header: {
                Text(mailbox ? "邮件" : "导航").foregroundStyle(.secondary)
            }
            if !mailbox {
                Section {
                    if wide {
                        // 边栏只列出当前层，点击文件夹进入下一层。
                        let folder = selectedFolderID.flatMap(store.entry)
                        let entries = store.notesByFilename().filter { $0.parentID == folder?.id }
                        if let folder {
                            Text(folder.title).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                        if entries.isEmpty {
                            Button(folder == nil ? "打开笔记" : "空文件夹") { select(.notes) }
                                .font(.footnote).buttonStyle(.plain)
                        }
                        ForEach(entries) { entry in
                            Button {
                                let isFolder = entry.kind == .folder
                                selectedFolderID = isFolder ? entry.id : entry.parentID
                                selectedNoteID = isFolder ? nil : entry.id
                                select(.notes)
                            } label: {
                                Label(entry.title, systemImage: entry.kind.icon).font(.footnote).lineLimit(1)
                            }
                            .buttonStyle(.plain)
                            .accessibilityAddTraits(selectedNoteID == entry.id ? .isSelected : [])
                            .listRowBackground(selectedNoteID == entry.id ? Color.accentColor.opacity(0.13) : Color.clear)
                        }
                    } else {
                        NavigationLink(value: Module.notes) { Label("所有笔记", systemImage: Module.notes.icon) }
                    }
                } header: {
                    Text("笔记").foregroundStyle(.secondary)
                }
            }
        }
        .listStyle(.sidebar)
    }

    @ViewBuilder private func detail(wide: Bool) -> some View {
        switch module {
        case .dashboard:
            DashboardView { project in
                requestedProjectID = project
                module = .projects
            }
            .toolbar { workspaceDock }
        case .settings:
            SettingsView()
                .toolbar { workspaceDock }
        case .some(let current):
            EntryList(module: current, draft: $draft, selectedNoteID: $selectedNoteID,
                      wideLayout: wide, initialProjectID: requestedProjectID, folderID: $selectedFolderID,
                      dock: workspaceDock)
                .id("\(store.archive.activeID)-\(current.rawValue)")
        case .none:
            Text("从侧栏选择一个功能").foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .toolbar { workspaceDock }
        }
    }

    private var workspaceDock: WorkspaceDock {
        WorkspaceDock(active: module == .settings ? .settings : mailbox ? .mail : .dashboard, select: select)
    }

    private func select(_ item: Module) {
        if item != .settings { mailbox = item == .mail }
        if item == .projects { requestedProjectID = nil }
        module = item
    }

    private func resizeHandle(width: CGFloat, limit: CGFloat) -> some View {
        Rectangle()
            .fill(.clear)
            .overlay(alignment: .center) { Divider() }
            .overlay { Capsule().fill(.secondary.opacity(0.45)).frame(width: 3, height: 26) }
            .frame(width: 16)
            .contentShape(Rectangle())
            .gesture(DragGesture(minimumDistance: 2, coordinateSpace: .global)
                .updating($sidebarDrag) { value, state, _ in state = value.translation.width }
                .onEnded { value in sidebarWidth = min(limit, max(168, width + value.translation.width)) })
            .accessibilityLabel("侧栏宽度")
            .accessibilityValue("\(Int(width)) 点")
            .accessibilityAdjustableAction { direction in
                if direction == .increment { sidebarWidth = min(limit, width + 20) }
                if direction == .decrement { sidebarWidth = max(168, width - 20) }
            }
    }
}

// 业务入口注册为系统工具栏项。Duo 由系统放入共享竖栏及管理溢出，普通 iPhone 使用横向底栏。
private struct WorkspaceDock: ToolbarContent {
    let active: Module
    let select: (Module) -> Void

    var body: some ToolbarContent {
        if #available(iOS 26.0, *) {
            ToolbarSpacer(.flexible, placement: .bottomBar)
        }
        ToolbarItem(placement: .bottomBar) { destination(.dashboard, title: "工作区", icon: "square.grid.2x2") }
        ToolbarItem(placement: .bottomBar) { destination(.mail, title: "邮件", icon: "envelope") }
        ToolbarItem(placement: .bottomBar) { destination(.settings, title: "设置", icon: "gearshape") }
    }

    private func destination(_ module: Module, title: String, icon: String) -> some View {
        Button(title, systemImage: icon) { select(module) }
            .tint(active == module ? .accentColor : nil)
            .accessibilityAddTraits(active == module ? .isSelected : [])
    }
}

// 与桌面看板使用相同的指标类别，图表尺寸取决于分栏后的实际内容宽度。
private struct DashboardView: View {
    @EnvironmentObject private var store: WorkspaceStore
    @State private var days = 30
    @State private var scope: UUID?
    let openProjects: (UUID?) -> Void

    private var records: [Entry] {
        let all = store.entries([.project, .requirement, .task, .note])
        guard let scope else { return all }
        // 项目范围包含直接或经需求、任务关联的笔记。
        let ids = Set(all.filter { $0.id == scope || $0.parentID == scope }.map(\.id))
        return all.filter { ids.contains($0.id) || ($0.linkedIDs ?? []).contains(where: ids.contains) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                ViewThatFits(in: .horizontal) {
                    // 让横向试排按单行宽度判断，避免窄屏把周期文字拆成两行。
                    HStack {
                        scopePicker.fixedSize(horizontal: true, vertical: false)
                        periodPicker.fixedSize(horizontal: true, vertical: false)
                        projectsButton.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        scopePicker.lineLimit(1)
                        HStack {
                            periodPicker.fixedSize(horizontal: true, vertical: false)
                            projectsButton.fixedSize()
                        }
                    }
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 130), spacing: 12)], spacing: 12) {
                    ForEach([EntryKind.project, .requirement, .task, .note], id: \.self) { kind in
                        surface(kind.title) { Text(records.filter { $0.kind == kind }.count.formatted()).font(.title.bold()) }
                    }
                }
                let scheduled = records.filter { $0.kind == .task && !["完成", "取消"].contains($0.status) }
                surface("待办") {
                    LabeledContent("今日到期", value: scheduled.filter { $0.due.map { Calendar.current.isDateInToday($0) } ?? false }.count.formatted())
                    LabeledContent("已逾期", value: scheduled.filter { $0.due.map { $0 < Calendar.current.startOfDay(for: .now) } ?? false }.count.formatted())
                }
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 225), spacing: 12)], alignment: .leading, spacing: 12) {
                    surface("任务与笔记活动") { trend(completion: false) }
                    surface("总体完成") { completion }
                    surface("优先级分布") {
                        Chart(priorities) { point in
                            BarMark(x: .value("数量", point.count), y: .value("优先级", point.name))
                                .foregroundStyle(by: .value("优先级", point.name))
                        }
                        .chartLegend(.hidden).frame(height: 178)
                    }
                    surface("状态分布") {
                        // 使用 SwiftUI 路径绘制双环，iOS 16 无需较新的 SectorMark。
                        HStack(spacing: 12) {
                            ZStack {
                                statusRing(series: "需求", size: 112)
                                statusRing(series: "任务", size: 82)
                            }
                            .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 5) {
                                ForEach(["待办", "进行中", "完成", "归档", "取消"], id: \.self) { state in
                                    let amount = statuses.filter { $0.name == state }.reduce(0) { $0 + $1.count }
                                    HStack(spacing: 5) {
                                        Circle().fill(statusColor(state)).frame(width: 8, height: 8)
                                        Text("\(state) \(amount)").font(.caption)
                                    }
                                }
                                Text("外环需求 · 内环任务").font(.caption2).foregroundStyle(.secondary)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 178)
                    }
                    surface("项目与需求完成") { trend(completion: true) }
                }
            }
            .padding()
        }
        .background(Color(uiColor: .systemGroupedBackground))
        .navigationTitle("看板")
        .id(store.archive.activeID)
        .onChange(of: store.archive.activeID) { _ in scope = nil }
    }

    private var scopePicker: some View {
        Picker("范围", selection: $scope) {
            Text("全部项目").tag(nil as UUID?)
            ForEach(store.entries([.project])) { Text($0.title).tag(Optional($0.id)) }
        }
    }

    private var periodPicker: some View {
        Picker("周期", selection: $days) {
            ForEach([7, 30, 90], id: \.self) { Text("最近 \($0) 天").tag($0) }
        }
    }

    // 选了看板范围时可直达该项目，否则进入项目列表。
    private var projectsButton: some View {
        Button { openProjects(scope) } label: { Label("去项目", systemImage: "arrow.right") }
            .buttonStyle(.bordered)
    }

    private var completion: some View {
        let work = records.filter { $0.kind != .note }
        let fraction = Double(work.filter { $0.status == "完成" }.count) / Double(max(work.count, 1))
        return ZStack {
            Circle().stroke(.quaternary, lineWidth: 12)
            Circle().trim(from: 0, to: fraction).stroke(Color.accentColor, style: StrokeStyle(lineWidth: 12, lineCap: .round))
                .rotationEffect(.degrees(-90))
            Text(fraction.formatted(.percent.precision(.fractionLength(0)))).font(.title2.bold())
        }
        .frame(width: 120, height: 120)
        .frame(maxWidth: .infinity, minHeight: 178)
        .accessibilityLabel("总体完成率")
        .accessibilityValue(fraction.formatted(.percent))
    }

    private var priorities: [CountPoint] {
        ["紧急", "高", "普通", "低"].map { rank in
            CountPoint(name: rank, series: "任务", count: records.filter { $0.kind == .task && $0.priority == rank }.count)
        }
    }

    private var statuses: [CountPoint] {
        [EntryKind.requirement, .task].flatMap { kind in
            kind.statuses.map { state in
                CountPoint(name: state, series: kind.title, count: records.filter { $0.kind == kind && $0.status == state }.count)
            }
        }
    }

    private func statusRing(series: String, size: CGFloat) -> some View {
        let values = statuses.filter { $0.series == series }
        let total = Double(max(1, values.reduce(0) { $0 + $1.count }))
        return ZStack {
            Circle().stroke(.quaternary, lineWidth: 10)
            ForEach(Array(values.enumerated()), id: \.element.id) { index, point in
                let start = Double(values.prefix(index).reduce(0) { $0 + $1.count }) / total
                Circle().trim(from: start, to: start + Double(point.count) / total)
                    .stroke(statusColor(point.name), lineWidth: 10)
                    .rotationEffect(.degrees(-90))
            }
        }
        .frame(width: size, height: size)
    }

    private func statusColor(_ status: String) -> Color {
        switch status {
        case "待办": return .blue
        case "进行中": return .orange
        case "完成": return .green
        case "归档": return .purple
        default: return .gray
        }
    }

    private func trend(completion: Bool) -> some View {
        let calendar = Calendar.current
        let now = calendar.startOfDay(for: .now)
        let kinds: [EntryKind] = completion ? [.project, .requirement] : [.task, .note]
        let points = kinds.flatMap { kind in
            let events = records.filter { $0.kind == kind }.compactMap { entry in
                kind == .note ? entry.updatedAt : entry.completedAt
            }
            return (0..<days).reversed().compactMap { offset -> TrendPoint? in
                guard let day = calendar.date(byAdding: .day, value: -offset, to: now) else { return nil }
                return TrendPoint(day: day, series: kind.title, count: events.filter { calendar.isDate($0, inSameDayAs: day) }.count)
            }
        }
        return Chart(points) { point in
            if !completion {
                AreaMark(x: .value("日期", point.day), y: .value("数量", point.count))
                    .foregroundStyle(by: .value("类型", point.series)).opacity(0.16)
            }
            LineMark(x: .value("日期", point.day), y: .value("数量", point.count))
                .foregroundStyle(by: .value("类型", point.series))
        }
        .chartXAxis { AxisMarks(values: .automatic(desiredCount: 3)) }
        .frame(height: 178)
    }
}

private struct CountPoint: Identifiable {
    let name: String
    let series: String
    let count: Int
    var id: String { series + name }
}

private struct TrendPoint: Identifiable {
    let day: Date
    let series: String
    let count: Int
    var id: String { series + String(day.timeIntervalSinceReferenceDate) }
}

// 统一不同模块的卡片边距与标题，交互组件仍使用原生控件。
private func surface<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
    VStack(alignment: .leading, spacing: 10) {
        Text(title).font(.headline).accessibilityAddTraits(.isHeader)
        content()
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .padding(14)
    .background(Color(uiColor: .secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 14))
}

// 使用桌面相同的色板，列表和甘特图读取同一个录入值。
private let entryColorOptions = [
    ("蓝色", "#8AA8E8"), ("绿色", "#8CC9A1"), ("橙色", "#E2B36B"),
    ("黄色", "#E8C57A"), ("红色", "#E28A8A"), ("灰色", "#A8B3C7"),
]

private func entryTint(_ hex: String?) -> Color? {
    guard let hex, hex.count == 7, hex.hasPrefix("#"), let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
    return Color(red: Double((value >> 16) & 255) / 255, green: Double((value >> 8) & 255) / 255,
                 blue: Double(value & 255) / 255)
}

private struct EntryList: View {
    @EnvironmentObject private var store: WorkspaceStore
    @AppStorage("dateStyle") private var dateStyle = "yyyy-MM-dd"
    let module: Module
    @Binding var draft: Entry?
    @Binding var selectedNoteID: UUID?
    let wideLayout: Bool
    let initialProjectID: UUID?
    @State private var query = ""
    @State private var showsSearch = false
    @FocusState private var searchFocused: Bool
    @State private var status = "全部"
    @State private var priority = "全部"
    @Binding var folderID: UUID?
    let dock: WorkspaceDock
    private var usesSidebarNotes: Bool { wideLayout && module == .notes }
    @State private var projectID: UUID?
    @State private var importMarkdown = false
    @State private var batchProject: Entry?
    @State private var batchText = ""
    @State private var relatedEntry: Entry?
    @State private var pendingRelatedEdit: Entry?
    @State private var showAccounts = false
    @State private var ganttWeekly = true
    @State private var selectedRecordID: UUID?
    private var selectedID: UUID? {
        get { module == .notes ? selectedNoteID : selectedRecordID }
        nonmutating set {
            if module == .notes { selectedNoteID = newValue }
            else { selectedRecordID = newValue }
        }
    }
    @Environment(\.horizontalSizeClass) private var widthClass
    @AppStorage("projectLayout") private var projectLayout = "列表"
    @AppStorage("projectDetailLayout") private var projectDetailLayout = "列表"
    @AppStorage("taskLayout") private var taskLayout = "列表"

    private var selected: Entry? { selectedID.flatMap(store.entry) }
    private var layout: Binding<String> {
        if module == .tasks { return $taskLayout }
        return projectID == nil ? $projectLayout : $projectDetailLayout
    }
    private var displayed: [Entry] {
        guard module == .projects else { return rows }
        if let projectID {
            return store.entries([.requirement, .task]).filter { entry in
                entry.parentID == projectID && (query.isEmpty || entry.title.localizedCaseInsensitiveContains(query))
            }
        }
        return rows.filter { $0.kind == .project }
    }

    private var rows: [Entry] {
        let records = module == .notes ? store.notesByFilename() : store.entries(module.kinds)
        return records.filter { item in
            if module == .notes && query.isEmpty && item.parentID != folderID { return false }
            if let projectID, module == .tasks && item.parentID != projectID { return false }
            if status != "全部" && item.status != status { return false }
            if priority != "全部" && item.priority != priority { return false }
            return query.isEmpty || item.title.localizedCaseInsensitiveContains(query) || item.body.localizedCaseInsensitiveContains(query)
        }
    }

    var body: some View {
        GeometryReader { proxy in
            // Duo 宽内容区内同时展示清单与详情，收窄后继续显示已选记录。
            let twoPanes = widthClass == .regular && proxy.size.width >= 470
            if showsSearch {
                master
            } else if usesSidebarNotes {
                if query.isEmpty, let selected { detail(selected) }
                else { master }
            } else if twoPanes {
                HStack(spacing: 0) {
                    // 笔记保留紧凑目录，正文获得剩余宽度。
                    master.frame(width: selected == nil ? proxy.size.width :
                                    module == .notes ? min(proxy.size.width * 0.32, 220) : min(proxy.size.width * 0.43, 330))
                    if let selected {
                        Divider()
                        detail(selected).frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
            } else if let selected {
                detail(selected)
            } else {
                master
            }
        }
        .sheet(isPresented: $showAccounts) { NavigationStack { MailProfilesView() } }
        .sheet(item: $relatedEntry, onDismiss: {
            if let pendingRelatedEdit { draft = pendingRelatedEdit; self.pendingRelatedEdit = nil }
        }) { item in
            NavigationStack {
                detail(item)
                    .navigationTitle(item.title)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { relatedEntry = nil } } }
            }
        }
        .onAppear {
            if module == .projects, projectID == nil { projectID = initialProjectID }
        }
        .onChange(of: selectedNoteID) { id in
            if module == .notes, let id { folderID = store.entry(id)?.parentID }
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            if showsSearch { searchField }
        }
        .navigationTitle(selected?.title ?? projectID.flatMap(store.entry)?.title ?? folderID.flatMap(store.entry)?.title ?? module.rawValue)
        .toolbar {
            if wideLayout && canReturn {
                ToolbarItem(placement: prominentPlacement) { returnControl }
            } else if !wideLayout, selected != nil {
                ToolbarItem(placement: .cancellationAction) { Button("返回列表") { selectedID = nil } }
            }
            dock
            ToolbarItem(placement: prominentPlacement) {
                Menu {
                    if module == .notes {
                        Button("导入 Markdown", systemImage: "square.and.arrow.down") { importMarkdown = true }
                    }
                    ForEach(module == .projects
                            ? (projectID == nil ? [.project] : [.requirement, .task])
                            : module.kinds, id: \.self) { kind in
                        Button { draft = newEntry(kind) } label: { Label(kind.title, systemImage: kind.icon) }
                    }
                } label: { Label("新建", systemImage: "plus") }
            }
            // 工具栏只注册图标按钮，输入框仅在用户打开搜索时出现。
            ToolbarItem(placement: .navigationBarTrailing) {
                Button {
                    if showsSearch { closeSearch() }
                    else { showsSearch = true }
                } label: {
                    Image(systemName: "magnifyingglass")
                }
                .accessibilityLabel(showsSearch ? "关闭搜索" : "搜索")
            }
        }
        // 批量窗口沿用桌面端的一行一个需求格式。
        .sheet(item: $batchProject) { project in
            NavigationStack {
                Form {
                    Text("每行一个需求，例如「发布：检查、归档」。")
                    TextEditor(text: $batchText).frame(minHeight: 160)
                }
                .navigationTitle("批量创建")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { batchProject = nil } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("创建") {
                            do {
                                try store.createBatch(projectID: project.id, text: batchText)
                                batchProject = nil
                            } catch { store.failure = error.localizedDescription }
                        }
                    }
                }
            }
        }
        .fileImporter(isPresented: $importMarkdown, allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText]) { result in
            // 使用 Files 手动导入到当前目录，不改变文件来源或启用同步。
            perform {
                let url = try result.get()
                let data = try readDocument(url, maximumBytes: 4 * 1024 * 1024)
                guard let body = String(data: data, encoding: .utf8) else { throw CocoaError(.fileReadInapplicableStringEncoding) }
                var entry = newEntry(.note)
                entry.title = url.deletingPathExtension().lastPathComponent
                entry.body = body
                try store.save(entry)
            }
        }
    }

    private var searchField: some View {
        HStack(spacing: 10) {
            Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                .accessibilityHidden(true)
            TextField("搜索\(module.rawValue)", text: $query)
                .focused($searchFocused)
                .submitLabel(.search)
                .onSubmit { searchFocused = false }
            Button("取消", action: closeSearch)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.regularMaterial)
        .overlay(alignment: .bottom) { Divider() }
        .onAppear { searchFocused = true }
    }

    private func closeSearch() {
        searchFocused = false
        showsSearch = false
        query = ""
    }

    // Duo 将新增和上一级保留在系统栏的主要操作区域。
    private var prominentPlacement: ToolbarItemPlacement {
        if #available(iOS 27.0, *) { return .topBarPinnedTrailing }
        return .primaryAction
    }

    private var canReturn: Bool {
        selected != nil || (module == .notes && folderID.flatMap(store.entry) != nil) ||
            (module == .projects && projectID != nil)
    }

    // 打开笔记先回到所在文件夹，再返回上一级。
    @ViewBuilder private var returnControl: some View {
        if selected != nil {
            Button("返回列表", systemImage: "chevron.left") { selectedID = nil }
        } else if module == .notes, let folder = folderID.flatMap(store.entry) {
            Button("上一级", systemImage: "chevron.up") { folderID = folder.parentID; query = "" }
        } else if module == .projects, projectID != nil {
            Button("所有项目", systemImage: "chevron.left") { projectID = nil; query = "" }
        }
    }

    private var master: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if module == .projects, let projectID {
                    if !wideLayout { Button { self.projectID = nil; query = "" } label: { Label("所有项目", systemImage: "chevron.left") } }
                    if let project = store.entry(projectID) {
                        surface(project.title) {
                            LabeledContent("状态", value: project.status)
                            LabeledContent("优先级", value: project.priority)
                            if !project.body.isEmpty { Text(project.body).foregroundStyle(.secondary) }
                            let tasks = store.entries([.task]).filter { $0.parentID == project.id }
                            LabeledContent("任务完成", value: "\(tasks.filter { $0.status == "完成" }.count) / \(tasks.count)")
                            Button("编辑项目") { draft = project }
                            Button("批量创建") { batchText = ""; batchProject = project }
                            Button("导出为笔记") {
                                perform { draft = try store.exportProjectToNote(project.id) }
                            }
                            noteLinks(for: project)
                        }
                    }
                }
                if !wideLayout, module == .notes, let folderID, let folder = store.entry(folderID) {
                    Button { self.folderID = folder.parentID } label: { Label("上一级", systemImage: "arrow.up") }
                }
                if module == .mail {
                    HStack {
                        Label("本地草稿", systemImage: "doc.text").font(.headline)
                        Button { showAccounts = true } label: { Image(systemName: "gearshape") }
                            .accessibilityLabel("邮箱配置")
                        Spacer()
                        Button { draft = newEntry(.mail) } label: { Label("写邮件", systemImage: "square.and.pencil") }
                    }
                }
                if module == .tasks {
                    ViewThatFits(in: .horizontal) {
                        HStack { taskFilters }
                        VStack(alignment: .leading) { taskFilters }
                    }
                }
                if module == .projects || module == .tasks {
                    Picker("视图", selection: layout) {
                        Text("列表").tag("列表")
                        Text(module == .projects && projectID == nil ? "卡片" : "看板")
                            .tag(module == .projects && projectID == nil ? "卡片" : "看板")
                        Text("甘特").tag("甘特")
                    }
                    .pickerStyle(.segmented)
                }
                if displayed.isEmpty {
                    Text(query.isEmpty ? "还没有记录" : "没有匹配结果").foregroundStyle(.secondary)
                        .frame(maxWidth: .infinity, minHeight: 100)
                } else if (module == .projects || module == .tasks) && layout.wrappedValue == "甘特" {
                    timeline
                } else if (module == .tasks || (module == .projects && projectID != nil)) && layout.wrappedValue == "看板" {
                    board
                } else if module == .projects && projectID == nil && layout.wrappedValue == "卡片" {
                    LazyVGrid(columns: [GridItem(.adaptive(minimum: 180), spacing: 10)], spacing: 10) {
                        ForEach(displayed) { row($0, card: true) }
                    }
                } else {
                    LazyVStack(spacing: 8) {
                        if module == .projects && projectID != nil {
                            groupedProjectRows
                        } else {
                            ForEach(displayed) { row($0) }
                        }
                    }
                }
            }
            .padding(module == .notes ? 8 : 14)
        }
        .background(Color(uiColor: .systemGroupedBackground))
    }

    // 项目列表按需求分组，并单独显示未归属需求的任务。
    @ViewBuilder private var groupedProjectRows: some View {
        let requirements = displayed.filter { $0.kind == .requirement }
        let tasks = displayed.filter { $0.kind == .task }
        ForEach(requirements) { requirement in
            row(requirement)
            ForEach(tasks.filter { $0.requirementID == requirement.id }) { task in
                row(task).padding(.leading, 12)
            }
        }
        let ids = Set(requirements.map(\.id))
        let ungrouped = tasks.filter { $0.requirementID.map { !ids.contains($0) } ?? true }
        if !ungrouped.isEmpty {
            Text("其他任务").font(.caption).foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
            ForEach(ungrouped) { row($0) }
        }
    }

    @ViewBuilder private var taskFilters: some View {
        Picker("状态", selection: $status) {
            ForEach(["全部"] + EntryKind.task.statuses, id: \.self) { Text($0) }
        }
        Picker("优先级", selection: $priority) {
            ForEach(["全部", "紧急", "高", "普通", "低"], id: \.self) { Text($0) }
        }
        Picker("项目", selection: $projectID) {
            Text("全部项目").tag(nil as UUID?)
            ForEach(store.entries([.project])) { Text($0.title).tag(Optional($0.id)) }
        }
    }

    private var board: some View {
        let states = ["待办", "进行中", "完成", "归档", "取消"]
        return ScrollView(.horizontal) {
            HStack(alignment: .top, spacing: 12) {
                ForEach(states, id: \.self) { state in
                    let cards = displayed.filter { $0.status == state }
                    if !cards.isEmpty || ["待办", "进行中", "完成"].contains(state) {
                        surface("\(state) · \(cards.count)") {
                            ForEach(cards) { row($0) }
                            if cards.isEmpty { Text("暂无记录").font(.footnote).foregroundStyle(.secondary) }
                        }
                        .frame(width: 210)
                    }
                }
            }
        }
    }

    private var timeline: some View {
        let calendar = Calendar.current
        let items = displayed.filter { $0.start != nil || $0.due != nil || $0.completedAt != nil }
        let dates = items.flatMap { [$0.start, $0.due, $0.completedAt].compactMap { $0 } }.map { calendar.startOfDay(for: $0) }
        return surface("甘特图") {
            if let first = dates.min(), let last = dates.max() {
                Picker("刻度", selection: $ganttWeekly) {
                    Text("按天").tag(false)
                    Text("按周").tag(true)
                }
                .pickerStyle(.segmented)
                let days = max(1, (calendar.dateComponents([.day], from: first, to: last).day ?? 0) + 1)
                let unit = ganttWeekly ? 7 : 1
                let tickCount = (days + unit - 1) / unit
                // 长跨度横向滚动，并保持标题与条形使用同一个日期坐标。
                let stride = max(unit, ((days + 179) / 180 + unit - 1) / unit * unit)
                let gridWidth = Double(min(180, (days + stride - 1) / stride)) * 62
                ScrollView(.horizontal) {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 0) {
                            Text("名称").frame(width: 120, alignment: .leading)
                            ForEach(0..<min(tickCount, (days + stride - 1) / stride), id: \.self) { tick in
                                let date = calendar.date(byAdding: .day, value: tick * stride, to: first) ?? first
                                Text(date.formatted(.dateTime.month().day())).frame(width: 62, alignment: .leading)
                            }
                        }
                        .font(.caption).foregroundStyle(.secondary)
                        ForEach(items) { item in
                            let start = calendar.startOfDay(for: item.start ?? item.due ?? item.completedAt ?? first)
                            let end = calendar.startOfDay(for: item.due ?? item.completedAt ?? start)
                            let offset = Double(calendar.dateComponents([.day], from: first, to: start).day ?? 0)
                            let length = Double(max(1, (calendar.dateComponents([.day], from: start, to: end).day ?? 0) + 1))
                            Button {
                                if item.kind == .project { projectID = item.id; query = "" }
                                else { selectedID = item.id }
                            } label: {
                                HStack(spacing: 0) {
                                    Text(item.title).lineLimit(1).frame(width: 120, alignment: .leading)
                                    ZStack(alignment: .leading) {
                                        Rectangle().fill(.quaternary)
                                        Capsule().fill(entryTint(item.color) ?? (item.status == "完成" ? Color.green : Color.accentColor))
                                            .frame(width: max(4, length * 62 / Double(stride)))
                                            .offset(x: offset * 62 / Double(stride))
                                    }
                                    .frame(width: gridWidth, height: 12)
                                }
                                .frame(minHeight: 40)
                            }
                            .buttonStyle(.plain)
                            .accessibilityValue("\(displayDate(start, dateStyle)) 至 \(displayDate(end, dateStyle))")
                        }
                    }
                }
            } else {
                Text("设置开始或截止日期后显示时间线。").foregroundStyle(.secondary)
            }
        }
    }

    private func row(_ entry: Entry, card: Bool = false) -> some View {
        HStack(alignment: .top, spacing: 4) {
            Button {
                if showsSearch { closeSearch() }
                if entry.kind == .folder { selectedID = nil; folderID = entry.id; query = "" }
                else if entry.kind == .project && module == .projects { projectID = entry.id; query = "" }
                else {
                    selectedID = entry.id
                    if usesSidebarNotes { query = "" }
                }
            } label: {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: entry.kind.icon).foregroundStyle(entryTint(entry.color) ?? Color.accentColor)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(entry.title).font(module == .notes ? .footnote : .headline).foregroundStyle(.primary)
                        let meta = [entry.kind == .task ? "" : entry.status, entry.due.map { displayDate($0, dateStyle) } ?? "", entry.recipient]
                            .filter { !$0.isEmpty }.joined(separator: " · ")
                        if !meta.isEmpty { Text(meta).font(.caption).foregroundStyle(.secondary) }
                        if module == .notes {
                            let path = store.breadcrumb(for: entry)
                            if !path.isEmpty { Text(path.joined(separator: " / ")).font(.caption2).foregroundStyle(.secondary).lineLimit(1) }
                        } else if !entry.body.isEmpty {
                            Text(entry.body).font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                        }
                        if [.project, .requirement, .task].contains(entry.kind) {
                            Text("优先级 · \(entry.priority)")
                                .font(.caption.weight(.medium)).foregroundStyle(.secondary)
                        }
                        if card && entry.kind == .project {
                            let tasks = store.entries([.task]).filter { $0.parentID == entry.id }
                            let done = tasks.filter { $0.status == "完成" }.count
                            ProgressView(value: Double(done), total: Double(max(1, tasks.count)))
                                .accessibilityLabel("任务进度")
                            Text("任务 \(done) / \(tasks.count)").font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(module == .notes ? 7 : 12)
                .frame(maxWidth: .infinity, minHeight: card ? 108 : nil, alignment: .topLeading)
                .background(Color(uiColor: selectedID == entry.id ? .tertiarySystemFill : .secondarySystemGroupedBackground),
                            in: RoundedRectangle(cornerRadius: 12))
            }
            .buttonStyle(.plain)
            if entry.kind == .task {
                // 独立完成按钮可一键更新，状态菜单保留切换其他状态的入口。
                VStack(spacing: 0) {
                    Button {
                        perform { try store.setTaskStatus(entry.id, to: entry.status == "完成" ? "待办" : "完成") }
                    } label: {
                        Image(systemName: entry.status == "完成" ? "checkmark.circle.fill" : "circle")
                            .font(.title3)
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(entry.status == "完成" ? "取消完成，\(entry.title)" : "标为已完成，\(entry.title)")
                    Menu {
                        ForEach(EntryKind.task.statuses, id: \.self) { next in
                            Button { perform { try store.setTaskStatus(entry.id, to: next) } } label: {
                                if entry.status == next { Label(next, systemImage: "checkmark") }
                                else { Text(next) }
                            }
                        }
                    } label: {
                        Text(entry.status == "完成" ? "已完成" : entry.status.isEmpty ? "待办" : entry.status)
                            .font(.caption)
                            .fixedSize()
                            .padding(.horizontal, 6)
                            .frame(minHeight: 36)
                    }
                    .accessibilityLabel("\(entry.title)的状态")
                    .accessibilityValue(entry.status.isEmpty ? "待办" : entry.status)
                }
            }
        }
        .contextMenu {
            Button("编辑") { draft = entry }
            if [.project, .requirement, .task].contains(entry.kind) {
                Button("上移") { perform { try store.moveEntry(entry.id, offset: -1) } }
                Button("下移") { perform { try store.moveEntry(entry.id, offset: 1) } }
            }
            if entry.kind == .task && entry.status != "完成" {
                Button("标为完成") {
                    perform { try store.setTaskStatus(entry.id, to: "完成") }
                }
            }
            Button("移入回收站", role: .destructive) { perform { try store.trash(entry.id) } }
        }
    }

    @ViewBuilder private func detail(_ entry: Entry) -> some View {
        if entry.kind == .note {
            VStack(alignment: .leading, spacing: 5) {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(entry.title).font(.headline).lineLimit(1)
                        Text(store.breadcrumb(for: entry).joined(separator: " / "))
                            .font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer()
                    Button("编辑") {
                        openEditor(entry)
                    }
                    .buttonStyle(.bordered)
                }
                noteLinks(for: entry)
                if !entry.attachments.isEmpty {
                    Text("附件 \(entry.attachments.count)").font(.caption2).foregroundStyle(.secondary)
                }
                MarkdownPreview(markdown: entry.body).id(entry.id)
            }
            .padding(8)
            .background(Color(uiColor: .systemBackground))
        } else {
            ScrollView {
                surface(entry.title) {
                    if !entry.status.isEmpty { LabeledContent("状态", value: entry.status) }
                    if entry.kind == .mail {
                        LabeledContent("收件人", value: entry.recipient.isEmpty ? "未填写" : entry.recipient)
                    }
                    if let due = entry.due { LabeledContent("截止日期", value: displayDate(due, dateStyle)) }
                    if !entry.body.isEmpty { Text(entry.body).textSelection(.enabled) }
                    if !entry.attachments.isEmpty { Text("附件 \(entry.attachments.count)").font(.footnote) }
                    noteLinks(for: entry)
                    Button("编辑") { openEditor(entry) }.buttonStyle(.borderedProminent)
                }
                .padding()
            }
            .background(Color(uiColor: .systemGroupedBackground))
        }
    }

    // 两种屏幕宽度使用同一套关联操作。
    @ViewBuilder
    private func noteLinks(for entry: Entry) -> some View {
        if [.project, .requirement, .task].contains(entry.kind) {
            let notes = store.entries([.note])
            ForEach(notes.filter { ($0.linkedIDs ?? []).contains(entry.id) }) { note in
                Menu(note.title) {
                    Button("打开笔记") { relatedEntry = note }
                    Button("取消关联") {
                        perform { try store.setNoteLink(noteID: note.id, targetID: entry.id, linked: false) }
                    }
                }
            }
            Menu("关联笔记") {
                ForEach(notes.filter { !($0.linkedIDs ?? []).contains(entry.id) }) { note in
                    Button(note.title) {
                        perform { try store.setNoteLink(noteID: note.id, targetID: entry.id, linked: true) }
                    }
                }
            }
            .disabled(notes.allSatisfy { ($0.linkedIDs ?? []).contains(entry.id) })
        } else if entry.kind == .note {
            ForEach(store.entries([.project, .requirement, .task]).filter { (entry.linkedIDs ?? []).contains($0.id) }) { target in
                Button {
                    relatedEntry = target
                } label: {
                    LabeledContent(target.kind.title, value: (store.breadcrumb(for: target) + [target.title]).joined(separator: " / "))
                }
            }
            Menu("添加关联") {
                ForEach(store.entries([.project, .requirement, .task]).filter { !(entry.linkedIDs ?? []).contains($0.id) }) { target in
                    Button((store.breadcrumb(for: target) + [target.title]).joined(separator: " / ")) {
                        perform { try store.setNoteLink(noteID: entry.id, targetID: target.id, linked: true) }
                    }
                }
            }
        }
    }

    // 先关闭关联预览，再显示编辑表单，避免两张 sheet 竞争。
    private func openEditor(_ item: Entry) {
        if relatedEntry != nil { pendingRelatedEdit = item; relatedEntry = nil }
        else { draft = item }
    }

    private func newEntry(_ kind: EntryKind) -> Entry {
        var entry = Entry(kind: kind)
        entry.status = kind.statuses.first ?? ""
        if [.note, .folder, .drawing].contains(kind) { entry.parentID = folderID }
        if [.requirement, .task].contains(kind) { entry.parentID = projectID ?? store.entries([.project]).first?.id }
        return entry
    }

    private func perform(_ action: () throws -> Void) {
        do { try action() } catch { store.failure = error.localizedDescription }
    }
}

private func displayDate(_ date: Date?, _ style: String) -> String {
    guard let date else { return "未设置" }
    let formatter = DateFormatter()
    formatter.calendar = Calendar(identifier: .gregorian)
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.dateFormat = style
    return formatter.string(from: date)
}

// 编辑稿归属于当前弹窗，分栏尺寸改变时继续保留同一草稿。
private struct EntryEditor: View {
    @EnvironmentObject private var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State var entry: Entry
    @State private var preview = false
    @State private var importing = false
    @State private var exporting = false
    @State private var exportDocument = LocalDocument(data: Data())
    @State private var composing = false
    @State private var error: String?
    @State private var reminder: Date = .now.addingTimeInterval(3600)
    @State private var reminderStatus: String?
    @State private var findText = ""
    @State private var replacement = ""
    @State private var replacementStatus: String?
    @State private var editorSpaceID: UUID?
    @State private var editingExistingEntry = false

    // 保留打开时的版本，避免较早的表单覆盖同步应用的新内容。
    private func saveDraft() throws {
        guard editorSpaceID == store.archive.activeID,
              !editingExistingEntry || store.entry(entry.id)?.updatedAt == entry.updatedAt else {
            throw SyncWorkspaceError.changed
        }
        try store.save(entry)
        if let saved = store.entry(entry.id) {
            entry.updatedAt = saved.updatedAt
            editingExistingEntry = true
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error { Text(error).foregroundStyle(.red) }
                Section {
                    TextField("名称", text: $entry.title)
                    if entry.kind == .mail {
                        TextField("收件人", text: $entry.recipient).keyboardType(.emailAddress).textInputAutocapitalization(.never)
                        TextField("抄送", text: Binding(get: { entry.carbonCopy ?? "" }, set: { entry.carbonCopy = $0 }))
                            .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                        TextField("密送", text: Binding(get: { entry.blindCarbonCopy ?? "" }, set: { entry.blindCarbonCopy = $0 }))
                            .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                    }
                    if !entry.kind.statuses.isEmpty {
                        Picker("状态", selection: $entry.status) {
                            ForEach(entry.kind.statuses, id: \.self) { Text($0) }
                        }
                        Picker("优先级", selection: $entry.priority) {
                            ForEach(["低", "普通", "高", "紧急"], id: \.self) { Text($0) }
                        }
                        Picker("颜色", selection: $entry.color) {
                            Text("默认").tag(nil as String?)
                            ForEach(entryColorOptions.indices, id: \.self) { index in
                                let (name, hex) = entryColorOptions[index]
                                Label(name, systemImage: "circle.fill")
                                    .foregroundStyle(entryTint(hex) ?? Color.primary)
                                    .tag(Optional(hex))
                            }
                            if let color = entry.color, !entryColorOptions.contains(where: { $0.1 == color }) {
                                Text(color).tag(Optional(color))
                            }
                        }
                    }
                    if entry.kind == .task || entry.kind == .requirement {
                        Picker("所属项目", selection: $entry.parentID) {
                            Text("选择项目").tag(nil as UUID?)
                            ForEach(store.entries([.project])) { Text($0.title).tag(Optional($0.id)) }
                        }
                        .onChange(of: entry.parentID) { _ in entry.requirementID = nil }
                    }
                    if entry.kind == .task {
                        Picker("所属需求", selection: $entry.requirementID) {
                            Text("无").tag(nil as UUID?)
                            ForEach(store.entries([.requirement]).filter { $0.parentID == entry.parentID }) {
                                Text($0.title).tag(Optional($0.id))
                            }
                        }
                    }
                    if [.note, .drawing, .folder].contains(entry.kind) {
                        Picker("文件夹", selection: $entry.parentID) {
                            Text("根目录").tag(nil as UUID?)
                            ForEach(store.entries([.folder]).filter { $0.id != entry.id }) { Text($0.title).tag(Optional($0.id)) }
                        }
                    }
                    if entry.kind == .plugin {
                        Toggle("启用", isOn: $entry.enabled)
                    }
                }
                if !entry.kind.statuses.isEmpty {
                    Section("日期") {
                        OptionalDay(label: "开始", day: $entry.start)
                        OptionalDay(label: "截止", day: $entry.due)
                        OptionalDay(label: "完成", day: $entry.completedAt)
                    }
                }
                if entry.kind == .task || entry.kind == .mail {
                    Section("本地提醒") {
                        DatePicker("提醒时间", selection: $reminder, in: Date()...)
                        Button("设置提醒") {
                            Task { await scheduleReminder() }
                        }
                        Button("取消提醒") {
                            UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: [reminderIdentifier])
                            reminderStatus = "提醒已取消。"
                        }
                        if let reminderStatus { Text(reminderStatus).foregroundStyle(.secondary) }
                    }
                }
                if entry.kind == .drawing {
                    DrawingSurface(data: $entry.drawing).frame(minHeight: 300)
                } else if entry.kind != .folder {
                    Section(entry.kind == .plugin ? "JSON 配置" : "正文") {
                        if entry.kind == .note {
                            Toggle("Markdown 预览", isOn: $preview)
                            if !preview { noteEditingControls }
                        }
                        if preview {
                            MarkdownPreview(markdown: entry.body)
                                .frame(minHeight: 300)
                        } else {
                            TextEditor(text: $entry.body).frame(minHeight: 160).accessibilityLabel("正文")
                        }
                    }
                }
                if [.note, .drawing, .mail].contains(entry.kind) {
                    Section("附件") {
                        ForEach(entry.attachments) { attachment in
                            Button(attachment.name) {
                                exportDocument = LocalDocument(data: attachment.data)
                                exportName = attachment.name
                                exporting = true
                            }
                        }
                        .onDelete { entry.attachments.remove(atOffsets: $0) }
                        Button("添加附件") { importing = true }
                    }
                }
                if entry.kind == .note {
                    Button("导出 HTML") {
                        exportDocument = LocalDocument(data: Data(MarkdownPreview.document(entry.body).utf8))
                        exportName = entry.title + ".html"
                        exporting = true
                    }
                    Button("导出 Markdown") {
                        exportDocument = LocalDocument(data: Data(entry.body.utf8))
                        exportName = entry.title + ".md"
                        exporting = true
                    }
                }
                if entry.kind == .mail {
                    Button("在系统邮件中发送") {
                        if MFMailComposeViewController.canSendMail() { composing = true }
                        else { error = "请先在 iPhone 的系统邮件中添加邮箱账号。" }
                    }
                }
            }
            .navigationTitle(entry.kind.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("保存") { save() } }
            }
        }
        .interactiveDismissDisabled()
        .onAppear {
            guard editorSpaceID == nil else { return }
            editorSpaceID = store.archive.activeID
            editingExistingEntry = store.entry(entry.id) != nil
        }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.data]) { result in
            do {
                let url = try result.get()
                let data = try readDocument(url, maximumBytes: 20 * 1024 * 1024)
                entry.attachments.append(Attachment(name: url.lastPathComponent, data: data))
            } catch { self.error = error.localizedDescription }
        }
        .fileExporter(isPresented: $exporting, document: exportDocument, contentType: .data, defaultFilename: exportName) {
            if case .failure(let failure) = $0 { error = failure.localizedDescription }
        }
        .sheet(isPresented: $composing) { MailComposer(entry: entry) { composing = false } }
    }

    // 快捷格式直接写入 Markdown 源，预览和导出读取同一份正文。
    private var noteEditingControls: some View {
        DisclosureGroup("格式与查找替换") {
            Menu("插入格式") {
                Button("标题") { insertMarkdown("## 标题") }
                Button("粗体") { insertMarkdown("**粗体文字**") }
                Button("斜体") { insertMarkdown("*斜体文字*") }
                Button("列表") { insertMarkdown("- 列表项") }
                Button("引用") { insertMarkdown("> 引用文字") }
                Button("代码块") { insertMarkdown("```\n代码\n```") }
            }
            TextField("查找", text: $findText).onChange(of: findText) { _ in replacementStatus = nil }
            TextField("替换为", text: $replacement)
            Button("全部替换") {
                let count = max(0, entry.body.components(separatedBy: findText).count - 1)
                entry.body = entry.body.replacingOccurrences(of: findText, with: replacement)
                replacementStatus = "已替换 \(count) 处"
            }
            .disabled(findText.isEmpty)
            if let replacementStatus { Text(replacementStatus).font(.caption).foregroundStyle(.secondary) }
        }
    }

    private func insertMarkdown(_ snippet: String) {
        if !entry.body.isEmpty && !entry.body.hasSuffix("\n") { entry.body += "\n" }
        entry.body += snippet + "\n"
    }

    @State private var exportName = ""

    // 备份导入保留记录 ID，不同空间中的记录使用各自的提醒标识。
    private var reminderIdentifier: String { "\(store.archive.activeID.uuidString)/\(entry.id.uuidString)" }

    // 通知由 iOS 调度，关闭应用后仍可按本机时间显示。
    private func scheduleReminder() async {
        do {
            guard reminder > .now else { reminderStatus = "请选择未来时间。"; return }
            try saveDraft()
            let center = UNUserNotificationCenter.current()
            guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
                reminderStatus = "请在系统设置中允许 HoraSpace 通知。"
                return
            }
            let content = UNMutableNotificationContent()
            content.title = entry.title
            content.body = entry.kind == .task ? "任务提醒" : "邮件草稿提醒"
            content.sound = .default
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(1, reminder.timeIntervalSinceNow), repeats: false)
            try await center.add(UNNotificationRequest(identifier: reminderIdentifier, content: content, trigger: trigger))
            reminderStatus = "已保存记录并设置提醒。"
        } catch { self.error = error.localizedDescription }
    }

    private func save() {
        do {
            if entry.kind == .plugin, !entry.body.isEmpty {
                _ = try JSONSerialization.jsonObject(with: Data(entry.body.utf8))
            }
            if entry.status == "完成" && entry.completedAt == nil { entry.completedAt = .now }
            try saveDraft()
            dismiss()
        } catch { self.error = error.localizedDescription }
    }
}

private struct OptionalDay: View {
    var label: String
    @Binding var day: Date?

    var body: some View {
        if day != nil {
            DatePicker(label, selection: Binding(get: { day ?? .now }, set: { day = $0 }), displayedComponents: .date)
            Button("清除\(label)日期") { day = nil }.font(.footnote)
        } else {
            Button("设置\(label)日期") { day = .now }
        }
    }
}

// PencilKit 采用平台输入和缩放行为，SwiftUI 只持有画稿字节。
private struct DrawingSurface: UIViewRepresentable {
    @Binding var data: Data?
    func makeCoordinator() -> Coordinator { Coordinator(data: $data) }
    func makeUIView(context: Context) -> PKCanvasView {
        let canvas = PKCanvasView()
        canvas.backgroundColor = .secondarySystemBackground
        canvas.drawingPolicy = .anyInput
        canvas.tool = PKInkingTool(.pen, color: .label, width: 3)
        if let data, let drawing = try? PKDrawing(data: data) { canvas.drawing = drawing }
        canvas.delegate = context.coordinator
        return canvas
    }
    func updateUIView(_ view: PKCanvasView, context: Context) { context.coordinator.data = $data }

    final class Coordinator: NSObject, PKCanvasViewDelegate {
        var data: Binding<Data?>
        init(data: Binding<Data?>) { self.data = data }
        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
            data.wrappedValue = canvasView.drawing.dataRepresentation()
        }
    }
}

// 邮件交由系统编辑器发送，用户可确认收件人、账号和附件。
private struct MailComposer: UIViewControllerRepresentable {
    let entry: Entry
    let close: () -> Void
    func makeCoordinator() -> Coordinator { Coordinator(close: close) }
    func makeUIViewController(context: Context) -> MFMailComposeViewController {
        let controller = MFMailComposeViewController()
        controller.mailComposeDelegate = context.coordinator
        controller.setSubject(entry.title)
        // 抄送和密送分别交给系统 Mail，由系统负责邮件头与信封。
        controller.setToRecipients(addresses(entry.recipient))
        controller.setCcRecipients(addresses(entry.carbonCopy))
        controller.setBccRecipients(addresses(entry.blindCarbonCopy))
        controller.setMessageBody(entry.body, isHTML: false)
        for attachment in entry.attachments {
            let type = UTType(filenameExtension: (attachment.name as NSString).pathExtension)
            controller.addAttachmentData(attachment.data, mimeType: type?.preferredMIMEType ?? "application/octet-stream",
                                         fileName: attachment.name)
        }
        return controller
    }
    private func addresses(_ value: String?) -> [String] {
        (value ?? "").split(whereSeparator: { ",;，；".contains($0) })
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    func updateUIViewController(_ controller: MFMailComposeViewController, context: Context) {}

    final class Coordinator: NSObject, MFMailComposeViewControllerDelegate {
        let close: () -> Void
        init(close: @escaping () -> Void) { self.close = close }
        func mailComposeController(_ controller: MFMailComposeViewController,
                                   didFinishWith result: MFMailComposeResult, error: Error?) { close() }
    }
}

private struct SettingsView: View {
    @EnvironmentObject private var store: WorkspaceStore
    @Environment(\.openURL) private var openURL
    @AppStorage("appearance") private var appearance = "system"
    @AppStorage("dateStyle") private var dateStyle = "yyyy-MM-dd"
    @State private var newName = ""
    @State private var newSpace = false
    @State private var renameSpace = false
    @State private var removeTarget: Workspace?
    @State private var removeName = ""
    @State private var purge = false
    @State private var purgeID: UUID?
    @State private var importing = false
    @State private var exporting = false
    @State private var document = LocalDocument(data: Data())
    @State private var plugin: Entry?

    var body: some View {
        Form {
            Section("常规") {
                Picker("外观", selection: $appearance) {
                    Text("跟随系统").tag("system")
                    Text("浅色").tag("light")
                    Text("深色").tag("dark")
                }
                Picker("日期格式", selection: $dateStyle) {
                    Text("YYYY-MM-DD").tag("yyyy-MM-dd")
                    Text("MM/DD/YYYY").tag("MM/dd/yyyy")
                    Text("DD/MM/YYYY").tag("dd/MM/yyyy")
                }
            }
            Section("空间") {
                ForEach(store.archive.workspaces) { workspace in
                    Button {
                        perform { try store.selectSpace(workspace.id) }
                    } label: {
                        HStack {
                            Text(workspace.name)
                            Spacer()
                            if workspace.id == store.archive.activeID { Image(systemName: "checkmark").accessibilityLabel("当前空间") }
                        }
                    }
                    .swipeActions(allowsFullSwipe: false) {
                        Button("删除", role: .destructive) { removeName = ""; removeTarget = workspace }
                            .disabled(store.archive.workspaces.count <= 1)
                    }
                }
                if let current = store.active, store.archive.workspaces.count > 1 {
                    Button("删除当前空间", role: .destructive) { removeName = ""; removeTarget = current }
                }
                Button("重命名当前空间") { newName = store.active?.name ?? ""; renameSpace = true }
                Button("创建空间") { newName = ""; newSpace = true }
                Button("导入本地备份") { importing = true }
                Button("导出本地备份") {
                    perform {
                        document = LocalDocument(data: try store.backup())
                        exporting = true
                    }
                }
            }
            if let removed = store.archive.removedSpaces, !removed.isEmpty {
                Section("已删除空间") {
                    ForEach(removed) { space in
                        Button { perform { try store.restoreSpace(space.id) } } label: {
                            LabeledContent(space.name, value: "恢复")
                        }
                    }
                }
            }
            // 同步按空间单独设置，切换时清空当前表单的临时密钥。
            Section("同步") {
                NavigationLink("Git 加密同步") { GitSyncView().id(store.archive.activeID) }
            }
            Section("邮件与通知") {
                NavigationLink("邮箱配置") { MailProfilesView() }
                Button("系统通知设置") {
                    // 通知权限由 iOS 管理，可从应用的系统设置查看。
                    if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                }
            }
            Section("软件") {
                LabeledContent("版本", value: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "—")
            }
            Section("插件配置") {
                ForEach(store.entries([.plugin])) { entry in
                    Button(entry.title) { plugin = entry }.swipeActions {
                        Button("回收", role: .destructive) { perform { try store.trash(entry.id) } }
                    }
                }
                Button("新建配置") { plugin = Entry(kind: .plugin, body: "{}") }
            }
            Section("回收站") {
                let deleted = (store.active?.entries ?? []).filter { $0.deletedAt != nil }
                if deleted.isEmpty { Text("回收站为空").foregroundStyle(.secondary) }
                ForEach(deleted) { entry in
                    Button { perform { try store.restore(entry.id) } } label: {
                        LabeledContent(entry.title, value: "恢复")
                    }
                    .swipeActions {
                        Button("永久删除", role: .destructive) { purgeID = entry.id; purge = true }
                    }
                }
                if !deleted.isEmpty {
                    Button("清空回收站", role: .destructive) { purgeID = nil; purge = true }
                }
            }
        }
        .navigationTitle("设置")
        .alert("删除空间？", isPresented: Binding(get: { removeTarget != nil }, set: { if !$0 { removeTarget = nil } }),
               presenting: removeTarget) { space in
            TextField("输入空间名称", text: $removeName)
            Button("删除空间", role: .destructive) {
                if removeName == space.name { perform { try store.deleteSpace(space.id) } }
            }
            .disabled(removeName != space.name)
            Button("取消", role: .cancel) {}
        } message: { space in
            Text("输入「\(space.name)」确认。空间仍可在设置中恢复。")
        }
        .alert("重命名当前空间", isPresented: $renameSpace) {
            TextField("空间名称", text: $newName)
            Button("保存") { perform { try store.renameSpace(store.archive.activeID, name: newName) } }
            Button("取消", role: .cancel) {}
        }
        .confirmationDialog("永久删除回收站内容？", isPresented: $purge, titleVisibility: .visible) {
            Button("永久删除", role: .destructive) { perform { try store.purgeTrash(purgeID) } }
            Button("取消", role: .cancel) {}
        }
        .alert("创建空间", isPresented: $newSpace) {
            TextField("空间名称", text: $newName)
            Button("创建") { perform { try store.createSpace(newName) } }
            Button("取消", role: .cancel) {}
        }
        .sheet(item: $plugin) { EntryEditor(entry: $0) }
        .fileImporter(isPresented: $importing, allowedContentTypes: [.json]) { result in
            perform {
                let url = try result.get()
                try store.importBackup(readDocument(url, maximumBytes: 128 * 1024 * 1024))
            }
        }
        .fileExporter(isPresented: $exporting, document: document, contentType: .json, defaultFilename: "HoraSpace-Backup.json") {
            if case .failure(let error) = $0 { store.failure = error.localizedDescription }
        }
    }

    private func perform(_ action: () throws -> Void) {
        do { try action() } catch { store.failure = error.localizedDescription }
    }
}

// Files 授权只在读取期间持有，导入前限制文件大小。
private func readDocument(_ url: URL, maximumBytes: Int) throws -> Data {
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
    if (try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) > maximumBytes {
        throw CocoaError(.fileReadTooLarge)
    }
    let content = try Data(contentsOf: url)
    guard content.count <= maximumBytes else { throw CocoaError(.fileReadTooLarge) }
    return content
}

// Markdown 在独立 JavaScriptCore 环境解析。预览禁用页面脚本和远程资源。
private struct MarkdownPreview: UIViewRepresentable {
    let markdown: String
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.defaultWebpagePreferences.allowsContentJavaScript = false
        let view = WKWebView(frame: .zero, configuration: configuration)
        view.navigationDelegate = context.coordinator
        return view
    }
    func updateUIView(_ view: WKWebView, context: Context) {
        guard context.coordinator.rendered != markdown else { return }
        context.coordinator.rendered = markdown
        view.loadHTMLString(Self.document(markdown), baseURL: nil)
    }

    static func document(_ markdown: String) -> String {
        let html: String
        if let url = Bundle.main.url(forResource: "markdown-it.min", withExtension: "js"),
           let source = try? String(contentsOf: url, encoding: .utf8),
           let context = JSContext() {
            context.evaluateScript(source)
            // MathML 由系统浏览器显示，预览和 HTML 导出共用，不需要远程字体。
            for name in ["katex.min", "texmath"] {
                if let resource = Bundle.main.url(forResource: name, withExtension: "js", subdirectory: "Math"),
                   let script = try? String(contentsOf: resource, encoding: .utf8) {
                    context.evaluateScript(script)
                }
            }
            let renderer = context.evaluateScript("""
            (function () {
                var md = markdownit({ html: false });
                if (typeof texmath === "function" && typeof katex === "object") {
                    md.use(texmath, { engine: katex, delimiters: ["dollars", "brackets"],
                        katexOptions: { output: "mathml", trust: false, maxExpand: 500, maxSize: 20 } });
                }
                return function (text) { return md.render(text); };
            })()
            """)
            html = renderer?.call(withArguments: [markdown])?.toString() ?? ""
        } else {
            html = "<pre>" + markdown.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;") + "</pre>"
        }
        return """
        <!doctype html><html><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
        <style>html{color-scheme:light dark;font:16px -apple-system,BlinkMacSystemFont,sans-serif}body{padding:.5rem;overflow-wrap:anywhere}pre,table{overflow:auto;display:block}td,th{border:1px solid gray;padding:.35rem}table{border-collapse:collapse}img{max-width:100%}</style>
        </head><body>\(html)</body></html>
        """
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var rendered: String?
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.scheme == "about" ? .allow : .cancel)
        }
    }
}

// 账号元数据在当前空间保存；系统 Mail 的登录和凭据由 iOS 管理。
private struct MailProfilesView: View {
    @EnvironmentObject private var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State private var profile: MailProfile?
    @State private var failure: String?
    @State private var deleteID: UUID?

    var body: some View {
        List {
            Section("邮箱配置") {
                let profiles = store.active?.mailProfiles ?? []
                if profiles.isEmpty { Text("尚未添加邮箱配置").foregroundStyle(.secondary) }
                ForEach(profiles) { item in
                    Button { profile = item } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.address)
                            Text("\(item.imapHost):\(item.imapPort) · \(item.smtpHost):\(item.smtpPort)")
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                    .swipeActions(allowsFullSwipe: false) {
                        Button("删除", role: .destructive) { deleteID = item.id }
                    }
                }
                Button("添加邮箱配置", systemImage: "plus") { profile = MailProfile() }
            }
            Section("发送账号") {
                Text("发送仍使用在 iPhone 系统设置中添加的 Mail 账号。").font(.footnote)
            }
            if let failure { Text(failure).foregroundStyle(.red) }
        }
        .navigationTitle("邮箱")
        .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
        .sheet(item: $profile) { item in MailProfileEditor(value: item) }
        .confirmationDialog("删除此本地邮箱配置？", isPresented: Binding(get: { deleteID != nil }, set: {
            if !$0 { deleteID = nil }
        }), titleVisibility: .visible) {
            Button("删除配置", role: .destructive) {
                guard let deleteID else { return }
                do { try store.deleteMailProfile(deleteID) } catch { failure = error.localizedDescription }
            }
        }
    }
}

private struct MailProfileEditor: View {
    @EnvironmentObject private var store: WorkspaceStore
    @Environment(\.dismiss) private var dismiss
    @State var value: MailProfile
    @State private var failure: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("账号") {
                    TextField("邮箱地址", text: $value.address)
                        .keyboardType(.emailAddress).textInputAutocapitalization(.never)
                    TextField("用户名", text: $value.username).textInputAutocapitalization(.never)
                }
                Section("IMAP 收件服务器") {
                    TextField("主机名", text: $value.imapHost).textInputAutocapitalization(.never)
                    TextField("端口", value: $value.imapPort, format: .number.grouping(.never)).keyboardType(.numberPad)
                }
                Section("SMTP 发件服务器") {
                    TextField("主机名", text: $value.smtpHost).textInputAutocapitalization(.never)
                    TextField("端口", value: $value.smtpPort, format: .number.grouping(.never)).keyboardType(.numberPad)
                }
                if let failure { Text(failure).foregroundStyle(.red) }
            }
            .navigationTitle("邮箱配置")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        do { try store.saveMailProfile(value); dismiss() }
                        catch { failure = error.localizedDescription }
                    }
                }
            }
        }
    }
}


// 连接页面只保留当次输入。令牌和恢复码由运行层保存到设备钥匙串。
private struct GitSyncView: View {
    @EnvironmentObject private var store: WorkspaceStore
    @EnvironmentObject private var sync: MobileGitSync
    @State private var url = ""
    @State private var token = ""
    @State private var editingToken = false
    @State private var newToken = ""
    @State private var recoveryKey = ""
    @State private var generatedKey: String?
    @State private var allowMerge = false
    @State private var error = ""
    @State private var confirmDisconnect = false
    @State private var selections: [String: (conflict: MobileSyncConflict, side: String)] = [:]

    // 重新读取时，只有版本完全相同的选择才会保留。
    private var choices: [MobileSyncChoice] {
        sync.conflicts.compactMap { conflict in
            guard let selection = selections[conflict.id], selection.conflict == conflict else { return nil }
            return MobileSyncChoice(conflict: conflict, side: selection.side)
        }
    }

    var body: some View {
        Form {
            if let repo = sync.repository {
                Section("当前仓库") {
                    Text(repo)
                    if let branch = sync.branch { LabeledContent("默认分支", value: branch) }
                    if let date = sync.lastSynced { LabeledContent("最近同步", value: date.formatted()) }
                    Button(generatedKey == nil ? "查看恢复密钥" : "隐藏恢复密钥") {
                        do {
                            if generatedKey != nil { generatedKey = nil }
                            else { generatedKey = try sync.revealRecoveryKey(id: store.archive.activeID) }
                        } catch { self.error = error.localizedDescription }
                    }
                    Button("立即同步") { Task { await sync.sync(store: store) } }
                        .disabled(sync.running)
                    Button(editingToken ? "取消更新" : "更新访问令牌") {
                        newToken = ""
                        editingToken.toggle()
                    }.disabled(sync.running)
                    Button("断开连接", role: .destructive) { confirmDisconnect = true }
                        .disabled(sync.running)
                }
                if editingToken {
                    Section("新访问令牌") {
                        SecureField("新访问令牌", text: $newToken)
                        Button("保存并同步", action: updateToken)
                            .disabled(sync.running || newToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
                if let generatedKey {
                    Section("恢复密钥") {
                        Text(generatedKey).font(.system(.body, design: .monospaced)).textSelection(.enabled)
                        Button("复制恢复密钥") { UIPasteboard.general.string = generatedKey }
                        Text("请妥善保存，连接其他设备时需要。").font(.footnote)
                    }
                }
            } else {
                Section("连接私有仓库") {
                    Text("创建私有仓库时勾选添加 README。Hora 自动识别默认分支。").font(.footnote)
                    TextField("GitHub 或 Gitee 仓库 HTTPS 地址", text: $url)
                        .keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    Link("创建 GitHub 令牌", destination: URL(string: "https://github.com/settings/personal-access-tokens/new")!)
                    Link("创建 Gitee 令牌", destination: URL(string: "https://gitee.com/profile/personal_access_tokens")!)
                    Text("GitHub 只选此仓库，Contents 设为 Read and write。Gitee 选择仓库读写权限。").font(.footnote)
                    SecureField("仓库访问令牌", text: $token)
                    Text("第一台设备留空，由 Hora 生成。其他设备使用第一台设备同步设置里的「查看恢复密钥」。").font(.footnote)
                    SecureField("恢复密钥（新建同步可留空）", text: $recoveryKey)
                    if !recoveryKey.isEmpty { Toggle("合并两端已有数据", isOn: $allowMerge) }
                    Button(sync.running ? "正在验证并保存…" : "连接并保存", action: connect)
                        .disabled(sync.running || url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
            if !sync.conflicts.isEmpty {
                Section("同步冲突") {
                    Text("请选择冲突项要采用的版本，其余改动会自动合并。").font(.footnote)
                    ForEach(sync.conflicts) { conflict in
                        DisclosureGroup(conflict.local?.fields["title"] ?? conflict.remote?.fields["title"] ?? "关联或记录") {
                            conflictVersion(conflict, side: "local", title: "本机版本", record: conflict.local)
                            conflictVersion(conflict, side: "remote", title: "仓库版本", record: conflict.remote)
                        }
                    }
                    Button("应用选择并同步") {
                        let submitted = choices
                        Task { await sync.sync(store: store, choices: submitted) }
                    }
                    .disabled(sync.running || choices.count != sync.conflicts.count)
                }
            }
            if !error.isEmpty || !sync.message.isEmpty {
                Section("同步状态") { Text(error.isEmpty ? sync.message : error) }
            }
        }
        .navigationTitle("Git 加密同步")
        .confirmationDialog("断开当前空间的 Git 同步？", isPresented: $confirmDisconnect, titleVisibility: .visible) {
            Button("断开连接", role: .destructive) {
                do {
                    try sync.disconnect(id: store.archive.activeID)
                    generatedKey = nil
                    newToken = ""
                    editingToken = false
                } catch { self.error = error.localizedDescription }
            }
        } message: { Text("本机和仓库数据仍可保留。") }
    }

    // 折叠详情能在窄屏保留操作区，并支持复制正文对照。
    private func conflictVersion(_ conflict: MobileSyncConflict, side: String, title: String,
                                 record: WorkspaceSyncRecord?) -> some View {
        let labels = ["title": "名称", "body": "正文", "status": "状态", "priority": "优先级",
                      "parentID": "上级", "requirementID": "需求", "start": "开始日期", "due": "截止日期",
                      "completed": "完成日期", "noteID": "笔记", "targetID": "关联目标", "color": "颜色", "sortOrder": "顺序"]
        return VStack(alignment: .leading, spacing: 5) {
            if let record, !record.deleted {
                let fields = conflict.fields.contains("record") ? record.fields.keys.sorted() : conflict.fields
                ForEach(fields, id: \.self) { name in
                    Text(labels[name] ?? name).font(.caption).foregroundStyle(.secondary)
                    Text(record.fields[name].flatMap { $0.isEmpty ? nil : $0 } ?? "空").textSelection(.enabled)
                }
            } else {
                Text(record == nil ? "该版本缺失" : "此版本已删除").foregroundStyle(.secondary)
            }
            Button {
                selections[conflict.id] = (conflict, side)
            } label: {
                Label("保留" + title, systemImage: choices.contains(where: {
                    $0.conflict.id == conflict.id && $0.side == side
                }) ? "largecircle.fill.circle" : "circle")
            }
            .buttonStyle(.borderless)
            .disabled(sync.running || record == nil)
        }
    }

    // 验证失败时保留输入，便于修正后重试。
    private func updateToken() {
        error = ""
        Task {
            do {
                try await sync.updateToken(store: store, rawToken: newToken)
                newToken = ""
                editingToken = false
                await sync.sync(store: store)
            } catch { self.error = error.localizedDescription }
        }
    }

    private func connect() {
        error = ""
        Task {
            do {
                generatedKey = try await sync.configure(store: store, url: url, token: token,
                    recoveryKey: recoveryKey, allowMerge: allowMerge)
                token = ""
                recoveryKey = ""
                // 保存成功后自动同步，生成的恢复密钥仍可查看和复制。
                await sync.sync(store: store)
            } catch { self.error = error.localizedDescription }
        }
    }
}
