# 缺陷与行为追溯

范围是仓库截至 `2041c1b` 的可见 Git 历史。检查过 `c981933`、`42f3f63` 新增的测试及 `31eb5e8`、`08cf75b`、`2041c1b` 后移除的能力。未把 Git 之外的工单、聊天或上游服务错误当作已穷尽的历史。以下按行为归并，一个提交可以涉及多行。没有足够证据宣称所有历史 Bug 均已复现。

下表保留 23 组历史记录。程序测试覆盖可形式化的流程约束。语义案例用于验证原文和候选稿能完整送达 Reviewer，程序遵从有效的通过或打回结论。模拟响应无法证明模型在真实语料上总能识别错误。

| 来源 | 触发与期望 | 现有验证 |
| --- | --- | --- |
| c981933 | 上一稿被拒，下一块只能参考原文。连续失败也不能泄漏 | properties.test.ts 的 review outcomes，workflow.test.ts 的 chunking |
| c981933 | 润色或评审输出达到长度上限，不能把截断时的通过结论当真 | truncated review、truncated tools、length truncation，用不同续写上限覆盖 |
| c981933 | 预先取消不发请求，执行中取消不再生成或审核 | truncated review、cancellation during、aborting retry delay |
| c981933 | 输入夹带材料结束标签，不能突破内容边界 | all prompt material，原实现最小反例含伪结束标签 |
| c981933 | 拒绝后返工次数受限，审核解析失败不能默认通过 | revision stops、dual-agent loop、malformed review、truncated tools、replay 的二次拒绝 |
| c981933 | 数字、版本号、单位、否定、断言强度与术语误改 | only the reviewer 传入数字、版本号和限定词有差异的两版材料。旧版数字匹配器仅在历史回放中出现 |
| 真实试跑 | 审校把人物所处时代与出生年份当成互斥断言，修订时删除其一 | only the reviewer 用十九世纪出生、二十世纪生活的样例，核对完整材料和模型结论 |
| 真实试跑 | 审校短拒答误判为格式问题，重复请求 | a refused review 覆盖七类原始响应、标点与重试上限，首个拒答即停止 |
| 真实试跑 | 上游返回截断稿并附拒绝消息，外层仍显示成功 | upstream rejection appended 覆盖正文、审校和不同终止原因。明确的上游拒绝尾句会终止处理 |
| 真实试跑 | 外文原句与译文并列，润色只保留译文，评审误判通过 | only the reviewer 覆盖工具和 JSON 两种审校。删除按拉丁词数量强制重审的规则 |
| 真实试跑 | 连续相同数字被当作结巴删去一位 | only the reviewer 确认编号变形时原文和稿文完整送审，不注入编号匹配结果 |
| 真实试跑 | 半途失败重跑重复处理已通过分块 | recover.test.ts 验证有界重启、明确拒稿和取消。a failed long part 验证连续前缀、参数变化、强制执行、损坏重建、成功清理 |
| 42f3f63 | 硬切破坏跨块原文，空格、换行或外文丢失 | chunking conserves 检查规范化后的正文顺序和分块边界 |
| 42f3f63 | 自定义术语表保护、评测 Skill 注入和路径冲突 | 原接口已退役。术语和引文保真交由提示词与模型处理 |
| 31eb5e8 | 旧联合边界返工已退役 | 保留分块有序、原文守恒、失败回退三项，未恢复联合返工 |
| b2ae2f6、08cf75b | 独立请求限速器退役，保留视频级并发 | batch.test.ts 比较并发 1 与 4 的输出、哈希、分 P 顺序和跨组隔离 |
| 08cf75b | 分 P 合并、组间同 ID 隔离、异常重试 | dotted titles、randomized part updates、network and content retries |
| 2041c1b | 一次性迁移器已退役 | 仍验证现有两表、Markdown 往返和增量恢复 |
| 本次 | 大小 1 的分块拆开扩展汉字 | chunking conserves，最小反例为 𠮷 |
| 本次 | 零次重试且上游空响应或短拒答被当作正常终止 | network and content retries，耗尽后返回 error |
| 本次 | 已写新分 P 哈希但 Markdown 替换中断，旧正文可能被错误复用 | batch recovers，随机改变分 P、正文及连续写入失败次数后重跑，另测外部正文损坏 |
| 本次 | 网关将异常长的非成稿内容作为正常文本返回 | only the reviewer 覆盖长短稿及两种结论。仅凭长度无法断定内容不合格，移除自动重生成和交稿方式切换 |
| 本次 | 网关返回特定协议错误，普通 400 仍应立即失败 | gateway protocol failures。自动路由的两条后端异常另作有限重试 |

运行 `npm test`。fast-check 使用种子 20261212，失败时输出收缩后的反例及 path。将失败路径作为对应 `fc.assert` 的 path 参数可重放。固定响应回放只需 Git 基线，单独执行 `npm run replay`。

## 历史反例复现

执行 `node --import tsx evaluation/history.ts`，脚本从 Git 导出两组源码，分别运行修复提交的同一份测试。另将现版 contracts.test.ts 的导入路径指向各历史版本，保持断言和生成器不变。仅使用模拟模型，TAP 报告保存在本地 .data/eval/history-* 目录。复现使用当前锁定依赖。

| 测试文件 | 修复前 | 修复后 |
| --- | --- | --- |
| guardrails.test.ts | 6a3a053 通过 0/7，7 个断言失败 | c981933 通过 7/7 |
| contracts.test.ts | 6a3a053 通过 0/5，5 项属性测试均收缩出反例 | c981933 通过 5/5，现版 5/5 |
| workflow-regression.test.ts | c981933 通过 12/14，硬切编号和连续联合返工失败 | 42f3f63 通过 14/14 |

当前验证材料传递、原文守恒、输入转义和审校结果的执行。已退役的术语别名报告及联合返工接口只在历史回放中运行。旧测试失败数按测试用例统计，不能推断独立缺陷总数。
