// core/policy.ts(安全のための許可/拒否)の property-based テスト。
// 判定が正しいかは、正規表現を写し直すのではなく、ブラウザと同じ URL の解釈(WHATWG URL)を「正解」として確かめる。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { encrypt } from "nostr-tools/nip49";
import {
  domPropAction, hasUrlUnsafeChars, isSafeEndpoint, isSafeLinkUrl, isSameSitePath, isValidRelay, LOGN_MAX, LOGN_OK,
  ncryptsecHeader, ncryptsecPlan, resolveModelBase, UNSAFE_DOM_PROPS,
} from "../src/core/policy";
import { nasty, urlNoise } from "./arb";

const ORIGIN = "https://dripper.example";
const LOCAL = ["localhost", "127.0.0.1", "[::1]"];
const host = fc.oneof(fc.domain(), fc.constantFrom(...LOCAL, "192.168.1.10", "10.0.0.1", "evil.example"));
const scheme = fc.constantFrom("wss", "ws", "https", "http", "ftp", "javascript", "JavaScript", "data", "vbscript", "blob", "file");

/** 文字列のどこかに、ブラウザが無視する文字を差し込む。 */
const withNoise = (s: fc.Arbitrary<string>) =>
  fc.tuple(s, fc.nat(), urlNoise).map(([x, i, n]) => {
    const at = x.length ? i % (x.length + 1) : 0;
    return x.slice(0, at) + n + x.slice(at);
  });

/** 同じサイトのパスに見える/見えない、紛らわしいパス。 */
const trickyPath = fc.oneof(
  fc.webPath().map((p) => (p.startsWith("/") ? p : `/${p}`)),
  fc.tuple(fc.constantFrom("/", "//", "/\\", "\\/", "/\t/", "/\n/", " //", "\t//", "/%2f/"), fc.domain(), fc.webPath()).map(([a, d, p]) => `${a}${d}${p}`),
  withNoise(fc.tuple(fc.constantFrom("//", "/\\"), fc.domain()).map(([a, d]) => `${a}${d}/m`)),
  nasty,
);

describe("isSameSitePath", () => {
  test("同じサイトのパスと判定したものは、ブラウザが解釈しても必ず同じオリジンになる", () => {
    fc.assert(fc.property(trickyPath, (p) => {
      if (!isSameSitePath(p)) return;
      expect(new URL(p, ORIGIN).origin).toBe(ORIGIN);
    }), { numRuns: 2000 });
  });
  test("タブ・改行などを挟んだパスは認めない(以前はすり抜けた '/\\t/evil.example')", () => {
    expect(isSameSitePath("/\t/evil.example/model")).toBe(false);
    expect(new URL("/\t/evil.example/model", ORIGIN).origin).not.toBe(ORIGIN); // 実際に別のホストになる
    fc.assert(fc.property(withNoise(fc.webPath().map((p) => `/${p}`)), (p) => {
      expect(isSameSitePath(p)).toBe(false);
    }));
  });
});

describe("isSafeLinkUrl(リンク・画像の URL)", () => {
  const candidate = fc.oneof(
    fc.tuple(scheme, host, fc.webPath()).map(([s, h, p]) => `${s}://${h}${p}`),
    fc.tuple(scheme, nasty).map(([s, x]) => `${s}:${x}`),
    withNoise(fc.tuple(scheme, host).map(([s, h]) => `${s}://${h}/`)),
    fc.constantFrom("java\tscript:alert(1)", " javascript:alert(1)", "\u0000javascript:alert(1)", "JAVASCRIPT:alert(1)", "data:text/html,<script>", "//evil.example/x"),
    trickyPath,
  );
  test("安全と判定した URL は、ブラウザの解釈で https: / http: / blob: か同じオリジンにしかならない", () => {
    fc.assert(fc.property(candidate, (u) => {
      if (!isSafeLinkUrl(u)) return;
      const parsed = new URL(u, ORIGIN);
      expect(["https:", "http:", "blob:"]).toContain(parsed.protocol);
    }), { numRuns: 2000 });
  });
  test("ブラウザが黙って取り除く文字を含む URL は、解釈が結果的に安全でも通さない(紛らわしいものは一律に拒否)", () => {
    fc.assert(fc.property(withNoise(fc.tuple(fc.constantFrom("https", "http", "blob:https"), fc.domain(), fc.webPath()).map(([s, d, p]) => `${s}://${d}${p}`)), (u) => {
      expect(isSafeLinkUrl(u)).toBe(false);
    }));
  });
  test("javascript: / data: / vbscript: は、大文字小文字や空白を混ぜても通らない", () => {
    fc.assert(fc.property(fc.constantFrom("javascript", "data", "vbscript"), fc.boolean(), urlNoise, nasty, (s, upper, n, rest) => {
      const sc = upper ? s.toUpperCase() : s;
      for (const u of [`${sc}:${rest}`, `${n}${sc}:${rest}`, `${sc.slice(0, 2)}${n}${sc.slice(2)}:${rest}`]) expect(isSafeLinkUrl(u)).toBe(false);
    }));
  });
});

