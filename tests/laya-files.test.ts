// core/laya-files.ts(Laya のモデルを「このブラウザに保存」して使うための判断)の property-based テスト。
// 守りたいこと: 架空の URL からは決まったファイルしか読ませない / フォルダの選び方に関係なく正しいファイルを選ぶ /
//               途中で止まった保存や大きさの合わない保存は使わない。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  expectedSizes, LAYA_FILE_MAX, LAYA_FILES, LAYA_LOCAL_BASE, localFileOf, parseStoredMeta, pickLayaFiles, sizeMismatches,
  storedComplete, totalBytes, type LayaFile, type LayaStoredMeta,
} from "../src/core/laya-files";
import { nasty } from "./arb";

const sizes = fc.record(Object.fromEntries(LAYA_FILES.map((f) => [f, fc.integer({ min: 0, max: 1e9 })])) as Record<LayaFile, fc.Arbitrary<number>>);
const folder = fc.array(fc.constantFrom("laya", "models", "my model", "a", "tokenizer"), { maxLength: 3 }).map((xs) => xs.map((x) => `${x}/`).join(""));

describe("localFileOf(架空の URL → 保存したファイル)", () => {
  test("決まったファイル名と完全に一致するときだけ。返すファイルは必ず一覧の中", () => {
    const tricky = fc.oneof(
      fc.constantFrom(...LAYA_FILES).map((f) => LAYA_LOCAL_BASE + f),
      fc.tuple(fc.constantFrom(...LAYA_FILES), fc.constantFrom("?x=1", "#a", "/", "%00", "/../config.json")).map(([f, s]) => LAYA_LOCAL_BASE + f + s),
      fc.tuple(fc.constantFrom("../", "./", "tokenizer/../", "%2e%2e/", "TOKENIZER/"), fc.constantFrom(...LAYA_FILES)).map(([p, f]) => LAYA_LOCAL_BASE + p + f),
      fc.constantFrom(...LAYA_FILES).map((f) => `https://evil.example/${f}`),
      fc.constantFrom(...LAYA_FILES).map((f) => `http://laya-local.invalid/${f}`),
      nasty.map((s) => LAYA_LOCAL_BASE + s),
      nasty,
    );
    fc.assert(fc.property(tricky, (u) => {
      const f = localFileOf(u);
      if (f === null) return;
      expect(LAYA_FILES).toContain(f);
      expect(u).toBe(LAYA_LOCAL_BASE + f);
    }), { numRuns: 2000 });
  });
  test("laya-web が作る URL(new URL(ファイル名, base))は、全部保存したファイルに当たる", () => {
    for (const f of LAYA_FILES) expect(localFileOf(new URL(f, LAYA_LOCAL_BASE).href)).toBe(f);
  });
});

describe("pickLayaFiles(フォルダ選択から必要なファイルを選ぶ)", () => {
  test("モデルのフォルダでも親のフォルダでも、余計なファイルが混ざっていても、正しいファイルを選ぶ", () => {
    const extra = fc.array(fc.tuple(fc.constantFrom("README.md", "x/config.json", "other/model.onnx", ".DS_Store", "tokenizer/extra.json"), fc.nat()), { maxLength: 6 });
    fc.assert(fc.property(folder, extra, fc.boolean(), (root, ex, shuffle) => {
      const entries = [
        ...LAYA_FILES.map((f, i) => ({ path: root + f, size: i })),
        ...ex.map(([p, n]) => ({ path: `zz-other/${p}`, size: n })),
      ];
      if (shuffle) entries.reverse();
      const r = pickLayaFiles(entries);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      for (const f of LAYA_FILES) expect(entries[r.files[f]].path).toBe(root + f);
    }));
  });
  test("1つでも足りなければ、足りないファイルを返して選ばない", () => {
    fc.assert(fc.property(folder, fc.subarray([...LAYA_FILES], { minLength: 1 }), (root, drop) => {
      const entries = LAYA_FILES.filter((f) => !drop.includes(f)).map((f) => ({ path: root + f, size: 1 }));
      const r = pickLayaFiles(entries);
      expect(r.ok).toBe(false);
      if (!r.ok && r.reason === "missing" && !drop.includes("config.json")) expect([...r.missing].sort()).toEqual([...drop].sort());
    }));
  });
  test("大きすぎるファイルは選ばない", () => {
    fc.assert(fc.property(fc.constantFrom(...LAYA_FILES), fc.oneof(fc.constant(LAYA_FILE_MAX + 1), fc.constant(-1), fc.constant(NaN)), (big, size) => {
      const r = pickLayaFiles(LAYA_FILES.map((f) => ({ path: `laya/${f}`, size: f === big ? size : 1 })));
      expect(r).toEqual({ ok: false, reason: "too-large", file: big });
    }));
  });
  test("どんなパスの一覧でも例外を出さない", () => {
    fc.assert(fc.property(fc.array(fc.record({ path: nasty, size: fc.integer() }), { maxLength: 20 }), (es) => {
      pickLayaFiles(es);
    }));
  });
});

