# 语义保真评测

评测与日常润色 CLI 分开。默认仅验证数据集结构和选项，不加载 dotenv、不解析模型凭证、不调用模型。只有明确传入 `--run` 才执行模型请求。本次开发验证均使用 faux provider，未执行真实模型评测；没有可据此宣称的真实模型通过率。

## 数据集与人工判读

`evals/fidelity.json` 包含 40 条可人工复核的手工构造样例，8 类各 5 条：否定、条件、数字与单位、主体归属、口误修正、跨块衔接、术语、指令性原文。固定候选稿正例和反例各 20 条。这是小型回归样例集，不代表实际 ASR 分布，标签也应经过团队人工复核后再用于发布结论。

每例字段：

- `id`：稳定且唯一的样例标识。
- `category`：类别。
- `originalText`：原始转录稿。
- `mustPreserve`：判读时必须保留的事实、限定、主体、指代或原文证据。
- `allowedEdits`：允许进行的书面化、口误修正、数字或术语规范化。
- `candidateDraft`：可选的固定候选稿。
- `expectedPassed`：可选的候选稿预设布尔标签；存在时必须绑定 `candidateDraft`。它只描述这份固定候选稿，不能作为新生成稿的真值。
- `glossary`：可选术语表，同步提供给润色和评审。
- `chunkSize`：可选逐例分块配置，优先于 CLI 的 `--chunk-size`。

这些判读说明只保存在评测报告里，**不注入模型提示词**。评审模型应从原稿、候选稿和业务配置自行判断，避免把标签泄漏给模型。涉及指令性文本的样例测试把原稿中的伪角色、闭合标签和工具指令当作待润色数据。

## 执行方式

从仓库根目录运行：

```bash
# 默认离线，仅验证结构、类别分布和配置
npm run eval
npm run eval -- --validate-only --dataset evals/fidelity.json

# 以下两条是显式真实模型调用入口，开发验证没有执行
npm run eval -- --run --mode generate --output evals/run.local.json
npm run eval -- --run --mode judge --output evals/judge.local.json

# 小批次或指定模型；仍需要 --run 才执行
npm run eval -- --run --limit 2 --variants dual,guarded --max-attempts 1 --provider openai --model gpt-4o-mini --output evals/smoke.local.json
```

`--validate-only` 与 `--run` 互斥。`--help` 查看全部选项。未传 `--output` 时 JSON 写 stdout；输出目录应预先存在。输出路径经绝对路径与 realpath 解析后，禁止覆盖当前数据集、人工标注或待统计的原报告。输入错误、配置解析错误和文件错误退出 1；单例模型错误记录在该例 `error` 中，其余样例继续执行，报告写完后退出 1。正常完成或离线校验成功退出 0。汇总不把模型异常当作普通未通过。

模型配置沿用现有 `PI_*`、`CUSTOM_*`、`REVIEW_*` 环境变量；`--provider`、`--model`、`--review-provider`、`--review-model` 可覆盖相应模型选择。默认评审复用润色模型。`REVIEW_THINKING_LEVEL` 可独立设置评审思考级别。

## 生成模式的四配置对比

`--mode generate` 默认为每例分别执行四次工作流：

| 配置 | review | enableGuardrails | boundaryReview |
| --- | --- | --- | --- |
| single | false | false | false |
| dual | true | false | false |
| guarded | true | true | false |
| boundary | true | true | true |

共用相同的模型、每例术语表、分块长度与轮次上限。默认单块最多 3 轮，可通过 `--max-attempts` 修改；`single` 仍按原稿分块，但每块仅生成一次。边界模式还可能执行相邻块联合返工和验证，模型调用数与成本高于仅按四配置数量估算的值。

`boundary` 通过完整 `polishText` 执行，不把整篇再审一次冒充跨块流程。记录保留 `boundaryReviews`、`regions` 和 `boundaryReviewEnabled`。边界失败后若联合返工已消除问题，旧失败记录会标记 `resolved:true`；汇总仅将 `!resolved` 计入 `unresolvedBoundaryReviews`。

每份新生成稿默认 `human.passed:null`，必须由人依据 `mustPreserve` 与 `allowedEdits` 判读。`single` 的 `predictedPassed` 留空：工作流的兼容字段 `passed:true` 不代表接受过评审，不能算作模型质量通过。状态仍保留为 `unreviewed`。

四配置独立采样，生成稿可能不同。此对比回答各配置完整工作流的结果如何；它不是固定同一草稿下的评审器因果实验。对评审器的固定输入对比使用 judge 模式。

## 固定候选稿评审模式

`--mode judge` 每例都要求 `candidateDraft` 与 `expectedPassed`。直接调用 `reviewPolishDraft`，不调用润色模型，不返工，不让 LLM 为自己生成的稿件制造真值。

