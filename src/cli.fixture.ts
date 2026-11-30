// Offline subprocess adapter: intentionally imports no dotenv configuration or credentials.
import { createModels, fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai";
import { runCli } from "./index.js";
import { polishText } from "./workflow.js";

const scenario = process.argv[2];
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
    passed: scenario === "passed" || scenario === "boundary",
    summary: scenario === "passed" || scenario === "boundary" ? "忠实保留原意。" : "需要人工核实主体。",
    issues: scenario === "passed" || scenario === "boundary" ? [] : ["主体指代不明确。"],
    suggestions: scenario === "passed" || scenario === "boundary" ? [] : ["回查原文主体。"],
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
