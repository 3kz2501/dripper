// core/profile.ts と core/settings.ts と core/eval.ts の property-based テスト。
// 守りたいこと: 他のクライアントで設定した項目を消さない / 保存された内容が何でも、正しい型と範囲の設定になる /
//               フィードバックの切り替えが一貫する / 評価の値が 0..1。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { evalAt, evaluate, f1, THRESHOLD_STEPS } from "../src/core/eval";
import { MAX_QUEUE_LIMIT } from "../src/core/pipeline";
import { isValidRelay } from "../src/core/policy";
import { latestProfiles, mergeProfileContent, parseProfileContent, profileTemplate } from "../src/core/profile";
import {
  defaultSettings, FEEDBACK_CONTENT_MAX, migrateSettings, noteSeenAt, parseAccount, parseFeedback, parseSeenAt, toggleFeedback,
} from "../src/core/settings";
import type { Feedback, ProfileFields } from "../src/core/types";
import { hex64, nasty, nowSec } from "./arb";

const fields: fc.Arbitrary<ProfileFields> = fc.record({ name: fc.string({ maxLength: 20 }), about: fc.string({ maxLength: 20 }), picture: fc.string({ maxLength: 20 }), lud16: fc.string({ maxLength: 20 }) });
const EDITED = new Set(["name", "display_name", "about", "picture", "lud16"]);

describe("プロフィール", () => {
  test("編集しない項目(website・nip05 など)は、そのまま残る", () => {
    fc.assert(fc.property(fc.dictionary(fc.string({ maxLength: 10 }), fc.jsonValue()), fields, (raw, f) => {
      const out = mergeProfileContent(raw, f);
      for (const [k, v] of Object.entries(raw)) if (!EDITED.has(k)) expect(out[k]).toEqual(v);
      expect(out.display_name).toBe(f.name);
      for (const k of ["about", "picture", "lud16"] as const) expect(out[k]).toBe(f[k] || undefined);
      // 元の name(ユーザー名)があれば残す
      if (typeof raw.name === "string" && raw.name) expect(out.name).toBe(raw.name);
    }));
  });
  test("公開するイベントの日時は、取得した版より必ず新しい。中身は JSON として読める", () => {
    fc.assert(fc.property(fc.option(fc.record({ raw: fc.dictionary(fc.string({ maxLength: 10 }), fc.jsonValue()), createdAt: fc.integer({ min: 0, max: 2_100_000_000 }) }), { nil: null }), fields, nowSec, (cur, f, now) => {
      const tpl = profileTemplate(cur, f, now);
      expect(tpl.kind).toBe(0);
      expect(tpl.created_at).toBeGreaterThanOrEqual(now);
      if (cur) expect(tpl.created_at).toBeGreaterThan(cur.createdAt);
      expect(() => JSON.parse(tpl.content)).not.toThrow();
    }));
  });
  test("他人の kind:0 を読んでも例外を出さず、名前は1行で危ない文字を含まない", () => {
    const content = fc.oneof(nasty, fc.record({ name: fc.oneof(nasty, fc.anything()), display_name: fc.oneof(nasty, fc.anything()), bot: fc.anything() }).map((o) => JSON.stringify(o)));
    fc.assert(fc.property(content, (c) => {
      const p = parseProfileContent(c);
      if (p) expect(p.name).not.toMatch(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/);
    }));
  });
  test("人ごとに一番新しい、読める版を選ぶ", () => {
    const ev = fc.record({ pubkey: fc.constantFrom("a", "b"), created_at: fc.nat({ max: 100 }), content: fc.oneof(fc.constant("not json"), fc.string({ maxLength: 8 }).map((n) => JSON.stringify({ name: n }))) });
    fc.assert(fc.property(fc.uniqueArray(ev, { selector: (e) => `${e.pubkey}:${e.created_at}`, maxLength: 20 }), (evs) => {
      const m = latestProfiles(evs);
      for (const pk of ["a", "b"]) {
        const readable = evs.filter((e) => e.pubkey === pk && parseProfileContent(e.content));
        // 読めない版(壊れた JSON)は飛ばし、読める版のうち一番新しいものを使う
        if (readable.length === 0) expect(m.has(pk)).toBe(false);
        else expect(m.get(pk)).toEqual(parseProfileContent(readable.reduce((a, b) => (b.created_at > a.created_at ? b : a)).content)!);
      }
    }));
  });
});

