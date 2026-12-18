// dosya drive: the Windows Cloud Files API (cfapi) bridge for the Electron
// main process. Plain Node-API (C), no node-addon-api, built by
// scripts/build-cloud-files-addon.mjs with MSVC.
//
// What lives here is only what JavaScript cannot do: register the sync root
// with the shell, connect to the cloud filter, create and update
// placeholders, and turn cfapi callbacks (which arrive on filter worker
// threads) into calls on the JS thread. Every decision - what to list, where
// bytes come from, whether a delete or rename is allowed - is made in
// src/main/win-drive/ in TypeScript.
//
// Threading: callbacks are queued to JS through one napi_threadsafe_function
// per connection and answered later with CfExecute from the JS thread, which
// cfapi allows (the transfer key stays valid until answered or timed out).
// Deletes and renames issued by this very process are acknowledged here,
// without JS: the JS thread may be the one waiting on that delete, and
// routing its own notification back to it would deadlock until the 60 s
// cfapi timeout.

#ifndef UNICODE
#define UNICODE
#endif
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <winternl.h>  // NTSTATUS, which cfapi.h uses and lean headers leave out
#include <cfapi.h>
#include <sddl.h>

// The size cfapi expects in CF_OPERATION_PARAMETERS.ParamSize for one union
// member. The Windows samples use this macro; some SDK configurations do not
// define it, so it is spelled out here the same way.
#ifndef CF_SIZE_OF_OP_PARAM
#define CF_SIZE_OF_OP_PARAM(field) \
  (FIELD_OFFSET(CF_OPERATION_PARAMETERS, field) + RTL_FIELD_SIZE(CF_OPERATION_PARAMETERS, field))
#endif

#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Collections.h>
#include <winrt/Windows.Storage.h>
#include <winrt/Windows.Storage.Provider.h>
#include <winrt/Windows.Security.Cryptography.h>
#include <winrt/Windows.ApplicationModel.h>
#include <winrt/Windows.ApplicationModel.Activation.h>
#include <winrt/Windows.ApplicationModel.DataTransfer.h>
#include <winrt/Windows.ApplicationModel.DataTransfer.ShareTarget.h>
#include <appmodel.h>
#include <shobjidl_core.h>
#include "../../common/sync-root.h"

#include <node_api.h>

#include <cstring>
#include <memory>
#include <string>
#include <thread>
#include <vector>

#pragma comment(lib, "cldapi.lib")
#pragma comment(lib, "windowsapp.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "advapi32.lib")

namespace {

constexpr LONG kStatusSuccess = 0x00000000L;
constexpr LONG kStatusUnsuccessful = static_cast<LONG>(0xC0000001L);
constexpr LONG kStatusCloudFileAccessDenied = static_cast<LONG>(0xC000CF18L);
constexpr LONG kStatusCloudFileNetworkUnavailable = static_cast<LONG>(0xC000CF07L);

// ── small helpers ─────────────────────────────────────────────────────

std::wstring Utf8ToWide(const std::string& s) {
  if (s.empty()) return std::wstring();
  int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
  std::wstring w(n, L'\0');
  MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), w.data(), n);
  return w;
}

std::string WideToUtf8(const wchar_t* w, size_t len) {
  if (!w || len == 0) return std::string();
  int n = WideCharToMultiByte(CP_UTF8, 0, w, static_cast<int>(len), nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w, static_cast<int>(len), s.data(), n, nullptr, nullptr);
  return s;
}

std::string WideToUtf8(const wchar_t* w) { return w ? WideToUtf8(w, wcslen(w)) : std::string(); }

std::string HrMessage(const char* what, HRESULT hr) {
  char buf[64];
  snprintf(buf, sizeof(buf), " (0x%08lX)", static_cast<unsigned long>(hr));
  return std::string(what) + buf;
}

napi_value Undefined(napi_env env) {
  napi_value v;
  napi_get_undefined(env, &v);
  return v;
}

bool Throw(napi_env env, const std::string& msg) {
  napi_throw_error(env, nullptr, msg.c_str());
  return false;
}

bool GetString(napi_env env, napi_value v, std::string* out) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, v, nullptr, 0, &len) != napi_ok) return false;
  out->assign(len, '\0');
  size_t written = 0;
  if (napi_get_value_string_utf8(env, v, out->data(), len + 1, &written) != napi_ok) return false;
  out->resize(written);
  return true;
}

bool GetWString(napi_env env, napi_value v, std::wstring* out) {
  std::string s;
  if (!GetString(env, v, &s)) return false;
  *out = Utf8ToWide(s);
  return true;
}

napi_value Prop(napi_env env, napi_value obj, const char* name) {
  napi_value v = nullptr;
  napi_get_named_property(env, obj, name, &v);
  return v;
}

bool IsType(napi_env env, napi_value v, napi_valuetype t) {
  napi_valuetype got;
  return v && napi_typeof(env, v, &got) == napi_ok && got == t;
}

bool GetStringProp(napi_env env, napi_value obj, const char* name, std::string* out) {
  napi_value v = Prop(env, obj, name);
  return IsType(env, v, napi_string) && GetString(env, v, out);
}

bool GetWStringProp(napi_env env, napi_value obj, const char* name, std::wstring* out) {
  napi_value v = Prop(env, obj, name);
  return IsType(env, v, napi_string) && GetWString(env, v, out);
}

double GetNumberProp(napi_env env, napi_value obj, const char* name, double fallback) {
  napi_value v = Prop(env, obj, name);
  double d = fallback;
  if (IsType(env, v, napi_number)) napi_get_value_double(env, v, &d);
  return d;
}

bool GetBoolProp(napi_env env, napi_value obj, const char* name, bool fallback) {
  napi_value v = Prop(env, obj, name);
  bool b = fallback;
  if (IsType(env, v, napi_boolean)) napi_get_value_bool(env, v, &b);
  return b;
}

void SetString(napi_env env, napi_value obj, const char* name, const std::string& s) {
  napi_value v;
  napi_create_string_utf8(env, s.c_str(), s.size(), &v);
  napi_set_named_property(env, obj, name, v);
}

void SetNumber(napi_env env, napi_value obj, const char* name, double d) {
  napi_value v;
  napi_create_double(env, d, &v);
  napi_set_named_property(env, obj, name, v);
}

