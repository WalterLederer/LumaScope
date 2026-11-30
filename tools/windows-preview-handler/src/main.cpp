#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shobjidl.h>
#include <shlwapi.h>
#include <objbase.h>
#include <string>
#include <vector>
#include <mutex>
#include <thread>
#include <iostream>
#include <cstdint>
#include <sstream>
#include <algorithm>

namespace {
constexpr wchar_t kWindowClass[] = L"LumaScopeWindowsPreviewHost";
constexpr UINT kCommandMessage = WM_APP + 41;
constexpr wchar_t kPreviewHandlerKey[] = L"\\shellex\\{8895b1c6-b41f-4c1c-a562-0d564250836f}";

HWND g_window = nullptr;
IPreviewHandler* g_handler = nullptr;
std::mutex g_commandMutex;
std::vector<std::wstring> g_commands;
bool g_stopping = false;

void ReleasePreview() {
    if (g_handler) {
        g_handler->Unload();
        g_handler->Release();
        g_handler = nullptr;
    }
}

bool GetPreviewHandlerClsid(const std::wstring& path, CLSID& clsid) {
    const auto dot = path.find_last_of(L'.');
    if (dot == std::wstring::npos) return false;
    const auto slash = path.find_last_of(L"\\/");
    if (slash != std::wstring::npos && dot < slash) return false;

    const std::wstring extension = path.substr(dot);
    const std::wstring keyPath = extension + kPreviewHandlerKey;
    wchar_t value[128]{};
    DWORD bytes = sizeof(value);
    const LSTATUS status = RegGetValueW(HKEY_CLASSES_ROOT, keyPath.c_str(), nullptr,
        RRF_RT_REG_SZ, nullptr, value, &bytes);
    if (status != ERROR_SUCCESS) return false;
    return SUCCEEDED(CLSIDFromString(value, &clsid));
}

bool OpenPreview(const std::wstring& path) {
    ReleasePreview();

    CLSID clsid{};
    if (!GetPreviewHandlerClsid(path, clsid)) return false;

    IPreviewHandler* handler = nullptr;
    HRESULT result = CoCreateInstance(clsid, nullptr, CLSCTX_INPROC_SERVER,
        IID_PPV_ARGS(&handler));
    if (FAILED(result) || !handler) return false;

    IInitializeWithFile* initialize = nullptr;
    result = handler->QueryInterface(IID_PPV_ARGS(&initialize));
    if (SUCCEEDED(result) && initialize) {
        result = initialize->Initialize(path.c_str(), STGM_READ);
        initialize->Release();
    } else {
        IInitializeWithStream* initializeStream = nullptr;
        result = handler->QueryInterface(IID_PPV_ARGS(&initializeStream));
        if (SUCCEEDED(result) && initializeStream) {
            // Stream-based handlers need an IStream; use SHCreateStreamOnFileEx
            // so the handler receives a read-only stream for this exact file.
            IStream* stream = nullptr;
            result = SHCreateStreamOnFileEx(path.c_str(), STGM_READ | STGM_SHARE_DENY_NONE,
                FILE_ATTRIBUTE_NORMAL, FALSE, nullptr, &stream);
            if (SUCCEEDED(result) && stream) {
                result = initializeStream->Initialize(stream, STGM_READ);
                stream->Release();
            }
            initializeStream->Release();
        }
    }

    if (FAILED(result)) {
        handler->Release();
        return false;
    }

    RECT bounds{};
    GetClientRect(g_window, &bounds);
    result = handler->SetWindow(g_window, bounds);
    if (SUCCEEDED(result)) result = handler->DoPreview();
    if (FAILED(result)) {
        handler->Unload();
        handler->Release();
        return false;
    }

    g_handler = handler;
    return true;
}

void ApplyBounds(int x, int y, int width, int height) {
    if (!g_window) return;
    SetWindowPos(g_window, HWND_TOP, x, y, std::max(0, width), std::max(0, height),
        SWP_NOACTIVATE | SWP_SHOWWINDOW);
    if (g_handler) {
        RECT bounds{};
        GetClientRect(g_window, &bounds);
        g_handler->SetRect(&bounds);
    }
}

void ProcessCommand(const std::wstring& command) {
    if (command.rfind(L"PREVIEW\t", 0) == 0) {
        const std::wstring path = command.substr(8);
        if (!OpenPreview(path)) {
            // No registered handler, unsupported initialization interface, or
            // handler failure: leave the host empty for the renderer fallback.
            ReleasePreview();
        }
        return;
    }
    if (command.rfind(L"RESIZE\t", 0) == 0) {
        std::wistringstream input(command.substr(7));
        int x = 0, y = 0, width = 0, height = 0;
        wchar_t separator = 0;
        if (input >> x >> separator >> y >> separator >> width >> separator >> height) {
            ApplyBounds(x, y, width, height);
        }
        return;
    }
    if (command == L"STOP") {
        g_stopping = true;
        PostMessageW(g_window, WM_CLOSE, 0, 0);
    }
}

LRESULT CALLBACK HostWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    switch (message) {
    case kCommandMessage: {
        std::vector<std::wstring> commands;
        {
            std::lock_guard<std::mutex> lock(g_commandMutex);
            commands.swap(g_commands);
        }
        for (const auto& command : commands) ProcessCommand(command);
        return 0;
    }
    case WM_SIZE:
        if (g_handler) {
            RECT bounds{};
            GetClientRect(window, &bounds);
            g_handler->SetRect(&bounds);
        }
        return 0;
    case WM_CLOSE:
        ReleasePreview();
        DestroyWindow(window);
        return 0;
    case WM_DESTROY:
        PostQuitMessage(0);
        return 0;
    default:
        return DefWindowProcW(window, message, wParam, lParam);
    }
}

