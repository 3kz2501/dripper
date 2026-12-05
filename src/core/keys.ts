// 公開鍵の表記の変換(hex / npub / nprofile)。純粋な処理だけ。
import * as nip19 from "nostr-tools/nip19";

export const HEX64 = /^[0-9a-f]{64}$/;

/** npub / nprofile / hex(大文字も可)/ nostr: 付き を hex pubkey に。不正なら null。 */
export function toHexPubkey(s: string): string | null {
  const v = s.trim().replace(/^nostr:/, "");
  if (/^[0-9a-f]{64}$/i.test(v)) return v.toLowerCase();
  try {
    const d = nip19.decode(v);
    const pk = d.type === "npub" ? (d.data as string) : d.type === "nprofile" ? (d.data as { pubkey: string }).pubkey : null;
    return pk && HEX64.test(pk) ? pk : null;
  } catch {
    return null;
  }
}

export function npubOf(hex: string): string {
  try {
    return nip19.npubEncode(hex);
  } catch {
    return hex;
  }
}

export function shortNpub(hex: string): string {
  try {
    const n = nip19.npubEncode(hex);
    return `${n.slice(0, 10)}…${n.slice(-4)}`;
  } catch {
    return hex.slice(0, 8);
  }
}