void SetBool(napi_env env, napi_value obj, const char* name, bool b) {
  napi_value v;
  napi_get_boolean(env, b, &v);
  napi_set_named_property(env, obj, name, v);
}

// 64-bit keys travel through JS as decimal strings: a double cannot hold them.
std::string KeyToString(LONGLONG k) { return std::to_string(k); }

bool ParseKey(napi_env env, napi_value v, LONGLONG* out) {
  std::string s;
  if (!IsType(env, v, napi_string) || !GetString(env, v, &s) || s.empty()) return false;
  try {
    *out = std::stoll(s);
  } catch (...) {
    return false;
  }
  return true;
}

LARGE_INTEGER MsToFileTime(double ms) {
  // FILETIME: 100 ns since 1601-01-01. Unix epoch is 11644473600 s later.
  LARGE_INTEGER li;
  li.QuadPart = static_cast<LONGLONG>(ms * 10000.0) + 116444736000000000LL;
  return li;
}

CF_FS_METADATA Metadata(double sizeBytes, double mtimeMs, bool isDirectory) {
  CF_FS_METADATA md = {};
  LARGE_INTEGER t = MsToFileTime(mtimeMs > 0 ? mtimeMs : 0);
  md.BasicInfo.CreationTime = t;
  md.BasicInfo.LastWriteTime = t;
  md.BasicInfo.ChangeTime = t;
  md.BasicInfo.LastAccessTime = t;
  md.BasicInfo.FileAttributes = isDirectory ? FILE_ATTRIBUTE_DIRECTORY : FILE_ATTRIBUTE_NORMAL;
  md.FileSize.QuadPart = isDirectory ? 0 : static_cast<LONGLONG>(sizeBytes);
  return md;
}

// ── placeholder entries from JS ───────────────────────────────────────

struct Entry {
  std::wstring name;
  std::string identity;
  bool isDirectory = false;
  double size = 0;
  double mtimeMs = 0;
};

bool ReadEntries(napi_env env, napi_value arr, std::vector<Entry>* out) {
  bool isArray = false;
  if (napi_is_array(env, arr, &isArray) != napi_ok || !isArray) return Throw(env, "entries must be an array");
  uint32_t n = 0;
  napi_get_array_length(env, arr, &n);
  out->reserve(n);
  for (uint32_t i = 0; i < n; i++) {
    napi_value item;
    napi_get_element(env, arr, i, &item);
    Entry e;
    if (!GetWStringProp(env, item, "name", &e.name) || e.name.empty()) return Throw(env, "entry.name is required");
    if (!GetStringProp(env, item, "identity", &e.identity) || e.identity.empty() || e.identity.size() > 4000)
      return Throw(env, "entry.identity is required (at most 4000 bytes)");
    e.isDirectory = GetBoolProp(env, item, "isDirectory", false);
    e.size = GetNumberProp(env, item, "size", 0);
    e.mtimeMs = GetNumberProp(env, item, "mtimeMs", 0);
    out->push_back(std::move(e));
  }
  return true;
}

std::vector<CF_PLACEHOLDER_CREATE_INFO> CreateInfos(const std::vector<Entry>& entries) {
  std::vector<CF_PLACEHOLDER_CREATE_INFO> infos(entries.size());
  for (size_t i = 0; i < entries.size(); i++) {
    const Entry& e = entries[i];
    CF_PLACEHOLDER_CREATE_INFO& c = infos[i];
    c = {};
    c.RelativeFileName = e.name.c_str();
    c.FsMetadata = Metadata(e.size, e.mtimeMs, e.isDirectory);
    c.FileIdentity = e.identity.data();
    c.FileIdentityLength = static_cast<DWORD>(e.identity.size());
    // In sync from birth: the cloud is the source. A folder is left open for
    // on-demand population, so its contents are listed when first opened.
    c.Flags = CF_PLACEHOLDER_CREATE_FLAG_MARK_IN_SYNC;
  }
  return infos;
}

napi_value Results(napi_env env, const std::vector<CF_PLACEHOLDER_CREATE_INFO>& infos) {
  napi_value arr;
  napi_create_array_with_length(env, infos.size(), &arr);
  for (size_t i = 0; i < infos.size(); i++) {
    napi_value v;
    napi_create_double(env, static_cast<double>(infos[i].Result), &v);
    napi_set_element(env, arr, static_cast<uint32_t>(i), v);
  }
  return arr;
}

// ── callbacks → JS ────────────────────────────────────────────────────

enum class Kind { FetchPlaceholders, FetchData, CancelFetchData, NotifyDelete, NotifyRename, NotifyDehydrate };

const char* KindName(Kind k) {
  switch (k) {
    case Kind::FetchPlaceholders: return "fetchPlaceholders";
    case Kind::FetchData: return "fetchData";
    case Kind::CancelFetchData: return "cancelFetchData";
    case Kind::NotifyDelete: return "notifyDelete";
    case Kind::NotifyRename: return "notifyRename";
    case Kind::NotifyDehydrate: return "notifyDehydrate";
  }
  return "unknown";
}

struct Request {
  Kind kind;
  LONGLONG connectionKey = 0;
  LONGLONG transferKey = 0;
  LONGLONG requestKey = 0;
  std::string path;       // full path, as cfapi normalized it
  std::string identity;   // the placeholder's own identity bytes
  std::string targetPath; // rename only
  std::string pattern;    // fetchPlaceholders only
  double offset = 0;
  double length = 0;
  double fileSize = 0;
  bool isDirectory = false;
  std::string processImage;
};

struct Connection {
  napi_threadsafe_function tsfn = nullptr;
  CF_CONNECTION_KEY key = {};
  std::wstring rootPath;
  std::wstring volumeDos;  // "C:" - NormalizedPath has no drive letter
};

// One process, one drive: the connection is a singleton. Its pointer is the
// cfapi CallbackContext.
Connection* g_conn = nullptr;

