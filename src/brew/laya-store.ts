// Laya のモデルを「このブラウザに保存」する(OPFS: Origin Private File System)。
// 保存先は「このブラウザ × このサイト」ごとに分かれていて、他のサイトやサーバーからは見えない。サーバーには何も送らない。
// 何が正しいかの判断は core/laya-files.ts。ここは読み書きだけ。
//
// 保存の手順: 前の保存を消す → config.json → 残りのファイル → 最後に meta.json(記録)を書く。
// meta.json があり、全ファイルの大きさが記録と合うときだけ「保存済み」として使う(途中で止まった保存は使わない)。
import { t } from "../i18n";
import {
  expectedSizes, LAYA_FILES, LAYA_LOCAL_BASE, localFileOf, parseStoredMeta, pickLayaFiles, sizeMismatches, storedComplete,
  totalBytes, type LayaFile, type LayaStoredMeta,
} from "../core/laya-files";

const DIR = "dripper-laya-model";
const META = "meta.json";

export type SaveProgress = { file: LayaFile; loaded: number; total?: number; doneBytes: number; allBytes?: number };

/** この環境で保存できるか(OPFS と書き込みに対応しているか)。 */
export function storeSupported(): boolean {
  return typeof navigator !== "undefined" && !!navigator.storage?.getDirectory &&
    typeof FileSystemFileHandle !== "undefined" && "createWritable" in FileSystemFileHandle.prototype;
}

async function modelDir(create: boolean): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle(DIR, { create });
  } catch {
    return null;
  }
}

/** "tokenizer/tokenizer.json" のようなパスのファイル。決まった一覧(LAYA_FILES)の名前だけを渡すこと。 */
async function fileHandle(dir: FileSystemDirectoryHandle, path: LayaFile | typeof META, create: boolean): Promise<FileSystemFileHandle> {
  const parts = path.split("/");
  let d = dir;
  for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p, { create });
  return d.getFileHandle(parts[parts.length - 1], { create });
}

/** 保存済みのモデル(完全なものだけ)。無い・途中で止まった・壊れているなら null。 */
export async function storedModel(): Promise<{ meta: LayaStoredMeta; files: Record<LayaFile, File> } | null> {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
  const dir = await modelDir(false);
  if (!dir) return null;
  try {
    const meta = parseStoredMeta(await (await (await fileHandle(dir, META, false)).getFile()).text());
    if (!meta) return null;
    const files = {} as Record<LayaFile, File>;
    for (const f of LAYA_FILES) files[f] = await (await fileHandle(dir, f, false)).getFile();
    const sizes = Object.fromEntries(LAYA_FILES.map((f) => [f, files[f].size])) as Record<LayaFile, number>;
    return storedComplete(meta, sizes) ? { meta, files } : null;
  } catch {
    return null;
  }
}

/** 保存したモデルを消す(容量を空ける)。 */
export async function deleteStored(): Promise<void> {
  try {
    await (await navigator.storage.getDirectory()).removeEntry(DIR, { recursive: true });
  } catch {
    /* もともと無い */
  }
}

type Opener = (f: LayaFile) => Promise<{ body: ReadableStream<Uint8Array>; size?: number }>;

async function save(from: LayaStoredMeta["from"], open: Opener, knownTotal: number | undefined,
  onProgress: (p: SaveProgress) => void, signal?: AbortSignal): Promise<LayaStoredMeta> {
  try {
    return await saveInner(from, open, knownTotal, onProgress, signal);
  } catch (err) {
    // 失敗・中止したら、途中まで書いたファイルを消す(使わないのに数百 MB を占め続けないように)
    await deleteStored();
    throw err;
  }
}

