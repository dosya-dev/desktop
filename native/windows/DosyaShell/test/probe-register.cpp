// CI stand-in for dosya.exe --dosya-register-drive: registers a sync root from
// whatever process identity it was started with and writes the outcome to
// %TEMP%\dosya-register-result.txt ("<hresult> <package full name or none>").
//   probe-register.exe --dosya-register-drive "<id>|<path>|<displayName>|<icon>|<version>"
#define UNICODE
#include <windows.h>
#include <appmodel.h>
#include <cstdio>
#include <string>
#include "../../common/sync-root.h"
#pragma comment(lib, "windowsapp.lib")

int wmain(int argc, wchar_t** argv) {
  winrt::init_apartment(winrt::apartment_type::multi_threaded);
  std::wstring spec;
  for (int i = 1; i + 1 < argc; i++) {
    if (std::wstring(argv[i]) == L"--dosya-register-drive") spec = argv[i + 1];
  }
  for (wchar_t& c : spec) if (c == L'|') c = L'\n';
  HRESULT hr = S_OK;
  dosya::SyncRootSpec s;
  if (!dosya::DecodeSpec(spec, &s)) hr = E_INVALIDARG;
  else {
    try {
      dosya::RegisterSyncRoot(s);
    } catch (const winrt::hresult_error& e) {
      hr = e.code();
    }
  }
  wchar_t pkg[256] = L"none";
  UINT32 len = 256;
  GetCurrentPackageFullName(&len, pkg);
  wchar_t tmp[MAX_PATH];
  GetTempPathW(MAX_PATH, tmp);
  std::wstring out = std::wstring(tmp) + L"dosya-register-result.txt";
  FILE* f = _wfopen(out.c_str(), L"w");
  if (f) {
    fwprintf(f, L"0x%08lX %s", static_cast<unsigned long>(hr), pkg);
    fclose(f);
  }
  return SUCCEEDED(hr) ? 0 : 1;
}
