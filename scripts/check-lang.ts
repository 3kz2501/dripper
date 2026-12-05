// Grind の「選んだ言語の投稿だけ」の見分け方を、例文で確かめる(通信なし)。
//   bun run scripts/check-lang.ts
import { inLang } from "../src/core/text";

const cases: [string, "ja" | "en", boolean][] = [
  ["エチオピアの浅煎りをハンドドリップで淹れた", "ja", true],
  ["GM! Just had my first coffee of the day", "en", true],
  ["Is anyone else running a relay on a Raspberry Pi?", "en", true],
  ["Bitcoin is the future of money and it will change everything", "en", true],
  ["This post is about coffee beans and roasting", "en", true],
  ["Bom dia! Hoje vou tomar um café com os amigos", "en", false],
  ["Hola a todos, ¿cómo están? Hoy es un buen día para programar", "en", false],
  ["Guten Morgen! Heute ist ein schöner Tag für einen Spaziergang", "en", false],
  ["Привет всем, как у вас дела сегодня?", "en", false],
  ["今日は English の勉強をした", "en", false],
  ["今日は English の勉強をした", "ja", true],
  ["GM! Just had my first coffee of the day", "ja", false],
  ["안녕하세요 오늘 날씨가 좋네요", "en", false],
  ["Pura vida, nostr", "en", false],
];

let fail = 0;
for (const [text, lang, want] of cases) {
  const got = inLang(text, lang);
  if (got !== want) fail++;
  console.log(`${got === want ? "ok  " : "FAIL"} [${lang}] ${want ? "keep" : "drop"}  ${text}`);
}
console.log(fail ? `${fail} failed` : "all passed");
if (fail) process.exit(1);
