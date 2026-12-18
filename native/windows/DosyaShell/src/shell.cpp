// dosya-shell.dll: dosya's File Explorer handlers, loaded through a package
// (the sparse identity package of the direct build, or the Store package).
//
// Menu commands (IExplorerCommand), shown in the top-level Windows 11 menu:
//   "Upload to dosya"    files and folders outside dosya
//   "Sync with dosya"    one folder outside dosya
//   "Share with dosya…"  one item inside a dosya folder (the drive or a synced folder)
//   "Copy dosya link"    one item inside a dosya folder
// Invoke does nothing but start dosya with a flag (src/main/win-shell/taskbar-model.ts):
//   --dosya-upload <paths...> | --dosya-upload-list <file> | --dosya-sync <folder>
//   --dosya-share <path> | --dosya-copy-link <path>
// so every rule (confirm screens, path checks, permissions) stays in the app.
//
// Thumbnails (IThumbnailProvider) for files in the dosya drive: the bytes come
// from the running app over a per-user named pipe, so Explorer never downloads
// a whole file just to draw its preview.
//
// Settings the app writes to HKCU\Software\dosya\Shell:
//   UploadTitle, SyncTitle, ShareTitle, CopyLinkTitle   menu titles in the app's language
//   Roots (REG_MULTI_SZ)   the dosya drive and every synced folder
//   LaunchMode = "activate"   start dosya through its package (tests; the Store build does it always)
//   Debug = 1 (DWORD)   thumbnail handler log in %LOCALAPPDATA%Low\dosya-shell.log (tests)

#ifndef UNICODE
#define UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <appmodel.h>
#include <shlobj.h>
#include <shobjidl_core.h>
#include <shlwapi.h>
#include <strsafe.h>
#include <thumbcache.h>
#include <wincodec.h>

#include <cstdarg>
#include <cstdio>
#include <algorithm>
#include <atomic>
#include <string>
#include <vector>

#pragma comment(lib, "shlwapi.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")
#pragma comment(lib, "user32.lib")
#pragma comment(lib, "gdi32.lib")
#pragma comment(lib, "windowscodecs.lib")

// Keep in step with package/AppxManifest.xml, build/appx-manifest.xml and
// src/main/win-shell/identity-model.test.ts.
// {A8A30C94-441A-40E8-8D75-970D0CC26EBA}
static const CLSID CLSID_Upload = {0xa8a30c94, 0x441a, 0x40e8, {0x8d, 0x75, 0x97, 0x0d, 0x0c, 0xc2, 0x6e, 0xba}};
// {6ADEBB88-BA67-4FAE-BA41-41E7D254CF05}
static const CLSID CLSID_Sync = {0x6adebb88, 0xba67, 0x4fae, {0xba, 0x41, 0x41, 0xe7, 0xd2, 0x54, 0xcf, 0x05}};
// {77ED7EF9-1786-4230-B866-93C82727B158}
static const CLSID CLSID_Share = {0x77ed7ef9, 0x1786, 0x4230, {0xb8, 0x66, 0x93, 0xc8, 0x27, 0x27, 0xb1, 0x58}};
// {0F318236-3551-45AC-AF27-1FDA9B54B12A}
static const CLSID CLSID_CopyLink = {0x0f318236, 0x3551, 0x45ac, {0xaf, 0x27, 0x1f, 0xda, 0x9b, 0x54, 0xb1, 0x2a}};
// {2811D025-5FC5-4FB6-90D0-6691FE559F02}
static const CLSID CLSID_Thumb = {0x2811d025, 0x5fc5, 0x4fb6, {0x90, 0xd0, 0x66, 0x91, 0xfe, 0x55, 0x9f, 0x02}};

static const wchar_t kSettingsKey[] = L"Software\\dosya\\Shell";

static HMODULE g_module = nullptr;
static std::atomic<long> g_objects{0};
static std::atomic<long> g_locks{0};

/** Command lines are capped at 32767 characters; past this a list file carries the paths. */
static const size_t kMaxInlineCommandLine = 30000;

