// property-based テスト(fast-check)。ランダムな入力で「どんな入力でも守られるべき性質」を確かめる。通信なし。
//   bun test
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { getPublicKey } from "nostr-tools/pure";
import { decrypt, encrypt } from "nostr-tools/nip49";
import { bytesToHex } from "nostr-tools/utils";
import { cleanName, inLang, quoteRefs, segments } from "../src/core/text";
import { npubOf, toHexPubkey } from "../src/core/keys";
import { grind } from "../src/core/pipeline";
import { isSafeEndpoint, isValidRelay, ncryptsecHeader } from "../src/core/policy";
import { parseShared } from "../src/core/recipe";
import { toggleFeedback } from "../src/core/settings";
import type { Feedback, GrindConfig, NostrEvent, SharedRecipe } from "../src/core/types";

// 制御文字・文字の向きを変える文字(cleanName が取り除くもの)
const BAD_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/;
// 危ない文字を多めに混ぜた文字列
const nasty = fc.string({
  unit: fc.oneof(fc.string({ minLength: 1, maxLength: 1 }), fc.constantFrom("\n", "\r", "\t", "‮", "​", "﻿", "\u0000", " ", "あ", "😀")),
  maxLength: 300,
});
const hex64 = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(bytesToHex);

describe("cleanName", () => {
  test("制御文字が残らず、上限の長さを超えず、前後に空白がない", () => {
    fc.assert(fc.property(nasty, fc.integer({ min: 1, max: 100 }), (s, max) => {
      const out = cleanName(s, max);
      expect(BAD_CHARS.test(out)).toBe(false);
      expect(out.length).toBeLessThanOrEqual(max);
      expect(out).toBe(out.trim());
      expect(/\s\s/.test(out)).toBe(false);
      // 絵文字などが途中で切れた、半端な文字が残らない
      if (s.isWellFormed()) expect(out.isWellFormed()).toBe(true);
    }));
  });
  test("2回かけても変わらない(冪等)", () => {
    fc.assert(fc.property(nasty, fc.integer({ min: 1, max: 100 }), (s, max) => {
      const once = cleanName(s, max);
      expect(cleanName(once, max)).toBe(once);
    }));
  });
});

describe("toHexPubkey / npubOf", () => {
  test("hex → npub → hex で元に戻る", () => {
    fc.assert(fc.property(hex64, (hex) => {
      expect(toHexPubkey(npubOf(hex))).toBe(hex);
      expect(toHexPubkey(`nostr:${npubOf(hex)}`)).toBe(hex);
      expect(toHexPubkey(hex.toUpperCase())).toBe(hex);
    }));
  });
  test("どんな文字列でも例外を出さず、null か 64 桁の hex を返す", () => {
    fc.assert(fc.property(nasty, (s) => {
      const r = toHexPubkey(s);
      expect(r === null || /^[0-9a-f]{64}$/.test(r)).toBe(true);
    }));
  });
});

