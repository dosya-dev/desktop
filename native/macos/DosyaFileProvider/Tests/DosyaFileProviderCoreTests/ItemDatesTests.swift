import FileProvider
import XCTest
@testable import DosyaFileProviderCore

/// macOS compares every item it is handed with the one it holds. A date that
/// differs by source reads as a remote change: it rewrites the item, asks for it
/// again, gets the other answer, and does so for every file on every wake. On a
/// photo library that was thousands of GET /api/files/:id a minute.
final class ItemDatesTests: XCTestCase {
  private func decode(_ json: String) throws -> FileDTO {
    try JSONDecoder().decode(FileDTO.self, from: Data(json.utf8))
  }

  private let parent = ItemRef.folder("fld_1")

  /// An imported photo: dosya received it at 2000, it was taken at 1000.
  func testImportedFileReadsTheSameFromFeedListingAndLookup() throws {
    // /api/sync/snapshot: raw updated_at plus source_modified_at, no created_at.
    let feed = try decode(#"{"id":"f1","name":"a.heic","size_bytes":5,"updated_at":2000,"source_modified_at":1000,"current_version":1}"#)
    // /api/files listing: display dates aliased onto created_at / updated_at.
    let listing = try decode(#"{"id":"f1","name":"a.heic","size_bytes":5,"created_at":900,"updated_at":1000,"current_version":1}"#)

    let a = Item.file(feed, parent: parent)
    let b = Item.file(listing, parent: parent)
    XCTAssertFalse(a.responds(to: NSSelectorFromString("creationDate")))
    XCTAssertEqual(a.contentModificationDate, Date(timeIntervalSince1970: 1000))
    XCTAssertEqual(a.contentModificationDate, b.contentModificationDate)
    XCTAssertEqual(a.itemVersion.metadataVersion, b.itemVersion.metadataVersion)
    XCTAssertEqual(a.itemVersion.contentVersion, b.itemVersion.contentVersion)
  }

  /// A file uploaded straight to dosya has no source dates; every route then
  /// carries the same raw times.
  func testPlainFileReadsTheSameFromFeedListingAndLookup() throws {
    let feed = try decode(#"{"id":"f2","name":"b.pdf","size_bytes":9,"updated_at":3000,"current_version":2}"#)
    let listing = try decode(#"{"id":"f2","name":"b.pdf","size_bytes":9,"created_at":2500,"updated_at":3000,"current_version":2}"#)
    let lookup = try decode(#"{"id":"f2","name":"b.pdf","size_bytes":9,"created_at":2500,"updated_at":3000,"deleted_at":null,"workspace_id":"w","current_version":2}"#)

    let items = [feed, listing, lookup].map { Item.file($0, parent: parent) }
    for item in items {
      XCTAssertFalse(item.responds(to: NSSelectorFromString("creationDate")))
      XCTAssertEqual(item.contentModificationDate, Date(timeIntervalSince1970: 3000))
    }
  }

  func testFoldersCarryNoDates() {
    let folder = Item.folder(id: "fld_2", name: "Photos", parent: .workspace("w"))
    XCTAssertFalse(folder.responds(to: NSSelectorFromString("creationDate")))
    XCTAssertNil(folder.contentModificationDate)
  }
}

final class KnownItemsTests: XCTestCase {
  override func setUp() {
    KnownItems.forgetAll()
  }

  private func file(_ id: String) throws -> Item {
    let dto = try JSONDecoder().decode(FileDTO.self, from: Data(#"{"id":"\#(id)","name":"x.txt","updated_at":1}"#.utf8))
    return Item.file(dto, parent: .workspace("w"))
  }

  func testRemembersReportedFilesAndFolders() throws {
    let f = try file("f1")
    let folder = Item.folder(id: "fld", name: "F", parent: .workspace("w"))
    KnownItems.remember([f, folder])
    XCTAssertTrue(KnownItems.recent(f.itemIdentifier) === f)
    XCTAssertTrue(KnownItems.recent(folder.itemIdentifier) === folder)
  }

  func testNeverStoresWorkspacesOrRoot() {
    let ws = Item.workspace(WorkspaceDTO(id: "w", name: "Home", slug: nil, e2ee_mode: 0, created_at: nil))
    KnownItems.remember([ws, Item.root()])
    XCTAssertNil(KnownItems.recent(ws.itemIdentifier))
    XCTAssertNil(KnownItems.recent(.rootContainer))
  }

  func testExpires() throws {
    let f = try file("f2")
    let then = Date(timeIntervalSince1970: 0)
    KnownItems.remember([f], now: then)
    XCTAssertNotNil(KnownItems.recent(f.itemIdentifier, now: then.addingTimeInterval(KnownItems.lifetime - 1)))
    XCTAssertNil(KnownItems.recent(f.itemIdentifier, now: then.addingTimeInterval(KnownItems.lifetime + 1)))
  }

  func testForget() throws {
    let f = try file("f3")
    KnownItems.remember([f])
    KnownItems.forget([f.itemIdentifier])
    XCTAssertNil(KnownItems.recent(f.itemIdentifier))
  }

  func testStaysBounded() throws {
    let now = Date()
    for i in 0..<(KnownItems.capacity + 10) {
      KnownItems.remember(Item.folder(id: "fld\(i)", name: "n", parent: .workspace("w")), now: now)
    }
    let last = NSFileProviderItemIdentifier("fo:fld\(KnownItems.capacity + 9)")
    XCTAssertNotNil(KnownItems.recent(last, now: now))
    XCTAssertNil(KnownItems.recent(NSFileProviderItemIdentifier("fo:fld0"), now: now))
  }
}
