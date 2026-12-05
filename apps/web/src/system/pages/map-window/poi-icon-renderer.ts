/** Shared SVG marker artwork for POIs without an assigned SVG icon. */
export function createPoiFallbackCircleDataUrl(color: string): string {
  const safeColor = /^#[0-9a-f]{6}$/i.test(color) ? color : '#8a8175';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 24 24">'
    + '<circle cx="12" cy="12" r="10.5" fill="' + safeColor + '" stroke="#ffffff" stroke-width="1.5"/>'
    + '</svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}