void CallJs(napi_env env, napi_value jsCallback, void* /*context*/, void* data) {
  std::unique_ptr<Request> req(static_cast<Request*>(data));
  if (!env || !jsCallback) return;
  napi_value obj;
  napi_create_object(env, &obj);
  SetString(env, obj, "connectionKey", KeyToString(req->connectionKey));
  SetString(env, obj, "transferKey", KeyToString(req->transferKey));
  SetString(env, obj, "requestKey", KeyToString(req->requestKey));
  SetString(env, obj, "path", req->path);
  SetString(env, obj, "identity", req->identity);
  if (!req->targetPath.empty()) SetString(env, obj, "targetPath", req->targetPath);
  if (!req->pattern.empty()) SetString(env, obj, "pattern", req->pattern);
  SetNumber(env, obj, "offset", req->offset);
  SetNumber(env, obj, "length", req->length);
  SetNumber(env, obj, "fileSize", req->fileSize);
  SetBool(env, obj, "isDirectory", req->isDirectory);
  if (!req->processImage.empty()) SetString(env, obj, "processImage", req->processImage);
  napi_value kind;
  napi_create_string_utf8(env, KindName(req->kind), NAPI_AUTO_LENGTH, &kind);
  napi_value argv[2] = {kind, obj};
  napi_value global;
  napi_get_global(env, &global);
  napi_value result;
  napi_call_function(env, global, jsCallback, 2, argv, &result);
}

std::string FullPath(const CF_CALLBACK_INFO* info, const wchar_t* normalized) {
  // NormalizedPath is "\dir\file" relative to the volume; prefix "C:".
  std::wstring full = info->VolumeDosName ? std::wstring(info->VolumeDosName) : std::wstring();
  if (normalized) full += normalized;
  return WideToUtf8(full.c_str(), full.size());
}

Request* NewRequest(Kind kind, const CF_CALLBACK_INFO* info) {
  auto* r = new Request();
  r->kind = kind;
  r->connectionKey = info->ConnectionKey.Internal;
  r->transferKey = info->TransferKey.QuadPart;
  r->requestKey = info->RequestKey.QuadPart;
  r->path = FullPath(info, info->NormalizedPath);
  if (info->FileIdentity && info->FileIdentityLength)
    r->identity.assign(static_cast<const char*>(info->FileIdentity), info->FileIdentityLength);
  r->fileSize = static_cast<double>(info->FileSize.QuadPart);
  if (info->ProcessInfo && info->ProcessInfo->ImagePath) r->processImage = WideToUtf8(info->ProcessInfo->ImagePath);
  return r;
}

bool FromThisProcess(const CF_CALLBACK_INFO* info) {
  return info->ProcessInfo && info->ProcessInfo->ProcessId == GetCurrentProcessId();
}

void Queue(Request* r) {
  if (!g_conn || !g_conn->tsfn ||
      napi_call_threadsafe_function(g_conn->tsfn, r, napi_tsfn_nonblocking) != napi_ok) {
    delete r;
  }
}

void AckDelete(const CF_CALLBACK_INFO* info, LONG status) {
  CF_OPERATION_INFO op = {};
  op.StructSize = sizeof(op);
  op.Type = CF_OPERATION_TYPE_ACK_DELETE;
  op.ConnectionKey = info->ConnectionKey;
  op.TransferKey = info->TransferKey;
  op.RequestKey = info->RequestKey;
  CF_OPERATION_PARAMETERS p = {};
  p.ParamSize = CF_SIZE_OF_OP_PARAM(AckDelete);
  p.AckDelete.CompletionStatus = status;
  CfExecute(&op, &p);
}

void AckRename(const CF_CALLBACK_INFO* info, LONG status) {
  CF_OPERATION_INFO op = {};
  op.StructSize = sizeof(op);
  op.Type = CF_OPERATION_TYPE_ACK_RENAME;
  op.ConnectionKey = info->ConnectionKey;
  op.TransferKey = info->TransferKey;
  op.RequestKey = info->RequestKey;
  CF_OPERATION_PARAMETERS p = {};
  p.ParamSize = CF_SIZE_OF_OP_PARAM(AckRename);
  p.AckRename.CompletionStatus = status;
  CfExecute(&op, &p);
}

void CALLBACK OnFetchPlaceholders(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* params) {
  Request* r = NewRequest(Kind::FetchPlaceholders, info);
  r->isDirectory = true;
  if (params->FetchPlaceholders.Pattern) r->pattern = WideToUtf8(params->FetchPlaceholders.Pattern);
  Queue(r);
}

void CALLBACK OnFetchData(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* params) {
  Request* r = NewRequest(Kind::FetchData, info);
  r->offset = static_cast<double>(params->FetchData.RequiredFileOffset.QuadPart);
  r->length = static_cast<double>(params->FetchData.RequiredLength.QuadPart);
  Queue(r);
}

void CALLBACK OnCancelFetchData(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* params) {
  Request* r = NewRequest(Kind::CancelFetchData, info);
  r->offset = static_cast<double>(params->Cancel.FetchData.FileOffset.QuadPart);
  r->length = static_cast<double>(params->Cancel.FetchData.Length.QuadPart);
  Queue(r);
}

void CALLBACK OnNotifyDelete(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* params) {
  if (FromThisProcess(info)) {
    AckDelete(info, kStatusSuccess);
    return;
  }
  Request* r = NewRequest(Kind::NotifyDelete, info);
  r->isDirectory = (params->Delete.Flags & CF_CALLBACK_DELETE_FLAG_IS_DIRECTORY) != 0;
  Queue(r);
}

void CALLBACK OnNotifyRename(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* params) {
  if (FromThisProcess(info)) {
    AckRename(info, kStatusSuccess);
    return;
  }
  Request* r = NewRequest(Kind::NotifyRename, info);
  r->isDirectory = (params->Rename.Flags & CF_CALLBACK_RENAME_FLAG_IS_DIRECTORY) != 0;
  r->targetPath = FullPath(info, params->Rename.TargetPath);
  Queue(r);
}

void CALLBACK OnNotifyDehydrate(const CF_CALLBACK_INFO* info, const CF_CALLBACK_PARAMETERS* /*params*/) {
  // "Free up space": always allowed, the bytes are in the cloud.
  CF_OPERATION_INFO op = {};
  op.StructSize = sizeof(op);
  op.Type = CF_OPERATION_TYPE_ACK_DEHYDRATE;
  op.ConnectionKey = info->ConnectionKey;
  op.TransferKey = info->TransferKey;
  op.RequestKey = info->RequestKey;
  CF_OPERATION_PARAMETERS p = {};
  p.ParamSize = CF_SIZE_OF_OP_PARAM(AckDehydrate);
  p.AckDehydrate.CompletionStatus = kStatusSuccess;
  p.AckDehydrate.FileIdentity = info->FileIdentity;
  p.AckDehydrate.FileIdentityLength = info->FileIdentityLength;
  CfExecute(&op, &p);
}

