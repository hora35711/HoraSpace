import Foundation
import SwiftUI
import UniformTypeIdentifiers

// 各模块共用本地记录格式，标识在归档、恢复与备份过程中保持稳定。
enum EntryKind: String, Codable, CaseIterable {
    case project, requirement, task, folder, note, drawing, mail, plugin

    var title: String {
        switch self {
        case .project: return "项目"
        case .requirement: return "需求"
        case .task: return "任务"
        case .folder: return "文件夹"
        case .note: return "笔记"
        case .drawing: return "绘图"
        case .mail: return "邮件草稿"
        case .plugin: return "插件配置"
        }
    }

    var icon: String {
        switch self {
        case .project: return "folder"
        case .requirement: return "list.bullet.rectangle"
        case .task: return "checkmark.circle"
        case .folder: return "folder"
        case .note: return "doc.text"
        case .drawing: return "scribble"
        case .mail: return "envelope"
        case .plugin: return "puzzlepiece"
        }
    }

    var statuses: [String] {
        switch self {
        case .project: return ["进行中", "暂停", "完成", "归档"]
        case .requirement: return ["待办", "进行中", "完成", "归档"]
        case .task: return ["待办", "进行中", "完成", "取消"]
        default: return []
        }
    }
}

struct Entry: Codable, Identifiable, Hashable {
    var id = UUID()
    let kind: EntryKind
    var title = ""
    var body = ""
    var parentID: UUID?
    var requirementID: UUID?
    var status = ""
    var priority = "普通"
    // 可选字段兼容已有本地项目、任务及备份。
    var color: String?
    var start: Date?
    var due: Date?
    var completedAt: Date?
    var updatedAt = Date()
    var deletedAt: Date?
    var recipient = ""
    // 可选字段兼容已有草稿与备份。
    var carbonCopy: String?
    var blindCarbonCopy: String?
    var enabled = true
    var drawing: Data?
    var attachments: [Attachment] = []
    // 新字段为可选，旧版备份仍可读。
    var linkedIDs: [UUID]?
}

struct Attachment: Codable, Identifiable, Hashable {
    var id = UUID()
    let name: String
    let data: Data
}

struct Workspace: Codable, Identifiable {
    var id = UUID()
    var name: String
    var entries: [Entry] = []
    var mailProfiles: [MailProfile]?
}

struct LocalArchive: Codable {
    let version: Int
    var workspaces: [Workspace]
    var activeID: UUID
    // 可选字段让旧备份保持兼容。
    var removedSpaces: [Workspace]?
}

enum WorkspaceError: LocalizedError {
    case invalidArchive, missingSpace, invalidDates, missingTitle, invalidParent, lastSpace, invalidMailProfile
    var errorDescription: String? {
        switch self {
        case .invalidArchive: return "备份格式无效或版本不受支持。"
        case .missingSpace: return "找不到当前空间。"
        case .invalidDates: return "结束日期不能早于开始日期。"
        case .missingTitle: return "请输入名称。"
        case .lastSpace: return "至少保留一个可用空间。请先创建另一个空间。"
        case .invalidMailProfile: return "请检查邮箱地址、用户名、服务器和端口。"
        case .invalidParent: return "请选择有效的项目或文件夹。"
        }
    }
}

@MainActor
final class WorkspaceStore: ObservableObject {
    @Published private(set) var archive: LocalArchive
    @Published var failure: String?
    // 同步运行层通过已落盘的提交事件安排上传。
    var onLocalCommit: (() -> Void)?
    private let file: URL
    private var hasUnreadableArchive = false

    init(file: URL? = nil) {
        let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        self.file = file ?? directory.appendingPathComponent("HoraMobile/workspaces.json")
        let first = Workspace(name: "我的空间")
        archive = LocalArchive(version: 1, workspaces: [first], activeID: first.id)

        // 读取失败时保留原文件并允许用户先导出原始备份。
        if FileManager.default.fileExists(atPath: self.file.path) {
            do {
                archive = try Self.decode(Data(contentsOf: self.file))
            } catch {
                hasUnreadableArchive = true
                failure = "本地空间读取失败，原始数据已保留。"
            }
        }
    }

    var active: Workspace? { archive.workspaces.first { $0.id == archive.activeID } }

