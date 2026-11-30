#include <windows.h>
#include <shobjidl.h>
#include <shlwapi.h>
#include <objbase.h>
#include <string>
#include <vector>
#include <mutex>
#include <thread>
#include <iostream>
#include <sstream>
#include <algorithm>
#include <atomic>
#include <new>

namespace {
constexpr wchar_t kWindowClass[] = L"LumaScopeWindowsPreviewHost";
constexpr UINT kCommandMessage = WM_APP + 41;
constexpr wchar_t kPreviewHandlerKey[] = L"\\shellex\\{8895b1c6-b41f-4c1c-a562-0d564250836f}";

HWND g_window = nullptr;
IPreviewHandler* g_handler = nullptr;
IStream* g_previewStream = nullptr;
std::mutex g_commandMutex;
std::vector<std::wstring> g_commands;
std::atomic_bool g_stopping{false};
bool g_previewHandlerFound = false;

class PreviewHandlerFrame final : public IPreviewHandlerFrame {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void** object) override {
        if (!object) return E_POINTER;
        *object = nullptr;
        if (riid == IID_IUnknown || riid == IID_IPreviewHandlerFrame) {
            *object = static_cast<IPreviewHandlerFrame*>(this);
            AddRef();
            return S_OK;
        }
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override {
        return ++referenceCount_;
    }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG remaining = --referenceCount_;
        if (remaining == 0) delete this;
        return remaining;
    }

    HRESULT STDMETHODCALLTYPE GetWindowContext(PREVIEWHANDLERFRAMEINFO* info) override {
        fprintf(stderr, "[WindowsPreview] IPreviewHandlerFrame::GetWindowContext called\\n");
        if (!info) {
            fprintf(stderr, "[WindowsPreview] GetWindowContext received a null info pointer\\n");
            return E_POINTER;
        }
        info->haccel = nullptr;
        info->cAccelEntries = 0;
        fprintf(stderr, "[WindowsPreview] GetWindowContext returned no accelerator table\\n");
        return S_OK;
    }

    HRESULT STDMETHODCALLTYPE TranslateAccelerator(MSG*) override {
        return S_FALSE;
    }

private:
    std::atomic<ULONG> referenceCount_{1};
};

PreviewHandlerFrame* g_previewFrame = nullptr;

std::string ToUtf8(const std::wstring& value) {
    if (value.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, nullptr, 0, nullptr, nullptr);
    if (size <= 1) return {};
    std::string result(static_cast<size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, 0, value.c_str(), -1, result.data(), size, nullptr, nullptr);
    result.resize(static_cast<size_t>(size - 1));
    return result;
}

void LogText(const char* stage, const std::wstring& value) {
    const std::string utf8 = ToUtf8(value);
    fprintf(stderr, "[WindowsPreview] %s: %s\n", stage, utf8.c_str());
}

void LogResult(const char* stage, HRESULT result) {
    fprintf(stderr, "[WindowsPreview] %s: HRESULT=0x%08lX\n",
        stage, static_cast<unsigned long>(result));
}

void LogRegistryServer(const std::wstring& classIdText, const wchar_t* serverKey, REGSAM view) {
    const std::wstring key = L"CLSID\\" + classIdText + L"\\" + serverKey;
    wchar_t value[1024]{};
    DWORD bytes = sizeof(value);
    const LSTATUS status = RegGetValueW(
        HKEY_CLASSES_ROOT, key.c_str(), nullptr,
        RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | view, nullptr, value, &bytes);
    const std::string label = std::string("CLSID ") +
        (wcscmp(serverKey, L"InprocServer32") == 0 ? "InprocServer32" : "LocalServer32") +
        (view == KEY_WOW64_32KEY ? " (32-bit)" : " (64-bit)");
    if (status == ERROR_SUCCESS) LogText(label.c_str(), value);
    else fprintf(stderr, "[WindowsPreview] %s: registry status=%ld\n", label.c_str(), static_cast<long>(status));
}