// ── exported functions ───────────────────────────────────────────────

napi_value* Args(napi_env env, napi_callback_info cbinfo, size_t want, napi_value* argv) {
  size_t argc = want;
  napi_get_cb_info(env, cbinfo, &argc, argv, nullptr, nullptr);
  for (size_t i = argc; i < want; i++) argv[i] = Undefined(env);
  return argv;
}

std::wstring CurrentUserSid() {
  HANDLE token = nullptr;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return L"";
  DWORD len = 0;
  GetTokenInformation(token, TokenUser, nullptr, 0, &len);
  std::vector<BYTE> buf(len);
  std::wstring out;
  if (GetTokenInformation(token, TokenUser, buf.data(), len, &len)) {
    LPWSTR s = nullptr;
    if (ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(buf.data())->User.Sid, &s)) {
      out = s;
      LocalFree(s);
    }
  }
  CloseHandle(token);
  return out;
}

// syncRootId(accountId) -> "dosya!<SID>!<accountId>", the id format the shell expects.
napi_value SyncRootId(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[1];
  Args(env, cbinfo, 1, argv);
  std::wstring account;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &account) || account.empty()) {
    Throw(env, "accountId is required");
    return nullptr;
  }
  std::wstring id = L"dosya!" + CurrentUserSid() + L"!" + account;
  napi_value v;
  std::string s = WideToUtf8(id.c_str(), id.size());
  napi_create_string_utf8(env, s.c_str(), s.size(), &v);
  return v;
}

// WinRT registration runs on a worker thread: the async .get() calls must
// not run on the JS thread (which may be an STA) and may take a moment.
struct RegisterWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  bool unregister = false;
  std::wstring id, path, displayName, iconResource, version, recycleBinUri;
  std::string error;
};

void RegisterExecute(napi_env /*env*/, void* data) {
  auto* w = static_cast<RegisterWork*>(data);
  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (...) {
    // Already initialised on this pool thread: fine.
  }
  try {
    using namespace winrt::Windows::Storage;
    using namespace winrt::Windows::Storage::Provider;
    if (w->unregister) {
      StorageProviderSyncRootManager::Unregister(w->id);
      return;
    }
    dosya::SyncRootSpec spec{w->id, w->path, w->displayName, w->iconResource, w->version, w->recycleBinUri};
    dosya::RegisterSyncRoot(spec);
  } catch (const winrt::hresult_error& e) {
    w->error = HrMessage(WideToUtf8(e.message().c_str()).c_str(), e.code());
  } catch (...) {
    w->error = "sync root registration failed";
  }
}

void RegisterComplete(napi_env env, napi_status /*status*/, void* data) {
  std::unique_ptr<RegisterWork> w(static_cast<RegisterWork*>(data));
  if (w->error.empty()) {
    napi_resolve_deferred(env, w->deferred, Undefined(env));
  } else {
    napi_value msg, err;
    napi_create_string_utf8(env, w->error.c_str(), w->error.size(), &msg);
    napi_create_error(env, nullptr, msg, &err);
    napi_reject_deferred(env, w->deferred, err);
  }
  napi_delete_async_work(env, w->work);
}

napi_value QueueRegisterWork(napi_env env, RegisterWork* w) {
  napi_value promise, name;
  napi_create_promise(env, &w->deferred, &promise);
  napi_create_string_utf8(env, "dosyaSyncRoot", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, RegisterExecute, RegisterComplete, w, &w->work);
  napi_queue_async_work(env, w->work);
  return promise;
}

// register({ id, path, displayName, iconResource, version, recycleBinUri? }) -> Promise<void>
napi_value Register(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[1];
  Args(env, cbinfo, 1, argv);
  auto* w = new RegisterWork();
  if (!IsType(env, argv[0], napi_object) || !GetWStringProp(env, argv[0], "id", &w->id) ||
      !GetWStringProp(env, argv[0], "path", &w->path) || !GetWStringProp(env, argv[0], "displayName", &w->displayName) ||
      !GetWStringProp(env, argv[0], "iconResource", &w->iconResource) || !GetWStringProp(env, argv[0], "version", &w->version)) {
    delete w;
    Throw(env, "register needs id, path, displayName, iconResource and version");
    return nullptr;
  }
  GetWStringProp(env, argv[0], "recycleBinUri", &w->recycleBinUri);
  return QueueRegisterWork(env, w);
}

// runInPackage(aumid, args, timeoutMs) -> Promise<number>: start the packaged
// app (AUMID) with these arguments, the way the Share panel does, and resolve
// with its exit code (-1 on timeout). A process started like this has the
// package's identity, which a plain launch of dosya.exe does not.
struct RunWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  std::wstring aumid, args;
  DWORD timeoutMs = 60000;
  long exitCode = -1;
  std::string error;
};

void RunExecute(napi_env, void* data) {
  auto* w = static_cast<RunWork*>(data);
  try {
    winrt::init_apartment(winrt::apartment_type::multi_threaded);
  } catch (...) {
  }
  winrt::com_ptr<IApplicationActivationManager> mgr;
  HRESULT hr = CoCreateInstance(CLSID_ApplicationActivationManager, nullptr, CLSCTX_LOCAL_SERVER, IID_PPV_ARGS(mgr.put()));
  DWORD pid = 0;
  if (SUCCEEDED(hr)) hr = mgr->ActivateApplication(w->aumid.c_str(), w->args.c_str(), AO_NONE, &pid);
  if (FAILED(hr) || !pid) {
    w->error = HrMessage("ActivateApplication failed", FAILED(hr) ? hr : E_FAIL);
    return;
  }
  HANDLE p = OpenProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (!p) return;  // already gone: exit code unknown
  if (WaitForSingleObject(p, w->timeoutMs) == WAIT_OBJECT_0) {
    DWORD code = 0;
    if (GetExitCodeProcess(p, &code)) w->exitCode = static_cast<long>(code);
  }
  CloseHandle(p);
}

