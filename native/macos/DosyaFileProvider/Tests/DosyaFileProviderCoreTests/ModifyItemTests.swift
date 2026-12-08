import FileProvider
import UniformTypeIdentifiers
import XCTest
@testable import DosyaFileProviderCore

/// What Finder hands modifyItem: the item as it looks locally now.
private final class LocalItem: NSObject, NSFileProviderItem {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType

  init(id: String, parent: String, name: String) {
    itemIdentifier = NSFileProviderItemIdentifier(id)
    parentItemIdentifier = NSFileProviderItemIdentifier(parent)
    filename = name
    contentType = .plainText
  }
}

final class ModifyItemTests: XCTestCase {
  override func setUp() {
    super.setUp()
    StubURLProtocol.reset()
  }

  private func makeExtension() -> FileProviderExtension {
    let store = MemorySessionStore(LinkedSession(access: "a", refresh: "r", apiBaseUrl: "https://api.test", userId: "u1"))
    return FileProviderExtension(
      domain: NSFileProviderDomain(identifier: NSFileProviderDomainIdentifier("test"), displayName: "test"),
      api: APIClient(store: store, urlSession: StubURLProtocol.session())
    )
  }

  private func fileJSON(folder: String) -> String {
    #"{"file":{"id":"f1","name":"winter-activity.txt","size_bytes":5,"folder_id":"\#(folder)","workspace_id":"w1","current_version":3,"updated_at":1}}"#
  }

  private func initBodies() -> [[String: Any]] {
    StubURLProtocol.recorded
      .filter { $0.request.url?.path == "/api/upload/init" }
      .compactMap { try? JSONSerialization.jsonObject(with: $0.body) as? [String: Any] }
  }

  /// Edited and moved to another folder while a newer version was on the
  /// server: the user's edit must land beside the file in its NEW folder, not
  /// in the folder it was moved out of, where nobody would look for it.
  func testConflictedCopyOfAMovedFileGoesToTheNewFolder() throws {
    var moved = false
    StubURLProtocol.handler = { request in
      let path = request.url!.path
      switch (request.httpMethod ?? "GET", path) {
      case ("GET", "/api/files/f1"):
        return StubURLProtocol.ok(request, self.fileJSON(folder: moved ? "ready" : "ideas"))
      case ("GET", "/api/folders/ready"):
        return StubURLProtocol.ok(request, #"{"folder":{"id":"ready","name":"Ready","parent_id":null,"workspace_id":"w1"}}"#)
      case ("PUT", "/api/files/f1/move"):
        moved = true
        return StubURLProtocol.ok(request, #"{"ok":true}"#)
      case ("POST", "/api/upload/init"):
        let body = (try? JSONSerialization.jsonObject(with: StubURLProtocol.recorded.last!.body)) as? [String: Any]
        if body?["file_id"] as? String == "f1" {
          return StubURLProtocol.ok(request, #"{"error":"version_conflict","current_version":4}"#, status: 409)
        }
        return StubURLProtocol.ok(request, #"{"session_id":"s1","upload_url":"/api/upload/s1"}"#)
      case ("PUT", "/api/upload/s1"):
        return StubURLProtocol.ok(request, #"{"file":{"id":"f2","name":"winter-activity (conflicted copy).txt","version":1}}"#)
      default:
        return StubURLProtocol.ok(request, #"{"error":"unexpected \#(path)"}"#, status: 500)
      }
    }

    let edit = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".txt")
    try Data("hello".utf8).write(to: edit)
    defer { try? FileManager.default.removeItem(at: edit) }

    let done = expectation(description: "modifyItem")
    var fetchContent = false
    var failure: Error?
    _ = makeExtension().modifyItem(
      LocalItem(id: "fi:f1", parent: "fo:ready", name: "winter-activity.txt"),
      baseVersion: NSFileProviderItemVersion(contentVersion: Data("3|5".utf8), metadataVersion: Data()),
      changedFields: [.parentItemIdentifier, .contents],
      contents: edit,
      request: NSFileProviderRequest()
    ) { _, _, shouldFetch, error in
      fetchContent = shouldFetch
      failure = error
      done.fulfill()
    }
    wait(for: [done], timeout: 5)

    XCTAssertNil(failure)
    XCTAssertTrue(fetchContent, "the local bytes are the user's edit; macOS must fetch the server version")
    let bodies = initBodies()
    XCTAssertEqual(bodies.count, 2)
    XCTAssertEqual(bodies.first?["folder_id"] as? String, "ready", "the version upload names the folder the file is in now")
    XCTAssertEqual(bodies.last?["file_name"] as? String, "winter-activity (conflicted copy).txt")
    XCTAssertEqual(bodies.last?["folder_id"] as? String, "ready", "the conflicted copy goes where the user moved the file")
  }
}
