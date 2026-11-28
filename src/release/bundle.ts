// Release bundles: finding the latest one on the upstream Forgejo, downloading it, checking its
// signature and reading it. Nothing here knows about /admin, D1 or the Worker that runs it, so an
// installer page can use the same code.
import { object } from "../gateway/config";
import { RELEASE_PUBLIC_KEYS } from "./publicKey";

declare const __AELIOS_RELEASE__: unknown;

export const BUNDLE_NAME = "aelios-worker.json";
export const SIGNATURE_NAME = `${BUNDLE_NAME}.sig`;
export const BUNDLE_FORMAT = "aelios-worker-bundle";
const MAX_BUNDLE_BYTES = 50 * 1024 * 1024;
const MAX_SIGNATURE_BYTES = 1024;

export const MODULE_CONTENT_TYPES: Record<string, string> = {
  esm: "application/javascript+module",
  commonjs: "application/javascript",
  compiled_wasm: "application/wasm",
  text: "text/plain",
  data: "application/octet-stream"
};

/** A repository on the upstream Forgejo: its web address and its API address. */
export type ReleaseSource = { url: string; api: string };
export type Release = { tag: string; commit: string };
export type LatestRelease = { tag: string; bundleUrl: string; signatureUrl: string };
export type Module = { name: string; type: string; content: string; encoding?: "base64" };
export type Migration = { name: string; sql: string };
export type Bundle = {
  tag: string;
  commit: string;
  worker: {
    main_module: string;
    compatibility_date: string;
    compatibility_flags: string[];
    crons: string[];
    vars: Record<string, unknown>;
    bindings: { type: string; name: string }[];
  };
  migrations: Migration[];
  modules: Module[];
};

export class ReleaseFailure extends Error {
  constructor(reason: string, readonly detail?: string) {
    super(reason);
  }
}

/** The release this bundle was built from. `npm run release:bundle` defines it; other builds leave it out. */
export function embeddedRelease(): Release | null {
  let value: unknown;
  try {
    value = typeof __AELIOS_RELEASE__ === "undefined" ? undefined : __AELIOS_RELEASE__;
  } catch {
    return null;
  }
  if (!object(value) || typeof value.tag !== "string" || !value.tag || typeof value.commit !== "string" ||
    !/^[a-f\d]{40}$/i.test(value.commit)) return null;
  return { tag: value.tag, commit: value.commit.toLowerCase() };
}

/** The keys this code trusts. Empty until the publisher has run `npm run release:keygen`. */
export function releasePublicKeys(): readonly string[] {
  return RELEASE_PUBLIC_KEYS;
}

/** -1, 0 or 1 for tags like v1.2.3; null when either is not a plain version. */
export function compareTags(a: string, b: string): number | null {
  const parse = (tag: string) => /^v?(\d+)\.(\d+)\.(\d+)$/i.exec(tag)?.slice(1).map(Number);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  return 0;
}

/** Only files served by the upstream itself are downloaded. */
function upstreamFile(source: ReleaseSource, value: unknown): string | null {
  try {
    const url = new URL(String(value));
    return url.origin === new URL(source.url).origin && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

export async function latestRelease(source: ReleaseSource): Promise<LatestRelease> {
  let data: unknown;
  try {
    const response = await fetch(`${source.api}/releases/latest`, {
      headers: { accept: "application/json", "user-agent": "Aelios-updater" }, redirect: "manual",
      signal: AbortSignal.timeout(15_000)
    });
    if (!response.ok) throw new Error("status");
    data = await response.json();
  } catch {
    throw new ReleaseFailure("release_unavailable");
  }
  if (!object(data) || typeof data.tag_name !== "string" || !data.tag_name) throw new ReleaseFailure("release_unavailable");
  const assets = Array.isArray(data.assets) ? data.assets.filter(object) : [];
  const asset = (name: string) => upstreamFile(source, assets.find(item => item.name === name)?.browser_download_url);
  const bundleUrl = asset(BUNDLE_NAME);
  const signatureUrl = asset(SIGNATURE_NAME);
  if (!bundleUrl || !signatureUrl) throw new ReleaseFailure("release_incomplete", data.tag_name);
  return { tag: data.tag_name, bundleUrl, signatureUrl };
}

async function download(url: string, limit: number): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(url, { headers: { "user-agent": "Aelios-updater" }, signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new ReleaseFailure("release_unavailable");
  }
  if (!response.ok) throw new ReleaseFailure("release_unavailable");
  if (Number(response.headers.get("content-length") ?? 0) > limit) throw new ReleaseFailure("bundle_invalid", "too large");
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > limit) throw new ReleaseFailure("bundle_invalid", "too large");
  return bytes;
}

function base64Bytes(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value.trim()), char => char.charCodeAt(0));
  } catch {
    return null;
  }
}

