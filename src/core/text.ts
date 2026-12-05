// 他人が書いた文字列を扱う純粋な処理(整形・分割・言語判定)。
// リレーから来た本文や名前は、画面や判定器に渡す前に必ずここを通す。
import * as nip19 from "nostr-tools/nip19";
import { t, type Lang } from "../i18n";
import type { NostrEvent, QuoteRef, Segment } from "./types";

/** 取り除く文字: 制御文字(改行を含む)・ゼロ幅の文字・文字の向きを変える文字(RTL オーバーライドなど)・BOM。 */
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g;

/**
 * 他人が付けた名前などを、1行の表示用に整える。危ない文字を空白にし、空白を詰め、長さを切る。
 * 確認画面(confirm)に名前を出すときに、改行で偽の文言を差し込まれるのを防ぐため。
 * 守ること: 危ない文字が残らない / 長さ ≤ max / 前後に空白がない / 2回かけても同じ / 絵文字を途中で切らない。
 */
export function cleanName(s: string, max = 64): string {
  return s
    .replace(UNSAFE_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    // 絵文字などの途中(サロゲートペアの前半)で切れたら、その半端な1文字を落とす
    .replace(/[\ud800-\udbff]$/, "")
    // 切った位置が空白の直後だと、末尾に空白が残るので取る
    .trimEnd();
}

/** 画面に出す本文の上限(文字数)。巨大な投稿で画面が固まらないように。 */
export const DISPLAY_MAX = 5000;

/** 表示用に本文を上限で切る。切ったかどうかも返す。絵文字を途中で切らない。 */
export function clampForDisplay(content: string, max = DISPLAY_MAX): { text: string; truncated: boolean } {
  if (content.length <= max) return { text: content, truncated: false };
  return { text: content.slice(0, max).replace(/[\ud800-\udbff]$/, ""), truncated: true };
}

// ---------- 本文の解析(URL・nostr: 参照・引用) ----------

const BECH32 = "[02-9ac-hj-np-z]+";
const NOSTR_REF = new RegExp(`nostr:(?:npub|nprofile|note|nevent|naddr)1${BECH32}`, "g");
const QUOTE_REF = new RegExp(`nostr:((?:note|nevent)1${BECH32})`, "g");
export const URL_RE = /https?:\/\/[^\s<>"]+/g;
const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif)(?:\?\S*)?$/i;
const HEX64 = /^[0-9a-f]{64}$/;

export const isImageUrl = (u: string) => IMAGE_EXT.test(u);

/** URL と nostr: 参照を除いた「実質の本文」。 */
export function plainText(content: string): string {
  return content.replace(URL_RE, " ").replace(NOSTR_REF, " ").replace(/\s+/g, " ").trim();
}

/** 引用は最大この件数まで取りに行く。 */
export const MAX_QUOTES = 3;

/**
 * 本文中の nostr:note / nostr:nevent(引用)と q タグ(NIP-18)から引用先の ID を集める(最大 MAX_QUOTES 件)。
 * 引用に書かれた「このリレーにある」というヒントは使わない。ヒントは他人が自由に書けるので、そこへ接続すると
 * 閲覧者の IP を集められたり、ローカルネットワーク内のアドレスを探られたりする。
 */
export function quoteRefs(e: Pick<NostrEvent, "content" | "tags">): QuoteRef[] {
  const out = new Map<string, QuoteRef>();
  for (const m of e.content.matchAll(QUOTE_REF)) {
    try {
      const d = nip19.decode(m[1]);
      if (d.type === "note") out.set(d.data as string, { id: d.data as string });
      if (d.type === "nevent") {
        const v = d.data as { id: string };
        out.set(v.id, { id: v.id });
      }
    } catch {
      /* 壊れた参照は無視 */
    }
  }
  for (const tag of e.tags) {
    if (tag[0] === "q" && HEX64.test(tag[1] ?? "") && !out.has(tag[1])) out.set(tag[1], { id: tag[1] });
  }
  return [...out.values()].slice(0, MAX_QUOTES);
}

const SEGMENT_RE = new RegExp(`(https?:\\/\\/[^\\s<>"]+)|nostr:((?:npub|nprofile|note|nevent|naddr)1${BECH32})`, "g");

/**
 * 表示用に本文を分割する(テキスト・URL・メンション・引用・その他の参照)。
 * 守ること: URL は必ず http(s):// で始まる / 参照のない本文は text と url をつなげると元に戻る。
 */
export function segments(content: string): Segment[] {
  const out: Segment[] = [];
  let last = 0;
  for (const m of content.matchAll(SEGMENT_RE)) {
    if (m.index! > last) out.push({ t: "text", v: content.slice(last, m.index) });
    last = m.index! + m[0].length;
    if (m[1]) {
      out.push({ t: "url", v: m[1] });
      continue;
    }
    try {
      const d = nip19.decode(m[2]);
      if (d.type === "npub") out.push({ t: "mention", pubkey: d.data as string });
      else if (d.type === "nprofile") out.push({ t: "mention", pubkey: (d.data as { pubkey: string }).pubkey });
      else if (d.type === "note") out.push({ t: "quote", id: d.data as string });
      else if (d.type === "nevent") out.push({ t: "quote", id: (d.data as { id: string }).id });
      else out.push({ t: "ref", v: m[2] });
    } catch {
      out.push({ t: "text", v: m[0] });
    }
  }
  if (last < content.length) out.push({ t: "text", v: content.slice(last) });
  return out;
}

/** 判定器に渡す文章: 実質の本文 + 引用先の実質の本文。 */
export function buildState(e: Pick<NostrEvent, "content">, quotes: Pick<NostrEvent, "content">[]): string {
  const parts = [plainText(e.content)];
  for (const quote of quotes) {
    const q = plainText(quote.content);
    if (q) parts.push(`${t("[引用]", "[quote]")} ${q}`);
  }
  return parts.filter(Boolean).join("\n\n");
}

// ---------- 言語の見分け ----------

/** ひらがな・カタカナ・漢字。 */
const JA = /[぀-ヿ㐀-鿿]/;
/** ラテン文字以外の文字(ギリシャ・キリル・ヘブライ・アラビア・インド系・タイ・ハングル・かな・漢字)。 */
const NON_LATIN = /[Ͱ-ϿЀ-ӿ֐-ۿऀ-෿฀-๿ᄀ-ᇿ぀-ヿ㐀-鿿가-힯]/g;
/** 英語でよく出る短い語。ラテン文字の他の言語(スペイン語・ドイツ語など)と見分けるのに使う。 */
const EN_WORDS = new Set(
  ("the and is are was were be been to of in on at for with from by about as it its this that these those " +
   "you your i me my we our they them their he she his her not but or if so just what when how why who " +
   "can will would should could have has had do does did don't i'm it's there here all more some any " +
   "get got like one out up now new than then also very really").split(" "),
);

/**
 * 英語の投稿らしいか(安い見分け方)。ラテン文字以外がほとんど無く、よく出る英単語が一定の割合で含まれていること。
 * 短い投稿は語が少ないので、英単語が1つでもあればよしとする。
 */
export function looksEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  if (letters === 0) return false;
  if ((text.match(NON_LATIN)?.length ?? 0) / letters > 0.1) return false;
  const words = text.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [];
  if (words.length === 0) return false;
  const hits = words.filter((w) => EN_WORDS.has(w)).length;
  return words.length < 6 ? hits >= 1 : hits / words.length >= 0.12;
}

/** 選んだ言語の投稿か。日本語は「かな・漢字を含む」、英語は looksEnglish。 */
export function inLang(text: string, lang: Lang): boolean {
  return lang === "ja" ? JA.test(text) : looksEnglish(text);
}
