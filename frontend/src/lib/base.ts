// The path the app is served under. At the root of a host it is ''. Behind a
// reverse proxy that serves the app under a path (say /sbf), the server
// writes that path into the page it sends (<meta name="sbf-base">), and
// everything the browser addresses on the server goes through withBase().

const fromPage = typeof document === 'undefined' ? '' : (document.querySelector('meta[name="sbf-base"]')?.getAttribute('content') ?? '');

/** '' at the root, otherwise "/sbf" (no trailing slash). */
export const BASE: string = /^(\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/.test(fromPage) ? fromPage : '';

/** A path on this server ("/api/…", "/scorm/…", "/c/…", "/agents/…") as the browser reaches it. Other URLs are returned as they are. */
export function withBase(path: string): string;
export function withBase(path: string | null | undefined): string | undefined;
export function withBase(path: string | null | undefined): string | undefined {
  if (!path) return path ?? undefined;
  return BASE && path.startsWith('/') && !path.startsWith('//') && !path.startsWith(`${BASE}/`) ? BASE + path : path;
}
