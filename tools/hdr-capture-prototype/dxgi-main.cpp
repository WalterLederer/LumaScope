#include <windows.h>
#include <d3d11.h>
#include <dxgi1_6.h>
#include <wrl/client.h>

#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
#include <OpenEXR/ImfRgbaFile.h>
#include <OpenEXR/ImfHeader.h>
#include <OpenEXR/ImfStringAttribute.h>
#include <OpenEXR/ImfChromaticitiesAttribute.h>
#include <Imath/ImathBox.h>
#endif

#include <algorithm>
#include <array>
#include <chrono>
#include <cwchar>
#include <cstring>
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <cmath>
#include <stdexcept>
#include <string>
#include <thread>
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

#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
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
#endif



#pragma pack(push, 1)
struct LoupePipeHeader
{
    char magic[4];
    uint32_t sequence;
    uint16_t width;
    uint16_t height;
    uint32_t byteLength;
};
#pragma pack(pop)

static bool WritePipeBytes(const void* data, uint32_t length)
{
    HANDLE output = GetStdHandle(STD_OUTPUT_HANDLE);
    const auto* bytes = static_cast<const uint8_t*>(data);
    while (length > 0)
    {
        DWORD written = 0;
        const DWORD chunk = std::min<DWORD>(length, 1024 * 1024);
        if (!WriteFile(output, bytes, chunk, &written, nullptr) || written == 0)
            return false;
        bytes += written;
        length -= written;
    }
    return true;
}

static uint16_t FloatToHalf(float value)
{
    uint32_t bits = 0;
    std::memcpy(&bits, &value, sizeof(bits));
    const uint32_t sign = (bits >> 16) & 0x8000;
    int32_t exponent = static_cast<int32_t>((bits >> 23) & 0xff) - 127 + 15;
    uint32_t mantissa = bits & 0x7fffff;
    if (exponent <= 0)
    {
        if (exponent < -10) return static_cast<uint16_t>(sign);
        mantissa = (mantissa | 0x800000) >> (1 - exponent);
        return static_cast<uint16_t>(sign | ((mantissa + 0x1000) >> 13));
    }
    if (exponent >= 31)
        return static_cast<uint16_t>(sign | 0x7c00 | (mantissa ? 0x0200 : 0));
    return static_cast<uint16_t>(sign | (static_cast<uint32_t>(exponent) << 10)
        | ((mantissa + 0x1000) >> 13));
}

static float SrgbToLinear(uint8_t value)
{
    const float s = static_cast<float>(value) / 255.0f;
    return s <= 0.04045f ? s / 12.92f : std::pow((s + 0.055f) / 1.055f, 2.4f);
}

