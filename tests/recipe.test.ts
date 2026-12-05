// core/recipe.ts(公開 Recipe の読み書き)の property-based テスト。
// 守りたいこと: 他人の content を読んでも例外を出さず上限を守る / 往復で中身が変わらない /
//               一覧は届く順番に関係なく同じ / 未来の日時・署名の壊れたもの・取り消し済みは出さない。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  dTagOf, FUTURE_SKEW_SEC, nextCreatedAt, parseShared, RECIPE_KIND, recipeIdOfD, recipeTemplate, selectPublishedRecipes,
  unpublishTemplates,
} from "../src/core/recipe";
import { encodeWeights } from "../src/core/learn";
import type { NostrEvent, SharedRecipe } from "../src/core/types";
import { hex64, nasty, nowSec } from "./arb";

const RELAYS = ["wss://relay.example"];
const word = fc.string({ minLength: 1, maxLength: 30 }).map((s) => s.replace(/[\u0000-\u001f\u007f-\u009f\s]/g, "x"));

/** parseShared がそのまま受け付ける、きれいな SharedRecipe。 */
const shared: fc.Arbitrary<SharedRecipe> = fc.record({
  v: fc.constant(1 as const),
  name: word,
  instructions: word,
  examples: fc.array(word, { maxLength: 10 }),
  tags: fc.array(word, { maxLength: 5 }),
  threshold: fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
  model: fc.option(fc.integer({ min: 1, max: 8 }).chain((dim) => fc.record({
    embedder: word,
    dim: fc.constant(dim),
    w: fc.float32Array({ minLength: dim, maxLength: dim, noNaN: true, min: -10, max: 10 }).map(encodeWeights),
    b: fc.double({ min: -10, max: 10, noNaN: true }).map((x) => x + 0),
    pos: fc.nat({ max: 1000 }),
    neg: fc.nat({ max: 1000 }),
  })), { nil: null }),
  brewer: fc.option(fc.record({ kind: word, model: word }), { nil: undefined }),
});

describe("parseShared", () => {
  test("自分で書き出したものは、読み戻すと同じ(往復)", () => {
    fc.assert(fc.property(shared, (s) => {
      const got = parseShared(JSON.stringify(s));
      const want = s.brewer === undefined ? (({ brewer: _, ...rest }) => rest)(s) : s;
      expect(got).toEqual(want as SharedRecipe);
    }));
  });
  test("どんな JSON でも例外を出さず、返すなら上限・型・範囲を満たす", () => {
    const junk = fc.oneof(
      nasty,
      fc.jsonValue().map((j) => JSON.stringify(j)),
      fc.record({ v: fc.constant(1), name: fc.anything(), instructions: fc.anything(), examples: fc.anything(), tags: fc.anything(), threshold: fc.anything(), model: fc.anything(), brewer: fc.anything() }).map((j) => JSON.stringify(j)),
      fc.record({ v: fc.constant(1), name: nasty, instructions: nasty, examples: fc.array(nasty, { maxLength: 80 }), threshold: fc.double() }).map((j) => JSON.stringify(j)),
    );
    fc.assert(fc.property(junk, (c) => {
      const r = parseShared(c);
      if (!r) return;
      expect(r.v).toBe(1);
      expect(r.name.length).toBeGreaterThan(0);
      expect(r.name.length).toBeLessThanOrEqual(100);
      expect(r.instructions.length).toBeLessThanOrEqual(1000);
      expect(r.examples.length).toBeLessThanOrEqual(50);
      expect(r.tags.length).toBeLessThanOrEqual(20);
      expect(r.threshold >= 0 && r.threshold <= 1).toBe(true);
      // 改行・文字の向きを変える文字などは残らない(確認画面に偽の行を書き込めない)
      for (const s of [r.name, r.instructions, ...r.examples, ...r.tags]) expect(s).not.toMatch(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/);
    }), { numRuns: 1000 });
  });
  test("大きすぎる content は読まない", () => {
    expect(parseShared(JSON.stringify({ v: 1, name: "a", instructions: "b", examples: ["x".repeat(300_000)] }))).toBeNull();
  });
});

