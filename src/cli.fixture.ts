// Offline subprocess adapter: intentionally imports no dotenv configuration or credentials.
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";
import { runCli } from "./index.js";
import { polishText } from "./workflow.js";

const scenario = process.argv[2];
if (scenario === "interactive") {
  const commands: string[] = JSON.parse(process.env.CLI_SCRIPT ?? "[]");
  const scriptedInput = new PassThrough();
  Object.defineProperty(scriptedInput, "isTTY", { value: true });
  const originalStderr = process.stderr;
  const scriptedStderr = new Writable({
    write(chunk, encoding, callback) {
      originalStderr.write(chunk, encoding, callback);
      if (chunk.toString() === "原文> ") {
        // Reply only after question() has installed its listener, without time delays.
        queueMicrotask(() => {
          const command = commands.shift();
          if (command === undefined) scriptedInput.end();
          else scriptedInput.write(`${command}\n`);
        });
      }
    },
  });
  Object.defineProperty(process, "stdin", { value: scriptedInput });
  Object.defineProperty(process, "stderr", { value: scriptedStderr });
  syncBuiltinESMExports();
}
const polisher = fauxProvider({ provider: "cli-faux-polisher" });
const reviewer = fauxProvider({ provider: "cli-faux-reviewer" });
const models = createModels();
models.setProvider(polisher.provider);
models.setProvider(reviewer.provider);
polisher.setResponses([
  fauxAssistantMessage([fauxText("今天会议确定了方案。")]),
]);
reviewer.setResponses([
  fauxAssistantMessage([fauxText(JSON.stringify({
    passed: scenario === "passed" || scenario === "boundary" || scenario === "interactive",
    summary: scenario === "passed" || scenario === "boundary" || scenario === "interactive" ? "忠实保留原意。" : "需要人工核实主体。",
    issues: scenario === "passed" || scenario === "boundary" || scenario === "interactive" ? [] : ["主体指代不明确。"],
    suggestions: scenario === "passed" || scenario === "boundary" || scenario === "interactive" ? [] : ["回查原文主体。"],
  }))]),
]);
let resolutionCount = 0;
process.exitCode = await runCli(process.argv.slice(3), {
  polishText: async (text, options) => {
    if (scenario === "stream-error") {
      options.onTextDelta?.("partial draft");
      throw new Error("offline interrupted stream");
    }
    const result = await polishText(text, options);
    if (scenario !== "boundary") return result;
    if (!options.boundaryReview) throw new Error("boundary-review flag was not forwarded");
    // Exercise the delivery policy for unresolved seams after successful chunk reviews.
    return {
      ...result,
      status: "needs_review",
      passed: false,
      failedChunks: [],
      boundaryReviews: [{
        chunkIndices: [1, 2], phase: "validation", resolved: false,
        review: { passed: false, summary: "相邻块主体衔接待核实。", issues: ["来源块1和2存在歧义。"], suggestions: [] },
      }],
    };
  },
  resolveModelConfig: async () => {
    if (scenario === "error") throw new Error("offline fixture error");
    resolutionCount++;
    return { models, model: resolutionCount === 1 ? polisher.getModel() : reviewer.getModel(), thinkingLevel: "off" };
  },
});
