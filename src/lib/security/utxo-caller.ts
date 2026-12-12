export function isAllowedUtxoCaller(request: Request): boolean {
  // Browser scripts cannot set Sec-Fetch-* headers; keep referrers private.
  // This is a browser-origin guard, not authentication against non-browser clients.
  if (request.headers.get("sec-fetch-site") === "same-origin") return true;
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  const host = request.headers.get("host") ?? "";
  const source = origin ?? (referer ? safeOrigin(referer) : null);
  if (!source) return false;
  let sourceHost = "";
  try {
    sourceHost = new URL(source).host;
  } catch {
    return false;
  }
  if (sourceHost && sourceHost === host) return true;
  if (
    source === "capacitor://localhost" ||
    source === "ionic://localhost" ||
    source === "https://localhost"
  ) {
    return true;
  }
  if (new Set(["hme-mobile.lovable.app", "mobile.honest.money"]).has(sourceHost)) return true;
  if (source.startsWith("chrome-extension://")) return true;
  if (process.env.NODE_ENV !== "production" && sourceHost.endsWith(".lovable.app")) return true;
  return false;
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}
