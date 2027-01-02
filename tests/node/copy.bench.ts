import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { copyEntry } from "../../src/node/folders";

// Speed comparison for the parallel copy, kept out of the required test run: the vitest
// include pattern is tests/**/*.test.ts, so this file only runs under `vitest bench`.
// The unit suite asserts the concurrency itself (see copy.test.ts); timing belongs here,
// where a busy machine skews numbers instead of failing CI. Run with:
//   npx vitest bench --run tests/node/copy.bench.ts

const base = mkdtempSync(join(tmpdir(), "delta-copy-bench-"));
const left = join(base, "L");
let run = 0;

/** The same shape as the unit test's tree: many small files spread over folders. */
function bigTree(root: string, count: number) {
  for (let i = 0; i < count; i++) {
    const dir = join(root, `d${i % 40}`, `s${i % 3}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `f${i}.txt`), `file ${i}\n`.repeat(50));
  }
  writeFileSync(join(root, "large.bin"), Buffer.alloc(3 * 1024 * 1024, 7));
}

beforeAll(() => {
  mkdirSync(left);
  bigTree(join(left, "many"), 2000);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("copying a tree of 2000 small files", () => {
  it(
    "copyEntry against a sequential fs.cp",
    async ({ bench }) => {
      await bench.compare(
        bench("copyEntry (16 files at a time, staged)", async () => {
          const right = join(base, `R${run++}`);
          mkdirSync(right);
          const result = await copyEntry({
            leftRoot: left,
            rightRoot: right,
            relPath: "many",
            from: "left",
          });
          if (!result.ok) throw new Error(result.message);
        }),
        bench("fs.cp (sequential tree walk)", async () => {
          await fs.cp(join(left, "many"), join(base, `sequential${run++}`), {
            recursive: true,
            preserveTimestamps: true,
            verbatimSymlinks: true,
          });
        }),
        // Each iteration copies the whole tree, so a handful of samples is plenty.
        { iterations: 8, warmupIterations: 2, time: 0, warmupTime: 0 },
      );
    },
    180000,
  );
});
