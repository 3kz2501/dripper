// core/pipeline.ts(判定待ちの列・上限・前処理)の property-based テスト。
// 守りたいこと: どんなに流されても上限を超えない / 新しい投稿が残る / 取り出しは一番新しいもの。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  BoundedSet, enqueueBounded, grind, MAX_CONTENT, MAX_EXAMPLES, MAX_QUEUE_LIMIT, questionFor, recipesFor, takeNewest, trimOldest,
  worthExpanding, type Prepared,
} from "../src/core/pipeline";
import type { Feedback, GrindConfig, Recipe } from "../src/core/types";
import { event, hex64, nasty } from "./arb";

const prepared = event().map((ev): Prepared => ({ ev, state: ev.content }));

describe("enqueueBounded / takeNewest", () => {
  test("列は上限を超えず、捨てられたのは残ったどれよりも古い投稿だけ", () => {
    fc.assert(fc.property(fc.array(prepared, { maxLength: 60 }), fc.integer({ min: -5, max: 30 }), (items, max) => {
      const q: Prepared[] = [];
      let dropped = 0;
      for (const it of items) dropped += enqueueBounded(q, it, max);
      const limit = Math.max(1, Math.min(MAX_QUEUE_LIMIT, Math.floor(max) || 1));
      expect(q.length).toBe(Math.min(items.length, limit));
      expect(dropped).toBe(items.length - q.length);
      // 残ったものは、全体の新しい順の上位(created_at の多重集合として比べる)
      const keep = items.map((i) => i.ev.created_at).sort((a, b) => b - a).slice(0, q.length);
      expect(q.map((i) => i.ev.created_at).sort((a, b) => b - a)).toEqual(keep);
    }));
  });
  test("上限は MAX_QUEUE_LIMIT を超えない(設定で極端な値を入れても)", () => {
    const q: Prepared[] = [];
    const ev = { id: "", pubkey: "", created_at: 0, kind: 1, tags: [], content: "", sig: "" };
    for (let i = 0; i < MAX_QUEUE_LIMIT + 10; i++) enqueueBounded(q, { ev: { ...ev, created_at: i }, state: "" }, Infinity);
    expect(q.length).toBe(MAX_QUEUE_LIMIT);
  });
  test("takeNewest は一番新しいものを取り出し、列を1つ減らす。全部取り出すと新しい順になる", () => {
    fc.assert(fc.property(fc.array(prepared, { maxLength: 40 }), (items) => {
      const q = [...items];
      const out: number[] = [];
      for (let it = takeNewest(q); it; it = takeNewest(q)) out.push(it.ev.created_at);
      expect(out).toEqual(items.map((i) => i.ev.created_at).sort((a, b) => b - a));
      expect(q.length).toBe(0);
      expect(takeNewest(q)).toBeUndefined();
    }));
  });
});

describe("BoundedSet / trimOldest", () => {
  test("上限を超えず、最近追加したものは覚えている。add は新しいときだけ true", () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 30 }), { maxLength: 200 }), fc.integer({ min: 1, max: 20 }), (xs, max) => {
      const s = new BoundedSet<number>(max);
      for (const x of xs) {
        const had = s.has(x);
        expect(s.add(x)).toBe(!had);
        expect(s.has(x)).toBe(true);
        expect(s.size).toBeLessThanOrEqual(max);
      }
    }));
  });
  test("trimOldest は上限まで、古く入れたものから消す", () => {
    fc.assert(fc.property(fc.uniqueArray(fc.integer(), { maxLength: 50 }), fc.nat({ max: 60 }), (keys, max) => {
      const m = new Map(keys.map((k) => [k, k]));
      trimOldest(m, max);
      expect([...m.keys()]).toEqual(keys.slice(Math.max(0, keys.length - max)));
    }));
  });
});

const grindCfg: fc.Arbitrary<GrindConfig> = fc.record({
  minLength: fc.nat({ max: 50 }),
  langOnly: fc.boolean(),
  skipReplies: fc.boolean(),
  muteWords: fc.array(fc.string({ maxLength: 5 }), { maxLength: 3 }),
  mutedAuthors: fc.array(hex64, { maxLength: 3 }),
  skipBots: fc.boolean(),
  maxQueue: fc.integer({ min: 10, max: 5000 }),
});