// Sample the actually composited desktop pixels in a window's client area.
// This helps distinguish a created-but-unpainted preview HWND from content that
// is rendered but hidden by the host/window hierarchy.
void LogScreenPixelSample(HWND window, const char* stage) {
    if (!IsWindow(window)) return;
    RECT bounds{};
    if (!GetClientRect(window, &bounds)) return;
    const int width = bounds.right - bounds.left;
    const int height = bounds.bottom - bounds.top;
    if (width < 9 || height < 9) {
        fprintf(stderr, "[WindowsPreview] %s: capture skipped for %dx%d client.\\n", stage, width, height);
        return;
    }

    // Preview child HWNDs belong to prevhost/Acrobat, not this helper process.
    // GetDC(hwnd) cannot reliably expose another process's client rendering.
    // PrintWindow asks the target window to render into our own bitmap DC.
    HDC memoryDc = CreateCompatibleDC(nullptr);
    BITMAPINFO bitmapInfo{};
    bitmapInfo.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    bitmapInfo.bmiHeader.biWidth = width;
    bitmapInfo.bmiHeader.biHeight = -height;
    bitmapInfo.bmiHeader.biPlanes = 1;
    bitmapInfo.bmiHeader.biBitCount = 32;
    bitmapInfo.bmiHeader.biCompression = BI_RGB;
    void* pixels = nullptr;
    HBITMAP bitmap = CreateDIBSection(memoryDc, &bitmapInfo, DIB_RGB_COLORS, &pixels, nullptr, 0);
    if (!memoryDc || !bitmap || !pixels) {
        fprintf(stderr, "[WindowsPreview] %s: off-screen bitmap allocation failed.\\n", stage);
        if (bitmap) DeleteObject(bitmap);
        if (memoryDc) DeleteDC(memoryDc);
        return;
    }
    HGDIOBJ previousBitmap = SelectObject(memoryDc, bitmap);
    const BOOL printed = PrintWindow(window, memoryDc, PW_RENDERFULLCONTENT);
    if (!printed) {
        fprintf(stderr, "[WindowsPreview] %s: PrintWindow returned false.\\n", stage);
    } else {
        const auto* bytes = static_cast<const unsigned char*>(pixels);
        std::vector<COLORREF> colors;
        colors.reserve(81);
        BYTE minR = 255, minG = 255, minB = 255;
        BYTE maxR = 0, maxG = 0, maxB = 0;
        unsigned int validSamples = 0;
        for (int row = 0; row < 9; ++row) {
            for (int column = 0; column < 9; ++column) {
                const int x = ((column + 1) * width) / 10;
                const int y = ((row + 1) * height) / 10;
                const size_t offset = (static_cast<size_t>(y) * width + x) * 4;
                const BYTE blue = bytes[offset];
                const BYTE green = bytes[offset + 1];
                const BYTE red = bytes[offset + 2];
                const COLORREF color = RGB(red, green, blue);
                ++validSamples;
                if (std::find(colors.begin(), colors.end(), color) == colors.end()) colors.push_back(color);
                minR = (std::min)(minR, red); minG = (std::min)(minG, green); minB = (std::min)(minB, blue);
                maxR = (std::max)(maxR, red); maxG = (std::max)(maxG, green); maxB = (std::max)(maxB, blue);
            }
        }
        fprintf(stderr,
            "[WindowsPreview] %s: PrintWindow sample valid=%u uniqueColors=%zu RGB-range=(%u,%u,%u)-(%u,%u,%u)\\n",
            stage, validSamples, colors.size(),
            static_cast<unsigned int>(minR), static_cast<unsigned int>(minG), static_cast<unsigned int>(minB),
            static_cast<unsigned int>(maxR), static_cast<unsigned int>(maxG), static_cast<unsigned int>(maxB));
    }
    SelectObject(memoryDc, previousBitmap);
    DeleteObject(bitmap);
    DeleteDC(memoryDc);
}

struct PreviewChildWindowDiagnostics {
    unsigned int count = 0;
};