static int RunOneShotCapture(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    IDXGIOutputDuplication* duplication,
    ID3D11Texture2D* desktopTexture,
    int left, int top, int width, int height)
{
    D3D11_TEXTURE2D_DESC sourceDesc{};
    desktopTexture->GetDesc(&sourceDesc);
    if (left < 0 || top < 0 || width < 1 || height < 1
        || static_cast<uint64_t>(left) + width > sourceDesc.Width
        || static_cast<uint64_t>(top) + height > sourceDesc.Height)
    {
        throw std::runtime_error(
            "Requested DXGI capture rectangle is outside the monitor: "
            "left=" + std::to_string(left)
            + ", top=" + std::to_string(top)
            + ", width=" + std::to_string(width)
            + ", height=" + std::to_string(height)
            + ", texture=" + std::to_string(sourceDesc.Width)
            + "x" + std::to_string(sourceDesc.Height) + ".");
    }

    D3D11_TEXTURE2D_DESC stagingDesc{};
    stagingDesc.Width = static_cast<UINT>(width);
    stagingDesc.Height = static_cast<UINT>(height);
    stagingDesc.MipLevels = 1;
    stagingDesc.ArraySize = 1;
    stagingDesc.Format = sourceDesc.Format;
    stagingDesc.SampleDesc.Count = 1;
    stagingDesc.Usage = D3D11_USAGE_STAGING;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ComPtr<ID3D11Texture2D> staging;
    CheckHr(device->CreateTexture2D(&stagingDesc, nullptr, &staging), "Create capture staging texture");

    const D3D11_BOX sourceBox{
        static_cast<UINT>(left), static_cast<UINT>(top), 0,
        static_cast<UINT>(left + width), static_cast<UINT>(top + height), 1
    };
    context->CopySubresourceRegion(staging.Get(), 0, 0, 0, 0, desktopTexture, 0, &sourceBox);
    D3D11_MAPPED_SUBRESOURCE mapped{};
    CheckHr(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped), "Map DXGI capture staging texture");

    const size_t pixelCount = static_cast<size_t>(width) * height;
    std::vector<uint16_t> fp16(pixelCount * 4);
    if (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
    {
        for (int y = 0; y < height; ++y)
            std::memcpy(fp16.data() + static_cast<size_t>(y) * width * 4,
                static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch,
                static_cast<size_t>(width) * 8);
    }
    else if (sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM
        || sourceDesc.Format == DXGI_FORMAT_B8G8R8A8_UNORM_SRGB)
    {
        for (int y = 0; y < height; ++y)
        {
            const auto* row = static_cast<const uint8_t*>(mapped.pData) + static_cast<size_t>(y) * mapped.RowPitch;
            for (int x = 0; x < width; ++x)
            {
                const uint8_t* pixel = row + static_cast<size_t>(x) * 4;
                const size_t out = (static_cast<size_t>(y) * width + x) * 4;
                fp16[out + 0] = FloatToHalf(SrgbToLinear(pixel[2]));
                fp16[out + 1] = FloatToHalf(SrgbToLinear(pixel[1]));
                fp16[out + 2] = FloatToHalf(SrgbToLinear(pixel[0]));
                fp16[out + 3] = FloatToHalf(1.0f);
            }
        }
    }
    else
    {
        context->Unmap(staging.Get(), 0);
        duplication->ReleaseFrame();
        throw std::runtime_error("DXGI returned an unsupported desktop texture format.");
    }

    context->Unmap(staging.Get(), 0);
    CheckHr(duplication->ReleaseFrame(), "Release DXGI capture frame");
    LoupePipeHeader header{{ 'L', 'S', 'C', 'P' }, 1,
        static_cast<uint16_t>(width), static_cast<uint16_t>(height),
        static_cast<uint32_t>(fp16.size() * sizeof(uint16_t))};
    if (!WritePipeBytes(&header, sizeof(header))
        || !WritePipeBytes(fp16.data(), header.byteLength))
        throw std::runtime_error("Could not write DXGI capture payload.");
    return 0;
}

