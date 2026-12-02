import CryptoKit
import Foundation

// 与 Node 测试共用隔离目录。每个文件用内容摘要模拟 Git 文件版本。
private struct FixtureRepository: MobileSyncRepository {
    let folder: URL
    let loseResponse: Bool

    struct LostResponse: Error {}

    func privateBranch() async throws -> String { "main" }

    func read(_ name: String, branch: String) async throws -> (data: Data, revision: String)? {
        let file = folder.appendingPathComponent(name)
        guard FileManager.default.fileExists(atPath: file.path) else { return nil }
        let bytes = try Data(contentsOf: file)
        return (bytes, SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined())
    }

    func write(_ name: String, branch: String, bytes: Data, revision: String?) async throws -> Bool {
        guard try await read(name, branch: branch)?.revision == revision else { return false }
        try bytes.write(to: folder.appendingPathComponent(name), options: .atomic)
        if loseResponse && name == "index.bin" { throw LostResponse() }
        return true
    }
}

@main
struct SyncSessionChecks {
    private struct Request: Decodable {
        let folder: String
        let key: String
        let spaceID: String
        let base: [WorkspaceSyncRecord]
        let local: [WorkspaceSyncRecord]
        let loseResponse: Bool
        let target: String?
        let previous: String?
        let choices: [MobileSyncChoice]?
        let workspaceFile: String?
        let noteEdit: NoteEdit?
        let trashNote: UUID?
    }

    // 可选择真正的 iPhone 工作区存储，跨进程读取与编辑已同步笔记。
    private struct NoteEdit: Decodable {
        let id: UUID
        let body: String
    }

    private struct WorkspaceResult: Decodable {
        let records: [WorkspaceSyncRecord]
        let conflicts: [MobileSyncConflict]
    }

    @MainActor
    static func main() async throws {
        let request = try JSONDecoder().decode(Request.self, from: FileHandle.standardInput.readDataToEndOfFile())
        let repository = FixtureRepository(folder: URL(fileURLWithPath: request.folder), loseResponse: request.loseResponse)
        if let target = request.target {
            let verified = try await MobileSyncSession.verifyPublication(repository: repository, branch: "main",
                key: request.key, spaceID: request.spaceID, target: target, previous: request.previous)
            print(verified)
            return
        }
        let encoder = JSONEncoder()
        let store = request.workspaceFile.map { WorkspaceStore(file: URL(fileURLWithPath: $0)) }
        if let id = request.trashNote, let store { try store.trash(id) }
        if let edit = request.noteEdit, let store {
            guard var entry = store.entry(edit.id), entry.kind == .note else { throw WorkspaceError.missingSpace }
            entry.body = edit.body
            try store.save(entry)
        }
        let local: [WorkspaceSyncRecord]
        if let store { local = try store.syncRecords(spaceID: store.archive.activeID, base: request.base) }
        else { local = request.local }
        do {
            let result = try await MobileSyncSession.reconcile(repository: repository, recoveryKey: request.key,
                spaceID: request.spaceID, base: encoder.encode(request.base), local: encoder.encode(local),
                choices: encoder.encode(request.choices ?? [])) { publication in
                guard let publication else { return }
                // Keep the durable intent fixture separate from repository object files.
                let intent: [String: String] = ["target": publication.head, "previous": publication.parent ?? ""]
                try encoder.encode(intent).write(to: repository.folder.appendingPathComponent("test-intent.json"), options: .atomic)
            }
            if let store {
                let decoded = try JSONDecoder().decode(WorkspaceResult.self, from: result)
                if decoded.conflicts.isEmpty && decoded.records != local {
                    try store.applySyncRecords(spaceID: store.archive.activeID, expected: local,
                                              base: request.base, merged: decoded.records)
                }
            }
            print(String(decoding: result, as: UTF8.self))
        } catch is FixtureRepository.LostResponse {
            print("response-lost")
        } catch LocalSyncMerge.Failure.invalidWorkspace(let detail) {
            print(detail)
        }
    }
}
