// Laya のモデルを「このブラウザに保存」して使うための、純粋な判断(どのファイルが要るか・選んだフォルダが正しいか)。
// 保存先(OPFS)の読み書きは brew/laya-store.ts、Worker での読み込みは brew/laya.worker.ts が行う。
//
// 保存したモデルは、Worker の中だけで使う架空の URL(LAYA_LOCAL_BASE)として laya-web に渡す。
// Worker の fetch は、この URL の下の決まったファイル名だけを保存したファイルで返し、それ以外はいつも通り通信する。
// ファイル名は決まった一覧と完全に一致するものだけ受け付けるので、"../" などで別のファイルを読ませることはできない。

/** laya-web が読み込むファイル(laya-web の loadWithRuntime と同じ一覧)。 */
export const LAYA_FILES = [
  "config.json",
  "embeddings.f16.bin",
  "model.onnx.data",
  "model.onnx",
  "tokenizer/tokenizer.json",
  "tokenizer/tokenizer_config.json",
] as const;
export type LayaFile = (typeof LAYA_FILES)[number];

/** 保存したモデルを指す、Worker の中だけで使う架空の URL(.invalid は実在しないことが保証されたドメイン)。 */
export const LAYA_LOCAL_BASE = "https://laya-local.invalid/";

/** 架空の URL が指すファイル。一覧にない・別の場所・クエリ付きなどは null(= 保存したファイルでは返さない)。 */
export function localFileOf(url: string): LayaFile | null {
  if (typeof url !== "string" || !url.startsWith(LAYA_LOCAL_BASE)) return null;
  const rest = url.slice(LAYA_LOCAL_BASE.length);
  return (LAYA_FILES as readonly string[]).includes(rest) ? (rest as LayaFile) : null;
}

/** 1ファイルの上限(変換したモデルの一番大きいファイルは約 500MB)。極端な大きさのファイルを保存しないように。 */
export const LAYA_FILE_MAX = 2 * 1024 ** 3;

export type PickResult =
  | { ok: true; files: Record<LayaFile, number> } // ファイル名 → 渡された一覧での位置
  | { ok: false; reason: "missing"; missing: LayaFile[] }
  | { ok: false; reason: "too-large"; file: string };

/**
 * フォルダ選択で渡されたファイル(path はフォルダからの相対パス。例: "laya/tokenizer/tokenizer.json")から、
 * モデルのファイルを選ぶ。選んだのがモデルのフォルダでも、その親のフォルダでもよい。
 * config.json のある場所をモデルのフォルダとみなし、必要なファイルが全部そろう一番浅い場所を使う。
 */
export function pickLayaFiles(entries: { path: string; size: number }[]): PickResult {
  const norm = entries.map((e) => e.path.replaceAll("\\", "/"));
  const roots = norm
    .filter((p) => p === "config.json" || p.endsWith("/config.json"))
    .map((p) => p.slice(0, p.length - "config.json".length))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  let bestMissing: LayaFile[] = [...LAYA_FILES];
  for (const root of roots) {
    const files = {} as Record<LayaFile, number>;
    const missing: LayaFile[] = [];
    for (const f of LAYA_FILES) {
      const i = norm.indexOf(root + f);
      if (i < 0) missing.push(f);
      else files[f] = i;
    }
    if (missing.length === 0) {
      for (const f of LAYA_FILES) {
        const size = entries[files[f]].size;
        if (!Number.isSafeInteger(size) || size < 0 || size > LAYA_FILE_MAX) return { ok: false, reason: "too-large", file: f };
      }
      return { ok: true, files };
    }
    if (missing.length < bestMissing.length) bestMissing = missing;
  }
  return { ok: false, reason: "missing", missing: bestMissing };
}

/**
 * config.json に書かれた各ファイルの大きさ(laya-web の書き出しが入れる files.<名前>.bytes)。
 * 読めない・書かれていないファイルは含めない。保存の途中で壊れていないかを、この大きさで確かめる。
 */
export function expectedSizes(configText: string): Partial<Record<LayaFile, number>> {
  let j: unknown;
  try {
    j = JSON.parse(configText);
  } catch {
    return {};
  }
  const files = j && typeof j === "object" ? (j as { files?: unknown }).files : undefined;
  if (!files || typeof files !== "object") return {};
  const out: Partial<Record<LayaFile, number>> = {};
  for (const f of LAYA_FILES) {
    const b = (files as Record<string, { bytes?: unknown } | undefined>)[f]?.bytes;
    if (typeof b === "number" && Number.isSafeInteger(b) && b >= 0 && b <= LAYA_FILE_MAX) out[f] = b;
  }
  return out;
}

/** config.json に書かれた大きさと、実際のファイルの大きさが違うファイル(書かれていないファイルは比べない)。 */
export function sizeMismatches(expected: Partial<Record<LayaFile, number>>, actual: Partial<Record<LayaFile, number>>): LayaFile[] {
  return LAYA_FILES.filter((f) => expected[f] !== undefined && actual[f] !== expected[f]);
}

/** 保存したモデルの記録(保存の最後に書く。これがあって大きさが合うときだけ、保存は完了している)。 */
export interface LayaStoredMeta {
  v: 1;
  /** どこから保存したか(表示用) */
  from: { type: "folder"; name: string } | { type: "url"; url: string };
  savedAt: number;
  sizes: Record<LayaFile, number>;
}

/** 保存した記録を読む。形が正しくなければ null(= 保存は完了していない)。 */
export function parseStoredMeta(text: string): LayaStoredMeta | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== "object" || Array.isArray(j)) return null;
  const m = j as Record<string, unknown>;
  if (m.v !== 1 || typeof m.savedAt !== "number" || !Number.isFinite(m.savedAt)) return null;
  const from = m.from as Record<string, unknown> | null;
  let src: LayaStoredMeta["from"];
  if (from && from.type === "folder" && typeof from.name === "string") src = { type: "folder", name: from.name.slice(0, 200) };
  else if (from && from.type === "url" && typeof from.url === "string") src = { type: "url", url: from.url.slice(0, 2000) };
  else return null;
  const sizes = m.sizes as Record<string, unknown> | null;
  if (!sizes || typeof sizes !== "object") return null;
  const out = {} as Record<LayaFile, number>;
  for (const f of LAYA_FILES) {
    const s = sizes[f];
    if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 0 || s > LAYA_FILE_MAX) return null;
    out[f] = s;
  }
  return { v: 1, from: src, savedAt: m.savedAt, sizes: out };
}

/** 保存したファイルの大きさが記録と全部一致するか(途中で止まった・消された保存を使わないように)。 */
export function storedComplete(meta: LayaStoredMeta, actual: Partial<Record<LayaFile, number>>): boolean {
  return LAYA_FILES.every((f) => actual[f] === meta.sizes[f]);
}

export const totalBytes = (sizes: Partial<Record<LayaFile, number>>) => LAYA_FILES.reduce((s, f) => s + (sizes[f] ?? 0), 0);
