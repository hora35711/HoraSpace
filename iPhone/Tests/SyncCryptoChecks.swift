import Foundation

// 通过标准输入交换测试密文，验证桌面和 iPhone 共用协议。
@main
struct SyncCryptoChecks {
    static func main() throws {
        let arguments = CommandLine.arguments
        precondition(arguments.count == 3)
        guard let line = readLine(), let data = Data(base64Encoded: line) else {
            throw SyncCrypto.Failure.invalidEnvelope
        }
        let key = arguments[2]
        let result = try arguments[1] == "open"
            ? SyncCrypto.open(data, recoveryKey: key, spaceID: "workspace", objectID: "note_1")
            : SyncCrypto.seal(data, recoveryKey: key, spaceID: "workspace", objectID: "note_1")
        print(result.base64EncodedString())
    }
}