    func entries(_ kinds: [EntryKind]) -> [Entry] {
        (active?.entries ?? []).filter { $0.deletedAt == nil && kinds.contains($0.kind) }
    }

    // 文件名按数字自然排序，同名时保持确定顺序，不受最近编辑时间影响。
    func notesByFilename() -> [Entry] {
        entries([.folder, .note, .drawing]).sorted { lhs, rhs in
            let order = lhs.title.localizedStandardCompare(rhs.title)
            return order == .orderedSame ? lhs.id.uuidString < rhs.id.uuidString : order == .orderedAscending
        }
    }

    // 从最新本地记录更新状态，避免列表旧快照覆盖同步后的内容。
    func setTaskStatus(_ id: UUID, to status: String) throws {
        guard EntryKind.task.statuses.contains(status) else { return }
        try edit { space in
            guard let index = space.entries.firstIndex(where: { $0.id == id && $0.kind == .task && $0.deletedAt == nil }),
                  space.entries[index].status != status else { return }
            // 实际完成可以早于计划开始。状态快捷操作独立于计划日期表单。
            space.entries[index].status = status
            space.entries[index].completedAt = status == "完成" ? .now : nil
            space.entries[index].updatedAt = .now
        }
    }

    func entry(_ id: UUID) -> Entry? { active?.entries.first { $0.id == id && $0.deletedAt == nil } }

    // 提交前完成文件写入，确保失败时界面与磁盘状态一致。
    private func commit(_ next: LocalArchive, replacingUnreadable: Bool = false, notifyLocalEdit: Bool = true) throws {
        if hasUnreadableArchive {
            guard replacingUnreadable else { throw WorkspaceError.invalidArchive }
            let backup = file.deletingLastPathComponent().appendingPathComponent("recovery-\(UUID().uuidString).json")
            try FileManager.default.copyItem(at: file, to: backup)
        }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try JSONEncoder().encode(next).write(to: file, options: [.atomic, .completeFileProtectionUnlessOpen])
        archive = next
        hasUnreadableArchive = false
        if notifyLocalEdit { onLocalCommit?() }
    }

    // 新安装首次绑定前，先将当前空间标识稳定保存。
    func prepareSyncBinding() throws { try commit(archive) }

    private func edit(_ update: (inout Workspace) throws -> Void) throws {
        var next = archive
        guard let index = next.workspaces.firstIndex(where: { $0.id == next.activeID }) else { throw WorkspaceError.missingSpace }
        try update(&next.workspaces[index])
        try commit(next)
    }

    func save(_ entry: Entry) throws {
        var record = entry
        record.title = entry.title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !record.title.isEmpty else { throw WorkspaceError.missingTitle }
        if let start = record.start, [record.due, record.completedAt].compactMap({ $0 }).contains(where: {
            Calendar.current.startOfDay(for: $0) < Calendar.current.startOfDay(for: start)
        }) { throw WorkspaceError.invalidDates }
        record.updatedAt = Date()
        try edit { space in
            if [.requirement, .task].contains(record.kind),
               !space.entries.contains(where: { $0.id == record.parentID && $0.kind == .project && $0.deletedAt == nil }) {
                throw WorkspaceError.invalidParent
            }
            if let requirementID = record.requirementID,
               !space.entries.contains(where: { $0.id == requirementID && $0.kind == .requirement && $0.parentID == record.parentID && $0.deletedAt == nil }) {
                throw WorkspaceError.invalidParent
            }
            if [.note, .drawing, .folder].contains(record.kind), let parent = record.parentID {
                var ancestors = Set([record.id])
                var current: UUID? = parent
                while let id = current {
                    guard ancestors.insert(id).inserted,
                          let folder = space.entries.first(where: { $0.id == id && $0.kind == .folder && $0.deletedAt == nil }) else {
                        throw WorkspaceError.invalidParent
                    }
                    current = folder.parentID
                }
            }
            if let index = space.entries.firstIndex(where: { $0.id == record.id }) {
                space.entries[index] = record
            } else {
                space.entries.append(record)
            }
        }
    }