async function saveInner(from: LayaStoredMeta["from"], open: Opener, knownTotal: number | undefined,
  onProgress: (p: SaveProgress) => void, signal?: AbortSignal): Promise<LayaStoredMeta> {
  if (!storeSupported())
    throw new Error(t("このブラウザは、モデルの保存(OPFS)に対応していません。新しい Chrome / Edge / Firefox / Safari を使ってください。",
      "This browser can't save the model (OPFS). Please use a recent Chrome / Edge / Firefox / Safari."));
  // 前の保存を先に消す(容量を空けるのと、途中で止まったときに古い記録が残らないように)
  await deleteStored();
  const est = await navigator.storage.estimate?.().catch(() => undefined);
  if (knownTotal && est?.quota !== undefined && est.usage !== undefined && est.quota - est.usage < knownTotal)
    throw new Error(t(`ブラウザの保存容量が足りません(約 ${Math.ceil(knownTotal / 1e6)}MB 必要)`, `Not enough browser storage (about ${Math.ceil(knownTotal / 1e6)}MB needed)`));
  // 容量が足りなくなったときなどに、ブラウザが勝手に消さないよう頼む(断られても保存は続ける)
  await navigator.storage.persist?.().catch(() => false);
  const dir = (await modelDir(true))!;
  const sizes = {} as Record<LayaFile, number>;
  let expected: Partial<Record<LayaFile, number>> = {};
  let doneBytes = 0;
  // config.json を最初に書き、そこに書かれた大きさで残りのファイルを確かめる
  for (const f of LAYA_FILES) {
    signal?.throwIfAborted();
    const src = await open(f);
    const total = expected[f] ?? src.size;
    const w = await (await fileHandle(dir, f, true)).createWritable();
    let loaded = 0;
    const counter = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, c) {
        loaded += chunk.byteLength;
        if (expected[f] !== undefined && loaded > expected[f]!) throw new Error(`size mismatch: ${f}`);
        onProgress({ file: f, loaded, total, doneBytes: doneBytes + loaded, allBytes: knownTotal });
        c.enqueue(chunk);
      },
    });
    // 失敗・中止したら、書きかけのファイルは捨てる(pipeTo が writable を abort する)
    await src.body.pipeThrough(counter).pipeTo(w, { signal });
    sizes[f] = loaded;
    doneBytes += loaded;
    if (f === "config.json") {
      expected = expectedSizes(await (await (await fileHandle(dir, f, false)).getFile()).text());
      if (knownTotal === undefined) {
        const sum = totalBytes(expected);
        if (sum > 0) knownTotal = sum + loaded;
      }
    }
  }
  const bad = sizeMismatches(expected, sizes);
  if (bad.length) {
    throw new Error(t(`ファイルの大きさが config.json と合いません: ${bad.join(", ")}`, `File sizes don't match config.json: ${bad.join(", ")}`));
  }
  const meta: LayaStoredMeta = { v: 1, from, savedAt: Date.now(), sizes };
  const mw = await (await fileHandle(dir, META, true)).createWritable();
  await mw.write(JSON.stringify(meta));
  await mw.close();
  return meta;
}

/**
 * PC のフォルダ(フォルダ選択で渡されたファイル)から保存する。ファイルの中身はサーバーに送らない。
 * 選んだのがモデルのフォルダでも、その親でもよい(core/laya-files.ts の pickLayaFiles)。
 */
export async function saveFromFolder(list: File[], onProgress: (p: SaveProgress) => void, signal?: AbortSignal): Promise<LayaStoredMeta> {
  const pick = pickLayaFiles(list.map((f) => ({ path: f.webkitRelativePath || f.name, size: f.size })));
  if (!pick.ok)
    throw new Error(pick.reason === "missing"
      ? t(`変換したモデルのフォルダではないようです。見つからないファイル: ${pick.missing.join(", ")}`,
          `This doesn't look like a converted model folder. Missing: ${pick.missing.join(", ")}`)
      : t(`ファイルが大きすぎます: ${pick.file}`, `File too large: ${pick.file}`));
  const file = (f: LayaFile) => list[pick.files[f]];
  // 書き込む前に、config.json に書かれた大きさと合うかを確かめる(違うモデルのファイルが混ざっていないか)
  const expected = expectedSizes(await file("config.json").text());
  const bad = sizeMismatches(expected, Object.fromEntries(LAYA_FILES.map((f) => [f, file(f).size])));
  if (bad.length) throw new Error(t(`ファイルの大きさが config.json と合いません: ${bad.join(", ")}`, `File sizes don't match config.json: ${bad.join(", ")}`));
  const name = (file("config.json").webkitRelativePath || "").split("/").slice(0, -1).join("/") || "(folder)";
  const total = LAYA_FILES.reduce((s, f) => s + file(f).size, 0);
  return save({ type: "folder", name }, async (f) => ({ body: file(f).stream(), size: file(f).size }), total, onProgress, signal);
}

/** URL から取得して保存する(base は core/policy.ts の resolveModelBase で確かめたもの)。次からは通信せずに使える。 */
export async function saveFromUrl(base: string, onProgress: (p: SaveProgress) => void, signal?: AbortSignal): Promise<LayaStoredMeta> {
  return save({ type: "url", url: base }, async (f) => {
    const res = await fetch(new URL(f, base), { signal });
    if (!res.ok || !res.body) throw new Error(t(`${f} を取得できませんでした(HTTP ${res.status})`, `Could not fetch ${f} (HTTP ${res.status})`));
    const len = Number(res.headers.get("content-length"));
    return { body: res.body, size: Number.isSafeInteger(len) && len > 0 ? len : undefined };
  }, undefined, onProgress, signal);
}

/**
 * Worker の中で、架空の URL(LAYA_LOCAL_BASE)への fetch を保存したファイルで返すようにする。
 * それ以外(ONNX Runtime の wasm など)はいつも通り通信する。返したら LAYA_LOCAL_BASE を laya-web に渡す。
 */
export function serveStored(files: Record<LayaFile, File>): string {
  const net = globalThis.fetch.bind(globalThis);
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const f = localFileOf(url);
    if (!f) return net(input, init);
    return Promise.resolve(new Response(files[f], { headers: { "content-length": String(files[f].size) } }));
  }) as typeof fetch;
  return LAYA_LOCAL_BASE;
}