describe("保存の記録と大きさの確認", () => {
  const meta = fc.record({
    v: fc.constant(1 as const),
    from: fc.oneof(fc.record({ type: fc.constant("folder" as const), name: fc.string({ maxLength: 20 }) }), fc.record({ type: fc.constant("url" as const), url: fc.webUrl() })),
    savedAt: fc.integer({ min: 0, max: 4e12 }),
    sizes,
  }) as fc.Arbitrary<LayaStoredMeta>;
  test("記録は書いて読み戻すと同じ(往復)", () => {
    fc.assert(fc.property(meta, (m) => expect(parseStoredMeta(JSON.stringify(m))).toEqual(m)));
  });
  test("壊れた記録は使わない(例外を出さない)", () => {
    fc.assert(fc.property(fc.oneof(nasty, fc.jsonValue().map((j) => JSON.stringify(j)), meta.map((m) => JSON.stringify({ ...m, sizes: { ...m.sizes, "model.onnx": -1 } }))), (s) => {
      const m = parseStoredMeta(s);
      if (m) for (const f of LAYA_FILES) expect(Number.isSafeInteger(m.sizes[f]) && m.sizes[f] >= 0).toBe(true);
    }));
  });
  test("1ファイルでも大きさが違えば、保存は完了していない扱い", () => {
    fc.assert(fc.property(meta, fc.constantFrom(...LAYA_FILES), fc.integer({ min: 1, max: 100 }), (m, f, d) => {
      expect(storedComplete(m, m.sizes)).toBe(true);
      expect(storedComplete(m, { ...m.sizes, [f]: m.sizes[f] + d })).toBe(false);
      const { [f]: _, ...rest } = m.sizes;
      expect(storedComplete(m, rest)).toBe(false);
    }));
  });
  test("config.json の大きさと違うファイルだけを挙げる。書かれていないファイルは比べない", () => {
    fc.assert(fc.property(sizes, fc.subarray([...LAYA_FILES]), fc.subarray([...LAYA_FILES]), (real, listed, changed) => {
      const config = JSON.stringify({ files: Object.fromEntries(listed.map((f) => [f, { bytes: real[f] }])) });
      const exp = expectedSizes(config);
      const actual = { ...real };
      for (const f of changed) actual[f] += 1;
      expect(sizeMismatches(exp, actual).sort()).toEqual(listed.filter((f) => changed.includes(f)).sort());
      expect(totalBytes(real)).toBe(LAYA_FILES.reduce((s, f) => s + real[f], 0));
    }));
  });
  test("手元の変換済みモデルの config.json の形を読める", () => {
    const sample = JSON.stringify({ format: "laya-web-v1", files: { "model.onnx": { bytes: 5374355, sha256: "x" }, "tokenizer/tokenizer.json": { bytes: 34363188 } } });
    expect(expectedSizes(sample)).toEqual({ "model.onnx": 5374355, "tokenizer/tokenizer.json": 34363188 });
    expect(expectedSizes("not json")).toEqual({});
  });
});