void ReadCommands() {
    std::string utf8Line;
    while (std::getline(std::cin, utf8Line)) {
        const int required = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8Line.data(), static_cast<int>(utf8Line.size()), nullptr, 0);
        if (required <= 0) continue;
        std::wstring line(static_cast<size_t>(required), L'\\0');
        MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, utf8Line.data(), static_cast<int>(utf8Line.size()), line.data(), required);
        {
            std::lock_guard<std::mutex> lock(g_commandMutex);
            g_commands.push_back(line);
        }
        if (g_window) PostMessageW(g_window, kCommandMessage, 0, 0);
        if (line == L"STOP") break;
    }
    if (!g_stopping && g_window) PostMessageW(g_window, WM_CLOSE, 0, 0);
}

int Run(HWND parent) {
    const HRESULT comResult = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    if (FAILED(comResult)) return 10;

    WNDCLASSEXW windowClass{};
    windowClass.cbSize = sizeof(windowClass);
    windowClass.lpfnWndProc = HostWindowProc;
    windowClass.hInstance = GetModuleHandleW(nullptr);
    windowClass.lpszClassName = kWindowClass;
    RegisterClassExW(&windowClass);

    g_window = CreateWindowExW(0, kWindowClass, L"LumaScope Preview",
        WS_CHILD | WS_CLIPSIBLINGS | WS_CLIPCHILDREN,
        0, 0, 1, 1, parent, nullptr, windowClass.hInstance, nullptr);
    if (!g_window) {
        CoUninitialize();
        return 11;
    }

    ShowWindow(g_window, SW_SHOWNOACTIVATE);
    std::thread reader(ReadCommands);
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    if (reader.joinable()) reader.join();
    ReleasePreview();
    g_window = nullptr;
    CoUninitialize();
    return 0;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 2) return 2;
    wchar_t* end = nullptr;
    const unsigned long long rawHandle = _wcstoui64(argv[1], &end, 0);
    if (!end || *end != L'\\0' || rawHandle == 0) return 3;
    HWND parent = reinterpret_cast<HWND>(static_cast<ULONG_PTR>(rawHandle));
    if (!IsWindow(parent)) return 4;
    return Run(parent);
}
