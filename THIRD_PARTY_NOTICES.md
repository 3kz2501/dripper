# Third-party notices

Dripper itself is released under the MIT License (see `LICENSE`).
The built site (`dist/`) bundles the following third-party software. Their full license
texts are in each package's `LICENSE` file under `node_modules/` (and in their upstream
repositories).

| Component | License | Upstream |
|---|---|---|
| nostr-tools | Unlicense | https://github.com/nbd-wtf/nostr-tools |
| @noble/curves, @noble/hashes, @noble/ciphers | MIT (Copyright (c) Paul Miller) | https://github.com/paulmillr |
| @scure/base | MIT (Copyright (c) Paul Miller) | https://github.com/paulmillr/scure-base |
| @huggingface/transformers | Apache-2.0 | https://github.com/huggingface/transformers.js |
| @huggingface/tokenizers | Apache-2.0 | https://github.com/huggingface/tokenizers |
| @huggingface/jinja | MIT | https://github.com/huggingface/huggingface.js |
| onnxruntime-web | MIT (Copyright (c) Microsoft Corporation) | https://github.com/microsoft/onnxruntime |
| @r4ai/laya-web | Apache-2.0 (NOTICE below) | https://github.com/r4ai/laya-web |
| flatbuffers | Apache-2.0 | https://github.com/google/flatbuffers |
| protobufjs, long | BSD-3-Clause | https://github.com/protobufjs/protobuf.js |
| Lucide icons (thumbs-up, thumbs-down, volume-x; adapted) | ISC (below) | https://lucide.dev/ |

Models are not bundled. They are downloaded at run time from their own hosts under their
own licenses (for example, the Laya model by Convai Innovations is Apache-2.0).

---

## @r4ai/laya-web — NOTICE

```
Laya Web
Copyright 2026 Laya Web contributors

This project adapts prompt construction, calibration and neural architecture from:
- laya-mlx, https://github.com/mizorewww/laya-mlx
  Copyright 2026 laya-mlx contributors; Apache-2.0.
  Source revision: fc1df62828a3fedf4d8229fdac1cbd85f1cdf337
- Laya, https://github.com/NandhaKishorM/laya
  Copyright Convai Innovations and Laya contributors; Apache-2.0.
  Upstream revision cited by laya-mlx: 6a5819129eb220570792e417e49723d697efd76f
- ModernBERT architecture, Hugging Face Transformers; Apache-2.0.

Modifications: TypeScript browser protocol/runtime, a portable ONNX export using
PyTorch, separated FP16 vocabulary embeddings, single-question execution, and a
minimal browser example. This is an independent port, not an official release
of Convai Innovations or laya-mlx.

Pretrained weights are downloaded separately from Convai Innovations on
Hugging Face (Apache-2.0). No weights are included in Git or the npm package.

The JavaScript build bundles @huggingface/tokenizers 0.2.0 by Hugging Face
(Apache-2.0). Local modifications restore Rust-compatible Metaspace split=true
and normalized=false added-token behavior. The patch is in patches/ and is
covered by reduced regression cases and reference-tokenizer comparisons.
```

## Lucide — ISC License

```
ISC License

Copyright (c) for portions of Lucide are held by Cole Bemis 2013-2022 as part of Feather (MIT).
All other copyright (c) for Lucide are held by Lucide Contributors 2022.

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```