void RunComplete(napi_env env, napi_status, void* data) {
  std::unique_ptr<RunWork> w(static_cast<RunWork*>(data));
  if (w->error.empty()) {
    napi_value v;
    napi_create_int32(env, static_cast<int32_t>(w->exitCode), &v);
    napi_resolve_deferred(env, w->deferred, v);
  } else {
    napi_value msg, err;
    napi_create_string_utf8(env, w->error.c_str(), w->error.size(), &msg);
    napi_create_error(env, nullptr, msg, &err);
    napi_reject_deferred(env, w->deferred, err);
  }
  napi_delete_async_work(env, w->work);
}

napi_value RunInPackage(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[3];
  Args(env, cbinfo, 3, argv);
  auto* w = new RunWork();
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &w->aumid) || !IsType(env, argv[1], napi_string) ||
      !GetWString(env, argv[1], &w->args)) {
    delete w;
    Throw(env, "runInPackage(aumid, args, timeoutMs)");
    return nullptr;
  }
  if (IsType(env, argv[2], napi_number)) {
    int32_t t = 0;
    napi_get_value_int32(env, argv[2], &t);
    if (t > 0) w->timeoutMs = static_cast<DWORD>(t);
  }
  napi_value promise, name;
  napi_create_promise(env, &w->deferred, &promise);
  napi_create_string_utf8(env, "dosyaRunInPackage", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, RunExecute, RunComplete, w, &w->work);
  napi_queue_async_work(env, w->work);
  return promise;
}

// unregister(id) -> Promise<void>
napi_value Unregister(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[1];
  Args(env, cbinfo, 1, argv);
  auto* w = new RegisterWork();
  w->unregister = true;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &w->id)) {
    delete w;
    Throw(env, "unregister needs the sync root id");
    return nullptr;
  }
  return QueueRegisterWork(env, w);
}

// connect(rootPath, (kind, request) => void) -> connectionKey
napi_value Connect(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  if (g_conn) {
    Throw(env, "already connected");
    return nullptr;
  }
  std::wstring root;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &root) || !IsType(env, argv[1], napi_function)) {
    Throw(env, "connect(rootPath, callback)");
    return nullptr;
  }
  auto conn = std::make_unique<Connection>();
  conn->rootPath = root;
  napi_value name;
  napi_create_string_utf8(env, "dosyaCloudFiles", NAPI_AUTO_LENGTH, &name);
  if (napi_create_threadsafe_function(env, argv[1], nullptr, name, 0, 1, nullptr, nullptr, nullptr, CallJs, &conn->tsfn) != napi_ok) {
    Throw(env, "could not create the callback bridge");
    return nullptr;
  }
  // Callbacks must not keep the process alive on their own.
  napi_unref_threadsafe_function(env, conn->tsfn);

  static const CF_CALLBACK_REGISTRATION table[] = {
      {CF_CALLBACK_TYPE_FETCH_PLACEHOLDERS, OnFetchPlaceholders},
      {CF_CALLBACK_TYPE_FETCH_DATA, OnFetchData},
      {CF_CALLBACK_TYPE_CANCEL_FETCH_DATA, OnCancelFetchData},
      {CF_CALLBACK_TYPE_NOTIFY_DELETE, OnNotifyDelete},
      {CF_CALLBACK_TYPE_NOTIFY_RENAME, OnNotifyRename},
      {CF_CALLBACK_TYPE_NOTIFY_DEHYDRATE, OnNotifyDehydrate},
      CF_CALLBACK_REGISTRATION_END,
  };
  g_conn = conn.get();
  HRESULT hr = CfConnectSyncRoot(root.c_str(), table, conn.get(),
                                 CF_CONNECT_FLAG_REQUIRE_PROCESS_INFO | CF_CONNECT_FLAG_REQUIRE_FULL_FILE_PATH |
                                     CF_CONNECT_FLAG_BLOCK_SELF_IMPLICIT_HYDRATION,
                                 &conn->key);
  if (FAILED(hr)) {
    g_conn = nullptr;
    napi_release_threadsafe_function(conn->tsfn, napi_tsfn_abort);
    Throw(env, HrMessage("CfConnectSyncRoot failed", hr));
    return nullptr;
  }
  napi_value key;
  std::string k = KeyToString(conn->key.Internal);
  napi_create_string_utf8(env, k.c_str(), k.size(), &key);
  conn.release();
  return key;
}

// disconnect()
napi_value Disconnect(napi_env env, napi_callback_info /*cbinfo*/) {
  if (!g_conn) return Undefined(env);
  Connection* c = g_conn;
  CfDisconnectSyncRoot(c->key);
  g_conn = nullptr;
  napi_release_threadsafe_function(c->tsfn, napi_tsfn_abort);
  delete c;
  return Undefined(env);
}

bool OpInfo(napi_env env, napi_value req, CF_OPERATION_TYPE type, CF_OPERATION_INFO* op) {
  LONGLONG conn = 0, transfer = 0, request = 0;
  if (!IsType(env, req, napi_object) || !ParseKey(env, Prop(env, req, "connectionKey"), &conn) ||
      !ParseKey(env, Prop(env, req, "transferKey"), &transfer)) {
    return Throw(env, "request keys missing");
  }
  ParseKey(env, Prop(env, req, "requestKey"), &request);
  *op = {};
  op->StructSize = sizeof(*op);
  op->Type = type;
  op->ConnectionKey.Internal = conn;
  op->TransferKey.QuadPart = transfer;
  op->RequestKey.QuadPart = request;
  return true;
}

napi_value HrResult(napi_env env, HRESULT hr) {
  napi_value v;
  napi_create_double(env, static_cast<double>(hr), &v);
  return v;
}