    // 删除父记录时将后代一起移入回收站，保留关系供恢复。
    func trash(_ id: UUID) throws {
        try edit { space in
            var ids = Set([id])
            var count = 0
            while count != ids.count {
                count = ids.count
                for record in space.entries where record.deletedAt == nil {
                    // 任务同时归属于项目和可选需求，删除任一父项都保留恢复链。
                    if [record.parentID, record.requirementID].compactMap({ $0 }).contains(where: ids.contains) {
                        ids.insert(record.id)
                    }
                }
            }
            let time = Date()
            for index in space.entries.indices where ids.contains(space.entries[index].id) && space.entries[index].deletedAt == nil {
                space.entries[index].deletedAt = time
            }
        }
    }

    func restore(_ id: UUID) throws {
        try edit { space in
            guard let target = space.entries.first(where: { $0.id == id }), let time = target.deletedAt else { return }
            var ids = Set([id])
            for parent in [target.parentID, target.requirementID].compactMap({ $0 }) {
                if !space.entries.contains(where: { $0.id == parent && $0.deletedAt == nil }) {
                    throw WorkspaceError.invalidParent
                }
            }
            var count = 0
            while count != ids.count {
                count = ids.count
                for entry in space.entries where entry.deletedAt == time {
                    if [entry.parentID, entry.requirementID].compactMap({ $0 }).contains(where: ids.contains) {
                        ids.insert(entry.id)
                    }
                }
            }
            for index in space.entries.indices where ids.contains(space.entries[index].id) {
                space.entries[index].deletedAt = nil
            }
        }
    }

    func createSpace(_ name: String) throws {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw WorkspaceError.missingTitle }
        var next = archive
        let space = Workspace(name: trimmed)
        next.workspaces.append(space)
        next.activeID = space.id
        try commit(next)
    }

    func selectSpace(_ id: UUID) throws {
        var next = archive
        guard next.workspaces.contains(where: { $0.id == id }) else { throw WorkspaceError.missingSpace }
        next.activeID = id
        try commit(next)
    }

    func backup() throws -> Data {
        if hasUnreadableArchive { return try Data(contentsOf: file) }
        return try JSONEncoder().encode(archive)
    }

    // 手动导入以新空间加入，现有工作区和记录不受覆盖。
    func importBackup(_ data: Data) throws {
        let imported = try Self.decode(data)
        var next = archive
        let copies = imported.workspaces.map { space in
            Workspace(name: space.name + "（导入）", entries: space.entries, mailProfiles: space.mailProfiles)
        }
        next.workspaces.append(contentsOf: copies)
        let removed = (imported.removedSpaces ?? []).map { space in
            Workspace(name: space.name + "（导入）", entries: space.entries, mailProfiles: space.mailProfiles)
        }
        if !removed.isEmpty { next.removedSpaces = (next.removedSpaces ?? []) + removed }
        if let first = copies.first { next.activeID = first.id }
        try commit(next, replacingUnreadable: true)
    }

    private static func decode(_ data: Data) throws -> LocalArchive {
        let value = try JSONDecoder().decode(LocalArchive.self, from: data)
        let allSpaces = value.workspaces + (value.removedSpaces ?? [])
        guard value.version == 1,
              Set(allSpaces.map(\.id)).count == allSpaces.count,
              value.workspaces.contains(where: { $0.id == value.activeID }),
              allSpaces.allSatisfy({ Set($0.entries.map(\.id)).count == $0.entries.count }) else {
            throw WorkspaceError.invalidArchive
        }
        return value
    }
}

// 文件选择器直接读写原始字节，通用备份不需要云端服务。
struct LocalDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.data] }
    var data: Data
    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw CocoaError(.fileReadCorruptFile) }
        self.data = data
    }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper { FileWrapper(regularFileWithContents: data) }
}

// 对照桌面端的批量录入、排序与笔记关联，统一由本地事务提交。
extension WorkspaceStore {
    func createBatch(projectID: UUID, text: String) throws {
        let rows = text.split(whereSeparator: \.isNewline).compactMap { line -> (String, [String])? in
            let pieces = line.split(omittingEmptySubsequences: false) { ":：|".contains($0) }
            let title = pieces.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !title.isEmpty else { return nil }
            let tasks = pieces.dropFirst().joined(separator: ",").split { ",，、".contains($0) }
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
            return (title, tasks)
        }
        guard !rows.isEmpty else { throw WorkspaceError.missingTitle }
        try edit { space in
            guard space.entries.contains(where: { $0.id == projectID && $0.kind == .project && $0.deletedAt == nil })
            else { throw WorkspaceError.invalidParent }
            for (title, tasks) in rows {
                let requirement = Entry(kind: .requirement, title: title, parentID: projectID, status: "待办")
                space.entries.append(requirement)
                space.entries.append(contentsOf: tasks.map {
                    Entry(kind: .task, title: $0, parentID: projectID, requirementID: requirement.id, status: "待办")
                })
            }
        }
    }

