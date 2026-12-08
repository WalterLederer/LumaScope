#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shobjidl.h>
#include <commdlg.h>
#include <commctrl.h>
#pragma comment(lib, "Comctl32.lib")
#pragma comment(lib, "Comdlg32.lib")
#include <objbase.h>
#include <string>
#include <memory>
#include <cstdio>
#include <cstring>
#include <cstdint>
#include <cwchar>
#include <cwctype>
#include <thread>
#include <iostream>
#include <new>
#include <set>
#include <map>
#include <vector>
#include <algorithm>
#include <iterator>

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


constexpr UINT kEditContextMenuCommand = 0x8000;
constexpr UINT kLumaScopeMenuCommand = 0x8001;
HWND g_hostWindow = nullptr;
HWND g_invocationOwner = nullptr;
IContextMenu2* g_activeMenu2 = nullptr;
IContextMenu3* g_activeMenu3 = nullptr;

struct MenuEntry {
    std::wstring key;
    std::wstring label;
    std::wstring application;
    unsigned depth = 0;
    int position = -1;
    bool separator = false;
    bool customSeparator = false;
    bool available = true;
};
struct ColoredMenuItem { std::wstring label; COLORREF color; bool submenu = false; };
std::map<std::wstring, COLORREF> g_menuColors;
std::set<ULONG_PTR> g_coloredMenuData;
std::wstring g_lastChangedColorKey;

std::wstring ReadRegistryString(HKEY root, const std::wstring& subKey, const wchar_t* valueName) {
    HKEY key = nullptr;
    if (RegOpenKeyExW(root, subKey.c_str(), 0, KEY_READ, &key) != ERROR_SUCCESS) return {};
    DWORD type = 0;
    DWORD bytes = 0;
    std::wstring value;
    if (RegQueryValueExW(key, valueName, nullptr, &type, nullptr, &bytes) == ERROR_SUCCESS
        && (type == REG_SZ || type == REG_EXPAND_SZ) && bytes >= sizeof(wchar_t)) {
        value.resize(bytes / sizeof(wchar_t));
        if (RegQueryValueExW(key, valueName, nullptr, &type,
            reinterpret_cast<BYTE*>(value.data()), &bytes) == ERROR_SUCCESS) {
            while (!value.empty() && value.back() == L'\\0') value.pop_back();
        } else value.clear();
    }
    RegCloseKey(key);
    return value;
}

std::wstring FileNameWithoutExtension(std::wstring path) {
    const size_t slash = path.find_last_of(L"\\/");
    if (slash != std::wstring::npos) path.erase(0, slash + 1);
    const size_t dot = path.find_last_of(L'.');
    if (dot != std::wstring::npos) path.erase(dot);
    return path;
}

std::wstring GetContextMenuApplication(IContextMenu* menu) {
    if (!menu) return L"Unknown app";
    IPersist* persist = nullptr;
    if (FAILED(menu->QueryInterface(IID_PPV_ARGS(&persist))) || !persist) return L"Windows / Unknown";
    CLSID classId{};
    const HRESULT result = persist->GetClassID(&classId);
    persist->Release();
    if (FAILED(result)) return L"Windows / Unknown";

    wchar_t clsidText[64]{};
    if (!StringFromGUID2(classId, clsidText, static_cast<int>(std::size(clsidText)))) return L"Windows / Unknown";
    const std::wstring classKey = std::wstring(L"CLSID\\") + clsidText;
    std::wstring friendlyName = ReadRegistryString(HKEY_CLASSES_ROOT, classKey, nullptr);
    if (friendlyName.empty()) friendlyName = ReadRegistryString(HKEY_CLASSES_ROOT, classKey, L"FriendlyName");
    if (!friendlyName.empty()) return friendlyName;

    const std::wstring server = ReadRegistryString(HKEY_CLASSES_ROOT, classKey + L"\\InprocServer32", nullptr);
    if (!server.empty()) {
        const std::wstring module = FileNameWithoutExtension(server);
        if (!module.empty() && module != L"shell32" && module != L"windows.storage") return module;
    }
    return L"Windows / Unknown";
}

std::wstring NormalizeApplicationLabel(std::wstring value) {
    value.erase(std::remove_if(value.begin(), value.end(), [](wchar_t ch) {
        return ch == L'&' || ch == L' ' || ch == L'\\t' || ch == L'.';
    }), value.end());
    std::transform(value.begin(), value.end(), value.begin(), [](wchar_t ch) { return static_cast<wchar_t>(std::towlower(ch)); });
    return value;
}

std::wstring GetMenuCommandApplication(IContextMenu* menu, UINT commandId,
    const std::wstring& label, const std::wstring& itemPath) {
    if (!menu || commandId < 1 || commandId > 0x7FFF) return L"Windows / Unknown";

    // The HMENU is assembled from multiple Shell extensions. Its command IDs
    // cannot safely be mapped back to a single IContextMenu handler; asking the
    // aggregate interface for a verb can return another extension's verb.
    // Leave the application unset rather than attributing unrelated commands.
    (void)label;
    (void)itemPath;

    return L"Windows / Unknown";
}

std::wstring MenuItemText(HMENU menu, UINT position, UINT id) {
    wchar_t buffer[1024]{};
    MENUITEMINFOW info{};
    info.cbSize = sizeof(info);
    info.fMask = MIIM_STRING;
    info.dwTypeData = buffer;
    info.cch = static_cast<UINT>(std::size(buffer) - 1);
    if (GetMenuItemInfoW(menu, position, TRUE, &info) && buffer[0]) return buffer;
    wchar_t fallback[64]{};
    std::swprintf(fallback, std::size(fallback), L"(Shell command %u)", id);
    return fallback;
}

std::wstring MakeMenuKey(const std::wstring& parent, const std::wstring& label, unsigned duplicate) {
    std::wstring key = parent;
    key += L"\x1f";
    key += label;
    key += L"#";
    key += std::to_wstring(duplicate);
    return key;
}

void CollectMenuEntries(HMENU menu, IContextMenu* shellMenu, const std::wstring& itemPath,
    const std::wstring& parent, unsigned depth, const std::wstring& fallbackApplication,
    std::vector<MenuEntry>& entries) {
    std::map<std::wstring, unsigned> duplicates;
    for (int position = 0; position < GetMenuItemCount(menu); ++position) {
        MENUITEMINFOW info{};
        info.cbSize = sizeof(info);
        // Read structural metadata independently from the label. Some shell
        // extensions expose owner-drawn items whose MIIM_STRING lookup fails;
        // that must not make an otherwise valid top-level command disappear.
        info.fMask = MIIM_ID | MIIM_SUBMENU | MIIM_FTYPE;
        if (!GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &info)) {
            fwprintf(stderr, L"[LumaScopeShellHost] Menu metadata inspection failed at position=%d.\n", position);
            continue;
        }
        if (info.fType & MFT_SEPARATOR) {
            const std::wstring key = L"__LUMASCOPE_SHELL_SEPARATOR__" + std::to_wstring(position);
            entries.push_back({key, L"Existing separator", L"Windows Shell", depth, position, true, false});
            fwprintf(stderr, L"[LumaScopeShellHost] Menu separator at position=%d.\\n", position);
            continue;
        }

        // A top-level submenu is itself a context-menu command and must be
        // editable like a leaf command. Keep its child entries out of the
        // editor; selecting the parent retains or removes the whole submenu.
        if (info.hSubMenu) {
            const std::wstring submenuLabel = MenuItemText(menu, static_cast<UINT>(position), info.wID);
            const unsigned duplicate = duplicates[submenuLabel]++;
            const std::wstring key = MakeMenuKey(parent, submenuLabel, duplicate);
            const std::wstring application = GetMenuCommandApplication(
                shellMenu, info.wID, submenuLabel, itemPath);
            entries.push_back({key, submenuLabel, application, depth, position});
            fwprintf(stderr, L"[LumaScopeShellHost] Editor candidate top-level submenu: position=%d id=%u label='%ls' app='%ls'.\n",
                position, info.wID, submenuLabel.c_str(), application.c_str());
            continue;
        }

        wchar_t menuText[1024]{};
        MENUITEMINFOW textInfo{};
        textInfo.cbSize = sizeof(textInfo);
        textInfo.fMask = MIIM_STRING;
        textInfo.dwTypeData = menuText;
        textInfo.cch = static_cast<UINT>(std::size(menuText) - 1);
        const bool hasText = GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &textInfo) && menuText[0];
        std::wstring label = hasText ? menuText : MenuItemText(menu, static_cast<UINT>(position), info.wID);
        if (!hasText) {
            fwprintf(stderr, L"[LumaScopeShellHost] Top-level command has no readable label; using command id fallback: position=%d id=%u type=0x%X.\n",
                position, info.wID, info.fType);
        }
        const unsigned duplicate = duplicates[label]++;
        const std::wstring key = MakeMenuKey(parent, label, duplicate);
        const std::wstring application = GetMenuCommandApplication(
            shellMenu, info.wID, label, itemPath);
        entries.push_back({key, label, application, depth, position});
    }
}

struct MenuItemSnapshot {
    MENUITEMINFOW info{};
    std::wstring text;
};

void MergeStoredMenuEntries(std::vector<MenuEntry>& entries, const std::vector<std::wstring>& orderedKeys) {
    std::set<std::wstring> known;
    for (const auto& entry : entries) known.insert(entry.key);
    for (const auto& key : orderedKeys) {
        if (known.find(key) != known.end() || key.rfind(L"__LUMASCOPE_SEPARATOR__", 0) == 0
            || key.rfind(L"__LUMASCOPE_SHELL_SEPARATOR__", 0) == 0) continue;
        const size_t separator = key.find_last_of(L'\x1f');
        if (separator == std::wstring::npos || separator + 1 >= key.size()) continue;
        std::wstring label = key.substr(separator + 1);
        const size_t suffix = label.find_last_of(L'#');
        if (suffix != std::wstring::npos && suffix + 1 < label.size()
            && std::all_of(label.begin() + static_cast<std::ptrdiff_t>(suffix + 1), label.end(),
                [](wchar_t ch) { return ch >= L'0' && ch <= L'9'; })) label.resize(suffix);
        if (label.empty()) continue;
        entries.push_back({key, label, L"Windows / Unknown", 0, -1, false, false, false});
        known.insert(key);
    }
    std::vector<MenuEntry> ordered;
    ordered.reserve(entries.size());
    std::set<std::wstring> added;
    for (const auto& key : orderedKeys) {
        const auto found = std::find_if(entries.begin(), entries.end(),
            [&key](const MenuEntry& entry) { return entry.key == key; });
        if (found != entries.end() && added.insert(key).second) ordered.push_back(*found);
    }
    for (const auto& entry : entries)
        if (added.insert(entry.key).second) ordered.push_back(entry);
    entries = std::move(ordered);
}