// transferPlaceholders(request, entries, ok) -> hresult
napi_value TransferPlaceholders(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[3];
  Args(env, cbinfo, 3, argv);
  CF_OPERATION_INFO op;
  if (!OpInfo(env, argv[0], CF_OPERATION_TYPE_TRANSFER_PLACEHOLDERS, &op)) return nullptr;
  bool ok = true;
  if (IsType(env, argv[2], napi_boolean)) napi_get_value_bool(env, argv[2], &ok);
  std::vector<Entry> entries;
  if (ok && !ReadEntries(env, argv[1], &entries)) return nullptr;
  std::vector<CF_PLACEHOLDER_CREATE_INFO> infos = CreateInfos(entries);
  CF_OPERATION_PARAMETERS p = {};
  p.ParamSize = CF_SIZE_OF_OP_PARAM(TransferPlaceholders);
  // The listing is complete: never ask again for this folder; later changes
  // arrive through refresh (createPlaceholders / update / delete).
  p.TransferPlaceholders.Flags = CF_OPERATION_TRANSFER_PLACEHOLDERS_FLAG_DISABLE_ON_DEMAND_POPULATION;
  p.TransferPlaceholders.CompletionStatus = ok ? kStatusSuccess : kStatusCloudFileNetworkUnavailable;
  p.TransferPlaceholders.PlaceholderTotalCount.QuadPart = static_cast<LONGLONG>(infos.size());
  p.TransferPlaceholders.PlaceholderArray = infos.empty() ? nullptr : infos.data();
  p.TransferPlaceholders.PlaceholderCount = static_cast<DWORD>(infos.size());
  HRESULT hr = CfExecute(&op, &p);
  return HrResult(env, hr);
}

// transferData(request, offset, buffer | null, ok) -> hresult
// offset must be 4 KiB aligned; the length a multiple of 4 KiB unless it ends the file.
napi_value TransferData(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[4];
  Args(env, cbinfo, 4, argv);
  CF_OPERATION_INFO op;
  if (!OpInfo(env, argv[0], CF_OPERATION_TYPE_TRANSFER_DATA, &op)) return nullptr;
  double offset = 0;
  napi_get_value_double(env, argv[1], &offset);
  bool ok = true;
  if (IsType(env, argv[3], napi_boolean)) napi_get_value_bool(env, argv[3], &ok);
  void* data = nullptr;
  size_t len = 0;
  bool isBuffer = false;
  if (ok) {
    napi_is_buffer(env, argv[2], &isBuffer);
    if (isBuffer) {
      napi_get_buffer_info(env, argv[2], &data, &len);
    } else {
      bool isTyped = false;
      napi_is_typedarray(env, argv[2], &isTyped);
      if (!isTyped) {
        Throw(env, "transferData needs a Buffer or Uint8Array");
        return nullptr;
      }
      napi_typedarray_type t;
      size_t length;
      napi_value ab;
      size_t byteOffset;
      napi_get_typedarray_info(env, argv[2], &t, &length, &data, &ab, &byteOffset);
      len = length;
    }
  }
  CF_OPERATION_PARAMETERS p = {};
  p.ParamSize = CF_SIZE_OF_OP_PARAM(TransferData);
  p.TransferData.CompletionStatus = ok ? kStatusSuccess : kStatusUnsuccessful;
  p.TransferData.Buffer = ok ? data : nullptr;
  p.TransferData.Offset.QuadPart = static_cast<LONGLONG>(offset);
  p.TransferData.Length.QuadPart = ok ? static_cast<LONGLONG>(len) : 0;
  HRESULT hr = CfExecute(&op, &p);
  return HrResult(env, hr);
}

// ackDelete(request, ok) / ackRename(request, ok) -> hresult
napi_value AckFromJs(napi_env env, napi_callback_info cbinfo, CF_OPERATION_TYPE type) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  CF_OPERATION_INFO op;
  if (!OpInfo(env, argv[0], type, &op)) return nullptr;
  bool ok = false;
  if (IsType(env, argv[1], napi_boolean)) napi_get_value_bool(env, argv[1], &ok);
  CF_OPERATION_PARAMETERS p = {};
  if (type == CF_OPERATION_TYPE_ACK_DELETE) {
    p.ParamSize = CF_SIZE_OF_OP_PARAM(AckDelete);
    p.AckDelete.CompletionStatus = ok ? kStatusSuccess : kStatusCloudFileAccessDenied;
  } else {
    p.ParamSize = CF_SIZE_OF_OP_PARAM(AckRename);
    p.AckRename.CompletionStatus = ok ? kStatusSuccess : kStatusCloudFileAccessDenied;
  }
  return HrResult(env, CfExecute(&op, &p));
}
napi_value AckDeleteJs(napi_env env, napi_callback_info cbinfo) { return AckFromJs(env, cbinfo, CF_OPERATION_TYPE_ACK_DELETE); }
napi_value AckRenameJs(napi_env env, napi_callback_info cbinfo) { return AckFromJs(env, cbinfo, CF_OPERATION_TYPE_ACK_RENAME); }

// createPlaceholders(baseDir, entries) -> number[] (one HRESULT per entry)
napi_value CreatePlaceholders(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  std::wstring base;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &base)) {
    Throw(env, "createPlaceholders(baseDir, entries)");
    return nullptr;
  }
  std::vector<Entry> entries;
  if (!ReadEntries(env, argv[1], &entries)) return nullptr;
  std::vector<CF_PLACEHOLDER_CREATE_INFO> infos = CreateInfos(entries);
  DWORD processed = 0;
  if (!infos.empty()) CfCreatePlaceholders(base.c_str(), infos.data(), static_cast<DWORD>(infos.size()), CF_CREATE_FLAG_NONE, &processed);
  return Results(env, infos);
}

// A protected handle (oplock) for the Cf* calls below, closed on scope exit.
struct CfHandle {
  HANDLE h = INVALID_HANDLE_VALUE;
  ~CfHandle() {
    if (h != INVALID_HANDLE_VALUE) CfCloseHandle(h);
  }
};

bool OpenCf(napi_env env, napi_value pathArg, CF_OPEN_FILE_FLAGS flags, CfHandle* out, std::wstring* pathOut = nullptr) {
  std::wstring path;
  if (!IsType(env, pathArg, napi_string) || !GetWString(env, pathArg, &path)) return Throw(env, "path is required");
  HRESULT hr = CfOpenFileWithOplock(path.c_str(), flags, &out->h);
  if (FAILED(hr)) return Throw(env, HrMessage("CfOpenFileWithOplock failed", hr));
  if (pathOut) *pathOut = path;
  return true;
}

