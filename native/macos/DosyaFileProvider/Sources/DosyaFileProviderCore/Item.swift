import FileProvider
import Foundation
import UniformTypeIdentifiers

/// What an item identifier points at. Ids are prefixed by kind because the API
/// addresses files, folders and workspaces through different routes, and the system
/// hands back nothing but the identifier.
enum ItemRef: Equatable {
  case root
  case workspace(String)
  case folder(String)
  case file(String)

  init?(_ identifier: NSFileProviderItemIdentifier) {
    if identifier == .rootContainer { self = .root; return }
    let raw = identifier.rawValue
    guard raw.count > 3 else { return nil }
    let id = String(raw.dropFirst(3))
    switch raw.prefix(3) {
    case "ws:": self = .workspace(id)
    case "fo:": self = .folder(id)
    case "fi:": self = .file(id)
    default: return nil
    }
  }

  var identifier: NSFileProviderItemIdentifier {
    switch self {
    case .root: return .rootContainer
    case .workspace(let id): return NSFileProviderItemIdentifier("ws:" + id)
    case .folder(let id): return NSFileProviderItemIdentifier("fo:" + id)
    case .file(let id): return NSFileProviderItemIdentifier("fi:" + id)
    }
  }

  /// The container a folder_id / parent_id lands in: the folder, or the
  /// workspace root when the API says null - or names the folder a confined
  /// member's view is rooted at, which Files shows as the workspace itself.
  static func container(workspaceId: String, folderId: String?) -> ItemRef {
    guard let folderId, !folderId.isEmpty, folderId != WorkspaceAnchors.anchor(of: workspaceId) else {
      return .workspace(workspaceId)
    }
    return .folder(folderId)
  }
}

/// Folder-confined members see one folder of a workspace as its root. The sync
/// feed names that folder; this remembers it (persisted with SyncState) so every
/// item built anywhere in the extension maps it onto the workspace root.
enum WorkspaceAnchors {
  private static let lock = NSLock()
  private static var cache: [String: String]?

  static func anchor(of workspaceId: String) -> String? {
    lock.lock()
    defer { lock.unlock() }
    if cache == nil { cache = SyncState.load().anchors }
    return cache?[workspaceId]
  }

  static func update(_ anchors: [String: String]) {
    lock.lock()
    cache = anchors
    lock.unlock()
  }
}

/// Files and folders this process built recently, so macOS asking for an item
/// it was just handed is answered without a request per item. Without it a
/// photo library meant one GET /api/files/:id per file, dozens a second, each
/// also written to disk by the URL cache.
///
/// Short-lived and bounded on purpose: anything the server changes reaches the
/// extension through the next poll, which rebuilds (and so replaces) the item,
/// and a delete forgets it. Workspaces and the root are cheap and never stored.
enum KnownItems {
  static let lifetime: TimeInterval = 300
  static let capacity = 20_000

  private static let lock = NSLock()
  private static var items: [String: (item: Item, at: Date)] = [:]

  static func remember(_ item: Item, now: Date = Date()) {
    lock.lock()
    defer { lock.unlock() }
    if items.count >= capacity {
      items = items.filter { now.timeIntervalSince($0.value.at) < lifetime }
      if items.count >= capacity { items.removeAll(keepingCapacity: true) }
    }
    items[item.itemIdentifier.rawValue] = (item, now)
  }

  /// What an enumeration just handed macOS. Only those: a lookup's answer
  /// comes from GET /api/files/:id, whose raw dates differ from the feed's for
  /// imported files, and storing it would overwrite the version macOS holds.
  static func remember(_ reported: [NSFileProviderItem], now: Date = Date()) {
    for case let item as Item in reported where ItemRef(item.itemIdentifier).map(isStored) ?? false {
      remember(item, now: now)
    }
  }

  private static func isStored(_ ref: ItemRef) -> Bool {
    switch ref {
    case .file, .folder: return true
    case .root, .workspace: return false
    }
  }

  static func recent(_ identifier: NSFileProviderItemIdentifier, now: Date = Date()) -> Item? {
    lock.lock()
    defer { lock.unlock() }
    guard let entry = items[identifier.rawValue] else { return nil }
    guard now.timeIntervalSince(entry.at) < lifetime else {
      items[identifier.rawValue] = nil
      return nil
    }
    return entry.item
  }

  static func forget(_ identifiers: [NSFileProviderItemIdentifier]) {
    lock.lock()
    defer { lock.unlock() }
    for identifier in identifiers { items[identifier.rawValue] = nil }
  }

  static func forgetAll() {
    lock.lock()
    defer { lock.unlock() }
    items.removeAll()
  }
}

/// Folders under a view-only or full lock are left out, matching the sync feed,
/// which drops their whole subtree: Finder cannot prompt for the passphrase.
/// A file's OWN lock is not filtered - the sync feed does not report it, and an
/// item that vanished on every folder browse and came back on every poll would
/// be worse than one that explains it is locked when opened.
func isLocked(_ mode: String?) -> Bool {
  guard let mode else { return false }
  return mode != "none" && !mode.isEmpty
}

