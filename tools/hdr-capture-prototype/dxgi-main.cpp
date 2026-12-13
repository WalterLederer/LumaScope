#include <windows.h>
#include <d3d11.h>
#include <dxgi1_5.h>
#include <wrl/client.h>

#include <OpenEXR/ImfRgbaFile.h>
#include <OpenEXR/ImfHeader.h>
#include <OpenEXR/ImfStringAttribute.h>
#include <OpenEXR/ImfChromaticitiesAttribute.h>
#include <Imath/ImathBox.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
using Clock = std::chrono::steady_clock;

static void CheckHr(HRESULT hr, const char* operation)
{
    if (FAILED(hr))
    {
        std::cerr << operation << " failed: 0x" << std::hex
                  << static_cast<unsigned long>(hr) << std::dec << "\n";
        throw std::runtime_error(operation);
    }
}

static void SaveBmp(const std::filesystem::path& path, const uint8_t* pixels,
                    int width, int height, UINT rowPitch)
{
    BITMAPFILEHEADER fileHeader{};
    BITMAPINFOHEADER infoHeader{};
    const uint32_t imageBytes = static_cast<uint32_t>(width * height * 4);
    fileHeader.bfType = 0x4D42;
    fileHeader.bfOffBits = sizeof(fileHeader) + sizeof(infoHeader);
    fileHeader.bfSize = fileHeader.bfOffBits + imageBytes;
    infoHeader.biSize = sizeof(infoHeader);
    infoHeader.biWidth = width;
    infoHeader.biHeight = -height;
    infoHeader.biPlanes = 1;
    infoHeader.biBitCount = 32;
    infoHeader.biCompression = BI_RGB;
    infoHeader.biSizeImage = imageBytes;

    std::ofstream out(path, std::ios::binary);
    if (!out) throw std::runtime_error("Could not create BMP output.");
    out.write(reinterpret_cast<const char*>(&fileHeader), sizeof(fileHeader));
    out.write(reinterpret_cast<const char*>(&infoHeader), sizeof(infoHeader));
    for (int y = 0; y < height; ++y)
        out.write(reinterpret_cast<const char*>(pixels + static_cast<size_t>(y) * rowPitch),
                  static_cast<std::streamsize>(width * 4));
}

static void SaveExr(const std::filesystem::path& path, const uint8_t* pixels,
                    int width, int height, UINT rowPitch)
{
    std::vector<Imf::Rgba> rgba(static_cast<size_t>(width) * height);
    float minValue = std::numeric_limits<float>::max();
    float maxValue = std::numeric_limits<float>::lowest();

    for (int y = 0; y < height; ++y)
    {
        const auto* row = reinterpret_cast<const Imath::half*>(
            pixels + static_cast<size_t>(y) * rowPitch);
        for (int x = 0; x < width; ++x)
        {
            const Imath::half r = row[x * 4 + 0];
            const Imath::half g = row[x * 4 + 1];
            const Imath::half b = row[x * 4 + 2];
            const Imath::half a = row[x * 4 + 3];
            rgba[static_cast<size_t>(y) * width + x] = Imf::Rgba(r, g, b, a);
            minValue = std::min({ minValue, static_cast<float>(r),
                                  static_cast<float>(g), static_cast<float>(b) });
            maxValue = std::max({ maxValue, static_cast<float>(r),
                                  static_cast<float>(g), static_cast<float>(b) });
        }
    }

    Imf::Header header(width, height);
    header.insert("chromaticities", Imf::ChromaticitiesAttribute(Imf::Chromaticities()));
    header.insert("comments", Imf::StringAttribute(
        "DXGI DuplicateOutput1; FP16 linear scRGB/Rec.709."));
    Imf::RgbaOutputFile file(path.string().c_str(), header, Imf::WRITE_RGBA);
    file.setFrameBuffer(rgba.data(), 1, width);
    file.writePixels(height);

    std::cout << "FP16 RGB min/max: " << minValue << " / " << maxValue << "\n";
}

