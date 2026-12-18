// The addon links against an import library generated from node_api.def,
// which names node.exe. Inside Electron the Node-API symbols live in the host
// executable (dosya.exe), so a delay-load hook points the loader at whatever
// executable this process is. Same approach as node-gyp's win_delay_load_hook.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <delayimp.h>
#include <string.h>

static FARPROC WINAPI LoadHook(unsigned int event, DelayLoadInfo* info) {
  if (event != dliNotePreLoadLibrary) return nullptr;
  if (_stricmp(info->szDll, "node.exe") != 0) return nullptr;
  return reinterpret_cast<FARPROC>(GetModuleHandle(nullptr));
}

extern "C" const PfnDliHook __pfnDliNotifyHook2 = LoadHook;