    func moveEntry(_ id: UUID, offset: Int) throws {
        try edit { space in
            guard let index = space.entries.firstIndex(where: { $0.id == id && $0.deletedAt == nil }) else { return }
            let item = space.entries[index]
            let siblings = space.entries.indices.filter {
                let candidate = space.entries[$0]
                return candidate.deletedAt == nil && candidate.kind == item.kind && candidate.parentID == item.parentID
            }
            guard let position = siblings.firstIndex(of: index), siblings.indices.contains(position + offset) else { return }
            space.entries.swapAt(index, siblings[position + offset])
        }
    }

    func setNoteLink(noteID: UUID, targetID: UUID, linked: Bool) throws {
        try edit { space in
            guard let note = space.entries.firstIndex(where: { $0.id == noteID && $0.kind == .note && $0.deletedAt == nil }),
                  space.entries.contains(where: {
                      $0.id == targetID && $0.deletedAt == nil && [.project, .requirement, .task].contains($0.kind)
                  }) else { throw WorkspaceError.invalidParent }
            var links = Set(space.entries[note].linkedIDs ?? [])
            if linked { links.insert(targetID) } else { links.remove(targetID) }
            space.entries[note].linkedIDs = links.sorted { $0.uuidString < $1.uuidString }
        }
    }

    func renameSpace(_ id: UUID, name: String) throws {
        let title = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !title.isEmpty else { throw WorkspaceError.missingTitle }
        var next = archive
        guard let index = next.workspaces.firstIndex(where: { $0.id == id }) else { throw WorkspaceError.missingSpace }
        next.workspaces[index].name = title
        try commit(next)
    }

    // 永久删除已回收的记录及其依赖，并清理其他笔记中的失效关联。
    func purgeTrash(_ id: UUID? = nil) throws {
        try edit { space in
            var purged = Set(space.entries.filter { $0.deletedAt != nil && (id == nil || $0.id == id) }.map(\.id))
            var count = 0
            while count != purged.count {
                count = purged.count
                for record in space.entries where record.deletedAt != nil {
                    if [record.parentID, record.requirementID].compactMap({ $0 }).contains(where: purged.contains) {
                        purged.insert(record.id)
                    }
                }
            }
            space.entries.removeAll { purged.contains($0.id) }
            for index in space.entries.indices {
                space.entries[index].linkedIDs = space.entries[index].linkedIDs?.filter { !purged.contains($0) }
            }
        }
    }
}

// 导出与关联笔记在同一次事务中保存，项目的原有笔记不会被覆盖。
extension WorkspaceStore {
    func exportProjectToNote(_ projectID: UUID) throws -> Entry {
        var exported: Entry?
        try edit { space in
            let live = space.entries.filter { $0.deletedAt == nil }
            guard let project = live.first(where: { $0.id == projectID && $0.kind == .project })
            else { throw WorkspaceError.invalidParent }
            let requirements = live.filter { $0.parentID == projectID && $0.kind == .requirement }
            let tasks = live.filter { $0.parentID == projectID && $0.kind == .task }
            var lines = ["# \(project.title)", ""]

            // 小节和未分组任务保持桌面导出的层级与顺序。
            func appendSection(_ title: String, _ description: String, _ sectionTasks: [Entry]) {
                lines += ["## \(title)", "", description.isEmpty ? "描述" : description, ""]
                for task in sectionTasks {
                    lines.append(task.title)
                    if !task.body.isEmpty { lines.append(task.body) }
                    lines.append("")
                }
            }
            for requirement in requirements {
                appendSection(requirement.title, requirement.body, tasks.filter { $0.requirementID == requirement.id })
            }
            let known = Set(requirements.map(\.id))
            let direct = tasks.filter { $0.requirementID.map { !known.contains($0) } ?? true }
            if !direct.isEmpty { appendSection("未归属需求", "", direct) }
            let existing = Set(live.filter { $0.kind == .note && $0.parentID == nil }.map(\.title))
            var title = project.title
            var suffix = 2
            while existing.contains(title) {
                title = "\(project.title)（\(suffix)）"
                suffix += 1
            }
            let note = Entry(kind: .note, title: title,
                             body: lines.joined(separator: "\n").trimmingCharacters(in: .newlines) + "\n",
                             linkedIDs: [projectID])
            space.entries.append(note)
            exported = note
        }
        guard let exported else { throw WorkspaceError.invalidParent }
        return exported
    }
}

