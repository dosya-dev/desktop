// The dosya drive's sync root registration, shared by the Node addon
// (DosyaCloudFiles) and dosya-shell.dll's registrar class. One definition, so
// a registration made through the package (which ties Explorer's thumbnail
// handler to the drive) has exactly the same policies as the addon's own.
//
// Needs C++/WinRT and must run on an MTA thread (it blocks on an async call).
#pragma once
#include <string>
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Storage.h>
#include <winrt/Windows.Storage.Provider.h>
#include <winrt/Windows.Security.Cryptography.h>

namespace dosya {

struct SyncRootSpec {
  std::wstring id, path, displayName, iconResource, version, recycleBinUri;
};

/** Register (or update) the sync root. Throws winrt::hresult_error. */
inline void RegisterSyncRoot(const SyncRootSpec& s) {
  using namespace winrt::Windows::Storage;
  using namespace winrt::Windows::Storage::Provider;
  StorageProviderSyncRootInfo info;
  info.Id(s.id);
  info.Path(StorageFolder::GetFolderFromPathAsync(s.path).get());
  info.DisplayNameResource(s.displayName);
  info.IconResource(s.iconResource);
  info.Version(s.version);
  info.HydrationPolicy(StorageProviderHydrationPolicy::Full);
  info.HydrationPolicyModifier(StorageProviderHydrationPolicyModifier::AutoDehydrationAllowed);
  info.PopulationPolicy(StorageProviderPopulationPolicy::Full);
  info.InSyncPolicy(StorageProviderInSyncPolicy::FileLastWriteTime | StorageProviderInSyncPolicy::DirectoryLastWriteTime);
  info.HardlinkPolicy(StorageProviderHardlinkPolicy::None);
  info.ShowSiblingsAsGroup(false);
  info.AllowPinning(true);
  if (!s.recycleBinUri.empty()) info.RecycleBinUri(winrt::Windows::Foundation::Uri(s.recycleBinUri));
  // Context: the shell hands it back unchanged; the id is enough for us.
  info.Context(winrt::Windows::Security::Cryptography::CryptographicBuffer::ConvertStringToBinary(
      s.id, winrt::Windows::Security::Cryptography::BinaryStringEncoding::Utf8));
  StorageProviderSyncRootManager::Register(info);
}

/**
 * The registrar request: fields joined by '\n' in SyncRootSpec order
 * (dosya-shell.dll's Registrar takes it as IPersistFile::Load's string).
 */
inline std::wstring EncodeSpec(const SyncRootSpec& s) {
  return s.id + L"\n" + s.path + L"\n" + s.displayName + L"\n" + s.iconResource + L"\n" + s.version + L"\n" + s.recycleBinUri;
}

inline bool DecodeSpec(const std::wstring& text, SyncRootSpec* s) {
  std::wstring* fields[] = {&s->id, &s->path, &s->displayName, &s->iconResource, &s->version, &s->recycleBinUri};
  size_t start = 0;
  for (size_t i = 0; i < 6; i++) {
    size_t nl = text.find(L'\n', start);
    if (nl == std::wstring::npos) {
      // Trailing fields may be left out (they stay empty).
      *fields[i] = text.substr(start);
      break;
    }
    *fields[i] = text.substr(start, nl - start);
    start = nl + 1;
  }
  return !s->id.empty() && !s->path.empty();
}

}  // namespace dosya
