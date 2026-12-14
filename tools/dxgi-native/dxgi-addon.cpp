#define NAPI_VERSION 8
#define NAPI_EXTERN
#include <node_api.h>

#include <windows.h>
#include <wincodec.h>
#include <oleauto.h>
#include <d3d11.h>
#include <d3dcompiler.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <string>
#include <vector>
#include <cstdio>
#include <cstdint>
#include <limits>
#include <cstring>
#include <cmath>
#include <stdexcept>
#include <thread>
#include <atomic>
#include <mutex>
#include <array>
#include <algorithm>
#include <memory>
#include <condition_variable>
#include <chrono>

using Microsoft::WRL::ComPtr;

namespace {

decltype(&napi_call_function) g_napi_call_function = nullptr;
decltype(&napi_call_threadsafe_function) g_napi_call_threadsafe_function = nullptr;
decltype(&napi_create_array_with_length) g_napi_create_array_with_length = nullptr;
decltype(&napi_create_async_work) g_napi_create_async_work = nullptr;
decltype(&napi_create_buffer_copy) g_napi_create_buffer_copy = nullptr;
decltype(&napi_create_error) g_napi_create_error = nullptr;
decltype(&napi_create_int32) g_napi_create_int32 = nullptr;
decltype(&napi_create_int64) g_napi_create_int64 = nullptr;
decltype(&napi_create_object) g_napi_create_object = nullptr;
decltype(&napi_create_promise) g_napi_create_promise = nullptr;
decltype(&napi_create_string_utf16) g_napi_create_string_utf16 = nullptr;
decltype(&napi_create_string_utf8) g_napi_create_string_utf8 = nullptr;
decltype(&napi_create_threadsafe_function) g_napi_create_threadsafe_function = nullptr;
decltype(&napi_create_uint32) g_napi_create_uint32 = nullptr;
decltype(&napi_define_properties) g_napi_define_properties = nullptr;
decltype(&napi_delete_async_work) g_napi_delete_async_work = nullptr;
decltype(&napi_get_boolean) g_napi_get_boolean = nullptr;
decltype(&napi_get_buffer_info) g_napi_get_buffer_info = nullptr;
decltype(&napi_get_cb_info) g_napi_get_cb_info = nullptr;
decltype(&napi_get_global) g_napi_get_global = nullptr;
decltype(&napi_get_value_int32) g_napi_get_value_int32 = nullptr;
decltype(&napi_get_value_string_utf16) g_napi_get_value_string_utf16 = nullptr;
decltype(&napi_get_version) g_napi_get_version = nullptr;
decltype(&napi_queue_async_work) g_napi_queue_async_work = nullptr;
decltype(&napi_reject_deferred) g_napi_reject_deferred = nullptr;
decltype(&napi_release_threadsafe_function) g_napi_release_threadsafe_function = nullptr;
decltype(&napi_resolve_deferred) g_napi_resolve_deferred = nullptr;
decltype(&napi_set_element) g_napi_set_element = nullptr;
decltype(&napi_set_named_property) g_napi_set_named_property = nullptr;
decltype(&napi_throw_error) g_napi_throw_error = nullptr;
decltype(&napi_throw_range_error) g_napi_throw_range_error = nullptr;
decltype(&napi_throw_type_error) g_napi_throw_type_error = nullptr;
decltype(&napi_typeof) g_napi_typeof = nullptr;

bool ResolveNodeApi()
{
    // Resolve against the executable that owns this Node environment.
    // A static NODE.EXE import would load a second Node/V8 runtime inside Electron.
    HMODULE runtime = GetModuleHandleW(nullptr);
    if (!runtime) return false;
    g_napi_call_function = reinterpret_cast<decltype(g_napi_call_function)>(GetProcAddress(runtime, "napi_call_function"));
    if (!g_napi_call_function) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_call_function\n"); return false; }
    g_napi_call_threadsafe_function = reinterpret_cast<decltype(g_napi_call_threadsafe_function)>(GetProcAddress(runtime, "napi_call_threadsafe_function"));
    if (!g_napi_call_threadsafe_function) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_call_threadsafe_function\n"); return false; }
    g_napi_create_array_with_length = reinterpret_cast<decltype(g_napi_create_array_with_length)>(GetProcAddress(runtime, "napi_create_array_with_length"));
    if (!g_napi_create_array_with_length) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_array_with_length\n"); return false; }
    g_napi_create_async_work = reinterpret_cast<decltype(g_napi_create_async_work)>(GetProcAddress(runtime, "napi_create_async_work"));
    if (!g_napi_create_async_work) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_async_work\n"); return false; }
    g_napi_create_buffer_copy = reinterpret_cast<decltype(g_napi_create_buffer_copy)>(GetProcAddress(runtime, "napi_create_buffer_copy"));
    if (!g_napi_create_buffer_copy) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_buffer_copy\n"); return false; }
    g_napi_create_error = reinterpret_cast<decltype(g_napi_create_error)>(GetProcAddress(runtime, "napi_create_error"));
    if (!g_napi_create_error) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_error\n"); return false; }
    g_napi_create_int32 = reinterpret_cast<decltype(g_napi_create_int32)>(GetProcAddress(runtime, "napi_create_int32"));
    if (!g_napi_create_int32) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_int32\n"); return false; }
    g_napi_create_int64 = reinterpret_cast<decltype(g_napi_create_int64)>(GetProcAddress(runtime, "napi_create_int64"));
    if (!g_napi_create_int64) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_int64\n"); return false; }
    g_napi_create_object = reinterpret_cast<decltype(g_napi_create_object)>(GetProcAddress(runtime, "napi_create_object"));
    if (!g_napi_create_object) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_object\n"); return false; }
    g_napi_create_promise = reinterpret_cast<decltype(g_napi_create_promise)>(GetProcAddress(runtime, "napi_create_promise"));
    if (!g_napi_create_promise) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_promise\n"); return false; }
    g_napi_create_string_utf16 = reinterpret_cast<decltype(g_napi_create_string_utf16)>(GetProcAddress(runtime, "napi_create_string_utf16"));
    if (!g_napi_create_string_utf16) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_string_utf16\n"); return false; }
    g_napi_create_string_utf8 = reinterpret_cast<decltype(g_napi_create_string_utf8)>(GetProcAddress(runtime, "napi_create_string_utf8"));
    if (!g_napi_create_string_utf8) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_string_utf8\n"); return false; }
    g_napi_create_threadsafe_function = reinterpret_cast<decltype(g_napi_create_threadsafe_function)>(GetProcAddress(runtime, "napi_create_threadsafe_function"));
    if (!g_napi_create_threadsafe_function) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_threadsafe_function\n"); return false; }
    g_napi_create_uint32 = reinterpret_cast<decltype(g_napi_create_uint32)>(GetProcAddress(runtime, "napi_create_uint32"));
    if (!g_napi_create_uint32) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_create_uint32\n"); return false; }
    g_napi_define_properties = reinterpret_cast<decltype(g_napi_define_properties)>(GetProcAddress(runtime, "napi_define_properties"));
    if (!g_napi_define_properties) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_define_properties\n"); return false; }
    g_napi_delete_async_work = reinterpret_cast<decltype(g_napi_delete_async_work)>(GetProcAddress(runtime, "napi_delete_async_work"));
    if (!g_napi_delete_async_work) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_delete_async_work\n"); return false; }
    g_napi_get_buffer_info = reinterpret_cast<decltype(g_napi_get_buffer_info)>(GetProcAddress(runtime, "napi_get_buffer_info"));
    if (!g_napi_get_buffer_info) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_buffer_info\\n"); return false; }
    g_napi_get_boolean = reinterpret_cast<decltype(g_napi_get_boolean)>(GetProcAddress(runtime, "napi_get_boolean"));
    if (!g_napi_get_boolean) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_boolean\n"); return false; }
    g_napi_get_cb_info = reinterpret_cast<decltype(g_napi_get_cb_info)>(GetProcAddress(runtime, "napi_get_cb_info"));
    if (!g_napi_get_cb_info) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_cb_info\n"); return false; }
    g_napi_get_global = reinterpret_cast<decltype(g_napi_get_global)>(GetProcAddress(runtime, "napi_get_global"));
    if (!g_napi_get_global) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_global\n"); return false; }
    g_napi_get_value_int32 = reinterpret_cast<decltype(g_napi_get_value_int32)>(GetProcAddress(runtime, "napi_get_value_int32"));
    if (!g_napi_get_value_int32) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_value_int32\n"); return false; }
    g_napi_get_value_string_utf16 = reinterpret_cast<decltype(g_napi_get_value_string_utf16)>(GetProcAddress(runtime, "napi_get_value_string_utf16"));
    if (!g_napi_get_value_string_utf16) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_value_string_utf16\n"); return false; }
    g_napi_get_version = reinterpret_cast<decltype(g_napi_get_version)>(GetProcAddress(runtime, "napi_get_version"));
    if (!g_napi_get_version) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_get_version\n"); return false; }
    g_napi_queue_async_work = reinterpret_cast<decltype(g_napi_queue_async_work)>(GetProcAddress(runtime, "napi_queue_async_work"));
    if (!g_napi_queue_async_work) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_queue_async_work\n"); return false; }
    g_napi_reject_deferred = reinterpret_cast<decltype(g_napi_reject_deferred)>(GetProcAddress(runtime, "napi_reject_deferred"));
    if (!g_napi_reject_deferred) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_reject_deferred\n"); return false; }
    g_napi_release_threadsafe_function = reinterpret_cast<decltype(g_napi_release_threadsafe_function)>(GetProcAddress(runtime, "napi_release_threadsafe_function"));
    if (!g_napi_release_threadsafe_function) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_release_threadsafe_function\n"); return false; }
    g_napi_resolve_deferred = reinterpret_cast<decltype(g_napi_resolve_deferred)>(GetProcAddress(runtime, "napi_resolve_deferred"));
    if (!g_napi_resolve_deferred) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_resolve_deferred\n"); return false; }
    g_napi_set_element = reinterpret_cast<decltype(g_napi_set_element)>(GetProcAddress(runtime, "napi_set_element"));
    if (!g_napi_set_element) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_set_element\n"); return false; }
    g_napi_set_named_property = reinterpret_cast<decltype(g_napi_set_named_property)>(GetProcAddress(runtime, "napi_set_named_property"));
    if (!g_napi_set_named_property) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_set_named_property\n"); return false; }
    g_napi_throw_error = reinterpret_cast<decltype(g_napi_throw_error)>(GetProcAddress(runtime, "napi_throw_error"));
    if (!g_napi_throw_error) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_throw_error\n"); return false; }
    g_napi_throw_range_error = reinterpret_cast<decltype(g_napi_throw_range_error)>(GetProcAddress(runtime, "napi_throw_range_error"));
    if (!g_napi_throw_range_error) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_throw_range_error\n"); return false; }
    g_napi_throw_type_error = reinterpret_cast<decltype(g_napi_throw_type_error)>(GetProcAddress(runtime, "napi_throw_type_error"));
    if (!g_napi_throw_type_error) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_throw_type_error\n"); return false; }
    g_napi_typeof = reinterpret_cast<decltype(g_napi_typeof)>(GetProcAddress(runtime, "napi_typeof"));
    if (!g_napi_typeof) { OutputDebugStringA("[LumaScope DXGI] Missing Node-API export: napi_typeof\n"); return false; }
    return true;
}

struct OutputInfo {
    std::wstring deviceName;
    std::wstring description;
    LONG left = 0;
    LONG top = 0;
    LONG right = 0;
    LONG bottom = 0;
    UINT bitsPerColor = 0;
    DXGI_COLOR_SPACE_TYPE colorSpace = DXGI_COLOR_SPACE_RGB_FULL_G22_NONE_P709;
};

struct EnumerateWork {
    napi_env env = nullptr;
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::vector<OutputInfo> outputs;
    std::string error;
};

napi_value MakeString(napi_env env, const std::wstring& value)
{
    napi_value result = nullptr;
    if (g_napi_create_string_utf16(env,
            reinterpret_cast<const char16_t*>(value.data()), value.size(), &result) != napi_ok)
        return nullptr;
    return result;
}

void ExecuteEnumerate(napi_env, void* data)
{
    auto* task = static_cast<EnumerateWork*>(data);
    try {
        ComPtr<IDXGIFactory1> factory;
        HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(&factory));
        if (FAILED(hr)) {
            task->error = "CreateDXGIFactory1 failed (HRESULT " + std::to_string(static_cast<unsigned long>(hr)) + ").";
            return;
        }

        for (UINT adapterIndex = 0; ; ++adapterIndex) {
            ComPtr<IDXGIAdapter1> adapter;
            hr = factory->EnumAdapters1(adapterIndex, &adapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            if (FAILED(hr)) {
                task->error = "IDXGIFactory1::EnumAdapters1 failed.";
                return;
            }

            for (UINT outputIndex = 0; ; ++outputIndex) {
                ComPtr<IDXGIOutput> output;
                hr = adapter->EnumOutputs(outputIndex, &output);
                if (hr == DXGI_ERROR_NOT_FOUND) break;
                if (FAILED(hr)) {
                    task->error = "IDXGIAdapter::EnumOutputs failed.";
                    return;
                }

                DXGI_OUTPUT_DESC desc{};
                hr = output->GetDesc(&desc);
                if (FAILED(hr) || !desc.AttachedToDesktop) continue;

                OutputInfo info;
                info.deviceName = desc.DeviceName;
                info.description = desc.DeviceName;
                info.left = desc.DesktopCoordinates.left;
                info.top = desc.DesktopCoordinates.top;
                info.right = desc.DesktopCoordinates.right;
                info.bottom = desc.DesktopCoordinates.bottom;

                ComPtr<IDXGIOutput6> output6;
                if (SUCCEEDED(output.As(&output6))) {
                    DXGI_OUTPUT_DESC1 desc1{};
                    if (SUCCEEDED(output6->GetDesc1(&desc1))) {
                        info.bitsPerColor = desc1.BitsPerColor;
                        info.colorSpace = desc1.ColorSpace;
                    }
                }
                task->outputs.push_back(std::move(info));
            }
        }
    } catch (...) {
        task->error = "Unexpected native error while enumerating DXGI outputs.";
    }
}

void CompleteEnumerate(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<EnumerateWork*>(data);
    napi_value result = nullptr;

    if (status != napi_ok || !task->error.empty()) {
        napi_value message = nullptr;
        const std::string error = task->error.empty()
            ? "DXGI output enumeration was cancelled." : task->error;
        g_napi_create_string_utf8(env, error.c_str(), error.size(), &message);
        napi_value exception = nullptr;
        g_napi_create_error(env, nullptr, message, &exception);
        g_napi_reject_deferred(env, task->deferred, exception);
    } else if (g_napi_create_array_with_length(env, task->outputs.size(), &result) == napi_ok) {
        for (size_t i = 0; i < task->outputs.size(); ++i) {
            const auto& output = task->outputs[i];
            napi_value item = nullptr;
            g_napi_create_object(env, &item);
            g_napi_set_named_property(env, item, "deviceName", MakeString(env, output.deviceName));
            g_napi_set_named_property(env, item, "left", [&] { napi_value v; g_napi_create_int32(env, output.left, &v); return v; }());
            g_napi_set_named_property(env, item, "top", [&] { napi_value v; g_napi_create_int32(env, output.top, &v); return v; }());
            g_napi_set_named_property(env, item, "right", [&] { napi_value v; g_napi_create_int32(env, output.right, &v); return v; }());
            g_napi_set_named_property(env, item, "bottom", [&] { napi_value v; g_napi_create_int32(env, output.bottom, &v); return v; }());
            g_napi_set_named_property(env, item, "bitsPerColor", [&] { napi_value v; g_napi_create_uint32(env, output.bitsPerColor, &v); return v; }());
            g_napi_set_named_property(env, item, "colorSpace", [&] { napi_value v; g_napi_create_uint32(env, static_cast<uint32_t>(output.colorSpace), &v); return v; }());
            g_napi_set_element(env, result, static_cast<uint32_t>(i), item);
        }
        g_napi_resolve_deferred(env, task->deferred, result);
    } else {
        napi_value message = nullptr;
        g_napi_create_string_utf8(env, "Could not create DXGI output result.", NAPI_AUTO_LENGTH, &message);
        napi_value exception = nullptr;
        g_napi_create_error(env, nullptr, message, &exception);
        g_napi_reject_deferred(env, task->deferred, exception);
    }

    g_napi_delete_async_work(env, task->work);
    delete task;
}

napi_value EnumerateOutputs(napi_env env, napi_callback_info)
{
    auto* task = new EnumerateWork();
    task->env = env;

    napi_value promise = nullptr;
    if (g_napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
        delete task;
        return nullptr;
    }

    napi_value resourceName = nullptr;
    g_napi_create_string_utf8(env, "DXGI output enumeration", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_async_work(env, nullptr, resourceName, ExecuteEnumerate,
            CompleteEnumerate, task, &task->work) != napi_ok
        || g_napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) g_napi_delete_async_work(env, task->work);
        napi_value message = nullptr;
        g_napi_create_string_utf8(env, "Could not queue DXGI output enumeration.", NAPI_AUTO_LENGTH, &message);
        napi_value exception = nullptr;
        g_napi_create_error(env, nullptr, message, &exception);
        g_napi_reject_deferred(env, task->deferred, exception);
        delete task;
        return promise;
    }
    return promise;
}


