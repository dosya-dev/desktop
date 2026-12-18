// CI client for dosya-shell.dll as File Explorer uses it.
//
//   shell-client.exe <upload|sync|share|copylink> <path> [noinvoke]
//       activate the packaged COM command by CLSID, print title/icon/state,
//       then invoke it (unless noinvoke or the command is hidden)
//   shell-client.exe thumbdirect <path> <size>
//       activate the thumbnail class directly and ask for one thumbnail
//   shell-client.exe activate <aumid> <arguments>
//       start a packaged app the way the Share panel does (IApplicationActivationManager)
//   shell-client.exe thumbshell <path> <size>
//       ask the shell (IShellItemImageFactory, thumbnail only), which picks
//       the handler the way File Explorer does
// Thumbnail modes print "thumb=<w>x<h>" or "thumb-hr=0x...".
#define UNICODE
#include <windows.h>
#include <shobjidl_core.h>
#include <shlobj.h>
#include <thumbcache.h>
#include <cstdio>
#include <string>

static const CLSID CLSID_Upload = {0xa8a30c94, 0x441a, 0x40e8, {0x8d, 0x75, 0x97, 0x0d, 0x0c, 0xc2, 0x6e, 0xba}};
static const CLSID CLSID_Sync = {0x6adebb88, 0xba67, 0x4fae, {0xba, 0x41, 0x41, 0xe7, 0xd2, 0x54, 0xcf, 0x05}};
static const CLSID CLSID_Share = {0x77ed7ef9, 0x1786, 0x4230, {0xb8, 0x66, 0x93, 0xc8, 0x27, 0x27, 0xb1, 0x58}};
static const CLSID CLSID_CopyLink = {0x0f318236, 0x3551, 0x45ac, {0xaf, 0x27, 0x1f, 0xda, 0x9b, 0x54, 0xb1, 0x2a}};
static const CLSID CLSID_Thumb = {0x2811d025, 0x5fc5, 0x4fb6, {0x90, 0xd0, 0x66, 0x91, 0xfe, 0x55, 0x9f, 0x02}};

static int PrintBitmap(HRESULT hr, HBITMAP bmp) {
  if (FAILED(hr) || !bmp) {
    wprintf(L"thumb-hr=0x%08lX\n", static_cast<unsigned long>(hr));
    return 8;
  }
  BITMAP bm = {};
  GetObjectW(bmp, sizeof(bm), &bm);
  wprintf(L"thumb=%ldx%ld\n", bm.bmWidth, bm.bmHeight);
  DeleteObject(bmp);
  return 0;
}

static int Thumb(const std::wstring& mode, const wchar_t* path, UINT size) {
  IShellItem* item = nullptr;
  HRESULT hr = SHCreateItemFromParsingName(path, nullptr, IID_PPV_ARGS(&item));
  if (FAILED(hr)) return 5;
  HBITMAP bmp = nullptr;
  if (mode == L"thumbshell") {
    IShellItemImageFactory* f = nullptr;
    hr = item->QueryInterface(IID_PPV_ARGS(&f));
    if (SUCCEEDED(hr)) {
      SIZE s = {static_cast<LONG>(size), static_cast<LONG>(size)};
      hr = f->GetImage(s, SIIGBF_THUMBNAILONLY, &bmp);
      f->Release();
    }
  } else {
    IInitializeWithItem* init = nullptr;
    hr = CoCreateInstance(CLSID_Thumb, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&init));
    if (SUCCEEDED(hr)) hr = init->Initialize(item, STGM_READ);
    IThumbnailProvider* tp = nullptr;
    if (SUCCEEDED(hr)) hr = init->QueryInterface(IID_PPV_ARGS(&tp));
    WTS_ALPHATYPE alpha = WTSAT_UNKNOWN;
    if (SUCCEEDED(hr)) hr = tp->GetThumbnail(size, &bmp, &alpha);
    if (tp) tp->Release();
    if (init) init->Release();
  }
  item->Release();
  return PrintBitmap(hr, bmp);
}

int wmain(int argc, wchar_t** argv) {
  if (argc < 3) return 2;
  std::wstring mode = argv[1];
  HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(hr)) return 3;
  if (mode == L"activate" && argc > 3) {
    IApplicationActivationManager* mgr = nullptr;
    hr = CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER, IID_PPV_ARGS(&mgr));
    DWORD pid = 0;
    if (SUCCEEDED(hr)) hr = mgr->ActivateApplication(argv[2], argv[3], AO_NONE, &pid);
    wprintf(L"activate=0x%08lX pid=%lu\n", static_cast<unsigned long>(hr), pid);
    if (mgr) mgr->Release();
    if (SUCCEEDED(hr) && pid) {
      HANDLE p = OpenProcess(SYNCHRONIZE, FALSE, pid);
      if (p) {
        WaitForSingleObject(p, 60000);
        CloseHandle(p);
      }
    }
    CoUninitialize();
    return SUCCEEDED(hr) ? 0 : 9;
  }
  if (mode == L"thumbdirect" || mode == L"thumbshell") {
    int rc = Thumb(mode, argv[2], argc > 3 ? static_cast<UINT>(_wtoi(argv[3])) : 256);
    CoUninitialize();
    return rc;
  }
  const CLSID& clsid = mode == L"sync" ? CLSID_Sync : mode == L"share" ? CLSID_Share : mode == L"copylink" ? CLSID_CopyLink : CLSID_Upload;
  bool invoke = !(argc > 3 && std::wstring(argv[3]) == L"noinvoke");
  IExplorerCommand* cmd = nullptr;
  hr = CoCreateInstance(clsid, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&cmd));
  if (FAILED(hr)) {
    wprintf(L"CoCreateInstance failed 0x%08lX\n", static_cast<unsigned long>(hr));
    return 4;
  }
  PIDLIST_ABSOLUTE pidl = nullptr;
  hr = SHParseDisplayName(argv[2], nullptr, &pidl, 0, nullptr);
  if (FAILED(hr)) return 5;
  IShellItemArray* items = nullptr;
  hr = SHCreateShellItemArrayFromIDLists(1, const_cast<LPCITEMIDLIST*>(reinterpret_cast<LPITEMIDLIST*>(&pidl)), &items);
  if (FAILED(hr)) return 6;
  PWSTR title = nullptr;
  cmd->GetTitle(items, &title);
  PWSTR icon = nullptr;
  cmd->GetIcon(items, &icon);
  EXPCMDSTATE state = ECS_DISABLED;
  cmd->GetState(items, TRUE, &state);
  wprintf(L"title=%s\nicon=%s\nstate=%d\n", title ? title : L"", icon ? icon : L"", static_cast<int>(state));
  hr = S_OK;
  if (invoke && state == ECS_ENABLED) {
    hr = cmd->Invoke(items, nullptr);
    wprintf(L"invoke=0x%08lX\n", static_cast<unsigned long>(hr));
  }
  CoTaskMemFree(title);
  CoTaskMemFree(icon);
  items->Release();
  cmd->Release();
  CoTaskMemFree(pidl);
  CoUninitialize();
  return SUCCEEDED(hr) ? 0 : 7;
}