describe("grind / worthExpanding", () => {
  test("通したものは、ミュート・長さ・注意書き・ミュート語の条件をすべて満たす", () => {
    fc.assert(fc.property(event(), nasty, grindCfg, fc.constantFrom("ja", "en") as fc.Arbitrary<"ja" | "en">, (e, state, g, lang) => {
      if (!grind(e, state, g, lang)) return;
      expect(g.mutedAuthors).not.toContain(e.pubkey);
      expect(state.length).toBeGreaterThanOrEqual(g.minLength);
      expect(state.length).toBeLessThanOrEqual(MAX_CONTENT);
      expect(e.tags.some((t) => t[0] === "content-warning")).toBe(false);
      for (const w of g.muteWords) if (w) expect(state.toLowerCase()).not.toContain(w.toLowerCase());
      if (g.skipReplies) expect(e.tags.some((t) => t[0] === "e" && t[3] !== "mention")).toBe(false);
    }));
  });
  test("ミュートした人の投稿は、どんな中身でも通さない・引用も取りに行かない", () => {
    fc.assert(fc.property(event(), nasty, grindCfg, (e, state, g) => {
      const muted = { ...g, mutedAuthors: [...g.mutedAuthors, e.pubkey] };
      expect(grind(e, state, muted, "ja")).toBe(false);
      expect(worthExpanding(e, muted)).toBe(false);
    }));
  });
  test("長すぎる本文は判定しない", () => {
    fc.assert(fc.property(event(), grindCfg, (e, g) => {
      const big = "あ".repeat(MAX_CONTENT + 1);
      expect(grind(e, big, { ...g, minLength: 0, langOnly: false, muteWords: [], mutedAuthors: [] }, "ja")).toBe(false);
      expect(worthExpanding({ ...e, content: big }, g)).toBe(false);
    }), { numRuns: 20 });
  });
});

const recipe: fc.Arbitrary<Recipe> = fc.record({
  id: fc.constantFrom("r1", "r2", "r3"),
  name: fc.string({ maxLength: 10 }),
  instructions: fc.string({ maxLength: 20 }),
  // 上限(200 件)を超える場合も必ず試すよう、大きな配列を混ぜる(fast-check は既定では短い配列を多く作るため)
  examples: fc.oneof(fc.array(fc.string({ maxLength: 10 }), { maxLength: 10 }), fc.array(fc.string({ maxLength: 3 }), { minLength: 190, maxLength: 260 })),
  tags: fc.array(fc.constantFrom("coffee", "Coffee", "tea", "nostr"), { maxLength: 3 }),
  threshold: fc.double({ min: 0, max: 1, noNaN: true }),
  enabled: fc.boolean(),
});

describe("recipesFor / questionFor", () => {
  test("有効な Recipe だけ。タグ由来なら、タグ(大文字小文字は区別しない)が一致するものだけ", () => {
    fc.assert(fc.property(fc.array(recipe, { maxLength: 5 }), prepared, fc.boolean(), fc.array(fc.constantFrom("coffee", "COFFEE", "tea", "x"), { maxLength: 3 }), (rs, p, viaTag, ts) => {
      const item = { ...p, viaTag, ev: { ...p.ev, tags: ts.map((x) => ["t", x]) } };
      const got = recipesFor(rs, item);
      for (const r of got) expect(r.enabled).toBe(true);
      if (!viaTag) expect(got).toEqual(rs.filter((r) => r.enabled));
      else for (const r of got) expect(r.tags.some((x) => ts.some((y) => y.toLowerCase() === x.toLowerCase()))).toBe(true);
    }));
  });
  const fb: fc.Arbitrary<Feedback> = fc.record({
    recipeId: fc.constantFrom("r1", "r2"),
    eventId: hex64,
    content: fc.string({ maxLength: 10 }),
    score: fc.double({ min: 0, max: 1, noNaN: true }),
    backend: fc.constant("x"),
    label: fc.constantFrom(0, 1) as fc.Arbitrary<0 | 1>,
    at: fc.nat(),
  });
  test("例は上限以内で、その Recipe の 👍 は正例・👎 は負例にだけ入る", () => {
    const fbs = fc.oneof(fc.array(fb, { maxLength: 10 }), fc.array(fb, { minLength: 400, maxLength: 900 }));
    fc.assert(fc.property(recipe, fbs, (r, fbs) => {
      const q = questionFor(r, fbs);
      expect(q.examples!.pos.length).toBeLessThanOrEqual(MAX_EXAMPLES);
      expect(q.examples!.neg.length).toBeLessThanOrEqual(MAX_EXAMPLES);
      const mine = fbs.filter((f) => f.recipeId === r.id);
      expect(q.examples!.neg).toEqual(mine.filter((f) => f.label === 0).map((f) => f.content).slice(-MAX_EXAMPLES));
      expect(q.examples!.pos).toEqual([...r.examples, ...mine.filter((f) => f.label === 1).map((f) => f.content)].slice(-MAX_EXAMPLES));
    }));
  });
});