struct LoupeCaptureRequest {
    int left = 0, top = 0, width = 0, height = 0;
    std::vector<uint16_t> pixels;
    std::vector<uint8_t> rgba;
    bool sdrOutput = false;
    float previewBrightness = 1.0f;
    std::string error;
    bool done = false;
    std::mutex mutex;
    std::condition_variable completed;
};
std::mutex g_loupeCaptureMutex;
std::shared_ptr<LoupeCaptureRequest> g_pendingLoupeCapture;
struct LoupeCaptureWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::shared_ptr<LoupeCaptureRequest> request;
    std::string error;
};

struct CaptureWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::wstring deviceName;
    int left = 0, top = 0, width = 0, height = 0;
    std::vector<uint16_t> pixels;
    std::string error;
    UINT sourceFormat = 0;
    UINT rowPitch = 0;
    int64_t lastPresentTime = 0;
    int64_t lastMouseUpdateTime = 0;
};

uint16_t FloatToHalf(float value)
{
    uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof(bits));
    const uint32_t sign = (bits >> 16) & 0x8000;
    int32_t exponent = static_cast<int32_t>((bits >> 23) & 0xff) - 127 + 15;
    uint32_t mantissa = bits & 0x7fffff;
    if (exponent <= 0) {
        if (exponent < -10) return static_cast<uint16_t>(sign);
        mantissa = (mantissa | 0x800000) >> (1 - exponent);
        return static_cast<uint16_t>(sign | ((mantissa + 0x1000) >> 13));
    }
    if (exponent >= 31) return static_cast<uint16_t>(sign | 0x7c00 | (mantissa ? 0x0200 : 0));
    return static_cast<uint16_t>(sign | (static_cast<uint32_t>(exponent) << 10) | ((mantissa + 0x1000) >> 13));
}

float SrgbToLinear(uint8_t value)
{
    const float s = static_cast<float>(value) / 255.0f;
    return s <= 0.04045f ? s / 12.92f : std::pow((s + 0.055f) / 1.055f, 2.4f);
}

void ExecuteCapture(napi_env, void* data)
{
    auto* task = static_cast<CaptureWork*>(data);
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool uninitializeCom = SUCCEEDED(comHr);
    try {
        ComPtr<IDXGIFactory1> factory;
        HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(&factory));
        if (FAILED(hr)) throw std::runtime_error("CreateDXGIFactory1 failed.");

        ComPtr<IDXGIAdapter1> selectedAdapter;
        ComPtr<IDXGIOutput> selectedOutput;
        for (UINT ai = 0; ; ++ai) {
            ComPtr<IDXGIAdapter1> adapter;
            hr = factory->EnumAdapters1(ai, &adapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            if (FAILED(hr)) throw std::runtime_error("DXGI adapter enumeration failed.");
            for (UINT oi = 0; ; ++oi) {
                ComPtr<IDXGIOutput> output;
                hr = adapter->EnumOutputs(oi, &output);
                if (hr == DXGI_ERROR_NOT_FOUND) break;
                if (FAILED(hr)) throw std::runtime_error("DXGI output enumeration failed.");
                DXGI_OUTPUT_DESC desc{};
                if (SUCCEEDED(output->GetDesc(&desc)) && desc.AttachedToDesktop
                    && task->deviceName == desc.DeviceName) {
                    selectedAdapter = adapter;
                    selectedOutput = output;
                    break;
                }
            }
            if (selectedOutput) break;
        }
        if (!selectedOutput) throw std::runtime_error("Requested DXGI output is not attached to the desktop.");

        ComPtr<ID3D11Device> device;
        ComPtr<ID3D11DeviceContext> context;
        D3D_FEATURE_LEVEL featureLevel{};
        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        hr = D3D11CreateDevice(selectedAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, ARRAYSIZE(levels),
            D3D11_SDK_VERSION, &device, &featureLevel, &context);
        if (hr == E_INVALIDARG)
            hr = D3D11CreateDevice(selectedAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels + 1, 1, D3D11_SDK_VERSION,
                &device, &featureLevel, &context);
        if (FAILED(hr)) throw std::runtime_error("D3D11CreateDevice failed.");

        ComPtr<IDXGIOutput5> output5;
        if (FAILED(selectedOutput.As(&output5))) throw std::runtime_error("IDXGIOutput5 is unavailable.");
        ComPtr<IDXGIOutputDuplication> duplication;
        const DXGI_FORMAT formats[] = { DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM };
        hr = output5->DuplicateOutput1(device.Get(), 0, ARRAYSIZE(formats), formats, &duplication);
        if (FAILED(hr)) {
            ComPtr<IDXGIOutput1> output1;
            if (FAILED(selectedOutput.As(&output1))
                || FAILED(output1->DuplicateOutput(device.Get(), &duplication)))
                throw std::runtime_error("DXGI Desktop Duplication initialization failed.");
        }

        ComPtr<IDXGIResource> resource;
        DXGI_OUTDUPL_FRAME_INFO frameInfo{};
        const ULONGLONG captureDeadline = GetTickCount64() + 5000;
        for (;;) {
            hr = duplication->AcquireNextFrame(100, &frameInfo, &resource);
            if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
                if (GetTickCount64() >= captureDeadline)
                    throw std::runtime_error("No new desktop image frame arrived within 5 seconds.");
                continue;
            }
            if (FAILED(hr)) throw std::runtime_error("AcquireNextFrame failed.");
            if (frameInfo.LastPresentTime.QuadPart != 0) break;
            duplication->ReleaseFrame();
            resource.Reset();
            if (GetTickCount64() >= captureDeadline)
                throw std::runtime_error("DXGI supplied only pointer updates; no valid desktop image frame arrived within 5 seconds.");
        }
        try {
            ComPtr<ID3D11Texture2D> desktop;
            if (FAILED(resource.As(&desktop))) throw std::runtime_error("Desktop frame is not a D3D11 texture.");
            D3D11_TEXTURE2D_DESC sourceDesc{};
            desktop->GetDesc(&sourceDesc);
            task->sourceFormat = static_cast<UINT>(sourceDesc.Format);
            task->lastPresentTime = frameInfo.LastPresentTime.QuadPart;
            task->lastMouseUpdateTime = frameInfo.LastMouseUpdateTime.QuadPart;
            if (task->left < 0 || task->top < 0 || task->width < 1 || task->height < 1
                || static_cast<uint64_t>(task->left) + task->width > sourceDesc.Width
                || static_cast<uint64_t>(task->top) + task->height > sourceDesc.Height)
                throw std::runtime_error("Capture rectangle is outside the selected monitor.");

            D3D11_TEXTURE2D_DESC stagingDesc{};
            stagingDesc.Width = static_cast<UINT>(task->width);
            stagingDesc.Height = static_cast<UINT>(task->height);
            stagingDesc.MipLevels = 1; stagingDesc.ArraySize = 1;
            stagingDesc.Format = sourceDesc.Format; stagingDesc.SampleDesc.Count = 1;
            stagingDesc.Usage = D3D11_USAGE_STAGING; stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
            ComPtr<ID3D11Texture2D> staging;
            if (FAILED(device->CreateTexture2D(&stagingDesc, nullptr, &staging)))
                throw std::runtime_error("Could not create DXGI readback texture.");

            const D3D11_BOX box{ static_cast<UINT>(task->left), static_cast<UINT>(task->top), 0,
                static_cast<UINT>(task->left + task->width), static_cast<UINT>(task->top + task->height), 1 };
            context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, desktop.Get(), 0, &box);
            D3D11_MAPPED_SUBRESOURCE mapped{};
            hr = context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped);
            if (FAILED(hr)) throw std::runtime_error("DXGI readback Map failed.");

            task->rowPitch = mapped.RowPitch;
            task->pixels.resize(static_cast<size_t>(task->width) * task->height * 4);
            if (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) {
                for (int y = 0; y < task->height; ++y)
                    std::memcpy(task->pixels.data() + static_cast<size_t>(y) * task->width * 4,
                        static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                        static_cast<size_t>(task->width) * 8);
            } else if (sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM
                || sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB) {
                for (int y = 0; y < task->height; ++y) {
                    const auto* row = static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
                    for (int x = 0; x < task->width; ++x) {
                        const uint8_t* p = row + static_cast<size_t>(x) * 4;
                        const size_t out = (static_cast<size_t>(y) * task->width + x) * 4;
                        task->pixels[out] = FloatToHalf(SrgbToLinear(p[2]));
                        task->pixels[out + 1] = FloatToHalf(SrgbToLinear(p[1]));
                        task->pixels[out + 2] = FloatToHalf(SrgbToLinear(p[0]));
                        task->pixels[out + 3] = FloatToHalf(1.0f);
                    }
                }
            } else {
                context->Unmap(staging.Get(), 0);
                throw std::runtime_error("Unsupported DXGI desktop texture format.");
            }
            context->Unmap(staging.Get(), 0);
        } catch (...) {
            duplication->ReleaseFrame();
            throw;
        }
        duplication->ReleaseFrame();
    } catch (const std::exception& e) {
        task->error = e.what();
    } catch (...) {
        task->error = "Unexpected native error during DXGI capture.";
    }
    if (uninitializeCom) CoUninitialize();
}

