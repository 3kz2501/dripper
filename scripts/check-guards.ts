// 監査で直した安全確認を、通信なしで確かめる。
//   bun run scripts/check-guards.ts
// 1. API キーは、入力したときのサーバー(オリジン)にだけ送る
// 2. 署名者(signerFor)が、壊れた署名・別のアカウントの署名を弾く
// 3. 短いパスワードでは暗号化しない
// 4. リレーは wss://(と localhost の ws://)だけ
import { finalizeEvent, generateSecretKey, getPublicKey } from "nostr-tools/pure";
import * as nip19 from "nostr-tools/nip19";
import { importLocalAccount, setPasswordPrompt, signerFor } from "../src/nostr";
import { isValidRelay } from "../src/core/policy";
import { SystemOneHttpBrewer } from "../src/brew/systemone";

let fail = 0;
const check = (name: string, ok: boolean) => {
  if (!ok) fail++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
};
const rejects = async (p: Promise<unknown>) => p.then(() => false, () => true);

// ---- 1. API キーの送り先 ----
{
  const sent: (string | null)[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push((init.headers as Record<string, string>).Authorization ?? null);
    return new Response(JSON.stringify({ answers: {} }), { status: 200 });
  }) as typeof fetch;
  const req = { state: "x", questions: { a: { type: "noul" as const, instructions: "y" } } };
  const same = new SystemOneHttpBrewer({ baseUrl: "https://api.example.com/", apiKey: "K", keyOrigin: "https://api.example.com", model: "" });
  await same.brew(req);
  check("同じサーバーにはキーを送る", sent.at(-1) === "Bearer K");
  const other = new SystemOneHttpBrewer({ baseUrl: "https://evil.example.net", apiKey: "K", keyOrigin: "https://api.example.com", model: "" });
  await other.brew(req);
  check("別のサーバーにはキーを送らない", sent.at(-1) === null);
  check("別のサーバー用のキーなら開始時にエラー", await rejects(other.init(() => {})));
  const none = new SystemOneHttpBrewer({ baseUrl: "https://api.example.com", apiKey: "K", model: "" });
  await none.brew(req);
  check("送り先の記録が無いキーは送らない", sent.at(-1) === null);
}

// ---- 2. 署名者の確認 ----
{
  const tpl = { kind: 1, created_at: 1, tags: [], content: "hi" };
  const mine = generateSecretKey();
  const theirs = generateSecretKey();
  const pubkey = getPublicKey(mine);
  // 拡張機能からはメッセージ経由で届くので、finalizeEvent が付ける「検証済み」の印(Symbol)は落ちる。JSON を通して同じ状態にする
  const fake = (ev: unknown) => ((globalThis as { window?: unknown }).window = {
    nostr: { getPublicKey: async () => pubkey, signEvent: async () => JSON.parse(JSON.stringify(ev)) },
  });
  const signer = signerFor({ type: "nip07", pubkey });
  fake(finalizeEvent(tpl, mine));
  check("正しい署名は通す", !(await rejects(signer.sign(tpl))));
  fake(finalizeEvent(tpl, theirs));
  check("別のアカウントの署名は弾く", await rejects(signer.sign(tpl)));
  fake({ ...finalizeEvent(tpl, mine), content: "書き換え" });
  check("書き換えられた署名は弾く", await rejects(signer.sign(tpl)));
}

// ---- 3. パスワードの長さ ----
{
  const nsec = nip19.nsecEncode(generateSecretKey());
  setPasswordPrompt(async () => "short");
  check("短いパスワードでは暗号化しない", await rejects(importLocalAccount(nsec)));
  setPasswordPrompt(async () => "long enough password");
  const a = await importLocalAccount(nsec);
  check("8 文字以上なら暗号化する", !!a && a.type === "local" && !!a.ncryptsec);
}

// ---- 4. リレーの URL ----
for (const [url, want] of [
  ["wss://nos.lol", true],
  ["wss://relay.example.com/path", true],
  ["ws://localhost:7777", true],
  ["ws://127.0.0.1:7777", true],
  ["ws://relay.damus.io", false],
  ["ws://192.168.1.10", false],
  ["https://nos.lol", false],
  ["nos.lol", false],
  ["javascript:alert(1)", false],
] as const) check(`リレー ${url} → ${want ? "使える" : "使えない"}`, isValidRelay(url) === want);

console.log(fail ? `${fail} failed` : "all passed");
if (fail) process.exit(1);