// 邮箱服务器配置保存在当前空间，系统 Mail 管理认证和发送凭据。
struct MailProfile: Codable, Identifiable {
    var id = UUID()
    var address = ""
    var username = ""
    var imapHost = ""
    var imapPort = 993
    var smtpHost = ""
    var smtpPort = 587
}

extension WorkspaceStore {
    func saveMailProfile(_ profile: MailProfile) throws {
        var value = profile
        value.address = value.address.trimmingCharacters(in: .whitespacesAndNewlines)
        value.username = value.username.trimmingCharacters(in: .whitespacesAndNewlines)
        value.imapHost = value.imapHost.trimmingCharacters(in: .whitespacesAndNewlines)
        value.smtpHost = value.smtpHost.trimmingCharacters(in: .whitespacesAndNewlines)
        if value.username.isEmpty { value.username = value.address }
        let parts = value.address.split(separator: "@", omittingEmptySubsequences: false)
        guard parts.count == 2, parts.allSatisfy({ !$0.isEmpty }), !value.address.contains(where: \.isWhitespace),
              [value.imapHost, value.smtpHost].allSatisfy({ !$0.isEmpty && !$0.contains(where: \.isWhitespace) }),
              (1...65535).contains(value.imapPort), (1...65535).contains(value.smtpPort)
        else { throw WorkspaceError.invalidMailProfile }
        try edit { space in
            var profiles = space.mailProfiles ?? []
            if let index = profiles.firstIndex(where: { $0.id == value.id }) { profiles[index] = value }
            else { profiles.append(value) }
            space.mailProfiles = profiles
        }
    }

    func deleteMailProfile(_ id: UUID) throws {
        try edit { $0.mailProfiles?.removeAll { $0.id == id } }
    }

    // 移除和切换当前空间在同一笔写入中完成，并保留独立恢复入口。
    func deleteSpace(_ id: UUID) throws {
        var next = archive
        guard let index = next.workspaces.firstIndex(where: { $0.id == id }) else { throw WorkspaceError.missingSpace }
        guard next.workspaces.count > 1 else { throw WorkspaceError.lastSpace }
        let removed = next.workspaces.remove(at: index)
        next.removedSpaces = (next.removedSpaces ?? []) + [removed]
        if next.activeID == id { next.activeID = next.workspaces[0].id }
        try commit(next)
    }

    func restoreSpace(_ id: UUID) throws {
        var next = archive
        guard let index = next.removedSpaces?.firstIndex(where: { $0.id == id }),
              let restored = next.removedSpaces?.remove(at: index) else { throw WorkspaceError.missingSpace }
        next.workspaces.append(restored)
        try commit(next)
    }

    // 查找文件位于哪一级目录，供搜索和关联笔记展示位置。
    func breadcrumb(for item: Entry) -> [String] {
        var result: [String] = []
        var seen = Set([item.id])
        var parent = item.parentID
        while let id = parent, seen.insert(id).inserted, let record = entry(id) {
            result.insert(record.title, at: 0)
            parent = record.parentID
        }
        return result
    }
}

// 同步记录和本地存储分离，邮箱、插件、绘图及附件不进入首版同步范围。
struct WorkspaceSyncRecord: Codable, Equatable {
    let id: String
    let kind: String
    let deleted: Bool
    let fields: [String: String]
}

extension WorkspaceStore {
    // 手动排序按业务类型及所属项目独立保存。
    private static let orderedKinds: Set<EntryKind> = [.project, .requirement, .task]
    private static func orderGroup(_ kind: EntryKind, _ parent: UUID?) -> String {
        kind.rawValue + ":" + (parent?.uuidString ?? "")
    }