void CompleteCapture(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<CaptureWork*>(data);
    if (status != napi_ok || !task->error.empty()) {
        const std::string messageText = task->error.empty() ? "DXGI capture was cancelled." : task->error;
        napi_value message = nullptr, error = nullptr;
        g_napi_create_string_utf8(env, messageText.c_str(), messageText.size(), &message);
        g_napi_create_error(env, nullptr, message, &error);
        g_napi_reject_deferred(env, task->deferred, error);
    } else {
        napi_value result = nullptr, pixels = nullptr, width = nullptr, height = nullptr, format = nullptr, rowPitch = nullptr, present = nullptr, mouse = nullptr;
        void* copied = nullptr;
        g_napi_create_object(env, &result);
        g_napi_create_buffer_copy(env, task->pixels.size() * sizeof(uint16_t), task->pixels.data(), &copied, &pixels);
        g_napi_create_int32(env, task->width, &width);
        g_napi_create_int32(env, task->height, &height);
        g_napi_set_named_property(env, result, "width", width);
        g_napi_set_named_property(env, result, "height", height);
        g_napi_set_named_property(env, result, "pixels", pixels);
        g_napi_create_uint32(env, task->sourceFormat, &format);
        g_napi_create_uint32(env, task->rowPitch, &rowPitch);
        g_napi_create_int64(env, task->lastPresentTime, &present);
        g_napi_create_int64(env, task->lastMouseUpdateTime, &mouse);
        g_napi_set_named_property(env, result, "sourceFormat", format);
        g_napi_set_named_property(env, result, "rowPitch", rowPitch);
        g_napi_set_named_property(env, result, "lastPresentTime", present);
        g_napi_set_named_property(env, result, "lastMouseUpdateTime", mouse);
        g_napi_resolve_deferred(env, task->deferred, result);
    }
    g_napi_delete_async_work(env, task->work);
    delete task;
}

napi_value CaptureRegion(napi_env env, napi_callback_info info)
{
    size_t argc = 5;
    napi_value argv[5]{};
    if (g_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 5) {
        g_napi_throw_type_error(env, nullptr, "captureRegion expects deviceName, left, top, width and height.");
        return nullptr;
    }
    auto* task = new CaptureWork();
    size_t nameLength = 0;
    if (g_napi_get_value_string_utf16(env, argv[0], nullptr, 0, &nameLength) != napi_ok) {
        delete task; g_napi_throw_type_error(env, nullptr, "deviceName must be a string."); return nullptr;
    }
    std::u16string name(nameLength + 1, u'\0');
    if (g_napi_get_value_string_utf16(env, argv[0], reinterpret_cast<char16_t*>(name.data()), name.size(), &nameLength) != napi_ok) {
        delete task; g_napi_throw_type_error(env, nullptr, "deviceName must be a string."); return nullptr;
    }
    task->deviceName.assign(reinterpret_cast<const wchar_t*>(name.data()), nameLength);
    int32_t values[4]{};
    for (size_t i = 0; i < 4; ++i) {
        if (g_napi_get_value_int32(env, argv[i + 1], &values[i]) != napi_ok) {
            delete task; g_napi_throw_type_error(env, nullptr, "Capture coordinates must be integers."); return nullptr;
        }
    }
    task->left = values[0]; task->top = values[1]; task->width = values[2]; task->height = values[3];
    if (task->width < 1 || task->height < 1 || task->width > 65535 || task->height > 65535) {
        delete task; g_napi_throw_range_error(env, nullptr, "Capture dimensions are out of range."); return nullptr;
    }
    napi_value promise = nullptr, resourceName = nullptr;
    if (g_napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
        delete task; return nullptr;
    }
    g_napi_create_string_utf8(env, "DXGI region capture", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_async_work(env, nullptr, resourceName, ExecuteCapture, CompleteCapture, task, &task->work) != napi_ok
        || g_napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) g_napi_delete_async_work(env, task->work);
        delete task;
        g_napi_throw_error(env, nullptr, "Could not queue DXGI capture.");
        return nullptr;
    }
    return promise;
}


struct LoupeEvent {
    enum class Kind { Ready, Frame, Error } kind = Kind::Ready;
    uint32_t sequence = 0;
    int32_t cursorX = 0, cursorY = 0, cropLeft = 0, cropTop = 0;
    std::vector<uint16_t> pixels;
    std::string error;
};
struct LoupeContext { napi_threadsafe_function tsfn = nullptr; };
struct LoupeSlot {
    ComPtr<ID3D11Texture2D> staging;
    ComPtr<ID3D11Query> ready;
    bool pending = false;
    uint32_t sequence = 0;
    LONG cursorX = 0, cursorY = 0, cropLeft = 0, cropTop = 0;
    UINT validWidth = 0, validHeight = 0, destinationLeft = 0, destinationTop = 0;
};
std::mutex g_loupeMutex;
std::thread g_loupeThread;
std::atomic<bool> g_loupeStop{false};
std::atomic<bool> g_loupeRunning{false};


struct SdrHistogramResult {
    std::array<uint32_t, 32768> bins{};
    uint32_t zeroPixels = 0;
    float maxLuminance = 0;
};

