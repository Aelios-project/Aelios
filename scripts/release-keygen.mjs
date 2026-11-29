// Creates the Ed25519 key pair that release bundles are signed with.
//
//   npm run release:keygen                      # private key in ~/.config/aelios-release/ed25519-private.pem
//   npm run release:keygen -- --out <path>      # somewhere else
//
// The private key stays on this computer and must never be committed. The public key is added to
// src/release/publicKey.ts, which has to be committed and released before Workers trust it.
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
export const PUBLIC_KEY_FILE = resolve(root, "src", "release", "publicKey.ts");
// Shared with Aelios-resident's releases (its scripts/release.mjs), so one key signs both.
export const DEFAULT_KEY_PATH = resolve(homedir(), ".config", "aelios-release", "ed25519-private.pem");

/** Raw 32-byte Ed25519 public key, base64, from a key object. */
export function rawPublicKey(key) {
  return key.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
}

/** The base64 keys listed in a publicKey.ts source. */
export function listedKeys(source) {
  const list = /RELEASE_PUBLIC_KEYS[^=]*=\s*\[([\s\S]*?)\]/.exec(source)?.[1] ?? "";
  return [...list.matchAll(/"([A-Za-z0-9+/]{43}=)"/g)].map(match => match[1]);
}

/** publicKey.ts with `key` added to the list. */
export function withKey(source, key) {
  const keys = [...new Set([...listedKeys(source), key])];
  return source.replace(/(RELEASE_PUBLIC_KEYS[^=]*=\s*\[)[\s\S]*?(\])/,
    (_, open, close) => `${open}\n${keys.map(item => `  "${item}"`).join(",\n")}\n${close}`);
}

function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--out");
  const out = resolve(at >= 0 ? args[at + 1] ?? "" : process.env.AELIOS_RELEASE_KEY?.trim() || DEFAULT_KEY_PATH);
  if (!relative(root, out).startsWith("..")) throw new Error("私钥不能放在仓库目录里，换一个位置（--out）。");
  if (existsSync(out)) throw new Error(`${out} 已经有一把私钥了，不会覆盖。要换新钥匙，先把旧的挪走。`);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" });
  const raw = rawPublicKey(publicKey);
  writeFileSync(PUBLIC_KEY_FILE, withKey(readFileSync(PUBLIC_KEY_FILE, "utf8"), raw));
  console.log(`私钥：${out}（只在这台电脑上，记得另存一份备份，千万别提交、别发给别人）`);
  console.log(`公钥：${raw}，已写进 src/release/publicKey.ts`);
  console.log("下一步：提交 src/release/publicKey.ts 并推到 git.dan9.si，然后照常 npm run release:bundle 发版本。");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
