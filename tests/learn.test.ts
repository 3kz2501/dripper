// core/learn.ts(埋め込み判定器の計算・学習済みモデルの受け渡し)の property-based テスト。
// 他の人が公開したモデルは信用できない入力。どんな値でも点数が 0..1 の有限の値に収まることを確かめる。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  clamp01, decodePrior, decodeWeights, encodedLength, encodeWeights, PARAM_MAX, sigmoid, similarityScore, trainLR,
} from "../src/core/learn";
import { nasty } from "./arb";

const MODEL = "Xenova/multilingual-e5-small";
const anyNum = fc.oneof(fc.double(), fc.constantFrom(NaN, Infinity, -Infinity, 1e308, -1e308, 0, -0));
const weights = (dim: number, max = PARAM_MAX) => fc.float32Array({ minLength: dim, maxLength: dim, min: -max, max, noNaN: true, noDefaultInfinity: true });

describe("sigmoid / clamp01", () => {
  test("どんな数でも 0..1 の有限の値。単調に増える", () => {
    fc.assert(fc.property(anyNum, anyNum, (a, b) => {
      for (const v of [sigmoid(a), clamp01(a)]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      if (!Number.isNaN(a) && !Number.isNaN(b) && a <= b) expect(sigmoid(a)).toBeLessThanOrEqual(sigmoid(b));
    }));
  });
  test("clamp01 は数でないものも 0 にする", () => {
    fc.assert(fc.property(fc.anything(), (x) => {
      const v = clamp01(x);
      expect(v >= 0 && v <= 1).toBe(true);
      if (typeof x !== "number") expect(v).toBe(0);
    }));
  });
});

describe("encodeWeights / decodeWeights", () => {
  test("書き出して読み戻すと同じ重みになる(往復)", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 64 }).chain((d) => weights(d)), (w) => {
      const b64 = encodeWeights(w);
      expect(b64.length).toBe(encodedLength(w.length));
      expect(decodeWeights(b64, w.length)).toEqual(w);
    }));
  });
  test("範囲外・NaN・Infinity を含む重みは受け付けない", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 16 }), fc.nat(), fc.constantFrom(NaN, Infinity, -Infinity, PARAM_MAX * 2, -PARAM_MAX * 1.5), (dim, i, bad) => {
      const w = new Float32Array(dim);
      w[i % dim] = bad;
      expect(decodeWeights(encodeWeights(w), dim)).toBeNull();
    }));
  });
  test("どんな文字列・次元でも例外を出さず、返すなら dim 個の範囲内の値", () => {
    fc.assert(fc.property(fc.oneof(nasty, fc.base64String({ maxLength: 200 })), fc.integer({ min: -2, max: 50 }), (s, dim) => {
      const w = decodeWeights(s, dim);
      if (w) {
        expect(w.length).toBe(dim);
        for (const x of w) expect(Math.abs(x)).toBeLessThanOrEqual(PARAM_MAX);
      }
    }));
  });
});

describe("decodePrior", () => {
  test("埋め込みモデル・次元が合い、値が範囲内のときだけ使う", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 16 }).chain((d) => fc.tuple(fc.constant(d), weights(d))),
      fc.constantFrom(MODEL, "other/model"), fc.integer({ min: 0, max: 20 }), anyNum,
      ([dim, w], embedder, pdim, b) => {
        const got = decodePrior({ embedder, dim: pdim, w: encodeWeights(w), b }, MODEL, dim);
        const ok = embedder === MODEL && pdim === dim && Number.isFinite(b) && Math.abs(b) <= PARAM_MAX;
        expect(got !== null).toBe(ok);
        if (got) {
          expect(got.w).toEqual(w);
          expect(got.b).toBe(b);
        }
      }));
  });
});

describe("trainLR", () => {
  const vec = (d: number) => fc.array(fc.double({ min: -1, max: 1, noNaN: true }), { minLength: d, maxLength: d });
  test("どんな入力・取り込んだモデルからでも、重みと切片は有限で上限以内", () => {
    fc.assert(fc.property(
      fc.integer({ min: 1, max: 6 }).chain((d) => fc.tuple(
        fc.array(vec(d), { minLength: 1, maxLength: 5 }),
        fc.array(vec(d), { minLength: 1, maxLength: 5 }),
        fc.option(fc.record({ w: weights(d), b: fc.double({ min: -PARAM_MAX, max: PARAM_MAX, noNaN: true }) }), { nil: null }),
      )),
      ([pos, neg, prior]) => {
        const m = trainLR(pos, neg, prior, 30);
        expect(m.w.length).toBe(pos[0].length);
        for (const x of [...m.w, m.b]) {
          expect(Number.isFinite(x)).toBe(true);
          expect(Math.abs(x)).toBeLessThanOrEqual(PARAM_MAX);
        }
      }), { numRuns: 200 });
  });
  test("はっきり分かれる例なら、正例を負例より高く点数づけする", () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 6 }), fc.nat(), fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: 5 }), (d, axis, np, nn) => {
      const k = axis % d;
      const unit = (s: number) => Array.from({ length: d }, (_, i) => (i === k ? s : 0));
      const pos = Array.from({ length: np }, () => unit(1));
      const neg = Array.from({ length: nn }, () => unit(-1));
      const m = trainLR(pos, neg, null, 100);
      const score = (x: number[]) => sigmoid(x.reduce((s, v, i) => s + v * m.w[i], m.b));
      expect(score(unit(1))).toBeGreaterThan(0.5);
      expect(score(unit(-1))).toBeLessThan(0.5);
    }), { numRuns: 50 });
  });
  test("正例か負例が空なら例外(黙って壊れたモデルを作らない)", () => {
    expect(() => trainLR([], [[1]], null)).toThrow();
    expect(() => trainLR([[1]], [], null)).toThrow();
  });
});

describe("similarityScore", () => {
  const sim = fc.double({ min: -1, max: 1, noNaN: true });
  test("0..1 に収まり、正例に近いほど高く、負例に近いほど低い", () => {
    fc.assert(fc.property(sim, sim, fc.option(sim, { nil: null }), fc.array(sim, { maxLength: 40 }), (a, b, sn, bg) => {
      const [lo, hi] = a <= b ? [a, b] : [b, a];
      for (const v of [similarityScore(lo, sn, bg), similarityScore(hi, sn, bg)]) {
        expect(Number.isFinite(v)).toBe(true);
        expect(v >= 0 && v <= 1).toBe(true);
      }
      // 負例との類似度は固定し、正例との類似度だけ上げる
      expect(similarityScore(hi, sn, bg)).toBeGreaterThanOrEqual(similarityScore(lo, sn, bg));
      // 負例により近いほど点数は下がる(上がらない)
      expect(similarityScore(a, hi, bg)).toBeLessThanOrEqual(similarityScore(a, lo, bg));
    }));
  });
});