static int RunLoupeServer(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    IDXGIOutputDuplication* duplication,
    ID3D11Texture2D* firstFrame,
    const RECT& monitorBounds)
{
    constexpr UINT cropWidth = 268;
    constexpr UINT cropHeight = 268;
    constexpr UINT bytesPerPixel = 8;
    constexpr UINT rowBytes = cropWidth * bytesPerPixel;
    constexpr UINT payloadBytes = rowBytes * cropHeight;

    D3D11_TEXTURE2D_DESC sourceDesc{};
    firstFrame->GetDesc(&sourceDesc);
    if (sourceDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT
        && sourceDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM
        && sourceDesc.Format != DXGI_FORMAT_B8G8R8A8_UNORM_SRGB)
        throw std::runtime_error("DXGI loupe server received an unsupported desktop format.");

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
    CheckHr(device->CreateTexture2D(&stagingDesc, nullptr, &staging),
            "Create DXGI loupe staging texture");

    std::vector<uint8_t> payload(payloadBytes);
    uint32_t sequence = 0;
    POINT previousCursor{};
    bool hasPreviousCursor = false;

    auto emitCrop = [&](ID3D11Texture2D* desktopTexture, const POINT& cursor) -> bool
    {
        // This duplication session belongs to one output. During a drag the
        // pointer can briefly leave that monitor; never build a D3D11_BOX from
        // coordinates belonging to another output.
        if (cursor.x < monitorBounds.left || cursor.x >= monitorBounds.right
            || cursor.y < monitorBounds.top || cursor.y >= monitorBounds.bottom)
            return true;

        const LONG cursorX = cursor.x - monitorBounds.left;
        const LONG cursorY = cursor.y - monitorBounds.top;
        const LONG requestedLeft = cursorX - static_cast<LONG>(cropWidth / 2);
        const LONG requestedTop = cursorY - static_cast<LONG>(cropHeight / 2);
        const LONG sourceLeft = std::max<LONG>(0, requestedLeft);
        const LONG sourceTop = std::max<LONG>(0, requestedTop);
        const LONG sourceRight = std::min<LONG>(static_cast<LONG>(sourceDesc.Width), requestedLeft + static_cast<LONG>(cropWidth));
        const LONG sourceBottom = std::min<LONG>(static_cast<LONG>(sourceDesc.Height), requestedTop + static_cast<LONG>(cropHeight));
        const UINT destinationLeft = static_cast<UINT>(sourceLeft - requestedLeft);
        const UINT destinationTop = static_cast<UINT>(sourceTop - requestedTop);
        if (sourceRight <= sourceLeft || sourceBottom <= sourceTop)
            return true;
        const UINT validWidth = static_cast<UINT>(sourceRight - sourceLeft);
        const UINT validHeight = static_cast<UINT>(sourceBottom - sourceTop);
        const D3D11_BOX sourceBox{
            static_cast<UINT>(sourceLeft), static_cast<UINT>(sourceTop), 0,
            static_cast<UINT>(sourceRight), static_cast<UINT>(sourceBottom), 1
        };

        // Keep the cursor at the exact center of the 268x268 payload, even at
        // monitor edges. Pixels outside the desktop remain black.
        std::fill(payload.begin(), payload.end(), 0);
        context->CopySubresourceRegion(staging.Get(), 0, destinationLeft, destinationTop, 0,
                                       desktopTexture, 0, &sourceBox);
        D3D11_MAPPED_SUBRESOURCE mapped{};
        CheckHr(context->Map(staging.Get(), 0, D3D11_MAP_READ, 0, &mapped),
                "Map DXGI loupe crop");
        for (UINT row = 0; row < validHeight; ++row)
        {
            const auto* sourceRow = static_cast<const uint8_t*>(mapped.pData)
                + static_cast<size_t>(destinationTop + row) * mapped.RowPitch
                + static_cast<size_t>(destinationLeft) * (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ? 8 : 4);
            auto* destinationRow = payload.data()
                + static_cast<size_t>(destinationTop + row) * rowBytes
                + static_cast<size_t>(destinationLeft) * bytesPerPixel;
            if (sourceDesc.Format == DXGI_FORMAT_R16G16B16A16_FLOAT)
            {
                std::memcpy(destinationRow, sourceRow, static_cast<size_t>(validWidth) * bytesPerPixel);
            }
            else
            {
                for (UINT x = 0; x < validWidth; ++x)
                {
                    const uint8_t* pixel = sourceRow + static_cast<size_t>(x) * 4;
                    uint16_t* outputPixel = reinterpret_cast<uint16_t*>(destinationRow + static_cast<size_t>(x) * 8);
                    outputPixel[0] = FloatToHalf(SrgbToLinear(pixel[2]));
                    outputPixel[1] = FloatToHalf(SrgbToLinear(pixel[1]));
                    outputPixel[2] = FloatToHalf(SrgbToLinear(pixel[0]));
                    outputPixel[3] = FloatToHalf(1.0f);
                }
            }
        }
        context->Unmap(staging.Get(), 0);

        LoupePipeHeader header{{ 'L', 'S', 'F', 'R' }, ++sequence,
                               static_cast<uint16_t>(cropWidth),
                               static_cast<uint16_t>(cropHeight), payloadBytes};
        return WritePipeBytes(&header, sizeof(header))
            && WritePipeBytes(payload.data(), payloadBytes);
    };

    LoupePipeHeader ready{{ 'L', 'S', 'R', 'D' }, 0,
                          static_cast<uint16_t>(cropWidth),
                          static_cast<uint16_t>(cropHeight), 0};
    if (!WritePipeBytes(&ready, sizeof(ready)))
    {
        CheckHr(duplication->ReleaseFrame(), "Release initial DXGI loupe frame");
        return 0;
    }

    POINT cursor{};
    if (!GetCursorPos(&cursor))
    {
        const DWORD error = GetLastError();
        CheckHr(duplication->ReleaseFrame(), "Release initial DXGI loupe frame");
        CheckHr(HRESULT_FROM_WIN32(error), "GetCursorPos for initial DXGI loupe crop");
    }
    const bool firstCropWritten = emitCrop(firstFrame, cursor);
    CheckHr(duplication->ReleaseFrame(), "Release initial DXGI loupe frame");
    if (!firstCropWritten) return 0;
    previousCursor = cursor;
    hasPreviousCursor = true;

    while (true)
    {
        ComPtr<IDXGIResource> frameResource;
        DXGI_OUTDUPL_FRAME_INFO frameInfo{};
        const HRESULT acquireHr = duplication->AcquireNextFrame(1000, &frameInfo, &frameResource);
        if (acquireHr == DXGI_ERROR_WAIT_TIMEOUT) continue;
        CheckHr(acquireHr, "AcquireNextFrame in DXGI loupe server");

        POINT currentCursor{};
        if (!GetCursorPos(&currentCursor))
        {
            const DWORD error = GetLastError();
            CheckHr(duplication->ReleaseFrame(), "Release DXGI loupe frame after cursor query failure");
            CheckHr(HRESULT_FROM_WIN32(error), "GetCursorPos in DXGI loupe server");
        }

        const bool cursorChanged = !hasPreviousCursor
            || currentCursor.x != previousCursor.x || currentCursor.y != previousCursor.y;

        // The screen-capture loupe is cursor-driven: desktop-only updates must
        // never trigger a crop, readback, or pipe transfer.
        bool emitted = true;
        if (cursorChanged)
        {
            ComPtr<ID3D11Texture2D> desktopTexture;
            CheckHr(frameResource.As(&desktopTexture), "Query DXGI loupe desktop texture");
            emitted = emitCrop(desktopTexture.Get(), currentCursor);
            if (emitted)
            {
                previousCursor = currentCursor;
                hasPreviousCursor = true;
            }
        }

        CheckHr(duplication->ReleaseFrame(), "ReleaseFrame in DXGI loupe server");
        if (!emitted) return 0;
    }
}