bool BuildGpuSdrHistogram(ID3D11Device* device, ID3D11DeviceContext* context,
    ID3D11Texture2D* desktop, const D3D11_TEXTURE2D_DESC& desktopDesc,
    int left, int top, int width, int height, SdrHistogramResult& result)
{
    if (desktopDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT) return false;
    static constexpr char shaderSource[] = R"(
Texture2D<float4> Source : register(t0);
RWStructuredBuffer<uint> Statistics : register(u0);
cbuffer Parameters : register(b0) {
    uint Left; uint Top; uint Width; uint Height;
    float LogMin; float LogRange; float2 Padding;
};
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
    if (id.x >= Width || id.y >= Height) return;
    float3 rgb = Source.Load(int3(Left + id.x, Top + id.y, 0)).rgb;
    rgb = float3(
        isfinite(rgb.r) ? max(0.0, rgb.r) : (rgb.r > 0.0 ? 65504.0 : 0.0),
        isfinite(rgb.g) ? max(0.0, rgb.g) : (rgb.g > 0.0 ? 65504.0 : 0.0),
        isfinite(rgb.b) ? max(0.0, rgb.b) : (rgb.b > 0.0 ? 65504.0 : 0.0));
    float luminance = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    if (luminance > 0.0) {
        uint bin = (uint)clamp(floor((log(min(luminance, 65504.0)) - LogMin) / LogRange * 32768.0), 0.0, 32767.0);
        InterlockedAdd(Statistics[bin + 1], 1);
    } else {
        InterlockedAdd(Statistics[0], 1);
    }
    InterlockedMax(Statistics[32769], asuint(luminance));
})";
    struct Parameters {
        UINT left, top, width, height;
        float logMin, logRange, padding[2];
    } parameters{
        static_cast<UINT>(left), static_cast<UINT>(top),
        static_cast<UINT>(width), static_cast<UINT>(height),
        std::log(0.000001f), std::log(65504.0f) - std::log(0.000001f), {0, 0}
    };

    ComPtr<ID3DBlob> bytecode, errors;
    HRESULT hr = D3DCompile(shaderSource, sizeof(shaderSource) - 1, nullptr, nullptr, nullptr,
        "main", "cs_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &bytecode, &errors);
    if (FAILED(hr)) {
        const std::string detail = errors
            ? std::string(static_cast<const char*>(errors->GetBufferPointer()), errors->GetBufferSize())
            : std::string("No compiler diagnostics were returned.");
        throw std::runtime_error("Could not compile the native SDR histogram compute shader: " + detail);
    }

    D3D11_SHADER_RESOURCE_VIEW_DESC sourceViewDesc{};
    sourceViewDesc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    sourceViewDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    sourceViewDesc.Texture2D.MipLevels = 1;
    ComPtr<ID3D11ShaderResourceView> sourceView;
    if (FAILED(device->CreateShaderResourceView(desktop, &sourceViewDesc, &sourceView)))
        throw std::runtime_error("Could not create the FP16 desktop shader view.");

    D3D11_BUFFER_DESC statsDesc{};
    statsDesc.ByteWidth = 32770u * sizeof(uint32_t);
    statsDesc.Usage = D3D11_USAGE_DEFAULT;
    statsDesc.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
    statsDesc.MiscFlags = D3D11_RESOURCE_MISC_BUFFER_STRUCTURED;
    statsDesc.StructureByteStride = sizeof(uint32_t);
    ComPtr<ID3D11Buffer> statsBuffer;
    if (FAILED(device->CreateBuffer(&statsDesc, nullptr, &statsBuffer)))
        throw std::runtime_error("Could not create the GPU SDR histogram buffer.");

    D3D11_UNORDERED_ACCESS_VIEW_DESC statsViewDesc{};
    statsViewDesc.Format = DXGI_FORMAT_UNKNOWN;
    statsViewDesc.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
    statsViewDesc.Buffer.NumElements = 32770;
    ComPtr<ID3D11UnorderedAccessView> statsView;
    if (FAILED(device->CreateUnorderedAccessView(statsBuffer.Get(), &statsViewDesc, &statsView)))
        throw std::runtime_error("Could not create the GPU SDR histogram view.");

    D3D11_BUFFER_DESC parameterDesc{};
    parameterDesc.ByteWidth = sizeof(Parameters);
    parameterDesc.Usage = D3D11_USAGE_DEFAULT;
    parameterDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    ComPtr<ID3D11Buffer> parameterBuffer;
    if (FAILED(device->CreateBuffer(&parameterDesc, nullptr, &parameterBuffer)))
        throw std::runtime_error("Could not create the GPU SDR histogram parameters.");
    context->UpdateSubresource(parameterBuffer.Get(), 0, nullptr, &parameters, 0, 0);

    D3D11_BUFFER_DESC readbackDesc = statsDesc;
    readbackDesc.Usage = D3D11_USAGE_STAGING;
    readbackDesc.BindFlags = 0;
    readbackDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    readbackDesc.MiscFlags = 0;
    readbackDesc.StructureByteStride = 0;
    ComPtr<ID3D11Buffer> readback;
    if (FAILED(device->CreateBuffer(&readbackDesc, nullptr, &readback)))
        throw std::runtime_error("Could not create the GPU SDR histogram readback buffer.");

    const UINT zero[4] = { 0, 0, 0, 0 };
    context->ClearUnorderedAccessViewUint(statsView.Get(), zero);
    ComPtr<ID3D11ComputeShader> shader;
    if (FAILED(device->CreateComputeShader(bytecode->GetBufferPointer(), bytecode->GetBufferSize(), nullptr, &shader)))
        throw std::runtime_error("Could not create the GPU SDR histogram shader.");

    ID3D11ShaderResourceView* srvs[] = { sourceView.Get() };
    ID3D11UnorderedAccessView* uavs[] = { statsView.Get() };
    ID3D11Buffer* constants[] = { parameterBuffer.Get() };
    context->CSSetShader(shader.Get(), nullptr, 0);
    context->CSSetShaderResources(0, 1, srvs);
    context->CSSetUnorderedAccessViews(0, 1, uavs, nullptr);
    context->CSSetConstantBuffers(0, 1, constants);
    context->Dispatch((static_cast<UINT>(width) + 15) / 16, (static_cast<UINT>(height) + 15) / 16, 1);
    ID3D11ShaderResourceView* nullSrvs[] = { nullptr };
    ID3D11UnorderedAccessView* nullUavs[] = { nullptr };
    ID3D11Buffer* nullConstants[] = { nullptr };
    context->CSSetShaderResources(0, 1, nullSrvs);
    context->CSSetUnorderedAccessViews(0, 1, nullUavs, nullptr);
    context->CSSetConstantBuffers(0, 1, nullConstants);
    context->CSSetShader(nullptr, nullptr, 0);
    context->CopyResource(readback.Get(), statsBuffer.Get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context->Map(readback.Get(), 0, D3D11_MAP_READ, 0, &mapped)))
        throw std::runtime_error("Could not read back the GPU SDR histogram.");
    const auto* values = static_cast<const uint32_t*>(mapped.pData);
    result.zeroPixels = values[0];
    std::copy(values + 1, values + 32769, result.bins.begin());
    std::memcpy(&result.maxLuminance, values + 32769, sizeof(result.maxLuminance));
    context->Unmap(readback.Get(), 0);
    return true;
}


struct SdrToneMapParameters {
    float whitePoint = 0.000001f;
    float maxLuminance = 0.0f;
    float shoulderRange = 0.0f;
    float curvature = 0.0f;
    float exponentialDenominator = 1.0f;
    float brightnessFactor = 1.0f;
};

double SdrHistogramPercentile(const SdrHistogramResult& histogram, uint64_t pixelCount,
    double fraction, double maxLuminance)
{
    const uint64_t target = std::max<uint64_t>(1, static_cast<uint64_t>(std::ceil(pixelCount * fraction)));
    uint64_t cumulative = histogram.zeroPixels;
    if (cumulative >= target) return 0.0;
    const double logMin = std::log(0.000001);
    const double logRange = std::log(65504.0) - logMin;
    for (size_t bin = 0; bin < histogram.bins.size(); ++bin) {
        cumulative += histogram.bins[bin];
        if (cumulative >= target)
            return std::exp(logMin + ((static_cast<double>(bin) + 0.5) / histogram.bins.size()) * logRange);
    }
    return maxLuminance;
}

SdrToneMapParameters CalculateSdrToneMapParameters(const SdrHistogramResult& histogram,
    int width, int height, float previewBrightness)
{
    const uint64_t pixelCount = static_cast<uint64_t>(width) * height;
    const double maximum = histogram.maxLuminance;
    const double p999 = SdrHistogramPercentile(histogram, pixelCount, 0.999, maximum);
    const double p9999 = SdrHistogramPercentile(histogram, pixelCount, 0.9999, maximum);
    constexpr double linearHighlightFraction = 0.92;
    constexpr double shoulderHeight = 1.0 - linearHighlightFraction;
    const double shoulderStart = std::max(0.000001, p999);
    const double shoulderEnd = std::max(shoulderStart, maximum);
    const double shoulderRange = shoulderEnd - shoulderStart;
    const double normalizedShoulderRange = shoulderRange > 0.0
        ? linearHighlightFraction * shoulderRange / (shoulderStart * shoulderHeight) : 0.0;

    double curvature = 0.0;
    if (normalizedShoulderRange > 1.000001) {
        double low = 0.0;
        double high = std::max(2.0, normalizedShoulderRange * 2.0);
        for (int iteration = 0; iteration < 48; ++iteration) {
            const double middle = (low + high) * 0.5;
            const double ratio = middle / (1.0 - std::exp(-middle));
            if (ratio < normalizedShoulderRange) low = middle;
            else high = middle;
        }
        curvature = (low + high) * 0.5;
    }

    SdrToneMapParameters result;
    result.whitePoint = static_cast<float>(shoulderStart);
    result.maxLuminance = static_cast<float>(maximum);
    result.shoulderRange = static_cast<float>(shoulderRange);
    result.curvature = static_cast<float>(curvature);
    result.exponentialDenominator = static_cast<float>(curvature > 0.0
        ? 1.0 - std::exp(-curvature) : 1.0);
    result.brightnessFactor = static_cast<float>(
        (p9999 <= 5.0 ? 1.0 / linearHighlightFraction : 2.7) * previewBrightness);
    return result;
}


bool RenderGpuSdrToneMap(ID3D11Device* device, ID3D11DeviceContext* context,
    ID3D11Texture2D* desktop, int left, int top, int width, int height,
    const SdrToneMapParameters& tone, std::vector<uint8_t>& rgba)
{
    static constexpr char shaderSource[] = R"(
Texture2D<float4> Source : register(t0);
RWTexture2D<float4> Destination : register(u0);
cbuffer Parameters : register(b0) {
    uint Left; uint Top; uint Width; uint Height;
    float WhitePoint; float MaxLuminance; float ShoulderRange; float Curvature;
    float ExponentialDenominator; float BrightnessFactor; float2 Padding;
};
[numthreads(16, 16, 1)]
void main(uint3 id : SV_DispatchThreadID) {
    if (id.x >= Width || id.y >= Height) return;
    float4 source = Source.Load(int3(Left + id.x, Top + id.y, 0));
    float3 rgb = float3(
        isfinite(source.r) ? max(0.0, source.r) : (source.r > 0.0 ? 65504.0 : 0.0),
        isfinite(source.g) ? max(0.0, source.g) : (source.g > 0.0 ? 65504.0 : 0.0),
        isfinite(source.b) ? max(0.0, source.b) : (source.b > 0.0 ? 65504.0 : 0.0));
    float luminance = dot(rgb, float3(0.2126, 0.7152, 0.0722));
    float mappedLuminance = 0.0;
    if (luminance > 0.0 && WhitePoint > 0.0) {
        if (luminance <= WhitePoint || ShoulderRange <= 0.0) {
            mappedLuminance = 0.92 * luminance / WhitePoint;
        } else {
            float t = min(1.0, (luminance - WhitePoint) / ShoulderRange);
            float shoulder = Curvature > 0.0
                ? (1.0 - exp(-Curvature * t)) / ExponentialDenominator : t;
            mappedLuminance = 0.92 + 0.08 * shoulder;
        }
    }
    float scale = luminance > 0.0 ? mappedLuminance / luminance : 0.0;
    float3 outputLinear = saturate(rgb * scale * BrightnessFactor);
    float3 srgb = lerp(outputLinear * 12.92,
        1.055 * pow(outputLinear, 1.0 / 2.4) - 0.055,
        step(0.0031308, outputLinear));
    // Electron's raw nativeImage bitmap input is BGRA byte order.
    Destination[id.xy] = float4(saturate(srgb.bgr), 1.0);
})";
    struct Parameters {
        UINT left, top, width, height;
        float whitePoint, maxLuminance, shoulderRange, curvature;
        float exponentialDenominator, brightnessFactor, padding[2];
    } parameters{
        static_cast<UINT>(left), static_cast<UINT>(top), static_cast<UINT>(width), static_cast<UINT>(height),
        tone.whitePoint, tone.maxLuminance, tone.shoulderRange, tone.curvature,
        tone.exponentialDenominator, tone.brightnessFactor, {0, 0}
    };

    ComPtr<ID3DBlob> bytecode, errors;
    HRESULT hr = D3DCompile(shaderSource, sizeof(shaderSource) - 1, nullptr, nullptr, nullptr,
        "main", "cs_5_0", D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &bytecode, &errors);
    if (FAILED(hr)) {
        const std::string detail = errors
            ? std::string(static_cast<const char*>(errors->GetBufferPointer()), errors->GetBufferSize())
            : std::string("No compiler diagnostics were returned.");
        throw std::runtime_error("Could not compile the native SDR tone-map compute shader: " + detail);
    }

    D3D11_SHADER_RESOURCE_VIEW_DESC sourceViewDesc{};
    sourceViewDesc.Format = DXGI_FORMAT_R16G16B16A16_FLOAT;
    sourceViewDesc.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    sourceViewDesc.Texture2D.MipLevels = 1;
    ComPtr<ID3D11ShaderResourceView> sourceView;
    if (FAILED(device->CreateShaderResourceView(desktop, &sourceViewDesc, &sourceView)))
        throw std::runtime_error("Could not create the FP16 source view for SDR conversion.");

    D3D11_TEXTURE2D_DESC outputDesc{};
    outputDesc.Width = static_cast<UINT>(width); outputDesc.Height = static_cast<UINT>(height);
    outputDesc.MipLevels = 1; outputDesc.ArraySize = 1; outputDesc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    outputDesc.SampleDesc.Count = 1; outputDesc.Usage = D3D11_USAGE_DEFAULT;
    outputDesc.BindFlags = D3D11_BIND_UNORDERED_ACCESS;
    ComPtr<ID3D11Texture2D> outputTexture;
    if (FAILED(device->CreateTexture2D(&outputDesc, nullptr, &outputTexture)))
        throw std::runtime_error("Could not create the GPU SDR output texture.");
    ComPtr<ID3D11UnorderedAccessView> outputView;
    if (FAILED(device->CreateUnorderedAccessView(outputTexture.Get(), nullptr, &outputView)))
        throw std::runtime_error("Could not create the GPU SDR output view.");

    D3D11_BUFFER_DESC parameterDesc{};
    parameterDesc.ByteWidth = sizeof(Parameters); parameterDesc.Usage = D3D11_USAGE_DEFAULT;
    parameterDesc.BindFlags = D3D11_BIND_CONSTANT_BUFFER;
    ComPtr<ID3D11Buffer> parameterBuffer;
    if (FAILED(device->CreateBuffer(&parameterDesc, nullptr, &parameterBuffer)))
        throw std::runtime_error("Could not create the SDR tone-map parameter buffer.");
    context->UpdateSubresource(parameterBuffer.Get(), 0, nullptr, &parameters, 0, 0);

    ComPtr<ID3D11ComputeShader> shader;
    if (FAILED(device->CreateComputeShader(bytecode->GetBufferPointer(), bytecode->GetBufferSize(), nullptr, &shader)))
        throw std::runtime_error("Could not create the GPU SDR tone-map shader.");
    ID3D11ShaderResourceView* srvs[] = { sourceView.Get() };
    ID3D11UnorderedAccessView* uavs[] = { outputView.Get() };
    ID3D11Buffer* constants[] = { parameterBuffer.Get() };
    context->CSSetShader(shader.Get(), nullptr, 0);
    context->CSSetShaderResources(0, 1, srvs);
    context->CSSetUnorderedAccessViews(0, 1, uavs, nullptr);
    context->CSSetConstantBuffers(0, 1, constants);
    context->Dispatch((static_cast<UINT>(width) + 15) / 16, (static_cast<UINT>(height) + 15) / 16, 1);
    ID3D11ShaderResourceView* nullSrvs[] = { nullptr };
    ID3D11UnorderedAccessView* nullUavs[] = { nullptr };
    ID3D11Buffer* nullConstants[] = { nullptr };
    context->CSSetShaderResources(0, 1, nullSrvs);
    context->CSSetUnorderedAccessViews(0, 1, nullUavs, nullptr);
    context->CSSetConstantBuffers(0, 1, nullConstants);
    context->CSSetShader(nullptr, nullptr, 0);

    D3D11_TEXTURE2D_DESC stagingDesc = outputDesc;
    stagingDesc.Usage = D3D11_USAGE_STAGING; stagingDesc.BindFlags = 0;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    if (FAILED(device->CreateTexture2D(&stagingDesc, nullptr, &staging)))
        throw std::runtime_error("Could not create the GPU SDR output readback texture.");
    context->CopyResource(staging.Get(), outputTexture.Get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped)))
        throw std::runtime_error("Could not map the GPU SDR output.");
    rgba.resize(static_cast<size_t>(width) * height * 4);
    for (int y = 0; y < height; ++y)
        std::memcpy(rgba.data() + static_cast<size_t>(y) * width * 4,
            static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
            static_cast<size_t>(width) * 4);
    context->Unmap(staging.Get(), 0);
    return true;
}


