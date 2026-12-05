// core/follow.ts(フォロー一覧の上書き判断)の property-based テスト。
// 守りたいこと: 古い版・消えた一覧で上書きしない / 既存のタグと content を消さない / 日時は必ず進む。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { decideFollow, followsAtStart, followTargets, followTemplate, latestValid } from "../src/core/follow";
import { event, hex64, nowSec } from "./arb";

const pTag = hex64.map((pk) => ["p", pk]);
const otherTag = fc.oneof(
  fc.tuple(fc.constantFrom("e", "t", "r", "p"), fc.string({ maxLength: 70 })).map(([a, b]) => [a, b]),
  fc.array(fc.string({ maxLength: 20 }), { maxLength: 4 }),
);
const contactList = event({ kind: fc.constant(3), tags: fc.array(fc.oneof(pTag, otherTag), { maxLength: 30 }), content: fc.string({ maxLength: 100 }) });

describe("followTargets", () => {
  test("有効な hex の p タグだけを、重複なく返す", () => {
    fc.assert(fc.property(contactList, (ev) => {
      const f = followTargets(ev);
      expect(new Set(f).size).toBe(f.length);
      for (const pk of f) {
        expect(pk).toMatch(/^[0-9a-f]{64}$/);
        expect(ev.tags.some((t) => t[0] === "p" && t[1] === pk)).toBe(true);
      }
      for (const t of ev.tags) if (t[0] === "p" && /^[0-9a-f]{64}$/.test(t[1] ?? "")) expect(f).toContain(t[1]);
    }));
  });
});

describe("followTemplate", () => {
  test("既存のタグ・content を全部残し、相手を1人だけ足し、日時は必ず元より新しい", () => {
    fc.assert(fc.property(fc.option(contactList, { nil: null }), hex64, nowSec, (cur, target, now) => {
      const tpl = followTemplate(cur, target, now);
      expect(tpl.kind).toBe(3);
      expect(tpl.created_at).toBeGreaterThanOrEqual(now);
      if (cur) {
        expect(tpl.created_at).toBeGreaterThan(cur.created_at);
        expect(tpl.content).toBe(cur.content);
        expect(tpl.tags.slice(0, cur.tags.length)).toEqual(cur.tags);
        const already = cur.tags.some((t) => t[0] === "p" && t[1] === target);
        expect(tpl.tags.length).toBe(cur.tags.length + (already ? 0 : 1));
      }
      expect(followTargets(tpl)).toContain(target);
      // 元の一覧の人は誰も消えない
      if (cur) for (const pk of followTargets(cur)) expect(followTargets(tpl)).toContain(pk);
    }));
  });
  test("元のイベントのタグを書き換えない(コピーする)", () => {
    fc.assert(fc.property(contactList, hex64, nowSec, (cur, target, now) => {
      const snapshot = JSON.stringify(cur.tags);
      const tpl = followTemplate(cur, target, now);
      tpl.tags.forEach((t) => t.push("x"));
      expect(JSON.stringify(cur.tags)).toBe(snapshot);
    }));
  });
});

describe("decideFollow", () => {
  const seenAt = fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2_100_000_000 }));
  const known = fc.option(fc.nat({ max: 50 }), { nil: null });
  test("前に見たより古い一覧・前はあったのに消えた一覧では、絶対に先へ進まない", () => {
    fc.assert(fc.property(fc.option(contactList, { nil: null }), hex64, seenAt, known, (cur, target, seen, k) => {
      const d = decideFollow(cur, target, seen, k);
      if (cur && cur.created_at < seen) expect(d).toEqual({ action: "abort", reason: "stale" });
      if (!cur && seen > 0) expect(d).toEqual({ action: "abort", reason: "missing" });
      if (d.action === "proceed") {
        expect(cur === null || cur.created_at >= seen).toBe(true);
        expect(cur !== null || seen === 0).toBe(true);
        expect(d.create).toBe(cur === null);
        expect(d.before).toBe(cur ? followTargets(cur).length : 0);
        expect(d.confirmShrunk).toBe(!!cur && k !== null && k > d.before);
        expect(cur ? followTargets(cur) : []).not.toContain(target);
      }
    }));
  });
  test("すでにフォローしている人なら保存しない", () => {
    fc.assert(fc.property(contactList, hex64, (cur, target) => {
      const withT = { ...cur, tags: [...cur.tags, ["p", target]] };
      expect(decideFollow(withT, target, 0, null)).toEqual({ action: "abort", reason: "already" });
    }));
  });
});

describe("followsAtStart", () => {
  test("古い版・取得失敗のときは手元の一覧を残し、それ以外はリレーの一覧", () => {
    fc.assert(fc.property(fc.option(contactList, { nil: null }), fc.option(fc.uniqueArray(hex64, { maxLength: 10 }), { nil: null }), fc.nat(), (ev, k, seen) => {
      const known = k ? new Set(k) : null;
      const got = followsAtStart(ev, known, seen);
      if (!ev || (known && ev.created_at < seen)) expect(new Set(got)).toEqual(new Set(k ?? []));
      else expect(got).toEqual(followTargets(ev));
    }));
  });
});

describe("latestValid", () => {
  test("その人の・署名の正しい・一番新しいもの。届く順番に関係ない", () => {
    const pk = "a".repeat(64);
    const evs = fc.array(event({ kind: fc.constant(3), pubkey: fc.constantFrom(pk, "b".repeat(64)) }), { maxLength: 20 });
    fc.assert(fc.property(evs, fc.func(fc.boolean()), (list, okFn) => {
      // 検証結果はイベントの ID ごとに決める(同じイベントなら同じ結果)
      const ok = new Map(list.map((e) => [e, okFn(e.id)]));
      const verify = (e: (typeof list)[number]) => ok.get(e)!;
      const best = latestValid(list, pk, verify);
      const valid = list.filter((e) => e.pubkey === pk && ok.get(e));
      if (valid.length === 0) return expect(best).toBeNull();
      expect(best).not.toBeNull();
      expect(best!.pubkey).toBe(pk);
      expect(ok.get(best!)).toBe(true);
      expect(best!.created_at).toBe(Math.max(...valid.map((e) => e.created_at)));
      // 並び順を逆にしても、日時は同じ
      expect(latestValid([...list].reverse(), pk, verify)!.created_at).toBe(best!.created_at);
    }));
  });
});
