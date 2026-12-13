# Windows HDR desktop-capture prototype

This standalone proof of concept tests Windows Graphics Capture (WGC) after the DXGI Desktop Duplication API returned `DXGI_ERROR_UNSUPPORTED` for FP16, 10-bit and 8-bit output formats. It does not modify the Light Matter viewer and does not implement the loupe.

## What the current executable proves

- Selects the attached display whose desktop origin is (0, 0), matching the first prototype.
- Uses `Windows.Graphics.Capture` with an FP16 `R16G16B16A16_FLOAT` frame pool.
- Receives frames continuously for a short 3-second burst and retains the newest frame.
- Copies the newest texture to CPU-readable memory and writes one linear scRGB OpenEXR file.
- Prints the actual texture format and RGB minimum/maximum. It refuses to write an EXR if Windows does not deliver FP16.
- Minimizes its console before capture so the console is less likely to appear in the screenshot.

Windows HDR must be enabled on the target display. The EXR stores RGBA half-float channels with Rec.709/scRGB primaries and linear values; it is not an HDR10/PQ file. scRGB values can exceed 1.0.

## Build (Visual Studio 2022/2026, x64)

Install CMake and vcpkg, then from this directory run in a Developer PowerShell:

```powershell
cmake -S . -B build -A x64 -DCMAKE_TOOLCHAIN_FILE="$env:VCPKG_ROOT/scripts/buildsystems/vcpkg.cmake"
cmake --build build --config Release

```

If `VCPKG_ROOT` is not set, replace the toolchain path with the full path to your vcpkg installation.

## Run

With Windows HDR enabled, capture the primary monitor:

```powershell
.\build\Release\hdr-capture.exe .\hdr-capture.exr

```

To test capturing only the Light Matter window, first find its HWND:

```powershell
Get-Process |
  Where-Object { $_.MainWindowTitle -like '*Light Matter*' -and $_.MainWindowHandle -ne 0 } |
  Select-Object ProcessName, MainWindowTitle, @{Name='HWND'; Expression={ '0x{0:X}' -f $_.MainWindowHandle.ToInt64() }}

```

Then pass that handle (keep Light Matter open and showing the HDR image):

```powershell
.\build\Release\hdr-capture.exe --hwnd 0x123456 .\light-matter-window.exr

```

Replace `0x123456` with the actual HWND printed by the command. Open the resulting EXR in Light Matter. For this test, verify that the dimensions match the app window and the actual texture format is enum `10` (`DXGI_FORMAT_R16G16B16A16_FLOAT`). If the window capture is SDR/8-bit, do not use it for the HDR loupe; report the complete console output instead.

## Test the Node.js capture package for FP16

This test is deliberately separate from the Light Matter UI. It requests Windows Graphics Capture with `rgba16F`, waits for one frame, checks the reported format and packed buffer size, scans the half-float RGB values, and writes a JSON report. It does not modify the viewer.

Requirements: Windows, HDR enabled on the monitor being tested, and Node.js 20.17+, 22.13+, or 23.5+.

From this directory, run:

```powershell
node --version
npm install --no-save @screen-capture/node
node .\node-screen-capture-fp16-test.mjs

```

By default, it captures monitor 1 and samples the center pixel. To capture another monitor or inspect a specific pixel, use the monitor's zero-based pixel coordinates:

```powershell
node .\node-screen-capture-fp16-test.mjs --monitor 1 --sample 1920,1080

```

To also save the raw packed RGBA half-float frame (about 63 MiB for 3840×2160), explicitly request it:

```powershell
node .\node-screen-capture-fp16-test.mjs --raw .\node-wgc-fp16.rgba16f

```

The script prints and saves `node-wgc-fp16-test.json`. Check `actualColorFormat`, `byteLengthMatchesExpected`, `rowPitchMatchesExpected`, `rgbMax`, `rgbChannelValuesAboveOne`, and the center/sample pixel. A valid `rgba16F` format and the expected buffer length confirm the layout, but do not alone prove that the compositor preserved HDR values. Compare the same visible content and approximate pixel coordinates with the existing native WGC EXR capture. Keep the target image still during the comparison; a full-monitor capture includes all visible windows and overlays.

## Integration design for the cursor loupe

The capture loop must be independent of pointer movement. The native side owns the WGC frame pool and retains only the latest valid frame/texture. A pointer update supplies only source coordinates and magnification; it must not start a capture, read back a 4K frame, or write a file.

The intended division of work is:

1. **Electron main/native capture owner:** starts and stops capture on demand and owns the latest WGC frame. The current EXR-writing path is diagnostic only and must not run in the live path.
2. **GPU crop:** for each loupe position, use the latest frame texture and GPU-side crop/scale. Do not copy the complete 3840×2160 FP16 frame to JavaScript or CPU memory for every pointer event.
3. **Separate loupe surface:** render the loupe in a separate native overlay/window or an equivalent surface excluded from the capture source. A DOM loupe inside the captured window would be captured again and could feed back into later frames.
4. **HDR-preserving output:** keep FP16/scRGB through the crop and render path. A normal PNG/canvas conversion is not an acceptable substitute because it can discard values above 1.0.
5. **Lifecycle:** start capture only while the loupe is enabled and the normal image view is active; stop it when disabled, entering fullscreen, leaving the image view, or closing the window. Overlay changes are reflected by the next naturally delivered WGC frame.