bool ProcessGpuSdrCapture(ID3D11Device* device, ID3D11DeviceContext* context,
    ID3D11Texture2D* latestDesktop, const D3D11_TEXTURE2D_DESC& desktopDesc,
    int left, int top, int width, int height, float previewBrightness,
    std::vector<uint8_t>& rgba)
{
    if (left < 0 || top < 0 || width < 1 || height < 1
        || static_cast<uint64_t>(left) + width > desktopDesc.Width
        || static_cast<uint64_t>(top) + height > desktopDesc.Height)
        throw std::runtime_error("Selected SDR rectangle is outside the active DXGI desktop frame.");
    SdrHistogramResult histogram;
    if (!BuildGpuSdrHistogram(device, context, latestDesktop, desktopDesc,
        left, top, width, height, histogram))
        return false;
    const auto toneMap = CalculateSdrToneMapParameters(histogram, width, height, previewBrightness);
    return RenderGpuSdrToneMap(device, context, latestDesktop,
        left, top, width, height, toneMap, rgba);
}

void CompletePendingLoupeCapture(ID3D11Device* device, ID3D11DeviceContext* context,
    ID3D11Texture2D* latestDesktop, const D3D11_TEXTURE2D_DESC& desktopDesc)
{
    std::shared_ptr<LoupeCaptureRequest> request;
    {
        std::lock_guard<std::mutex> lock(g_loupeCaptureMutex);
        request = std::move(g_pendingLoupeCapture);
    }
    if (!request) return;
    try {
        if (request->left < 0 || request->top < 0 || request->width < 1 || request->height < 1
            || static_cast<uint64_t>(request->left) + request->width > desktopDesc.Width
            || static_cast<uint64_t>(request->top) + request->height > desktopDesc.Height)
            throw std::runtime_error("Selected rectangle is outside the active DXGI desktop frame.");
        if (request->sdrOutput) {
            if (desktopDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT)
                throw std::runtime_error("Native GPU SDR conversion currently requires an FP16 HDR desktop frame.");
            if (!ProcessGpuSdrCapture(device, context, latestDesktop, desktopDesc,
                request->left, request->top, request->width, request->height,
                request->previewBrightness, request->rgba))
                throw std::runtime_error("Native GPU SDR conversion is unavailable for this desktop format.");
        } else {
        D3D11_TEXTURE2D_DESC desc{};
        desc.Width = static_cast<UINT>(request->width); desc.Height = static_cast<UINT>(request->height);
        desc.MipLevels = 1; desc.ArraySize = 1; desc.Format = desktopDesc.Format;
        desc.SampleDesc.Count = 1; desc.Usage = D3D11_USAGE_STAGING; desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        ComPtr<ID3D11Texture2D> staging;
        if (FAILED(device->CreateTexture2D(&desc, nullptr, &staging)))
            throw std::runtime_error("Could not create the selected DXGI crop readback texture.");
        D3D11_BOX box{static_cast<UINT>(request->left), static_cast<UINT>(request->top), 0,
            static_cast<UINT>(request->left + request->width), static_cast<UINT>(request->top + request->height), 1};
        context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, latestDesktop, 0, &box);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        if (FAILED(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped)))
            throw std::runtime_error("DXGI selected crop readback Map failed.");
        request->pixels.resize(static_cast<size_t>(request->width) * request->height * 4);
        if (desktopDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT) {
            for (int y = 0; y < request->height; ++y)
                std::memcpy(request->pixels.data() + static_cast<size_t>(y) * request->width * 4,
                    static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                    static_cast<size_t>(request->width) * 8);
        } else if (desktopDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM
            || desktopDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB) {
            for (int y = 0; y < request->height; ++y) {
                const auto* row = static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
                for (int x = 0; x < request->width; ++x) {
                    const uint8_t* p = row + static_cast<size_t>(x) * 4;
                    const size_t out = (static_cast<size_t>(y) * request->width + x) * 4;
                    request->pixels[out] = FloatToHalf(SrgbToLinear(p[2]));
                    request->pixels[out + 1] = FloatToHalf(SrgbToLinear(p[1]));
                    request->pixels[out + 2] = FloatToHalf(SrgbToLinear(p[0]));
                    request->pixels[out + 3] = FloatToHalf(1.0f);
                }
            }
        } else {
            context->Unmap(staging.Get(), 0);
            throw std::runtime_error("Unsupported DXGI desktop texture format for selected crop.");
        }
        context->Unmap(staging.Get(), 0);
        }
    } catch (const std::exception& error) {
        std::lock_guard<std::mutex> lock(request->mutex);
        request->error = error.what();
    } catch (...) {
        std::lock_guard<std::mutex> lock(request->mutex);
        request->error = "Unexpected native error while reading the selected DXGI crop.";
    }
    {
        std::lock_guard<std::mutex> lock(request->mutex);
        request->done = true;
    }
    request->completed.notify_one();
}

void FailPendingLoupeCapture(const char* message)
{
    std::shared_ptr<LoupeCaptureRequest> request;
    {
        std::lock_guard<std::mutex> lock(g_loupeCaptureMutex);
        request = std::move(g_pendingLoupeCapture);
    }
    if (!request) return;
    {
        std::lock_guard<std::mutex> lock(request->mutex);
        request->error = message;
        request->done = true;
    }
    request->completed.notify_one();
}

void LoupeCallJs(napi_env env, napi_value callback, void*, void* data)
{
    std::unique_ptr<LoupeEvent> event(static_cast<LoupeEvent*>(data));
    if (!env || !callback || !event) return;
    napi_value value = nullptr, type = nullptr;
    g_napi_create_object(env, &value);
    const char* typeText = event->kind == LoupeEvent::Kind::Ready ? "ready"
        : event->kind == LoupeEvent::Kind::Frame ? "frame" : "error";
    g_napi_create_string_utf8(env, typeText, NAPI_AUTO_LENGTH, &type);
    g_napi_set_named_property(env, value, "type", type);
    if (event->kind == LoupeEvent::Kind::Frame) {
        napi_value sequence = nullptr, pixels = nullptr, width = nullptr, height = nullptr;
        napi_value cursorX = nullptr, cursorY = nullptr, cropLeft = nullptr, cropTop = nullptr;
        void* copied = nullptr;
        g_napi_create_uint32(env, event->sequence, &sequence);
        g_napi_create_int32(env, 268, &width);
        g_napi_create_int32(env, 268, &height);
        g_napi_create_buffer_copy(env, event->pixels.size() * sizeof(uint16_t), event->pixels.data(), &copied, &pixels);
        g_napi_set_named_property(env, value, "sequence", sequence);
        g_napi_set_named_property(env, value, "width", width);
        g_napi_set_named_property(env, value, "height", height);
        g_napi_set_named_property(env, value, "pixels", pixels);
        g_napi_create_int32(env, event->cursorX, &cursorX);
        g_napi_create_int32(env, event->cursorY, &cursorY);
        g_napi_create_int32(env, event->cropLeft, &cropLeft);
        g_napi_create_int32(env, event->cropTop, &cropTop);
        g_napi_set_named_property(env, value, "cursorX", cursorX);
        g_napi_set_named_property(env, value, "cursorY", cursorY);
        g_napi_set_named_property(env, value, "cropLeft", cropLeft);
        g_napi_set_named_property(env, value, "cropTop", cropTop);
    } else if (event->kind == LoupeEvent::Kind::Error) {
        napi_value message = nullptr;
        g_napi_create_string_utf8(env, event->error.c_str(), event->error.size(), &message);
        g_napi_set_named_property(env, value, "message", message);
    }
    napi_value global = nullptr, ignored = nullptr;
    g_napi_get_global(env, &global);
    g_napi_call_function(env, global, callback, 1, &value, &ignored);
}

void SendLoupeEvent(LoupeContext* context, LoupeEvent* event)
{
    if (g_napi_call_threadsafe_function(context->tsfn, event, napi_tsfn_nonblocking) != napi_ok)
        delete event;
}

