# 离线验证

日常开发使用 Node 24，执行 `npm ci` 后运行以下命令。使用模拟模型，无需 API 密钥、转录库或人工评分。

```bash
npm run typecheck && npm test && npm run build
```

`npm test` 覆盖单篇与批量入口、模型交互、续写与返工、上下文、断点恢复、文件和 SQLite 一致性。[缺陷清单](REGRESSIONS.md) 记录历史触发条件及对应测试。

## 需要 Git 历史的可选回放

- `npm run replay` 从 Git 读取 `2041c1b`，在六组固定响应下比较默认工作流的返回值、事件和解码后的提示材料。结果写入 `.data/replay/replay.json`。同时用锁定版本的 TypeScript 统计生产有效行和分支。
- `npm run history` 在 `6a3a053`、`c981933`、`42f3f63` 重放历史缺陷。命令检查修复前的预期失败及修复后的通过情况，TAP 记录位于 `.data/eval/history-*`。
- `npm run replay -- --archive` 仅供已有本地 `.data/eval/corpus.json` 和对应 ASR 文件时复查。它按清单读取第一个开发视频的全部分 P，继续使用固定响应，不生成新稿。

回放的耗时只反映本机执行开销。模型对内容的判断、真实吞吐和费用需另行测量。历史实验与本次改动的边界见[收尾报告](RESULTS.md)。
