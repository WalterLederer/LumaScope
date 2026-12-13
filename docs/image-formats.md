# Supported image formats

[Back to README](../README.md)

The Help reference contains **16 format entries: 9 HDR-capable entries, 7 SDR entries and 7 decoder families**. Bit depth is per channel unless stated otherwise. HDR capability is format- and file-dependent; the presence of a format in this table does not mean every file using that extension contains HDR data.

| Format | Extensions | HDR path | Full-size cache | Bit depth | Decoder / conversion path | Details |
| --- | --- | --- | --- | --- | --- | --- |
| AVIF | `.avif` | Yes | Yes | 8, 10 or 12 bit/channel | wasm-vips / libvips; custom PQ/HLG to scRGB for HDR | HDR preview for Rec. 2020 PQ and HLG profiles. |
| BMP | `.bmp` | No | No | 1, 4, 8, 16, 24 or 32 bit/pixel | Chromium / Electron | Raster bitmap format. |
| GIF | `.gif` | No | No | Up to 8 bit indexed colour | Chromium / Electron | Palette-based raster format; animation is supported by the image viewer. |
| HEIF / HEIC | `.heif`, `.heic` | Yes | Yes | 8 bit SDR; HDR 10 bit and above | libheif-js + wasm-vips; custom PQ/HLG HDR path | HDR preview for Rec. 2020 PQ and HLG profiles. |
| JPEG | `.jpg`, `.jpeg` | No, normally SDR | No | 8 bit/channel | Chromium / Electron | Raster image, usually SDR. Ultra HDR JPEG is listed separately because it carries a gain map. |
| JPEG XL | `.jxl` | Yes, when present and exposed by decoder | No | 8–16 bit integer; 16/32 bit float | Chromium / Electron | Supports high bit depth and HDR where the file and decoder expose it. |
| JPEG XR | `.jxr` | Yes | Yes | 8/16 bit integer; 16/32 bit float | jpegxr + wasm-vips; HDR converted to scRGB/JPEG for display | High-bit-depth and floating-point images use the HDR display path. |
| OpenEXR | `.exr` | Yes | Yes | 16 bit half or 32 bit float | exrs; EXR converted to scRGB/JPEG for display | HDR; the viewer currently uses the standard RGB channels. |
| OHSP Spectral Measurement | `.ohsp` | No | Yes | 601 IEEE-754 32-bit floating-point spectral samples | Custom OHSP-350SF binary parser; wavelength-coloured spectrum chart | [OHSP file format](ohsp-format.md) |
| PNG | `.png` | Yes, for supported high-bit-depth content | No | 1/2/4/8/16 bit/channel | Chromium / Electron | Lossless raster format with transparency and high-bit-depth support. |
| Camera RAW (DNG / Panasonic RW2 / RAW) | `.dng`, `.rw2`, `.raw` | Conditional: Samsung Expert RAW Linear DNG can contain extended-range sensor data; never infer HDR from `.dng` alone | Yes | Depends on camera and capture app; Samsung Expert RAW documents Linear DNG as 16-bit | LibRaw WASM; developed to linear RGB and converted to scRGB / Ultra HDR JPEG | Includes Panasonic RW2 files. The generic `.raw` extension is accepted, but decoding depends on the file variant being supported by LibRaw. See the Samsung Expert RAW note below. |
| Radiance HDR | `.hdr` | Yes | Yes | 32 bit RGBE per pixel | wasm-vips / libvips; expanded to floating-point RGB and converted for display | Radiance RGBE image format. |
| SVG | `.svg` | No | No | Not applicable | Chromium / Electron | Vector graphics; rasterized for display at the required size. |
| TIFF | `.tif`, `.tiff` | Yes, depending on file | Yes | Depends on file; common 8/16 bit integer and float variants | wasm-vips / libvips; custom HDR conversion path | 16-bit HDR TIFF images use the HDR display path; other TIFFs are converted for display. |
| Ultra HDR JPEG | `.jpg`, `.jpeg` | Yes, when an embedded gain map is supported | No | 8 bit base image + HDR gain map | Chromium / Electron native image path | JPEG with an embedded gain map; HDR is displayed when the image contains a supported gain map. |
| WebP | `.webp` | No | No | 8 bit/channel | Chromium / Electron | Lossy or lossless raster format with transparency and animation. |


