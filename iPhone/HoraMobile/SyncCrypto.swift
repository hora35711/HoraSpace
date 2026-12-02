import CryptoKit
import Foundation
import Security
import Combine
import Network

// 与桌面共享密钥、认证上下文和 AES-GCM 组合格式。
enum SyncCrypto {
    enum Failure: Error { case invalidKey, invalidID, randomGeneration, invalidEnvelope }
    private static let prefix = "HORA1-"

    static func newRecoveryKey() throws -> String {
        var bytes = Data(count: 32)
        let status = bytes.withUnsafeMutableBytes { buffer -> OSStatus in
            guard let address = buffer.baseAddress else { return errSecAllocate }
            return SecRandomCopyBytes(kSecRandomDefault, buffer.count, address)
        }
        guard status == errSecSuccess else { throw Failure.randomGeneration }
        return prefix + encode(bytes)
    }

    static func seal(_ data: Data, recoveryKey: String, spaceID: String, objectID: String) throws -> Data {
        let box = try AES.GCM.seal(data, using: key(recoveryKey), authenticating: context(spaceID, objectID))
        guard let combined = box.combined else { throw Failure.invalidEnvelope }
        return combined
    }

    static func open(_ data: Data, recoveryKey: String, spaceID: String, objectID: String) throws -> Data {
        let box = try AES.GCM.SealedBox(combined: data)
        return try AES.GCM.open(box, using: key(recoveryKey), authenticating: context(spaceID, objectID))
    }