/** True when one of `keys` (raw Ed25519 public keys, base64) signed exactly these bytes. */
export async function verifySignature(bytes: ArrayBuffer, signature: string, keys: readonly string[]): Promise<boolean> {
  const sig = base64Bytes(signature);
  if (sig?.length !== 64) return false;
  for (const encoded of keys) {
    const raw = base64Bytes(encoded);
    if (raw?.length !== 32) continue;
    try {
      const key = await crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
      if (await crypto.subtle.verify({ name: "Ed25519" }, key, sig, bytes)) return true;
    } catch {
      // A key this runtime cannot read verifies nothing.
    }
  }
  return false;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === "string");

/** Rejects anything that is not a bundle this code knows how to install. */
export function parseBundle(text: string, tag: string): Bundle {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new ReleaseFailure("bundle_invalid", "not JSON");
  }
  const fail = (why: string): never => { throw new ReleaseFailure("bundle_invalid", why); };
  if (!object(data) || data.format !== BUNDLE_FORMAT) return fail("format");
  if (data.version !== 1) return fail(`bundle version ${String(data.version)}`);
  if (data.tag !== tag) return fail("tag does not match the release");
  if (typeof data.commit !== "string" || !/^[a-f\d]{40}$/i.test(data.commit)) return fail("commit");
  const worker = data.worker;
  if (!object(worker) || typeof worker.main_module !== "string") return fail("main module");
  if (typeof worker.compatibility_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(worker.compatibility_date)) return fail("compatibility date");
  if (!strings(worker.compatibility_flags) || !strings(worker.crons) || !object(worker.vars)) return fail("worker config");
  if (!Array.isArray(worker.bindings) || !worker.bindings.every(item => object(item) &&
    typeof item.type === "string" && typeof item.name === "string" && item.name)) return fail("bindings");
  if (!Array.isArray(data.migrations) || !data.migrations.every(item => object(item) && typeof item.sql === "string" &&
    typeof item.name === "string" && /^[\w.-]+\.sql$/.test(item.name))) return fail("migrations");
  if (!Array.isArray(data.modules) || !data.modules.length || !data.modules.every(item => object(item) &&
    typeof item.name === "string" && item.name && !item.name.startsWith("/") && !item.name.split("/").includes("..") &&
    typeof item.content === "string" && MODULE_CONTENT_TYPES[item.type] !== undefined &&
    (item.encoding === undefined || item.encoding === "base64"))) return fail("modules");
  if (!data.modules.some(item => item.name === worker.main_module && item.type === "esm")) return fail("main module");
  return {
    tag: data.tag, commit: data.commit.toLowerCase(),
    worker: {
      main_module: worker.main_module, compatibility_date: worker.compatibility_date,
      compatibility_flags: worker.compatibility_flags, crons: worker.crons, vars: worker.vars,
      bindings: worker.bindings.map(item => ({ type: String(item.type), name: String(item.name) }))
    },
    migrations: data.migrations.map(item => ({ name: String(item.name), sql: String(item.sql) })),
    modules: data.modules.map(item => ({ name: String(item.name), type: String(item.type), content: String(item.content),
      ...(item.encoding === "base64" ? { encoding: "base64" as const } : {}) }))
  };
}

/**
 * Downloads the release bundle and its signature, and reads the bundle only when one of `keys`
 * signed it. Anyone who can change the release page can change a checksum next to the bundle, but
 * not the signature, because the private key never leaves the publisher's computer.
 */
export async function fetchBundle(latest: LatestRelease, keys: readonly string[] = releasePublicKeys()): Promise<Bundle> {
  if (!keys.length) throw new ReleaseFailure("release_key_missing");
  const signature = new TextDecoder().decode(await download(latest.signatureUrl, MAX_SIGNATURE_BYTES));
  const bytes = await download(latest.bundleUrl, MAX_BUNDLE_BYTES);
  if (!await verifySignature(bytes, signature, keys)) throw new ReleaseFailure("signature_invalid");
  return parseBundle(new TextDecoder().decode(bytes), latest.tag);
}