describe("segments / quoteRefs", () => {
  // nostr: 参照を含まない本文なら、text と url をつなげると元の本文に戻る
  const plain = fc.array(fc.oneof(
    nasty.map((s) => s.replace(/nostr:/g, "")),
    fc.webUrl(),
  ), { maxLength: 8 }).map((xs) => xs.join(" "));
  test("参照のない本文は、分割してつなげると元に戻る", () => {
    fc.assert(fc.property(plain, (content) => {
      const segs = segments(content);
      expect(segs.map((s) => ("v" in s ? s.v : "")).join("")).toBe(content);
      for (const s of segs) if (s.t === "url") expect(/^https?:\/\//.test(s.v)).toBe(true);
    }));
  });
  test("note 参照はすべて引用として取り出され、引用は最大3件", () => {
    fc.assert(fc.property(fc.array(hex64, { maxLength: 6 }), nasty, (ids, filler) => {
      const notes = ids.map((id) => `nostr:${encodeNote(id)}`).join(" ");
      const ev = { content: `${filler.replace(/nostr:/g, "")} ${notes}`, tags: [] } as unknown as NostrEvent;
      const refs = quoteRefs(ev);
      expect(refs.length).toBeLessThanOrEqual(3);
      expect(refs.length).toBe(Math.min(3, new Set(ids).size));
      for (const r of refs) expect(ids).toContain(r.id);
    }));
  });
});

import * as nip19 from "nostr-tools/nip19";
const encodeNote = (id: string) => nip19.noteEncode(id);

describe("isValidRelay / isSafeEndpoint", () => {
  const host = fc.oneof(fc.domain(), fc.constantFrom("localhost", "127.0.0.1", "[::1]", "192.168.1.10", "10.0.0.1"));
  const scheme = fc.constantFrom("wss", "ws", "https", "http", "ftp", "javascript", "file");
  test("リレー: wss か、localhost への ws だけ", () => {
    fc.assert(fc.property(scheme, host, fc.option(fc.integer({ min: 1, max: 65535 })), (sc, h, port) => {
      const url = `${sc}://${h}${port ? `:${port}` : ""}/`;
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(h);
      expect(isValidRelay(url)).toBe(sc === "wss" || (sc === "ws" && local));
    }));
  });
  test("/v1/systemone: https か、localhost への http だけ", () => {
    fc.assert(fc.property(scheme, host, (sc, h) => {
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(h);
      expect(isSafeEndpoint(`${sc}://${h}/`)).toBe(sc === "https" || (sc === "http" && local));
    }));
  });
  test("どんな文字列でも例外を出さない", () => {
    fc.assert(fc.property(nasty, (s) => {
      isValidRelay(s);
      isSafeEndpoint(s);
    }));
  });
});

describe("parseShared(他人が公開した Recipe)", () => {
  const anyShape = fc.oneof(
    nasty,
    fc.json(),
    fc.record({
      v: fc.oneof(fc.constant(1), fc.anything()),
      name: fc.oneof(nasty, fc.anything()),
      instructions: fc.oneof(nasty, fc.anything()),
      examples: fc.oneof(fc.array(fc.oneof(nasty, fc.anything()), { maxLength: 80 }), fc.anything()),
      tags: fc.oneof(fc.array(fc.oneof(nasty, fc.anything()), { maxLength: 40 }), fc.anything()),
      threshold: fc.oneof(fc.double(), fc.anything()),
      model: fc.anything(),
      brewer: fc.oneof(fc.record({ kind: nasty, model: nasty }), fc.anything()),
    }, { requiredKeys: [] }).map((o) => JSON.stringify(o)),
  );
  test("どんな入力でも例外を出さず、返す値は上限と形を守る", () => {
    fc.assert(fc.property(anyShape, (content) => {
      const r = parseShared(content);
      if (!r) return;
      expect(r.v).toBe(1);
      for (const [s, max] of [[r.name, 100], [r.instructions, 1000]] as const) {
        expect(s.length).toBeGreaterThan(0);
        expect(s.length).toBeLessThanOrEqual(max);
        expect(BAD_CHARS.test(s)).toBe(false);
      }
      expect(r.examples.length).toBeLessThanOrEqual(50);
      expect(r.tags.length).toBeLessThanOrEqual(20);
      for (const x of r.examples) expect(x.length <= 500 && !BAD_CHARS.test(x)).toBe(true);
      for (const x of r.tags) expect(x.length <= 50 && !BAD_CHARS.test(x)).toBe(true);
      expect(r.threshold >= 0 && r.threshold <= 1).toBe(true);
    }), { numRuns: 500 });
  });
  // すでにきれいな Recipe は、公開して読み込むと同じものに戻る
  const clean = (max: number) => nasty.map((s) => cleanName(s, max)).filter((s) => s.length > 0);
  const recipe: fc.Arbitrary<SharedRecipe> = fc.record({
    v: fc.constant(1 as const),
    name: clean(100),
    instructions: clean(1000),
    examples: fc.array(clean(500), { maxLength: 50 }),
    tags: fc.array(clean(50), { maxLength: 20 }),
    threshold: fc.double({ min: 0, max: 1, noNaN: true }),
    model: fc.constant(null),
    brewer: fc.option(fc.record({ kind: clean(50), model: clean(200) }), { nil: undefined }),
  });
  test("きれいな Recipe は JSON にして読み込むと元に戻る", () => {
    fc.assert(fc.property(recipe, (r) => {
      const back = parseShared(JSON.stringify(r));
      expect(back).toEqual({ ...r, threshold: Object.is(r.threshold, -0) ? 0 : r.threshold });
    }));
  });
});

describe("NIP-49 と ncryptsec の先頭の読み取り", () => {
  test("暗号化して戻すと元の鍵になり、版と logn が正しく読める", () => {
    fc.assert(fc.property(
      fc.uint8Array({ minLength: 32, maxLength: 32 }).filter((b) => b.some((x) => x !== 0)),
      fc.string({ minLength: 8, maxLength: 40 }),
      fc.integer({ min: 1, max: 10 }),
      (sk, pw, logn) => {
        let pub: string;
        try { pub = getPublicKey(sk); } catch { return; } // 曲線の範囲外の鍵(ほぼ起きない)
        const enc = encrypt(sk, pw.normalize("NFKC"), logn);
        expect(ncryptsecHeader(enc)).toEqual({ version: 2, logn });
        expect(getPublicKey(decrypt(enc, pw.normalize("NFKC")))).toBe(pub);
      },
    ), { numRuns: 40 });
  });
  test("ncryptsec の先頭の読み取りは、どんな文字列でも例外を出さない", () => {
    fc.assert(fc.property(nasty, (s) => {
      const h = ncryptsecHeader(s);
      expect(h === null || (h.version >= 0 && h.version <= 255 && h.logn >= 0 && h.logn <= 255)).toBe(true);
    }));
  });
});

describe("toggleFeedback", () => {
  const fb = fc.record({
    recipeId: fc.constantFrom("r1", "r2"), eventId: fc.constantFrom("e1", "e2", "e3"),
    content: fc.string(), score: fc.double({ min: 0, max: 1, noNaN: true }), backend: fc.constant("b"),
    label: fc.constantFrom(0 as const, 1 as const), at: fc.nat(),
  });
  test("同じ Recipe × 投稿の記録は1件まで", () => {
    fc.assert(fc.property(fc.array(fb, { maxLength: 30 }), (ops) => {
      let list: Feedback[] = [];
      for (const f of ops) list = toggleFeedback(list, f);
      const keys = list.map((f) => `${f.recipeId}:${f.eventId}`);
      expect(new Set(keys).size).toBe(keys.length);
    }));
  });
  test("まだ無い記録を2回押すと元に戻る", () => {
    fc.assert(fc.property(fc.array(fb, { maxLength: 10 }), fb, (ops, f) => {
      let list: Feedback[] = [];
      for (const o of ops) list = toggleFeedback(list, o);
      list = list.filter((x) => !(x.recipeId === f.recipeId && x.eventId === f.eventId));
      expect(toggleFeedback(toggleFeedback(list, f), f)).toEqual(list);
    }));
  });
});

describe("loadSettings", () => {
  const mem = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, v),
    removeItem: (k: string) => void mem.delete(k),
  };
  test("保存内容が何であっても例外を出さず、使えないリレーを残さない", async () => {
    const { loadSettings } = await import("../src/store");
    const saved = fc.oneof(nasty, fc.json(), fc.record({
      lang: fc.anything(), relays: fc.oneof(fc.array(fc.oneof(fc.webUrl(), fc.constantFrom("ws://evil.example", "wss://nos.lol"), fc.anything())), fc.anything()),
      grind: fc.oneof(fc.record({ japaneseOnly: fc.boolean(), minLength: fc.nat() }, { requiredKeys: [] }), fc.anything()),
      backend: fc.oneof(fc.record({ systemone: fc.record({ baseUrl: fc.webUrl(), apiKey: fc.string() }) }), fc.anything()),
    }, { requiredKeys: [] }).map((o) => JSON.stringify(o)));
    fc.assert(fc.property(saved, (raw) => {
      mem.set("dripper.settings.v1", raw);
      const s = loadSettings();
      expect(["ja", "en"]).toContain(s.lang);
      expect(Array.isArray(s.relays)).toBe(true);
      for (const r of s.relays) expect(isValidRelay(r)).toBe(true);
      expect(typeof s.grind.langOnly).toBe("boolean");
      expect("japaneseOnly" in s.grind).toBe(false);
    }), { numRuns: 300 });
  });
});