void ApplyMenuOrder(HMENU menu, std::vector<MenuEntry>& entries, const std::vector<std::wstring>& orderedKeys) {
    if (entries.size() < 2 || orderedKeys.empty()) return;
    std::vector<MenuEntry> nativeEntries;
    for (const auto& entry : entries) if (!entry.customSeparator) nativeEntries.push_back(entry);
    if (nativeEntries.size() < 2) return;

    std::map<std::wstring, size_t> ranks;
    for (size_t i = 0; i < orderedKeys.size(); ++i) ranks.emplace(orderedKeys[i], i);

    std::vector<size_t> sortedIndices(nativeEntries.size());
    for (size_t i = 0; i < nativeEntries.size(); ++i) sortedIndices[i] = i;
    std::stable_sort(sortedIndices.begin(), sortedIndices.end(), [&](size_t a, size_t b) {
        const auto ra = ranks.find(nativeEntries[a].key);
        const auto rb = ranks.find(nativeEntries[b].key);
        const size_t va = ra == ranks.end() ? orderedKeys.size() + a : ra->second;
        const size_t vb = rb == ranks.end() ? orderedKeys.size() + b : rb->second;
        return va < vb;
    });
    bool changed = false;
    for (size_t i = 0; i < sortedIndices.size(); ++i) {
        if (sortedIndices[i] != i) { changed = true; break; }
    }
    if (!changed) return;

    // Capture every Shell item before changing the menu. Replacing item
    // metadata in-place is unreliable for some IContextMenu implementations,
    // especially submenu and owner-drawn entries. RemoveMenu keeps submenu
    // handles alive; reinserting the complete snapshots moves the real items.
    std::vector<int> positions;
    std::vector<MenuItemSnapshot> snapshots;
    positions.reserve(entries.size());
    snapshots.reserve(entries.size());
    for (const auto& entry : nativeEntries) {
        if (entry.position < 0 || entry.position >= GetMenuItemCount(menu)) return;
        MenuItemSnapshot snapshot{};
        snapshot.info.cbSize = sizeof(snapshot.info);
        snapshot.info.fMask = MIIM_FTYPE | MIIM_STATE | MIIM_ID | MIIM_SUBMENU
            | MIIM_CHECKMARKS | MIIM_DATA | MIIM_BITMAP;
        if (!GetMenuItemInfoW(menu, static_cast<UINT>(entry.position), TRUE, &snapshot.info)) return;
        if (!(snapshot.info.fType & (MFT_OWNERDRAW | MFT_SEPARATOR))) {
            snapshot.text = MenuItemText(menu, static_cast<UINT>(entry.position), snapshot.info.wID);
            snapshot.info.fMask |= MIIM_STRING;
        }
        positions.push_back(entry.position);
        snapshots.push_back(std::move(snapshot));
    }

    // Remove from the end so original positions remain valid. Separators and
    // any menu items not represented in the editor stay in their exact slots.
    for (auto it = positions.rbegin(); it != positions.rend(); ++it) {
        if (!RemoveMenu(menu, static_cast<UINT>(*it), MF_BYPOSITION)) {
            fwprintf(stderr, L"[LumaScopeShellHost] Could not detach menu item at position=%d.\n", *it);
            return;
        }
    }

    for (size_t slot = 0; slot < positions.size(); ++slot) {
        auto snapshot = snapshots[sortedIndices[slot]];
        snapshot.info.dwTypeData = snapshot.text.empty() ? nullptr : snapshot.text.data();
        snapshot.info.cch = static_cast<UINT>(snapshot.text.size());
        if (!InsertMenuItemW(menu, static_cast<UINT>(positions[slot]), TRUE, &snapshot.info)) {
            fwprintf(stderr, L"[LumaScopeShellHost] Could not reinsert ordered menu item at position=%d.\n", positions[slot]);
            return;
        }
    }

    std::vector<MenuEntry> reordered;
    reordered.reserve(entries.size());
    for (size_t slot = 0; slot < sortedIndices.size(); ++slot) {
        MenuEntry entry = nativeEntries[sortedIndices[slot]];
        entry.position = positions[slot];
        reordered.push_back(std::move(entry));
    }
    entries.erase(std::remove_if(entries.begin(), entries.end(), [](const MenuEntry& entry) { return entry.customSeparator; }), entries.end());
    entries.insert(entries.end(), std::make_move_iterator(reordered.begin()), std::make_move_iterator(reordered.end()));
    fwprintf(stderr, L"[LumaScopeShellHost] Applied saved order to %zu Shell menu entries.\n", entries.size());
}
void RestoreCustomSeparatorEntries(std::vector<MenuEntry>& entries,
    const std::vector<std::wstring>& orderedKeys, const std::set<std::wstring>& selected) {
    if (orderedKeys.empty()) return;

    // Rebuild the editor's entry sequence from the persisted key sequence.
    // Counting positions is not sufficient: keys from unavailable/changed Shell
    // extensions and filtered entries otherwise shift custom separators.
    std::map<std::wstring, size_t> entryByKey;
    for (size_t i = 0; i < entries.size(); ++i) {
        if (!entries[i].customSeparator) entryByKey.emplace(entries[i].key, i);
    }

    std::vector<bool> used(entries.size(), false);
    std::vector<MenuEntry> restored;
    restored.reserve(entries.size() + orderedKeys.size());
    std::set<std::wstring> restoredSeparators;
    for (const auto& key : orderedKeys) {
        if (key.rfind(L"__LUMASCOPE_SEPARATOR__", 0) == 0) {
            if (selected.find(key) != selected.end() && restoredSeparators.insert(key).second) {
                restored.push_back(MenuEntry{key, L"Separator", L"LumaScope", 0, -1, true, true});
            }
            continue;
        }

        const auto found = entryByKey.find(key);
        if (found == entryByKey.end() || used[found->second]) continue;
        used[found->second] = true;
        restored.push_back(std::move(entries[found->second]));
    }

    // Keep newly introduced or otherwise unrecorded Shell entries available
    // after the persisted sequence without disturbing their native order.
    for (size_t i = 0; i < entries.size(); ++i) {
        if (!used[i] && !entries[i].customSeparator)
            restored.push_back(std::move(entries[i]));
    }
    entries = std::move(restored);
}

void ApplyCustomSeparators(HMENU menu, const std::vector<std::wstring>& orderedKeys,
    const std::set<std::wstring>& selected) {
    size_t visibleCommandsBefore = 0;
    for (const auto& key : orderedKeys) {
        const bool customSeparator = key.rfind(L"__LUMASCOPE_SEPARATOR__", 0) == 0;
        const bool nativeSeparator = key.rfind(L"__LUMASCOPE_SHELL_SEPARATOR__", 0) == 0;
        if (nativeSeparator) continue;
        if (!customSeparator) {
            if (selected.find(key) != selected.end()) ++visibleCommandsBefore;
            continue;
        }
        if (selected.find(key) == selected.end()) continue;

        int position = 0;
        size_t seenCommands = 0;
        const int count = GetMenuItemCount(menu);
        while (position < count && seenCommands < visibleCommandsBefore) {
            MENUITEMINFOW info{};
            info.cbSize = sizeof(info);
            info.fMask = MIIM_FTYPE;
            if (GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &info)
                && !(info.fType & MFT_SEPARATOR)) {
                ++seenCommands;
            }
            ++position;
        }
        // Keep separators already located at this boundary before the newly
        // inserted one. The following normalization pass collapses duplicates.
        while (position < GetMenuItemCount(menu)) {
            MENUITEMINFOW info{};
            info.cbSize = sizeof(info);
            info.fMask = MIIM_FTYPE;
            if (!GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &info)
                || !(info.fType & MFT_SEPARATOR)) break;
            ++position;
        }
        InsertMenuW(menu, static_cast<UINT>(position), MF_BYPOSITION | MF_SEPARATOR, 0, nullptr);
    }
}

void ApplyMenuSeparatorFilter(HMENU menu, const std::vector<MenuEntry>& entries,
    const std::set<std::wstring>& selected) {
    std::vector<int> removePositions;
    for (const auto& entry : entries) {
        if (!entry.separator || entry.customSeparator) continue;
        if (selected.find(entry.key) == selected.end() && entry.position >= 0)
            removePositions.push_back(entry.position);
    }
    std::sort(removePositions.rbegin(), removePositions.rend());
    for (const int position : removePositions) {
        if (position < GetMenuItemCount(menu))
            DeleteMenu(menu, static_cast<UINT>(position), MF_BYPOSITION);
    }
}

void ApplyMenuFilter(HMENU menu, const std::wstring& parent, const std::set<std::wstring>& allowed) {
    std::map<std::wstring, unsigned> duplicates;
    for (int position = GetMenuItemCount(menu) - 1; position >= 0; --position) {
        MENUITEMINFOW info{};
        info.cbSize = sizeof(info);
        info.fMask = MIIM_ID | MIIM_SUBMENU | MIIM_FTYPE;
        if (!GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &info)
            || (info.fType & MFT_SEPARATOR)) continue;
        if (info.hSubMenu) {
            // The parent item is the filter unit; never recurse into its children.
            const std::wstring submenuLabel = MenuItemText(menu, static_cast<UINT>(position), info.wID);
            unsigned duplicate = 0;
            for (int previous = 0; previous < position; ++previous) {
                MENUITEMINFOW prior{}; prior.cbSize = sizeof(prior); prior.fMask = MIIM_FTYPE | MIIM_SUBMENU | MIIM_ID;
                if (!GetMenuItemInfoW(menu, static_cast<UINT>(previous), TRUE, &prior) || (prior.fType & MFT_SEPARATOR)) continue;
                const std::wstring priorLabel = MenuItemText(menu, static_cast<UINT>(previous), prior.wID);
                if (priorLabel == submenuLabel) ++duplicate;
            }
            const std::wstring key = MakeMenuKey(parent, submenuLabel, duplicate);
            if (allowed.find(key) == allowed.end()) DeleteMenu(menu, static_cast<UINT>(position), MF_BYPOSITION);
            continue;
        }

        // Use the same fallback label as CollectMenuEntries for owner-drawn
        // commands whose shell extension does not expose MIIM_STRING.
        wchar_t menuText[1024]{};
        MENUITEMINFOW textInfo{};
        textInfo.cbSize = sizeof(textInfo);
        textInfo.fMask = MIIM_STRING;
        textInfo.dwTypeData = menuText;
        textInfo.cch = static_cast<UINT>(std::size(menuText) - 1);
        const bool hasText = GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &textInfo) && menuText[0];
        const std::wstring label = hasText ? std::wstring(menuText)
            : MenuItemText(menu, static_cast<UINT>(position), info.wID);
        unsigned duplicate = 0;
        for (int previous = 0; previous < position; ++previous) {
            MENUITEMINFOW prior{};
            prior.cbSize = sizeof(prior);
            prior.fMask = MIIM_FTYPE | MIIM_SUBMENU | MIIM_ID;
            if (!GetMenuItemInfoW(menu, static_cast<UINT>(previous), TRUE, &prior)
                || (prior.fType & MFT_SEPARATOR) || prior.hSubMenu) continue;
            wchar_t priorText[1024]{};
            MENUITEMINFOW priorTextInfo{};
            priorTextInfo.cbSize = sizeof(priorTextInfo);
            priorTextInfo.fMask = MIIM_STRING;
            priorTextInfo.dwTypeData = priorText;
            priorTextInfo.cch = static_cast<UINT>(std::size(priorText) - 1);
            const bool priorHasText = GetMenuItemInfoW(menu, static_cast<UINT>(previous), TRUE, &priorTextInfo)
                && priorText[0];
            const std::wstring priorLabel = priorHasText ? std::wstring(priorText)
                : MenuItemText(menu, static_cast<UINT>(previous), prior.wID);
            if (priorLabel == label) ++duplicate;
        }
        const std::wstring key = MakeMenuKey(parent, label, duplicate);
        if (allowed.find(key) == allowed.end()) {
            DeleteMenu(menu, static_cast<UINT>(position), MF_BYPOSITION);
        }
    }
}

