# Garmin IMG renderer

This helper embeds the GPXSee map core to decode Garmin IMG maps and render transparent 256px XYZ PNG tiles for LumaScope.

- Upstream: https://github.com/tumic0/GPXSee
- Maintained fork: https://github.com/WalterLederer/GPXSee
- Upstream base revision: `3174126804d9728e23f97eb56e9f53344fcdaa3d`
- Pinned fork revision: `1a9527a5158439f2ddc13f5bd6b9fb010fafa444`
- License: GPL-3.0-only
- Upstream license and third-party notices: `vendor/gpxsee/licence.txt`

GPXSee's IMGMap automatically loads consecutive sidecar overlays named `map.img.1`, `map.img.2`, and so on. The helper accepts the primary `.img` paths only.
