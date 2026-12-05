// アプリ全体で使う型。core(純粋な処理)が持ち、通信・保存・画面の層はここから使う。
import type { ExportedModel, PriorModel } from "../brew/types";
import type { Lang } from "../i18n";

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

/** 署名する前のイベント。 */
export type EventTemplate = { kind: number; created_at: number; tags: string[][]; content: string };

export interface Profile {
  name: string;
  picture?: string;
  bot: boolean; // NIP-24 の bot 申告、または名前に bot / ボット を含む
}

/** Dripper で編集するプロフィールの項目。 */
export interface ProfileFields {
  name: string;
  about: string;
  picture: string;
  lud16: string; // ライトニングアドレス(zap の受け取り先)
}

export type Account =
  | { type: "nip07"; pubkey: string }
  | { type: "local"; pubkey: string; ncryptsec?: string; sk?: string };

export interface QuoteRef {
  id: string;
}

export type Segment =
  | { t: "text"; v: string }
  | { t: "url"; v: string }
  | { t: "mention"; pubkey: string }
  | { t: "quote"; id: string }
  | { t: "ref"; v: string };

export interface Recipe {
  id: string;
  name: string;
  instructions: string; // noul の仮説文。「この投稿は〜である。」の形が効きやすい
  examples: string[]; // こういう投稿が欲しい、という例文(embed-browser が正例として使う)
  tags: string[]; // 仕入れ先のハッシュタグ(# なし)。global に加えて、このタグの投稿を過去にさかのぼって取りに行く
  prior?: PriorModel; // 他の人が公開した学習済みモデル(取り込んだときだけ)
  origin?: { pubkey: string; d: string; name: string }; // 取り込み元の公開 Recipe
  published?: { at: number; pubkey: string }; // 最後に公開した日時(秒)とアカウント。同じ Recipe の再公開は上書きになる
  threshold: number; // これ以上の noul で Cup(TL)に入れる
  enabled: boolean;
}

export interface GrindConfig {
  minLength: number;
  langOnly: boolean; // 画面の言語(日本語 / 英語)の投稿だけを判定する
  skipReplies: boolean;
  muteWords: string[];
  mutedAuthors: string[]; // hex pubkey。bot など、投稿者ごと判定対象から外す
  skipBots: boolean; // プロフィールで bot と分かる投稿者を除外する
  maxQueue: number; // 判定待ちの上限。超えたら古いものから捨てる
}

export interface BackendConfig {
  kind: "embed-browser" | "laya-browser" | "nli-browser" | "systemone-http";
  /**
   * source: モデルの読み込み先。
   *   browser … このブラウザに保存したモデル(OPFS。フォルダから取り込む・URL から保存する)
   *   url     … model の URL から毎回読み込む
   *   dev     … 手元の開発サーバーの /models/laya/(localhost で開いているときだけ)
   */
  laya: { source: "browser" | "url" | "dev"; model: string; device: "auto" | "webgpu" | "wasm" };
  embed: { model: string; device: "auto" | "webgpu" | "wasm"; dtype: string; prefix: string };
  nli: { model: string; device: "auto" | "webgpu" | "wasm"; dtype: string; scoring: "3way" | "2way" };
  /** keyOrigin: API キーを入力したときの送り先のオリジン。キーはこのオリジンにだけ送る */
  systemone: { baseUrl: string; apiKey: string; keyOrigin?: string; model: string };
}

export interface Settings {
  lang: Lang; // 画面の言語。Grind の「選んだ言語の投稿だけ」もこれに合わせる
  relays: string[];
  recipes: Recipe[];
  picks: string[]; // hex pubkey。以前の「追加で見たい人」(画面からは消したが、保存済みの分は引き続き Picks に出す)
  picksFromFollows: boolean; // ログイン中のアカウントのフォローを Picks に出す
  picksFollowListsOf: string[]; // hex pubkey。この人たちのフォロー一覧も Picks に加える
  autoStart: boolean; // ページを開いたら自動で開始する
  grind: GrindConfig;
  backend: BackendConfig;
  display: { showImages: boolean }; // 画像を自動で読み込む(画像サーバーに IP が伝わる)
  sources: { tagLookbackHours: number }; // ハッシュタグ取得で何時間さかのぼるか
}

export interface Feedback {
  recipeId: string;
  eventId: string;
  content: string;
  score: number; // 判定時の noul
  backend: string; // 判定した Brewer の識別子(backendKey)。点数の尺度が違うので評価はこれごとに分ける
  label: 0 | 1; // 👎=0 / 👍=1
  at: number;
}

/** 公開 Recipe の中身(kind 30078 の content)。 */
export interface SharedRecipe {
  v: 1;
  name: string;
  instructions: string;
  examples: string[];
  tags: string[];
  threshold: number;
  model: ExportedModel | null;
  /** 作った環境(公開したときの判定器と、そのモデル)。古い公開物には無いことがある */
  brewer?: { kind: string; model: string };
}

/** リレーから取ってきた公開 Recipe。 */
export interface PublishedRecipe {
  pubkey: string;
  d: string;
  createdAt: number;
  recipe: SharedRecipe;
  naddr: string;
}