BOOL CALLBACK LogPreviewChildWindow(HWND child, LPARAM parameter) {
    auto* diagnostics = reinterpret_cast<PreviewChildWindowDiagnostics*>(parameter);
    if (!diagnostics) return TRUE;
    ++diagnostics->count;

    wchar_t className[256]{};
    wchar_t windowText[256]{};
    RECT bounds{};
    DWORD processId = 0;
    GetClassNameW(child, className, static_cast<int>((sizeof(className) / sizeof(className[0]))));
    GetWindowTextW(child, windowText, static_cast<int>((sizeof(windowText) / sizeof(windowText[0]))));
    GetWindowRect(child, &bounds);
    GetWindowThreadProcessId(child, &processId);
    const LONG_PTR style = GetWindowLongPtrW(child, GWL_STYLE);
    const LONG_PTR extendedStyle = GetWindowLongPtrW(child, GWL_EXSTYLE);

    fprintf(stderr,
        "[WindowsPreview] Child window #%u: hwnd=%p parent=%p pid=%lu visible=%d class=%s text=%s rect=(%ld,%ld)-(%ld,%ld) style=0x%llX exStyle=0x%llX\n",
        diagnostics->count, static_cast<void*>(child),
        static_cast<void*>(GetParent(child)), static_cast<unsigned long>(processId),
        IsWindowVisible(child) ? 1 : 0, ToUtf8(className).c_str(),
        ToUtf8(windowText).c_str(), static_cast<long>(bounds.left),
        static_cast<long>(bounds.top), static_cast<long>(bounds.right),
        static_cast<long>(bounds.bottom),
        static_cast<unsigned long long>(style),
        static_cast<unsigned long long>(extendedStyle));
    LogScreenPixelSample(child, "Child window screen content");
    return TRUE;
}

void LogPreviewChildWindows(const char* stage) {
    if (!g_window) return;
    PreviewChildWindowDiagnostics diagnostics{};
    EnumChildWindows(g_window, LogPreviewChildWindow,
        reinterpret_cast<LPARAM>(&diagnostics));
    fprintf(stderr, "[WindowsPreview] %s: descendant child window count=%u\n",
        stage, diagnostics.count);
}

void LogWindowState(const char* stage) {
    if (!g_window) {
        fprintf(stderr, "[WindowsPreview] %s: preview HWND is null.\n", stage);
        return;
    }
    RECT client{};
    RECT screen{};
    GetClientRect(g_window, &client);
    GetWindowRect(g_window, &screen);
    HWND parent = GetParent(g_window);
    fprintf(stderr,
        "[WindowsPreview] %s: hwnd=%p parent=%p visible=%d client=%ldx%ld screen=(%ld,%ld)-(%ld,%ld)\n",
        stage, static_cast<void*>(g_window), static_cast<void*>(parent),
        IsWindowVisible(g_window) ? 1 : 0,
        static_cast<long>(client.right - client.left),
        static_cast<long>(client.bottom - client.top),
        static_cast<long>(screen.left), static_cast<long>(screen.top),
        static_cast<long>(screen.right), static_cast<long>(screen.bottom));
}

