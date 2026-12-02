import Foundation

// 独立运行真实存储层测试，不打开现有桌面或手机的数据目录。
@main
struct WorkspaceChecks {
    @MainActor
    static func main() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("workspace.json")
        let store = WorkspaceStore(file: file)
        let project = Entry(kind: .project, title: "项目", status: "进行中")
        try store.save(project)
        let requirement = Entry(kind: .requirement, title: "需求", parentID: project.id, status: "待办")
        try store.save(requirement)
        let task = Entry(kind: .task, title: "任务", parentID: project.id, requirementID: requirement.id, status: "待办")
        try store.save(task)
        let folder = Entry(kind: .folder, title: "目录")
        try store.save(folder)
        let note = Entry(kind: .note, title: "笔记", body: "# 标题", parentID: folder.id)
        try store.save(note)

        try store.trash(project.id)
        precondition(store.entry(task.id) == nil)
        try store.restore(project.id)
        precondition(store.entry(task.id)?.title == "任务")
        try store.trash(requirement.id)
        precondition(store.entry(task.id) == nil)
        try store.restore(requirement.id)
        precondition(store.entry(task.id)?.requirementID == requirement.id)
        precondition(WorkspaceStore(file: file).entry(note.id)?.body == "# 标题")

        let invalid = Entry(kind: .task, title: "无项目")
        do {
            try store.save(invalid)
            preconditionFailure("不应接受缺少所属项目的任务")
        } catch WorkspaceError.invalidParent {}

        let invalidDates = Entry(kind: .project, title: "日期错误", start: .now, due: .now.addingTimeInterval(-172800))
        do {
            try store.save(invalidDates)
            preconditionFailure("不应接受倒序的日期")
        } catch WorkspaceError.invalidDates {}