describe("日時", () => {
  test("公開・取り消しのイベントは、前に公開した日時より必ず新しい", () => {
    fc.assert(fc.property(nowSec, fc.option(fc.integer({ min: 0, max: 2_100_000_000 }), { nil: undefined }), shared, fc.string({ maxLength: 20 }), hex64, (now, last, s, id, pk) => {
      const at = nextCreatedAt(now, last);
      expect(at).toBeGreaterThanOrEqual(now);
      if (last !== undefined) expect(at).toBeGreaterThan(last);
      expect(recipeTemplate(id, s, now, last).created_at).toBe(at);
      const [tomb, del] = unpublishTemplates(pk, id, now, last);
      expect(tomb.created_at).toBe(at);
      expect(del.created_at).toBe(at);
      // 取り消しの版は空で、#dripper タグを外す。削除依頼は同じ Recipe を指す
      expect(tomb.content).toBe("");
      expect(tomb.tags.some((t) => t[0] === "t")).toBe(false);
      expect(del.tags).toContainEqual(["a", `${RECIPE_KIND}:${pk}:${dTagOf(id)}`]);
    }));
  });
  test("d タグと Recipe の id は往復する", () => {
    fc.assert(fc.property(fc.string(), (id) => expect(recipeIdOfD(dTagOf(id))).toBe(id)));
  });
});

describe("selectPublishedRecipes", () => {
  const authors = fc.constantFrom("a".repeat(64), "b".repeat(64));
  const ids = fc.constantFrom("r1", "r2");
  const now = 1_800_000_000;
  const ev = fc.record({
    id: hex64,
    pubkey: authors,
    created_at: fc.integer({ min: now - 1000, max: now + 2 * FUTURE_SKEW_SEC }),
    kind: fc.constantFrom(RECIPE_KIND, RECIPE_KIND, RECIPE_KIND, 1),
    d: fc.oneof(ids.map(dTagOf), fc.constant("other:app")),
    content: fc.oneof(shared.map((s) => JSON.stringify(s)), fc.constant(""), nasty),
    sig: fc.boolean().map((ok) => (ok ? "ok" : "bad")),
  }).map(({ d, ...e }): NostrEvent => ({ ...e, tags: [["d", d]] }));
  const verify = (e: NostrEvent) => e.sig === "ok";
  const opts = { nowSec: now, relays: RELAYS, verify };

  test("届く順番を入れ替えても、結果は同じ", () => {
    fc.assert(fc.property(fc.array(ev, { maxLength: 25 }).chain((evs) => fc.tuple(fc.constant(evs), fc.shuffledSubarray(evs, { minLength: evs.length, maxLength: evs.length }))), ([evs, shuffled]) => {
      const key = (xs: ReturnType<typeof selectPublishedRecipes>) => xs.map((x) => `${x.pubkey}:${x.d}:${x.createdAt}`).sort();
      // 同じ人・同じ Recipe・同じ日時の版が複数あると、どれが残るかは決まらないので、その場合は除く
      const k = new Set(evs.map((e) => `${e.pubkey}:${e.tags[0][1]}:${e.created_at}`));
      fc.pre(k.size === evs.length);
      expect(key(selectPublishedRecipes(shuffled, opts))).toEqual(key(selectPublishedRecipes(evs, opts)));
    }));
  });
  test("出てくるのは、正しい種類・Dripper の d タグ・未来すぎない・署名の正しい・その Recipe の最新版だけ", () => {
    fc.assert(fc.property(fc.array(ev, { maxLength: 25 }), (evs) => {
      const out = selectPublishedRecipes(evs, opts);
      const seen = new Set<string>();
      for (const r of out) {
        const key = `${r.pubkey}:${r.d}`;
        expect(seen.has(key)).toBe(false); // 同じ人の同じ Recipe は1件だけ
        seen.add(key);
        expect(r.d.startsWith("dripper:recipe:")).toBe(true);
        expect(r.createdAt).toBeLessThanOrEqual(now + FUTURE_SKEW_SEC);
        // その Recipe の、有効な(種類・日時・署名の正しい)版の中で一番新しい
        const valid = evs.filter((e) => e.kind === RECIPE_KIND && e.pubkey === r.pubkey && e.tags[0][1] === r.d && e.created_at <= now + FUTURE_SKEW_SEC && verify(e));
        expect(r.createdAt).toBe(Math.max(...valid.map((e) => e.created_at)));
      }
      // 新しい順
      for (let i = 1; i < out.length; i++) expect(out[i - 1].createdAt).toBeGreaterThanOrEqual(out[i].createdAt);
    }));
  });
  test("取り消した(空の)版のほうが新しければ、古い版は出さない", () => {
    fc.assert(fc.property(shared, fc.boolean(), (s, tombFirst) => {
      const pk = "a".repeat(64);
      const live: NostrEvent = { id: "1", pubkey: pk, created_at: now - 10, kind: RECIPE_KIND, tags: [["d", dTagOf("r1")]], content: JSON.stringify(s), sig: "ok" };
      const tomb: NostrEvent = { ...live, id: "2", created_at: now - 5, content: "" };
      expect(selectPublishedRecipes(tombFirst ? [tomb, live] : [live, tomb], opts)).toEqual([]);
    }));
  });
});
