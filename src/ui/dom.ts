// 画面の部品を作る小さな道具。画面に要素を作るのは、すべてこの h() を通す。
// 文字列は必ずテキストとして入れ(HTML として解釈しない)、属性を付けてよいかは core/policy.ts の domPropAction が決める。
import { domPropAction } from "../core/policy";

export type Child = Node | string | null | undefined | false;

/** 要素を作るのに必要な最小限の document(テストで差し替えられるように)。 */
export interface DocLike {
  createElement(tag: string): HTMLElement;
  createTextNode(text: string): Text;
}

export function makeH(doc: DocLike) {
  return function h<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    props: Record<string, unknown> = {},
    ...children: Child[]
  ): HTMLElementTagNameMap[K] {
    const el = doc.createElement(tag) as HTMLElementTagNameMap[K];
    for (const [k, v] of Object.entries(props)) {
      switch (domPropAction(k, v)) {
        case "reject":
          throw new Error(`h(): ${k} is not allowed`);
        case "skip":
          continue;
        case "listener":
          el.addEventListener(k.slice(2), v as EventListener);
          continue;
        case "class":
          el.className = String(v);
          continue;
        case "set":
          if (k in el) (el as unknown as Record<string, unknown>)[k] = v;
          else el.setAttribute(k, String(v));
      }
    }
    for (const c of children) {
      if (c === null || c === undefined || c === false) continue;
      el.append(typeof c === "string" ? doc.createTextNode(c) : c);
    }
    return el;
  };
}

export const h = makeH(typeof document !== "undefined" ? document : (undefined as unknown as DocLike));