// Removing commands can leave separators adjacent to each other or at
// the beginning/end of the popup. Keep at most one separator between
// remaining entries and remove separators without content on either side.
void NormalizeMenuSeparators(HMENU menu) {
    bool previousWasSeparator = true;
    int position = 0;
    while (position < GetMenuItemCount(menu)) {
        MENUITEMINFOW info{};
        info.cbSize = sizeof(info);
        info.fMask = MIIM_FTYPE;
        if (!GetMenuItemInfoW(menu, static_cast<UINT>(position), TRUE, &info)) {
            ++position;
            previousWasSeparator = false;
            continue;
        }
        const bool separator = (info.fType & MFT_SEPARATOR) != 0;
        if (separator && previousWasSeparator) {
            DeleteMenu(menu, static_cast<UINT>(position), MF_BYPOSITION);
            continue;
        }
        previousWasSeparator = separator;
        ++position;
    }

    const int count = GetMenuItemCount(menu);
    if (count > 0) {
        MENUITEMINFOW last{};
        last.cbSize = sizeof(last);
        last.fMask = MIIM_FTYPE;
        if (GetMenuItemInfoW(menu, static_cast<UINT>(count - 1), TRUE, &last)
            && (last.fType & MFT_SEPARATOR)) {
            DeleteMenu(menu, static_cast<UINT>(count - 1), MF_BYPOSITION);
        }
    }
}

std::wstring EncodeMenuKey(const std::wstring& value) {
    static constexpr wchar_t digits[] = L"0123456789ABCDEF";
    std::wstring encoded;
    for (wchar_t ch : value) {
        const unsigned int v = static_cast<unsigned int>(ch);
        for (int shift = 12; shift >= 0; shift -= 4) encoded.push_back(digits[(v >> shift) & 0xF]);
    }
    return encoded;
}

std::set<std::wstring> DecodeMenuKeys(const std::wstring& encoded) {
    std::set<std::wstring> result;
    size_t start = 0;
    while (start < encoded.size()) {
        const size_t end = encoded.find(L',', start);
        const std::wstring value = encoded.substr(start, end == std::wstring::npos ? end : end - start);
        if (!value.empty() && value.size() % 4 == 0) {
            std::wstring decoded;
            bool valid = true;
            for (size_t i = 0; valid && i < value.size(); i += 4) {
                unsigned int code = 0;
                for (size_t j = 0; j < 4; ++j) {
                    const wchar_t ch = value[i + j];
                    const int digit = ch >= L'0' && ch <= L'9' ? ch - L'0'
                        : ch >= L'A' && ch <= L'F' ? ch - L'A' + 10
                        : ch >= L'a' && ch <= L'f' ? ch - L'a' + 10 : -1;
                    if (digit < 0) { valid = false; break; }
                    code = (code << 4) | static_cast<unsigned int>(digit);
                }
                if (valid) decoded.push_back(static_cast<wchar_t>(code));
            }
            if (valid && !decoded.empty()) result.insert(std::move(decoded));
        }
        if (end == std::wstring::npos) break;
        start = end + 1;
    }
    return result;
}

void EmitMenuFilter(const std::vector<MenuEntry>& entries, const std::set<std::wstring>& selected, bool folderMenu) {
    const std::wstring type = folderMenu ? L"folders" : L"files";
    for (const auto& entry : entries) {
        const std::wstring record = L"FILTER\t" + type + L"\t1\t" + EncodeMenuKey(entry.key)
            + L"\t" + EncodeMenuKey(entry.label) + L"\t" + EncodeMenuKey(entry.application)
            + L"\t" + (selected.find(entry.key) != selected.end() ? L"1" : L"0")
            + L"\t" + (g_menuColors.count(entry.key) ? [&entry]() { wchar_t rgb[7]{}; std::swprintf(rgb, 7, L"%06X", static_cast<unsigned>((GetRValue(g_menuColors[entry.key]) << 16) | (GetGValue(g_menuColors[entry.key]) << 8) | GetBValue(g_menuColors[entry.key]))); return std::wstring(rgb); }() : L"") + L"\n";
        std::string bytes;
        bytes.reserve(record.size());
        for (wchar_t ch : record) bytes.push_back(static_cast<char>(ch));
        WritePipeLine(STD_OUTPUT_HANDLE, bytes.c_str());
    }
    const char* done = folderMenu ? "FILTER_DONE\tfolders\n" : "FILTER_DONE\tfiles\n";
    WritePipeLine(STD_OUTPUT_HANDLE, done);
}

struct ContextMenuEditorState {
    std::vector<MenuEntry>* entries = nullptr;
    std::set<std::wstring>* selected = nullptr;
    bool* configured = nullptr;
    bool folderMenu = false;
    std::vector<MenuEntry> originalEntries;
    std::set<std::wstring> workingSelected;
    std::map<std::wstring, COLORREF> originalColors;
    std::map<std::wstring, COLORREF> workingColors;
    std::vector<std::wstring> rightOrder;
    HWND available = nullptr;
    HWND visible = nullptr;
    HWND availableSearch = nullptr;
    HWND visibleSearch = nullptr;
    HWND tooltips = nullptr;
    bool accepted = false;
};

constexpr wchar_t kContextEditorClass[] = L"LumaScopeContextMenuEditor";
constexpr int kAvailableList = 4101;
constexpr int kVisibleList = 4102;
constexpr int kAvailableSearch = 4103;
constexpr int kVisibleSearch = 4104;
constexpr int kAddEntry = 4105;
constexpr int kRemoveEntry = 4106;
constexpr int kMoveUp = 4107;
constexpr int kMoveDown = 4108;
constexpr int kAddSeparator = 4109;
constexpr int kChooseColor = 4110;
constexpr int kClearColor = 4111;
constexpr int kEditorOk = 4112;
constexpr int kEditorCancel = 4113;
constexpr int kAvailableTitle = 4114;
constexpr int kVisibleTitle = 4115;
constexpr int kAddAllEntries = 4116;
constexpr int kRemoveAllEntries = 4117;

std::wstring EditorEntryLabel(const MenuEntry& entry) {
    if (entry.separator) return L"----------------  [Separator]";
    std::wstring label(entry.depth * 2, L' ');
    label += entry.label;
    if (!entry.application.empty()
        && entry.application != L"Windows / Unknown"
        && entry.application != L"Unknown app") {
        label += L"    [";
        label += entry.application;
        label += L"]";
    }
    return label;
}

bool ContainsInsensitive(const std::wstring& value, const std::wstring& query) {
    if (query.empty()) return true;
    auto lower = [](std::wstring text) {
        std::transform(text.begin(), text.end(), text.begin(),
            [](wchar_t ch) { return static_cast<wchar_t>(std::towlower(ch)); });
        return text;
    };
    return lower(value).find(lower(query)) != std::wstring::npos;
}

void RefreshEditorLists(HWND window, ContextMenuEditorState& state) {
    SendMessageW(state.available, LB_RESETCONTENT, 0, 0);
    SendMessageW(state.visible, LB_RESETCONTENT, 0, 0);
    wchar_t search[512]{};
    GetWindowTextW(state.availableSearch, search, static_cast<int>(std::size(search)));
    const std::wstring availableQuery(search);
    GetWindowTextW(state.visibleSearch, search, static_cast<int>(std::size(search)));
    const std::wstring visibleQuery(search);

    for (const auto& entry : state.originalEntries) {
        const bool isVisible = state.workingSelected.find(entry.key) != state.workingSelected.end();
        const std::wstring label = EditorEntryLabel(entry);
        if (!isVisible && ContainsInsensitive(label, availableQuery)) {
            const LRESULT index = SendMessageW(state.available, LB_ADDSTRING, 0,
                reinterpret_cast<LPARAM>(label.c_str()));
            if (index != LB_ERR && index != LB_ERRSPACE)
                SendMessageW(state.available, LB_SETITEMDATA, static_cast<WPARAM>(index),
                    static_cast<LPARAM>(&entry - state.originalEntries.data()));
        }
    }
    for (const auto& key : state.rightOrder) {
        if (state.workingSelected.find(key) == state.workingSelected.end()) continue;
        const auto found = std::find_if(state.originalEntries.begin(), state.originalEntries.end(),
            [&key](const MenuEntry& entry) { return entry.key == key; });
        if (found == state.originalEntries.end()) continue;
        const std::wstring label = EditorEntryLabel(*found);
        if (ContainsInsensitive(label, visibleQuery)) {
            const LRESULT index = SendMessageW(state.visible, LB_ADDSTRING, 0,
                reinterpret_cast<LPARAM>(label.c_str()));
            if (index != LB_ERR && index != LB_ERRSPACE)
                SendMessageW(state.visible, LB_SETITEMDATA, static_cast<WPARAM>(index),
                    static_cast<LPARAM>(std::distance(state.originalEntries.begin(), found)));
        }
    }
    const bool hasAvailable = SendMessageW(state.available, LB_GETCOUNT, 0, 0) > 0;
    const bool hasVisible = SendMessageW(state.visible, LB_GETCOUNT, 0, 0) > 0;
    EnableWindow(GetDlgItem(window, kAddEntry), hasAvailable);
    EnableWindow(GetDlgItem(window, kAddAllEntries), hasAvailable);
    EnableWindow(GetDlgItem(window, kRemoveEntry), hasVisible);
    EnableWindow(GetDlgItem(window, kRemoveAllEntries), hasVisible);
    EnableWindow(GetDlgItem(window, kChooseColor), hasVisible);
    EnableWindow(GetDlgItem(window, kClearColor), hasVisible);
    EnableWindow(GetDlgItem(window, kMoveUp), hasVisible);
    EnableWindow(GetDlgItem(window, kMoveDown), hasVisible);
}

void SetEditorSelection(HWND list, int index) {
    if (index >= 0) SendMessageW(list, LB_SETCURSEL, static_cast<WPARAM>(index), 0);
}