static std::wstring ModuleDir() {
  wchar_t buf[MAX_PATH * 4];
  DWORD n = GetModuleFileNameW(g_module, buf, static_cast<DWORD>(std::size(buf)));
  std::wstring p(buf, n);
  size_t slash = p.find_last_of(L"\\/");
  return slash == std::wstring::npos ? std::wstring() : p.substr(0, slash);
}

/** dosya.exe: the DLL lives in <install>\resources, the exe in <install>. */
static std::wstring ExePath() {
  std::wstring dir = ModuleDir();
  size_t slash = dir.find_last_of(L"\\/");
  std::wstring install = slash == std::wstring::npos ? dir : dir.substr(0, slash);
  return install + L"\\dosya.exe";
}

static std::wstring ReadString(const wchar_t* value, const wchar_t* fallback) {
  wchar_t buf[256];
  DWORD size = sizeof(buf);
  if (RegGetValueW(HKEY_CURRENT_USER, kSettingsKey, value, RRF_RT_REG_SZ, nullptr, buf, &size) == ERROR_SUCCESS && buf[0]) {
    return buf;
  }
  return fallback;
}

/** The dosya drive and every synced folder, as the app last wrote them. */
static std::vector<std::wstring> ReadRoots() {
  std::vector<std::wstring> roots;
  DWORD size = 0;
  if (RegGetValueW(HKEY_CURRENT_USER, kSettingsKey, L"Roots", RRF_RT_REG_MULTI_SZ, nullptr, nullptr, &size) != ERROR_SUCCESS || size == 0) {
    return roots;
  }
  std::vector<wchar_t> buf(size / sizeof(wchar_t) + 2, L'\0');
  if (RegGetValueW(HKEY_CURRENT_USER, kSettingsKey, L"Roots", RRF_RT_REG_MULTI_SZ, nullptr, buf.data(), &size) != ERROR_SUCCESS) {
    return roots;
  }
  for (const wchar_t* p = buf.data(); *p; p += wcslen(p) + 1) {
    std::wstring r(p);
    while (r.size() > 3 && (r.back() == L'\\' || r.back() == L'/')) r.pop_back();
    if (!r.empty()) roots.push_back(r);
  }
  return roots;
}

/** `path` is `root` or inside it (case-insensitive, whole path segments). */
static bool IsUnder(const std::wstring& path, const std::wstring& root) {
  if (path.size() < root.size()) return false;
  if (CompareStringOrdinal(path.c_str(), static_cast<int>(root.size()), root.c_str(), static_cast<int>(root.size()), TRUE) != CSTR_EQUAL) {
    return false;
  }
  if (path.size() == root.size()) return true;
  wchar_t next = path[root.size()];
  return next == L'\\' || next == L'/' || root.back() == L'\\';
}

static bool InAnyRoot(const std::wstring& path, const std::vector<std::wstring>& roots) {
  for (const std::wstring& r : roots) {
    if (IsUnder(path, r)) return true;
  }
  return false;
}

/** One Windows command-line argument, quoted the way CommandLineToArgvW reads it. */
static std::wstring Quote(const std::wstring& s) {
  std::wstring out = L"\"";
  size_t backslashes = 0;
  for (wchar_t c : s) {
    if (c == L'\\') {
      backslashes++;
      continue;
    }
    if (c == L'"') out.append(backslashes * 2 + 1, L'\\');
    else out.append(backslashes, L'\\');
    backslashes = 0;
    out.push_back(c);
  }
  out.append(backslashes * 2, L'\\');
  out.push_back(L'"');
  return out;
}

static std::vector<std::wstring> SelectedPaths(IShellItemArray* items) {
  std::vector<std::wstring> paths;
  DWORD count = 0;
  if (!items || FAILED(items->GetCount(&count))) return paths;
  for (DWORD i = 0; i < count; i++) {
    IShellItem* item = nullptr;
    if (FAILED(items->GetItemAt(i, &item))) continue;
    PWSTR path = nullptr;
    if (SUCCEEDED(item->GetDisplayName(SIGDN_FILESYSPATH, &path)) && path) {
      paths.emplace_back(path);
      CoTaskMemFree(path);
    }
    item->Release();
  }
  return paths;
}

