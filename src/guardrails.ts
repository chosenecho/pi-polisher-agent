import type { GlossaryEntry } from "./glossary.js";

export type FidelityAlertCode =
  | "compression_too_high"
  | "expansion_too_high"
  | "missing_numbers"
  | "added_numbers"
  | "missing_terms"
  | "context_leak"
  | "chatty_preamble"
  | "unfixed_glossary_alias";

export interface FidelityAlert {
  code: FidelityAlertCode;
  message: string;
}

export interface FidelityCheckReport {
  originalEffectiveChars: number;
  draftEffectiveChars: number;
  lengthRatio: number;
  missingNumbers: string[];
  addedNumbers: string[];
  missingTerms: string[];
  alerts: FidelityAlert[];
}

export interface FidelityCheckOptions {
  previousContext?: string;
  glossary?: readonly GlossaryEntry[];
  minLengthRatio?: number;
  maxLengthRatio?: number;
}

const FILLER_REGEX =
  /(?:怎么说呢|就是说|其实呢|然后呢|那接下来呢|对不对|是不是|你知道吧|大家可以看到|嗯+|呃+|啊+|哦+|嘛|吧|呢|那个)/g;

const CHATTY_PREAMBLE_REGEX =
  /^(?:好的[，,。！!\s]*)?(?:(?:以下|下面)是(?:我为您|为您)?润色后的?|润色后(?:的文本|结果|如下)?[:：]|修改后(?:的文本|结果|如下)?[:：])/;

const IGNORED_LATIN_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "will", "can",
  "not", "but", "are", "was", "were", "you", "your", "our", "its", "all",
  "one", "two", "yes", "ok", "okay",
]);

export function runFidelityChecks(
  originalText: string,
  draftText: string,
  options: FidelityCheckOptions = {},
): FidelityCheckReport {
  const minLengthRatio = options.minLengthRatio ?? 0.55;
  const maxLengthRatio = options.maxLengthRatio ?? 1.35;

  const originalEffectiveChars = countEffectiveChars(originalText, true);
  const draftEffectiveChars = countEffectiveChars(draftText, false);
  const lengthRatio =
    originalEffectiveChars > 0
      ? Number((draftEffectiveChars / originalEffectiveChars).toFixed(2))
      : 1;

  const alerts: FidelityAlert[] = [];

  if (originalEffectiveChars >= 40) {
    if (lengthRatio < minLengthRatio) {
      alerts.push({
        code: "compression_too_high",
        message: `有效字数比例偏低（${Math.round(lengthRatio * 100)}%，原文约 ${originalEffectiveChars} 字 → 润色稿约 ${draftEffectiveChars} 字），请核查是否遗漏细节。`,
      });
    } else if (lengthRatio > maxLengthRatio) {
      alerts.push({
        code: "expansion_too_high",
        message: `有效字数比例偏高（${Math.round(lengthRatio * 100)}%，原文约 ${originalEffectiveChars} 字 → 润色稿约 ${draftEffectiveChars} 字），请核查是否扩写或重复上文。`,
      });
    }
  }

  const originalNumbers = extractNumbers(originalText);
  const draftNumbers = extractNumbers(draftText);
  const missingNumbers = diffMultiset(originalNumbers, draftNumbers);
  const addedNumbers = diffMultiset(draftNumbers, originalNumbers);

  if (missingNumbers.length > 0) {
    alerts.push({
      code: "missing_numbers",
      message: `原文中的数值/时间锚点在润色稿中未见对应：${missingNumbers.join("、")}。`,
    });
  }
  if (addedNumbers.length > 0) {
    alerts.push({
      code: "added_numbers",
      message: `润色稿中出现了原文未见的数值/时间锚点：${addedNumbers.join("、")}。`,
    });
  }

  const originalTerms = extractLatinTerms(originalText);
  const draftLower = draftText.toLowerCase();
  const missingTerms = originalTerms.filter((term) => !draftLower.includes(term.toLowerCase()));
  if (missingTerms.length > 0) {
    alerts.push({
      code: "missing_terms",
      message: `原文中的英文术语/缩写未在润色稿中保留：${missingTerms.join("、")}。`,
    });
  }

  if (options.previousContext && hasContextLeak(options.previousContext, draftText)) {
    alerts.push({
      code: "context_leak",
      message: "润色稿开头疑似重复输出了 <previous_context>（上一块衔接上文）的内容。",
    });
  }

  if (CHATTY_PREAMBLE_REGEX.test(draftText.trim())) {
    alerts.push({
      code: "chatty_preamble",
      message: "润色稿开头疑似包含寒暄或说明前缀，违反纯净输出准则。",
    });
  }

  if (options.glossary && options.glossary.length > 0) {
    const origLower = originalText.toLowerCase();
    const unfixed: string[] = [];
    for (const entry of options.glossary) {
      for (const alias of entry.aliases) {
        const aliasLower = alias.toLowerCase();
        if (alias.length > 0 && origLower.includes(aliasLower) && draftLower.includes(aliasLower)) {
          unfixed.push(`"${alias}" → 应为 "${entry.term}"`);
        }
      }
    }
    if (unfixed.length > 0) {
      alerts.push({
        code: "unfixed_glossary_alias",
        message: `术语表指定的 ASR 误识词仍未修正：${unfixed.join("；")}。`,
      });
    }
  }

  return {
    originalEffectiveChars,
    draftEffectiveChars,
    lengthRatio,
    missingNumbers,
    addedNumbers,
    missingTerms,
    alerts,
  };
}