    private static let syncedKinds: Set<EntryKind> = [.project, .requirement, .task, .folder, .note]

    // 把永久删除和取消关联转换为墓碑，旧设备重连时不会把记录复活。
    func syncRecords(spaceID: UUID, base: [WorkspaceSyncRecord]) throws -> [WorkspaceSyncRecord] {
        guard let space = archive.workspaces.first(where: { $0.id == spaceID }) else { throw WorkspaceError.missingSpace }
        var records: [WorkspaceSyncRecord] = []
        var positions: [String: Int] = [:]
        let priorRecords = Dictionary(uniqueKeysWithValues: base.map { ($0.id, $0) })
        for item in space.entries where Self.syncedKinds.contains(item.kind) {
            let id = item.id.uuidString.lowercased()
            var fields = [
                "title": item.title,
                "body": item.body,
                "status": Self.statusKey(item.status, kind: item.kind),
                "priority": Self.priorityKey(item.priority),
            ]
            if Self.orderedKinds.contains(item.kind) {
                if let value = item.color { fields["color"] = value.uppercased() }
                else if priorRecords[id]?.fields["color"] != nil { fields["color"] = "" }
            }
            if item.deletedAt == nil && Self.orderedKinds.contains(item.kind) {
                let group = Self.orderGroup(item.kind, item.parentID)
                let rank = positions[group, default: 0] + 1
                positions[group] = rank
                fields["sortOrder"] = String(rank)
            }
            fields["parentID"] = item.parentID?.uuidString.lowercased()
            fields["requirementID"] = item.requirementID?.uuidString.lowercased()
            fields["start"] = Self.syncDay(item.start)
            fields["due"] = Self.syncDay(item.due)
            fields["completed"] = Self.syncDay(item.completedAt)
            // 软删除与已清理的记录同时使用共同基线生成墓碑。
            let portableFields = item.deletedAt == nil ? fields : (priorRecords[id]?.fields ?? fields)
            records.append(.init(id: id, kind: item.kind.rawValue, deleted: item.deletedAt != nil, fields: portableFields))
            if item.kind == .note {
                for target in Set(item.linkedIDs ?? []) {
                    guard let entity = space.entries.first(where: { $0.id == target }),
                          Self.orderedKinds.contains(entity.kind) else { continue }
                    let targetID = target.uuidString.lowercased()
                    let linkID = "link-\(id)-\(targetID)"
                    let suspended = item.deletedAt != nil || entity.deletedAt != nil
                    guard !suspended || priorRecords[linkID] != nil else { continue }
                    var linkFields = ["noteID": id, "targetID": targetID]
                    if suspended { linkFields["suspended"] = "1" }
                    records.append(.init(id: linkID, kind: "link", deleted: suspended, fields: linkFields))
                }
            }
        }
        let currentIDs = Set(records.map(\.id))
        let liveIDs = Set(records.filter { !$0.deleted }.map(\.id))
        records += base.filter { !currentIDs.contains($0.id) }.map { record in
            var fields = record.fields
            if record.kind == "link", fields["suspended"] == "1",
               let noteID = fields["noteID"], let targetID = fields["targetID"],
               liveIDs.contains(noteID), liveIDs.contains(targetID) {
                fields.removeValue(forKey: "suspended")
            }
            return WorkspaceSyncRecord(id: record.id, kind: record.kind, deleted: true, fields: fields)
        }
        return records.sorted { $0.id < $1.id }
    }

