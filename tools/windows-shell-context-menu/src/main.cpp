#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <objbase.h>
#include <string>
#include <cstdio>
#include <cstdint>

namespace {
IContextMenu2* g_contextMenu2 = nullptr;
IContextMenu3* g_contextMenu3 = nullptr;

LRESULT CALLBACK MenuOwnerProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    if (g_contextMenu3) {
        LRESULT result = 0;
        if (g_contextMenu3->HandleMenuMsg2(message, wParam, lParam, &result) == S_OK) return result;
    }
    if (g_contextMenu2) {
        switch (message) {
        case WM_INITMENUPOPUP:
        case WM_DRAWITEM:
        case WM_MEASUREITEM:
        case WM_MENUCHAR:
            if (g_contextMenu2->HandleMenuMsg(message, wParam, lParam) == S_OK) return 0;
            break;
        default:
            break;
        }
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

void DispatchPendingMessages() {
    MSG message{};
    while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        if (message.message == WM_QUIT) {
            PostQuitMessage(static_cast<int>(message.wParam));
            return;
        }
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
}

bool ParseInteger(const wchar_t* value, int& result) {
    if (!value || !*value) return false;
    wchar_t* end = nullptr;
    const long parsed = wcstol(value, &end, 10);
    if (!end || *end != L'\0' || parsed < -100000 || parsed > 100000) return false;
    result = static_cast<int>(parsed);
    return true;
}

int Run(const std::wstring& filePath, int x, int y, HWND invocationOwner) {
    const HRESULT initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(initialized)) return 10;

    HWND shellOwner = invocationOwner;
    if (IsWindow(invocationOwner)) {
        HWND rootOwner = GetAncestor(invocationOwner, GA_ROOTOWNER);
        if (rootOwner) shellOwner = rootOwner;
    }

    const wchar_t* className = L"LumaScopeShellContextMenuOwner";
    WNDCLASSW windowClass{};
    windowClass.lpfnWndProc = MenuOwnerProc;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.lpszClassName = className;
    RegisterClassW(&windowClass);

    // A tiny helper-owned window receives IContextMenu2/3 owner-draw and
    // submenu messages. It is separate from Electron so the native shell
    // extension message protocol remains intact.
    HWND owner = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_TOPMOST, className, L"",
        WS_POPUP, x, y, 1, 1, nullptr, nullptr, windowClass.hInstance, nullptr);
    if (!owner) {
        CoUninitialize();
        return 11;
    }

    PIDLIST_ABSOLUTE absoluteItem = nullptr;
    HRESULT result = SHParseDisplayName(filePath.c_str(), nullptr, &absoluteItem, 0, nullptr);
    if (FAILED(result) || !absoluteItem) {
        DestroyWindow(owner);
        CoUninitialize();
        return 12;
    }

    IShellFolder* parentFolder = nullptr;
    PCUITEMID_CHILD childItem = nullptr;
    result = SHBindToParent(absoluteItem, IID_PPV_ARGS(&parentFolder), &childItem);
    if (FAILED(result) || !parentFolder || !childItem) {
        CoTaskMemFree(absoluteItem);
        DestroyWindow(owner);
        CoUninitialize();
        return 13;
    }

    IContextMenu* contextMenu = nullptr;
    result = parentFolder->GetUIObjectOf(shellOwner, 1, &childItem, IID_IContextMenu, nullptr,
        reinterpret_cast<void**>(&contextMenu));
    parentFolder->Release();
    CoTaskMemFree(absoluteItem);
    if (FAILED(result) || !contextMenu) {
        DestroyWindow(owner);
        CoUninitialize();
        return 14;
    }

    contextMenu->QueryInterface(IID_PPV_ARGS(&g_contextMenu2));
    contextMenu->QueryInterface(IID_PPV_ARGS(&g_contextMenu3));

    HMENU menu = CreatePopupMenu();
    if (!menu) {
        if (g_contextMenu3) { g_contextMenu3->Release(); g_contextMenu3 = nullptr; }
        if (g_contextMenu2) { g_contextMenu2->Release(); g_contextMenu2 = nullptr; }
        contextMenu->Release();
        DestroyWindow(owner);
        CoUninitialize();
        return 15;
    }