#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
static int RunLoupeLoop(
    ID3D11Device* device,
    ID3D11DeviceContext* context,
    IDXGIOutputDuplication* duplication,
    ID3D11Texture2D* firstFrame,
    const RECT& monitorBounds,
    const std::filesystem::path& outputPath)
{
    D3D11_TEXTURE2D_DESC desktopDesc{};
    firstFrame->GetDesc(&desktopDesc);
    if (desktopDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT)
        throw std::runtime_error("Loupe loop requires an FP16/scRGB desktop texture.");

    const UINT cropWidth = std::min<UINT>(268, desktopDesc.Width);
    const UINT cropHeight = std::min<UINT>(268, desktopDesc.Height);
    D3D11_TEXTURE2D_DESC cropDesc{};
    cropDesc.Width = cropWidth;
    cropDesc.Height = cropHeight;
    cropDesc.MipLevels = 1;
    cropDesc.ArraySize = 1;
    cropDesc.Format = desktopDesc.Format;
    cropDesc.SampleDesc.Count = 1;
    cropDesc.Usage = D3D11_USAGE_DEFAULT;
    ComPtr<ID3D11Texture2D> loupeTexture;
    CheckHr(device->CreateTexture2D(&cropDesc, nullptr, &loupeTexture),
            "Create GPU-only loupe crop texture");

    struct ReadbackSlot
    {
        ComPtr<ID3D11Texture2D> staging;
        ComPtr<ID3D11Query> ready;
        std::vector<uint8_t> bytes;
        bool pending = false;
    };
    constexpr size_t slotCount = 3;
    std::array<ReadbackSlot, slotCount> slots;
    D3D11_TEXTURE2D_DESC stagingDesc = cropDesc;
    stagingDesc.Usage = D3D11_USAGE_STAGING;
    stagingDesc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    D3D11_QUERY_DESC queryDesc{};
    queryDesc.Query = D3D11_QUERY_EVENT;
    for (auto& slot : slots)
    {
        CheckHr(device->CreateTexture2D(&stagingDesc, nullptr, &slot.staging),
                "Create asynchronous loupe staging texture");
        CheckHr(device->CreateQuery(&queryDesc, &slot.ready),
                "Create asynchronous loupe readback query");
    }

    auto copyCursorCrop = [&](ID3D11Texture2D* desktopTexture)
    {
        POINT cursor{};
        if (!GetCursorPos(&cursor))
            CheckHr(HRESULT_FROM_WIN32(GetLastError()), "GetCursorPos in loupe loop");
        const LONG maxLeft = static_cast<LONG>(desktopDesc.Width - cropWidth);
        const LONG maxTop = static_cast<LONG>(desktopDesc.Height - cropHeight);
        const LONG left = std::clamp<LONG>(
            cursor.x - monitorBounds.left - static_cast<LONG>(cropWidth / 2), 0, maxLeft);
        const LONG top = std::clamp<LONG>(
            cursor.y - monitorBounds.top - static_cast<LONG>(cropHeight / 2), 0, maxTop);
        const D3D11_BOX sourceBox{
            static_cast<UINT>(left), static_cast<UINT>(top), 0,
            static_cast<UINT>(left) + cropWidth,
            static_cast<UINT>(top) + cropHeight, 1
        };
        const auto cropStart = Clock::now();
        context->CopySubresourceRegion(
            loupeTexture.Get(), 0, 0, 0, 0, desktopTexture, 0, &sourceBox);
        return std::chrono::duration<double, std::milli>(Clock::now() - cropStart).count();
    };

    auto queueReadback = [&](ReadbackSlot& slot)
    {
        context->CopyResource(slot.staging.Get(), loupeTexture.Get());
        context->End(slot.ready.Get());
        slot.pending = true;
    };

    uint64_t completedReadbacks = 0;
    uint64_t droppedReadbacks = 0;
    uint64_t bytesReadBack = 0;
    double mapAndCopyMs = 0;
    double maxMapAndCopyMs = 0;
    size_t latestCompletedSlot = slotCount;
    auto collectReadbacks = [&]()
    {
        for (size_t index = 0; index < slots.size(); ++index)
        {
            auto& slot = slots[index];
            if (!slot.pending) continue;
            const HRESULT ready = context->GetData(
                slot.ready.Get(), nullptr, 0, D3D11_ASYNC_GETDATA_DONOTFLUSH);
            if (ready == S_FALSE) continue;
            CheckHr(ready, "Poll loupe readback event");

            D3D11_MAPPED_SUBRESOURCE mapped{};
            const auto mapStart = Clock::now();
            const HRESULT mapHr = context->Map(
                slot.staging.Get(), 0, D3D11_MAP_READ, D3D11_MAP_FLAG_DO_NOT_WAIT, &mapped);
            if (mapHr == DXGI_ERROR_WAS_STILL_DRAWING) continue;
            CheckHr(mapHr, "Map completed loupe crop");
            const size_t rowBytes = static_cast<size_t>(cropWidth) * 8;
            slot.bytes.resize(rowBytes * cropHeight);
            for (UINT row = 0; row < cropHeight; ++row)
            {
                std::memcpy(slot.bytes.data() + row * rowBytes,
                            static_cast<const uint8_t*>(mapped.pData) + row * mapped.RowPitch,
                            rowBytes);
            }
            context->Unmap(slot.staging.Get(), 0);
            const double duration =
                std::chrono::duration<double, std::milli>(Clock::now() - mapStart).count();
            mapAndCopyMs += duration;
            maxMapAndCopyMs = std::max(maxMapAndCopyMs, duration);
            bytesReadBack += slot.bytes.size();
            ++completedReadbacks;
            latestCompletedSlot = index;
            slot.pending = false;
        }
    };

    double cropSubmitMs = copyCursorCrop(firstFrame);
    queueReadback(slots[0]);
    CheckHr(duplication->ReleaseFrame(), "Release initial frame");

    const auto started = Clock::now();
    const auto deadline = started + std::chrono::seconds(3);
    uint64_t acquireFrames = 1;
    uint64_t acquireTimeouts = 0;
    uint64_t mouseUpdates = 0;
    uint64_t cropUpdates = 1;
    double acquireMs = 0;
    size_t nextSlot = 1;

    while (Clock::now() < deadline)
    {
        collectReadbacks();

        ComPtr<IDXGIResource> frameResource;
        DXGI_OUTDUPL_FRAME_INFO frameInfo{};
        const auto acquireStart = Clock::now();
        const HRESULT acquireHr = duplication->AcquireNextFrame(8, &frameInfo, &frameResource);
        acquireMs += std::chrono::duration<double, std::milli>(Clock::now() - acquireStart).count();

        if (acquireHr == S_OK)
        {
            ComPtr<ID3D11Texture2D> updatedDesktop;
            CheckHr(frameResource.As(&updatedDesktop), "Query updated desktop texture");
            if (frameInfo.LastMouseUpdateTime.QuadPart != 0) ++mouseUpdates;
            cropSubmitMs += copyCursorCrop(updatedDesktop.Get());
            ++cropUpdates;

            size_t availableSlot = slotCount;
            for (size_t offset = 0; offset < slotCount; ++offset)
            {
                const size_t candidate = (nextSlot + offset) % slotCount;
                if (!slots[candidate].pending)
                {
                    availableSlot = candidate;
                    break;
                }
            }
            if (availableSlot < slotCount)
            {
                queueReadback(slots[availableSlot]);
                nextSlot = (availableSlot + 1) % slotCount;
            }
            else
            {
                ++droppedReadbacks;
            }
            CheckHr(duplication->ReleaseFrame(), "Release acquired frame");
            ++acquireFrames;
        }
        else if (acquireHr == DXGI_ERROR_WAIT_TIMEOUT)
        {
            ++acquireTimeouts;
        }
        else
        {
            CheckHr(acquireHr, "AcquireNextFrame in loupe loop");
        }
    }

    // Drain outstanding small crops after the measurement window. This may wait
    // for the final GPU commands, but never maps or reads the full desktop frame.
    for (size_t index = 0; index < slots.size(); ++index)
    {
        auto& slot = slots[index];
        if (!slot.pending) continue;
        CheckHr(context->GetData(slot.ready.Get(), nullptr, 0, 0),
                "Wait for final loupe readback event");
        D3D11_MAPPED_SUBRESOURCE mapped{};
        const auto mapStart = Clock::now();
        CheckHr(context->Map(slot.staging.Get(), 0, D3D11_MAP_READ, 0, &mapped),
                "Map final loupe crop");
        const size_t rowBytes = static_cast<size_t>(cropWidth) * 8;
        slot.bytes.resize(rowBytes * cropHeight);
        for (UINT row = 0; row < cropHeight; ++row)
        {
            std::memcpy(slot.bytes.data() + row * rowBytes,
                        static_cast<const uint8_t*>(mapped.pData) + row * mapped.RowPitch,
                        rowBytes);
        }
        context->Unmap(slot.staging.Get(), 0);
        const double duration =
            std::chrono::duration<double, std::milli>(Clock::now() - mapStart).count();
        mapAndCopyMs += duration;
        maxMapAndCopyMs = std::max(maxMapAndCopyMs, duration);
        bytesReadBack += slot.bytes.size();
        ++completedReadbacks;
        latestCompletedSlot = index;
        slot.pending = false;
    }

    auto savedPath = outputPath;
    savedPath.replace_extension(L".exr");
    if (latestCompletedSlot < slotCount)
    {
        const auto& finalBytes = slots[latestCompletedSlot].bytes;
        SaveExr(savedPath, finalBytes.data(), static_cast<int>(cropWidth),
                static_cast<int>(cropHeight), cropWidth * 8);
    }

    const double elapsedMs =
        std::chrono::duration<double, std::milli>(Clock::now() - started).count();
    std::cout << "Loupe loop duration: " << elapsedMs << " ms\n";
    std::cout << "AcquireNextFrame: " << acquireFrames << " frames, "
              << acquireTimeouts << " timeouts, cumulative wait "
              << acquireMs << " ms\n";
    std::cout << "Frames with mouse updates: " << mouseUpdates << "\n";
    std::cout << "268x268 GPU crop updates: " << cropUpdates
              << ", cumulative submission " << cropSubmitMs << " ms\n";
    std::cout << "Small FP16 crop readbacks: " << completedReadbacks
              << ", skipped (3 slots busy): " << droppedReadbacks << "\n";
    std::cout << "Crop bytes copied to CPU: " << bytesReadBack
              << ", Map+memcpy cumulative/max: " << mapAndCopyMs
              << " / " << maxMapAndCopyMs << " ms\n";
    if (latestCompletedSlot < slotCount)
        std::cout << "Final crop saved: " << savedPath.string() << "\n";
    std::cout << "No full-frame GPU copy or CPU readback was performed.\n";
    return 0;
}
#endif