describe("migrateSettings(保存された設定の読み取り)", () => {
  const base = defaultSettings("ja", () => "id");
  const saved = fc.oneof(
    fc.anything(),
    fc.record({
      lang: fc.anything(),
      relays: fc.oneof(fc.anything(), fc.array(fc.oneof(nasty, fc.constantFrom("wss://nos.lol", "ws://evil.example", "wss://nos.lol", "javascript:x", "wss://a\t.example")))),
      recipes: fc.oneof(fc.anything(), fc.array(fc.record({ id: fc.anything(), instructions: fc.anything(), threshold: fc.anything(), examples: fc.anything(), tags: fc.anything() }))),
      grind: fc.record({ minLength: fc.oneof(fc.double(), fc.anything()), maxQueue: fc.oneof(fc.double(), fc.integer(), fc.anything()), mutedAuthors: fc.array(fc.oneof(hex64, nasty)), japaneseOnly: fc.anything(), langOnly: fc.anything() }),
      backend: fc.record({ kind: fc.anything(), systemone: fc.record({ baseUrl: fc.anything(), apiKey: fc.anything(), keyOrigin: fc.anything() }) }),
      sources: fc.record({ tagLookbackHours: fc.oneof(fc.double(), fc.anything()) }),
    }),
  );
  test("何が保存されていても例外を出さず、すべての値が正しい型と範囲になる", () => {
    fc.assert(fc.property(saved, (raw) => {
      const s = migrateSettings(raw, base);
      expect(["ja", "en"]).toContain(s.lang);
      for (const r of s.relays) expect(isValidRelay(r)).toBe(true);
      expect(new Set(s.relays).size).toBe(s.relays.length);
      const g = s.grind;
      expect(Number.isFinite(g.minLength) && g.minLength >= 0 && g.minLength <= 10_000).toBe(true);
      expect(Number.isInteger(g.maxQueue) && g.maxQueue >= 10 && g.maxQueue <= MAX_QUEUE_LIMIT).toBe(true);
      for (const pk of g.mutedAuthors) expect(pk).toMatch(/^[0-9a-f]{64}$/);
      expect(typeof g.langOnly).toBe("boolean");
      expect(["embed-browser", "laya-browser", "nli-browser", "systemone-http"]).toContain(s.backend.kind);
      expect(typeof s.backend.systemone.apiKey).toBe("string");
      expect(s.backend.systemone.keyOrigin === undefined || typeof s.backend.systemone.keyOrigin === "string").toBe(true);
      const h = s.sources.tagLookbackHours;
      expect(Number.isInteger(h) && h >= 1 && h <= 168).toBe(true);
      for (const r of s.recipes) {
        expect(typeof r.id === "string" && r.id.length > 0).toBe(true);
        expect(r.threshold >= 0 && r.threshold <= 1).toBe(true);
      }
    }), { numRuns: 1000 });
  });
  test("読んだ設定をもう一度読んでも同じ(冪等)", () => {
    fc.assert(fc.property(saved, (raw) => {
      const once = migrateSettings(raw, base);
      expect(migrateSettings(JSON.parse(JSON.stringify(once)), base)).toEqual(JSON.parse(JSON.stringify(once)));
    }));
  });
  test("API キーに送り先の記録が無ければ、保存してあった Base URL のオリジンとみなす", () => {
    const s = migrateSettings({ backend: { systemone: { baseUrl: "https://api.example.com/v1", apiKey: "K" } } }, base);
    expect(s.backend.systemone.keyOrigin).toBe("https://api.example.com");
    const none = migrateSettings({ backend: { systemone: { baseUrl: "https://api.example.com/v1", apiKey: "" } } }, base);
    expect(none.backend.systemone.keyOrigin).toBeUndefined();
  });
});