    private static func encode(_ value: Data) -> String {
        value.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    private static func key(_ value: String) throws -> SymmetricKey {
        guard value.hasPrefix(prefix) else { throw Failure.invalidKey }
        let encoded = String(value.dropFirst(prefix.count))
        guard encoded.count == 43,
              let bytes = Data(base64Encoded: encoded.replacingOccurrences(of: "-", with: "+")
                .replacingOccurrences(of: "_", with: "/") + "="),
              bytes.count == 32, encode(bytes) == encoded else { throw Failure.invalidKey }
        return SymmetricKey(data: bytes)
    }

    private static func context(_ spaceID: String, _ objectID: String) throws -> Data {
        guard [spaceID, objectID].allSatisfy({
            !$0.isEmpty && $0.utf8.count <= 128 && !$0.utf8.contains(where: {
                !((48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95)
            })
        }) else { throw Failure.invalidID }
        return Data("hora-sync:v1:\(spaceID):\(objectID)".utf8)
    }
}

// JavaScriptCore 只运行应用内置合并规则。笔记和项目内容作为参数传入。
import JavaScriptCore

enum LocalSyncMerge {
    enum Failure: LocalizedError {
        case missingProtocol, failed, invalidWorkspace(String)

        var errorDescription: String? {
            switch self {
            case .missingProtocol: return "无法加载同步协议。"
            case .failed: return "同步记录格式无效。"
            case .invalidWorkspace(let detail): return detail
            }
        }
    }
    static func merge(base: Data, local: Data, remote: Data, choices: Data = Data("[]".utf8), bundle: Bundle = .main) throws -> Data {
        guard let file = bundle.url(forResource: "protocol", withExtension: "cjs"),
              let context = JSContext() else { throw Failure.missingProtocol }
        context.evaluateScript(try String(contentsOf: file, encoding: .utf8))
        let bridge = context.evaluateScript("""
        (function (base, local, remote, choices) {
            const result = horaSyncProtocol.merge(JSON.parse(base), JSON.parse(local), JSON.parse(remote));
            const merged = horaSyncProtocol.resolve(result, JSON.parse(choices));
            return JSON.stringify({ ...merged, validationError: merged.conflicts.length ? "" : horaSyncProtocol.validateWorkspace(merged.records) });
        })
        """)
        let values = [base, local, remote, choices].map { String(decoding: $0, as: UTF8.self) }
        guard let result = bridge?.call(withArguments: values), !result.isUndefined,
              context.exception == nil, let text = result.toString() else { throw Failure.failed }
        let data = Data(text.utf8)
        let validation = try JSONDecoder().decode(Validation.self, from: data)
        if !validation.validationError.isEmpty { throw Failure.invalidWorkspace(validation.validationError) }
        return data
    }

    // 共享协议额外返回校验结果，不改变同步记录的结构。
    private struct Validation: Decodable { let validationError: String }
}

// 同步会话只依赖仓库读写能力，可用隔离的仓库验证跨端格式与恢复。
protocol MobileSyncRepository {
    func privateBranch() async throws -> String
    func read(_ name: String, branch: String) async throws -> (data: Data, revision: String)?
    func write(_ name: String, branch: String, bytes: Data, revision: String?) async throws -> Bool
    func readOriginalObject(revision: String) async throws -> Data?
}

// 仅在首选读取的字节校验失败时，向支持该操作的平台请求原始对象。
extension MobileSyncRepository {
    func readOriginalObject(revision: String) async throws -> Data? { nil }
}

// 读取和提交 GitHub 或 Gitee 私有仓库文件。保持与桌面端相同的路径及并发规则。
struct SyncGitRepository: MobileSyncRepository {
    enum Failure: LocalizedError {
        case invalidRepository, invalidResponse, repositoryNotPrivate, repositoryUninitialized, recordTooLarge, status(Int)
        case branchChanged(expected: String, actual: String), indexMissing, objectMissing(String), objectDamaged(String), objectWriteRejected
        case fileResponseInvalid

        // 避免把端点或服务返回中的凭据带进用户界面。
        var errorDescription: String? {
            switch self {
            case .invalidRepository: return "请输入 GitHub 或 Gitee 的私有仓库 HTTPS 地址及令牌。"
            case .invalidResponse: return "仓库同步索引或记录格式无效，请确认两端都已更新。"
            case .branchChanged(let expected, let actual):
                return "仓库默认分支从「\(expected)」变成了「\(actual)」。请在仓库设置中恢复原默认分支后重试。"
            case .indexMissing: return "当前分支找不到原来的同步索引。请核对仓库和分支，保留现有同步配置。"
            case .objectMissing(let name): return "仓库缺少同步文件 \(name)。请确认桌面已成功同步。"
            case .objectDamaged(let name): return "仓库同步文件 \(name) 的校验失败，已停止这次同步。"
            case .objectWriteRejected: return "仓库拒绝写入同步文件，请检查访问令牌的写入权限和分支保护。"
            case .fileResponseInvalid: return "仓库返回的同步文件内容格式无效。"
            case .repositoryNotPrivate: return "请选择私有仓库。"
            case .repositoryUninitialized: return "仓库还没有可用的默认分支。请在仓库网页提交一个 README.md 后重试。"
            case .recordTooLarge: return "单条记录超过 8 MB 同步上限，请拆分内容后重试。"
            case .status(401), .status(403), .status(404): return "仓库无法访问，请检查地址和令牌的读写权限。"
            case .status(409): return "仓库尚未初始化或正在更新，请检查 README 后重试。"
            case .status(let code): return "仓库同步失败（\(code)）。"
            }
        }
    }

    private let base: URL
    private let token: String
    private let isGitee: Bool
    private let configuration: URLSessionConfiguration

    // 可在测试中注入 URLProtocol，生产始终用临时会话且跳过本地 HTTP 缓存。
    init(repository: String, token: String, configuration: URLSessionConfiguration = .ephemeral) throws {
        guard let url = URLComponents(string: repository), url.scheme?.lowercased() == "https", let host = url.host?.lowercased(), ["github.com", "gitee.com"].contains(host),
              url.port == nil || url.port == 443, url.user == nil, url.password == nil,
              url.query == nil, url.fragment == nil, !token.isEmpty else { throw Failure.invalidRepository }
        // 与桌面统一地址格式，避免把编码后的斜线或空路径段当作仓库地址。
        guard url.percentEncodedPath.range(of: #"^/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+/?$"#, options: .regularExpression) != nil else {
            throw Failure.invalidRepository
        }
        let parts = url.path.split(separator: "/").map(String.init)
        let name = parts[1].hasSuffix(".git") ? String(parts[1].dropLast(4)) : parts[1]
        let api = host == "gitee.com" ? "https://gitee.com/api/v5" : "https://api.github.com"
        guard !name.isEmpty, ![".", ".."].contains(name), ![".", ".."].contains(parts[0]),
              let base = URL(string: "\(api)/repos/\(parts[0])/\(name)") else {
            throw Failure.invalidRepository
        }
        self.base = base
        self.token = token
        self.isGitee = host == "gitee.com"
        self.configuration = configuration
    }

    func privateBranch() async throws -> String {
        let (data, code) = try await call(url: base)
        guard code == 200 else { throw Failure.status(code) }
        // 新仓库可暂时没有默认分支，显示可执行的初始化提示。
        guard let identity = try? JSONDecoder().decode(RepositoryIdentity.self, from: data) else { throw Failure.invalidResponse }
        guard identity.isPrivate == true else { throw Failure.repositoryNotPrivate }
        guard let branch = identity.defaultBranch, !branch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        else { throw Failure.repositoryUninitialized }
        return branch
    }

    func read(_ name: String, branch: String) async throws -> (data: Data, revision: String)? {
        let address = try branchURL(contentURL(name), branch: branch)
        let (data, code) = try await call(url: address)
        if code == 404 { return try await readGiteeObjectFromListing(name, branch: branch) }
        if code == 409 && name == "index.bin" { throw Failure.repositoryUninitialized }
        guard code == 200 else { throw Failure.status(code) }
        let decoder = JSONDecoder()
        let item: RepositoryFile
        // Gitee 可用空列表表示目标路径还不存在。
        if isGitee, let listing = try? decoder.decode([RepositoryFile].self, from: data) {
            if listing.isEmpty { return try await readGiteeObjectFromListing(name, branch: branch) }
            guard listing.count == 1, let file = listing.first, file.type == "file", file.name == name else {
                throw Failure.fileResponseInvalid
            }
            item = file
        } else {
            guard let file = try? decoder.decode(RepositoryFile.self, from: data) else { throw Failure.fileResponseInvalid }
            item = file
        }
        guard !item.sha.isEmpty else { throw Failure.fileResponseInvalid }
        return (try decodeContent(item.encoding, item.content), item.sha)
    }

    // Gitee 的单文件接口可能漏报。用同一分支的目录项和 Blob API 再查一次。
    private func readGiteeObjectFromListing(_ name: String, branch: String) async throws -> (data: Data, revision: String)? {
        guard isGitee, name != "index.bin" else { return nil }
        let directory = try contentURL(name).deletingLastPathComponent()
        let (listing, status) = try await call(url: branchURL(directory, branch: branch))
        if status == 404 { return nil }
        guard status == 200 else { throw Failure.status(status) }
        guard let files = try? JSONDecoder().decode([DirectoryFile].self, from: listing) else {
            throw Failure.fileResponseInvalid
        }
        guard let file = files.first(where: { $0.name == name && $0.type == "file" }) else { return nil }
        guard let bytes = try await readOriginalObject(revision: file.sha) else { return nil }
        return (bytes, file.sha)
    }

    // 使用平台返回的 Git Blob SHA，不接受任意下载地址，也不放宽应用层摘要校验。
    func readOriginalObject(revision: String) async throws -> Data? {
        guard isGitee, revision.range(of: #"^[a-fA-F0-9]{40}$"#, options: .regularExpression) != nil else { return nil }
        let address = base.appendingPathComponent("git").appendingPathComponent("blobs").appendingPathComponent(revision)
        let (data, code) = try await call(url: address)
        if code == 404 { return nil }
        guard code == 200 else { throw Failure.status(code) }
        guard let blob = try? JSONDecoder().decode(Blob.self, from: data) else { throw Failure.fileResponseInvalid }
        return try decodeContent(blob.encoding, blob.content)
    }

    private func branchURL(_ base: URL, branch: String) throws -> URL {
        guard var url = URLComponents(url: base, resolvingAgainstBaseURL: false) else { throw Failure.invalidResponse }
        url.queryItems = [URLQueryItem(name: "ref", value: branch)]
        // 保留分支名里的字面加号。
        url.percentEncodedQuery = url.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        guard let address = url.url else { throw Failure.invalidResponse }
        return address
    }

    private func decodeContent(_ encoding: String, _ encoded: String) throws -> Data {
        let alphabet = encoded.components(separatedBy: .whitespacesAndNewlines).joined()
        guard encoding == "base64", alphabet.utf8.count <= 1_000_000,
              let content = Data(base64Encoded: alphabet), content.base64EncodedString() == alphabet else {
            throw Failure.fileResponseInvalid
        }
        return content
    }

    // 返回 false 表示需要重新读取远端版本，并禁止强制覆盖对方提交。
    func write(_ name: String, branch: String, bytes: Data, revision: String?) async throws -> Bool {
        guard (28...750_000).contains(bytes.count) else { throw Failure.invalidResponse }
        let address = try contentURL(name)
        var body = ["branch": branch, "message": "Update encrypted Hora workspace", "content": bytes.base64EncodedString()]
        if let revision { body["sha"] = revision }
        // Gitee 新建使用 POST。更新仍携带读取时的 SHA，避免盲目覆盖。
        let method = isGitee && revision == nil ? "POST" : "PUT"
        let (_, code) = try await call(url: address, method: method, body: body)
        if code == 409 { return false }
        if (code == 422 && revision == nil) || (isGitee && (code == 400 || code == 422)) {
            let latest = try await read(name, branch: branch)
            if latest?.revision != revision { return false }
        }
        guard code == 200 || code == 201 else { throw Failure.status(code) }
        return true
    }

    private func contentURL(_ name: String) throws -> URL {
        guard name.range(of: #"^(index|[0-9a-f]{64})\.bin$"#, options: .regularExpression) != nil else {
            throw Failure.invalidResponse
        }
        return base.appendingPathComponent("contents").appendingPathComponent(".hora-sync").appendingPathComponent(name)
    }

    private func call(url: URL, method: String = "GET", body: [String: String]? = nil) async throws -> (Data, Int) {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 20)
        request.httpMethod = method
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue(isGitee ? "application/json" : "application/vnd.github+json", forHTTPHeaderField: "Accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }
        let session = URLSession(configuration: configuration, delegate: NoRedirect(), delegateQueue: nil)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw Failure.invalidResponse }
        return (data, http.statusCode)
    }

    private struct RepositoryIdentity: Decodable {
        let isPrivate: Bool?
        let defaultBranch: String?
        enum CodingKeys: String, CodingKey { case isPrivate = "private", defaultBranch = "default_branch" }
    }

    private struct DirectoryFile: Decodable {
        let type: String
        let name: String
        let sha: String
    }

    private struct Blob: Decodable {
        let encoding: String
        let content: String
    }

    private struct RepositoryFile: Decodable {
        let type: String?
        let name: String?
        let encoding: String
        let content: String
        let sha: String
    }

    // 不跟随跳转，避免令牌被转发。
    private final class NoRedirect: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }
}

// 模拟设备的工作区适配层将记录列表传入，同桌面一样先合并再提交索引。
@MainActor
enum MobileSyncSession {
    // 同一空间的多个同步周期共用内存缓存，避免反复下载未修改的记录。
    final class ObjectCache {
        private var order: [String] = []
        private var entries: [String: Data] = [:]
        private var size = 0

