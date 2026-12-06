#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <objbase.h>
#include <string>
#include <vector>
#include <memory>
#include <cstdio>
#include <cstring>
#include <cstdint>
#include <cwchar>
#include <thread>
#include <iostream>
#include <new>

namespace {
constexpr UINT kShowCommand = WM_APP + 10;
constexpr UINT kStopCommand = WM_APP + 11;
constexpr wchar_t kWindowClass[] = L"LumaScopePersistentShellHost";

struct RetainedContextMenu {
    IContextMenu* menu = nullptr;
    IContextMenu2* menu2 = nullptr;
    IContextMenu3* menu3 = nullptr;
    ~RetainedContextMenu() {
        if (menu3) menu3->Release();
        if (menu2) menu2->Release();
        if (menu) menu->Release();
    }
};

void WritePipeLine(DWORD handleId, const char* line) {
    HANDLE handle = GetStdHandle(handleId);
    if (!handle || handle == INVALID_HANDLE_VALUE) return;
    DWORD written = 0;
    WriteFile(handle, line, static_cast<DWORD>(std::strlen(line)), &written, nullptr);
}
void Log(const char* message) {
    WritePipeLine(STD_ERROR_HANDLE, message);
}
void Reply(bool success, HRESULT error = S_OK) {
    char line[64]{};
    if (success) std::snprintf(line, sizeof(line), "RESULT\t0\n");
    else std::snprintf(line, sizeof(line), "RESULT\t0x%08lX\n", static_cast<unsigned long>(error));
    WritePipeLine(STD_OUTPUT_HANDLE, line);
}

HWND g_hostWindow = nullptr;
HWND g_invocationOwner = nullptr;
IContextMenu2* g_activeMenu2 = nullptr;
IContextMenu3* g_activeMenu3 = nullptr;
std::vector<std::unique_ptr<RetainedContextMenu>> g_retainedMenus;

LRESULT CALLBACK HostWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (g_activeMenu3) {
        LRESULT result = 0;
        if (g_activeMenu3->HandleMenuMsg2(message, wParam, lParam, &result) == S_OK) return result;
    }
    if (g_activeMenu2) {
        switch (message) {
        case WM_INITMENUPOPUP:
        case WM_DRAWITEM:
        case WM_MEASUREITEM:
        case WM_MENUCHAR:
            if (g_activeMenu2->HandleMenuMsg(message, wParam, lParam) == S_OK) return 0;
            break;
        default: break;
        }
    }
    if (message == kShowCommand) {
        Log("[LumaScopeShellHost] SHOW dispatched to STA window procedure.\n");
        HRESULT requestError = E_INVALIDARG;
        auto* command = reinterpret_cast<std::wstring*>(lParam);
        if (command) {
            // The request is owned by this message handler and is deleted here.
            // Processing on this STA thread keeps all shell COM calls serialized.
            std::wstring request = std::move(*command);
            delete command;
            // Request format: x<TAB>y<TAB>UTF-16LE path encoded as hexadecimal.
            const size_t first = request.find(L'\t');
            const size_t second = first == std::wstring::npos ? first : request.find(L'\t', first + 1);
            if (first != std::wstring::npos && second != std::wstring::npos) {
                const int x = _wtoi(request.substr(0, first).c_str());
                const int y = _wtoi(request.substr(first + 1, second - first - 1).c_str());
                const std::wstring hex = request.substr(second + 1);
                std::wstring path;
                path.reserve(hex.size() / 4);
                bool valid = (hex.size() % 4) == 0;
                for (size_t i = 0; valid && i < hex.size(); i += 4) {
                    wchar_t value = 0;
                    for (size_t j = 0; j < 4; ++j) {
                        const wchar_t c = hex[i + j];
                        int digit = c >= L'0' && c <= L'9' ? c - L'0'
                            : c >= L'a' && c <= L'f' ? c - L'a' + 10
                            : c >= L'A' && c <= L'F' ? c - L'A' + 10 : -1;
                        if (digit < 0) { valid = false; break; }
                        value = static_cast<wchar_t>((value << 4) | digit);
                    }
                    if (valid) {
                        // The hex string preserves the byte order (e.g. "4400"
                        // for UTF-16LE 'D'). Convert the two bytes into the
                        // corresponding Windows wchar_t code unit (0x0044).
                        const unsigned int codeUnit =
                            ((static_cast<unsigned int>(value) & 0x00FFu) << 8)
                            | ((static_cast<unsigned int>(value) >> 8) & 0x00FFu);
                        path.push_back(static_cast<wchar_t>(codeUnit));
                    }
                }
                if (valid && !path.empty()) {
                    PIDLIST_ABSOLUTE absoluteItem = nullptr;
                    Log("[LumaScopeShellHost] Parsing shell item path.\n");
                    HRESULT hr = SHParseDisplayName(path.c_str(), nullptr, &absoluteItem, 0, nullptr);
                    requestError = hr;
                    if (FAILED(hr)) {
                        char message[160]{};
                        std::snprintf(message, sizeof(message), "[LumaScopeShellHost] SHParseDisplayName failed for decoded path (HRESULT=0x%08lX).\n", static_cast<unsigned long>(hr));
                        Log(message);
                    }
                    IShellFolder* parentFolder = nullptr;
                    PCUITEMID_CHILD childItem = nullptr;
                    if (SUCCEEDED(hr) && absoluteItem) {
                        hr = SHBindToParent(absoluteItem, IID_PPV_ARGS(&parentFolder), &childItem);
                        requestError = hr;
                        if (FAILED(hr)) {
                            char message[160]{};
                            std::snprintf(message, sizeof(message), "[LumaScopeShellHost] SHBindToParent failed (HRESULT=0x%08lX).\n", static_cast<unsigned long>(hr));
                            Log(message);
                        }
                    }
                    if (SUCCEEDED(hr) && parentFolder && childItem) {
                        Log("[LumaScopeShellHost] Bound to parent shell folder.\n");
                        auto retained = std::make_unique<RetainedContextMenu>();
                        hr = parentFolder->GetUIObjectOf(g_invocationOwner, 1, &childItem,
                            IID_IContextMenu, nullptr, reinterpret_cast<void**>(&retained->menu));
                        parentFolder->Release();
                        parentFolder = nullptr;
                        CoTaskMemFree(absoluteItem);
                        absoluteItem = nullptr;
                        requestError = hr;
                        if (FAILED(hr)) {
                            char message[96]{};
                            std::snprintf(message, sizeof(message), "[LumaScopeShellHost] GetUIObjectOf failed: 0x%08lX\n", static_cast<unsigned long>(hr));
                            Log(message);
                        }
                        if (SUCCEEDED(hr) && retained->menu) {
                            Log("[LumaScopeShellHost] IContextMenu acquired.\n");
                            retained->menu->QueryInterface(IID_PPV_ARGS(&retained->menu2));
                            retained->menu->QueryInterface(IID_PPV_ARGS(&retained->menu3));
                            g_activeMenu2 = retained->menu2;
                            g_activeMenu3 = retained->menu3;
                            bool retainForLifetime = false;
                            HMENU menu = CreatePopupMenu();
                            if (menu) {
                                constexpr UINT firstCommand = 1;
                                constexpr UINT lastCommand = 0x7FFF;
                                hr = retained->menu->QueryContextMenu(menu, 0, firstCommand, lastCommand, CMF_NORMAL);
                                if (FAILED(hr)) {
                                    fwprintf(stderr, L"[LumaScopeShellHost] QueryContextMenu failed: 0x%08lX\n", static_cast<unsigned long>(hr));
                                }
                                requestError = hr;
                                if (SUCCEEDED(hr)) {
                                    Log("[LumaScopeShellHost] QueryContextMenu succeeded; opening popup.\n");
                                    SetWindowPos(window, HWND_TOPMOST, x, y, 1, 1,
                                        SWP_NOACTIVATE | SWP_SHOWWINDOW);
                                    SetForegroundWindow(window);
                                    fwprintf(stderr, L"[LumaScopeShellHost] Displaying context menu at %d,%d.\n", x, y);
                                    const UINT selected = TrackPopupMenuEx(menu,
                                        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_TOPALIGN,
                                        x, y, window, nullptr);
                                    fwprintf(stderr, L"[LumaScopeShellHost] TrackPopupMenuEx returned command=%u.\n", selected);
                                    if (selected >= firstCommand && selected <= lastCommand) {
                                        Log("[LumaScopeShellHost] User selected a shell command; invoking it.\n");
                                        retainForLifetime = true;
                                        const UINT offset = selected - firstCommand;
                                        CMINVOKECOMMANDINFOEX invoke{};
                                        invoke.cbSize = sizeof(invoke);
                                        invoke.fMask = CMIC_MASK_UNICODE | CMIC_MASK_NOASYNC;
                                        invoke.hwnd = g_invocationOwner;
                                        invoke.lpVerb = MAKEINTRESOURCEA(offset);
                                        invoke.lpVerbW = MAKEINTRESOURCEW(offset);
                                        invoke.nShow = SW_SHOWNORMAL;
                                        hr = retained->menu->InvokeCommand(reinterpret_cast<LPCMINVOKECOMMANDINFO>(&invoke));
                                        requestError = hr;
                                        fwprintf(stderr, L"[LumaScopeShellHost] InvokeCommand HRESULT=0x%08lX, offset=%u, owner=%p\n",
                                            static_cast<unsigned long>(hr), offset, static_cast<void*>(g_invocationOwner));
                                        if (FAILED(hr)) {
                                            CMINVOKECOMMANDINFO retry{};
                                            retry.cbSize = sizeof(retry);
                                            retry.fMask = CMIC_MASK_NOASYNC;
                                            retry.hwnd = g_invocationOwner;
                                            retry.lpVerb = MAKEINTRESOURCEA(offset);
                                            retry.nShow = SW_SHOWNORMAL;
                                            hr = retained->menu->InvokeCommand(&retry);
                                            fwprintf(stderr, L"[LumaScopeShellHost] Classic InvokeCommand HRESULT=0x%08lX\n",
                                                static_cast<unsigned long>(hr));
                                        }
                                    }
                                }
                                DestroyMenu(menu);
                                ShowWindow(window, SW_HIDE);
                            }
                            // Keep invoked COM context-menu objects (and their shell extension
                            // modules) alive for the host lifetime. This deliberately avoids
                            // inferring dialog lifetime from HWND ownership or visibility.
                            if (retainForLifetime) g_retainedMenus.push_back(std::move(retained));
                            g_activeMenu2 = nullptr;
                            g_activeMenu3 = nullptr;
                        }
                    }
                    if (parentFolder) parentFolder->Release();
                    if (absoluteItem) CoTaskMemFree(absoluteItem);
                }
            }
            Reply(SUCCEEDED(requestError), requestError);
        }
        return 0;
    }
    if (message == kStopCommand) {
        PostQuitMessage(0);
        return 0;
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

bool DecodeOwner(const wchar_t* value, HWND& owner) {
    if (!value || !*value) return false;
    wchar_t* end = nullptr;
    const unsigned long long parsed = std::wcstoull(value, &end, 10);
    if (!end || *end != L'\0' || parsed == 0) return false;
    owner = reinterpret_cast<HWND>(static_cast<std::uintptr_t>(parsed));
    return IsWindow(owner) != FALSE;
}
}

int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    int argc = 0;
    LPWSTR* argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv || argc != 2) {
        if (argv) LocalFree(argv);
        return 2;
    }
    HWND owner = nullptr;
    const bool validOwner = DecodeOwner(argv[1], owner);
    LocalFree(argv);
    if (!validOwner) return 3;

    const HRESULT initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(initialized)) return 4;

    WNDCLASSW windowClass{};
    windowClass.lpfnWndProc = HostWindowProc;
    windowClass.hInstance = instance;
    windowClass.lpszClassName = kWindowClass;
    RegisterClassW(&windowClass);
    g_hostWindow = CreateWindowExW(WS_EX_TOOLWINDOW, kWindowClass, L"LumaScope Shell Host",
        WS_POPUP, 0, 0, 1, 1, nullptr, nullptr, instance, nullptr);
    if (!g_hostWindow) {
        CoUninitialize();
        return 5;
    }
    g_invocationOwner = GetAncestor(owner, GA_ROOTOWNER);
    if (!g_invocationOwner) g_invocationOwner = owner;

    WritePipeLine(STD_OUTPUT_HANDLE, "READY\n");
    Log("[LumaScopeShellHost] Persistent STA host ready; waiting for commands.\n");
    std::thread inputThread([] {
        // Use Win32 pipe I/O directly; this avoids CRT stream-orientation issues
        // in a GUI-subsystem process with redirected standard handles.
        HANDLE input = GetStdHandle(STD_INPUT_HANDLE);
        std::string pending;
        char buffer[4096];
        DWORD bytesRead = 0;
        while (input && input != INVALID_HANDLE_VALUE && ReadFile(input, buffer, sizeof(buffer), &bytesRead, nullptr) && bytesRead > 0) {
            pending.append(buffer, bytesRead);
            size_t newline = std::string::npos;
            while ((newline = pending.find('\n')) != std::string::npos) {
                std::string line = pending.substr(0, newline);
                pending.erase(0, newline + 1);
                if (!line.empty() && line.back() == '\r') line.pop_back();
                if (line == "STOP") {
                    Log("[LumaScopeShellHost] STOP received.\n");
                    PostMessageW(g_hostWindow, kStopCommand, 0, 0);
                    return;
                }
                if (line.rfind("SHOW\t", 0) == 0) {
                    Log("[LumaScopeShellHost] SHOW command received from parent pipe.\n");
                    auto* request = new (std::nothrow) std::wstring(line.begin() + 5, line.end());
                    if (!request || !PostMessageW(g_hostWindow, kShowCommand, 0, reinterpret_cast<LPARAM>(request))) {
                        delete request;
                        Log("[LumaScopeShellHost] ERROR: Could not queue shell request.\n");
                        Reply(false, HRESULT_FROM_WIN32(GetLastError()));
                    }
                } else {
                    Log("[LumaScopeShellHost] ERROR: Unknown command received.\n");
                }
            }
        }
        Log("[LumaScopeShellHost] Input pipe closed; stopping host.\n");
        PostMessageW(g_hostWindow, kStopCommand, 0, 0);
    });

    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    if (inputThread.joinable()) {
        inputThread.join();
    }
    g_activeMenu2 = nullptr;
    g_activeMenu3 = nullptr;
    g_retainedMenus.clear();
    DestroyWindow(g_hostWindow);
    CoUninitialize();
    return 0;
}