// convertToPlaceholder(path, identity, markInSync) -> hresult
napi_value ConvertToPlaceholder(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[3];
  Args(env, cbinfo, 3, argv);
  std::string identity;
  if (!IsType(env, argv[1], napi_string) || !GetString(env, argv[1], &identity) || identity.empty()) {
    Throw(env, "identity is required");
    return nullptr;
  }
  bool inSync = true;
  if (IsType(env, argv[2], napi_boolean)) napi_get_value_bool(env, argv[2], &inSync);
  CfHandle h;
  if (!OpenCf(env, argv[0], CF_OPEN_FILE_FLAG_EXCLUSIVE | CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h)) return nullptr;
  HRESULT hr = CfConvertToPlaceholder(h.h, identity.data(), static_cast<DWORD>(identity.size()),
                                      inSync ? CF_CONVERT_FLAG_MARK_IN_SYNC : CF_CONVERT_FLAG_NONE, nullptr, nullptr);
  return HrResult(env, hr);
}

// updatePlaceholder(path, { identity?, size?, mtimeMs?, isDirectory?, markInSync?, dehydrate? }) -> hresult
napi_value UpdatePlaceholder(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  if (!IsType(env, argv[1], napi_object)) {
    Throw(env, "updatePlaceholder(path, options)");
    return nullptr;
  }
  std::string identity;
  bool hasIdentity = GetStringProp(env, argv[1], "identity", &identity) && !identity.empty();
  bool isDirectory = GetBoolProp(env, argv[1], "isDirectory", false);
  napi_value sizeV = Prop(env, argv[1], "size");
  bool hasMetadata = IsType(env, sizeV, napi_number) || isDirectory;
  CF_FS_METADATA md = Metadata(GetNumberProp(env, argv[1], "size", 0), GetNumberProp(env, argv[1], "mtimeMs", 0), isDirectory);
  CF_UPDATE_FLAGS flags = CF_UPDATE_FLAG_NONE;
  if (GetBoolProp(env, argv[1], "markInSync", false)) flags |= CF_UPDATE_FLAG_MARK_IN_SYNC;
  if (GetBoolProp(env, argv[1], "dehydrate", false)) flags |= CF_UPDATE_FLAG_DEHYDRATE;
  CfHandle h;
  if (!OpenCf(env, argv[0], CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h)) return nullptr;
  HRESULT hr = CfUpdatePlaceholder(h.h, hasMetadata ? &md : nullptr, hasIdentity ? identity.data() : nullptr,
                                   hasIdentity ? static_cast<DWORD>(identity.size()) : 0, nullptr, 0, flags, nullptr, nullptr);
  return HrResult(env, hr);
}

// setInSync(path, inSync) -> hresult
napi_value SetInSync(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  bool inSync = true;
  if (IsType(env, argv[1], napi_boolean)) napi_get_value_bool(env, argv[1], &inSync);
  CfHandle h;
  if (!OpenCf(env, argv[0], CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h)) return nullptr;
  HRESULT hr = CfSetInSyncState(h.h, inSync ? CF_IN_SYNC_STATE_IN_SYNC : CF_IN_SYNC_STATE_NOT_IN_SYNC, CF_SET_IN_SYNC_FLAG_NONE, nullptr);
  return HrResult(env, hr);
}

// placeholderInfo(path) -> { isPlaceholder, inSync, pinState, partial, identity } | null when not a placeholder
napi_value PlaceholderInfo(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[1];
  Args(env, cbinfo, 1, argv);
  std::wstring path;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &path)) {
    Throw(env, "path is required");
    return nullptr;
  }
  WIN32_FIND_DATAW fd;
  HANDLE f = FindFirstFileW(path.c_str(), &fd);
  if (f == INVALID_HANDLE_VALUE) {
    napi_value n;
    napi_get_null(env, &n);
    return n;
  }
  FindClose(f);
  CF_PLACEHOLDER_STATE state = CfGetPlaceholderStateFromFindData(&fd);
  napi_value obj;
  napi_create_object(env, &obj);
  bool isPlaceholder = (state & CF_PLACEHOLDER_STATE_PLACEHOLDER) != 0;
  SetBool(env, obj, "isPlaceholder", isPlaceholder);
  SetBool(env, obj, "inSync", (state & CF_PLACEHOLDER_STATE_IN_SYNC) != 0);
  SetBool(env, obj, "partial", (state & CF_PLACEHOLDER_STATE_PARTIAL) != 0);
  SetBool(env, obj, "partiallyOnDisk", (state & CF_PLACEHOLDER_STATE_PARTIALLY_ON_DISK) != 0);
  SetBool(env, obj, "isDirectory", (fd.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0);
  SetBool(env, obj, "pinned", (fd.dwFileAttributes & FILE_ATTRIBUTE_PINNED) != 0);
  SetBool(env, obj, "unpinned", (fd.dwFileAttributes & FILE_ATTRIBUTE_UNPINNED) != 0);
  SetNumber(env, obj, "size", static_cast<double>((static_cast<ULONGLONG>(fd.nFileSizeHigh) << 32) | fd.nFileSizeLow));
  if (isPlaceholder) {
    HANDLE h = CreateFileW(path.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr,
                           OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (h != INVALID_HANDLE_VALUE) {
      std::vector<BYTE> buf(sizeof(CF_PLACEHOLDER_BASIC_INFO) + 4096);
      DWORD got = 0;
      if (SUCCEEDED(CfGetPlaceholderInfo(h, CF_PLACEHOLDER_INFO_BASIC, buf.data(), static_cast<DWORD>(buf.size()), &got))) {
        auto* info = reinterpret_cast<CF_PLACEHOLDER_BASIC_INFO*>(buf.data());
        SetString(env, obj, "identity", std::string(reinterpret_cast<const char*>(info->FileIdentity), info->FileIdentityLength));
      }
      CloseHandle(h);
    }
  }
  return obj;
}

// Hydrate / dehydrate block until done (hydration calls our own fetchData
// back on the JS thread), so they run as async work.
struct RangeWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  bool hydrate = true;
  std::wstring path;
  HRESULT hr = S_OK;
};

