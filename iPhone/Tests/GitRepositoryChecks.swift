import Foundation

// URLProtocol 拦截全部请求，不需要联网或使用用户的仓库令牌。
private final class RepositoryStub: URLProtocol {
    struct Reply {
        let status: Int
        let body: Data
        init(_ status: Int, _ json: [String: Any] = [:]) {
            self.status = status
            self.body = try! JSONSerialization.data(withJSONObject: json)
        }
    }

    static var handler: ((URLRequest) throws -> Reply)?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        do {
            guard let handler = Self.handler, let url = request.url else { throw URLError(.badURL) }
            let reply = try handler(request)
            let response = HTTPURLResponse(url: url, statusCode: reply.status,
                httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: reply.body)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }
    override func stopLoading() {}
}

@main
struct GitRepositoryChecks {
    private static let branch = "sync/preview+one"
    private static let bytes = Data(repeating: 42, count: 28)
    private static let token = "fixture-auth-token"

    // URL Loading System may hand a copied request body to URLProtocol as a stream.
    private static func body(_ request: URLRequest) throws -> [String: String] {
        if let bytes = request.httpBody { return try JSONDecoder().decode([String: String].self, from: bytes) }
        guard let stream = request.httpBodyStream else { throw URLError(.cannotDecodeContentData) }
        stream.open()
        defer { stream.close() }
        var bytes = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count == 0 { break }
            guard count > 0 else { throw URLError(.cannotDecodeContentData) }
            bytes.append(contentsOf: buffer.prefix(count))
        }
        return try JSONDecoder().decode([String: String].self, from: bytes)
    }

    static func main() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RepositoryStub.self]
        for host in ["github.com", "gitee.com"] {
            let gitee = host == "gitee.com"
            let apiHost = gitee ? host : "api.github.com"
            let base = (gitee ? "/api/v5" : "") + "/repos/fixture/workspace"
            let index = base + "/contents/.hora-sync/index.bin"
            let repository = try SyncGitRepository(repository: "https://\(host)/fixture/workspace.git",
                                                    token: token, configuration: config)
            RepositoryStub.handler = { request in
                let address = request.url!
                precondition(address.host == apiHost && address.path == base)
                precondition(request.value(forHTTPHeaderField: "Authorization") == "Bearer " + token)
                precondition(!address.absoluteString.contains(token))
                return .init(200, ["private": true, "default_branch": branch])
            }
            let selectedBranch = try await repository.privateBranch()
            precondition(selectedBranch == branch)

            RepositoryStub.handler = { request in
                precondition(request.url?.path == index)
                precondition(request.cachePolicy == .reloadIgnoringLocalCacheData)
                let fields = try body(request)
                precondition(fields["branch"] == branch && fields["sha"] == nil)
                precondition(fields["content"] == bytes.base64EncodedString())
                precondition(request.httpMethod == (gitee ? "POST" : "PUT"))
                return .init(201)
            }
            let created = try await repository.write("index.bin", branch: branch, bytes: bytes, revision: nil)
            precondition(created)

            RepositoryStub.handler = { request in
                let address = request.url!
                precondition(address.path == index)
                if request.httpMethod == "PUT" {
                    let fields = try body(request)
                    precondition(fields["sha"] == "old-sha")
                    return .init(gitee ? 400 : 409)
                }
                precondition(gitee && request.httpMethod == "GET")
                let ref = URLComponents(url: address, resolvingAgainstBaseURL: false)?.queryItems?.first
                precondition(ref?.name == "ref" && ref?.value == branch)
                precondition(address.absoluteString.contains("%2B"))
                return .init(200, ["sha": "new-sha", "encoding": "base64", "content": bytes.base64EncodedString()])
            }
            let replaced = try await repository.write("index.bin", branch: branch, bytes: bytes, revision: "old-sha")
            precondition(!replaced)

            RepositoryStub.handler = { _ in .init(200, ["sha": "valid", "encoding": "base64", "content": "!!!!"]) }
            do {
                _ = try await repository.read("index.bin", branch: branch)
                preconditionFailure("Malformed Base64 should be rejected.")
            } catch SyncGitRepository.Failure.invalidResponse {}

            // 新仓库没有默认分支时显示初始化提示。
            RepositoryStub.handler = { _ in .init(200, ["private": true]) }
            do {
                _ = try await repository.privateBranch()
                preconditionFailure("An uninitialized repository needs a README.")
            } catch SyncGitRepository.Failure.repositoryUninitialized {}

            RepositoryStub.handler = { _ in .init(200, ["private": false, "default_branch": branch]) }
            do {
                _ = try await repository.privateBranch()
                preconditionFailure("Public repositories should be rejected.")
            } catch SyncGitRepository.Failure.repositoryNotPrivate {}
        }
        print("GitHub / Gitee Swift HTTP 请求、并发响应和私有仓库校验通过。")
    }
}
