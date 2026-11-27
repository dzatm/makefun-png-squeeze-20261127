# png-squeeze

Lossless PNG recompression for the make.fun "Squeeze screenshots into the
smallest PNG" competition (27 November 2026). For each input PNG it decodes
to RGBA, tries reduced forms (palette, grey, grey+alpha, RGB, RGBA, tRNS
key) under several filter choices (fixed filters, per-row heuristics, and
brute force where per-row choice matters), then compresses the winner with
an optimal-parse deflate written for this entry (dynamic-programming parse
over precomputed matches, package-merge Huffman codes, row-distance match
seeding), keeping whichever of that stream or zlib level 9 is smaller.
Deterministic, no network, Node built-ins only.

Run: `node main.ts` with `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR` set.