/** A UTF-8 file of paths, one per line, for selections too long for a command line. */
static bool WriteListFile(const std::vector<std::wstring>& paths, std::wstring* out) {
  wchar_t dir[MAX_PATH + 1];
  if (!GetTempPathW(MAX_PATH + 1, dir)) return false;
  wchar_t file[MAX_PATH + 1];
  if (!GetTempFileNameW(dir, L"dsy", 0, file)) return false;
  HANDLE h = CreateFileW(file, GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
  if (h == INVALID_HANDLE_VALUE) return false;
  bool ok = true;
  for (const std::wstring& p : paths) {
    int n = WideCharToMultiByte(CP_UTF8, 0, p.c_str(), static_cast<int>(p.size()), nullptr, 0, nullptr, nullptr);
    std::string line(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, p.c_str(), static_cast<int>(p.size()), line.data(), n, nullptr, nullptr);
    line.push_back('\n');
    DWORD written = 0;
    ok = ok && WriteFile(h, line.data(), static_cast<DWORD>(line.size()), &written, nullptr) && written == line.size();
  }
  CloseHandle(h);
  *out = file;
  return ok;
}

/**
 * Start dosya through its package (AUMID <family>!dosya). The Store build
 * needs this: its exe lives under WindowsApps, and a plain CreateProcess there
 * would start it without the package's identity and storage.
 */
static HRESULT Activate(const std::wstring& args) {
  UINT32 len = 0;
  if (GetCurrentPackageFamilyName(&len, nullptr) != ERROR_INSUFFICIENT_BUFFER) return E_FAIL;
  std::wstring family(len, L'\0');
  if (GetCurrentPackageFamilyName(&len, family.data()) != ERROR_SUCCESS) return E_FAIL;
  family.resize(wcslen(family.c_str()));
  std::wstring aumid = family + L"!dosya";
  IApplicationActivationManager* mgr = nullptr;
  HRESULT hr = CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER, IID_PPV_ARGS(&mgr));
  if (FAILED(hr)) return hr;
  DWORD pid = 0;
  hr = mgr->ActivateApplication(aumid.c_str(), args.c_str(), AO_NONE, &pid);
  mgr->Release();
  if (SUCCEEDED(hr) && pid) AllowSetForegroundWindow(pid);
  return hr;
}

static HRESULT Launch(const std::wstring& args) {
  std::wstring exe = ExePath();
  bool packagedExe = StrStrIW(exe.c_str(), L"\\WindowsApps\\") != nullptr;
  if (packagedExe || ReadString(L"LaunchMode", L"") == L"activate") return Activate(args);
  std::wstring cmd = Quote(exe) + L" " + args;
  STARTUPINFOW si = {sizeof(si)};
  PROCESS_INFORMATION pi = {};
  if (!CreateProcessW(exe.c_str(), cmd.data(), nullptr, nullptr, FALSE, 0, nullptr, nullptr, &si, &pi)) {
    return HRESULT_FROM_WIN32(GetLastError());
  }
  // Explorer may block a menu until the launch has been noticed; this is
  // the documented way to let the started app take the foreground.
  AllowSetForegroundWindow(pi.dwProcessId);
  CloseHandle(pi.hThread);
  CloseHandle(pi.hProcess);
  return S_OK;
}

enum class Kind { Upload, Sync, Share, CopyLink };

static const CLSID& ClsidOf(Kind k) {
  switch (k) {
    case Kind::Upload: return CLSID_Upload;
    case Kind::Sync: return CLSID_Sync;
    case Kind::Share: return CLSID_Share;
    default: return CLSID_CopyLink;
  }
}

class Command final : public IExplorerCommand {
 public:
  explicit Command(Kind kind) : kind_(kind) { g_objects++; }
  ~Command() { g_objects--; }

