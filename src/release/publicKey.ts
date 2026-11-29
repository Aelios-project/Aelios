// Ed25519 public keys that release bundles must be signed with, as base64 of the raw 32 bytes.
// `npm run release:keygen` adds one; the private key stays on the publisher's computer.
// A Worker installs a bundle only when one of these keys verifies its signature, so a release page
// that someone else changed cannot install anything. To move to a new key, ship a release that lists
// both keys and is signed with the old one, then sign later releases with the new one.
export const RELEASE_PUBLIC_KEYS: readonly string[] = [
  "4/zGMQBS1afDbn0tKwesjs5LRcJYQdqMntqpUYkscEY="
];
