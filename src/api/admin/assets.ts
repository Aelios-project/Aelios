import { ADMIN_ASSETS } from "./assets.generated";

export const ADMIN_ASSETS_PREFIX = "/admin/assets/";

export function handleAdminAsset(request: Request, pathname: string): Response {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { allow: "GET, HEAD", "cache-control": "no-store" } });
  }
  const name = pathname.slice(ADMIN_ASSETS_PREFIX.length);
  if (!Object.hasOwn(ADMIN_ASSETS, name)) {
    return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  }

  const asset = ADMIN_ASSETS[name];
  const version = new URL(request.url).searchParams.get("v");
  const etag = `"${asset.hash}"`;
  const headers = {
    "content-type": asset.contentType,
    "cache-control": version === asset.hash ? "public, max-age=31536000, immutable" : "public, max-age=300, must-revalidate",
    etag,
    "x-content-type-options": "nosniff"
  };
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : asset.body, { headers });
}