void RunLoupeWorker(std::wstring deviceName, LoupeContext* callbackContext)
{
    const HRESULT comHr = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    const bool uninitializeCom = SUCCEEDED(comHr);
    try {
        ComPtr<IDXGIFactory1> factory;
        HRESULT hr = CreateDXGIFactory1(IID_PPV_ARGS(&factory));
        if (FAILED(hr)) throw std::runtime_error("CreateDXGIFactory1 failed.");
        ComPtr<IDXGIAdapter1> adapter;
        ComPtr<IDXGIOutput> output;
        DXGI_OUTPUT_DESC outputDesc{};
        for (UINT ai = 0; !output; ++ai) {
            ComPtr<IDXGIAdapter1> candidateAdapter;
            hr = factory->EnumAdapters1(ai, &candidateAdapter);
            if (hr == DXGI_ERROR_NOT_FOUND) break;
            if (FAILED(hr)) throw std::runtime_error("DXGI adapter enumeration failed.");
            for (UINT oi = 0; ; ++oi) {
                ComPtr<IDXGIOutput> candidateOutput;
                hr = candidateAdapter->EnumOutputs(oi, &candidateOutput);
                if (hr == DXGI_ERROR_NOT_FOUND) break;
                if (FAILED(hr)) throw std::runtime_error("DXGI output enumeration failed.");
                DXGI_OUTPUT_DESC desc{};
                if (SUCCEEDED(candidateOutput->GetDesc(&desc)) && desc.AttachedToDesktop && deviceName == desc.DeviceName) {
                    adapter = candidateAdapter; output = candidateOutput; outputDesc = desc; break;
                }
            }
        }
        if (!output) throw std::runtime_error("Requested DXGI output is not attached to the desktop.");
        ComPtr<ID3D11Device> device;
        ComPtr<ID3D11DeviceContext> context;
        D3D_FEATURE_LEVEL featureLevel{};
        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        hr = D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            levels, ARRAYSIZE(levels), D3D11_SDK_VERSION, &device, &featureLevel, &context);
        if (hr == E_INVALIDARG)
            hr = D3D11CreateDevice(adapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                levels + 1, 1, D3D11_SDK_VERSION, &device, &featureLevel, &context);
        if (FAILED(hr)) throw std::runtime_error("D3D11CreateDevice failed.");
        ComPtr<IDXGIOutput5> output5;
        if (FAILED(output.As(&output5))) throw std::runtime_error("IDXGIOutput5 is unavailable.");
        ComPtr<IDXGIOutputDuplication> duplication;
        const DXGI_FORMAT formats[] = { DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM };
        hr = output5->DuplicateOutput1(device.Get(), 0, ARRAYSIZE(formats), formats, &duplication);
        if (FAILED(hr)) {
            ComPtr<IDXGIOutput1> output1;
            if (FAILED(output.As(&output1)) || FAILED(output1->DuplicateOutput(device.Get(), &duplication)))
                throw std::runtime_error("DXGI Desktop Duplication initialization failed.");
        }

        ComPtr<IDXGIResource> initialResource;
        DXGI_OUTDUPL_FRAME_INFO initialInfo{};
        const ULONGLONG initialDeadline = GetTickCount64() + 5000;
        for (;;) {
            hr = duplication->AcquireNextFrame(100, &initialInfo, &initialResource);
            if (hr == DXGI_ERROR_WAIT_TIMEOUT) {
                if (GetTickCount64() >= initialDeadline)
                    throw std::runtime_error("No initial desktop image frame arrived within 5 seconds.");
                continue;
            }
            if (FAILED(hr)) throw std::runtime_error("AcquireNextFrame failed while starting the loupe.");
            if (initialInfo.LastPresentTime.QuadPart != 0) break;
            duplication->ReleaseFrame();
            initialResource.Reset();
            if (GetTickCount64() >= initialDeadline)
                throw std::runtime_error("DXGI supplied only pointer updates; no initial desktop image frame arrived within 5 seconds.");
        }
        ComPtr<ID3D11Texture2D> initialTexture;
        if (FAILED(initialResource.As(&initialTexture))) {
            duplication->ReleaseFrame();
            throw std::runtime_error("Initial desktop frame is not a D3D11 texture.");
        }
        D3D11_TEXTURE2D_DESC desktopDesc{};
        initialTexture->GetDesc(&desktopDesc);
        if (desktopDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT
            && desktopDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
            && desktopDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB) {
            duplication->ReleaseFrame();
            throw std::runtime_error("DXGI loupe received an unsupported desktop format.");
        }
        // Keep the most recent valid desktop image. Pointer-only duplication frames
        // do not contain a new desktop image and must never replace this cache.
        D3D11_TEXTURE2D_DESC cachedDesc = desktopDesc;
        cachedDesc.Usage = D3D11_USAGE_DEFAULT;
        cachedDesc.CPUAccessFlags = 0;
        // The persistent desktop copy is also the source for the native SDR
        // compute pipeline. Keep it shader-readable without creating another
        // capture device, duplication session, or full-frame readback.
        cachedDesc.BindFlags = D3D11_BIND_SHADER_RESOURCE;
        cachedDesc.MiscFlags = 0;
        ComPtr<ID3D11Texture2D> latestDesktop;
        if (FAILED(device->CreateTexture2D(&cachedDesc, nullptr, &latestDesktop))) {
            duplication->ReleaseFrame();
            throw std::runtime_error("Could not create the cached DXGI desktop texture.");
        }
        context->CopyResource(latestDesktop.Get(), initialTexture.Get());

        constexpr UINT cropSize = 268;
        constexpr size_t pixelCount = static_cast<size_t>(cropSize) * cropSize * 4;
        D3D11_TEXTURE2D_DESC stagingDesc{};
        stagingDesc.Width = cropSize; stagingDesc.Height = cropSize;
        stagingDesc.MipLevels = 1; stagingDesc.ArraySize = 1;
        stagingDesc.Format = desktopDesc.Format; stagingDesc.SampleDesc.Count = 1;
        stagingDesc.Usage = D3D11_USAGE_STAGING; stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
        D3D11_QUERY_DESC queryDesc{}; queryDesc.Query = D3D11_QUERY_EVENT;
        std::array<LoupeSlot, 3> slots;
        for (auto& slot : slots) {
            if (FAILED(device->CreateTexture2D(&stagingDesc, nullptr, &slot.staging))
                || FAILED(device->CreateQuery(&queryDesc, &slot.ready))) {
                duplication->ReleaseFrame();
                throw std::runtime_error("Could not create asynchronous loupe readback slots.");
            }
        }
        uint32_t sequence = 0;
        size_t nextSlot = 0;
        POINT previousCursor{};
        bool haveCursor = false;
        auto submitCrop = [&](ID3D11Texture2D* desktop, const POINT& cursor) {
            if (cursor.x < outputDesc.DesktopCoordinates.left || cursor.x >= outputDesc.DesktopCoordinates.right
                || cursor.y < outputDesc.DesktopCoordinates.top || cursor.y >= outputDesc.DesktopCoordinates.bottom) return;
            size_t selected = slots.size();
            for (size_t offset = 0; offset < slots.size(); ++offset) {
                const size_t index = (nextSlot + offset) % slots.size();
                if (!slots[index].pending) { selected = index; break; }
            }
            if (selected == slots.size()) return;
            auto& slot = slots[selected];
            const LONG centerX = cursor.x - outputDesc.DesktopCoordinates.left;
            const LONG centerY = cursor.y - outputDesc.DesktopCoordinates.top;
            const LONG requestedLeft = centerX - static_cast<LONG>(cropSize / 2);
            const LONG requestedTop = centerY - static_cast<LONG>(cropSize / 2);
            const LONG sourceLeft = std::max<LONG>(0, requestedLeft);
            const LONG sourceTop = std::max<LONG>(0, requestedTop);
            const LONG sourceRight = std::min<LONG>(static_cast<LONG>(desktopDesc.Width), requestedLeft + cropSize);
            const LONG sourceBottom = std::min<LONG>(static_cast<LONG>(desktopDesc.Height), requestedTop + cropSize);
            if (sourceRight <= sourceLeft || sourceBottom <= sourceTop) return;
            slot.validWidth = static_cast<UINT>(sourceRight - sourceLeft);
            slot.validHeight = static_cast<UINT>(sourceBottom - sourceTop);
            slot.destinationLeft = static_cast<UINT>(sourceLeft - requestedLeft);
            slot.destinationTop = static_cast<UINT>(sourceTop - requestedTop);
            D3D11_BOX box{ static_cast<UINT>(sourceLeft), static_cast<UINT>(sourceTop), 0,
                static_cast<UINT>(sourceRight), static_cast<UINT>(sourceBottom), 1 };
            context->CopySubresourceRegion(slot.staging.Get(), 0, slot.destinationLeft, slot.destinationTop, 0, desktop, 0, &box);
            context->End(slot.ready.Get());
            slot.sequence = ++sequence;
            slot.cursorX = cursor.x; slot.cursorY = cursor.y;
            slot.cropLeft = requestedLeft; slot.cropTop = requestedTop;
            slot.pending = true;
            nextSlot = (selected + 1) % slots.size();
        };
        auto collectFrames = [&]() {
            std::unique_ptr<LoupeEvent> latest;
            for (auto& slot : slots) {
                if (!slot.pending) continue;
                const HRESULT ready = context->GetData(slot.ready.Get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH);
                if (ready == S_FALSE) continue;
                if (FAILED(ready)) throw std::runtime_error("Could not poll DXGI loupe readback.");
                D3D11_MAPPED_SUBRESOURCE mapped{};
                const HRESULT mapHr = context->Map(slot.staging.Get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &mapped);
                if (mapHr == DXGI_ERROR_WAS_STILL_DRAWING) continue;
                if (FAILED(mapHr)) throw std::runtime_error("Could not map completed DXGI loupe crop.");
                auto event = std::make_unique<LoupeEvent>();
                event->kind = LoupeEvent::Kind::Frame;
                event->sequence = slot.sequence;
                event->cursorX = slot.cursorX; event->cursorY = slot.cursorY;
                event->cropLeft = slot.cropLeft; event->cropTop = slot.cropTop;
                event->pixels.assign(pixelCount, 0);
                const size_t sourceBpp = desktopDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ? 8 : 4;
                for (UINT row = 0; row < slot.validHeight; ++row) {
                    const auto* sourceRow = static_cast<const uint8_t*>(mapped.pData)
                        + static_cast<size_t>(slot.destinationTop + row) * mapped.RowPitch
                        + static_cast<size_t>(slot.destinationLeft) * sourceBpp;
                    auto* target = event->pixels.data()
                        + (static_cast<size_t>(slot.destinationTop + row) * cropSize + slot.destinationLeft) * 4;
                    if (sourceBpp == 8) std::memcpy(target, sourceRow, static_cast<size_t>(slot.validWidth) * 8);
                    else for (UINT x = 0; x < slot.validWidth; ++x) {
                        const uint8_t* p = sourceRow + static_cast<size_t>(x) * 4;
                        target[x * 4] = FloatToHalf(SrgbToLinear(p[2]));
                        target[x * 4 + 1] = FloatToHalf(SrgbToLinear(p[1]));
                        target[x * 4 + 2] = FloatToHalf(SrgbToLinear(p[0]));
                        target[x * 4 + 3] = FloatToHalf(1.0f);
                    }
                }
                context->Unmap(slot.staging.Get(), 0);
                slot.pending = false;
                if (!latest || event->sequence > latest->sequence) latest = std::move(event);
            }
            if (latest) SendLoupeEvent(callbackContext, latest.release());
        };

        POINT cursor{};
        if (!GetCursorPos(&cursor)) { duplication->ReleaseFrame(); throw std::runtime_error("GetCursorPos failed while starting the loupe."); }
        submitCrop(latestDesktop.Get(), cursor);
        previousCursor = cursor; haveCursor = true;
        duplication->ReleaseFrame();
        SendLoupeEvent(callbackContext, new LoupeEvent{LoupeEvent::Kind::Ready});

        while (!g_loupeStop.load(std::memory_order_relaxed)) {
            collectFrames();
            CompletePendingLoupeCapture(device.Get(), context.Get(), latestDesktop.Get(), desktopDesc);
            ComPtr<IDXGIResource> frameResource;
            DXGI_OUTDUPL_FRAME_INFO frameInfo{};
            const HRESULT acquireHr = duplication->AcquireNextFrame(8, &frameInfo, &frameResource);
            if (acquireHr == DXGI_ERROR_WAIT_TIMEOUT) {
                CompletePendingLoupeCapture(device.Get(), context.Get(), latestDesktop.Get(), desktopDesc);
                continue;
            }
            if (FAILED(acquireHr)) throw std::runtime_error("AcquireNextFrame failed in DXGI loupe session.");
            const bool desktopUpdated = frameInfo.LastPresentTime.QuadPart != 0;
            if (desktopUpdated) {
                ComPtr<ID3D11Texture2D> desktop;
                if (SUCCEEDED(frameResource.As(&desktop)))
                    context->CopyResource(latestDesktop.Get(), desktop.Get());
            }
            POINT currentCursor{};
            if (GetCursorPos(&currentCursor)) {
                const bool cursorMoved = !haveCursor
                    || currentCursor.x != previousCursor.x || currentCursor.y != previousCursor.y;
                if (desktopUpdated || cursorMoved)
                    submitCrop(latestDesktop.Get(), currentCursor);
                previousCursor = currentCursor; haveCursor = true;
            }
            duplication->ReleaseFrame();
            CompletePendingLoupeCapture(device.Get(), context.Get(), latestDesktop.Get(), desktopDesc);
        }
    } catch (const std::exception& e) {
        auto* event = new LoupeEvent(); event->kind = LoupeEvent::Kind::Error; event->error = e.what();
        SendLoupeEvent(callbackContext, event);
    } catch (...) {
        auto* event = new LoupeEvent(); event->kind = LoupeEvent::Kind::Error;
        event->error = "Unexpected native error in DXGI loupe session."; SendLoupeEvent(callbackContext, event);
    }
    g_loupeRunning.store(false, std::memory_order_relaxed);
    FailPendingLoupeCapture("The native DXGI loupe session ended before the selected crop was captured.");
    if (uninitializeCom) CoUninitialize();
    g_napi_release_threadsafe_function(callbackContext->tsfn, napi_tsfn_release);
    delete callbackContext;
}