  // IUnknown
  IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(IExplorerCommand)) {
      *ppv = static_cast<IExplorerCommand*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return ++refs_; }
  IFACEMETHODIMP_(ULONG) Release() override {
    long n = --refs_;
    if (n == 0) delete this;
    return n;
  }

  // IExplorerCommand
  IFACEMETHODIMP GetTitle(IShellItemArray*, PWSTR* name) override {
    std::wstring t;
    switch (kind_) {
      case Kind::Upload: t = ReadString(L"UploadTitle", L"Upload to dosya"); break;
      case Kind::Sync: t = ReadString(L"SyncTitle", L"Sync with dosya"); break;
      case Kind::Share: t = ReadString(L"ShareTitle", L"Share with dosya…"); break;
      case Kind::CopyLink: t = ReadString(L"CopyLinkTitle", L"Copy dosya link"); break;
    }
    return SHStrDupW(t.c_str(), name);
  }
  IFACEMETHODIMP GetIcon(IShellItemArray*, PWSTR* icon) override {
    std::wstring res = ExePath() + L",0";
    return SHStrDupW(res.c_str(), icon);
  }
  IFACEMETHODIMP GetToolTip(IShellItemArray*, PWSTR* tip) override {
    *tip = nullptr;
    return E_NOTIMPL;
  }
  IFACEMETHODIMP GetCanonicalName(GUID* guid) override {
    *guid = ClsidOf(kind_);
    return S_OK;
  }
  IFACEMETHODIMP GetState(IShellItemArray* items, BOOL, EXPCMDSTATE* state) override {
    std::vector<std::wstring> paths = SelectedPaths(items);
    std::vector<std::wstring> roots = ReadRoots();
    bool anyInside = false;
    bool allInside = !paths.empty();
    for (const std::wstring& p : paths) {
      bool in = InAnyRoot(p, roots);
      anyInside = anyInside || in;
      allInside = allInside && in;
    }
    bool show = false;
    switch (kind_) {
      // Already in dosya: uploading or syncing it again makes no sense.
      case Kind::Upload: show = !paths.empty() && !anyInside; break;
      // "Sync with dosya" sets up one folder at a time.
      case Kind::Sync: show = paths.size() == 1 && !anyInside; break;
      // One item that dosya already has.
      case Kind::Share:
      case Kind::CopyLink: show = paths.size() == 1 && allInside; break;
    }
    *state = show ? ECS_ENABLED : ECS_HIDDEN;
    return S_OK;
  }
  IFACEMETHODIMP Invoke(IShellItemArray* items, IBindCtx*) override {
    std::vector<std::wstring> paths = SelectedPaths(items);
    if (paths.empty()) return S_OK;
    switch (kind_) {
      case Kind::Sync: return Launch(L"--dosya-sync " + Quote(paths[0]));
      case Kind::Share: return Launch(L"--dosya-share " + Quote(paths[0]));
      case Kind::CopyLink: return Launch(L"--dosya-copy-link " + Quote(paths[0]));
      case Kind::Upload: break;
    }
    std::wstring args = L"--dosya-upload";
    for (const std::wstring& p : paths) args += L" " + Quote(p);
    if (args.size() <= kMaxInlineCommandLine) return Launch(args);
    std::wstring list;
    if (!WriteListFile(paths, &list)) return E_FAIL;
    return Launch(L"--dosya-upload-list " + Quote(list));
  }
  IFACEMETHODIMP GetFlags(EXPCMDFLAGS* flags) override {
    *flags = ECF_DEFAULT;
    return S_OK;
  }
  IFACEMETHODIMP EnumSubCommands(IEnumExplorerCommand** e) override {
    *e = nullptr;
    return E_NOTIMPL;
  }

 private:
  std::atomic<long> refs_{1};
  Kind kind_;
};

// ── Thumbnails ──────────────────────────────────────────────────────────

