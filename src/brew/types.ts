// Brewer: Recipe ごとの判定を行う差し替え可能な層。
// 入出力は TypeSafe Jev の /v1/systemone 形式に寄せてある
// (Jev 本家 / laya-serve / ollaya / ブラウザ内モデルを同じ形で扱うため)。
// 今は noul(ある条件が成り立つ確率)だけを使う。

export interface NoulQuestion {
  type: "noul";
  instructions: string;
  /**
   * 例から学習する Brewer(embed-browser)用の正例・負例。/v1/systemone には送らない。
   * pos = Recipe の「例」と 👍 を付けた投稿 / neg = 👎 を付けた投稿
   */
  examples?: { pos: string[]; neg: string[] };
  /**
   * 他の人が公開した学習済みモデル(取り込んだ Recipe のもの)。embed-browser 用。
   * 自分の 👍/👎 が少ないうちはこれで判定し、たまったらこれを出発点にして学習し直す。
   */
  prior?: PriorModel;
}

/** 埋め込み判定器の学習済みモデル(ロジスティック回帰)。w は Float32Array の base64。 */
export interface PriorModel {
  embedder: string; // 学習に使った埋め込みモデル。違うモデルでは使えない
  dim: number;
  w: string;
  b: number;
}

/** 書き出した学習済みモデル。pos / neg は学習に使った正例・負例の件数。 */
export interface ExportedModel extends PriorModel {
  pos: number;
  neg: number;
}

export type Question = NoulQuestion;

export interface NoulAnswer {
  type: "noul";
  noul: number; // 0..1, P(true)
}

export type Answer = NoulAnswer;

export interface BrewRequest {
  state: string;
  questions: Record<string, Question>;
  /** 試し判定。true のとき Brewer の内部統計(背景分布など)を更新しない */
  probe?: boolean;
}

export interface BrewResult {
  answers: Record<string, Answer>;
  ms: number;
}

export interface BrewerStatus {
  phase: "idle" | "loading" | "ready" | "error";
  detail?: string;
  progress?: number; // 0..1
}

export interface Brewer {
  readonly id: string;
  readonly label: string;
  init(onStatus: (s: BrewerStatus) => void): Promise<void>;
  brew(req: BrewRequest): Promise<BrewResult>;
  /** 学習済みモデルを書き出す(学習する判定器だけ)。学習できるだけの例がなければ null */
  exportModel?(key: string, q: Question): Promise<ExportedModel | null>;
  dispose(): void;
}