void ExecuteLoupeCapture(napi_env, void* data)
{
    auto* task = static_cast<LoupeCaptureWork*>(data);
    auto request = task->request;
    if (!request) { task->error = "DXGI loupe crop request was not initialized."; return; }
    {
        std::lock_guard<std::mutex> lock(g_loupeCaptureMutex);
        if (!g_loupeRunning.load(std::memory_order_relaxed)) {
            task->error = "The native DXGI loupe session is not running."; return;
        }
        if (g_pendingLoupeCapture) { task->error = "A selected DXGI crop is already pending."; return; }
        g_pendingLoupeCapture = request;
    }
    std::unique_lock<std::mutex> lock(request->mutex);
    if (!request->completed.wait_for(lock, std::chrono::seconds(5), [&] { return request->done; })) {
        task->error = "The active DXGI loupe did not complete the selected crop within 5 seconds.";
        lock.unlock();
        std::lock_guard<std::mutex> pendingLock(g_loupeCaptureMutex);
        if (g_pendingLoupeCapture == request) g_pendingLoupeCapture.reset();
    } else if (!request->error.empty()) task->error = request->error;
}

void CompleteLoupeCapture(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<LoupeCaptureWork*>(data);
    const std::string errorText = status != napi_ok ? "DXGI loupe crop request was cancelled."
        : !task->error.empty() ? task->error
        : task->request ? task->request->error : "DXGI loupe crop returned no frame.";
    if (!errorText.empty()) {
        napi_value message = nullptr, error = nullptr;
        g_napi_create_string_utf8(env, errorText.c_str(), errorText.size(), &message);
        g_napi_create_error(env, nullptr, message, &error);
        g_napi_reject_deferred(env, task->deferred, error);
    } else {
        const auto& request = *task->request;
        napi_value result = nullptr, pixels = nullptr, width = nullptr, height = nullptr, format = nullptr;
        void* copied = nullptr;
        g_napi_create_object(env, &result);
        const void* data = request.sdrOutput
            ? static_cast<const void*>(request.rgba.data())
            : static_cast<const void*>(request.pixels.data());
        const size_t byteLength = request.sdrOutput
            ? request.rgba.size() : request.pixels.size() * sizeof(uint16_t);
        g_napi_create_buffer_copy(env, byteLength, data, &copied, &pixels);
        g_napi_create_int32(env, request.width, &width);
        g_napi_create_int32(env, request.height, &height);
        g_napi_create_string_utf8(env, request.sdrOutput ? "bgra8" : "rgba16f", NAPI_AUTO_LENGTH, &format);
        g_napi_set_named_property(env, result, "width", width);
        g_napi_set_named_property(env, result, "height", height);
        g_napi_set_named_property(env, result, "pixels", pixels);
        g_napi_set_named_property(env, result, "format", format);
        g_napi_resolve_deferred(env, task->deferred, result);
    }
    g_napi_delete_async_work(env, task->work);
    delete task;
}

napi_value CaptureLoupeRegion(napi_env env, napi_callback_info info)
{
    size_t argc = 4; napi_value argv[4]{};
    if (g_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 4) {
        g_napi_throw_type_error(env, nullptr, "captureLoupeRegion expects left, top, width and height."); return nullptr;
    }
    int32_t values[4]{};
    for (size_t i = 0; i < 4; ++i) {
        if (g_napi_get_value_int32(env, argv[i], &values[i]) != napi_ok) {
            g_napi_throw_type_error(env, nullptr, "DXGI loupe crop coordinates must be integers."); return nullptr;
        }
    }
    if (values[0] < 0 || values[1] < 0 || values[2] < 1 || values[3] < 1
        || values[2] > 65535 || values[3] > 65535) {
        g_napi_throw_range_error(env, nullptr, "DXGI loupe crop dimensions are out of range."); return nullptr;
    }
    auto* task = new LoupeCaptureWork();
    task->request = std::make_shared<LoupeCaptureRequest>();
    task->request->left = values[0]; task->request->top = values[1];
    task->request->width = values[2]; task->request->height = values[3];
    napi_value promise = nullptr, resourceName = nullptr;
    if (g_napi_create_promise(env, &task->deferred, &promise) != napi_ok) { delete task; return nullptr; }
    g_napi_create_string_utf8(env, "DXGI persistent loupe crop", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_async_work(env, nullptr, resourceName, ExecuteLoupeCapture,
            CompleteLoupeCapture, task, &task->work) != napi_ok
        || g_napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) g_napi_delete_async_work(env, task->work);
        delete task; g_napi_throw_error(env, nullptr, "Could not queue DXGI loupe crop."); return nullptr;
    }
    return promise;
}


napi_value CaptureLoupeRegionSdr(napi_env env, napi_callback_info info)
{
    size_t argc = 4; napi_value argv[4]{};
    if (g_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 4) {
        g_napi_throw_type_error(env, nullptr, "captureLoupeRegionSdr expects left, top, width and height."); return nullptr;
    }
    int32_t values[4]{};
    for (size_t i = 0; i < 4; ++i) {
        if (g_napi_get_value_int32(env, argv[i], &values[i]) != napi_ok) {
            g_napi_throw_type_error(env, nullptr, "DXGI SDR crop coordinates must be integers."); return nullptr;
        }
    }
    if (values[0] < 0 || values[1] < 0 || values[2] < 1 || values[3] < 1
        || values[2] > 65535 || values[3] > 65535) {
        g_napi_throw_range_error(env, nullptr, "DXGI SDR crop dimensions are out of range."); return nullptr;
    }
    auto* task = new LoupeCaptureWork();
    task->request = std::make_shared<LoupeCaptureRequest>();
    task->request->left = values[0]; task->request->top = values[1];
    task->request->width = values[2]; task->request->height = values[3];
    task->request->sdrOutput = true;
    task->request->previewBrightness = 1.0f;
    napi_value promise = nullptr, resourceName = nullptr;
    if (g_napi_create_promise(env, &task->deferred, &promise) != napi_ok) { delete task; return nullptr; }
    g_napi_create_string_utf8(env, "DXGI persistent loupe SDR crop", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_async_work(env, nullptr, resourceName, ExecuteLoupeCapture,
            CompleteLoupeCapture, task, &task->work) != napi_ok
        || g_napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) g_napi_delete_async_work(env, task->work);
        delete task; g_napi_throw_error(env, nullptr, "Could not queue DXGI loupe SDR crop."); return nullptr;
    }
    return promise;
}

napi_value StartLoupe(napi_env env, napi_callback_info info)
{
    size_t argc = 2; napi_value argv[2]{};
    if (g_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 2) {
        g_napi_throw_type_error(env, nullptr, "startLoupe expects deviceName and callback."); return nullptr;
    }
    napi_valuetype callbackType{};
    if (g_napi_typeof(env, argv[1], &callbackType) != napi_ok || callbackType != napi_function) {
        g_napi_throw_type_error(env, nullptr, "startLoupe callback must be a function."); return nullptr;
    }
    size_t length = 0;
    if (g_napi_get_value_string_utf16(env, argv[0], nullptr, 0, &length) != napi_ok) {
        g_napi_throw_type_error(env, nullptr, "deviceName must be a string."); return nullptr;
    }
    std::u16string utf16(length + 1, u'\0');
    g_napi_get_value_string_utf16(env, argv[0], reinterpret_cast<char16_t*>(utf16.data()), utf16.size(), &length);
    std::wstring deviceName(reinterpret_cast<const wchar_t*>(utf16.data()), length);
    std::lock_guard<std::mutex> lock(g_loupeMutex);
    if (g_loupeThread.joinable()) { g_loupeStop.store(true, std::memory_order_relaxed); g_loupeThread.join(); }
    g_loupeRunning = false;
    auto* callbackContext = new LoupeContext();
    napi_value resourceName = nullptr;
    g_napi_create_string_utf8(env, "DXGI native loupe", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_threadsafe_function(env, argv[1], nullptr, resourceName, 2, 1,
        nullptr, nullptr, nullptr, LoupeCallJs, &callbackContext->tsfn) != napi_ok) {
        delete callbackContext; g_napi_throw_error(env, nullptr, "Could not create DXGI loupe callback."); return nullptr;
    }
    g_loupeStop.store(false, std::memory_order_relaxed);
    // Publish the running state before the worker can fail and clear it. Setting
    // this after std::thread construction races with a fast worker startup error:
    // the worker could store false first, then this thread overwrite it with true.
    g_loupeRunning.store(true, std::memory_order_release);
    try { g_loupeThread = std::thread(RunLoupeWorker, std::move(deviceName), callbackContext); }
    catch (...) {
        g_loupeRunning.store(false, std::memory_order_release);
        g_napi_release_threadsafe_function(callbackContext->tsfn, napi_tsfn_abort);
        delete callbackContext; g_napi_throw_error(env, nullptr, "Could not start DXGI loupe worker thread."); return nullptr;
    }
    napi_value started = nullptr; g_napi_get_boolean(env, true, &started); return started;
}