### Next native integration milestone

Before wiring UI controls, change the capture target from the whole monitor to the Light Matter window and validate that WGC still returns FP16/scRGB while capturing the rendered image plus its Info/Histogram overlays. The eventual loupe must be a separate capture-excluded surface; otherwise the magnifier can appear recursively in its own source. Only after that test passes should the frame cache and GPU crop be connected to Electron IPC.

## Current limitation

This is still a capture-format proof of concept. It does not yet capture the Light Matter window, expose a native API to Electron, or render a loupe. The 3-second burst measures frame delivery; it is not a requirement to recapture on mouse movement.

## DXGI Desktop Duplication comparison (new)

The separate `dxgi-capture` executable reproduces the ShareX-HDR acquisition setup without changing the existing WGC test:

- Selects the DXGI output containing the mouse cursor.
- Creates the D3D11 device on that output's adapter.
- Calls `IDXGIOutput5::DuplicateOutput1` once with the ordered format list `R16G16B16A16_FLOAT`, then `B8G8R8A8_UNORM` (FP16 first, BGRA8 fallback).
- Acquires one frame, reports the actual texture format and timings, and copies only a centered 800×600 region to a staging texture.
- Saves FP16 as linear scRGB EXR or BGRA8 as BMP. The duplication interface remains alive through the region copy/readback.

Build both executables as before. Run the DXGI comparison with HDR enabled and the mouse over the target HDR monitor:

\`\`\`powershell
.\\build\\Release\\dxgi-capture.exe .\\dxgi-region
\`\`\`

This test intentionally does not reuse a session across separate process invocations. It isolates the key difference from the old LumaScope DXGI test: the combined ordered format list rather than three independent format attempts. It also measures the one-time setup, first-frame wait, and region readback separately. The existing `hdr-capture.exe` remains the WGC control.


## Persistent DXGI loupe pipe server

The `lumascope-dxgi-loupe` target builds the same DXGI acquisition path as a
long-running binary-pipe service. Start it with:

```powershell
.\build\Release\lumascope-dxgi-loupe.exe --server
```

The service selects the monitor under the cursor once, opens one
`DuplicateOutput1` FP16/scRGB session, and keeps it alive until its stdout pipe
is closed or the process is terminated. It emits a 16-byte little-endian header
followed by tightly packed RGBA16F bytes for each frame:

- `LSRD`: ready message; width=268, height=268, payload length=0.
- `LSFR`: frame message; monotonically increasing sequence, width=268,
  height=268, payload length=268×268×8 bytes.
- The crop is centered on the current cursor position and clamped to the
  selected monitor bounds. Only the 268×268 region is copied to CPU memory.
- A crop is emitted only when the cursor position changes or DXGI reports a
  new desktop image (`LastPresentTime`). Pointer-only updates do not trigger a
  crop when the cursor position is unchanged; desktop updates refresh the crop
  even while the cursor is stationary. DXGI waits up to one second for the next
  update instead of polling continuously.
- stdout is binary-only; diagnostics are redirected to stderr.

The pipe service is an initial native transport milestone. It is not yet wired
to Electron's `Loupe.sample` IPC or packaged with the desktop application.

## DXGI GPU-only loupe crop loop

The DXGI executable also has a `--loupe` diagnostic mode. It keeps one Desktop Duplication session alive for three seconds and:

- Copies the cursor-centered **268×268 FP16 region directly from each acquired desktop texture** into a small D3D11 GPU texture before releasing the duplication frame.
- Uses DXGI frame notifications, including pointer updates, to drive crop updates; it does not start a new capture for each mouse event.
- Uses a three-slot D3D11 staging ring to read back only the small FP16 crop asynchronously while the loop runs. Completed crops are copied into CPU buffers; if all three slots are still busy, that readback is skipped and counted.
- Never copies the full desktop texture or reads the full desktop frame back to CPU memory.

Run on the HDR monitor with the cursor over that monitor:

```powershell
cmake --build build --config Release
.\build\Release\dxgi-capture.exe --loupe .\dxgi-loupe
```

The report separates frame acquisitions/timeouts, frames reporting mouse updates, GPU crop submission, and asynchronous small-crop readback. It reports completed/skipped readbacks, bytes copied, and cumulative/maximum Map+memcpy time. GPU command submission timings are not GPU completion timings. This diagnostic validates the GPU data path and cursor-driven crop reuse, but it does not yet share the D3D11 texture with Electron/WebGPU or implement the production overlay.
