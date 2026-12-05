// ui/dom.ts の h() のテスト。document の代わりに小さな偽物を渡し、何が要素に付くかを記録して確かめる。
// 守りたいこと: 文字列は必ずテキストノードになる / HTML として解釈されるプロパティは例外 / 危ない URL は付かない。
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { isSafeLinkUrl, UNSAFE_DOM_PROPS } from "../src/core/policy";
import { makeH, type DocLike } from "../src/ui/dom";
import { nasty } from "./arb";

interface FakeEl {
  tag: string;
  props: Record<string, unknown>;
  attrs: Record<string, string>;
  listeners: string[];
  children: unknown[];
  className: string;
  href?: string;
  src?: string;
  addEventListener(type: string, fn: unknown): void;
  setAttribute(k: string, v: string): void;
  append(c: unknown): void;
}

function fakeDoc() {
  const doc = {
    createElement(tag: string) {
      const el: FakeEl = {
        tag, props: {}, attrs: {}, listeners: [], children: [], className: "",
        addEventListener(type) { el.listeners.push(type); },
        setAttribute(k, v) { el.attrs[k] = v; },
        append(c) { el.children.push(c); },
      };
      // a / img には href / src のプロパティがある(本物の要素と同じく)。付けなかったことが分かるよう、最初は undefined
      if (tag === "a") el.href = undefined;
      if (tag === "img") el.src = undefined;
      return el as unknown as HTMLElement;
    },
    createTextNode(text: string) {
      return { text } as unknown as Text;
    },
  } satisfies DocLike;
  return doc;
}

const h = makeH(fakeDoc());

describe("h()", () => {
  test("文字列の子は、どんな中身でもテキストノードとして入る(HTML として解釈しない)", () => {
    fc.assert(fc.property(fc.array(nasty, { maxLength: 5 }), (xs) => {
      const el = h("div", {}, ...xs) as unknown as FakeEl;
      expect(el.children).toEqual(xs.map((text) => ({ text })));
    }));
  });
  test("HTML として解釈されるプロパティは、値が何でも例外", () => {
    fc.assert(fc.property(fc.constantFrom(...UNSAFE_DOM_PROPS), fc.oneof(nasty, fc.integer()), (k, v) => {
      expect(() => h("div", { [k]: v })).toThrow();
    }));
  });
  test("リンク・画像には安全な URL しか付かない", () => {
    const url = fc.oneof(nasty, fc.webUrl(), fc.constantFrom("javascript:alert(1)", "data:text/html,x", " javascript:x", "//evil.example", "/ok/path"));
    fc.assert(fc.property(url, (u) => {
      const a = h("a", { href: u }) as unknown as FakeEl;
      const img = h("img", { src: u }) as unknown as FakeEl;
      if (a.href !== undefined) expect(isSafeLinkUrl(a.href)).toBe(true);
      if (img.src !== undefined) expect(isSafeLinkUrl(img.src)).toBe(true);
      expect(a.href === u).toBe(isSafeLinkUrl(u));
      expect(a.attrs).toEqual({}); // 属性の側にも付いていない
    }));
  });
  test("on〜 は関数だけがイベントリスナーになり、文字列なら例外", () => {
    const a = h("button", { onclick: () => {} }) as unknown as FakeEl;
    expect(a.listeners).toEqual(["click"]);
    expect(() => h("button", { onclick: "alert(1)" })).toThrow();
    expect(() => h("button", { ONCLICK: "alert(1)" })).toThrow();
  });
  test("null / undefined / false の値と子は無視する", () => {
    const el = h("div", { title: null, id: undefined, hidden: false }, null, undefined, false, "x") as unknown as FakeEl;
    expect(el.attrs).toEqual({});
    expect(el.children).toEqual([{ text: "x" }]);
  });
});