describe("grind / inLang", () => {
  const g = (o: Partial<GrindConfig> = {}): GrindConfig => ({
    minLength: 0, langOnly: false, skipReplies: false, muteWords: [], mutedAuthors: [], skipBots: false, maxQueue: 200, ...o,
  });
  const ev = (pubkey: string, tags: string[][] = []) => ({ id: "x", pubkey, created_at: 0, kind: 1, tags, content: "", sig: "" });
  test("ミュートした人・content-warning 付き・短すぎる投稿は必ず落とす", () => {
    fc.assert(fc.property(hex64, nasty, (pk, state) => {
      expect(grind(ev(pk), state, g({ mutedAuthors: [pk] }), "ja")).toBe(false);
      expect(grind(ev(pk, [["content-warning", ""]]), state, g(), "ja")).toBe(false);
      expect(grind(ev(pk), state, g({ minLength: state.length + 1 }), "en")).toBe(false);
    }));
  });
  test("ミュートした語を含む投稿は、大文字小文字に関係なく落とす", () => {
    const word = fc.stringMatching(/^[a-zA-Zぁ-ん]{1,10}$/);
    fc.assert(fc.property(hex64, nasty, word, nasty, (pk, before, w, after) => {
      expect(grind(ev(pk), `${before}${w.toUpperCase()}${after}`, g({ muteWords: [w.toLowerCase()] }), "ja")).toBe(false);
    }));
  });
  test("かなを含む投稿は日本語、含まなければ日本語ではない", () => {
    fc.assert(fc.property(nasty, (s) => {
      expect(inLang(`${s}あ`, "ja")).toBe(true);
      expect(inLang(s.replace(/[぀-ヿ㐀-鿿]/g, ""), "ja")).toBe(false);
    }));
  });
});