    // 等待网络期间可能发生编辑或空间切换。只对拍摄快照时的目标空间提交，
    // 内容有变化时整批拒绝并交给下一轮同步重算。
    func applySyncRecords(spaceID: UUID, expected: [WorkspaceSyncRecord], base: [WorkspaceSyncRecord],
                          merged: [WorkspaceSyncRecord]) throws {
        guard try syncRecords(spaceID: spaceID, base: base) == expected else { throw SyncWorkspaceError.changed }
        guard Set(merged.map(\.id)).count == merged.count else { throw SyncWorkspaceError.invalid }
        var next = archive
        guard let index = next.workspaces.firstIndex(where: { $0.id == spaceID }) else { throw WorkspaceError.missingSpace }
        let original = next.workspaces[index].entries
        let byID = Dictionary(uniqueKeysWithValues: original.map { ($0.id, $0) })
        var updated: [Entry] = []

        let rank = Dictionary(uniqueKeysWithValues: original.enumerated().map { ($0.element.id.uuidString.lowercased(), $0.offset) })
        let entities = merged.filter { $0.kind != "link" }.sorted {
            let lhs = rank[$0.id] ?? Int.max
            let rhs = rank[$1.id] ?? Int.max
            return lhs == rhs ? $0.id < $1.id : lhs < rhs
        }
        var incomingPositions: [UUID: Int] = [:]
        for record in entities {
            guard let kind = EntryKind(rawValue: record.kind), Self.syncedKinds.contains(kind),
                  let id = UUID(uuidString: record.id), id.uuidString.lowercased() == record.id else { throw SyncWorkspaceError.invalid }
            if record.deleted && byID[id] == nil { continue }
            guard let title = record.fields["title"], !title.isEmpty,
                  let body = record.fields["body"] else { throw SyncWorkspaceError.invalid }
            var item = byID[id] ?? Entry(id: id, kind: kind)
            guard item.kind == kind else { throw SyncWorkspaceError.invalid }
            item.title = title
            item.body = body
            item.parentID = try Self.syncUUID(record.fields["parentID"])
            item.requirementID = try Self.syncUUID(record.fields["requirementID"])
            item.status = Self.statusLabel(record.fields["status"], kind: kind)
            item.priority = Self.priorityLabel(record.fields["priority"])
            if let color = record.fields["color"], Self.orderedKinds.contains(kind) {
                item.color = color.isEmpty ? nil : color.uppercased()
            }
            item.start = try Self.parseSyncDay(record.fields["start"], retaining: item.start)
            item.due = try Self.parseSyncDay(record.fields["due"], retaining: item.due)
            item.completedAt = try Self.parseSyncDay(record.fields["completed"], retaining: item.completedAt)
            item.deletedAt = record.deleted ? (item.deletedAt ?? Date()) : nil
            if let order = record.fields["sortOrder"] {
                guard let position = Int(order), (1...999_999_999).contains(position), String(position) == order
                    else { throw SyncWorkspaceError.invalid }
                incomingPositions[id] = position
            }
            if item != byID[id] { item.updatedAt = Date() }
            updated.append(item)
        }

        // 只替换同组记录占用的槽位。缺少顺序的旧仓库继续沿用本地视图顺序。
        let groups = Dictionary(grouping: updated.indices.filter {
            updated[$0].deletedAt == nil && Self.orderedKinds.contains(updated[$0].kind)
        }) { Self.orderGroup(updated[$0].kind, updated[$0].parentID) }
        for slots in groups.values {
            guard slots.allSatisfy({ incomingPositions[updated[$0].id] != nil }) else { continue }
            let sorted = slots.map { updated[$0] }.sorted {
                let lhs = incomingPositions[$0.id, default: 0]
                let rhs = incomingPositions[$1.id, default: 0]
                return lhs == rhs ? $0.id.uuidString < $1.id.uuidString : lhs < rhs
            }
            for (slot, item) in zip(slots, sorted) { updated[slot] = item }
        }

        // 保留所有本地专属记录，即使它们与被同步的笔记同目录。
        updated += original.filter { !Self.syncedKinds.contains($0.kind) }
        let all = Dictionary(uniqueKeysWithValues: updated.indices.map { (updated[$0].id, $0) })
        for record in merged where record.kind == "link" {
            guard let note = try Self.syncUUID(record.fields["noteID"]), let target = try Self.syncUUID(record.fields["targetID"]),
                  record.id == "link-\(note.uuidString.lowercased())-\(target.uuidString.lowercased())" else {
                throw SyncWorkspaceError.invalid
            }
            guard let sourceIndex = all[note], updated[sourceIndex].kind == .note else {
                if record.deleted { continue }
                throw SyncWorkspaceError.invalid
            }
            let old = Set(updated[sourceIndex].linkedIDs ?? [])
            var links = old
            if record.deleted && record.fields["suspended"] != "1" { links.remove(target) }
            else if let targetIndex = all[target], Self.orderedKinds.contains(updated[targetIndex].kind),
                    record.deleted || (updated[sourceIndex].deletedAt == nil && updated[targetIndex].deletedAt == nil) {
                links.insert(target)
            } else if !record.deleted { throw SyncWorkspaceError.invalid }
            if old != links {
                updated[sourceIndex].linkedIDs = links.sorted { $0.uuidString < $1.uuidString }
                updated[sourceIndex].updatedAt = Date()
            }
        }
        try Self.validateSyncRelations(updated)
        next.workspaces[index].entries = updated
        // 远端应用本身不应触发新的本机编辑上传。
        try commit(next, notifyLocalEdit: false)
    }

