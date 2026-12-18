import Foundation
import Security

struct Input: Decodable {
    let action: String
    let service: String
    let account: String
    let value: String?
    let keychainPath: String?
}

struct Output: Encodable {
    let value: String?
    let error: String?
}

func emit(_ output: Output) -> Never {
    let data = try! JSONEncoder().encode(output)
    FileHandle.standardOutput.write(data)
    exit(output.error == nil ? 0 : 1)
}

let inputData = FileHandle.standardInput.readDataToEndOfFile()
guard let input = try? JSONDecoder().decode(Input.self, from: inputData) else {
    emit(Output(value: nil, error: "invalid_input"))
}
var keychain: SecKeychain?
if let path = input.keychainPath {
    let status = SecKeychainOpen(path, &keychain)
    guard status == errSecSuccess else { emit(Output(value: nil, error: "keychain_unavailable")) }
}
var query: [String: Any] = [
    kSecClass as String: kSecClassGenericPassword,
    kSecAttrService as String: input.service,
    kSecAttrAccount as String: input.account
]
if let keychain { query[kSecMatchSearchList as String] = [keychain] as CFArray }
if input.action == "get" {
    query[kSecReturnData as String] = true
    query[kSecMatchLimit as String] = kSecMatchLimitOne
    var result: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    if status == errSecItemNotFound { emit(Output(value: nil, error: nil)) }
    guard status == errSecSuccess, let data = result as? Data, let value = String(data: data, encoding: .utf8) else {
        emit(Output(value: nil, error: "keychain_read_failed"))
    }
    emit(Output(value: value, error: nil))
}
if input.action == "set" {
    guard let value = input.value else { emit(Output(value: nil, error: "missing_value")) }
    let status = SecItemUpdate(query as CFDictionary, [kSecValueData as String: Data(value.utf8)] as CFDictionary)
    if status == errSecItemNotFound {
        var item = query
        item.removeValue(forKey: kSecMatchSearchList as String)
        if let keychain { item[kSecUseKeychain as String] = keychain }
        item[kSecValueData as String] = Data(value.utf8)
        let addStatus = SecItemAdd(item as CFDictionary, nil)
        guard addStatus == errSecSuccess else { emit(Output(value: nil, error: "keychain_write_failed")) }
    } else if status != errSecSuccess {
        emit(Output(value: nil, error: "keychain_write_failed"))
    }
    emit(Output(value: nil, error: nil))
}
if input.action == "delete" {
    let status = SecItemDelete(query as CFDictionary)
    guard status == errSecSuccess || status == errSecItemNotFound else { emit(Output(value: nil, error: "keychain_delete_failed")) }
    emit(Output(value: nil, error: nil))
}
emit(Output(value: nil, error: "invalid_action"))
