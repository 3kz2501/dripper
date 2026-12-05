// core/backup.ts(バックアップの書き出し・読み込み)の property-based テスト。
// 守りたいこと: 書き出して読み戻すと同じ / 読み込みで 👍/👎・Recipe が1件も消えない / 2回読み込んでも同じ /
//               API キーは書き出さず、別のサーバーに送られる形で残さない / 壊れたファイルでも例外を出さない。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { makeBackup, mergeFeedback, newDestinations, parseBackup, restoreBackup, type Backup } from "../src/core/backup";
import { originOf } from "../src/core/policy";
import { defaultSettings, migrateSettings } from "../src/core/settings";
import type { Feedback, Recipe } from "../src/core/types";
import { hex64, nasty } from "./arb";

const recipe: fc.Arbitrary<Recipe> = fc.record({
  id: fc.constantFrom("r1", "r2", "r3", "r4"),
  name: fc.string({ maxLength: 10 }),
  instructions: fc.string({ maxLength: 20 }),
  examples: fc.array(fc.string({ maxLength: 10 }), { maxLength: 3 }),
  tags: fc.array(fc.string({ maxLength: 5 }), { maxLength: 2 }),
  threshold: fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
  enabled: fc.boolean(),
});
const recipes = fc.uniqueArray(recipe, { selector: (r) => r.id, maxLength: 4 });
const feedback: fc.Arbitrary<Feedback> = fc.record({
  recipeId: fc.constantFrom("r1", "r2", "r3"),
  eventId: fc.constantFrom("e1", "e2", "e3", "e4"),
  content: fc.string({ maxLength: 10 }),
  score: fc.double({ min: 0, max: 1, noNaN: true }).map((x) => x + 0),
  backend: fc.constant("embed-browser:x"),
  label: fc.constantFrom(0, 1) as fc.Arbitrary<0 | 1>,
  at: fc.integer({ min: 0, max: 1e13 }),
});
/** 同じ Recipe × 投稿は1件だけ(保存される一覧は toggleFeedback でそうなっている)。日時も重ならないようにする。 */
const feedbacks = fc.uniqueArray(feedback, { selector: (f) => `${f.recipeId}:${f.eventId}`, maxLength: 12 });
const origins = fc.constantFrom("https://api.example.com", "https://other.example.net", "http://localhost:8000");
const backup: fc.Arbitrary<Backup> = fc.record({
  lang: fc.constantFrom("ja", "en") as fc.Arbitrary<"ja" | "en">,
  recipes,
  feedback: feedbacks,
  seen: fc.dictionary(hex64, fc.integer({ min: 0, max: 2e9 }), { maxKeys: 3 }),
  baseUrl: origins.map((o) => `${o}/v1`),
  apiKey: fc.oneof(fc.constant(""), fc.string({ minLength: 1, maxLength: 8 })),
  keyOriginFromBase: fc.boolean(),
}).map(({ lang, recipes, feedback, seen, baseUrl, apiKey, keyOriginFromBase }) => {
  const s = defaultSettings(lang, () => "x");
  return {
    settings: {
      ...s, recipes,
      backend: { ...s.backend, systemone: { ...s.backend.systemone, baseUrl, apiKey, keyOrigin: apiKey ? (keyOriginFromBase ? originOf(baseUrl)! : "https://elsewhere.example") : undefined } },
    },
    feedback,
    contactSeenAt: seen,
  };
});
const key = (f: Feedback) => `${f.recipeId}:${f.eventId}`;

describe("makeBackup / parseBackup", () => {
  test("書き出して読み戻すと、API キー以外は同じ(往復)", () => {
    fc.assert(fc.property(backup, (b) => {
      const r = parseBackup(makeBackup(b, 0));
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const want = migrateSettings(JSON.parse(JSON.stringify(b.settings)), { ...defaultSettings(b.settings.lang, () => "x"), recipes: [] });
      want.backend.systemone.apiKey = "";
      delete want.backend.systemone.keyOrigin;
      expect(r.backup.settings).toEqual(want);
      expect(r.backup.feedback).toEqual(b.feedback);
      expect(r.backup.contactSeenAt).toEqual(b.contactSeenAt);
    }));
  });
  test("API キーは書き出さない", () => {
    fc.assert(fc.property(backup, fc.string({ minLength: 6, maxLength: 20 }).map((s) => `SECRET-${s}`), (b, secret) => {
      b.settings.backend.systemone.apiKey = secret;
      expect(makeBackup(b, 0)).not.toContain(secret);
    }));
  });
  test("どんなファイルでも例外を出さない。Dripper のバックアップでなければ読まない", () => {
    const junk = fc.oneof(nasty, fc.jsonValue().map((j) => JSON.stringify(j)),
      fc.record({ format: fc.constant("dripper-backup-v1"), settings: fc.anything(), feedback: fc.anything(), contactSeenAt: fc.anything() }).map((j) => JSON.stringify(j)));
    fc.assert(fc.property(junk, (s) => {
      const r = parseBackup(s);
      if (!r.ok) return;
      expect(JSON.parse(s).format).toBe("dripper-backup-v1");
      expect(r.backup.settings.backend.systemone.apiKey).toBe("");
      // お試しの Recipe が紛れ込まない
      for (const rc of r.backup.settings.recipes) expect(rc.id).not.toBe("restored");
    }));
  });
});