        func get(_ hash: String) -> Data? { entries[hash] }
        func put(_ hash: String, _ bytes: Data) {
            guard entries[hash] == nil else { return }
            order.append(hash)
            entries[hash] = bytes
            size += bytes.count
            while size > 8_000_000 || order.count > 1024 {
                if let removed = entries.removeValue(forKey: order.removeFirst()) { size -= removed.count }
            }
        }
    }

    private struct MergeResult: Decodable {
        let records: [Record]
        let conflicts: [Conflict]
    }
    private struct Conflict: Decodable { let id: String }
    private struct Record: Decodable {
        let id: String
    }

    // 大记录先写分段，再写加密清单。小记录继续沿用原格式。
    private struct RecordObjects {
        let repository: any MobileSyncRepository
        let branch: String
        let key: String
        let spaceID: String

        private static let chunkSize = 700_000
        private static let recordLimit = 8_000_000
        private static let plainObjectLimit = 750_000 - 28

        private struct Manifest: Codable {
            let format: String
            let size: Int
            let chunks: [String]
        }

        func readRecord(_ digest: String) async throws -> Data {
            let clear = try await read(digest, kind: "record")
            // 原记录必有 ID，清单必有格式标识且没有 ID。
            guard let object = try JSONSerialization.jsonObject(with: clear) as? [String: Any] else {
                throw SyncGitRepository.Failure.invalidResponse
            }
            if object["id"] != nil { return clear }
            let manifest = try JSONDecoder().decode(Manifest.self, from: clear)
            guard manifest.format == "chunks-v1", manifest.size > Self.plainObjectLimit, manifest.size <= Self.recordLimit,
                  manifest.chunks.count == (manifest.size + Self.chunkSize - 1) / Self.chunkSize,
                  Set(manifest.chunks).count == manifest.chunks.count, manifest.chunks.allSatisfy(MobileSyncSession.isDigest)
            else { throw SyncGitRepository.Failure.invalidResponse }
            var result = Data()
            for chunk in manifest.chunks {
                let bytes = try await read(chunk, kind: "record-chunk")
                guard bytes.count == min(manifest.size - result.count, Self.chunkSize) else {
                    throw SyncGitRepository.Failure.invalidResponse
                }
                result.append(bytes)
            }
            return result
        }