    constexpr UINT firstCommand = 1;
    constexpr UINT lastCommand = 0x7FFF;
    result = contextMenu->QueryContextMenu(menu, 0, firstCommand, lastCommand, CMF_NORMAL);
    if (FAILED(result)) {
        fwprintf(stderr, L"[LumaScope] IContextMenu::QueryContextMenu failed: HRESULT=0x%08lX\n",
            static_cast<unsigned long>(result));
    }
    if (SUCCEEDED(result)) {
        ShowWindow(owner, SW_SHOWNOACTIVATE);
        SetForegroundWindow(owner);
        const UINT selected = TrackPopupMenuEx(menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_TOPALIGN,
            x, y, owner, nullptr);
        if (selected >= firstCommand && selected <= lastCommand) {
            fwprintf(stderr, L"[LumaScope] Selected shell command: id=%u, offset=%u, menuOwnerHWND=%p, invocationOwnerHWND=%p\n", selected, selected - firstCommand, static_cast<void*>(owner), static_cast<void*>(shellOwner));
            // Match the invocation pattern used by Explorer++: pass the
            // selected command offset in both ANSI and Unicode verb fields.
            // Some shell handlers inspect lpVerb even when CMIC_MASK_UNICODE
            // is set, so neither field may be null.
            const UINT commandOffset = selected - firstCommand;
            wchar_t canonicalVerb[256]{};
            const HRESULT verbResult = contextMenu->GetCommandString(commandOffset, GCS_VERBW,
                nullptr, reinterpret_cast<LPSTR>(canonicalVerb),
                256);
            fwprintf(stderr,
                L"[LumaScope] Selected shell verb: %ls (GetCommandString HRESULT=0x%08lX)\\n",
                SUCCEEDED(verbResult) ? canonicalVerb : L"<unavailable>",
                static_cast<unsigned long>(verbResult));
            CMINVOKECOMMANDINFOEX invoke{};
            invoke.cbSize = sizeof(invoke);
            // Keep shell command execution synchronous. This is important for
            // dialog-producing verbs: the COM context-menu object and its STA
            // must remain alive until the handler has finished its UI work.
            invoke.fMask = CMIC_MASK_UNICODE | CMIC_MASK_NOASYNC;
            invoke.hwnd = shellOwner;
            invoke.lpVerb = MAKEINTRESOURCEA(commandOffset);
            invoke.lpVerbW = MAKEINTRESOURCEW(commandOffset);
            invoke.nShow = SW_SHOWNORMAL;
            HRESULT invokeResult =
                contextMenu->InvokeCommand(reinterpret_cast<LPCMINVOKECOMMANDINFO>(&invoke));
            fwprintf(stderr,
                L"[LumaScope] IContextMenu::InvokeCommand: HRESULT=0x%08lX, commandOffset=%u, ownerHWND=%p\n",
                static_cast<unsigned long>(invokeResult), commandOffset, static_cast<void*>(invocationOwner));
            if (FAILED(invokeResult)) {
                // Retry with the classic structure used by Explorer for shell
                // handlers that do not support CMINVOKECOMMANDINFOEX.
                fwprintf(stderr, L"[LumaScope] Extended InvokeCommand failed; retrying ordinal %u\n",
                    commandOffset);
                CMINVOKECOMMANDINFO retry{};
                retry.cbSize = sizeof(retry);
                retry.fMask = CMIC_MASK_NOASYNC;
                retry.hwnd = shellOwner;
                retry.lpVerb = MAKEINTRESOURCEA(commandOffset);
                retry.nShow = SW_SHOWNORMAL;
                invokeResult = contextMenu->InvokeCommand(&retry);
                fwprintf(stderr,
                    L"[LumaScope] Classic InvokeCommand: HRESULT=0x%08lX, commandOffset=%u, ownerHWND=%p\n",
                    static_cast<unsigned long>(invokeResult), commandOffset, static_cast<void*>(shellOwner));
            }
            if (FAILED(invokeResult)) {
                fwprintf(stderr, L"[LumaScope] IContextMenu::InvokeCommand retry failed: HRESULT=0x%08lX\n",
                    static_cast<unsigned long>(invokeResult));
                DestroyMenu(menu);
                if (g_contextMenu3) { g_contextMenu3->Release(); g_contextMenu3 = nullptr; }
                if (g_contextMenu2) { g_contextMenu2->Release(); g_contextMenu2 = nullptr; }
                contextMenu->Release();
                DestroyWindow(owner);
                CoUninitialize();
                return 17;
            }

            PostMessageW(owner, WM_NULL, 0, 0);
        } else {
            PostMessageW(owner, WM_NULL, 0, 0);
        }
    }

    DestroyMenu(menu);
    if (g_contextMenu3) { g_contextMenu3->Release(); g_contextMenu3 = nullptr; }
    if (g_contextMenu2) { g_contextMenu2->Release(); g_contextMenu2 = nullptr; }
    contextMenu->Release();
    DestroyWindow(owner);
    CoUninitialize();
    return SUCCEEDED(result) ? 0 : 16;
}
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, PWSTR, int) {
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    int argumentCount = 0;
    LPWSTR* arguments = CommandLineToArgvW(GetCommandLineW(), &argumentCount);
    if (!arguments) return 2;
    // The final three arguments are always screen X, screen Y and the owner
    // HWND. Reassemble everything between the executable and those values so
    // file paths containing spaces remain valid even if Windows quoting differs.
    if (argumentCount < 5) {
        fwprintf(stderr, L"[LumaScope] Invalid argument count: %d (expected at least 5)\n", argumentCount);
        LocalFree(arguments);
        return 3;
    }

    const int xIndex = argumentCount - 3;
    const int yIndex = argumentCount - 2;
    const int ownerIndex = argumentCount - 1;
    int x = 0;
    int y = 0;
    const bool validPosition = ParseInteger(arguments[xIndex], x) && ParseInteger(arguments[yIndex], y);
    wchar_t* ownerEnd = nullptr;
    const unsigned long long ownerValue = wcstoull(arguments[ownerIndex], &ownerEnd, 10);
    const bool validOwner = ownerEnd && *ownerEnd == L'\0' && ownerValue != 0;
    std::wstring path;
    for (int i = 1; i < xIndex; ++i) {
        if (!path.empty()) path += L' ';
        path += arguments[i];
    }
    LocalFree(arguments);
    if (!validPosition || !validOwner || path.empty()) {
        fwprintf(stderr, L"[LumaScope] Invalid arguments: x/y valid=%d, owner valid=%d, path length=%zu\n",
            validPosition ? 1 : 0, validOwner ? 1 : 0, path.size());
        return 4;
    }
    return Run(path, x, y, reinterpret_cast<HWND>(static_cast<std::uintptr_t>(ownerValue)));
}