describe("アカウント・フィードバック・日時の記録", () => {
  test("parseAccount: 形が正しいものだけ。公開鍵は必ず hex", () => {
    fc.assert(fc.property(fc.oneof(fc.anything(), fc.record({ type: fc.constantFrom("nip07", "local", "x"), pubkey: fc.oneof(hex64, nasty), ncryptsec: fc.oneof(nasty, fc.constant("ncryptsec1qq")), sk: fc.oneof(hex64, nasty) })), (raw) => {
      const a = parseAccount(raw);
      if (!a) return;
      expect(a.pubkey).toMatch(/^[0-9a-f]{64}$/);
      if (a.type === "local") expect(!!a.ncryptsec !== !!a.sk).toBe(true);
    }));
  });
  const fb: fc.Arbitrary<Feedback> = fc.record({
    recipeId: fc.constantFrom("r1", "r2"), eventId: fc.constantFrom("e1", "e2", "e3"), content: fc.string({ maxLength: 5 }),
    score: fc.double({ min: 0, max: 1, noNaN: true }), backend: fc.constant(""), label: fc.constantFrom(0, 1) as fc.Arbitrary<0 | 1>, at: fc.nat(),
  });
  test("parseFeedback: どんな値でも例外を出さず、本文は上限以内・点数は 0..1", () => {
    // 形の正しい項目が十分に混ざるよう、正しい値と壊れた値の両方から作る(anything だけだと、ほぼ全部が捨てられて何も確かめられない)
    const item = fc.record({
      recipeId: fc.oneof(fc.string({ maxLength: 5 }), fc.anything()),
      eventId: fc.oneof(fc.string({ maxLength: 5 }), fc.anything()),
      label: fc.oneof(fc.constantFrom(0, 1), fc.anything()),
      score: fc.oneof(fc.double(), fc.anything()),
      content: fc.oneof(fc.anything(), fc.string({ maxLength: 10 }), fc.string({ minLength: 2001, maxLength: 3000 })),
    });
    let kept = 0;
    fc.assert(fc.property(fc.oneof(fc.anything(), fc.array(item, { minLength: 1, maxLength: 10 })), (raw) => {
      const list = parseFeedback(raw);
      kept += list.length;
      if (Array.isArray(raw))
        for (const x of raw as unknown[]) {
          const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
          if (typeof o.recipeId === "string" && typeof o.eventId === "string" && (o.label === 0 || o.label === 1))
            expect(list.some((f) => f.recipeId === o.recipeId && f.eventId === o.eventId)).toBe(true);
        }
      for (const f of list) {
        expect(f.content.length).toBeLessThanOrEqual(FEEDBACK_CONTENT_MAX);
        expect(f.score >= 0 && f.score <= 1).toBe(true);
        expect([0, 1]).toContain(f.label);
      }
    }), { numRuns: 300 });
    // 何も確かめずに通っていないこと(形の正しい項目が実際に読まれたこと)
    expect(kept).toBeGreaterThan(50);
  });
  test("toggleFeedback: Recipe × 投稿ごとに高々1件。同じラベルを2回押すと元に戻る", () => {
    fc.assert(fc.property(fc.array(fb, { maxLength: 30 }), fb, (ops, x) => {
      let list: Feedback[] = [];
      for (const o of ops) list = toggleFeedback(list, o);
      const keys = list.map((f) => `${f.recipeId}:${f.eventId}`);
      expect(new Set(keys).size).toBe(keys.length);
      const had = list.find((f) => f.recipeId === x.recipeId && f.eventId === x.eventId);
      const after = toggleFeedback(list, x);
      if (had && had.label === x.label) expect(after.some((f) => f.recipeId === x.recipeId && f.eventId === x.eventId)).toBe(false);
      else expect(after).toContainEqual(x);
      if (!had) expect(toggleFeedback(after, x)).toEqual(list);
    }));
  });
  test("noteSeenAt: 一度見た一番新しい日時は戻らない。parseSeenAt は hex の公開鍵と 0 以上の数だけ残す", () => {
    fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom("a".repeat(64), "b".repeat(64)), fc.oneof(fc.double(), fc.nat())), { maxLength: 20 }), (ops) => {
      let m: Record<string, number> = {};
      const best: Record<string, number> = {};
      for (const [pk, at] of ops) {
        m = noteSeenAt(m, pk, at);
        best[pk] = Math.max(best[pk] ?? 0, Number.isFinite(at) ? at : 0);
        expect(m[pk]).toBe(best[pk]);
      }
    }));
    fc.assert(fc.property(fc.dictionary(fc.oneof(hex64, fc.string()), fc.anything()), (raw) => {
      for (const [k, v] of Object.entries(parseSeenAt(raw))) {
        expect(k).toMatch(/^[0-9a-f]{64}$/);
        expect(Number.isFinite(v) && v >= 0).toBe(true);
      }
    }));
  });
});

describe("evaluate(判定の精度)", () => {
  const fbs = fc.array(fc.record({ score: fc.double({ min: 0, max: 1, noNaN: true }), label: fc.constantFrom(0, 1) as fc.Arbitrary<0 | 1> }), { maxLength: 60 });
  test("値はすべて 0..1。しきい値を上げると、再現率は上がらない", () => {
    fc.assert(fc.property(fbs, fc.double({ min: 0, max: 1, noNaN: true }), fc.double({ min: 0, max: 1, noNaN: true }), (xs, a, b) => {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      const el = evalAt(xs, lo);
      const eh = evalAt(xs, hi);
      for (const e of [el, eh]) for (const v of [e.accuracy, e.precision, e.recall, f1(e)]) expect(v >= 0 && v <= 1).toBe(true);
      expect(eh.recall).toBeLessThanOrEqual(el.recall);
    }));
  });
  test("best は候補のしきい値の中で F1 が最大", () => {
    fc.assert(fc.property(fbs, fc.double({ min: 0, max: 1, noNaN: true }), (xs, th) => {
      const r = evaluate(xs, th);
      if (xs.length === 0) return expect(r).toBeNull();
      for (const tv of THRESHOLD_STEPS) expect(f1(r!.best)).toBeGreaterThanOrEqual(f1(evalAt(xs, tv)));
      expect(r!.n).toBe(xs.length);
      expect(r!.positives).toBe(xs.filter((x) => x.label === 1).length);
    }));
  });
});
