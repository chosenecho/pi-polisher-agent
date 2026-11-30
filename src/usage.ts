import type { Usage } from "@earendil-works/pi-ai";

/** reasoning 是 output 的子集，单独累计但不重复加入 totalTokens。 */
export function sumUsage(values: readonly (Usage | undefined)[]): Usage {
  const present = values.filter((value): value is Usage => value !== undefined);
  const result: Usage = {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  for (const value of present) {
    result.input += value.input;
    result.output += value.output;
    result.cacheRead += value.cacheRead;
    result.cacheWrite += value.cacheWrite;
    result.totalTokens += value.totalTokens;
    result.cost.input += value.cost.input;
    result.cost.output += value.cost.output;
    result.cost.cacheRead += value.cost.cacheRead;
    result.cost.cacheWrite += value.cost.cacheWrite;
    result.cost.total += value.cost.total;
    for (const field of ["cacheWrite1h", "reasoning"] as const) {
      if (value[field] !== undefined) result[field] = (result[field] ?? 0) + value[field];
    }
  }
  // 混合计费来源时不能把总费用标为供应商账单。
  result.cost.totalFromProvider = present.length > 0 && present.every((value) => value.cost.totalFromProvider === true);
  return result;
}