export function formatFidelityChecksForReview(report: FidelityCheckReport | undefined): string {
  if (!report || report.alerts.length === 0) return "";
  return [
    "<automated_checks>",
    "以下是程序自动预检发现的潜在漂移风险线索，请对照原文与润色稿核实（属合理书面化或口误纠错可放行，确属遗漏/篡改/泄漏必须判不通过）：",
    ...report.alerts.map((alert, idx) => `${idx + 1}. [${alert.code}] ${alert.message}`),
    "</automated_checks>",
  ].join("\n");
}

function countEffectiveChars(text: string, stripFillers: boolean): number {
  const working = stripFillers ? text.replace(FILLER_REGEX, "") : text;
  return working.replace(/[\s\p{P}\p{S}]+/gu, "").length;
}

function extractNumbers(text: string): string[] {
  const matches = text.match(/\d+(?:[:：.]\d+)*(?:[%％])?/g) ?? [];
  return matches.map((tok) => tok.replace("％", "%").replace("：", ":"));
}

function diffMultiset(source: readonly string[], target: readonly string[]): string[] {
  const remaining = new Map<string, number>();
  for (const item of target) {
    remaining.set(item, (remaining.get(item) ?? 0) + 1);
  }
  const missing: string[] = [];
  for (const item of source) {
    const count = remaining.get(item) ?? 0;
    if (count > 0) remaining.set(item, count - 1);
    else missing.push(item);
  }
  return missing;
}

function extractLatinTerms(text: string): string[] {
  const matches = text.match(/\b[A-Za-z][A-Za-z0-9_-]{1,}\b/g) ?? [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const term of matches) {
    const key = term.toLowerCase();
    if (IGNORED_LATIN_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    unique.push(term);
  }
  return unique;
}

function hasContextLeak(previousContext: string, draftText: string): boolean {
  const cleanContext = previousContext.replace(/[\s\p{P}]+/gu, "");
  const cleanDraft = draftText.replace(/[\s\p{P}]+/gu, "");
  if (cleanContext.length < 14 || cleanDraft.length < 14) return false;
  const tailProbe = cleanContext.slice(-Math.min(20, cleanContext.length));
  const headWindow = cleanDraft.slice(0, Math.min(cleanDraft.length, cleanContext.length + 30));
  return headWindow.includes(tailProbe);
}