void RangeExecute(napi_env /*env*/, void* data) {
  auto* w = static_cast<RangeWork*>(data);
  HANDLE h = INVALID_HANDLE_VALUE;
  w->hr = CfOpenFileWithOplock(w->path.c_str(), CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h);
  if (FAILED(w->hr)) return;
  LARGE_INTEGER start, all;
  start.QuadPart = 0;
  all.QuadPart = -1;  // to the end of the file
  w->hr = w->hydrate ? CfHydratePlaceholder(h, start, all, CF_HYDRATE_FLAG_NONE, nullptr)
                     : CfDehydratePlaceholder(h, start, all, CF_DEHYDRATE_FLAG_NONE, nullptr);
  CfCloseHandle(h);
}

void RangeComplete(napi_env env, napi_status /*status*/, void* data) {
  std::unique_ptr<RangeWork> w(static_cast<RangeWork*>(data));
  napi_resolve_deferred(env, w->deferred, HrResult(env, w->hr));
  napi_delete_async_work(env, w->work);
}

napi_value QueueRange(napi_env env, napi_callback_info cbinfo, bool hydrate) {
  napi_value argv[1];
  Args(env, cbinfo, 1, argv);
  auto* w = new RangeWork();
  w->hydrate = hydrate;
  if (!IsType(env, argv[0], napi_string) || !GetWString(env, argv[0], &w->path)) {
    delete w;
    Throw(env, "path is required");
    return nullptr;
  }
  napi_value promise, name;
  napi_create_promise(env, &w->deferred, &promise);
  napi_create_string_utf8(env, hydrate ? "dosyaHydrate" : "dosyaDehydrate", NAPI_AUTO_LENGTH, &name);
  napi_create_async_work(env, nullptr, name, RangeExecute, RangeComplete, w, &w->work);
  napi_queue_async_work(env, w->work);
  return promise;
}
napi_value Hydrate(napi_env env, napi_callback_info cbinfo) { return QueueRange(env, cbinfo, true); }
napi_value Dehydrate(napi_env env, napi_callback_info cbinfo) { return QueueRange(env, cbinfo, false); }

// setPinState(path, "pinned" | "unpinned" | "unspecified") -> hresult
napi_value SetPinState(napi_env env, napi_callback_info cbinfo) {
  napi_value argv[2];
  Args(env, cbinfo, 2, argv);
  std::string s;
  if (!IsType(env, argv[1], napi_string) || !GetString(env, argv[1], &s)) {
    Throw(env, "pin state is required");
    return nullptr;
  }
  CF_PIN_STATE state = s == "pinned" ? CF_PIN_STATE_PINNED : s == "unpinned" ? CF_PIN_STATE_UNPINNED : CF_PIN_STATE_UNSPECIFIED;
  CfHandle h;
  if (!OpenCf(env, argv[0], CF_OPEN_FILE_FLAG_WRITE_ACCESS, &h)) return nullptr;
  return HrResult(env, CfSetPinState(h.h, state, CF_SET_PIN_FLAG_NONE, nullptr));
}

// shareTargetFiles() -> string[]
// The files of a Share panel activation (Windows starts dosya.exe through its
// sparse identity package, src/main/win-shell/identity.ts). Empty for any
// other launch. Synchronous on purpose: main reads it before taking the
// single-instance lock, so a running dosya can be handed the files. The WinRT
// calls run on their own MTA thread; a normal launch has no package identity
// and returns at once without touching WinRT.
napi_value ShareTargetFiles(napi_env env, napi_callback_info /*cbinfo*/) {
  napi_value arr;
  napi_create_array(env, &arr);
  UINT32 len = 0;
  if (GetCurrentPackageFullName(&len, nullptr) == APPMODEL_ERROR_NO_PACKAGE) return arr;
  std::vector<std::wstring> paths;
  std::thread worker([&paths]() {
    try {
      winrt::init_apartment(winrt::apartment_type::multi_threaded);
    } catch (...) {
    }
    try {
      using namespace winrt::Windows::ApplicationModel;
      using namespace winrt::Windows::ApplicationModel::Activation;
      using namespace winrt::Windows::ApplicationModel::DataTransfer;
      auto args = AppInstance::GetActivatedEventArgs();
      if (!args || args.Kind() != ActivationKind::ShareTarget) return;
      auto share = args.as<ShareTargetActivatedEventArgs>().ShareOperation();
      if (share.Data().Contains(StandardDataFormats::StorageItems())) {
        for (auto const& item : share.Data().GetStorageItemsAsync().get()) {
          std::wstring p(item.Path());
          if (!p.empty()) paths.push_back(p);
        }
      }
      // The paths are all dosya needs; the Share panel can close now.
      share.ReportCompleted();
    } catch (...) {
      // Not a share, or the source withdrew it: nothing to hand over.
    }
  });
  worker.join();
  for (size_t i = 0; i < paths.size(); i++) {
    std::string s = WideToUtf8(paths[i].c_str(), paths[i].size());
    napi_value v;
    napi_create_string_utf8(env, s.c_str(), s.size(), &v);
    napi_set_element(env, arr, static_cast<uint32_t>(i), v);
  }
  return arr;
}

napi_value Init(napi_env env, napi_value exports) {
  struct Fn {
    const char* name;
    napi_callback cb;
  };
  const Fn fns[] = {
      {"syncRootId", SyncRootId},
      {"register", Register},
      {"runInPackage", RunInPackage},
      {"unregister", Unregister},
      {"connect", Connect},
      {"disconnect", Disconnect},
      {"transferPlaceholders", TransferPlaceholders},
      {"transferData", TransferData},
      {"ackDelete", AckDeleteJs},
      {"ackRename", AckRenameJs},
      {"createPlaceholders", CreatePlaceholders},
      {"convertToPlaceholder", ConvertToPlaceholder},
      {"updatePlaceholder", UpdatePlaceholder},
      {"setInSync", SetInSync},
      {"placeholderInfo", PlaceholderInfo},
      {"hydrate", Hydrate},
      {"dehydrate", Dehydrate},
      {"setPinState", SetPinState},
      {"shareTargetFiles", ShareTargetFiles},
  };
  for (const Fn& f : fns) {
    napi_value fn;
    napi_create_function(env, f.name, NAPI_AUTO_LENGTH, f.cb, nullptr, &fn);
    napi_set_named_property(env, exports, f.name, fn);
  }
  return exports;
}

}  // namespace

NAPI_MODULE(dosya_cloud_files, Init)
