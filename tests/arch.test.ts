// レイヤーの決まりを、ソースコードを読んで機械的に確かめる。決まりを破る変更が入ったら、ここで落ちる。
//   core/     … DOM・通信・保存・グローバルに触れない純粋な処理。import できるのは core・i18n・nostr-tools の純粋な部分・型だけ
//   nostr.ts  … リレーとの通信・秘密鍵での署名は、ここだけ
//   store.ts  … localStorage は、ここだけ
//   brew/systemone.ts … fetch(外部 API)は、ここだけ(モデルの取得はライブラリが行う)
//   全体       … HTML を文字列から作る API・eval は使わない
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SRC = join(ROOT, "src");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : /\.ts$/.test(n) ? [p] : [];
  });
}

const all = files(SRC).map((p) => ({ path: relative(ROOT, p).replaceAll("\\", "/"), code: readFileSync(p, "utf8") }));
/**
 * コメントと文字列リテラルを除いたコード(説明文や画面の文言の中の単語で誤検知しないように)。
 * コメントと文字列を1回の走査で同時に見つけるので、文字列の中の "//" やコメントの中の引用符で崩れない。
 */
const strip = (code: string) =>
  code.replace(/\/\*[\s\S]*?\*\/|\/\/.*$|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gm, (m) => (m.startsWith("/") ? " " : '""'));
/** 文字列で名前を指定したプロパティの読み書き(el["innerHTML"] など)。strip で文字列を消す前のコードから探す。 */
const bracketHtml = /\[\s*["'`](innerHTML|outerHTML|insertAdjacentHTML|srcdoc)["'`]\s*\]/;
const imports = (code: string) => [...code.matchAll(/^\s*import\s+(type\s+)?[^"']*["']([^"']+)["']/gm)].map((m) => ({ typeOnly: !!m[1], from: m[2] }));

describe("レイヤー", () => {
  test("src が読めている", () => {
    expect(all.length).toBeGreaterThan(10);
    expect(all.some((f) => f.path === "src/core/policy.ts")).toBe(true);
  });

  test("core は純粋: 許可したものしか import しない", () => {
    const allowed = /^(\.\/[a-z]+|\.\.\/i18n|nostr-tools\/(nip19|nip49|pure|utils))$/;
    for (const f of all.filter((f) => f.path.startsWith("src/core/"))) {
      for (const im of imports(f.code)) {
        // 型だけなら brew/types も可(実行時には何も読み込まない)
        if (im.typeOnly && im.from === "../brew/types") continue;
        expect({ file: f.path, from: im.from, ok: allowed.test(im.from) }).toEqual({ file: f.path, from: im.from, ok: true });
      }
    }
  });

  test("core は DOM・通信・保存・時計・乱数に触れない", () => {
    const banned = /\b(document|window|localStorage|sessionStorage|indexedDB|fetch|WebSocket|XMLHttpRequest|navigator|location|setTimeout|setInterval|Date\.now|Math\.random|crypto\.getRandomValues|self)\b/;
    for (const f of all.filter((f) => f.path.startsWith("src/core/"))) {
      const m = strip(f.code).match(banned);
      expect({ file: f.path, found: m?.[0] ?? null }).toEqual({ file: f.path, found: null });
    }
  });

  test("HTML を文字列から作る API・eval・new Function は、どこでも使わない", () => {
    const banned = /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\s*\(|srcdoc\s*=/;
    for (const f of all) {
      const m = strip(f.code).match(banned) ?? f.code.match(bracketHtml);
      expect({ file: f.path, found: m?.[0] ?? null }).toEqual({ file: f.path, found: null });
    }
  });

  test("strip はコメントと文字列だけを消し、コードは残す(このテスト自体の確認)", () => {
    expect(strip(`a.innerHTML = x; // innerHTML`)).toContain("a.innerHTML =");
    expect(strip(`t("localStorage に保存", "x")`)).not.toContain("localStorage");
    expect(strip(`const u = "wss://x"; localStorage.getItem(k)`)).toContain("localStorage.getItem");
    expect(strip(`/* fetch( */ fetch(u)`)).toMatch(/fetch\(u\)/);
    expect(`el["innerHTML"] = s`).toMatch(bracketHtml);
  });

  test("localStorage に触れるのは store.ts だけ", () => {
    for (const f of all.filter((f) => f.path !== "src/store.ts"))
      expect({ file: f.path, uses: /\blocalStorage\b/.test(strip(f.code)) }).toEqual({ file: f.path, uses: false });
  });

  test("fetch を呼ぶのは brew/systemone.ts(外部 API)と brew/laya-store.ts(URL からモデルを保存)だけ", () => {
    const allowed = new Set(["src/brew/systemone.ts", "src/brew/laya-store.ts"]);
    for (const f of all.filter((f) => !allowed.has(f.path)))
      expect({ file: f.path, uses: /\bfetch\s*\(/.test(strip(f.code)) }).toEqual({ file: f.path, uses: false });
  });

  test("リレーとの通信(SimplePool)と、秘密鍵での署名・復号は nostr.ts だけ", () => {
    const banned = /\b(SimplePool|finalizeEvent|generateSecretKey|nip49Decrypt|nip49Encrypt)\b|from\s+["']nostr-tools\/(pool|relay|nip49)["']/;
    // core/policy.ts は ncryptsec のヘッダを読むだけで、復号はしない(nip49 を import しない)
    for (const f of all.filter((f) => f.path !== "src/nostr.ts")) {
      const m = strip(f.code).match(banned);
      expect({ file: f.path, found: m?.[0] ?? null }).toEqual({ file: f.path, found: null });
    }
  });

  test("ブラウザの保存領域(OPFS)に触れるのは brew/laya-store.ts だけ。fetch を差し替えるのもここだけ", () => {
    for (const f of all.filter((f) => f.path !== "src/brew/laya-store.ts")) {
      const code = strip(f.code);
      expect({ file: f.path, opfs: /\bgetDirectory\s*\(|createWritable/.test(code), patch: /globalThis\.fetch\s*=/.test(code) })
        .toEqual({ file: f.path, opfs: false, patch: false });
    }
  });

  test("main.ts は秘密鍵の中身(sk の hex・Uint8Array)を扱わない", () => {
    const main = strip(all.find((f) => f.path === "src/main.ts")!.code);
    expect(main).not.toMatch(/\bnsecEncode\b|\bgetPublicKey\s*\(|hexToBytes/);
  });

  test("画面の要素は h() で作る(createElement を直接使うのは ui/dom.ts だけ)", () => {
    for (const f of all.filter((f) => f.path !== "src/ui/dom.ts"))
      expect({ file: f.path, uses: /\bcreateElement\s*\(/.test(strip(f.code)) }).toEqual({ file: f.path, uses: false });
  });
});