        func writeRecord(_ value: Data) async throws -> String {
            if value.count <= Self.plainObjectLimit { return try await write(value, kind: "record") }
            guard value.count <= Self.recordLimit else { throw SyncGitRepository.Failure.recordTooLarge }
            var chunks: [String] = []
            for offset in stride(from: 0, to: value.count, by: Self.chunkSize) {
                let bytes = value.subdata(in: offset..<min(value.count, offset + Self.chunkSize))
                chunks.append(try await write(bytes, kind: "record-chunk"))
            }
            let manifest = Manifest(format: "chunks-v1", size: value.count, chunks: chunks)
            return try await write(JSONEncoder().encode(manifest), kind: "record")
        }

        private func read(_ digest: String, kind: String) async throws -> Data {
            let name = "\(digest).bin"
            var file = try await repository.read(name, branch: branch)
            if file == nil {
                // 新提交的文件有时稍后才可读，短暂等待后重试一次。
                try await Task.sleep(nanoseconds: 300_000_000)
                file = try await repository.read(name, branch: branch)
            }
            guard let file else { throw SyncGitRepository.Failure.objectMissing(name) }
            let bytes = try await MobileSyncSession.verifiedObject(file.data, revision: file.revision,
                                                                    expected: digest, name: name, repository: repository)
            return try SyncCrypto.open(bytes, recoveryKey: key, spaceID: spaceID, objectID: kind)
        }

        private func write(_ clear: Data, kind: String) async throws -> String {
            let bytes = try SyncCrypto.seal(clear, recoveryKey: key, spaceID: spaceID, objectID: kind)
            let digest = MobileSyncSession.hash(bytes)
            guard try await repository.write("\(digest).bin", branch: branch, bytes: bytes, revision: nil) else {
                throw SyncGitRepository.Failure.objectWriteRejected
            }
            return digest
        }
    }

