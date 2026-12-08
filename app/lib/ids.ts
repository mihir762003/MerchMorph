/**
 * Generates a permanent, spreadsheet-safe identifier with a domain prefix.
 * Uses Web Crypto (available in both Node.js >=20 and browsers) so client editors
 * and server pipelines share identical ID generation without Node-only imports.
 */
function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

export function generateImportId(prefix: "PRD" | "VAR" | "IMG"): string {
  return `MM-${prefix}-${randomHex(6)}`;
}

export function slugifyHandle(input: string, fallback = "product"): string {
  const cleaned = input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  return cleaned || `${fallback}-${randomHex(3).toLowerCase()}`;
}
