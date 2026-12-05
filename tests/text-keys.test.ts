// core/text.ts・core/keys.ts と、残りの小さな処理(プロフィールの項目・判定器の識別子・Recipe の互換性)のテスト。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import * as nip19 from "nostr-tools/nip19";
import { npubOf, shortNpub, toHexPubkey } from "../src/core/keys";
import { mergeProfileContent, parseProfileRaw, profileFieldsOf } from "../src/core/profile";
import { brewerInfo, compat, parseShared, toShared } from "../src/core/recipe";
import { backendKey, defaultSettings, migrateSettings } from "../src/core/settings";
import { buildState, clampForDisplay, cleanName, MAX_QUOTES, plainText, quoteRefs, segments } from "../src/core/text";
import type { BackendConfig, Recipe } from "../src/core/types";
import { hex64, nasty } from "./arb";

describe("clampForDisplay(表示する本文の上限)", () => {
  test("上限以内・元の本文の先頭部分・絵文字を途中で切らない。切らなかったときは元のまま", () => {
    fc.assert(fc.property(nasty, fc.integer({ min: 1, max: 50 }), (s, max) => {
      const { text, truncated } = clampForDisplay(s, max);
      expect(text.length).toBeLessThanOrEqual(max);
      expect(s.startsWith(text)).toBe(true);
      expect(truncated).toBe(s.length > max);
      if (!truncated) expect(text).toBe(s);
      // 切った端に、サロゲートペアの前半だけが残らない(元の本文にもともと半端な文字があった場合は除く)
      if (truncated && /[\ud800-\udbff]$/.test(text)) expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(s)).toBe(true);
    }));
  });
});

// 上のテストの入力では「ちょうど絵文字の途中で切れる」場合が少ないので、必ずそうなる入力で確かめる
describe("絵文字のちょうど途中で切れるとき", () => {
  const plain = fc.string({ unit: fc.constantFrom("a", "あ", " ", "x"), maxLength: 30 });
  const emoji = fc.constantFrom("😀", "🍣", "𠮷", "👍");
  test("clampForDisplay も cleanName も、半端な文字を残さない", () => {
    fc.assert(fc.property(plain, emoji, plain, (pre, e, post) => {
      const s = `${pre}${e}${post}`;
      const max = pre.length + 1; // 絵文字(2つの符号単位)の1つ目の直後で切れる
      expect(clampForDisplay(s, max).text.isWellFormed()).toBe(true);
      const clean = `x${pre.replace(/\s+/g, " ")}${e}${post}`;
      expect(cleanName(clean, clean.indexOf(e) + 1).isWellFormed()).toBe(true);
    }));
  });
});

