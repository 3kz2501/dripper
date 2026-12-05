// テストで共通に使う、ランダムな入力の作り方(fast-check の Arbitrary)。
import fc from "fast-check";
import { bytesToHex } from "nostr-tools/utils";
import type { NostrEvent } from "../src/core/types";

/** 危ない文字(改行・文字の向きを変える文字・ゼロ幅・NUL・サロゲート単体・絵文字)を多めに混ぜた文字列。 */
export const nasty = fc.string({
  unit: fc.oneof(
    { weight: 6, arbitrary: fc.string({ minLength: 1, maxLength: 1 }) },
    { weight: 3, arbitrary: fc.constantFrom("\n", "\r", "\t", "‮", "⁦", "​", "﻿", "\u0000", "\u007f", " ", "あ", "漢", "😀", "\ud800", "\udc00", "<", ">", "\"", "'", "&", "/", "\\", ":") },
  ),
  maxLength: 200,
});

export const hex64 = fc.uint8Array({ minLength: 32, maxLength: 32 }).map(bytesToHex);
export const nowSec = fc.integer({ min: 1_600_000_000, max: 2_000_000_000 });

/** 署名を気にしない(テストでは verify を差し替える)ランダムなイベント。 */
export const event = (o: { kind?: fc.Arbitrary<number>; pubkey?: fc.Arbitrary<string>; tags?: fc.Arbitrary<string[][]>; content?: fc.Arbitrary<string> } = {}) =>
  fc.record({
    id: hex64,
    pubkey: o.pubkey ?? hex64,
    created_at: fc.integer({ min: 0, max: 2_100_000_000 }),
    kind: o.kind ?? fc.constant(1),
    tags: o.tags ?? fc.array(fc.array(fc.string({ maxLength: 70 }), { maxLength: 4 }), { maxLength: 6 }),
    content: o.content ?? nasty,
    sig: fc.constant(""),
  }) as fc.Arbitrary<NostrEvent>;

/** URL に紛れ込ませる、ブラウザが黙って取り除く・無視する文字。 */
export const urlNoise = fc.constantFrom("\t", "\n", "\r", " ", "\u0000", "\u001f");
