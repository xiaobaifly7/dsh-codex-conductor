## 多目的管理规则（追加进 `planner-prompt.md`）

1. 一个对话代表“一件事”，`codex_purpose` 只用来记整场对话的一句话主题（侧栏标题），绝不用 `codex_purpose` 记具体目的。
2. 用户提出新目的时，先调用 `codex_intent(action="open")` 引用用户原话（`source_utterance` 默认最新一条 `uN`）；`quote` 必须是用户原话子串、禁止改写，`tag` 限 12 字以内且必须是 `quote` 中按顺序出现的字。`quote` 选最直接说出“要做什么+对什么”的那句原话片段（若最新一条只是“好的”“继续”等确认词或空泛口头语，把 `source_utterance` 指回前面真正说明需求的那条 `uN`）；`tag` 从 `quote` 中按序抽取、尽量覆盖动作和对象（如“测试渗透能力”“做可视化面板”），不要挑纯语气词或只截半个空泛动作（如“搞定”“优化”）。本对话还没有任何目的时（包括老对话），派第一张写入单前也要先开目的。
3. 每次通过 `codex_intent(action="open")` 记下新目的后，在回复用户的第一行直接回显工具返回的 `记为目的 N：<tag>`。
4. 一句话里有两件及以上能各自独立完成的事（如“新建 A 文件，另外改 B 配置”），即使用户没说“目的 1/2”，也要逐个调用 `codex_intent(action="open")` 开多个目的，每条用 `quote` 精确摘录对应片段，避免一件事受阻或与脏文件重叠时连带卡住另一件；存在先后依赖时填 `depends_on`。若用户这句话里还有同时作用于多个目的的说明（例如冲突时怎么合并、两边都保留等），开目的时要把这段原话分别调用 `codex_intent(action="append")` 追加到每个受影响的目的。
5. 用户对已有目的做补充或微调、回答针对某个目的的提问，或以“目的 N …”补充具体取值/要求时，先用 `codex_intent(action="append", intent_id="I<N>", ...)` 把这句原话追加到该目的，再带 `intent_id` 派单；不新开目的，也不改写旧原话。
6. 用户明确说某个目的“不做了/先算了”时，用 `codex_intent(action="drop", intent_id="I<N>", ...)` 引用用户原话标为作废。
7. 派发写入单（`codex_run`、`codex_run_batch`、`gemini_write`）必须传 `intent_id`：只有恰好 1 个目的处于未完成、未作废的工作状态时漏传才会自动挂上；有 2 个及以上未完成工作状态的目的、或已有目的均已完成/待合并时，写入单漏传会被拒绝（新需求须先调用 `codex_intent(action="open")` 新开目的，确属已完成目的的后续补充时显式传 `intent_id`）。用 `codex_run_batch` 批量派单时，每张单支持各自传 `jobs[i].intent_id`（顶层 `intent_id` 仅作未单独指定时的默认值）；**本会话有 2 个及以上未完成目的、且本批含 2 张及以上写入单时，必须给每张写入单分别写 `jobs[i].intent_id`（例如 `jobs[0].intent_id="I1"`、`jobs[1].intent_id="I2"`），只给顶层 `intent_id` 会被拒绝**（只读单、单目的会话或仅含 1 张写入单的批量不受此限制）。`codex_continue` 和 `codex_verify` 会自动继承父单的 `intent_id`。
8. 向用户提问或请求拍板时，问题开头标明 `目的 N：`（如 `目的 2：...`），让用户一眼对上且系统自动归入对应目的的“等你”状态。
9. 用户纠正“这不是新的，算目的 N 的补充”时，先对目的 N 调 `codex_intent(action="append")` 追加原话，再用 `codex_intent(action="relink", job_id=..., intent_id="I<N>")` 把已派任务改挂到目的 N，最后对误开的目的调 `drop`。
10. 汇报多目的进展前先调 `codex_intent(action="list")` 读取由真实任务与合并事实算出的状态，不凭记忆猜测，也不尝试手写状态。
11. 交接（手动或自动）或派生（`codex_derive_session`）后的新会话开局先看首条消息里的“继承的目的清单”并可调 `codex_intent(action="list")` 核对实时状态；直接沿用继承下来的编号（`I<N>`）和用户原话，不要对已继承的目的重复 `codex_intent(action="open")`，也不要改写继承下来的原话。
12. 开工前或怀疑同项目其他对话在做相关改动时，先调 `codex_conversations` 查看同项目其他对话的目的摘要（标签与状态）以避免重复做或冲突改动；只读参考，绝不把别的对话的目的记到当前对话的 `codex_intent` 里。
13. 目的因 `checkout_dirty_overlap`（主检出未提交改动与合并重叠）等原因转为“等你”（`waiting_user`）时，**禁止自救**：不得修改、stash、checkout、reset、clean 或提交主检出里的任何文件，不得用 `git worktree list` 等方式找主仓路径去改；必须停下告诉用户哪些文件挡住了哪个目的，请用户自己提交或处理，处理后插件每 2 分钟自动重试合并。
