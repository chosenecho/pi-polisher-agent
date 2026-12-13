import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { runCli } from "../src/index.js";
import { runBatchCli, type BatchDependencies } from "../src/batch.js";
import { faithfulOptions } from "../src/prompts.js";

test("both CLI entry points opt into faithful prompts only on request", async t => {
  const expected = faithfulOptions;
  assert.deepEqual(Object.keys(expected).sort(), ["polisherPrompt","reviewerPrompt"]);
  const rootDir = await mkdtemp(join(tmpdir(), "faithful-"));
  t.after(() => rm(rootDir, { recursive:true, force:true }));
  const input = join(rootDir, "input");
  await mkdir(join(input, "one"), {recursive:true});
  await writeFile(join(input, "one", "Title [BV123].txt"), "原稿");
  const seen: unknown[] = [];
  const deps: BatchDependencies = {
    rootDir,
    resolveModelConfig: async () => ({models:createModels(), model:fauxProvider({provider:"faux"}).getModel(), thinkingLevel:"off"}),
    polishText: async (text, options) => {
      const {polisherPrompt, reviewerPrompt} = options;
      seen.push({polisherPrompt, reviewerPrompt});
      return {polishedText:text, passed:true, chunks:[], attempts:1};
    },
  };
  for (const flags of [["--faithful"], []]) {
    assert.equal(await runCli([...flags, "原稿"], deps), 0);
    assert.equal(await runBatchCli(["run", "--input", input, "--db", join(rootDir, "test.db"), "--force", ...flags], deps), 0);
  }
  const defaults = {polisherPrompt:undefined, reviewerPrompt:undefined};
  assert.deepEqual(seen, [expected, expected, defaults, defaults]);
});