bool CreateAssociatedPreviewHandler(const std::wstring& path, DWORD serverContext, IPreviewHandler** output) {
    if (!output) return false;
    *output = nullptr;

    const size_t separator = path.find_last_of(L"\\\\/");
    const size_t dot = path.find_last_of(L'.');
    if (dot == std::wstring::npos || (separator != std::wstring::npos && dot < separator)) return false;

    const std::wstring extension = path.substr(dot);
    wchar_t progId[256]{};
    DWORD progIdLength = static_cast<DWORD>(sizeof(progId) / sizeof(progId[0]));
    const HRESULT associationResult = AssocQueryStringW(
        ASSOCF_INIT_DEFAULTTOSTAR, ASSOCSTR_PROGID, extension.c_str(), nullptr,
        progId, &progIdLength);
    LogText("File extension", extension);
    LogResult("AssocQueryString", associationResult);
    if (SUCCEEDED(associationResult)) LogText("Associated ProgID", progId);

    // Preview handlers can be registered on the effective ProgID, directly
    // on the extension, or through the per-extension SystemFileAssociations
    // key. Explorer considers these association locations when resolving a
    // preview handler, so check all of them before reporting no handler.
    std::vector<std::wstring> associationKeys;

    // Prefer the ProgID selected by Windows Explorer's per-user UserChoice
    // association. AssocQueryString can otherwise return a machine default
    // that differs from the association Explorer is actually using.
    const std::wstring userChoicePath =
        L"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\" +
        extension + L"\\UserChoice";
    wchar_t userProgId[256]{};
    DWORD userProgIdBytes = sizeof(userProgId);
    if (RegGetValueW(HKEY_CURRENT_USER, userChoicePath.c_str(), L"ProgId",
        RRF_RT_REG_SZ, nullptr, userProgId, &userProgIdBytes) == ERROR_SUCCESS &&
        userProgId[0] != L'\\0') {
        LogText("Explorer UserChoice ProgID", userProgId);
        associationKeys.emplace_back(userProgId);
        associationKeys.emplace_back(std::wstring(userProgId) + L"\\" + extension);
    }

    if (SUCCEEDED(associationResult) && progId[0] != L'\\0') {
        associationKeys.emplace_back(progId);
        associationKeys.emplace_back(std::wstring(progId) + L"\\" + extension);
    }
    associationKeys.emplace_back(L"SystemFileAssociations\\" + extension);

    // Explorer can register one preview handler for an entire perceived file
    // type instead of registering it separately for every video extension.
    // The user's default app (for example VLC) is only the open association
    // and does not necessarily own the Explorer preview handler.
    static const wchar_t* videoExtensions[] = {
        L".mp4", L".m4v", L".mov", L".avi", L".wmv", L".mkv",
        L".mpeg", L".mpg", L".m2ts", L".mts", L".3gp", L".webm", L".ts"
    };
    for (const wchar_t* videoExtension : videoExtensions) {
        if (_wcsicmp(extension.c_str(), videoExtension) == 0) {
            associationKeys.emplace_back(L"SystemFileAssociations\\video");
            LogText("Perceived file type", L"video");
            break;
        }
    }

    associationKeys.push_back(extension);

    for (const auto& associationKey : associationKeys) {
        const std::wstring registryPath = associationKey + kPreviewHandlerKey;
        wchar_t classIdText[64]{};
        DWORD classIdBytes = sizeof(classIdText);
        const LSTATUS registryResult = RegGetValueW(
            HKEY_CLASSES_ROOT, registryPath.c_str(), nullptr, RRF_RT_REG_SZ,
            nullptr, classIdText, &classIdBytes);
        if (registryResult != ERROR_SUCCESS) continue;

        LogText("Preview handler registry key", registryPath);
        LogText("Preview handler CLSID", classIdText);
        LogRegistryServer(classIdText, L"InprocServer32", KEY_WOW64_64KEY);
        LogRegistryServer(classIdText, L"LocalServer32", KEY_WOW64_64KEY);
        LogRegistryServer(classIdText, L"InprocServer32", KEY_WOW64_32KEY);
        LogRegistryServer(classIdText, L"LocalServer32", KEY_WOW64_32KEY);
        CLSID classId{};
        const HRESULT parseResult = CLSIDFromString(classIdText, &classId);
        LogResult("CLSIDFromString", parseResult);
        if (FAILED(parseResult)) continue;
        g_previewHandlerFound = true;

        HRESULT createResult = E_FAIL;
        for (int attempt = 0; attempt < 4; ++attempt) {
            createResult = CoCreateInstance(classId, nullptr, serverContext, IID_PPV_ARGS(output));
            LogResult("CoCreateInstance(IPreviewHandler)", createResult);
            if (SUCCEEDED(createResult) && *output) return true;
            if (createResult != RPC_E_SERVERCALL_RETRYLATER &&
                createResult != RPC_E_CALL_REJECTED) break;
            if (attempt < 3) {
                const DWORD delay = static_cast<DWORD>(250 * (attempt + 1));
                fprintf(stderr, "[WindowsPreview] COM server busy; retrying activation in %lu ms.\n",
                    static_cast<unsigned long>(delay));
                Sleep(delay);
            }
        }
    }

    // Use the Shell association API as the final resolver. Unlike a direct
    // registry lookup, IQueryAssociations applies Windows' association rules
    // and resolves the CLSID for the requested shell-extension interface.
    // This is the same mechanism documented for preview-handler hosts.
    wchar_t shellHandlerClassId[64]{};
    DWORD shellHandlerClassIdLength =
        static_cast<DWORD>(sizeof(shellHandlerClassId) / sizeof(shellHandlerClassId[0]));
    const HRESULT shellHandlerResult = AssocQueryStringW(
        ASSOCF_INIT_DEFAULTTOSTAR,
        ASSOCSTR_SHELLEXTENSION,
        extension.c_str(),
        L"{8895b1c6-b41f-4c1c-a562-0d564250836f}",
        shellHandlerClassId,
        &shellHandlerClassIdLength);
    LogResult("AssocQueryString(Preview Handler)", shellHandlerResult);
    if (SUCCEEDED(shellHandlerResult) && shellHandlerClassId[0] != L'\\0') {
        LogText("Shell-resolved preview handler CLSID", shellHandlerClassId);
        CLSID classId{};
        const HRESULT parseResult = CLSIDFromString(shellHandlerClassId, &classId);
        LogResult("Shell-resolved CLSIDFromString", parseResult);
        if (SUCCEEDED(parseResult)) {
            g_previewHandlerFound = true;
            HRESULT createResult = E_FAIL;
            for (int attempt = 0; attempt < 4; ++attempt) {
                createResult = CoCreateInstance(classId, nullptr, serverContext, IID_PPV_ARGS(output));
                LogResult("CoCreateInstance(IPreviewHandler)", createResult);
                if (SUCCEEDED(createResult) && *output) return true;
                if (createResult != RPC_E_SERVERCALL_RETRYLATER &&
                    createResult != RPC_E_CALL_REJECTED) break;
                if (attempt < 3) {
                    const DWORD delay = static_cast<DWORD>(250 * (attempt + 1));
                    fprintf(stderr, "[WindowsPreview] COM server busy; retrying activation in %lu ms.\\n",
                        static_cast<unsigned long>(delay));
                    Sleep(delay);
                }
            }
        }
    }

    if (!g_previewHandlerFound) {
        fprintf(stderr, "[WindowsPreview] No registered preview handler found.\\n");
    } else {
        fprintf(stderr, "[WindowsPreview] A preview handler is registered, but COM activation failed.\\n");
    }
    return false;
}