/** Test-only trace (Debug = 1): which process ran the handler and where it stopped. */
static void Trace(const wchar_t* fmt, ...) {
  DWORD debug = 0, size = sizeof(debug);
  if (RegGetValueW(HKEY_CURRENT_USER, kSettingsKey, L"Debug", RRF_RT_REG_DWORD, nullptr, &debug, &size) != ERROR_SUCCESS || !debug) return;
  PWSTR low = nullptr;
  if (FAILED(SHGetKnownFolderPath(FOLDERID_LocalAppDataLow, 0, nullptr, &low))) return;
  std::wstring file = std::wstring(low) + L"\\dosya-shell.log";
  CoTaskMemFree(low);
  wchar_t line[1024];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf_s(line, _TRUNCATE, fmt, ap);
  va_end(ap);
  wchar_t exe[MAX_PATH] = L"";
  GetModuleFileNameW(nullptr, exe, MAX_PATH);
  FILE* f = nullptr;
  if (_wfopen_s(&f, file.c_str(), L"a, ccs=UTF-8") == 0 && f) {
    fwprintf(f, L"[%lu %s] %s\n", GetCurrentProcessId(), exe, line);
    fclose(f);
  }
}

/** Must match thumbPipeName() in src/main/win-drive/thumb-pipe.ts. */
static std::wstring ThumbPipeName() {
  wchar_t user[257];
  DWORD n = static_cast<DWORD>(std::size(user));
  if (!GetUserNameW(user, &n)) return L"";
  return std::wstring(L"\\\\.\\pipe\\dosya-drive-thumbs-") + user;
}

/** Overlapped read/write with a deadline, so a stuck app never hangs Explorer. */
static bool PipeIo(HANDLE pipe, bool write, void* buf, DWORD len, DWORD timeoutMs) {
  DWORD done = 0;
  while (done < len) {
    OVERLAPPED ov = {};
    ov.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!ov.hEvent) return false;
    BYTE* p = static_cast<BYTE*>(buf) + done;
    BOOL ok = write ? WriteFile(pipe, p, len - done, nullptr, &ov) : ReadFile(pipe, p, len - done, nullptr, &ov);
    if (!ok && GetLastError() != ERROR_IO_PENDING) {
      CloseHandle(ov.hEvent);
      return false;
    }
    if (WaitForSingleObject(ov.hEvent, timeoutMs) != WAIT_OBJECT_0) {
      CancelIoEx(pipe, &ov);
      DWORD ignored = 0;
      GetOverlappedResult(pipe, &ov, &ignored, TRUE);
      CloseHandle(ov.hEvent);
      return false;
    }
    DWORD got = 0;
    BOOL res = GetOverlappedResult(pipe, &ov, &got, FALSE);
    CloseHandle(ov.hEvent);
    if (!res || got == 0) return false;
    done += got;
  }
  return true;
}

/**
 * Ask the running app for a thumbnail of `path` at about `size` pixels.
 * Request: u32 size, u32 byte length, UTF-8 path. Reply: u32 length, image bytes
 * (length 0: none).
 */
static bool FetchThumb(const std::wstring& path, UINT size, std::vector<BYTE>* out) {
  std::wstring name = ThumbPipeName();
  if (name.empty()) return false;
  if (!WaitNamedPipeW(name.c_str(), 1000)) {
    Trace(L"WaitNamedPipe %s failed %lu", name.c_str(), GetLastError());
    return false;
  }
  HANDLE pipe = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                            FILE_FLAG_OVERLAPPED | SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION, nullptr);
  if (pipe == INVALID_HANDLE_VALUE) {
    Trace(L"open pipe failed %lu", GetLastError());
    return false;
  }
  int n = WideCharToMultiByte(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), nullptr, 0, nullptr, nullptr);
  std::string utf8(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, path.c_str(), static_cast<int>(path.size()), utf8.data(), n, nullptr, nullptr);
  UINT32 header[2] = {size, static_cast<UINT32>(utf8.size())};
  bool ok = PipeIo(pipe, true, header, sizeof(header), 2000) && PipeIo(pipe, true, utf8.data(), static_cast<DWORD>(utf8.size()), 2000);
  UINT32 len = 0;
  ok = ok && PipeIo(pipe, false, &len, sizeof(len), 20000);
  if (ok && len > 0 && len <= 16 * 1024 * 1024) {
    out->resize(len);
    ok = PipeIo(pipe, false, out->data(), len, 20000);
  } else {
    ok = false;
  }
  CloseHandle(pipe);
  return ok;
}

