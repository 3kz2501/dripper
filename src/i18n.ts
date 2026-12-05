// 画面の言語(日本語 / 英語)。
// 文言は呼ぶ場所に t("日本語", "English") の形で並べて書く(辞書ファイルとの行き来をなくし、片方だけ直し忘れるのを防ぐため)。
// 画面(main)では設定の言語、判定器の Worker では init で受け取った言語を使う。

export type Lang = "ja" | "en";

/** ブラウザの言語設定から決める。日本語が一番前にあれば日本語、それ以外は英語。 */
export function detectLang(): Lang {
  const list = typeof navigator !== "undefined" ? (navigator.languages?.length ? navigator.languages : [navigator.language]) : [];
  return /^ja\b/i.test(list[0] ?? "") ? "ja" : "en";
}

let current: Lang = detectLang();

export function setLang(l: Lang) {
  current = l === "ja" ? "ja" : "en";
  if (typeof document !== "undefined") document.documentElement.lang = current;
}

export const getLang = (): Lang => current;

/** 今の言語の文言を返す。 */
export const t = (ja: string, en: string): string => (current === "ja" ? ja : en);