    // 目录和内容接口不一致时，只有原始 Blob 匹配加密索引的摘要才可继续。
    nonisolated static func verifiedObject(_ bytes: Data, revision: String, expected: String, name: String,
                                           repository: any MobileSyncRepository) async throws -> Data {
        if bytes.count <= 750_000 && hash(bytes) == expected { return bytes }
        if let original = try await repository.readOriginalObject(revision: revision),
           original.count <= 750_000 && hash(original) == expected { return original }
        throw SyncGitRepository.Failure.objectDamaged(name)
    }

    // v2 索引通过加密内容的摘要链接。旧数组仍可作为历史起点读取。
    private struct Index: Codable {
        var version = 2
        let records: [String]
        let parent: String?
    }

    private static func index(in bytes: Data, key: String, spaceID: String) throws -> Index {
        let clear = try SyncCrypto.open(bytes, recoveryKey: key, spaceID: spaceID, objectID: "index")
        let decoder = JSONDecoder()
        let value: Index
        if let previous = try? decoder.decode([String].self, from: clear) {
            value = Index(records: previous, parent: nil)
        } else {
            value = try decoder.decode(Index.self, from: clear)
        }
        guard value.version == 2, Set(value.records).count == value.records.count,
              value.records.allSatisfy(isDigest), value.parent.map(isDigest) ?? true else {
            throw SyncGitRepository.Failure.invalidResponse
        }
        return value
    }

