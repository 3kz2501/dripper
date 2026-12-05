// NIP-49(パスワードによる秘密鍵の暗号化)の動作確認。通信なし。
//   bun scripts/check-nip49.ts
import { decrypt, encrypt } from "nostr-tools/nip49";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";

const sk = generateSecretKey();
const t0 = performance.now();
const enc = encrypt(sk, "correct horse".normalize("NFKC"), 16);
const t1 = performance.now();
const dec = decrypt(enc, "correct horse".normalize("NFKC"));
const t2 = performance.now();

let fail = 0;
console.log("形式:", enc.slice(0, 10), "長さ", enc.length);
const roundTrip = getPublicKey(dec) === getPublicKey(sk);
if (!roundTrip) fail++;
console.log("往復で同じ鍵に戻るか:", roundTrip);
console.log("暗号化 ms:", Math.round(t1 - t0), "/ 復号 ms:", Math.round(t2 - t1));
try {
  decrypt(enc, "wrong password");
  fail++;
  console.log("違うパスワード: 拒否されない(問題あり)");
} catch {
  console.log("違うパスワード: 拒否された(正常)");
}

// src/nostr.ts の ncryptsecHeader と同じ読み方で、版と logn が正しく読めるか
const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
function header(s: string) {
  const words = [...s.slice(s.lastIndexOf("1") + 1)].map((c) => CHARSET.indexOf(c));
  let acc = 0, bits = 0;
  const bytes: number[] = [];
  for (const w of words.slice(0, 4)) {
    acc = (acc << 5) | w;
    bits += 5;
    while (bits >= 8 && bytes.length < 2) { bits -= 8; bytes.push((acc >> bits) & 0xff); }
  }
  return { version: bytes[0], logn: bytes[1] };
}
for (const logn of [8, 16, 20]) {
  const h = header(encrypt(sk, "pw", logn));
  const ok = h.version === 2 && h.logn === logn;
  if (!ok) fail++;
  console.log(`logn=${logn} で作ったもの → 読めた値: 版 ${h.version} / logn ${h.logn}`, ok ? "(正常)" : "(問題あり)");
}
console.log(fail ? `${fail} failed` : "all passed");
if (fail) process.exit(1);