describe("restoreBackup(読み込んで合わせる)", () => {
  test("👍/👎 と Recipe は、今あるものとバックアップのどちらにあったものも1件も消えない", () => {
    fc.assert(fc.property(backup, backup, (cur, b) => {
      const out = restoreBackup(cur, b);
      const keys = new Set(out.feedback.map(key));
      for (const f of [...cur.feedback, ...b.feedback]) expect(keys.has(key(f))).toBe(true);
      expect(keys.size).toBe(out.feedback.length); // 重複しない
      const ids = new Set(out.settings.recipes.map((r) => r.id));
      for (const r of [...cur.settings.recipes, ...b.settings.recipes]) expect(ids.has(r.id)).toBe(true);
      expect(ids.size).toBe(out.settings.recipes.length);
      // 同じ Recipe はバックアップの方
      for (const r of b.settings.recipes) expect(out.settings.recipes.find((x) => x.id === r.id)).toEqual(r);
    }));
  });
  test("同じ Recipe × 投稿の 👍/👎 は、付けた日時が新しい方が残る", () => {
    fc.assert(fc.property(feedbacks, feedbacks, (a, b) => {
      const out = mergeFeedback(a, b);
      for (const f of out) {
        const all = [...a, ...b].filter((x) => key(x) === key(f));
        expect(f.at).toBe(Math.max(...all.map((x) => x.at)));
      }
    }));
  });
  test("同じバックアップを2回読み込んでも、1回と同じ(冪等)", () => {
    fc.assert(fc.property(backup, backup, (cur, b) => {
      const once = restoreBackup(cur, b);
      expect(restoreBackup(once, b)).toEqual(once);
    }));
  });
  test("フォロー一覧の日時は戻らない(古い版での上書きの防止が効き続ける)", () => {
    fc.assert(fc.property(backup, backup, (cur, b) => {
      const out = restoreBackup(cur, b);
      for (const [pk, at] of [...Object.entries(cur.contactSeenAt), ...Object.entries(b.contactSeenAt)])
        expect(out.contactSeenAt[pk]).toBeGreaterThanOrEqual(at);
    }));
  });
  test("API キーは、送り先のサーバーが変わらないときだけ残す(別のサーバーに送られない)", () => {
    fc.assert(fc.property(backup, backup, (cur, b) => {
      const so = restoreBackup(cur, b).settings.backend.systemone;
      if (so.apiKey) {
        expect(so.apiKey).toBe(cur.settings.backend.systemone.apiKey);
        expect(so.keyOrigin).toBe(originOf(so.baseUrl)!);
      }
      // バックアップ側の API キーは使わない
      if (b.settings.backend.systemone.apiKey && b.settings.backend.systemone.apiKey !== cur.settings.backend.systemone.apiKey)
        expect(so.apiKey).not.toBe(b.settings.backend.systemone.apiKey);
    }));
  });
  test("読み込むと通信先になるもので、今の設定に無いものは、すべて確認画面に出す(newDestinations)", () => {
    const relay: fc.Arbitrary<string> = fc.constantFrom("wss://a.example", "wss://b.example", "wss://evil.example");
    const model = fc.constantFrom("m1", "m2", "https://evil.example/m/");
    fc.assert(fc.property(backup, backup, fc.array(relay, { maxLength: 3 }), fc.array(relay, { maxLength: 3 }), model, model, fc.boolean(),
      (cur, b, r1, r2, m1, m2, useUrl) => {
        cur.settings.relays = r1;
        b.settings.relays = r2;
        cur.settings.backend.laya = { source: "browser", model: m1, device: "auto" };
        b.settings.backend.laya = { source: useUrl ? "url" : "browser", model: m2, device: "auto" };
        b.settings.backend.embed.model = m2;
        b.settings.backend.nli.model = m2;
        const d = newDestinations(cur.settings, b.settings);
        const out = restoreBackup(cur, b).settings;
        // 読み込んだ後のリレーのうち、今の設定に無かったものは全部出ている
        for (const x of out.relays) if (!r1.includes(x)) expect(d).toContainEqual({ what: "relay", value: x });
        if (out.backend.systemone.baseUrl !== cur.settings.backend.systemone.baseUrl)
          expect(d).toContainEqual({ what: "systemone", value: out.backend.systemone.baseUrl });
        if (useUrl) expect(d).toContainEqual({ what: "laya", value: m2 });
        if (m2 !== cur.settings.backend.embed.model) expect(d).toContainEqual({ what: "embed", value: m2 });
        if (m2 !== cur.settings.backend.nli.model) expect(d).toContainEqual({ what: "nli", value: m2 });
        // 何も変わらないなら何も出さない
        expect(newDestinations(cur.settings, cur.settings)).toEqual([]);
      }));
  });
  test("リレー・判定器などの設定は、バックアップの内容になる", () => {
    fc.assert(fc.property(backup, backup, (cur, b) => {
      const out = restoreBackup(cur, b).settings;
      expect(out.relays).toEqual(b.settings.relays);
      expect(out.grind).toEqual(b.settings.grind);
      expect(out.backend.kind).toBe(b.settings.backend.kind);
      expect(out.lang).toBe(b.settings.lang);
    }));
  });
});