std::wstring GetVisibleSelectedKey(const ContextMenuEditorState& state) {
    const LRESULT index = SendMessageW(state.visible, LB_GETCURSEL, 0, 0);
    if (index == LB_ERR) return {};
    const LRESULT entryIndex = SendMessageW(state.visible, LB_GETITEMDATA, static_cast<WPARAM>(index), 0);
    if (entryIndex < 0 || static_cast<size_t>(entryIndex) >= state.originalEntries.size()) return {};
    return state.originalEntries[static_cast<size_t>(entryIndex)].key;
}

void SetVisibleSelectionByKey(ContextMenuEditorState& state, const std::wstring& key) {
    if (key.empty()) return;
    const LRESULT count = SendMessageW(state.visible, LB_GETCOUNT, 0, 0);
    for (LRESULT index = 0; index < count; ++index) {
        const LRESULT entryIndex = SendMessageW(state.visible, LB_GETITEMDATA, static_cast<WPARAM>(index), 0);
        if (entryIndex >= 0 && static_cast<size_t>(entryIndex) < state.originalEntries.size()
            && state.originalEntries[static_cast<size_t>(entryIndex)].key == key) {
            SetEditorSelection(state.visible, static_cast<int>(index));
            return;
        }
    }
}

bool MoveVisibleEntry(ContextMenuEditorState& state, int delta) {
    const std::wstring key = GetVisibleSelectedKey(state);
    if (key.empty()) return false;
    const auto current = std::find(state.rightOrder.begin(), state.rightOrder.end(), key);
    if (current == state.rightOrder.end()) return false;
    const auto currentIndex = static_cast<std::ptrdiff_t>(std::distance(state.rightOrder.begin(), current));
    const auto targetIndex = currentIndex + delta;
    if (targetIndex < 0 || targetIndex >= static_cast<std::ptrdiff_t>(state.rightOrder.size())) return false;
    std::iter_swap(state.rightOrder.begin() + currentIndex, state.rightOrder.begin() + targetIndex);
    return true;
}


void DrawContextEditorArrowButton(const DRAWITEMSTRUCT* draw) {
    if (!draw) return;
    RECT rect = draw->rcItem;
    const bool pressed = (draw->itemState & ODS_SELECTED) != 0;
    const bool disabled = (draw->itemState & ODS_DISABLED) != 0;
    DrawFrameControl(draw->hDC, &rect, DFC_BUTTON,
        DFCS_BUTTONPUSH | (pressed ? DFCS_PUSHED : 0) | (disabled ? DFCS_INACTIVE : 0));
    const int cx = (rect.left + rect.right) / 2;
    const int cy = (rect.top + rect.bottom) / 2;
    const int direction = (draw->CtlID == kAddEntry || draw->CtlID == kAddAllEntries) ? 1
        : (draw->CtlID == kRemoveEntry || draw->CtlID == kRemoveAllEntries) ? -1 : 0;
    const bool doubleArrow = draw->CtlID == kAddAllEntries || draw->CtlID == kRemoveAllEntries;
    HPEN pen = CreatePen(PS_SOLID, 2, disabled ? GetSysColor(COLOR_GRAYTEXT) : GetSysColor(COLOR_BTNTEXT));
    HGDIOBJ oldPen = SelectObject(draw->hDC, pen);
    auto horizontalArrow = [&](int x, int dir) {
        const int tip = x + dir * 13;
        MoveToEx(draw->hDC, x - dir * 10, cy, nullptr); LineTo(draw->hDC, tip, cy);
        LineTo(draw->hDC, tip - dir * 6, cy - 6);
        MoveToEx(draw->hDC, tip, cy, nullptr); LineTo(draw->hDC, tip - dir * 6, cy + 6);
    };
    if (direction) {
        if (doubleArrow) { horizontalArrow(cx - direction * 5, direction); horizontalArrow(cx + direction * 5, direction); }
        else horizontalArrow(cx, direction);
    } else {
        const bool down = draw->CtlID == kMoveDown;
        const int tip = cy + (down ? 13 : -13);
        const int base = cy + (down ? -10 : 10);
        MoveToEx(draw->hDC, cx, base, nullptr); LineTo(draw->hDC, cx, tip);
        LineTo(draw->hDC, cx - 6, tip - (down ? 6 : -6));
        MoveToEx(draw->hDC, cx, tip, nullptr); LineTo(draw->hDC, cx + 6, tip - (down ? 6 : -6));
    }
    SelectObject(draw->hDC, oldPen); DeleteObject(pen);
    if (draw->itemState & ODS_FOCUS) DrawFocusRect(draw->hDC, &rect);
}

void DrawContextEditorListItem(const DRAWITEMSTRUCT* draw, ContextMenuEditorState& state) {
    if (!draw || draw->itemID == static_cast<UINT>(-1)) return;
    const auto index = static_cast<size_t>(draw->itemData);
    if (index >= state.originalEntries.size()) return;
    const auto& entry = state.originalEntries[index];
    const bool selected = (draw->itemState & ODS_SELECTED) != 0;
    COLORREF background = selected ? GetSysColor(COLOR_HIGHLIGHT) : GetSysColor(COLOR_WINDOW);
    auto color = state.workingColors.find(entry.key);
    if (!selected && color != state.workingColors.end()) background = color->second;
    HBRUSH brush = CreateSolidBrush(background);
    FillRect(draw->hDC, &draw->rcItem, brush);
    DeleteObject(brush);
    SetBkMode(draw->hDC, TRANSPARENT);
    const int luminance = (GetRValue(background) * 299 + GetGValue(background) * 587 + GetBValue(background) * 114) / 1000;
    SetTextColor(draw->hDC, selected ? GetSysColor(COLOR_HIGHLIGHTTEXT)
        : luminance > 155 ? RGB(24, 24, 24) : RGB(255, 255, 255));
    if (entry.separator) {
        const int y = (draw->rcItem.top + draw->rcItem.bottom) / 2;
        // Keep the separator visible against the selected-row highlight.
        // Using COLOR_GRAYTEXT here made the line disappear on the blue selection.
        const COLORREF separatorColor = selected
            ? GetSysColor(COLOR_HIGHLIGHTTEXT) : GetSysColor(COLOR_GRAYTEXT);
        HPEN pen = CreatePen(PS_SOLID, 1, separatorColor);
        HGDIOBJ oldPen = SelectObject(draw->hDC, pen);
        MoveToEx(draw->hDC, draw->rcItem.left + 12, y, nullptr);
        LineTo(draw->hDC, draw->rcItem.right - 12, y);
        SelectObject(draw->hDC, oldPen);
        DeleteObject(pen);
    } else {
        const std::wstring label = EditorEntryLabel(entry);
        RECT textRect = draw->rcItem;
        if (!entry.available) {
            const int cy = (draw->rcItem.top + draw->rcItem.bottom) / 2;
            RECT marker{ draw->rcItem.left + 7, cy - 5, draw->rcItem.left + 17, cy + 5 };
            HBRUSH markerBrush = CreateSolidBrush(RGB(205, 48, 48));
            HBRUSH oldBrush = static_cast<HBRUSH>(SelectObject(draw->hDC, markerBrush));
            HPEN markerPen = CreatePen(PS_SOLID, 1, RGB(150, 25, 25));
            HPEN oldPen = static_cast<HPEN>(SelectObject(draw->hDC, markerPen));
            Ellipse(draw->hDC, marker.left, marker.top, marker.right, marker.bottom);
            SelectObject(draw->hDC, oldPen); SelectObject(draw->hDC, oldBrush);
            DeleteObject(markerPen); DeleteObject(markerBrush);
        }
        textRect.left += 26;
        textRect.right -= 6;
        DrawTextW(draw->hDC, label.c_str(), static_cast<int>(label.size()), &textRect,
            DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_END_ELLIPSIS | DT_NOPREFIX);
    }
    if (draw->itemState & ODS_FOCUS) DrawFocusRect(draw->hDC, &draw->rcItem);
}