napi_value StopLoupe(napi_env env, napi_callback_info)
{
    g_loupeStop.store(true, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(g_loupeMutex);
    if (g_loupeThread.joinable()) g_loupeThread.join();
    g_loupeRunning = false;
    napi_value stopped = nullptr; g_napi_get_boolean(env, true, &stopped); return stopped;
}


struct JxrEncodeWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::vector<std::uint8_t> pixels;
    std::wstring outputPath;
    std::uint32_t width = 0;
    std::uint32_t height = 0;
    float quality = 1.0f;
    std::string error;
};

std::string HResultMessage(const char* operation, HRESULT hr)
{
    char buffer[32]{};
    sprintf_s(buffer, "0x%08lX", static_cast<unsigned long>(hr));
    return std::string(operation) + " failed (HRESULT " + buffer + ").";
}

void ExecuteJxrEncode(napi_env, void* data)
{
    auto* task = static_cast<JxrEncodeWork*>(data);
    bool comInitialized = false;
    try {
        const HRESULT comResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
        if (FAILED(comResult)) throw std::runtime_error(HResultMessage("CoInitializeEx", comResult));
        comInitialized = true;

        ComPtr<IWICImagingFactory> factory;
        HRESULT hr = CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
            IID_PPV_ARGS(&factory));
        if (FAILED(hr)) throw std::runtime_error(HResultMessage("CoCreateInstance(WICImagingFactory)", hr));

        // Reserve the destination atomically. WIC then opens the newly-created file;
        // an existing capture is never silently overwritten.
        HANDLE output = CreateFileW(task->outputPath.c_str(), GENERIC_WRITE, 0, nullptr,
            CREATE_NEW, FILE_ATTRIBUTE_NORMAL, nullptr);
        if (output == INVALID_HANDLE_VALUE) {
            const DWORD error = GetLastError();
            throw std::runtime_error("Could not create JPEG XR output file (Win32 error "
                + std::to_string(error) + ").");
        }
        CloseHandle(output);

        bool committed = false;
        try {
            ComPtr<IWICStream> stream;
            hr = factory->CreateStream(&stream);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICImagingFactory::CreateStream", hr));
            hr = stream->InitializeFromFilename(task->outputPath.c_str(), GENERIC_WRITE);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICStream::InitializeFromFilename", hr));

            ComPtr<IWICBitmapEncoder> encoder;
            hr = factory->CreateEncoder(GUID_ContainerFormatWmp, nullptr, &encoder);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("CreateEncoder(JPEG XR)", hr));
            hr = encoder->Initialize(stream.Get(), WICBitmapEncoderNoCache);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapEncoder::Initialize", hr));

            ComPtr<IWICBitmapFrameEncode> frame;
            ComPtr<IPropertyBag2> options;
            hr = encoder->CreateNewFrame(&frame, &options);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("CreateNewFrame", hr));

            PROPBAG2 qualityProperty{};
            qualityProperty.pstrName = const_cast<LPOLESTR>(L"ImageQuality");
            VARIANT qualityValue;
            VariantInit(&qualityValue);
            qualityValue.vt = VT_R4;
            qualityValue.fltVal = task->quality;
            const HRESULT qualityResult = options->Write(1, &qualityProperty, &qualityValue);
            VariantClear(&qualityValue);
            if (FAILED(qualityResult)) throw std::runtime_error(HResultMessage("IPropertyBag2::Write(ImageQuality)", qualityResult));

            hr = frame->Initialize(options.Get());
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapFrameEncode::Initialize", hr));
            hr = frame->SetSize(task->width, task->height);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapFrameEncode::SetSize", hr));

            WICPixelFormatGUID pixelFormat = GUID_WICPixelFormat64bppRGBAHalf;
            hr = frame->SetPixelFormat(&pixelFormat);
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("SetPixelFormat(64bppRGBAHalf)", hr));
            if (!IsEqualGUID(pixelFormat, GUID_WICPixelFormat64bppRGBAHalf))
                throw std::runtime_error("WIC substituted the requested 64bppRGBAHalf pixel format.");

            const std::uint64_t stride = static_cast<std::uint64_t>(task->width) * 8u;
            const std::uint64_t byteLength = stride * task->height;
            hr = frame->WritePixels(task->height, static_cast<UINT>(stride),
                static_cast<UINT>(byteLength), task->pixels.data());
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapFrameEncode::WritePixels", hr));
            hr = frame->Commit();
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapFrameEncode::Commit", hr));
            hr = encoder->Commit();
            if (FAILED(hr)) throw std::runtime_error(HResultMessage("IWICBitmapEncoder::Commit", hr));
            committed = true;
        } catch (...) {
            DeleteFileW(task->outputPath.c_str());
            throw;
        }
        if (!committed) DeleteFileW(task->outputPath.c_str());
    } catch (const std::exception& error) {
        task->error = error.what();
    } catch (...) {
        task->error = "Unexpected native error while encoding JPEG XR.";
    }
    if (comInitialized) CoUninitialize();
}

void CompleteJxrEncode(napi_env env, napi_status status, void* data)
{
    auto* task = static_cast<JxrEncodeWork*>(data);
    if (status != napi_ok || !task->error.empty()) {
        const std::string messageText = task->error.empty()
            ? "JPEG XR encoding was cancelled." : task->error;
        napi_value message = nullptr, error = nullptr;
        g_napi_create_string_utf8(env, messageText.c_str(), messageText.size(), &message);
        g_napi_create_error(env, nullptr, message, &error);
        g_napi_reject_deferred(env, task->deferred, error);
    } else {
        napi_value result = nullptr;
        g_napi_get_boolean(env, true, &result);
        g_napi_resolve_deferred(env, task->deferred, result);
    }
    g_napi_delete_async_work(env, task->work);
    delete task;
}

napi_value EncodeJxr(napi_env env, napi_callback_info info)
{
    size_t argc = 5;
    napi_value argv[5]{};
    if (g_napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 5) {
        g_napi_throw_type_error(env, nullptr, "encodeJxr expects pixels, width, height, quality and outputPath.");
        return nullptr;
    }

    void* bufferData = nullptr;
    size_t bufferLength = 0;
    if (g_napi_get_buffer_info(env, argv[0], &bufferData, &bufferLength) != napi_ok || !bufferData) {
        g_napi_throw_type_error(env, nullptr, "encodeJxr pixels must be a Node.js Buffer.");
        return nullptr;
    }

    std::int32_t values[3]{};
    for (size_t i = 0; i < 3; ++i) {
        if (g_napi_get_value_int32(env, argv[i + 1], &values[i]) != napi_ok) {
            g_napi_throw_type_error(env, nullptr, "JPEG XR width, height and quality must be integers.");
            return nullptr;
        }
    }
    if (values[0] < 1 || values[1] < 1 || values[2] < 0 || values[2] > 100) {
        g_napi_throw_range_error(env, nullptr, "JPEG XR dimensions must be positive and quality must be between 0 and 100.");
        return nullptr;
    }

    const std::uint64_t width = static_cast<std::uint64_t>(values[0]);
    const std::uint64_t height = static_cast<std::uint64_t>(values[1]);
    if (width > std::numeric_limits<UINT>::max() / 8u) {
        g_napi_throw_range_error(env, nullptr, "JPEG XR row stride exceeds WIC limits.");
        return nullptr;
    }
    const std::uint64_t stride = width * 8u;
    if (height > std::numeric_limits<UINT>::max() / stride) {
        g_napi_throw_range_error(env, nullptr, "JPEG XR image byte length exceeds WIC limits.");
        return nullptr;
    }
    const std::uint64_t expectedBytes = stride * height;
    if (expectedBytes != bufferLength) {
        g_napi_throw_range_error(env, nullptr, "JPEG XR buffer length must equal width * height * 8 and fit WIC limits.");
        return nullptr;
    }

    size_t pathLength = 0;
    if (g_napi_get_value_string_utf16(env, argv[4], nullptr, 0, &pathLength) != napi_ok || pathLength == 0) {
        g_napi_throw_type_error(env, nullptr, "JPEG XR outputPath must be a non-empty string.");
        return nullptr;
    }
    std::u16string pathUtf16(pathLength + 1, u'\0');
    if (g_napi_get_value_string_utf16(env, argv[4],
        reinterpret_cast<char16_t*>(pathUtf16.data()), pathUtf16.size(), &pathLength) != napi_ok) {
        g_napi_throw_type_error(env, nullptr, "Could not read JPEG XR outputPath.");
        return nullptr;
    }

    JxrEncodeWork* task = nullptr;
    try {
        task = new JxrEncodeWork();
        task->pixels.resize(bufferLength);
        std::memcpy(task->pixels.data(), bufferData, bufferLength);
        task->width = static_cast<std::uint32_t>(values[0]);
        task->height = static_cast<std::uint32_t>(values[1]);
        task->quality = static_cast<float>(values[2]) / 100.0f;
        task->outputPath.assign(reinterpret_cast<const wchar_t*>(pathUtf16.data()), pathLength);

        // Desktop captures are opaque. Force alpha to 1.0 without modifying FP16 RGB.
        auto* halfPixels = reinterpret_cast<std::uint16_t*>(task->pixels.data());
        const std::uint64_t pixelCount = static_cast<std::uint64_t>(task->width) * task->height;
        for (std::uint64_t pixel = 0; pixel < pixelCount; ++pixel)
            halfPixels[pixel * 4u + 3u] = 0x3c00u;
    } catch (...) {
        delete task;
        g_napi_throw_error(env, nullptr, "Could not allocate or prepare the JPEG XR input buffer.");
        return nullptr;
    }

    napi_value promise = nullptr, resourceName = nullptr;
    if (g_napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
        delete task;
        g_napi_throw_error(env, nullptr, "Could not create JPEG XR encoding promise.");
        return nullptr;
    }
    g_napi_create_string_utf8(env, "WIC JPEG XR encoding", NAPI_AUTO_LENGTH, &resourceName);
    if (g_napi_create_async_work(env, nullptr, resourceName, ExecuteJxrEncode,
        CompleteJxrEncode, task, &task->work) != napi_ok
        || g_napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) g_napi_delete_async_work(env, task->work);
        delete task;
        g_napi_throw_error(env, nullptr, "Could not queue WIC JPEG XR encoding.");
        return nullptr;
    }
    return promise;
}

napi_value GetApiVersion(napi_env env, napi_callback_info)
{
    uint32_t version = 0;
    if (g_napi_get_version(env, &version) != napi_ok) return nullptr;
    napi_value result = nullptr;
    if (g_napi_create_uint32(env, version, &result) != napi_ok) return nullptr;
    return result;
}

napi_value Initialize(napi_env env, napi_value exports)
{
    if (!ResolveNodeApi()) return nullptr;
    napi_property_descriptor properties[] = {
        { "encodeJxr", nullptr, EncodeJxr, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "getApiVersion", nullptr, GetApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "enumerateOutputs", nullptr, EnumerateOutputs, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "captureRegion", nullptr, CaptureRegion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "captureLoupeRegion", nullptr, CaptureLoupeRegion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "captureLoupeRegionSdr", nullptr, CaptureLoupeRegionSdr, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "startLoupe", nullptr, StartLoupe, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "stopLoupe", nullptr, StopLoupe, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (g_napi_define_properties(env, exports, 8, properties) != napi_ok) return nullptr;
    return exports;
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
