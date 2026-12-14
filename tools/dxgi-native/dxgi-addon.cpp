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
        hr = duplication->AcquireNextFrame(3000, &frameInfo, &resource);
        if (FAILED(hr)) throw std::runtime_error("AcquireNextFrame failed.");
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
        napi_create_string_utf8(env, messageText.c_str(), messageText.size(), &message);
        napi_create_error(env, nullptr, message, &error);
        napi_reject_deferred(env, task->deferred, error);
    } else {
        napi_value result = nullptr, pixels = nullptr, width = nullptr, height = nullptr, format = nullptr, rowPitch = nullptr, present = nullptr, mouse = nullptr;
        void* copied = nullptr;
        napi_create_object(env, &result);
        napi_create_buffer_copy(env, task->pixels.size() * sizeof(uint16_t), task->pixels.data(), &copied, &pixels);
        napi_create_int32(env, task->width, &width);
        napi_create_int32(env, task->height, &height);
        napi_set_named_property(env, result, "width", width);
        napi_set_named_property(env, result, "height", height);
        napi_set_named_property(env, result, "pixels", pixels);
        napi_create_uint32(env, task->sourceFormat, &format);
        napi_create_uint32(env, task->rowPitch, &rowPitch);
        napi_create_int64(env, task->lastPresentTime, &present);
        napi_create_int64(env, task->lastMouseUpdateTime, &mouse);
        napi_set_named_property(env, result, "sourceFormat", format);
        napi_set_named_property(env, result, "rowPitch", rowPitch);
        napi_set_named_property(env, result, "lastPresentTime", present);
        napi_set_named_property(env, result, "lastMouseUpdateTime", mouse);
        napi_resolve_deferred(env, task->deferred, result);
    }
    napi_delete_async_work(env, task->work);
    delete task;
}

napi_value CaptureRegion(napi_env env, napi_callback_info info)
{
    size_t argc = 5;
    napi_value argv[5]{};
    if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc != 5) {
        napi_throw_type_error(env, nullptr, "captureRegion expects deviceName, left, top, width and height.");
        return nullptr;
    }
    auto* task = new CaptureWork();
    size_t nameLength = 0;
    if (napi_get_value_string_utf16(env, argv[0], nullptr, 0, &nameLength) != napi_ok) {
        delete task; napi_throw_type_error(env, nullptr, "deviceName must be a string."); return nullptr;
    }
    std::u16string name(nameLength + 1, u'\0');
    if (napi_get_value_string_utf16(env, argv[0], reinterpret_cast<char16_t*>(name.data()), name.size(), &nameLength) != napi_ok) {
        delete task; napi_throw_type_error(env, nullptr, "deviceName must be a string."); return nullptr;
    }
    task->deviceName.assign(reinterpret_cast<const wchar_t*>(name.data()), nameLength);
    int32_t values[4]{};
    for (size_t i = 0; i < 4; ++i) {
        if (napi_get_value_int32(env, argv[i + 1], &values[i]) != napi_ok) {
            delete task; napi_throw_type_error(env, nullptr, "Capture coordinates must be integers."); return nullptr;
        }
    }
    task->left = values[0]; task->top = values[1]; task->width = values[2]; task->height = values[3];
    if (task->width < 1 || task->height < 1 || task->width > 65535 || task->height > 65535) {
        delete task; napi_throw_range_error(env, nullptr, "Capture dimensions are out of range."); return nullptr;
    }
    napi_value promise = nullptr, resourceName = nullptr;
    if (napi_create_promise(env, &task->deferred, &promise) != napi_ok) {
        delete task; return nullptr;
    }
    napi_create_string_utf8(env, "DXGI region capture", NAPI_AUTO_LENGTH, &resourceName);
    if (napi_create_async_work(env, nullptr, resourceName, ExecuteCapture, CompleteCapture, task, &task->work) != napi_ok
        || napi_queue_async_work(env, task->work) != napi_ok) {
        if (task->work) napi_delete_async_work(env, task->work);
        delete task;
        napi_throw_error(env, nullptr, "Could not queue DXGI capture.");
        return nullptr;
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