describe("本文の解析", () => {
  const ref = fc.oneof(
    hex64.map((pk) => ({ s: `nostr:${nip19.npubEncode(pk)}`, kind: "mention" as const, id: pk })),
    hex64.map((pk) => ({ s: `nostr:${nip19.nprofileEncode({ pubkey: pk })}`, kind: "mention" as const, id: pk })),
    hex64.map((id) => ({ s: `nostr:${nip19.noteEncode(id)}`, kind: "quote" as const, id })),
    hex64.map((id) => ({ s: `nostr:${nip19.neventEncode({ id, relays: ["wss://evil.example"] })}`, kind: "quote" as const, id })),
  );
  const words = fc.array(fc.string({ maxLength: 8 }).map((s) => s.replace(/[\s:]/g, "_")), { maxLength: 4 });
  test("segments: 本物の参照は、正しい公開鍵・ID として取り出せる(リレーのヒントは使わない)", () => {
    fc.assert(fc.property(fc.array(ref, { minLength: 1, maxLength: 4 }), words, (refs, ws) => {
      const content = refs.map((r, i) => `${ws[i] ?? ""} ${r.s}`).join(" ");
      const segs = segments(content).filter((s) => s.t === "mention" || s.t === "quote");
      expect(segs.map((s) => (s.t === "mention" ? { kind: "mention", id: s.pubkey } : { kind: "quote", id: (s as { id: string }).id })))
        .toEqual(refs.map((r) => ({ kind: r.kind, id: r.id })));
    }));
  });
  test("quoteRefs: ID は hex・重複なし・最大件数以内。本文の引用と q タグの両方から", () => {
    fc.assert(fc.property(fc.array(ref, { maxLength: 6 }), fc.array(hex64, { maxLength: 4 }), (refs, qs) => {
      const got = quoteRefs({ content: refs.map((r) => r.s).join(" "), tags: qs.map((q) => ["q", q]) });
      expect(got.length).toBeLessThanOrEqual(MAX_QUOTES);
      expect(new Set(got.map((g) => g.id)).size).toBe(got.length);
      for (const g of got) expect(g.id).toMatch(/^[0-9a-f]{64}$/);
      const want = [...new Set([...refs.filter((r) => r.kind === "quote").map((r) => r.id), ...qs])].slice(0, MAX_QUOTES);
      expect(got.map((g) => g.id)).toEqual(want);
    }));
  });
  test("plainText は URL を残さず、2回かけても同じ。buildState は本文と引用の実質の本文だけ", () => {
    const withUrl = fc.tuple(nasty, fc.webUrl(), nasty).map(([a, u, b]) => `${a} ${u} ${b}`);
    fc.assert(fc.property(withUrl, fc.array(withUrl, { maxLength: 3 }), (c, qs) => {
      const p = plainText(c);
      expect(p).not.toMatch(/https?:\/\/[^\s<>"]/);
      expect(plainText(p)).toBe(p);
      const st = buildState({ content: c }, qs.map((content) => ({ content })));
      expect(st).not.toMatch(/https?:\/\/[^\s<>"]/);
      if (p) expect(st.startsWith(p)).toBe(true);
    }));
  });
});

describe("公開鍵の表記", () => {
  test("hex → npub → hex、nprofile・nostr: 付き・大文字の hex も同じ公開鍵になる", () => {
    fc.assert(fc.property(hex64, (pk) => {
      const npub = npubOf(pk);
      expect(npub.startsWith("npub1")).toBe(true);
      expect(toHexPubkey(npub)).toBe(pk);
      expect(toHexPubkey(`nostr:${npub}`)).toBe(pk);
      expect(toHexPubkey(` ${pk.toUpperCase()} `)).toBe(pk);
      expect(toHexPubkey(nip19.nprofileEncode({ pubkey: pk }))).toBe(pk);
      const short = shortNpub(pk);
      expect(npub.startsWith(short.slice(0, 10))).toBe(true);
      expect(npub.endsWith(short.slice(-4))).toBe(true);
    }));
  });
  test("公開鍵でないもの(nsec・note・壊れた文字列)は null。例外を出さない", () => {
    fc.assert(fc.property(fc.oneof(nasty, hex64.map((h) => nip19.noteEncode(h)), fc.uint8Array({ minLength: 32, maxLength: 32 }).map((b) => nip19.nsecEncode(b))), (s) => {
      const got = toHexPubkey(s);
      if (got !== null) expect(got).toMatch(/^[0-9a-f]{64}$/);
      if (s.startsWith("nsec1") || s.startsWith("note1")) expect(got).toBeNull();
    }));
  });
  test("壊れた hex でも npubOf・shortNpub は例外を出さない", () => {
    fc.assert(fc.property(nasty, (s) => {
      expect(typeof npubOf(s)).toBe("string");
      expect(typeof shortNpub(s)).toBe("string");
    }));
  });
});

describe("プロフィールの項目", () => {
  const f = fc.record({ name: fc.string({ minLength: 1, maxLength: 10 }), about: fc.string({ maxLength: 10 }), picture: fc.string({ maxLength: 10 }), lud16: fc.string({ maxLength: 10 }) });
  test("編集した項目は、書いて読み戻すと同じ(往復)", () => {
    fc.assert(fc.property(fc.dictionary(fc.string({ maxLength: 10 }), fc.jsonValue()), f, (raw, fields) => {
      const back = parseProfileRaw(JSON.stringify(mergeProfileContent(raw, fields)));
      expect(back).not.toBeNull();
      expect(profileFieldsOf(back!)).toEqual(fields);
    }));
  });
  test("オブジェクトでない kind:0 は書き換えに使わない", () => {
    fc.assert(fc.property(fc.oneof(nasty, fc.jsonValue().filter((j) => !j || typeof j !== "object" || Array.isArray(j)).map((j) => JSON.stringify(j))), (c) => {
      const r = parseProfileRaw(c);
      if (r) expect(typeof r === "object" && !Array.isArray(r)).toBe(true);
    }));
  });
});

describe("判定器の識別子・Recipe の互換性", () => {
  const backend = fc.record({
    kind: fc.constantFrom("embed-browser", "laya-browser", "nli-browser", "systemone-http") as fc.Arbitrary<BackendConfig["kind"]>,
    embedModel: fc.constantFrom("Xenova/multilingual-e5-small", "other/embed"),
    device: fc.constantFrom("auto", "webgpu", "wasm") as fc.Arbitrary<"auto" | "webgpu" | "wasm">,
  }).map(({ kind, embedModel, device }): BackendConfig => {
    const b = defaultSettings("ja", () => "x").backend;
    return { ...b, kind, embed: { ...b.embed, model: embedModel, device }, laya: { ...b.laya, device }, nli: { ...b.nli, device } };
  });
  test("backendKey: device の違いでは変わらず、使うモデルの違いでは変わる", () => {
    fc.assert(fc.property(backend, (b) => {
      expect(backendKey({ ...b, embed: { ...b.embed, device: "wasm" }, nli: { ...b.nli, device: "wasm" }, laya: { ...b.laya, device: "wasm" } })).toBe(backendKey(b));
      expect(backendKey(b).startsWith(`${b.kind}:`)).toBe(true);
      if (b.kind === "embed-browser") expect(backendKey({ ...b, embed: { ...b.embed, model: `${b.embed.model}2` } })).not.toBe(backendKey(b));
      expect(brewerInfo(b).kind).toBe(b.kind);
    }));
  });
  test("compat: 学習済みモデルが今の環境で使えるときだけ ok", () => {
    const recipe: Recipe = { id: "r", name: "名前", instructions: "説明", examples: ["例"], tags: ["t"], threshold: 0.4, enabled: true };
    fc.assert(fc.property(backend, fc.boolean(), fc.constantFrom("Xenova/multilingual-e5-small", "other/embed", "third/embed"), (b, withModel, embedder) => {
      const sr = toShared(recipe, withModel ? { embedder, dim: 1, w: "AAAAAA==", b: 0, pos: 1, neg: 1 } : null, brewerInfo(b));
      const c = compat(sr, b);
      if (!withModel) expect(c.level).toBe("plain");
      else if (embedder !== b.embed.model) expect(c.level).toBe("partial");
      else expect(c.level).toBe(b.kind === "embed-browser" ? "ok" : "switch");
      // 書き出した Recipe は、読み戻せる
      const back = parseShared(JSON.stringify(sr));
      expect(back?.name).toBe(recipe.name);
      expect(back?.model?.embedder ?? null).toBe(withModel ? embedder : null);
    }));
  });
  test("保存した Recipe の取り込み元・学習済みモデル・公開の記録は、読み戻しても残る", () => {
    const base = defaultSettings("ja", () => "id");
    fc.assert(fc.property(hex64, fc.string({ maxLength: 10 }), fc.nat(), (pk, name, at) => {
      const r: Recipe = {
        id: "r1", name, instructions: "x", examples: [], tags: [], threshold: 0.5, enabled: true,
        prior: { embedder: "m", w: "AAAAAA==", dim: 1, b: 0.5 },
        origin: { pubkey: pk, d: "dripper:recipe:r1", name },
        published: { at, pubkey: pk },
      };
      expect(migrateSettings({ ...base, recipes: [r] }, base).recipes).toEqual([r]);
    }));
  });
});