    nonisolated private static func isDigest(_ value: String) -> Bool {
        value.utf8.count == 64 && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    // 孤立的加密对象不代表发布成功，必须由当前索引提供历史证据。
    static func verifyPublication(repository: any MobileSyncRepository, branch: String, key: String, spaceID: String,
                                  target: String, previous: String?) async throws -> Bool {
        let actualBranch = try await repository.privateBranch()
        if actualBranch != branch { throw SyncGitRepository.Failure.branchChanged(expected: branch, actual: actualBranch) }
        var current = try await repository.read("index.bin", branch: branch)
        if current == nil && previous != nil { throw SyncGitRepository.Failure.indexMissing }
        var seen = Set<String>()
        while let snapshot = current {
            let digest = hash(snapshot.data)
            if digest == target { return true }
            if digest == previous { return false }
            guard seen.insert(digest).inserted else { throw SyncGitRepository.Failure.invalidResponse }
            guard let parent = try index(in: snapshot.data, key: key, spaceID: spaceID).parent else {
                if previous != nil { throw SyncGitRepository.Failure.invalidResponse }
                return false
            }
            if parent == previous { return false }
            if parent == target { return true }
            current = try await repository.read("\(parent).bin", branch: branch)
            guard let current, hash(current.data) == parent else { throw SyncGitRepository.Failure.invalidResponse }
        }
        return false
    }

    // 发送索引前先记录目标与提交前快照，供响应丢失或应用退出后恢复。
    struct Publication {
        let head: String
        let parent: String?
        let merged: Data
    }

    /// 返回两端共用的 JSON 合并结果。包含冲突时保持远端索引原样。
    static func reconcile(repository: any MobileSyncRepository, recoveryKey: String, spaceID: String,
                          base: Data, local: Data, expectedBranch: String? = nil, choices: Data = Data("[]".utf8), cache: ObjectCache? = nil, onIntent: (Publication?) throws -> Void = { _ in }) async throws -> Data {
        let branch = try await repository.privateBranch()
        if let expectedBranch, branch != expectedBranch {
            throw SyncGitRepository.Failure.branchChanged(expected: expectedBranch, actual: branch)
        }
        let baseRecords = try JSONDecoder().decode([Record].self, from: base)
        let objects = cache ?? ObjectCache()
        let objectStore = RecordObjects(repository: repository, branch: branch, key: recoveryKey, spaceID: spaceID)

        for _ in 0..<3 {
            let head = try await repository.read("index.bin", branch: branch)
            if head == nil && !baseRecords.isEmpty { throw SyncGitRepository.Failure.indexMissing }
            let index = try head.map { try Self.index(in: $0.data, key: recoveryKey, spaceID: spaceID).records } ?? []
            var remote: [[String: Any]] = []
            var byID: [String: (json: Data, hash: String)] = [:]
            for hash in index {
                let clear: Data
                if let existing = objects.get(hash) { clear = existing }
                else {
                    clear = try await objectStore.readRecord(hash)
                    objects.put(hash, clear)
                }
                guard let value = try JSONSerialization.jsonObject(with: clear) as? [String: Any],
                      let id = value["id"] as? String, byID[id] == nil else { throw SyncGitRepository.Failure.invalidResponse }
                byID[id] = (try normalized(value), hash)
                remote.append(value)
            }

            let merged = try LocalSyncMerge.merge(base: base, local: local, remote: normalized(remote), choices: choices)
            let summary = try JSONDecoder().decode(MergeResult.self, from: merged)
            if !summary.conflicts.isEmpty { return merged }
            guard let json = try JSONSerialization.jsonObject(with: merged) as? [String: Any],
                  let records = json["records"] as? [[String: Any]], records.count == summary.records.count
            else { throw SyncGitRepository.Failure.invalidResponse }

            var nextIndex: [String] = []
            for (record, identity) in zip(records, summary.records) {
                let clear = try normalized(record)
                if let existing = byID[identity.id], existing.json == clear {
                    nextIndex.append(existing.hash)
                    continue
                }
                let hash = try await objectStore.writeRecord(clear)
                nextIndex.append(hash)
                objects.put(hash, clear)
            }
            if head != nil && nextIndex == index { return merged }
            let parent = head.map { hash($0.data) }
            let value = Index(records: nextIndex, parent: parent)
            let bytes = try SyncCrypto.seal(JSONEncoder().encode(value), recoveryKey: recoveryKey, spaceID: spaceID, objectID: "index")
            let next = hash(bytes)
            guard try await repository.write("\(next).bin", branch: branch, bytes: bytes, revision: nil) else {
                throw SyncGitRepository.Failure.invalidResponse
            }
            try onIntent(Publication(head: next, parent: parent, merged: merged))
            if try await repository.write("index.bin", branch: branch, bytes: bytes, revision: head?.revision) {
                return merged
            }
            try onIntent(nil)

        }
        throw SyncGitRepository.Failure.status(409)
    }

    private static func normalized(_ value: Any) throws -> Data {
        try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    }

    nonisolated private static func hash(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}

// 提交时共享协议会核对用户看到的版本，只采用冲突部分的选择。
struct MobileSyncConflict: Codable, Identifiable, Equatable {
    let id: String
    let fields: [String]
    let base: WorkspaceSyncRecord?
    let local: WorkspaceSyncRecord?
    let remote: WorkspaceSyncRecord?
}

struct MobileSyncChoice: Codable {
    let conflict: MobileSyncConflict
    let side: String
}

// 每个本地空间独立绑定。钥匙串保存凭据，加密文件保存较大的同步基线。
@MainActor
final class MobileGitSync: ObservableObject {
    @Published private(set) var repository: String?
    @Published private(set) var branch: String?
    @Published private(set) var lastSynced: Date?
    @Published private(set) var running = false
    @Published private(set) var message = ""
    @Published private(set) var conflicts: [MobileSyncConflict] = []
    private var editTask: Task<Void, Never>?
    private var lastAttempt: Date?
    private var foreground = false
    private var queuedAutomaticSync = false
    private var networkMonitor: NWPathMonitor?
    private var hadNetwork: Bool?
    private var cache = MobileSyncSession.ObjectCache()

    private struct Binding: Codable {
        let url: String
        let token: String
        let key: String
        let branch: String

        var spaceID: String {
            SHA256.hash(data: Data("hora-sync-space-v1\0\(key)".utf8))
                .map { String(format: "%02x", $0) }.joined()
        }
    }

    private struct Pending: Codable {
        let expected: [WorkspaceSyncRecord]
        let records: [WorkspaceSyncRecord]
    }

    // 可选字段兼容尚未写入发布日志的设备。
    private struct Intent: Codable {
        let head: String
        let parent: String?
        let pending: Pending
    }

    private struct Ledger: Codable {
        var base: [WorkspaceSyncRecord] = []
        var lastSynced: Date?
        var pending: Pending?
        var intent: Intent?
    }

    private struct MergeResult: Decodable {
        let records: [WorkspaceSyncRecord]
        let conflicts: [MobileSyncConflict]
    }

    private struct Failure: LocalizedError {
        let errorDescription: String?
        init(_ text: String) { errorDescription = text }
    }

    // 使用设备专属钥匙串项目，防止系统账号跨设备复制仓库令牌。
    private func query(_ id: UUID) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "com.hora.workspace.git-sync",
         kSecAttrAccount as String: id.uuidString]
    }

    private func binding(_ id: UUID) throws -> Binding? {
        var request = query(id)
        request[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw Failure("无法读取设备钥匙串。") }
        return try JSONDecoder().decode(Binding.self, from: data)
    }

    private func ledgerURL(_ id: UUID) throws -> URL {
        try FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                    appropriateFor: nil, create: true)
            .appendingPathComponent("HoraMobile/GitSync/\(id.uuidString).bin")
    }

    private func ledger(_ id: UUID, _ binding: Binding) throws -> Ledger {
        let file = try ledgerURL(id)
        guard FileManager.default.fileExists(atPath: file.path) else { return Ledger() }
        let plain = try SyncCrypto.open(Data(contentsOf: file), recoveryKey: binding.key,
                                        spaceID: binding.spaceID, objectID: "local-ledger")
        return try JSONDecoder().decode(Ledger.self, from: plain)
    }