    private static func validateSyncRelations(_ entries: [Entry]) throws {
        let live = Dictionary(uniqueKeysWithValues: entries.filter { $0.deletedAt == nil }.map { ($0.id, $0) })
        for item in live.values where syncedKinds.contains(item.kind) {
            if [.requirement, .task].contains(item.kind) {
                guard let parent = item.parentID, live[parent]?.kind == .project else { throw SyncWorkspaceError.invalid }
                if let requirement = item.requirementID {
                    guard item.kind == .task, live[requirement]?.kind == .requirement,
                          live[requirement]?.parentID == parent else { throw SyncWorkspaceError.invalid }
                }
            } else if [.folder, .note].contains(item.kind) {
                var visited = Set([item.id])
                var parent = item.parentID
                while let id = parent {
                    guard visited.insert(id).inserted, let folder = live[id], folder.kind == .folder else {
                        throw SyncWorkspaceError.invalid
                    }
                    parent = folder.parentID
                }
            }
        }
    }

    private static func syncUUID(_ value: String?) throws -> UUID? {
        guard let value else { return nil }
        guard let id = UUID(uuidString: value) else { throw SyncWorkspaceError.invalid }
        return id
    }

    // 日期是本地日历日，避免 UTC 转换导致跨时区显示前一天。
    private static func syncDay(_ date: Date?) -> String? {
        guard let date else { return nil }
        return dayFormatter().string(from: date)
    }

    private static func parseSyncDay(_ value: String?, retaining date: Date?) throws -> Date? {
        guard let value else { return nil }
        if syncDay(date) == value { return date }
        let formatter = dayFormatter()
        guard let parsed = formatter.date(from: value), formatter.string(from: parsed) == value else {
            throw SyncWorkspaceError.invalid
        }
        return parsed
    }

    private static func dayFormatter() -> DateFormatter {
        let format = DateFormatter()
        format.calendar = Calendar(identifier: .gregorian)
        format.locale = Locale(identifier: "en_US_POSIX")
        format.dateFormat = "yyyy-MM-dd"
        return format
    }

    private static func statuses(_ kind: EntryKind) -> [String] {
        switch kind {
        case .project: return ["active", "paused", "done", "archived"]
        case .requirement: return ["todo", "doing", "done", "archived"]
        case .task: return ["todo", "doing", "done", "cancelled"]
        default: return []
        }
    }

    private static func statusKey(_ value: String, kind: EntryKind) -> String {
        guard let index = kind.statuses.firstIndex(of: value) else { return statuses(kind).first ?? "" }
        return statuses(kind)[index]
    }

    private static func statusLabel(_ value: String?, kind: EntryKind) -> String {
        guard let value, let index = statuses(kind).firstIndex(of: value) else { return kind.statuses.first ?? "" }
        return kind.statuses[index]
    }

    private static let priorities = ["low", "normal", "high", "urgent"]
    private static let priorityLabels = ["低", "普通", "高", "紧急"]

    private static func priorityKey(_ value: String) -> String {
        priorities[priorityLabels.firstIndex(of: value) ?? 1]
    }

    private static func priorityLabel(_ value: String?) -> String {
        priorityLabels[priorities.firstIndex(of: value ?? "") ?? 1]
    }
}

enum SyncWorkspaceError: LocalizedError {
    case invalid, changed
    var errorDescription: String? {
        switch self {
        case .invalid: return "同步记录或关联格式无效。"
        case .changed: return "同步期间空间内容发生变化，请稍后重试。"
        }
    }
}