        let backup = try store.backup()
        let originalID = store.archive.activeID
        try store.createSpace("第二个空间")
        precondition(store.entries([.project]).isEmpty)
        try store.importBackup(backup)
        precondition(store.archive.activeID != originalID)
        precondition(store.entry(task.id)?.title == "任务")
        precondition(store.archive.workspaces.first { $0.id == originalID }?.entries.count == 5)
        // 验证桌面兼容的批量分隔符、关联去重与永久删除级联。
        try store.createBatch(projectID: project.id, text: "发布：检查、归档")
        let batch = store.entries([.requirement]).first { $0.title == "发布" }!
        let tasks = store.entries([.task]).filter { $0.requirementID == batch.id }
        precondition(tasks.count == 2)
        try store.moveEntry(tasks[1].id, offset: -1)
        precondition(store.entries([.task]).first { $0.requirementID == batch.id }?.id == tasks[1].id)
        try store.setNoteLink(noteID: note.id, targetID: tasks[0].id, linked: true)
        try store.setNoteLink(noteID: note.id, targetID: tasks[0].id, linked: true)
        precondition(store.entry(note.id)?.linkedIDs == [tasks[0].id])
        try store.trash(batch.id)
        try store.purgeTrash(batch.id)
        precondition(store.active?.entries.contains { $0.id == tasks[0].id } == false)
        precondition(store.entry(note.id)?.linkedIDs?.isEmpty == true)
        try store.renameSpace(store.archive.activeID, name: "归档测试")
        precondition(store.active?.name == "归档测试")
        // 项目导出保留需求分组、未分组任务和原有笔记。
        let direct = Entry(kind: .task, title: "未分组任务", parentID: project.id, status: "待办")
        try store.save(direct)
        let exported = try store.exportProjectToNote(project.id)
        precondition(exported.body.contains("## 需求"))
        precondition(exported.body.contains("## 未归属需求"))
        precondition(exported.body.contains("未分组任务"))
        precondition(exported.linkedIDs == [project.id])
        let secondExport = try store.exportProjectToNote(project.id)
        precondition(secondExport.id != exported.id && secondExport.title != exported.title)
        precondition(store.entry(exported.id)?.body == exported.body)
        // 邮箱参数与移除空间都应可随重启和备份保留。
        let active = store.archive.activeID
        let account = MailProfile(address: "test@example.test", imapHost: "imap.example.test", smtpHost: "smtp.example.test")
        try store.saveMailProfile(account)
        precondition(store.active?.mailProfiles?.first?.username == account.address)
        do {
            try store.saveMailProfile(MailProfile(address: "@test@example.test", imapHost: "imap.example.test", smtpHost: "smtp.example.test"))
            preconditionFailure("错误地址不应保存")
        } catch WorkspaceError.invalidMailProfile {}
        try store.deleteSpace(active)
        precondition(store.archive.activeID != active)
        precondition(WorkspaceStore(file: file).archive.removedSpaces?.first?.id == active)
        try store.restoreSpace(active)
        try store.selectSpace(active)
        precondition(store.active?.mailProfiles?.first?.id == account.id)
        precondition(store.breadcrumb(for: note) == ["目录"])
        // 模拟远端改任务，再验证同步期间的本地新编辑受到保护。
        let syncBase = try store.syncRecords(spaceID: active, base: [])
        let syncedTask = try store.syncRecords(spaceID: active, base: []).first { $0.id == task.id.uuidString.lowercased() }!
        let nextRecords = syncBase.map {
            $0.id == syncedTask.id ? WorkspaceSyncRecord(id: $0.id, kind: $0.kind, deleted: false,
                fields: $0.fields.merging(["title": "电脑修改"]) { _, new in new }) : $0
        }
        try store.applySyncRecords(spaceID: active, expected: syncBase, base: syncBase, merged: nextRecords)
        precondition(store.entry(task.id)?.title == "电脑修改")
        do {
            try store.applySyncRecords(spaceID: active, expected: syncBase, base: syncBase, merged: nextRecords)
            preconditionFailure("旧快照不应覆盖新编辑")
        } catch SyncWorkspaceError.changed {}
        let after = try store.syncRecords(spaceID: active, base: nextRecords)
        precondition(after.first { $0.id == syncedTask.id }?.fields["title"] == "电脑修改")
        precondition(store.active?.mailProfiles?.first?.id == account.id)
        // 远端交换任务顺序，移动端写回后再次导出的排序一致。
        let ordered = store.entries([.task]).filter { $0.parentID == project.id }
        precondition(ordered.count >= 2)
        let firstID = ordered[0].id.uuidString.lowercased()
        let secondID = ordered[1].id.uuidString.lowercased()
        let reordered = after.map { row in
            let rank = row.id == firstID ? "2" : row.id == secondID ? "1" : nil
            guard let rank else { return row }
            return WorkspaceSyncRecord(id: row.id, kind: row.kind, deleted: row.deleted,
                                       fields: row.fields.merging(["sortOrder": rank]) { _, next in next })
        }
        try store.applySyncRecords(spaceID: active, expected: after, base: after, merged: reordered)
        let updatedOrder = store.entries([.task]).filter { $0.parentID == project.id }
        precondition(updatedOrder.prefix(2).map(\.id) == [ordered[1].id, ordered[0].id])
        // 桌面颜色可写入手机并重新导出，手机清除后发送明确空值。
        let priorColor = try store.syncRecords(spaceID: active, base: reordered)
        let colored = priorColor.map { row in
            row.id == firstID ? WorkspaceSyncRecord(id: row.id, kind: row.kind, deleted: row.deleted,
                fields: row.fields.merging(["color": "#8CC9A1"]) { _, next in next }) : row
        }
        try store.applySyncRecords(spaceID: active, expected: priorColor, base: priorColor, merged: colored)
        var coloredEntry = store.entry(ordered[0].id)!
        precondition(coloredEntry.color == "#8CC9A1")
        coloredEntry.color = nil
        try store.save(coloredEntry)
        let clearedColor = try store.syncRecords(spaceID: active, base: colored)
        precondition(clearedColor.first { $0.id == firstID }?.fields["color"] == "")
        // 文件名排序独立于保存时间。快速完成保留任务原有计划日期。
        let names = ["10 总结", "02 跟进", "01 计划"]
        for name in names { try store.save(Entry(kind: .note, title: name)) }
        let sortedNames = store.notesByFilename().map(\.title).filter { names.contains($0) }
        precondition(sortedNames == ["01 计划", "02 跟进", "10 总结"])
        let future = Date.now.addingTimeInterval(7 * 86_400)
        let planned = Entry(kind: .task, title: "计划任务", parentID: project.id, status: "待办", start: future)
        try store.save(planned)
        try store.setTaskStatus(planned.id, to: "完成")
        let completed = WorkspaceStore(file: file).entry(planned.id)
        precondition(completed?.status == "完成" && completed?.completedAt != nil && completed?.start == future)
        try store.setTaskStatus(planned.id, to: "待办")
        precondition(store.entry(planned.id)?.completedAt == nil)
        print("本地存储检查通过：重新打开、父子回收恢复、项目与日期校验、空间隔离、备份导入。")
    }
}
