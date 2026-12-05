// core/feed.ts(タイムラインの自動更新の決め方)の property-based テスト。
// 守りたいこと: 下を読んでいる間は、今出ていない投稿が一覧に入らない(読んでいる投稿が押し下げられない)/
//               出すのは今あるべき投稿だけ・並び順はそのまま / 出したもの + 新着 = 全部 / 一番上ではすべて出す。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { feedSignature, planFeed } from "../src/core/feed";

const ids = fc.uniqueArray(fc.constantFrom(...Array.from({ length: 30 }, (_, i) => `e${i}`)), { maxLength: 20 });

describe("planFeed", () => {
  test("下を読んでいる間: 今出ていない投稿は足さない・並び順はそのまま・出したもの + 新着 = 全部", () => {
    fc.assert(fc.property(ids, ids, (shown, next) => {
      const p = planFeed(shown, next, false);
      // 出すのは next にあるものだけ、next の並び順のまま
      expect(p.show).toEqual(next.filter((id) => p.show.includes(id)));
      expect(p.show.length + p.pending).toBe(next.length);
      expect(p.pending).toBeGreaterThanOrEqual(0);
      const overlap = next.filter((id) => shown.includes(id));
      if (overlap.length > 0) {
        // 読んでいる投稿が残っているなら、今出ていなかった投稿は1件も入らない
        for (const id of p.show) expect(shown).toContain(id);
        expect(p.show).toEqual(overlap);
      } else {
        // 出していた投稿が全部消えたなら、全部出す(空の画面に「新着」だけにしない)
        expect(p).toEqual({ show: next, pending: 0 });
      }
    }));
  });
  test("一番上を見ているとき・初めて描くときは、全部出す", () => {
    fc.assert(fc.property(fc.option(ids, { nil: null }), ids, fc.boolean(), (shown, next, top) => {
      if (shown !== null && !top) return;
      expect(planFeed(shown, next, top)).toEqual({ show: next, pending: 0 });
    }));
  });
  test("同じ状態で何度描き直しても、出すものは変わらない(冪等)", () => {
    fc.assert(fc.property(ids, ids, fc.boolean(), (shown, next, top) => {
      const once = planFeed(shown, next, top);
      expect(planFeed(once.show, next, top)).toEqual(once);
    }));
  });
  test("新しい投稿が次々来ても、下を読んでいる間は今出ている投稿の並びが変わらない", () => {
    fc.assert(fc.property(ids, fc.array(fc.constantFrom(...Array.from({ length: 10 }, (_, i) => `new${i}`)), { maxLength: 10 }), (first, arrivals) => {
      fc.pre(first.length > 0);
      let shown = planFeed(null, first, true).show;
      let next = [...first];
      for (const a of arrivals) {
        if (next.includes(a)) continue;
        next = [a, ...next]; // 新しい順なので一番上に入る
        const p = planFeed(shown, next, false);
        expect(p.show).toEqual(first);
        shown = p.show;
      }
    }));
  });
});

describe("feedSignature", () => {
  test("出すもの・新着の数・表示に影響するものが同じなら同じ、違えば違う", () => {
    fc.assert(fc.property(fc.string(), ids, fc.nat(), fc.array(fc.string(), { maxLength: 5 }), fc.string({ minLength: 1 }), (view, show, pending, parts, extra) => {
      const a = feedSignature(view, { show, pending }, parts);
      expect(feedSignature(view, { show: [...show], pending }, [...parts])).toBe(a);
      expect(feedSignature(view, { show, pending: pending + 1 }, parts)).not.toBe(a);
      expect(feedSignature(view, { show, pending }, [...parts, extra])).not.toBe(a);
      expect(feedSignature(`${view}x`, { show, pending }, parts)).not.toBe(a);
    }));
  });
});