int wmain(int argc, wchar_t** argv)
{
    try
    {
        const bool serverMode = argc > 1 && wcscmp(argv[1], L"--server") == 0;
        const bool captureMode = argc > 1 && wcscmp(argv[1], L"--capture") == 0;
        if (captureMode && argc != 7)
            throw std::runtime_error("Usage: --capture <deviceName> <left> <top> <width> <height>");
#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
        const bool loupeMode = argc > 1 && wcscmp(argv[1], L"--loupe") == 0;
#endif
        if (serverMode || captureMode)
        {
            // stdout is a binary protocol in both helper modes; diagnostics belong on stderr.
            std::cout.rdbuf(std::cerr.rdbuf());
            std::wcout.rdbuf(std::wcerr.rdbuf());
        }

        // Desktop Duplication can reject processes without per-monitor DPI awareness.
        const BOOL dpiSet = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        const DWORD dpiError = dpiSet ? ERROR_SUCCESS : GetLastError();
        const DPI_AWARENESS dpiAwareness =
            GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext());
        std::cout << "DPI awareness: " << static_cast<int>(dpiAwareness)
                  << ", PMv2 set: " << (dpiSet ? "yes" :
                      dpiError == ERROR_ACCESS_DENIED ? "already configured" : "no")
                  << "\n";

#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
        const std::filesystem::path outputPath = loupeMode
            ? (argc > 2 ? std::filesystem::path(argv[2]) : std::filesystem::current_path() / L"dxgi-loupe")
            : (argc > 1 ? std::filesystem::path(argv[1]) : std::filesystem::current_path() / L"dxgi-region");
#endif

        POINT cursor{};
        if (!GetCursorPos(&cursor)) CheckHr(HRESULT_FROM_WIN32(GetLastError()), "GetCursorPos");
        const HMONITOR targetMonitor = captureMode ? nullptr : MonitorFromPoint(cursor, MONITOR_DEFAULTTONEAREST);
        const std::wstring requestedDevice = captureMode ? argv[2] : L"";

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
                if (desc.AttachedToDesktop && (captureMode ? requestedDevice == desc.DeviceName : desc.Monitor == targetMonitor))
                {
                    selectedAdapter = adapter;
                    selectedOutput = output;
                    selectedDesc = desc;
                    break;
                }
            }
            if (selectedOutput) break;
        }
        if (!selectedOutput) throw std::runtime_error(captureMode
            ? "Could not map requested device name to a DXGI output."
            : "Could not map cursor monitor to a DXGI output.");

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

        if (captureMode)
        {
            const int left = std::stoi(argv[3]);
            const int top = std::stoi(argv[4]);
            const int width = std::stoi(argv[5]);
            const int height = std::stoi(argv[6]);
            return RunOneShotCapture(device.Get(), context.Get(), duplication.Get(),
                desktopTexture.Get(), left, top, width, height);
        }

        if (serverMode)
        {
            return RunLoupeServer(device.Get(), context.Get(), duplication.Get(),
                                  desktopTexture.Get(), selectedDesc.DesktopCoordinates);
        }

#ifndef LUMASCOPE_DXGI_LOUPE_SERVER_ONLY
        if (loupeMode)
        {
            if (sourceDesc.Format != DXGI_FORMAT_R16G16B16A16_FLOAT)
            {
                duplication->ReleaseFrame();
                throw std::runtime_error("Loupe mode requires FP16/scRGB output.");
            }
            return RunLoupeLoop(device.Get(), context.Get(), duplication.Get(),
                                desktopTexture.Get(), selectedDesc.DesktopCoordinates, outputPath);
        }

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
#endif
    }
    catch (const std::exception& error)
    {
        std::cerr << "ERROR: " << error.what() << "\n";
        return 1;
    }
}