void ReleasePreview() {
    if (g_handler) {
        IObjectWithSite* objectWithSite = nullptr;
        const HRESULT siteQueryResult = g_handler->QueryInterface(IID_PPV_ARGS(&objectWithSite));
        if (SUCCEEDED(siteQueryResult) && objectWithSite) {
            const HRESULT clearSiteResult = objectWithSite->SetSite(nullptr);
            LogResult("IObjectWithSite::SetSite(nullptr)", clearSiteResult);
            objectWithSite->Release();
        }
        g_handler->Unload();
        g_handler->Release();
        g_handler = nullptr;
    }
    // IInitializeWithStream requires the stream to remain alive until Unload.
    if (g_previewStream) {
        g_previewStream->Release();
        g_previewStream = nullptr;
    }
    if (g_window) ShowWindow(g_window, SW_HIDE);
}

bool OpenPreviewWithContext(const std::wstring& path, DWORD serverContext, bool* unsupportedInitialization) {
    ReleasePreview();

    // Preview handlers are registered as the {8895...} Shell extension below
    // the effective ProgID. Resolve the Windows association first, then
    // activate the registered COM class in this isolated helper process.
    IPreviewHandler* handler = nullptr;
    if (!CreateAssociatedPreviewHandler(path, serverContext, &handler) || !handler) {
        fprintf(stderr, "[WindowsPreview] Preview handler activation failed.\n");
        return false;
    }

    // Explorer supplies an IPreviewHandlerFrame site so preview handlers can
    // communicate with the host. Adobe's handler may rely on this host contract
    // even when the preview itself does not use keyboard accelerators.
    IObjectWithSite* objectWithSite = nullptr;
    const HRESULT siteQueryResult = handler->QueryInterface(IID_PPV_ARGS(&objectWithSite));
    LogResult("QueryInterface(IObjectWithSite)", siteQueryResult);
    if (SUCCEEDED(siteQueryResult) && objectWithSite && g_previewFrame) {
        const HRESULT setSiteResult = objectWithSite->SetSite(
            static_cast<IPreviewHandlerFrame*>(g_previewFrame));
        LogResult("IObjectWithSite::SetSite(IPreviewHandlerFrame)", setSiteResult);
        IUnknown* currentSite = nullptr;
        const HRESULT getSiteResult = objectWithSite->GetSite(IID_IUnknown, reinterpret_cast<void**>(&currentSite));
        LogResult("IObjectWithSite::GetSite(IUnknown)", getSiteResult);
        if (currentSite) currentSite->Release();
        objectWithSite->Release();
    }

    // Explorer initializes every preview handler with the file before
    // calling SetWindow/DoPreview. Without this step handlers such as the
    // Microsoft Word preview handler cannot load the document.
    IInitializeWithFile* initializeWithFile = nullptr;
    HRESULT result = handler->QueryInterface(IID_PPV_ARGS(&initializeWithFile));
    LogResult("QueryInterface(IInitializeWithFile)", result);
    bool hasInitializationInterface = SUCCEEDED(result) && initializeWithFile;
    if (hasInitializationInterface) {
        result = initializeWithFile->Initialize(path.c_str(), STGM_READ);
        LogResult("IInitializeWithFile::Initialize", result);
        initializeWithFile->Release();
    }

    // Some Shell preview handlers use IInitializeWithItem rather than
    // IInitializeWithFile/IInitializeWithStream.
    // Try the Shell item contract before falling back to stream initialization.
    if (FAILED(result)) {
        IInitializeWithItem* initializeWithItem = nullptr;
        const HRESULT itemInterfaceResult = handler->QueryInterface(IID_PPV_ARGS(&initializeWithItem));
        LogResult("QueryInterface(IInitializeWithItem)", itemInterfaceResult);
        if (SUCCEEDED(itemInterfaceResult) && initializeWithItem) {
            IShellItem* shellItem = nullptr;
            const HRESULT itemResult = SHCreateItemFromParsingName(
                path.c_str(), nullptr, IID_PPV_ARGS(&shellItem));
            LogResult("SHCreateItemFromParsingName", itemResult);
            if (SUCCEEDED(itemResult) && shellItem) {
                result = initializeWithItem->Initialize(shellItem, STGM_READ);
                LogResult("IInitializeWithItem::Initialize", result);
                shellItem->Release();
            } else {
                result = itemResult;
            }
            initializeWithItem->Release();
            hasInitializationInterface = true;
        } else if (itemInterfaceResult != E_NOINTERFACE && FAILED(itemInterfaceResult)) {
            result = itemInterfaceResult;
        }
    }

    // Some handlers accept an IStream, while others require IInitializeWithItem.
    // Do not mistake E_NOINTERFACE for a transient failure: probe all supported
    // initialization contracts, then report an unsupported handler without
    // repeating the same activation in another COM context.
    if (FAILED(result)) {
        IInitializeWithStream* initializeWithStream = nullptr;
        const HRESULT streamInterfaceResult = handler->QueryInterface(IID_PPV_ARGS(&initializeWithStream));
        LogResult("QueryInterface(IInitializeWithStream)", streamInterfaceResult);
        if (SUCCEEDED(streamInterfaceResult) && initializeWithStream) {
            hasInitializationInterface = true;
            IStream* stream = nullptr;
            const HRESULT streamResult = SHCreateStreamOnFileEx(
                path.c_str(), STGM_READ | STGM_SHARE_DENY_NONE, FILE_ATTRIBUTE_NORMAL,
                FALSE, nullptr, &stream);
            LogResult("SHCreateStreamOnFileEx", streamResult);
            if (SUCCEEDED(streamResult) && stream) {
                result = initializeWithStream->Initialize(stream, STGM_READ);
                LogResult("IInitializeWithStream::Initialize", result);
                if (SUCCEEDED(result)) {
                    // Keep the stream alive for the entire preview lifetime.
                    // Several handlers defer reading/rendering until after Initialize.
                    g_previewStream = stream;
                    fprintf(stderr, "[WindowsPreview] Keeping initialization stream open until Unload.\n");
                } else {
                    stream->Release();
                }
            } else {
                result = streamResult;
            }
            initializeWithStream->Release();
        } else if (streamInterfaceResult != E_NOINTERFACE && FAILED(streamInterfaceResult)) {
            result = streamInterfaceResult;
        }
    }

    if (!hasInitializationInterface && unsupportedInitialization) {
        *unsupportedInitialization = true;
        fprintf(stderr, "[WindowsPreview] Preview handler does not support IInitializeWithFile, IInitializeWithItem, or IInitializeWithStream.\n");
    }

    RECT bounds{};
    GetClientRect(g_window, &bounds);
    if (SUCCEEDED(result)) {
        result = handler->SetWindow(g_window, &bounds);
        LogResult("IPreviewHandler::SetWindow", result);
    }
    // Supply the initial client rectangle before DoPreview as well as after it.
    // Some handlers create their renderer during DoPreview and need the initial
    // layout to be established before that renderer is started.
    if (SUCCEEDED(result)) {
        result = handler->SetRect(&bounds);
        LogResult("IPreviewHandler::SetRect before DoPreview", result);
    }
    if (SUCCEEDED(result)) {
        LogWindowState("Before DoPreview");
        ShowWindow(g_window, SW_SHOWNOACTIVATE);
        UpdateWindow(g_window);
        LogWindowState("Visible before DoPreview");
        result = handler->DoPreview();
        LogResult("IPreviewHandler::DoPreview", result);
        LogWindowState("After DoPreview");
        LogScreenPixelSample(g_window, "Host window screen content after DoPreview");
        LogPreviewChildWindows("After DoPreview");

        // Some handlers (notably Adobe's PDF handler) create their child
        // rendering windows during DoPreview but do not lay them out until
        // they receive the final client rectangle afterwards. Re-apply the
        // documented preview-handler rectangle once initialization is complete.
        if (SUCCEEDED(result)) {
            RECT finalBounds{};
            GetClientRect(g_window, &finalBounds);
            const HRESULT finalRectResult = handler->SetRect(&finalBounds);
            LogResult("IPreviewHandler::SetRect after DoPreview", finalRectResult);
            RedrawWindow(g_window, nullptr, nullptr,
                RDW_INVALIDATE | RDW_ALLCHILDREN | RDW_UPDATENOW);
            LogScreenPixelSample(g_window, "Host window screen content after final SetRect");
            LogPreviewChildWindows("After final SetRect");
        }
    }
    if (FAILED(result)) {
        LogResult("Preview initialization failed", result);
        handler->Unload();
        handler->Release();
        if (g_previewStream) {
            g_previewStream->Release();
            g_previewStream = nullptr;
        }
        ShowWindow(g_window, SW_HIDE);
        return false;
    }

    g_handler = handler;
    ShowWindow(g_window, SW_SHOWNOACTIVATE);
    return true;
}