    private func persist(_ value: Ledger, id: UUID, binding: Binding) throws {
        let file = try ledgerURL(id)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let bytes = try SyncCrypto.seal(JSONEncoder().encode(value), recoveryKey: binding.key,
                                       spaceID: binding.spaceID, objectID: "local-ledger")
        try bytes.write(to: file, options: [.atomic, .completeFileProtectionUnlessOpen])
    }

    func configure(store: WorkspaceStore, url: String, token: String, recoveryKey: String, allowMerge: Bool) async throws -> String? {
        let id = store.archive.activeID
        guard !running, try binding(id) == nil else { throw Failure("请先断开当前空间的同步。") }
        running = true
        defer { running = false }
        let cleanURL = url.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        let enteredKey = recoveryKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = try enteredKey.isEmpty ? SyncCrypto.newRecoveryKey() : enteredKey
        let transport = try SyncGitRepository(repository: cleanURL, token: cleanToken)
        let branch = try await transport.privateBranch()
        let next = Binding(url: cleanURL, token: cleanToken, key: key, branch: branch)
        _ = try SyncCrypto.seal(Data(), recoveryKey: key, spaceID: next.spaceID, objectID: "index")
        let head = try await transport.read("index.bin", branch: branch)
        if let head {
            do {
                _ = try SyncCrypto.open(head.data, recoveryKey: key, spaceID: next.spaceID, objectID: "index")
            } catch { throw Failure("恢复密钥与仓库数据不匹配，请检查后重试。") }
        }
        guard id == store.archive.activeID else { throw Failure("配置期间空间已切换。") }
        if head != nil && !allowMerge {
            guard try store.syncRecords(spaceID: id, base: []).isEmpty else {
                throw Failure("本地和仓库已有内容。请使用空白空间，或确认合并两端数据。")
            }
        }
        try store.prepareSyncBinding()
        var request = query(id)
        request[kSecValueData as String] = try JSONEncoder().encode(next)
        request[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else { throw Failure("无法保存同步凭据。") }
        refresh(for: id)
        return enteredKey.isEmpty ? key : nil
    }

    // 只更新当前钥匙串中的令牌，保留空间密钥和本机同步日志。
    func updateToken(store: WorkspaceStore, rawToken: String) async throws {
        let id = store.archive.activeID
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !running, let current = try binding(id) else { throw Failure("当前无法更新令牌，请稍后再试。") }
        guard !token.isEmpty else { throw Failure("请输入新令牌。") }
        running = true
        defer {
            running = false
            if store.archive.activeID != id { Task { await sync(store: store) } }
        }
        let transport = try SyncGitRepository(repository: current.url, token: token)
        let branch = try await transport.privateBranch()
        if branch != current.branch { throw SyncGitRepository.Failure.branchChanged(expected: current.branch, actual: branch) }
        if let head = try await transport.read("index.bin", branch: current.branch) {
            _ = try SyncCrypto.open(head.data, recoveryKey: current.key, spaceID: current.spaceID, objectID: "index")
        }
        guard store.archive.activeID == id else { throw Failure("验证令牌期间空间已切换。") }
        let next = Binding(url: current.url, token: token, key: current.key, branch: current.branch)
        let attributes = [kSecValueData as String: try JSONEncoder().encode(next)]
        guard SecItemUpdate(query(id) as CFDictionary, attributes as CFDictionary) == errSecSuccess else {
            throw Failure("无法更新设备钥匙串中的同步凭据。")
        }
    }

    func refresh(for id: UUID) {
        cache = MobileSyncSession.ObjectCache()
        repository = nil
        branch = nil
        lastSynced = nil
        message = ""
        conflicts = []
        do {
            if let value = try binding(id) {
                repository = value.url
                branch = value.branch
                lastSynced = try ledger(id, value).lastSynced
            }
        } catch { message = error.localizedDescription }
    }

    // 每次网络返回先保存待应用版本。重启后从该版本继续，并保护等待期间的新编辑。
    private func applyPending(_ value: Ledger, store: WorkspaceStore, id: UUID, binding: Binding, choices: [MobileSyncChoice] = []) throws -> Ledger {
        guard let pending = value.pending else { return value }
        let local = try store.syncRecords(spaceID: id, base: value.base)
        let encoder = JSONEncoder()
        let merged = try JSONDecoder().decode(MergeResult.self, from: LocalSyncMerge.merge(
            base: encoder.encode(pending.expected), local: encoder.encode(local), remote: encoder.encode(pending.records),
            choices: encoder.encode(choices)))
        if !merged.conflicts.isEmpty {
            if id == store.archive.activeID { conflicts = merged.conflicts }
            throw Failure("同步期间有新编辑，请选择要保留的版本。")
        }
        if local != merged.records {
            try store.applySyncRecords(spaceID: id, expected: local, base: value.base, merged: merged.records)
        }
        let next = Ledger(base: pending.records, lastSynced: Date(), pending: nil)
        try persist(next, id: id, binding: binding)
        return next
    }

    func sync(store: WorkspaceStore, minimumInterval: TimeInterval = 0, choices: [MobileSyncChoice] = []) async {
        guard !running, lastAttempt.map({ Date().timeIntervalSince($0) >= minimumInterval }) ?? true else { return }
        let id = store.archive.activeID
        running = true
        defer {
            running = false
            if foreground && (queuedAutomaticSync || store.archive.activeID != id) {
                queuedAutomaticSync = false
                Task { await sync(store: store) }
            }
        }
        do {
            guard let value = try binding(id) else { return }
            lastAttempt = Date()
            message = "同步中"
            let transport = try SyncGitRepository(repository: value.url, token: value.token)
            var previous = try ledger(id, value)
            if let intent = previous.intent {
                let published = try await MobileSyncSession.verifyPublication(repository: transport, branch: value.branch,
                    key: value.key, spaceID: value.spaceID, target: intent.head, previous: intent.parent)
                guard store.archive.workspaces.contains(where: { $0.id == id }) else { return }
                previous.intent = nil
                previous.pending = published ? intent.pending : nil
                try persist(previous, id: id, binding: value)
            }
            var state = try applyPending(previous, store: store, id: id, binding: value, choices: choices)
            // 待应用版本的选择只能用于当时的冲突。
            let remoteChoices = previous.pending == nil ? choices : []
            let expected = try store.syncRecords(spaceID: id, base: state.base)
            let encoder = JSONEncoder()
            let result = try await MobileSyncSession.reconcile(repository: transport, recoveryKey: value.key,
                spaceID: value.spaceID, base: encoder.encode(state.base), local: encoder.encode(expected),
                expectedBranch: value.branch, choices: encoder.encode(remoteChoices), cache: cache) { publication in
                guard store.archive.workspaces.contains(where: { $0.id == id }) else { throw WorkspaceError.missingSpace }
                if let publication {
                    let records = try JSONDecoder().decode(MergeResult.self, from: publication.merged).records
                    state.intent = Intent(head: publication.head, parent: publication.parent,
                                          pending: Pending(expected: expected, records: records))
                } else { state.intent = nil }
                try persist(state, id: id, binding: value)
            }
            let merged = try JSONDecoder().decode(MergeResult.self, from: result)
            if !merged.conflicts.isEmpty {
                if id == store.archive.activeID { conflicts = merged.conflicts }
                throw Failure("两端版本均已保留，请选择要保留的版本。")
            }
            guard store.archive.workspaces.contains(where: { $0.id == id }) else { return }
            state.intent = nil
            state.pending = Pending(expected: expected, records: merged.records)
            try persist(state, id: id, binding: value)
            state = try applyPending(state, store: store, id: id, binding: value)
            if id == store.archive.activeID {
                lastSynced = state.lastSynced
                conflicts = []
                message = "已同步"
            }
        } catch {
            if id == store.archive.activeID { message = error.localizedDescription }
        }
    }

    // 只在前台收到从不可用到可用的变化后补同步。后台仍遵循系统调度。
    func setForeground(_ active: Bool, store: WorkspaceStore) {
        foreground = active
        if !active {
            pauseEdits()
            queuedAutomaticSync = false
        }
        guard networkMonitor == nil else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self, weak store] path in
            let online = path.status == .satisfied
            Task { @MainActor in
                guard let self, let store else { return }
                let recovered = self.hadNetwork == false && online
                self.hadNetwork = online
                if recovered { self.requestAutomaticSync(store: store) }
            }
        }
        networkMonitor = monitor
        monitor.start(queue: DispatchQueue(label: "hora.git-sync.network"))
    }

    private func requestAutomaticSync(store: WorkspaceStore) {
        guard foreground else { return }
        if running { queuedAutomaticSync = true }
        else { Task { await sync(store: store) } }
    }

    // 取消等待中的防抖任务，不取消已经与远端交换数据的同步。
    func scheduleEdit(store: WorkspaceStore) {
        editTask?.cancel()
        editTask = Task {
            do { try await Task.sleep(nanoseconds: 15_000_000_000) }
            catch { return }
            requestAutomaticSync(store: store)
        }
    }

    func pauseEdits() { editTask?.cancel() }

    // 允许仍持有本机钥匙串的一端补做备份。
    func revealRecoveryKey(id: UUID) throws -> String {
        guard let value = try binding(id) else { throw Failure("当前空间尚未连接同步。") }
        return value.key
    }

    func disconnect(id: UUID) throws {
        guard !running, let value = try binding(id) else { return }
        let state = try ledger(id, value)
        guard state.pending == nil && state.intent == nil else { throw Failure("还有待应用的同步版本，暂时无法断开。") }
        let file = try ledgerURL(id)
        if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        guard SecItemDelete(query(id) as CFDictionary) == errSecSuccess else { throw Failure("无法清除同步凭据。") }
        refresh(for: id)
    }
}