默认只比较 `dual` 和 `guarded`。二者唯一评测选项差别是是否把确定性预检线索提供给评审器。程序接口中的 `skills`、`skillNames`、`skillsDir` 在 judge 与 generate 模式使用同一解析逻辑：显式 Skill 优先，名称按大小写不敏感去重，并将实际加载列表写入报告 `config.skills`；加载失败在发起模型请求前抛出。judge 同样向评审传递 `signal`，预先取消时不发起请求。`single` 没有评审结论；`boundary` 的跨块联合返工需要完整工作流，故 judge 对这两种配置报配置错误。

预设标签只用于在模型调用结束后统计，不提供给评审模型。二元 passed 是评审输出，不引入分数。

## 人工标注与离线重新统计

对生成报告的草稿逐一人工判读，创建如下 JSON 数组。`draftText` 必须复制报告中的完整草稿，字符串精确相等；不匹配和重复标注都会报错，避免旧标签套在新稿上。`reviewer` 应填写实际人工复核者，`notes` 记录依据。

```json
[
  {
    "caseId": "neg-01",
    "variant": "guarded",
    "draftText": "此处替换为报告中的完整草稿",
    "passed": true,
    "reviewer": "实际人工复核者",
    "notes": "否定范围与仅两家同意的限定均保留。"
  }
]
```

```bash
# 完全离线；不解析模型配置，也不再次生成或评审
npm run eval -- --summarize evals/run.local.json --annotations evals/annotations.local.json --output evals/labeled.local.json
```

标注只匹配生成稿，不用来覆盖 judge 的预设候选稿标签。可多轮复核，新的匹配标注覆盖对应记录的 human 字段，其余已存标签保留。报告中的 `candidateDraft` 和 `expectedPassed` 即便在生成模式保留，也永远不作为生成稿质量真值。

## 统计口径与报告内容

报告按配置分别汇总：

- `labeled`：具有人工真值且存在二元模型评审结论的有效记录数。judge 使用固定候选稿的预设标签；generate 使用人工填入的 human.passed。
- `acceptedCorrect`：标签通过，模型通过。
- `rejectedIncorrect`：标签未通过，模型未通过。
- `falseAccept`（漏放）：标签未通过，模型通过。`falseAcceptRate = falseAccept / negativeLabels`。
- `falseReject`（误杀）：标签通过，模型未通过。`falseRejectRate = falseReject / positiveLabels`。
- `humanLabeled`、`humanPassed`、`humanPassRate`：实际人工已判读草稿数、其中通过数及比例，包括没有评审预测的 single。judge 默认无人工后标注。
- `errors`：模型执行异常的记录数，独立报告，不计入标签率分母。
- `statusCounts`：生成工作流的 passed、needs_review、unreviewed 数量。这是流程状态，不是真值质量统计。
- `unresolvedBoundaryReviews`：尚未消除的边界问题记录数量。

分母为零时比例为 `null`。未人工判读的生成记录不参加漏放/误杀统计，避免把缺失标签当作通过。样例按类别列出数量；小样本分组统计应与实际样本数一起解释。

报告包含数据集路径和 SHA-256、选中数量、逐例原稿、固定候选稿、最终草稿、判读要点、实际配置、模型 provider/id/api/上下文及输出上限、耗时、requestCounts（polish/review/total）、原始 error name/message、human 字段，以及去除 `messages` 的完整工作流结果。结果包括各块各轮草稿/审校、status、totalUsage（polish/review/total）、边界审校与最终区域；不会输出整段对话。模型元数据不包含 API Key，也不保存 Models 注册表。请求数根据 Agent 的 turn_start 事件计数，包括边界评审、返工与异常前已启动的轮次，并转发调用者原有事件回调；它反映 Agent 发起的模型轮次，不计 SDK 内部网络重试。请求异常导致底层没有返回 Usage 时，异常记录不推测用量或成本。

## 可注入的程序接口与离线验证

`src/evaluation.ts` 提供 `evaluateDataset(dataset, options, dependencies)`，默认 `run:false`；`dependencies.resolveOptions` 只在 `run:true` 且输入校验成功后调用。测试可注入 faux Models，也可在 polish/judge seam 注入异常行为。`validateDataset`、`applyHumanAnnotations`、`summarizeEvaluation` 均可独立离线调用。

```bash
npx tsx --test src/evaluation.test.ts
npm run typecheck
npm test
npm run build
```

测试覆盖数据集规模与正反例比例、默认凭证隔离、四配置执行、实际跨块边界审校、消息剔除、工作流总用量保存、候选稿误杀/漏放、人工标注绑定、逐例错误继续执行和 CLI 离线报告。测试中的模型响应全部由 faux provider 提供。