int wmain(int argc, wchar_t** argv)
{
    try
    {
        // Desktop Duplication can reject processes without per-monitor DPI awareness.
        const BOOL dpiSet = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        const DWORD dpiError = dpiSet ? ERROR_SUCCESS : GetLastError();
        const DPI_AWARENESS dpiAwareness =
            GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext());
        std::cout << "DPI awareness: " << static_cast<int>(dpiAwareness)
                  << ", PMv2 set: " << (dpiSet ? "yes" :
                      dpiError == ERROR_ACCESS_DENIED ? "already configured" : "no")
                  << "\n";

        const std::filesystem::path outputPath = argc > 1
            ? std::filesystem::path(argv[1])
            : std::filesystem::current_path() / L"dxgi-region";

        POINT cursor{};
        if (!GetCursorPos(&cursor)) CheckHr(HRESULT_FROM_WIN32(GetLastError()), "GetCursorPos");
        const HMONITOR targetMonitor = MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);

        ComPtr<IDXGIFactory1> factory;
        CheckHr(CreateDXGIFactory1(IID_PPV_ARGS(&factory)), "CreateDXGIFactory1");

        ComPtr<IDXGIAdapter1> selectedAdapter;
        ComPtr<IDXGIOutput> selectedOutput;
        DXGI_OUTPUT_DESC selectedDesc{};

        for (UINT ai = 0; ; ++ai)
        {
            ComPtr<IDXGIAdapter1> adapter;
            if (factory->EnumAdapters1(ai, &adapter) == DXGI_ERROR_NOT_FOUND) break;
            for (UINT oi = 0; ; ++oi)
            {
                ComPtr<IDXGIOutput> output;
                if (adapter->EnumOutputs(oi, &output) == DXGI_ERROR_NOT_FOUND) break;
                DXGI_OUTPUT_DESC desc{};
                CheckHr(output->GetDesc(&desc), "IDXGIOutput::GetDesc");
                if (desc.AttachedToDesktop && desc.Monitor == targetMonitor)
                {
                    selectedAdapter = adapter;
                    selectedOutput = output;
                    selectedDesc = desc;
                    break;
                }
            }
            if (selectedOutput) break;
        }
        if (!selectedOutput) throw std::runtime_error("Could not map cursor monitor to a DXGI output.");

        DXGI_ADAPTER_DESC1 adapterDesc{};
        CheckHr(selectedAdapter->GetDesc1(&adapterDesc), "IDXGIAdapter1::GetDesc1");
        std::wcout << L"Adapter: " << adapterDesc.Description
                   << L" (vendor 0x" << std::hex << adapterDesc.VendorId
                   << L", device 0x" << adapterDesc.DeviceId << std::dec << L")\n";
        std::wcout << L"Output: " << selectedDesc.DeviceName
                   << L", attached=" << (selectedDesc.AttachedToDesktop ? L"yes" : L"no")
                   << L"\n";

        ComPtr<IDXGIOutput5> output5;
        CheckHr(selectedOutput.As(&output5), "Query IDXGIOutput5");

        ComPtr<IDXGIOutput6> output6;
        if (SUCCEEDED(selectedOutput.As(&output6)))
        {
            DXGI_OUTPUT_DESC1 desc1{};
            CheckHr(output6->GetDesc1(&desc1), "IDXGIOutput6::GetDesc1");
            std::wcout << L"Output color: " << desc1.BitsPerColor
                       << L" bits, DXGI color space enum "
                       << static_cast<unsigned>(desc1.ColorSpace) << L"\n";
            std::cout << "Output luminance (min/max/full-frame): "
                      << desc1.MinLuminance << " / " << desc1.MaxLuminance
                      << " / " << desc1.MaxFullFrameLuminance << " nits\n";
        }
        else
        {
            std::cout << "IDXGIOutput6 unavailable; output HDR metadata not reported.\n";
        }
        ComPtr<ID3D11Device> device;
        ComPtr<ID3D11DeviceContext> context;
        D3D_FEATURE_LEVEL featureLevel{};
        const D3D_FEATURE_LEVEL levels[] = { D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0 };
        HRESULT createResult = D3D11CreateDevice(
            selectedAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
            D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels, ARRAYSIZE(levels),
            D3D11_SDK_VERSION, &device, &featureLevel, &context);
        if (createResult == E_INVALIDARG)
            CheckHr(D3D11CreateDevice(selectedAdapter.Get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr,
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, levels + 1, 1, D3D11_SDK_VERSION,
                &device, &featureLevel, &context), "D3D11CreateDevice");
        else
            CheckHr(createResult, "D3D11CreateDevice");

        // First request FP16 alone. This removes BGRA8 fallback from the negotiation.
        const DXGI_FORMAT fp16Format[] = { DXGI_FORMAT_R16G16B16A16_FLOAT };
        const DXGI_FORMAT fallbackFormats[] = {
            DXGI_FORMAT_R16G16B16A16_FLOAT,
            DXGI_FORMAT_B8G8R8A8_UNORM
        };

        const auto initStart = Clock::now();
        ComPtr<IDXGIOutputDuplication> duplication;
        HRESULT duplicateResult = output5->DuplicateOutput1(
            device.Get(), 0, ARRAYSIZE(fp16Format), fp16Format, &duplication);
        bool usedLegacyDuplicateOutput = false;
        bool usedFormatFallback = false;
        if (FAILED(duplicateResult))
        {
            std::cout << "FP16-only DuplicateOutput1 result: 0x" << std::hex
                      << static_cast<unsigned long>(duplicateResult) << std::dec << "\n";
            duplicateResult = output5->DuplicateOutput1(
                device.Get(), 0, ARRAYSIZE(fallbackFormats), fallbackFormats, &duplication);
            if (SUCCEEDED(duplicateResult))
                usedFormatFallback = true;
        }
        if (FAILED(duplicateResult))
        {
            std::cout << "FP16+BGRA8 DuplicateOutput1 result: 0x" << std::hex
                      << static_cast<unsigned long>(duplicateResult) << std::dec << "\n";
            // Control test: the original API always returns BGRA8.
            ComPtr<IDXGIOutput1> output1;
            CheckHr(selectedOutput.As(&output1), "Query IDXGIOutput1");
            duplicateResult = output1->DuplicateOutput(device.Get(), &duplication);
            if (FAILED(duplicateResult))
                CheckHr(duplicateResult, "IDXGIOutput1::DuplicateOutput fallback");
            usedLegacyDuplicateOutput = true;
        }
        const double initMs = std::chrono::duration<double, std::milli>(Clock::now() - initStart).count();
        std::cout << "Acquisition API: "
                  << (usedLegacyDuplicateOutput ? "DuplicateOutput (BGRA8 control)"
                      : usedFormatFallback ? "DuplicateOutput1 (FP16+BGRA8 fallback)"
                      : "DuplicateOutput1 (FP16 only)") << "\n";

        DXGI_OUTDUPL_DESC duplicationDesc{};
        duplication->GetDesc(&duplicationDesc);
        std::wcout << L"Monitor: " << selectedDesc.DeviceName << L"\n";
        std::cout << "Desktop bounds: " << selectedDesc.DesktopCoordinates.left << ","
                  << selectedDesc.DesktopCoordinates.top << " "
                  << duplicationDesc.ModeDesc.Width << "x" << duplicationDesc.ModeDesc.Height << "\n";
        std::cout << "DuplicateOutput1 init: " << initMs << " ms\n";

        ComPtr<IDXGIResource> resource;
        DXGI_OUTDUPL_FRAME_INFO frameInfo{};
        const auto acquireStart = Clock::now();
        HRESULT acquireResult = duplication->AcquireNextFrame(3000, &frameInfo, &resource);
        const double acquireMs = std::chrono::duration<double, std::milli>(Clock::now() - acquireStart).count();
        CheckHr(acquireResult, "AcquireNextFrame");

        ComPtr<ID3D11Texture2D> desktopTexture;
        CheckHr(resource.As(&desktopTexture), "Query desktop ID3D11Texture2D");
        D3D11_TEXTURE2D_DESC sourceDesc{};
        desktopTexture->GetDesc(&sourceDesc);
        std::cout << "First AcquireNextFrame: " << acquireMs << " ms\n";
        std::cout << "Actual texture format enum: " << static_cast<unsigned>(sourceDesc.Format)
                  << (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ? " (FP16/scRGB)"
                      : sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM ? " (BGRA8)" : " (other)")
                  << "\n";

        // Capture a centered region only; keep the duplication session alive until after readback.
        const UINT cropWidth = std::min<UINT>(800, sourceDesc.Width);
        const UINT cropHeight = std::min<UINT>(600, sourceDesc.Height);
        const UINT left = (sourceDesc.Width - cropWidth) / 2;
        const UINT top = (sourceDesc.Height - cropHeight) / 2;
        D3D11_TEXTURE2D_DESC stagingDesc{};
        stagingDesc.Width = cropWidth;
        stagingDesc.Height = cropHeight;
        stagingDesc.MipLevels = 1;
        stagingDesc.ArraySize = 1;
        stagingDesc.Format = sourceDesc.Format;
        stagingDesc.SampleDesc.Count = 1;
        stagingDesc.Usage = D3D11_USAGE_STAGING;
        stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;

        ComPtr<ID3D11Texture2D> staging;
        CheckHr(device->CreateTexture2D(&stagingDesc, nullptr, &staging), "Create region staging texture");
        D3D11_BOX sourceBox{ left, top, 0, left + cropWidth, top + cropHeight, 1 };
        const auto copyStart = Clock::now();
        context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, desktopTexture.Get(), 0, &sourceBox);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        CheckHr(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Map region staging texture");
        const double copyMapMs = std::chrono::duration<double, std::milli>(Clock::now() - copyStart).count();

        std::filesystem::path savedPath = outputPath;
        if (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
        {
            savedPath.replace_extension(L".exr");
            SaveExr(savedPath, static_cast<const uint8_t*>(mapped.pData),
                    static_cast<int>(cropWidth), static_cast<int>(cropHeight), mapped.RowPitch);
        }
        else if (sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM)
        {
            savedPath.replace_extension(L".bmp");
            SaveBmp(savedPath, static_cast<const uint8_t*>(mapped.pData),
                    static_cast<int>(cropWidth), static_cast<int>(cropHeight), mapped.RowPitch);
        }
        else
        {
            context->Unmap(staging.Get(), 0);
            duplication->ReleaseFrame();
            throw std::runtime_error("Unexpected DXGI format; region was not saved.");
        }

        context->Unmap(staging.Get(), 0);
        CheckHr(duplication->ReleaseFrame(), "ReleaseFrame");
        std::cout << "GPU region copy + readback map: " << copyMapMs << " ms\n";
        std::cout << "Saved centered " << cropWidth << "x" << cropHeight
                  << " region: " << savedPath.string() << "\n";
        std::cout << "Duplication session remained alive through region readback.\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "ERROR: " << error.what() << "\n";
        return 1;
    }
}