/** Decode (PNG, JPEG, WebP...) with WIC and scale to fit cx, as a 32-bit top-down DIB. */
static HRESULT DecodeToBitmap(const std::vector<BYTE>& bytes, UINT cx, HBITMAP* out) {
  IWICImagingFactory* factory = nullptr;
  HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER, IID_PPV_ARGS(&factory));
  if (FAILED(hr)) return hr;
  IStream* stream = SHCreateMemStream(bytes.data(), static_cast<UINT>(bytes.size()));
  IWICBitmapDecoder* decoder = nullptr;
  IWICBitmapFrameDecode* frame = nullptr;
  IWICBitmapScaler* scaler = nullptr;
  IWICFormatConverter* converter = nullptr;
  UINT w = 0, h = 0;
  hr = stream ? S_OK : E_OUTOFMEMORY;
  if (SUCCEEDED(hr)) hr = factory->CreateDecoderFromStream(stream, nullptr, WICDecodeMetadataCacheOnDemand, &decoder);
  if (SUCCEEDED(hr)) hr = decoder->GetFrame(0, &frame);
  if (SUCCEEDED(hr)) hr = frame->GetSize(&w, &h);
  if (SUCCEEDED(hr) && (w == 0 || h == 0)) hr = E_FAIL;
  UINT tw = w, th = h;
  if (SUCCEEDED(hr) && (w > cx || h > cx)) {
    if (w >= h) {
      tw = cx;
      th = std::max<UINT>(1, static_cast<UINT>(static_cast<double>(h) * cx / w));
    } else {
      th = cx;
      tw = std::max<UINT>(1, static_cast<UINT>(static_cast<double>(w) * cx / h));
    }
  }
  if (SUCCEEDED(hr)) hr = factory->CreateBitmapScaler(&scaler);
  if (SUCCEEDED(hr)) hr = scaler->Initialize(frame, tw, th, WICBitmapInterpolationModeFant);
  if (SUCCEEDED(hr)) hr = factory->CreateFormatConverter(&converter);
  if (SUCCEEDED(hr)) hr = converter->Initialize(scaler, GUID_WICPixelFormat32bppBGRA, WICBitmapDitherTypeNone, nullptr, 0, WICBitmapPaletteTypeCustom);
  if (SUCCEEDED(hr)) {
    BITMAPINFO bmi = {};
    bmi.bmiHeader.biSize = sizeof(bmi.bmiHeader);
    bmi.bmiHeader.biWidth = static_cast<LONG>(tw);
    bmi.bmiHeader.biHeight = -static_cast<LONG>(th);
    bmi.bmiHeader.biPlanes = 1;
    bmi.bmiHeader.biBitCount = 32;
    bmi.bmiHeader.biCompression = BI_RGB;
    void* bits = nullptr;
    HBITMAP bmp = CreateDIBSection(nullptr, &bmi, DIB_RGB_COLORS, &bits, nullptr, 0);
    if (!bmp) {
      hr = E_OUTOFMEMORY;
    } else {
      hr = converter->CopyPixels(nullptr, tw * 4, tw * th * 4, static_cast<BYTE*>(bits));
      if (SUCCEEDED(hr)) *out = bmp;
      else DeleteObject(bmp);
    }
  }
  if (converter) converter->Release();
  if (scaler) scaler->Release();
  if (frame) frame->Release();
  if (decoder) decoder->Release();
  if (stream) stream->Release();
  factory->Release();
  return hr;
}

class Thumb final : public IInitializeWithItem, public IThumbnailProvider {
 public:
  Thumb() { g_objects++; }
  ~Thumb() { g_objects--; }

  IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    {
      wchar_t g[64];
      StringFromGUID2(riid, g, 64);
      Trace(L"Thumb QI %s", g);
    }
    if (riid == IID_IUnknown || riid == IID_IInitializeWithItem) {
      *ppv = static_cast<IInitializeWithItem*>(this);
    } else if (riid == IID_IThumbnailProvider) {
      *ppv = static_cast<IThumbnailProvider*>(this);
    } else {
      *ppv = nullptr;
      return E_NOINTERFACE;
    }
    AddRef();
    return S_OK;
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return ++refs_; }
  IFACEMETHODIMP_(ULONG) Release() override {
    long n = --refs_;
    if (n == 0) delete this;
    return n;
  }

  IFACEMETHODIMP Initialize(IShellItem* item, DWORD) override {
    PWSTR path = nullptr;
    HRESULT hr = item->GetDisplayName(SIGDN_FILESYSPATH, &path);
    Trace(L"Initialize hr=0x%08lX path=%s", static_cast<unsigned long>(hr), SUCCEEDED(hr) && path ? path : L"");
    if (FAILED(hr)) return hr;
    path_ = path;
    CoTaskMemFree(path);
    return S_OK;
  }

  IFACEMETHODIMP GetThumbnail(UINT cx, HBITMAP* bmp, WTS_ALPHATYPE* alpha) override {
    if (!bmp || !alpha || path_.empty()) return E_INVALIDARG;
    std::vector<BYTE> bytes;
    if (!FetchThumb(path_, cx, &bytes)) {
      Trace(L"GetThumbnail cx=%u: no bytes from dosya", cx);
      return E_FAIL;
    }
    HRESULT hr = DecodeToBitmap(bytes, cx ? cx : 256, bmp);
    Trace(L"GetThumbnail cx=%u bytes=%zu decode=0x%08lX", cx, bytes.size(), static_cast<unsigned long>(hr));
    if (SUCCEEDED(hr)) *alpha = WTSAT_ARGB;
    return hr;
  }

 private:
  std::atomic<long> refs_{1};
  std::wstring path_;
};

// ── COM plumbing ────────────────────────────────────────────────────────

class Factory final : public IClassFactory {
 public:
  explicit Factory(const CLSID& clsid) : clsid_(clsid) {}
  IFACEMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IClassFactory) {
      *ppv = static_cast<IClassFactory*>(this);
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  IFACEMETHODIMP_(ULONG) AddRef() override { return ++refs_; }
  IFACEMETHODIMP_(ULONG) Release() override {
    long n = --refs_;
    if (n == 0) delete this;
    return n;
  }
  IFACEMETHODIMP CreateInstance(IUnknown* outer, REFIID riid, void** ppv) override {
    if (outer) return CLASS_E_NOAGGREGATION;
    if (clsid_ == CLSID_Thumb) {
      Trace(L"Thumb CreateInstance");
      Thumb* t = new (std::nothrow) Thumb();
      if (!t) return E_OUTOFMEMORY;
      HRESULT hr = t->QueryInterface(riid, ppv);
      t->Release();
      return hr;
    }
    Kind kind = clsid_ == CLSID_Sync ? Kind::Sync : clsid_ == CLSID_Share ? Kind::Share : clsid_ == CLSID_CopyLink ? Kind::CopyLink : Kind::Upload;
    Command* c = new (std::nothrow) Command(kind);
    if (!c) return E_OUTOFMEMORY;
    HRESULT hr = c->QueryInterface(riid, ppv);
    c->Release();
    return hr;
  }
  IFACEMETHODIMP LockServer(BOOL lock) override {
    if (lock) g_locks++;
    else g_locks--;
    return S_OK;
  }

 private:
  std::atomic<long> refs_{1};
  CLSID clsid_;
};

extern "C" BOOL WINAPI DllMain(HINSTANCE instance, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_module = instance;
    DisableThreadLibraryCalls(instance);
  }
  return TRUE;
}

extern "C" HRESULT __stdcall DllGetClassObject(REFCLSID clsid, REFIID riid, void** ppv) {
  if (!ppv) return E_POINTER;
  *ppv = nullptr;
  if (clsid != CLSID_Upload && clsid != CLSID_Sync && clsid != CLSID_Share && clsid != CLSID_CopyLink && clsid != CLSID_Thumb) {
    return CLASS_E_CLASSNOTAVAILABLE;
  }
  Factory* f = new (std::nothrow) Factory(clsid);
  if (!f) return E_OUTOFMEMORY;
  HRESULT hr = f->QueryInterface(riid, ppv);
  f->Release();
  return hr;
}

extern "C" HRESULT __stdcall DllCanUnloadNow() {
  return g_objects == 0 && g_locks == 0 ? S_OK : S_FALSE;
}
