# pi-polisher-agent

将 ASR 语音转录稿润色为书面语，保留原意、数字、专名和叙述顺序。长稿自动分块润色并逐块评审。达到重试上限时，默认仍输出润色稿，并在标准错误流列出需要人工复核的问题。

## 快速开始

1. 运行 `npm ci` 安装依赖。
2. 将 [.env.example](.env.example) 复制为 `.env`，按示例填写模型服务商的 API Key，或配置自定义 OpenAI 兼容端点。
3. 将转录稿保存为 `raw_asr.txt`，运行以下命令生成润色稿。Windows 下也建议用文件传入多行文本。

```bash
npm run polish -- --file raw_asr.txt --output polished.txt
```

## 术语、风格与交付

术语表可指定同音误识的规范写法，格式见[术语表示例](glossary.example.txt)。用 `--skill` 选择附加风格，运行 `npm run polish -- --list-skills` 查看选项。

```bash
npm run polish -- --file raw_asr.txt --glossary glossary.example.txt --skill formal --output polished.txt
npm run polish -- --file raw_asr.txt --strict --boundary-review --report report.json --output polished.txt
```

`--strict` 在需要人工复核时退出码为 `2`，并保留已有输出文件。`--report` 仍会写入 JSON 报告。`--boundary-review` 检查相邻分块的衔接。运行 `npm run polish -- --help` 查看全部参数。

## 评测与开发

`npm run eval` 离线校验[评测样例](evals/fidelity.json)。显式加 `--run` 才调用模型。`--mode judge` 用固定候选稿及预设标签检验评审，`--mode generate` 生成需要人工判读的稿件。运行 `npm run eval -- --help` 查看评测和离线汇总参数。

开发约定与验证命令见 [AGENTS.md](AGENTS.md)。