LRESULT CALLBACK ContextMenuEditorProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    auto* state = reinterpret_cast<ContextMenuEditorState*>(GetWindowLongPtrW(window, GWLP_USERDATA));
    if (message == WM_NCCREATE) {
        auto* create = reinterpret_cast<CREATESTRUCTW*>(lParam);
        state = static_cast<ContextMenuEditorState*>(create->lpCreateParams);
        SetWindowLongPtrW(window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(state));
    }
    if (!state) return DefWindowProcW(window, message, wParam, lParam);

    switch (message) {
    case WM_GETMINMAXINFO: {
        auto* limits = reinterpret_cast<MINMAXINFO*>(lParam);
        if (limits) {
            limits->ptMinTrackSize.x = 1000;
            limits->ptMinTrackSize.y = 600;
            return 0;
        }
        break;
    }
    case WM_MEASUREITEM: {
        auto* measure = reinterpret_cast<MEASUREITEMSTRUCT*>(lParam);
        if (measure && measure->CtlType == ODT_LISTBOX
            && (measure->CtlID == kAvailableList || measure->CtlID == kVisibleList)) {
            measure->itemHeight = 24;
            return TRUE;
        }
        break;
    }
    case WM_NOTIFY: {
        auto* header = reinterpret_cast<NMHDR*>(lParam);
        if (header && header->code == TTN_GETDISPINFOW) {
            auto* info = reinterpret_cast<NMTTDISPINFOW*>(lParam);
            HWND control = reinterpret_cast<HWND>(header->idFrom);
            if (control == state->available || control == state->visible) {
                POINT point{}; GetCursorPos(&point); ScreenToClient(control, &point);
                const LRESULT hit = SendMessageW(control, LB_ITEMFROMPOINT, 0, MAKELPARAM(point.x, point.y));
                const int item = LOWORD(hit);
                const LRESULT count = SendMessageW(control, LB_GETCOUNT, 0, 0);
                if (HIWORD(hit) == 0 && item >= 0 && item < count) {
                    const LRESULT data = SendMessageW(control, LB_GETITEMDATA, static_cast<WPARAM>(item), 0);
                    if (data >= 0 && static_cast<size_t>(data) < state->originalEntries.size()) {
                        const auto& entry = state->originalEntries[static_cast<size_t>(data)];
                        info->lpszText = const_cast<LPWSTR>(entry.available
                            ? L"This entry is currently available for the selected file."
                            : L"Not available for the selected file. This entry remains saved and may be available for other file types.");
                        return 0;
                    }
                }
                info->lpszText = const_cast<LPWSTR>(L"Context-menu entry");
                return 0;
            }
            const int id = GetDlgCtrlID(control);
            const wchar_t* description = nullptr;
            switch (id) {
                case kAddAllEntries: description = L"Add all available entries to the visible menu."; break;
                case kRemoveAllEntries: description = L"Remove all entries from the visible menu."; break;
                case kAddEntry: description = L"Add the selected available entry to the visible menu."; break;
                case kRemoveEntry: description = L"Remove the selected entry from the visible menu."; break;
                case kMoveUp: description = L"Move the selected visible entry one position up."; break;
                case kMoveDown: description = L"Move the selected visible entry one position down."; break;
                case kAddSeparator: description = L"Insert a separator at the selected position."; break;
                case kChooseColor: description = L"Choose a background color for the selected visible entry."; break;
                case kClearColor: description = L"Remove the custom background color."; break;
                case kEditorOk: description = L"Apply and save the menu configuration."; break;
                case kEditorCancel: description = L"Discard changes made in this editor."; break;
            }
            if (description) { info->lpszText = const_cast<LPWSTR>(description); return 0; }
        }
        break;
    }
    case WM_DRAWITEM: {
        auto* draw = reinterpret_cast<DRAWITEMSTRUCT*>(lParam);
        if (draw && draw->CtlType == ODT_LISTBOX
            && (draw->CtlID == kAvailableList || draw->CtlID == kVisibleList)) {
            DrawContextEditorListItem(draw, *state);
            return TRUE;
        }
        if (draw && draw->CtlType == ODT_BUTTON
            && (draw->CtlID == kAddEntry || draw->CtlID == kAddAllEntries
                || draw->CtlID == kRemoveEntry || draw->CtlID == kRemoveAllEntries
                || draw->CtlID == kMoveUp || draw->CtlID == kMoveDown)) {
            DrawContextEditorArrowButton(draw);
            return TRUE;
        }
        break;
    }
    case WM_CREATE: {
        const HINSTANCE instance = reinterpret_cast<LPCREATESTRUCTW>(lParam)->hInstance;
        auto make = [&](DWORD ex, const wchar_t* cls, const wchar_t* text, DWORD style,
                        int id, int x, int y, int width, int height) {
            return CreateWindowExW(ex, cls, text, WS_CHILD | WS_VISIBLE | WS_CLIPSIBLINGS | style,
                x, y, width, height, window, reinterpret_cast<HMENU>(static_cast<INT_PTR>(id)),
                instance, nullptr);
        };
        const wchar_t* leftTitle = L"Available entries";
        const wchar_t* rightTitle = L"Visible entries (menu order)";
        make(0, L"STATIC", leftTitle, SS_LEFT, kAvailableTitle, 16, 14, 360, 22);
        make(0, L"STATIC", rightTitle, SS_LEFT, kVisibleTitle, 510, 14, 360, 22);
        state->availableSearch = make(WS_EX_CLIENTEDGE, L"EDIT", L"", ES_AUTOHSCROLL, kAvailableSearch, 16, 40, 360, 26);
        state->visibleSearch = make(WS_EX_CLIENTEDGE, L"EDIT", L"", ES_AUTOHSCROLL, kVisibleSearch, 510, 40, 360, 26);
        state->available = make(WS_EX_CLIENTEDGE, L"LISTBOX", L"", LBS_NOTIFY | LBS_HASSTRINGS | LBS_NOINTEGRALHEIGHT | LBS_OWNERDRAWFIXED | WS_VSCROLL, kAvailableList, 16, 74, 360, 400);
        state->visible = make(WS_EX_CLIENTEDGE, L"LISTBOX", L"", LBS_NOTIFY | LBS_HASSTRINGS | LBS_NOINTEGRALHEIGHT | LBS_OWNERDRAWFIXED | WS_VSCROLL, kVisibleList, 510, 74, 360, 400);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kAddAllEntries, 394, 112, 100, 28);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kRemoveAllEntries, 394, 152, 100, 28);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kAddEntry, 394, 220, 100, 28);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kRemoveEntry, 394, 260, 100, 28);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kMoveUp, 394, 330, 100, 28);
        make(0, L"BUTTON", L"", BS_OWNERDRAW, kMoveDown, 394, 370, 100, 28);
        make(0, L"BUTTON", L"Add separator", BS_PUSHBUTTON, kAddSeparator, 510, 486, 112, 28);
        make(0, L"BUTTON", L"Background color", BS_PUSHBUTTON, kChooseColor, 632, 486, 128, 28);
        make(0, L"BUTTON", L"Clear color", BS_PUSHBUTTON, kClearColor, 770, 486, 100, 28);
        make(0, L"BUTTON", L"OK", BS_DEFPUSHBUTTON, kEditorOk, 694, 536, 84, 30);
        make(0, L"BUTTON", L"Cancel", BS_PUSHBUTTON, kEditorCancel, 786, 536, 84, 30);

        INITCOMMONCONTROLSEX controls{ sizeof(controls), ICC_WIN95_CLASSES };
        InitCommonControlsEx(&controls);
        state->tooltips = CreateWindowExW(WS_EX_TOPMOST, TOOLTIPS_CLASSW, nullptr,
            WS_POPUP | TTS_ALWAYSTIP | TTS_NOPREFIX, CW_USEDEFAULT, CW_USEDEFAULT,
            CW_USEDEFAULT, CW_USEDEFAULT, window, nullptr, instance, nullptr);
        if (state->tooltips) {
            SendMessageW(state->tooltips, TTM_SETMAXTIPWIDTH, 0, 360);
            SendMessageW(state->tooltips, TTM_SETDELAYTIME, TTDT_INITIAL, 450);
            auto addTip = [&](int id, const wchar_t* description) {
                HWND button = GetDlgItem(window, id);
                if (!button) return;
                TOOLINFOW tool{};
                tool.cbSize = sizeof(tool);
                // Attach the tooltip directly to the button. TTF_SUBCLASS
                // subclasses this button (not the editor parent), so its
                // WM_MOUSEMOVE messages activate the tooltip naturally.
                tool.uFlags = TTF_IDISHWND | TTF_SUBCLASS;
                tool.hwnd = window;
                tool.uId = reinterpret_cast<UINT_PTR>(button);
                SetRectEmpty(&tool.rect);
                tool.lpszText = const_cast<LPWSTR>(description);
                const LRESULT added = SendMessageW(state->tooltips, TTM_ADDTOOLW, 0,
                    reinterpret_cast<LPARAM>(&tool));
                if (!added) {
                    fwprintf(stderr, L"[ContextMenuEditor] Tooltip registration failed for control id=%d.\\n", id);
                }
            };
            addTip(kAddAllEntries, L"Add all available entries to the visible menu.");
            addTip(kRemoveAllEntries, L"Remove all entries from the visible menu.");
            addTip(kAddEntry, L"Add the selected available entry to the visible menu.");
            addTip(kRemoveEntry, L"Remove the selected entry from the visible menu.");
            addTip(kMoveUp, L"Move the selected visible entry one position up.");
            addTip(kMoveDown, L"Move the selected visible entry one position down.");
            addTip(kAddSeparator, L"Insert a separator at the selected position in the visible menu.");
            addTip(kChooseColor, L"Choose a background color for the selected visible entry.");
            addTip(kClearColor, L"Remove the custom background color from the selected entry.");
            addTip(kEditorOk, L"Apply the changes and save the menu configuration.");
            addTip(kEditorCancel, L"Discard all changes made in this editor.");
            auto addListTip = [&](HWND list) {
                TOOLINFOW tool{};
                tool.cbSize = sizeof(tool);
                tool.uFlags = TTF_IDISHWND;
                tool.hwnd = window;
                tool.uId = reinterpret_cast<UINT_PTR>(list);
                tool.lpszText = LPSTR_TEXTCALLBACKW;
                if (!SendMessageW(state->tooltips, TTM_ADDTOOLW, 0, reinterpret_cast<LPARAM>(&tool)))
                    fwprintf(stderr, L"[ContextMenuEditor] Tooltip registration failed for list=%p.\\n", list);
            };
            addListTip(state->available);
            addListTip(state->visible);
        }
        RefreshEditorLists(window, *state);
        return 0;
    }
    case WM_SIZE: {
        const int width = LOWORD(lParam), height = HIWORD(lParam);
        const int margin = 16, buttonWidth = 100, middleWidth = 118;
        const int listTop = 74, bottomArea = 112;
        const int availableWidth = std::max(180, (width - margin * 2 - middleWidth - buttonWidth) / 2);
        const int leftX = margin;
        const int middleX = leftX + availableWidth + 12;
        const int rightX = middleX + middleWidth + 12;
        const int rightWidth = std::max(180, width - rightX - margin);
        SetWindowPos(GetDlgItem(window, kAvailableTitle), nullptr, leftX, 14, availableWidth, 22, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kVisibleTitle), nullptr, rightX, 14, rightWidth, 22, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(state->availableSearch, nullptr, leftX, 40, availableWidth, 26, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(state->available, nullptr, leftX, listTop, availableWidth, std::max(100, height - listTop - bottomArea), SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kAddAllEntries), nullptr, middleX + 8, 112, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kRemoveAllEntries), nullptr, middleX + 8, 152, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kAddEntry), nullptr, middleX + 8, 220, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kRemoveEntry), nullptr, middleX + 8, 260, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kMoveUp), nullptr, middleX + 8, 330, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kMoveDown), nullptr, middleX + 8, 370, middleWidth - 16, 28, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(state->visibleSearch, nullptr, rightX, 40, rightWidth, 26, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(state->visible, nullptr, rightX, listTop, rightWidth, std::max(100, height - listTop - bottomArea), SWP_NOZORDER | SWP_NOACTIVATE);
        const int actionGap = 8;
        const int separatorWidth = std::max(84, (rightWidth - actionGap * 2) * 30 / 100);
        const int colorWidth = std::max(120, (rightWidth - actionGap * 2) * 42 / 100);
        const int clearWidth = std::max(88, rightWidth - separatorWidth - colorWidth - actionGap * 2);
        SetWindowPos(GetDlgItem(window, kAddSeparator), nullptr, rightX, height - 104, separatorWidth, 30, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kChooseColor), nullptr, rightX + separatorWidth + actionGap, height - 104, colorWidth, 30, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kClearColor), nullptr, rightX + separatorWidth + colorWidth + actionGap * 2, height - 104, clearWidth, 30, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kEditorOk), nullptr, width - 192, height - 48, 84, 30, SWP_NOZORDER | SWP_NOACTIVATE);
        SetWindowPos(GetDlgItem(window, kEditorCancel), nullptr, width - 100, height - 48, 84, 30, SWP_NOZORDER | SWP_NOACTIVATE);

        // Child controls are repositioned during live resizing. Force a complete
        // parent/child repaint so owner-drawn arrow buttons and separator rows
        // cannot leave stale pixels at their previous coordinates.
        RedrawWindow(window, nullptr, nullptr,
            RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW);
        return 0;
    }
    case WM_COMMAND: {
        const int id = LOWORD(wParam);
        const int notification = HIWORD(wParam);
        if (id == kAvailableSearch || id == kVisibleSearch) {
            if (notification == EN_CHANGE) RefreshEditorLists(window, *state);
            return 0;
        }
        if (id == kAvailableList && notification == LBN_DBLCLK) {
            SendMessageW(window, WM_COMMAND, MAKEWPARAM(kAddEntry, BN_CLICKED), 0);
            return 0;
        }
        if (id == kVisibleList && notification == LBN_DBLCLK) {
            SendMessageW(window, WM_COMMAND, MAKEWPARAM(kRemoveEntry, BN_CLICKED), 0);
            return 0;
        }
        if (id == kAddEntry) {
            const LRESULT index = SendMessageW(state->available, LB_GETCURSEL, 0, 0);
            if (index != LB_ERR) {
                const LRESULT entryIndex = SendMessageW(state->available, LB_GETITEMDATA, static_cast<WPARAM>(index), 0);
                if (entryIndex >= 0 && static_cast<size_t>(entryIndex) < state->originalEntries.size()) {
                    const auto& key = state->originalEntries[static_cast<size_t>(entryIndex)].key;
                    if (state->workingSelected.insert(key).second)
                        state->rightOrder.push_back(key);
                    RefreshEditorLists(window, *state);
                    SetEditorSelection(state->visible, static_cast<int>(state->rightOrder.size() - 1));
                }
            }
            return 0;
        }
        if (id == kRemoveEntry) {
            const LRESULT index = SendMessageW(state->visible, LB_GETCURSEL, 0, 0);
            if (index != LB_ERR) {
                const LRESULT entryIndex = SendMessageW(state->visible, LB_GETITEMDATA, static_cast<WPARAM>(index), 0);
                if (entryIndex >= 0 && static_cast<size_t>(entryIndex) < state->originalEntries.size()) {
                    const auto& key = state->originalEntries[static_cast<size_t>(entryIndex)].key;
                    state->workingSelected.erase(key);
                    state->rightOrder.erase(std::remove(state->rightOrder.begin(), state->rightOrder.end(), key), state->rightOrder.end());
                    RefreshEditorLists(window, *state);
                    SetEditorSelection(state->visible, static_cast<int>(std::min<size_t>(index, state->rightOrder.size() ? state->rightOrder.size() - 1 : 0)));
                }
            }
            return 0;
        }
        if (id == kAddAllEntries) {
            for (const auto& entry : state->originalEntries) {
                if (state->workingSelected.insert(entry.key).second)
                    state->rightOrder.push_back(entry.key);
            }
            RefreshEditorLists(window, *state);
            if (!state->rightOrder.empty())
                SetEditorSelection(state->visible, static_cast<int>(state->rightOrder.size() - 1));
            return 0;
        }
        if (id == kRemoveAllEntries) {
            state->workingSelected.clear();
            state->rightOrder.clear();
            RefreshEditorLists(window, *state);
            return 0;
        }
        if (id == kMoveUp || id == kMoveDown) {
            // Keep selection attached to the entry key, not its transient listbox
            // row. Search filtering and separators make row-index arithmetic unsafe.
            const std::wstring selectedKey = GetVisibleSelectedKey(*state);
            if (MoveVisibleEntry(*state, id == kMoveUp ? -1 : 1)) {
                RefreshEditorLists(window, *state);
                SetVisibleSelectionByKey(*state, selectedKey);
            }
            return 0;
        }
        if (id == kAddSeparator) {
            static unsigned separatorId = 0;
            const std::wstring key = L"__LUMASCOPE_SEPARATOR__" + std::to_wstring(++separatorId);
            state->originalEntries.push_back(MenuEntry{key, L"Separator", L"LumaScope", 0, -1, true, true});
            state->workingSelected.insert(key);
            const LRESULT selectedIndex = SendMessageW(state->visible, LB_GETCURSEL, 0, 0);
            if (selectedIndex == LB_ERR) state->rightOrder.push_back(key);
            else {
                const LRESULT entryIndex = SendMessageW(state->visible, LB_GETITEMDATA, static_cast<WPARAM>(selectedIndex), 0);
                const std::wstring selectedKey = state->originalEntries[static_cast<size_t>(entryIndex)].key;
                const auto position = std::find(state->rightOrder.begin(), state->rightOrder.end(), selectedKey);
                state->rightOrder.insert(position, key);
            }
            RefreshEditorLists(window, *state);
            SetEditorSelection(state->visible, static_cast<int>(std::distance(state->rightOrder.begin(),
                std::find(state->rightOrder.begin(), state->rightOrder.end(), key))));
            return 0;
        }
        if (id == kChooseColor || id == kClearColor) {
            const LRESULT index = SendMessageW(state->visible, LB_GETCURSEL, 0, 0);
            if (index != LB_ERR) {
                const LRESULT entryIndex = SendMessageW(state->visible, LB_GETITEMDATA, static_cast<WPARAM>(index), 0);
                if (entryIndex >= 0 && static_cast<size_t>(entryIndex) < state->originalEntries.size()) {
                    const auto& entry = state->originalEntries[static_cast<size_t>(entryIndex)];
                    if (!entry.separator) {
                        if (id == kClearColor) state->workingColors.erase(entry.key);
                        else {
                            static COLORREF customColors[16]{};
                            CHOOSECOLORW chooser{};
                            chooser.lStructSize = sizeof(chooser);
                            chooser.hwndOwner = window;
                            chooser.rgbResult = state->workingColors.count(entry.key) ? state->workingColors[entry.key] : RGB(80, 80, 80);
                            chooser.lpCustColors = customColors;
                            chooser.Flags = CC_FULLOPEN | CC_RGBINIT;
                            if (ChooseColorW(&chooser)) state->workingColors[entry.key] = chooser.rgbResult;
                        }
                        InvalidateRect(state->visible, nullptr, TRUE);
                        UpdateWindow(state->visible);
                    }
                }
            }
            return 0;
        }
        if (id == kEditorOk) {
            state->accepted = true;
            DestroyWindow(window);
            return 0;
        }
        if (id == kEditorCancel) {
            DestroyWindow(window);
            return 0;
        }
        break;
    }
    case WM_CLOSE:
        DestroyWindow(window);
        return 0;
    }
    return DefWindowProcW(window, message, wParam, lParam);
}