final class Item: NSObject, NSFileProviderItem {
  let itemIdentifier: NSFileProviderItemIdentifier
  let parentItemIdentifier: NSFileProviderItemIdentifier
  let filename: String
  let contentType: UTType
  let capabilities: NSFileProviderItemCapabilities
  let documentSize: NSNumber?
  let contentModificationDate: Date?
  let itemVersion: NSFileProviderItemVersion

  private init(
    ref: ItemRef,
    parent: ItemRef,
    filename: String,
    contentType: UTType,
    capabilities: NSFileProviderItemCapabilities,
    size: Int64? = nil,
    modified: Double? = nil,
    contentVersion: String,
    metadataVersion: String
  ) {
    itemIdentifier = ref.identifier
    parentItemIdentifier = parent.identifier
    self.filename = filename
    self.contentType = contentType
    self.capabilities = capabilities
    documentSize = size.map { NSNumber(value: $0) }
    contentModificationDate = modified.map { Date(timeIntervalSince1970: $0) }
    itemVersion = NSFileProviderItemVersion(
      contentVersion: Data(contentVersion.utf8),
      metadataVersion: Data(metadataVersion.utf8)
    )
  }

  static func root() -> Item {
    Item(ref: .root, parent: .root, filename: "dosya.dev", contentType: .folder,
         capabilities: [.allowsContentEnumerating, .allowsReading],
         contentVersion: "root", metadataVersion: "root")
  }

  /// Workspaces are top-level folders that cannot be renamed, moved or deleted
  /// from Files.
  static func workspace(_ ws: WorkspaceDTO) -> Item {
    Item(ref: .workspace(ws.id), parent: .root, filename: ws.name, contentType: .folder,
         capabilities: [.allowsContentEnumerating, .allowsReading, .allowsAddingSubItems],
         contentVersion: "ws", metadataVersion: ws.name)
  }

  /// No dates: the sync feed carries none for folders, so a date from the
  /// listing or a lookup would read as a remote change on every poll.
  static func folder(id: String, name: String, parent: ItemRef) -> Item {
    Item(ref: .folder(id), parent: parent, filename: name, contentType: .folder,
         capabilities: [.allowsContentEnumerating, .allowsReading, .allowsAddingSubItems,
                        .allowsRenaming, .allowsReparenting, .allowsDeleting],
         // Name and parent only: the listing and the sync feed both carry them,
         // so an item seen through either reads as the same version.
         contentVersion: "folder", metadataVersion: "\(name)|\(parent.identifier.rawValue)")
  }

  static func file(_ f: FileDTO, parent: ItemRef) -> Item {
    let ext = (f.extension ?? (f.name as NSString).pathExtension)
      .trimmingCharacters(in: CharacterSet(charactersIn: "."))
    let type = UTType(filenameExtension: ext) ?? .data
    let size = f.size_bytes ?? 0
    let version = f.current_version ?? 1
    return Item(ref: .file(f.id), parent: parent, filename: f.name, contentType: type,
                capabilities: [.allowsReading, .allowsWriting, .allowsRenaming,
                               .allowsReparenting, .allowsDeleting],
                // The same dates from every source, or macOS reads the gap as
                // a remote change: it rewrites the item, looks it up again and
                // gets the other answer back, for every file, on every wake.
                // No creation date at all, not even nil: the sync feed sends
                // none, and leaving the property out makes macOS treat the field
                // as unsupported instead of comparing it. The
                // modified date is the display one (the original date of an
                // imported file): the listing sends it as updated_at, the sync
                // feed as source_modified_at beside the raw updated_at.
                size: size, modified: f.source_modified_at ?? f.updated_at,
                contentVersion: "\(version)|\(size)",
                // No timestamp: the listing reports a display time (source
                // modified time when known) and the sync feed the raw row time,
                // so including either would flip the version between the two.
                metadataVersion: "\(f.name)|\(parent.identifier.rawValue)")
  }

  /// The version number this item's content was read at, for optimistic upload.
  static func serverVersion(of version: NSFileProviderItemVersion) -> Int? {
    guard let text = String(data: version.contentVersion, encoding: .utf8),
          let first = text.split(separator: "|").first
    else { return nil }
    return Int(first)
  }
}

/// "Report.pdf", then "Report 2.pdf", "Report 3.pdf"... Finder expects the
/// provider to settle name clashes; the item it gets back carries the final name.
func candidateNames(_ name: String) -> [String] {
  let ns = name as NSString
  let ext = ns.pathExtension
  let stem = ext.isEmpty ? name : ns.deletingPathExtension
  return [name] + (2...20).map { ext.isEmpty ? "\(stem) \($0)" : "\(stem) \($0).\(ext)" }
}