## Samsung Expert RAW DNG and HDR

Samsung Galaxy phones can create DNG files through more than one capture path. **The `.dng` extension alone does not identify an HDR capture.** In particular, a DNG saved by the standard Samsung Camera app's Pro mode is a camera RAW file; it must not automatically be classified as HDR.

Samsung's separate **Expert RAW** app saves both a JPEG and a **Linear DNG** file. Samsung describes this output as 16-bit Linear DNG and positions Expert RAW for high-dynamic-range photography. This is the Samsung capture path to use when testing HDR-capable Samsung DNG files. It does not mean that every Expert RAW image necessarily contains recoverable values above reference white, or that every file has explicit HDR metadata. LumaScope must inspect and decode the actual RAW sample data and relevant metadata; it must not set `isHdr` solely because the file is a DNG or came from Expert RAW.

The Samsung Galaxy S25 Ultra sample examined during development was a 4000 × 3000, DNG 1.6 linear RGB file. Its metadata reported `PhotometricInterpretation=LINEAR_RAW`, 12-bit samples (`WhiteLevel=4095`) and `BaselineExposure=0 EV`. This is a concrete device/sample observation, not a universal specification for all S25 Ultra captures or other models. It also illustrates why the decoder must use the file's actual bit depth and white level rather than assuming a nominal 16-bit container means 16-bit sample precision.

Samsung lists Expert RAW availability for multiple Galaxy generations, including the S25/S24/S23/S22 series, S21 Ultra, S20 Ultra, Note20 Ultra and several Z Fold/Z Flip models. Availability is model- and region-dependent; the Galaxy Store listing on the individual device is authoritative. Compatibility with Expert RAW does not by itself guarantee identical DNG characteristics or HDR headroom across models.

**Implementation rule:** keep generic DNG/RAW development separate from HDR detection. Preserve the RAW decoder's linear data and camera white-level information where available. Only enable the HDR display path when the decoded image and metadata provide verifiable evidence of extended-range values; do not infer HDR from the extension, camera brand, model, or app name alone.

References:
- [Samsung: Expert RAW app (supported Galaxy models and app workflow)](https://www.samsung.com/de/support/mobile-devices/expert-raw-app-nutzen/)
- [Samsung: Professional photography with Galaxy Expert RAW (Linear DNG 16-bit and HDR positioning)](https://www.samsung.com/at/support/mobile-devices/professionelle-fotografie-mit-der-galaxy-expert-raw-app/)
- [Samsung Canada: Expert RAW saves JPEG and RAW (Linear DNG 16-bit)](https://www.samsung.com/ca/support/mobile-devices/professional-photography-with-galaxy-expert-raw-app/)

## Decoder notes

The application uses several decoding families:

- **Chromium / Electron** for formats handled by the browser image decoder.
- **wasm-vips / libvips** for AVIF, Radiance HDR, TIFF and parts of the HDR conversion pipeline.
- **libheif-js + wasm-vips** for HEIF and HEIC.
- **jpegxr** for JPEG XR decoding and conversion.
- **exrs** for OpenEXR.
- **LibRaw WASM** for camera RAW files, including DNG and Panasonic RW2; `.raw` files are accepted when their variant is supported by LibRaw.
- **Custom OHSP parser** for OHSP-350SF spectral measurement files.

Some formats use an intermediate converted image for display. The full-size cache column indicates whether LumaScope generates and manages a full-size converted cache entry for that format; it does not indicate whether the original file is modified.


## Dynamic image detail table

The image detail view is database-backed and uses virtualized row rendering so that very large file collections can be displayed without creating a DOM row for every file. Only the viewport range plus a small overscan is rendered at once. See [Dynamic database-backed image detail table](image-detail-table.md) for the rendering strategy, database information and scalability details.