std::wstring ContextEditorTargetTitle(const std::wstring& path, bool folderMenu) {
    const size_t separator = path.find_last_of(L"\\/");
    const std::wstring itemName = separator == std::wstring::npos ? path : path.substr(separator + 1);
    if (folderMenu) return L"Edit folder context menu - " + (itemName.empty() ? std::wstring(L"(unknown folder)") : itemName) + L" - folder";

    const size_t dot = itemName.find_last_of(L'.');
    const bool hasSuffix = dot != std::wstring::npos && dot > 0 && dot + 1 < itemName.size();
    const std::wstring suffix = hasSuffix ? itemName.substr(dot) : L"(none)";
    return L"Edit file context menu - " + (itemName.empty() ? std::wstring(L"(unknown file)") : itemName)
        + L" - suffix: " + suffix;
}

bool EditMenuFilter(std::vector<MenuEntry>& entries, std::set<std::wstring>& selected,
    bool& configured, bool folderMenu, const std::wstring& targetPath, int, int) {
    if (entries.empty()) return false;
    ContextMenuEditorState state;
    state.entries = &entries;
    state.selected = &selected;
    state.configured = &configured;
    state.folderMenu = folderMenu;
    state.originalEntries = entries;
    state.workingSelected = selected;
    if (!configured) for (const auto& entry : entries) state.workingSelected.insert(entry.key);
    state.originalColors = g_menuColors;
    state.workingColors = g_menuColors;
    std::set<std::wstring> initializedOrderKeys;
    for (const auto& entry : state.originalEntries) {
        if (state.workingSelected.find(entry.key) != state.workingSelected.end()
            && initializedOrderKeys.insert(entry.key).second)
            state.rightOrder.push_back(entry.key);
    }

    static bool registered = false;
    if (!registered) {
        WNDCLASSW cls{};
        cls.lpfnWndProc = ContextMenuEditorProc;
        cls.hInstance = GetModuleHandleW(nullptr);
        cls.lpszClassName = kContextEditorClass;
        cls.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        cls.hbrBackground = reinterpret_cast<HBRUSH>(COLOR_BTNFACE + 1);
        registered = RegisterClassW(&cls) != 0 || GetLastError() == ERROR_CLASS_ALREADY_EXISTS;
    }
    if (!registered) return false;

    const std::wstring title = ContextEditorTargetTitle(targetPath, folderMenu);
    const DWORD style = WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN;
    HWND dialog = CreateWindowExW(WS_EX_DLGMODALFRAME, kContextEditorClass, title.c_str(), style,
        CW_USEDEFAULT, CW_USEDEFAULT, 1120, 680, g_hostWindow, nullptr,
        GetModuleHandleW(nullptr), &state);
    if (!dialog) return false;
    EnableWindow(g_hostWindow, FALSE);
    ShowWindow(dialog, SW_SHOW);
    UpdateWindow(dialog);
    SetForegroundWindow(dialog);
    MSG message{};
    while (IsWindow(dialog) && GetMessageW(&message, nullptr, 0, 0) > 0) {
        // Relay mouse input explicitly to the tooltip control. This avoids
        // depending on tooltip subclass hooks, which can be unreliable for
        // child controls in this custom modal message loop.
        if (state.tooltips && (message.message == WM_MOUSEMOVE
            || message.message == WM_NCMOUSEMOVE
            || message.message == WM_LBUTTONDOWN || message.message == WM_LBUTTONUP
            || message.message == WM_RBUTTONDOWN || message.message == WM_RBUTTONUP
            || message.message == WM_MBUTTONDOWN || message.message == WM_MBUTTONUP
            || message.message == WM_XBUTTONDOWN || message.message == WM_XBUTTONUP
            || message.message == WM_MOUSELEAVE)) {
            SendMessageW(state.tooltips, TTM_RELAYEVENT, 0, reinterpret_cast<LPARAM>(&message));
        }
        if (!IsDialogMessageW(dialog, &message)) {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    EnableWindow(g_hostWindow, TRUE);
    SetForegroundWindow(g_hostWindow);

    if (!state.accepted) return false;
    entries = state.originalEntries;
    selected = state.workingSelected;
    g_menuColors = state.workingColors;
    std::set<std::wstring> uniqueOrderKeys;
    state.rightOrder.erase(std::remove_if(state.rightOrder.begin(), state.rightOrder.end(),
        [&uniqueOrderKeys](const std::wstring& key) { return !uniqueOrderKeys.insert(key).second; }),
        state.rightOrder.end());
    std::vector<MenuEntry> reordered;
    reordered.reserve(entries.size());
    for (const auto& key : state.rightOrder) {
        const auto found = std::find_if(entries.begin(), entries.end(),
            [&key](const MenuEntry& entry) { return entry.key == key; });
        if (found != entries.end()) reordered.push_back(*found);
    }
    for (const auto& entry : entries)
        if (selected.find(entry.key) == selected.end()) reordered.push_back(entry);
    entries = std::move(reordered);
    configured = true;
    return true;
}


LRESULT CALLBACK HostWindowProc(HWND window, UINT message, WPARAM wParam, LPARAM lParam) {
    // Only mark the request interactive once Windows has actually entered
    // the popup menu loop. Sending this before TrackPopupMenuEx disables the
    // parent's startup watchdog while shell extensions may still be blocking
    // in WM_INITMENUPOPUP or other pre-display callbacks.
    if (message == WM_ENTERMENULOOP) {
        Log("[LumaScopeShellHost] Popup entered the Windows menu loop; request is interactive.\n");
        WritePipeLine(STD_OUTPUT_HANDLE, "INTERACTIVE\n");
    }
    if (message == WM_MEASUREITEM) {
        auto* measure = reinterpret_cast<MEASUREITEMSTRUCT*>(lParam);
        if (measure && measure->CtlType == ODT_MENU && measure->itemData
            && g_coloredMenuData.count(measure->itemData) != 0) {
            auto* colored = reinterpret_cast<ColoredMenuItem*>(measure->itemData);
            HDC dc = GetDC(window);
            HFONT font = static_cast<HFONT>(GetStockObject(DEFAULT_GUI_FONT));
            HGDIOBJ previousFont = dc ? SelectObject(dc, font) : nullptr;
            SIZE size{};
            if (dc) GetTextExtentPoint32W(dc, colored->label.c_str(), static_cast<int>(colored->label.size()), &size);
            if (dc && previousFont) SelectObject(dc, previousFont);
            if (dc) ReleaseDC(window, dc);
            measure->itemWidth = static_cast<UINT>(size.cx + 52);
            measure->itemHeight = static_cast<UINT>(std::max<LONG>(size.cy + 8, 24));
            return TRUE;
        }
        if (measure && measure->CtlType == ODT_MENU
            && (measure->itemID == kEditContextMenuCommand || measure->itemID == kLumaScopeMenuCommand)) {
            HDC dc = GetDC(window);
            HFONT font = static_cast<HFONT>(GetStockObject(DEFAULT_GUI_FONT));
            HGDIOBJ previousFont = dc ? SelectObject(dc, font) : nullptr;
            SIZE size{};
            const wchar_t* label = measure->itemID == kLumaScopeMenuCommand ? L"LumaScope" : L"Edit context menu...";
            if (dc) GetTextExtentPoint32W(dc, label, static_cast<int>(std::wcslen(label)), &size);
            if (dc && previousFont) SelectObject(dc, previousFont);
            if (dc) ReleaseDC(window, dc);
            measure->itemWidth = static_cast<UINT>(size.cx + 52);
            measure->itemHeight = static_cast<UINT>(std::max<LONG>(size.cy + 8, 24));
            return TRUE;
        }
    }
    if (message == WM_DRAWITEM) {
        auto* draw = reinterpret_cast<DRAWITEMSTRUCT*>(lParam);
        if (draw && draw->CtlType == ODT_MENU && draw->itemData
            && g_coloredMenuData.count(draw->itemData) != 0) {
            auto* colored = reinterpret_cast<ColoredMenuItem*>(draw->itemData);
            const bool hot = (draw->itemState & ODS_SELECTED) != 0;
            // Match the native menu's inverted hover treatment: use the
            // system highlight background and highlight text while selected.
            // The configured entry color is retained for the idle state.
            const COLORREF background = hot ? GetSysColor(COLOR_HIGHLIGHT) : colored->color;
            HBRUSH brush = CreateSolidBrush(background);
            FillRect(draw->hDC, &draw->rcItem, brush);
            DeleteObject(brush);
            SetBkMode(draw->hDC, TRANSPARENT);
            const int luminance = (GetRValue(background) * 299 + GetGValue(background) * 587 + GetBValue(background) * 114) / 1000;
            SetTextColor(draw->hDC, hot ? GetSysColor(COLOR_HIGHLIGHTTEXT)
                : luminance > 155 ? RGB(24, 24, 24) : RGB(255, 255, 255));
            // Keep the text strictly out of the submenu-arrow gutter. DrawText's
            // formatting rectangle alone is not sufficient with every GDI font;
            // enforce a device clip as well, then repaint the gutter and arrow
            // last so neither long labels nor hover redraws can cover the glyph.
            const COLORREF itemTextColor = GetTextColor(draw->hDC);
            RECT textRect = draw->rcItem;
            textRect.left += 28;
            textRect.right -= colored->submenu ? 38 : 10;
            const int savedDc = SaveDC(draw->hDC);
            IntersectClipRect(draw->hDC, textRect.left, textRect.top, textRect.right, textRect.bottom);
            DrawTextW(draw->hDC, colored->label.c_str(), -1, &textRect,
                DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_END_ELLIPSIS | DT_NOPREFIX);
            if (savedDc) RestoreDC(draw->hDC, savedDc);
            if (draw->itemState & ODS_CHECKED) {
                RECT checkRect = draw->rcItem; checkRect.left += 6; checkRect.right = checkRect.left + 16;
                DrawFrameControl(draw->hDC, &checkRect, DFC_MENU, DFCS_MENUCHECK);
            }
            if (colored->submenu) {
                RECT arrowGutter = draw->rcItem;
                arrowGutter.left = arrowGutter.right - 34;
                HBRUSH gutterBrush = CreateSolidBrush(background);
                FillRect(draw->hDC, &arrowGutter, gutterBrush);
                DeleteObject(gutterBrush);

                // Draw the submenu chevron after all text and checkmark work.
                const int centerY = (draw->rcItem.top + draw->rcItem.bottom) / 2;
                const int tipX = draw->rcItem.right - 12;
                const COLORREF arrowColor = itemTextColor;
                HPEN arrowPen = CreatePen(PS_SOLID, 2, arrowColor);
                const int arrowDc = SaveDC(draw->hDC);
                HGDIOBJ previousPen = SelectObject(draw->hDC, arrowPen);
                const int oldMode = SetBkMode(draw->hDC, TRANSPARENT);
                MoveToEx(draw->hDC, tipX - 5, centerY - 5, nullptr);
                LineTo(draw->hDC, tipX, centerY);
                LineTo(draw->hDC, tipX - 5, centerY + 5);
                SetBkMode(draw->hDC, oldMode);
                if (arrowDc) RestoreDC(draw->hDC, arrowDc);
                DeleteObject(arrowPen);
            }
            return TRUE;
        }
        if (draw && draw->CtlType == ODT_MENU
            && (draw->itemID == kEditContextMenuCommand || draw->itemID == kLumaScopeMenuCommand)) {
            const bool hot = (draw->itemState & ODS_SELECTED) != 0;
            const COLORREF background = hot ? GetSysColor(COLOR_HIGHLIGHT) : RGB(77, 55, 111);
            HBRUSH brush = CreateSolidBrush(background);
            FillRect(draw->hDC, &draw->rcItem, brush);
            DeleteObject(brush);
            SetBkMode(draw->hDC, TRANSPARENT);
            SetTextColor(draw->hDC, hot ? GetSysColor(COLOR_HIGHLIGHTTEXT) : RGB(255, 255, 255));
            HFONT font = static_cast<HFONT>(GetStockObject(DEFAULT_GUI_FONT));
            HGDIOBJ previousFont = SelectObject(draw->hDC, font);
            RECT textRect = draw->rcItem;
            // Match the native menu text/check gutter used by colored entries.
            textRect.left += 28;
            textRect.right -= 10;
            const wchar_t* label = draw->itemID == kLumaScopeMenuCommand ? L"LumaScope" : L"Edit context menu...";
            DrawTextW(draw->hDC, label, -1, &textRect, DT_SINGLELINE | DT_VCENTER | DT_LEFT | DT_NOPREFIX);
            if (previousFont) SelectObject(draw->hDC, previousFont);
            return TRUE;
        }
    }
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
            const ULONGLONG nativeRequestStarted = GetTickCount64();
            auto logNativeStage = [&](const char* stage, ULONGLONG started) {
                char timing[192]{};
                std::snprintf(timing, sizeof(timing),
                    "[LumaScopeShellHost] Timing %s=%llu ms; native-total=%llu ms.\n",
                    stage,
                    static_cast<unsigned long long>(GetTickCount64() - started),
                    static_cast<unsigned long long>(GetTickCount64() - nativeRequestStarted));
                Log(timing);
            };
            // Request format: x<TAB>y<TAB>pathHex<TAB>filterConfigured<TAB>selectedKeysHex<TAB>colorsHex<TAB>orderedKeysHex.
            const size_t first = request.find(L'\t');
            const size_t second = first == std::wstring::npos ? first : request.find(L'\t', first + 1);
            const size_t third = second == std::wstring::npos ? second : request.find(L'\t', second + 1);
            const size_t fourth = third == std::wstring::npos ? third : request.find(L'\t', third + 1);
            const size_t fifth = fourth == std::wstring::npos ? fourth : request.find(L'\t', fourth + 1);
            const size_t sixth = fifth == std::wstring::npos ? fifth : request.find(L'\t', fifth + 1);
            if (first != std::wstring::npos && second != std::wstring::npos
                && third != std::wstring::npos && fourth != std::wstring::npos && fifth != std::wstring::npos && sixth != std::wstring::npos) {
                const int x = _wtoi(request.substr(0, first).c_str());
                const int y = _wtoi(request.substr(first + 1, second - first - 1).c_str());
                const std::wstring hex = request.substr(second + 1, third - second - 1);
                bool filterConfigured = request.substr(third + 1, fourth - third - 1) == L"1";
                auto selectedFilter = DecodeMenuKeys(request.substr(fourth + 1, fifth - fourth - 1));
                g_menuColors.clear();
                const std::wstring encodedColors = request.substr(fifth + 1, sixth - fifth - 1);
                std::vector<std::wstring> orderedKeys;
                const std::wstring encodedOrder = request.substr(sixth + 1);
                size_t orderStart = 0;
                while (orderStart < encodedOrder.size()) {
                    const size_t orderEnd = encodedOrder.find(L',', orderStart);
                    const std::wstring encodedKey = encodedOrder.substr(orderStart, orderEnd == std::wstring::npos ? orderEnd : orderEnd - orderStart);
                    const auto decodedKeys = DecodeMenuKeys(encodedKey);
                    if (!decodedKeys.empty()) orderedKeys.push_back(*decodedKeys.begin());
                    if (orderEnd == std::wstring::npos) break;
                    orderStart = orderEnd + 1;
                }
                size_t colorStart = 0;
                while (colorStart < encodedColors.size()) {
                    const size_t colorEnd = encodedColors.find(L',', colorStart);
                    const std::wstring pair = encodedColors.substr(colorStart, colorEnd == std::wstring::npos ? colorEnd : colorEnd - colorStart);
                    const size_t colon = pair.find(L':');
                    if (colon != std::wstring::npos && pair.size() == colon + 7) {
                        const std::wstring encodedKey = pair.substr(0, colon);
                        const std::wstring rgbText = pair.substr(colon + 1);
                        wchar_t* end = nullptr;
                        const unsigned long rgb = std::wcstoul(rgbText.c_str(), &end, 16);
                        auto decoded = DecodeMenuKeys(encodedKey);
                        if (!decoded.empty() && end && *end == L'\0' && rgb <= 0xFFFFFF)
                            g_menuColors[*decoded.begin()] = RGB((rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255);
                    }
                    if (colorEnd == std::wstring::npos) break;
                    colorStart = colorEnd + 1;
                }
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
                    ULONGLONG stageStarted = GetTickCount64();
                    HRESULT hr = SHParseDisplayName(path.c_str(), nullptr, &absoluteItem, 0, nullptr);
                    logNativeStage("SHParseDisplayName", stageStarted);
                    requestError = hr;
                    if (FAILED(hr)) {
                        char message[160]{};
                        std::snprintf(message, sizeof(message), "[LumaScopeShellHost] SHParseDisplayName failed for decoded path (HRESULT=0x%08lX).\n", static_cast<unsigned long>(hr));
                        Log(message);
                    }
                    IShellFolder* parentFolder = nullptr;
                    PCUITEMID_CHILD childItem = nullptr;
                    if (SUCCEEDED(hr) && absoluteItem) {
                        stageStarted = GetTickCount64();
                        hr = SHBindToParent(absoluteItem, IID_PPV_ARGS(&parentFolder), &childItem);
                        logNativeStage("SHBindToParent", stageStarted);
                        requestError = hr;
                        if (FAILED(hr)) {
                            char message[160]{};
                            std::snprintf(message, sizeof(message), "[LumaScopeShellHost] SHBindToParent failed (HRESULT=0x%08lX).\n", static_cast<unsigned long>(hr));
                            Log(message);
                        }
                    }
                    if (SUCCEEDED(hr) && parentFolder && childItem) {
                        Log("[LumaScopeShellHost] Bound to parent shell folder.\n");
                        SFGAOF itemAttributes = SFGAO_FOLDER;
                        stageStarted = GetTickCount64();
                        const HRESULT attributesResult = parentFolder->GetAttributesOf(1, &childItem, &itemAttributes);
                        logNativeStage("GetAttributesOf", stageStarted);
                        const bool folderMenu = SUCCEEDED(attributesResult) && (itemAttributes & SFGAO_FOLDER) != 0;
                        fwprintf(stderr, L"[LumaScopeShellHost] Context target type=%ls.\n", folderMenu ? L"folder" : L"file");
                        auto retained = std::make_unique<RetainedContextMenu>();
                        stageStarted = GetTickCount64();
                        hr = parentFolder->GetUIObjectOf(g_invocationOwner, 1, &childItem,
                            IID_IContextMenu, nullptr, reinterpret_cast<void**>(&retained->menu));
                        logNativeStage("GetUIObjectOf", stageStarted);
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
                            HMENU menu = CreatePopupMenu();
                            if (menu) {
                                constexpr UINT firstCommand = 1;
                                constexpr UINT lastCommand = 0x7FFF;
                                // Request asynchronous verb-state evaluation and let handlers
                                // optimize menus for invocation. Handlers that do not support
                                // canonical verb invocation can skip their expensive dynamic
                                // QueryContextMenu work, as permitted by CMF_OPTIMIZEFORINVOKE.
                                constexpr UINT contextMenuFlags =
                                    CMF_ITEMMENU | CMF_ASYNCVERBSTATE | CMF_OPTIMIZEFORINVOKE;
                                Log("[LumaScopeShellHost] Calling QueryContextMenu with CMF_ITEMMENU | CMF_ASYNCVERBSTATE | CMF_OPTIMIZEFORINVOKE.\\n");
                                const ULONGLONG queryContextMenuStarted = GetTickCount64();
                                hr = retained->menu->QueryContextMenu(menu, 0, firstCommand, lastCommand, contextMenuFlags);
                                {
                                    char timing[160]{};
                                    std::snprintf(timing, sizeof(timing),
                                        "[LumaScopeShellHost] QueryContextMenu duration=%llu ms.\n",
                                        static_cast<unsigned long long>(GetTickCount64() - queryContextMenuStarted));
                                    Log(timing);
                                }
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
                                    std::vector<MenuEntry> menuEntries;
                                    const ULONGLONG collectEntriesStarted = GetTickCount64();
                                    CollectMenuEntries(menu, retained->menu, path, L"", 0, L"", menuEntries);
                                    {
                                        char timing[160]{};
                                        std::snprintf(timing, sizeof(timing),
                                            "[LumaScopeShellHost] CollectMenuEntries duration=%llu ms; entries=%zu.\n",
                                            static_cast<unsigned long long>(GetTickCount64() - collectEntriesStarted),
                                            menuEntries.size());
                                        Log(timing);
                                    }
                                    ApplyMenuOrder(menu, menuEntries, orderedKeys);
                                    if (filterConfigured) ApplyMenuSeparatorFilter(menu, menuEntries, selectedFilter);
                                    if (filterConfigured) RestoreCustomSeparatorEntries(menuEntries, orderedKeys, selectedFilter);
                                    if (filterConfigured) ApplyMenuFilter(menu, L"", selectedFilter);
                                    ApplyCustomSeparators(menu, orderedKeys, selectedFilter);
                                    NormalizeMenuSeparators(menu);
                                    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
                                    MENUITEMINFOW lumaScopeItem{};
                                    lumaScopeItem.cbSize = sizeof(lumaScopeItem);
                                    lumaScopeItem.fMask = MIIM_FTYPE | MIIM_ID | MIIM_DATA;
                                    lumaScopeItem.fType = MFT_OWNERDRAW;
                                    lumaScopeItem.wID = kLumaScopeMenuCommand;
                                    lumaScopeItem.dwItemData = reinterpret_cast<ULONG_PTR>(L"LumaScope");
                                    InsertMenuItemW(menu, GetMenuItemCount(menu), TRUE, &lumaScopeItem);
                                    AppendMenuW(menu, MF_SEPARATOR, 0, nullptr);
                                    MENUITEMINFOW editItem{};
                                    editItem.cbSize = sizeof(editItem);
                                    editItem.fMask = MIIM_FTYPE | MIIM_ID | MIIM_DATA;
                                    editItem.fType = MFT_OWNERDRAW;
                                    editItem.wID = kEditContextMenuCommand;
                                    editItem.dwItemData = reinterpret_cast<ULONG_PTR>(L"Edit context menu...");
                                    InsertMenuItemW(menu, GetMenuItemCount(menu), TRUE, &editItem);
                                    std::vector<std::unique_ptr<ColoredMenuItem>> coloredItems;
                                    std::map<std::wstring, unsigned> colorDuplicates;
                                    for (int menuPosition = 0; menuPosition < GetMenuItemCount(menu); ++menuPosition) {
                                        MENUITEMINFOW item{}; item.cbSize = sizeof(item); item.fMask = MIIM_ID | MIIM_FTYPE | MIIM_SUBMENU | MIIM_BITMAP;
                                        if (!GetMenuItemInfoW(menu, static_cast<UINT>(menuPosition), TRUE, &item) || (item.fType & MFT_SEPARATOR) || (item.fType & MFT_OWNERDRAW) || item.hbmpItem) continue;
                                        const std::wstring label = MenuItemText(menu, static_cast<UINT>(menuPosition), item.wID);
                                        const unsigned duplicate = colorDuplicates[label]++;
                                        const std::wstring key = MakeMenuKey(L"", label, duplicate);
                                        const auto color = g_menuColors.find(key);
                                        if (color == g_menuColors.end()) continue;
                                        auto ownerDraw = std::make_unique<ColoredMenuItem>();
                                        ownerDraw->label = label;
                                        ownerDraw->color = color->second;
                                        ownerDraw->submenu = item.hSubMenu != nullptr;
                                        MENUITEMINFOW update{}; update.cbSize = sizeof(update); update.fMask = MIIM_FTYPE | MIIM_DATA;
                                        update.fType = item.fType | MFT_OWNERDRAW;
                                        update.dwItemData = reinterpret_cast<ULONG_PTR>(ownerDraw.get());
                                        if (SetMenuItemInfoW(menu, static_cast<UINT>(menuPosition), TRUE, &update)) {
                                            g_coloredMenuData.insert(reinterpret_cast<ULONG_PTR>(ownerDraw.get()));
                                            coloredItems.push_back(std::move(ownerDraw));
                                        }
                                    }
                                    Log("[LumaScopeShellHost] Timing entering TrackPopupMenuEx; menu is about to be shown.\n");
                                    stageStarted = GetTickCount64();
                                    const UINT selected = TrackPopupMenuEx(menu,
                                        TPM_RETURNCMD | TPM_RIGHTBUTTON | TPM_LEFTALIGN | TPM_TOPALIGN,
                                        x, y, window, nullptr);
                                    // Required after a foreground popup menu: this lets Windows
                                    // finish processing the outside-click dismissal and restore
                                    // normal activation/focus handling for the owner window.
                                    PostMessageW(window, WM_NULL, 0, 0);
                                    logNativeStage("TrackPopupMenuEx lifetime", stageStarted);
                                    g_coloredMenuData.clear();
                                    fwprintf(stderr, L"[LumaScopeShellHost] TrackPopupMenuEx returned command=%u.\n", selected);
                                    if (selected == kEditContextMenuCommand) {
                                        MergeStoredMenuEntries(menuEntries, orderedKeys);
                                        if (EditMenuFilter(menuEntries, selectedFilter, filterConfigured, folderMenu, path, x, y)) {
                                            EmitMenuFilter(menuEntries, selectedFilter, folderMenu);
                                            Log(folderMenu
                                                ? "[LumaScopeShellHost] Folder context-menu selection saved.\\n"
                                                : "[LumaScopeShellHost] File context-menu selection saved.\\n");
                                        } else {
                                            Log("[LumaScopeShellHost] Context-menu editor cancelled; configuration unchanged.\\n");
                                        }
                                    } else if (selected == kLumaScopeMenuCommand) {
                                        // Return the exact target path to Electron. The renderer
                                        // opens the existing row-actions popup for that file.
                                        std::string encodedPath;
                                        encodedPath.reserve(path.size() * 4);
                                        static constexpr char digits[] = "0123456789abcdef";
                                        for (wchar_t character : path) {
                                            const unsigned int value = static_cast<unsigned int>(character);
                                            encodedPath.push_back(digits[(value >> 4) & 0xF]);
                                            encodedPath.push_back(digits[value & 0xF]);
                                            encodedPath.push_back(digits[(value >> 12) & 0xF]);
                                            encodedPath.push_back(digits[(value >> 8) & 0xF]);
                                        }
                                        WritePipeLine(STD_OUTPUT_HANDLE, ("ACTION\t" + encodedPath + "\n").c_str());
                                        Log("[LumaScopeShellHost] LumaScope row-actions popup requested.\n");
                                    } else if (selected >= firstCommand && selected <= lastCommand) {
                                        Log("[LumaScopeShellHost] User selected a shell command; invoking it.\n");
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
                            // Keep the persistent STA host and owner window alive, but
                            // release this invocation's Shell COM interfaces immediately
                            // after InvokeCommand returns. Dialog lifetime is owned by the
                            // invoked Shell extension, not by retaining IContextMenu here.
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
    DestroyWindow(g_hostWindow);
    CoUninitialize();
    return 0;
}
