#define NAPI_VERSION 8
#include <node_api.h>

#include <windows.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#include <string>
#include <vector>
#include <cstring>
#include <cmath>
#include <stdexcept>

using Microsoft::WRL::ComPtr;

namespace {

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
    if (napi_create_string_utf16(env,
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
        napi_create_string_utf8(env, error.c_str(), error.size(), &message);
        napi_value exception = nullptr;
        napi_create_error(env, nullptr, message, &exception);
        napi_reject_deferred(env, task->deferred, exception);
    } else if (napi_create_array_with_length(env, task->outputs.size(), &result) == napi_ok) {
        for (size_t i = 0; i < task->outputs.size(); ++i) {
            const auto& output = task->outputs[i];
            napi_value item = nullptr;
            napi_create_object(env, &item);
            napi_set_named_property(env, item, "deviceName", MakeString(env, output.deviceName));
            napi_set_named_property(env, item, "left", [&] { napi_value v; napi_create_int32(env, output.left, &v); return v; }());
            napi_set_named_property(env, item, "top", [&] { napi_value v; napi_create_int32(env, output.top, &v); return v; }());
            napi_set_named_property(env, item, "right", [&] { napi_value v; napi_create_int32(env, output.right, &v); return v; }());
            napi_set_named_property(env, item, "bottom", [&] { napi_value v; napi_create_int32(env, output.bottom, &v); return v; }());
            napi_set_named_property(env, item, "bitsPerColor", [&] { napi_value v; napi_create_uint32(env, output.bitsPerColor, &v); return v; }());
            napi_set_named_property(env, item, "colorSpace", [&] { napi_value v; napi_create_uint32(env, static_cast<uint32_t>(output.colorSpace), &v); return v; }());
            napi_set_element(env, result, static_cast<uint32_t>(i), item);
        }
        napi_resolve_deferred(env, task->deferred, result);
    } else {
        napi_value message = nullptr;
        napi_create_string_utf8(env, "Could not create DXGI output result.", NAPI_AUTO_LENGTH, &message);
        napi_value exception = nullptr;
        napi_create_error(env, nullptr, message, &exception);
        napi_reject_deferred(env, task->deferred, exception);
    }

    napi_delete_async_work(env, task->work);
    delete task;
}

napi_value EnumerateOutputs(napi_env env, napi_callback_info)
{
    auto* task = new EnumerateWork();
    task->env = env;

    napi_value promise = nullptr;
    if (napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
        delete task;
        return nullptr;
    }

    napi_value resourceName = nullptr;
    napi_create_string_utf8(env, "DXGI output enumeration", NAPI_AUTO_LENGTH, &resourceName);
    if (napi_create_async_work(env, nullptr, resourceName, ExecuteEnumerate,
            CompleteEnumerate, task, &task->work) != napi_ok
        || napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) napi_delete_async_work(env, task->work);
        napi_value message = nullptr;
        napi_create_string_utf8(env, "Could not queue DXGI output enumeration.", NAPI_AUTO_LENGTH, &message);
        napi_value exception = nullptr;
        napi_create_error(env, nullptr, message, &exception);
        napi_reject_deferred(env, task->deferred, exception);
        delete task;
        return promise;
    }
    return promise;
}

napi_value GetApiVersion(napi_env env, napi_callback_info)
{
    uint32_t version = 0;
    if (napi_get_version(env, &version) != napi_ok) return nullptr;
    napi_value result = nullptr;
    if (napi_create_uint32(env, version, &result) != napi_ok) return nullptr;
    return result;
}

napi_value Initialize(napi_env env, napi_value exports)
{
    napi_property_descriptor properties[] = {
        { "getApiVersion", nullptr, GetApiVersion, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "enumerateOutputs", nullptr, EnumerateOutputs, nullptr, nullptr, nullptr, napi_default, nullptr },
        { "captureRegion", nullptr, CaptureRegion, nullptr, nullptr, nullptr, napi_default, nullptr }
    };
    if (napi_define_properties(env, exports, 3, properties) != napi_ok) return nullptr;
    return exports;
}

} // namespace

NAPI_MODULE(NODE_GYP_MODULE_NAME, Initialize)