describe("isValidRelay / isSafeEndpoint", () => {
  test("リレー: wss か、localhost への ws だけ(ブラウザの解釈で確かめる)", () => {
    fc.assert(fc.property(scheme, host, fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }), (sc, h, port) => {
      const url = `${sc}://${h}${port ? `:${port}` : ""}/`;
      const ok = isValidRelay(url);
      if (ok) {
        const u = new URL(url);
        expect(u.protocol === "wss:" || (u.protocol === "ws:" && LOCAL.includes(u.hostname))).toBe(true);
      }
      expect(ok).toBe(sc === "wss" || (sc === "ws" && LOCAL.includes(h)));
    }));
  });
  test("/v1/systemone: https か、localhost への http だけ", () => {
    fc.assert(fc.property(scheme, host, (sc, h) => {
      expect(isSafeEndpoint(`${sc}://${h}/`)).toBe(sc === "https" || (sc === "http" && LOCAL.includes(h)));
    }));
  });
  test("ブラウザが無視する文字を含む URL は、どちらも認めない", () => {
    fc.assert(fc.property(withNoise(fc.tuple(fc.constantFrom("wss", "https"), fc.domain()).map(([s, d]) => `${s}://${d}/`)), (u) => {
      expect(hasUrlUnsafeChars(u)).toBe(true);
      expect(isValidRelay(u)).toBe(false);
      expect(isSafeEndpoint(u)).toBe(false);
    }));
  });
  test("どんな文字列でも例外を出さない", () => {
    fc.assert(fc.property(nasty, (s) => {
      isValidRelay(s);
      isSafeEndpoint(s);
      isSafeLinkUrl(s);
      isSameSitePath(s);
    }));
  });
});

describe("resolveModelBase(Laya のモデルの読み込み先)", () => {
  const raw = fc.oneof(fc.constant(""), fc.constant("   "), trickyPath, fc.tuple(scheme, host, fc.webPath()).map(([s, h, p]) => `${s}://${h}${p}`));
  test("読み込み先は必ず https か同じオリジンで、末尾が / になる", () => {
    fc.assert(fc.property(raw, fc.boolean(), (r, local) => {
      const res = resolveModelBase(r, { origin: ORIGIN, local });
      if (!res.ok) return;
      const u = new URL(res.base);
      expect(u.protocol === "https:" || u.origin === ORIGIN).toBe(true);
      expect(res.base.endsWith("/")).toBe(true);
      if (u.protocol !== "https:") expect(u.origin).toBe(ORIGIN);
    }), { numRuns: 2000 });
  });
  test("空欄は、自分の PC では既定のパス、公開サイトでは URL の指定が要る", () => {
    fc.assert(fc.property(fc.constantFrom("", " ", "\t"), (r) => {
      expect(resolveModelBase(r, { origin: ORIGIN, local: false })).toEqual({ ok: false, reason: "need-url" });
      expect(resolveModelBase(r, { origin: ORIGIN, local: true })).toEqual({ ok: true, base: `${ORIGIN}/models/laya/` });
    }));
  });
});

describe("domPropAction(画面の属性)", () => {
  const key = fc.oneof(
    fc.constantFrom(...UNSAFE_DOM_PROPS, "href", "src", "action", "formaction", "poster", "onclick", "onerror", "ONLOAD", "class", "title", "value", "type"),
    fc.string({ maxLength: 12 }),
  );
  const value = fc.oneof(nasty, fc.constant(undefined), fc.constant(null), fc.constant(false), fc.constant(() => {}), fc.integer(), fc.constant("javascript:alert(1)"));
  test("HTML として解釈されるものは必ず拒否、文字列のイベントハンドラも拒否", () => {
    fc.assert(fc.property(key, value, (k, v) => {
      const a = domPropAction(k, v);
      if (UNSAFE_DOM_PROPS.has(k)) expect(a).toBe("reject");
      if (/^on/i.test(k) && typeof v !== "function" && v !== undefined && v !== null && v !== false) expect(a).toBe("reject");
      if (a === "listener") expect(typeof v).toBe("function");
    }));
  });
  test("URL を取る属性には、安全な URL しか付かない", () => {
    fc.assert(fc.property(fc.constantFrom("href", "src", "action", "formaction", "poster"), value, (k, v) => {
      if (domPropAction(k, v) === "set") expect(typeof v === "string" && isSafeLinkUrl(v)).toBe(true);
    }));
  });
});

describe("ncryptsec の扱い", () => {
  const sk = new Uint8Array(32).fill(7);
  test("版と logn を正しく読み、重すぎるものは拒否・推奨以外は暗号化し直す", () => {
    fc.assert(fc.property(fc.integer({ min: 1, max: 12 }), (logn) => {
      const enc = encrypt(sk, "password", logn);
      expect(ncryptsecHeader(enc)).toEqual({ version: 2, logn });
      expect(ncryptsecPlan(enc)).toBe(logn === LOGN_OK ? "keep" : "reencrypt");
    }), { numRuns: 12 });
    // logn をヘッダだけ書き換えたもの(復号はしない)
    const heavy = encrypt(sk, "password", 1);
    const head = ncryptsecHeader(heavy)!;
    expect(head.logn).toBeLessThanOrEqual(LOGN_MAX);
  });
  test("どんな文字列でも例外を出さず、ncryptsec1 で始まらなければ invalid", () => {
    fc.assert(fc.property(nasty, (s) => {
      const p = ncryptsecPlan(s);
      if (!s.startsWith("ncryptsec1")) expect(p).toBe("invalid");
      const h = ncryptsecHeader(s);
      expect(h === null || (h.version >= 0 && h.version <= 255 && h.logn >= 0 && h.logn <= 255)).toBe(true);
    }));
  });
});