bool OpenPreview(const std::wstring& path) {
    g_previewHandlerFound = false;
    // Some handlers (notably Adobe's PDF preview handler) can be activated
    // in-process but fail from DoPreview(). Other handlers require in-process
    // activation. Try the out-of-process COM server first, then retry with
    // the in-process server, creating and initializing a fresh handler each time.
    constexpr DWORD serverContexts[] = { CLSCTX_LOCAL_SERVER, CLSCTX_INPROC_SERVER };
    for (const DWORD serverContext : serverContexts) {
        bool unsupportedInitialization = false;
        if (OpenPreviewWithContext(path, serverContext, &unsupportedInitialization)) return true;
        LogResult(serverContext == CLSCTX_LOCAL_SERVER
            ? "Preview attempt using CLSCTX_LOCAL_SERVER failed"
            : "Preview attempt using CLSCTX_INPROC_SERVER failed", E_FAIL);
        if (unsupportedInitialization) {
            fprintf(stderr, "[WindowsPreview] Skipping alternate COM activation context because the handler does not expose a supported initialization interface.\n");
            break;
        }
    }
    return false;
}

void ApplyBounds(int x, int y, int width, int height) {
    if (!g_window) return;
    fprintf(stderr, "[WindowsPreview] Resize request: x=%d y=%d width=%d height=%d\n", x, y, width, height);
    SetLastError(ERROR_SUCCESS);
    const BOOL positioned = SetWindowPos(g_window, HWND_TOP, x, y, std::max(0, width), std::max(0, height),
        SWP_NOACTIVATE);
    fprintf(stderr, "[WindowsPreview] SetWindowPos: success=%d lastError=%lu\n",
        positioned ? 1 : 0, static_cast<unsigned long>(GetLastError()));
    LogWindowState("After resize");
    if (g_handler) {
        RECT bounds{};
        GetClientRect(g_window, &bounds);
        g_handler->SetRect(&bounds);
    }
}

void ProcessCommand(const std::wstring& command) {
    if (command.rfind(L"PREVIEW\t", 0) == 0) {
        const std::wstring path = command.substr(8);
        const bool opened = OpenPreview(path);
        if (!opened) {
            // No registered handler or a handler failure: leave the host empty
            // and let the renderer show the existing application file icon.
            ReleasePreview();
        }
        const char* response = opened ? "PREVIEW\tOK\n"
            : g_previewHandlerFound ? "PREVIEW\tERROR\n" : "PREVIEW\tNONE\n";
        std::cout << response << std::flush;
        if (!opened && g_previewHandlerFound) {
            fprintf(stderr, "[WindowsPreview] Handler failed; host will be restarted before the next preview.\n");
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
    if (command == L"HIDE") {
        ReleasePreview();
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
        std::wstring line(static_cast<size_t>(required), L'\0');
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
    // Match Electron's per-monitor DPI awareness so child-window coordinates
    // use physical pixels consistently on scaled and mixed-DPI displays.
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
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

    ShowWindow(g_window, SW_HIDE);
    g_previewFrame = new (std::nothrow) PreviewHandlerFrame();
    if (!g_previewFrame) {
        DestroyWindow(g_window);
        g_window = nullptr;
        CoUninitialize();
        return 12;
    }
    std::cout << "READY\n" << std::flush;
    std::thread reader(ReadCommands);
    MSG message{};
    while (GetMessageW(&message, nullptr, 0, 0) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    if (reader.joinable()) reader.join();
    ReleasePreview();
    if (g_previewFrame) {
        g_previewFrame->Release();
        g_previewFrame = nullptr;
    }
    g_window = nullptr;
    CoUninitialize();
    return 0;
}
}

int wmain(int argc, wchar_t** argv) {
    if (argc != 2) return 2;
    wchar_t* end = nullptr;
    const unsigned long long rawHandle = _wcstoui64(argv[1], &end, 0);
    if (!end || *end != L'\0' || rawHandle == 0) return 3;
    HWND parent = reinterpret_cast<HWND>(static_cast<ULONG_PTR>(rawHandle));
    if (!IsWindow(parent)) return 4;
    return Run(parent);
}
