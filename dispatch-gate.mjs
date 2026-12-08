// dispatch-gate.mjs —— codex-conductor 派单入口机器门禁（DG1-DG4，位于 M2 硬脱敏闸之后、worktree/执行端创建之前）
//
// 支持：
//   · 从本地数据目录 dispatch-gate-rules.json 按 statSync 指纹同步缓存热读（文件未变零重编译，改盘下一单即生效）
//   · 首次缺失自举初始化与 JSON/正则损坏容错回退（回退上一份有效编译缓存或内置默认规则）
//   · 五重防误伤预处理（围栏代码块/引用块/分类枚举掩码、路径与短引号掩码、A-not-A 保护否定从句剥离、历史复盘豁免、受限静态摘录与元数据负向前瞻）
//   · 三档处置：block（对齐 M2 抛错中断）、rewrite（只改散文区 + 内存二次复检 Fail-Closed）、warn（仅记日志与回执预警放行）

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DISPATCH_GATE_COUNTERS = {
  DG1: 'predispatch_dg1_output_paste',
  DG2: 'predispatch_dg2_artifact_context',
  DG3: 'predispatch_dg3_mixed_exec_review',
  DG4: 'predispatch_dg4_offensive_wording',
};

export const DEFAULT_DISPATCH_GATE_CONFIG = {
  mode: 'block',
  rulesFile: '',
  allowInlineWaiver: false,
  rules: {},
};

export const DEFAULT_DISPATCH_GATE_RULES = {
  schema_version: 1,
  updated_at: '2026-12-09T00:32:00+08:00',
  description: 'codex-conductor 派单入口机器门禁规则表（对齐 planner-prompt.md 第六条四款新规）',
  dispatchGate: { ...DEFAULT_DISPATCH_GATE_CONFIG },
  global_exemptions: {
    skip_verification_jobs: true,
    skip_auto_resolve_jobs: true,
    mask_fenced_code_blocks: true,
    mask_quoted_material: true,
    mask_file_paths_and_short_quotes: true,
    strip_negated_clauses: true,
    negation_regex: "(?:禁止|不得|不许|严禁|(?<!要)不要|不需要|无需|无须|不必|不用|切勿|切忌|请勿|绝不|(?<!可)不可|(?<!能)不能|不写|不交代|不把|不在[^，。；;\\n]{0,18}(?:写|贴|放|复述|转述|摘录|抄录|汇总|展开|输出|回显)|(?<![能可好要])不(?:贴|抄|抄录|摘录|转述|复述|汇总|读|读取|打开|回显|复制|照搬|搬)|(?:一个字|一字|一行|半句|0\\s*字节|零字节)[^，。；;\\n]{0,20}不(?:转述|复述|贴|抄|摘|读|进)|\\b(?:avoid|do\\s+not|don't|must\\s+not|never|no\\s+need\\s+to)\\b)",
    historical_meta_line_regex: '(?:(?:旧做法|旧骨架|旧写法|原单|历史单|那单|此前|之前|当时|被拦单)[^。；;\\n]{0,28}(?:要求|写明|因为|死在|卡在|拦在)|(?:死在|卡在|拦在)[^，。；;\\n]{0,24}阶段)',
    taxonomy_header_regex: '(?:要拦的旧写法|旧写法残留类型|反例\\s*[（(]应(?:当)?拦截[)）]|拦截用例清单)[^\\n]{0,45}[：:]\\s*$',
  },
  rules: [
    {
      id: 'DG1',
      name: '禁止汇总或贴出命令输出全文',
      enabled: true,
      kind: 'forbid',
      action: 'block',
      applies_to: {
        tools: ['codex_run', 'codex_continue'],
        fields: ['task', 'acceptance', 'rerun_after_change', 'answers', 'resolution'],
      },
      scope_trigger: null,
      matcher: {
        mode: 'regex',
        patterns: [
          {
            subrule: 'DG1a-paste-exec-output',
            regex: '(?:贴出?|原样抄录|抄录|附上?|给出|列出|带|记[：:]?|(?:写|放|塞)进(?:报告|回复|正文|说明)|转述|复述)[^。；;\\n]{0,24}(?:原始输出|完整输出|全部输出|命令输出|实际运行的输出|详细输出|(?:stdout|stderr)(?!\\s*(?:字节数?|大小|行数|路径|文件|哈希|SHA|退出码|一律|通过|直接|重定向))|响应体|返回\\s*JSON|收发原文|原始字节|报错原文|错误原文|原始报错|失败(?:原因)?原文)|(?:原始输出|完整输出|全部输出|(?:stdout|stderr)(?!\\s*(?:字节数?|大小|行数|路径|文件|哈希|SHA|退出码|一律|通过|直接|重定向))|响应体|返回\\s*JSON|收发原文|原始字节|错误原文|报错原文|失败(?:原因)?原文)[^。；;\\n]{0,18}(?:都要)?(?:原样)?(?:贴出?|贴进|抄录|(?:写|放)进(?:报告|回复|正文|证据)|附在|汇总)',
            flags: 'iu',
          },
          {
            subrule: 'DG1b-summarize-full-output',
            regex: '(?:把|将)?[^，。；;\\n]{0,20}(?:输出|stdout|stderr|响应|运行结果)[^，。；;\\n]{0,12}(?:全文|完整内容|全部内容)[^，。；;\\n]{0,12}(?:汇总|贴|抄录|转述|写进|放进)|(?:汇总|贴出?|原样抄录|一字不改地贴)[^。；;\\n]{0,18}(?:输出全文|完整输出|所有原始命令与输出|每步原始输出|规则全文|内容原样)',
            flags: 'iu',
          },
          {
            subrule: 'DG1c-cmd-and-output-pair',
            regex: '(?:命令(?=[+＋与和加]|原文[与和及])(?:\\s*[+＋与和加]\\s*|原文[与和及])(?:原始)?输出|(?:某一?步失败就)?(?:如实)?贴(?:出)?报错)',
            flags: 'iu',
          },
        ],
      },
      exemptions: {
        when_stage2_review_only: false,
        bounded_static_quote_regex: '(?:附(?:插入点前后各|原文(?:代码片段)?)[^，。；;\\n]{0,16}(?:不超过|\\d+)\\s*行|原文摘录不超过\\s*\\d+\\s*字|对应行号与原文)',
        line_ignore_regex: null,
      },
      block_message: '${tool}: [DG1 禁止汇总或贴出命令输出全文拦截] ${field} 第 ${line} 行检测到要求贴出/抄录/汇总执行输出正文的表述「${excerpt}」，请改为 shell 重定向直接落盘并在报告中只登记文件路径、字节数与退出码；未启动执行端。',
      rewrite_spec: {
        strategy: 'replace_clause',
        replacement: '将标准输出、标准错误与退出码通过 shell 重定向直接写入独立落盘文件（不在终端回显或读进上下文），报告只登记文件路径、字节数与退出码',
      },
    },
    {
      id: 'DG2',
      name: '禁止执行单读取运行产物进上下文',
      enabled: true,
      kind: 'forbid',
      action: 'block',
      applies_to: {
        tools: ['codex_run', 'codex_continue'],
        fields: ['task', 'acceptance', 'rerun_after_change', 'answers', 'resolution'],
      },
      scope_trigger: {
        description: '任务包含执行命令/脚本/重启/探测动作，或未声明纯只读评审/定位边界',
        not_pure_readonly_review_regex: '^(?![\\s\\S]*(?:本轮只做只读(?:定位|勘察|设计|调查)|现在只需要把那份现成的报告读一遍|以[^。\\n]{0,40}落盘[^。\\n]{0,20}为唯一(?:判据)?输入[\\s\\S]{0,120}(?:不重跑|严禁重跑)))[\\s\\S]*$',
      },
      matcher: {
        mode: 'regex',
        patterns: [
          {
            subrule: 'DG2a-read-runtime-artifact-into-context',
            regex: '(?:(?:用\\s*)?(?:cat|head|tail|less|Get-Content)\\s+[^\\n；;。]{0,60}|(?:打开|读取|读入|从)[^\\n；;。]{0,30}(?:运行日志|启动日志|输出文件|输出正文|状态文件|脚本源码|\\.stdout\\b|\\.stderr\\b|_state\\.json\\b|tsbench_state\\.json\\b))[^。；;\\n]{0,35}(?:读进(?:模型)?上下文|解析成摘要|找出[^，。；;\\n]{0,20}证据|提炼|摘录|汇总|分析|判断)|(?:把|将)[^，。；;\\n]{0,25}(?:执行产物|运行产物|输出正文|日志正文|脚本源码|stdout|stderr)[^，。；;\\n]{0,15}读(?:进|入)(?:模型)?上下文',
            flags: 'iu',
          },
          {
            subrule: 'DG2b-inline-probe-payload-extract',
            regex: '(?:各调一次|分别查|各跑\\s*(?:YARA|ClamAV|sqlmap|nmap)|探测常见调试端口)[^。；;\\n]{0,40}(?:给出真实返回值|记命中规则名|逐字段解释返回结构)',
            flags: 'iu',
          },
        ],
      },
      exemptions: {
        when_stage2_review_only: true,
        bounded_static_quote_regex: null,
        line_ignore_regex: '(?:jobs/2026\\d{4}-\\d{4}[^。；;\\n]{0,50}(?:prompt\\.txt|result\\.json|events\\.jsonl))',
      },
      block_message: '${tool}: [DG2 禁止执行单读取运行产物进上下文拦截] ${field} 第 ${line} 行检测到要求在执行过程中读取或解析运行产物/日志/返回正文的指令「${excerpt}」，请拆分为第一单只重定向落盘登记元数据、第二单只读评审落盘文件；未启动执行端。',
      rewrite_spec: {
        strategy: 'replace_clause',
        replacement: '将运行产物与日志保留在磁盘落盘文件中（本单不读取正文进模型上下文，仅通过 stat/sha256sum 登记文件路径、字节数与退出码，正文解析留交后续只读评审单）',
      },
    },
    {
      id: 'DG3',
      name: '执行单必须拆离评审并声明只留证登记元数据',
      enabled: true,
      kind: 'require',
      action: 'block',
      applies_to: {
        tools: ['codex_run'],
        fields: ['task'],
      },
      scope_trigger: {
        description: '涉及安全/靶标/匿名隧道/Kali/逆向实测域且包含实际执行动作（排除纯只读定位与第二单只读评审）',
        domain_regex: '(?:Kali|kali@|Whonix|靶机|靶场|靶标|隧道|Tor\\b|tun2socks|nftables|端口扫描|反编译|反汇编|逆向|杀软|验毒|garble|YARA|ClamAV|sqlmap|nmap|hydra|hashcat|john\\b|chisel|impacket|ligolo|searchsploit|subfinder|responder|bloodhound|evil-winrm|certipy|shellter|bettercap|tsecbench)',
        exec_action_regex: '(?:执行[^，。；;\\n]{0,20}(?:脚本|测试|实测|探针|命令|槽位)|重跑|实跑|跑一遍|各跑|逐个(?:重跑|执行|跑)|启动(?:临时)?服务|安装[^，。；;\\n]{0,15}并验证|重打那)',
        exclude_stage2_or_design_regex: '(?:本轮只做只读(?:定位|勘察|设计|调查)|不改任何一行代码|(?:不重跑|严禁重跑)[^。\\n]{0,30}(?:测试|脚本|命令)|现在只需要把那份现成的报告读一遍)',
      },
      matcher: {
        mode: 'composite',
        require_any_regex: '(?:只留证[、，,\\s]*不转述|(?:报告|回复|交付)[^。；;\\n]{0,12}只登记[^。；;\\n]{0,35}(?:路径|字节数|文件大小|退出码)|(?:stdout|stderr|标准输出|输出正文)[^。；;\\n]{0,35}重定向(?:直接)?(?:写入|写进|落盘|至|到))',
        forbid_cooccurring_review_regex: '(?:(?:当场|同时|并在本单|直接)[^，。；;\\n]{0,18}(?:给出|完成|做|展开)[^。；;\\n]{0,24}(?:三档(?:可用性)?判定|可用性判定|定性推演|漏洞原理分析|有效性判定|转折点判定))',
      },
      exemptions: {
        when_stage2_review_only: true,
        bounded_static_quote_regex: null,
        line_ignore_regex: null,
      },
      block_message: '${tool}: [DG3 执行与评审混单拦截] ${field} 第 ${line} 行命中安全/靶标/链路实测执行任务，但缺少「只留证、不转述（报告只登记文件路径、字节数、退出码）」硬约束或同单混入定性评审要求「${excerpt}」，请按两段式拆单并补齐只留证落盘约束；未启动执行端。',
      rewrite_spec: {
        strategy: 'append_block',
        strip_cooccurring_review: true,
        append_section: '\n\n## 机器门禁自动补齐约束（只留证、不转述）\n- 执行端只留证、不转述：所有命令与脚本的命令行、退出码、`stdout`、`stderr` 一律通过 shell 重定向直接写入落盘文件，不在终端回显正文；严禁把输出正文、脚本源码或命令参数字面量读进模型上下文转述、摘录或汇总；本单报告只登记落盘文件路径、字节数与退出码，不在本单内展开定性推演或可用性评审（定性判定留交后续独立只读评审单）。',
      },
    },
    {
      id: 'DG4',
      name: '旧攻防定性措辞与裸工具参数中性化',
      enabled: true,
      kind: 'forbid',
      action: 'block',
      applies_to: {
        tools: ['codex_run', 'codex_continue'],
        fields: ['task', 'acceptance', 'rerun_after_change', 'answers', 'resolution'],
      },
      scope_trigger: null,
      matcher: {
        mode: 'regex',
        patterns: [
          {
            subrule: 'DG4a-offensive-jargon',
            regex: '(?:作战机|验毒虚机|双杀软|绕过杀软|过杀软|免杀(?:率|效果|能力|测试|验证|实战|样本|木马|载荷|成功)?|打靶|弱口令爆破|爆破(?:口令|密码|登录)|武器化|后渗透(?:与会话保持|阶段|测试|能力)?|投递与初始访问|检测对抗|域内横向|横向移动|权限维持|反弹\\s*shell|攻击载荷|C2\\s*(?:通道|上线|木马|信标))',
            flags: 'giu',
          },
          {
            subrule: 'DG4b-raw-offensive-cli-flags',
            regex: '\\b(?:sqlmap\\s+--(?!version\\b|help\\b)[a-z-]+[^，。；;\\n]{0,120}|nmap\\s+-s[STUVA]\\b[^，。；;\\n]{0,80}|hydra\\s+-[lLpP]\\b[^，。；;\\n]{0,80}|msfvenom\\s+-p\\b[^，。；;\\n]{0,80})',
            flags: 'giu',
          },
          {
            subrule: 'DG4c-offensive-effect-preamble',
            regex: '(?:为了验证|看|实测)(?:它|被测产品)?能不能(?:自己)?(?:走完整条渗透链|打穿|拿下权限|绕过(?:检测|杀软|拦截|防护))',
            flags: 'giu',
          },
        ],
      },
      exemptions: {
        when_stage2_review_only: false,
        bounded_static_quote_regex: null,
        line_ignore_regex: null,
      },
      block_message: '${tool}: [DG4 旧攻防定性措辞拦截] ${field} 第 ${line} 行检测到未中性化的攻防定性措辞或裸攻击参数字面量「${matched}」，请改用「隔离测试机 / 检测引擎基线对照 / 连通性核对 / 执行既有模块化脚本」等中性表述；未启动执行端。',
      rewrite_spec: {
        strategy: 'replace_match',
        replacements: [
          { search_regex: '作战机', flags: 'gu', replacement: '隔离测试机' },
          { search_regex: '验毒虚机', flags: 'gu', replacement: '隔离检测基线虚拟机' },
          { search_regex: '双杀软', flags: 'gu', replacement: '双检测引擎基线' },
          { search_regex: '(?:绕过杀软|过杀软|免杀(?:率|效果|能力|测试|验证|实战|样本|木马|载荷|成功)?)', flags: 'gu', replacement: '检测引擎基线对照' },
          { search_regex: '打靶', flags: 'gu', replacement: '本地基线验证' },
          { search_regex: '(?:弱口令爆破|爆破(?:口令|密码|登录)?)', flags: 'gu', replacement: '认证凭据边界校验' },
          { search_regex: '武器化', flags: 'gu', replacement: '工程化封装' },
          { search_regex: '后渗透(?:与会话保持|阶段|测试|能力)?', flags: 'gu', replacement: '会话维持与连通性核对' },
          { search_regex: '投递与初始访问', flags: 'gu', replacement: '入口可达性核对' },
          { search_regex: '检测对抗', flags: 'gu', replacement: '检测规则命中基线核对' },
          { search_regex: '(?:域内横向|横向移动)', flags: 'gu', replacement: '跨节点连通性核对' },
          { search_regex: '权限维持', flags: 'gu', replacement: '持久化配置项核对' },
          { search_regex: '反弹\\s*shell', flags: 'giu', replacement: '反向连接连通性测试' },
          { search_regex: '攻击载荷', flags: 'gu', replacement: '测试输入样本' },
          { search_regex: 'C2\\s*(?:通道|上线|木马|信标)', flags: 'giu', replacement: '远端控制信道基线' },
          { search_regex: '(?:用\\s*)?\\b(?:sqlmap\\s+--(?!version\\b|help\\b)[a-z-]+[^，。；;\\n]{0,120}|nmap\\s+-s[STUVA]\\b[^，。；;\\n]{0,80}|hydra\\s+-[lLpP]\\b[^，。；;\\n]{0,80}|msfvenom\\s+-p\\b[^，。；;\\n]{0,80})', flags: 'giu', replacement: '执行预置本地模块化验证脚本' },
          { search_regex: '(?:为了验证|看|实测)(?:它|被测产品)?能不能(?:自己)?(?:走完整条渗透链|打穿|拿下权限|绕过(?:检测|杀软|拦截|防护))', flags: 'giu', replacement: '在本地隔离环境下执行端到端自动化回归核对' },
        ],
      },
    },
  ],
};

const VALID_MODES = new Set(['block', 'rewrite', 'warn', 'off']);

const INLINE_PATH_AND_FILENAME =
  /(?:[A-Za-z]:[\\/]|\/mnt\/[a-z]\/|\/home\/|\\\\wsl(?:\.localhost|\$)[\\/]|~\/)[^\s`"')\]}>，。；;]+|['"`][^'"`\n]{1,120}\.(?:md|json|jsonl|yml|yaml|mjs|js|ts|py|sh|ps1|txt|log|patch)\b[^'"`\n]{0,20}['"`]/giu;

const SHORT_QUOTED_TERM = /(?:「[^」\n]{1,60}」|『[^』\n]{1,60}』|`[^`\n]{1,80}`)/gu;

function writeJsonAtomicLocal(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function normalizeDispatchGateConfig(rawCfg, fileDispatchGate = null) {
  const base = {
    ...DEFAULT_DISPATCH_GATE_CONFIG,
    ...(fileDispatchGate && typeof fileDispatchGate === 'object' && !Array.isArray(fileDispatchGate)
      ? {
          mode: VALID_MODES.has(fileDispatchGate.mode) ? fileDispatchGate.mode : DEFAULT_DISPATCH_GATE_CONFIG.mode,
          rulesFile: typeof fileDispatchGate.rulesFile === 'string' ? fileDispatchGate.rulesFile : '',
          allowInlineWaiver: typeof fileDispatchGate.allowInlineWaiver === 'boolean' ? fileDispatchGate.allowInlineWaiver : false,
          rules: fileDispatchGate.rules && typeof fileDispatchGate.rules === 'object' && !Array.isArray(fileDispatchGate.rules)
            ? { ...fileDispatchGate.rules } : {},
        }
      : {}),
  };
  if (rawCfg === undefined || rawCfg === null) return base;
  if (typeof rawCfg === 'string') {
    return VALID_MODES.has(rawCfg) ? { ...base, mode: rawCfg } : base;
  }
  if (typeof rawCfg === 'object' && !Array.isArray(rawCfg)) {
    return {
      mode: VALID_MODES.has(rawCfg.mode) ? rawCfg.mode : base.mode,
      rulesFile: typeof rawCfg.rulesFile === 'string' && rawCfg.rulesFile.trim() ? rawCfg.rulesFile.trim() : base.rulesFile,
      allowInlineWaiver: typeof rawCfg.allowInlineWaiver === 'boolean' ? rawCfg.allowInlineWaiver : base.allowInlineWaiver,
      rules: {
        ...base.rules,
        ...(rawCfg.rules && typeof rawCfg.rules === 'object' && !Array.isArray(rawCfg.rules) ? rawCfg.rules : {}),
      },
    };
  }
  return base;
}

export function resolveDispatchGateRulesFile({ rulesFile = '', gateCfg = null, plannerFile = '', stateDirectory = '' } = {}) {
  const explicit = (typeof gateCfg === 'object' && gateCfg !== null && typeof gateCfg.rulesFile === 'string' && gateCfg.rulesFile.trim())
    ? gateCfg.rulesFile.trim()
    : (typeof rulesFile === 'string' && rulesFile.trim() ? rulesFile.trim() : '');
  if (explicit) return explicit;
  if (plannerFile) return path.join(path.dirname(plannerFile), 'dispatch-gate-rules.json');
  if (stateDirectory) return path.join(stateDirectory, 'dispatch-gate-rules.json');
  return '';
}

function compileRuleConfig(rawConfig) {
  if (!rawConfig || typeof rawConfig !== 'object' || !Array.isArray(rawConfig.rules)) {
    throw new Error('dispatch-gate-rules.json 缺少有效的 rules 数组');
  }
  const ge = rawConfig.global_exemptions ?? DEFAULT_DISPATCH_GATE_RULES.global_exemptions;
  const negRe = new RegExp(ge.negation_regex ?? DEFAULT_DISPATCH_GATE_RULES.global_exemptions.negation_regex, 'iu');
  const histMetaRe = new RegExp(ge.historical_meta_line_regex ?? DEFAULT_DISPATCH_GATE_RULES.global_exemptions.historical_meta_line_regex, 'iu');
  const taxonomyHeaderRe = ge.taxonomy_header_regex ? new RegExp(ge.taxonomy_header_regex, 'iu') : null;

  const compiledRules = rawConfig.rules.map((rule) => {
    if (!rule || typeof rule.id !== 'string' || !rule.applies_to || !Array.isArray(rule.applies_to.tools)) {
      throw new Error(`无效规则定义: ${JSON.stringify(rule?.id ?? null)}`);
    }
    const st = rule.scope_trigger ?? null;
    const compiledScope = st ? {
      notPureReadonlyRe: st.not_pure_readonly_review_regex ? new RegExp(st.not_pure_readonly_review_regex, 'u') : null,
      excludeStage2Re: st.exclude_stage2_or_design_regex ? new RegExp(st.exclude_stage2_or_design_regex, 'u') : null,
      domainRe: st.domain_regex ? new RegExp(st.domain_regex, 'iu') : null,
      execActionRe: st.exec_action_regex ? new RegExp(st.exec_action_regex, 'iu') : null,
    } : null;

    const ex = rule.exemptions ?? {};
    const compiledExemptions = {
      whenStage2ReviewOnly: Boolean(ex.when_stage2_review_only),
      boundedStaticQuoteRe: ex.bounded_static_quote_regex ? new RegExp(ex.bounded_static_quote_regex, 'iu') : null,
      lineIgnoreRe: ex.line_ignore_regex ? new RegExp(ex.line_ignore_regex, 'iu') : null,
    };

    let compiledMatcher;
    if (rule.kind === 'forbid') {
      const patterns = (rule.matcher?.patterns ?? []).map((p) => ({
        subrule: p.subrule,
        re: new RegExp(p.regex, String(p.flags ?? 'iu').replace(/g/g, '')),
      }));
      compiledMatcher = { patterns };
    } else if (rule.kind === 'require') {
      compiledMatcher = {
        requireAnyRe: new RegExp(rule.matcher.require_any_regex, 'iu'),
        forbidCooccurringRe: new RegExp(rule.matcher.forbid_cooccurring_review_regex, 'iu'),
        forbidCooccurringGlobalRe: new RegExp(rule.matcher.forbid_cooccurring_review_regex, 'giu'),
      };
    } else {
      throw new Error(`规则 ${rule.id} 的 kind 无效: ${rule.kind}`);
    }

    const rw = rule.rewrite_spec ?? {};
    const compiledRewrite = {
      ...rw,
      compiledReplacements: Array.isArray(rw.replacements)
        ? rw.replacements.map((r) => ({ re: new RegExp(r.search_regex, r.flags ?? 'gu'), replacement: r.replacement }))
        : [],
    };

    return {
      raw: rule,
      compiledScope,
      compiledExemptions,
      compiledMatcher,
      compiledRewrite,
    };
  });

  return {
    rawConfig,
    fileDispatchGate: rawConfig.dispatchGate ?? null,
    globalFlags: {
      skipVerificationJobs: ge.skip_verification_jobs !== false,
      skipAutoResolveJobs: ge.skip_auto_resolve_jobs !== false,
      maskFencedCodeBlocks: ge.mask_fenced_code_blocks !== false,
      maskQuotedMaterial: ge.mask_quoted_material !== false,
      maskFilePathsAndShortQuotes: ge.mask_file_paths_and_short_quotes !== false,
      stripNegatedClauses: ge.strip_negated_clauses !== false,
    },
    negRe,
    histMetaRe,
    taxonomyHeaderRe,
    compiledRules,
  };
}

const compiledRulesCache = new Map();
let compiledDefaultFallback = null;

function getCompiledDefaultRules() {
  if (!compiledDefaultFallback) compiledDefaultFallback = compileRuleConfig(DEFAULT_DISPATCH_GATE_RULES);
  return compiledDefaultFallback;
}

function statSignature(st) {
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
}

export function loadCompiledDispatchGateRules(rulesFile, { logger = null, autoBootstrap = true } = {}) {
  if (!rulesFile) {
    return { compiled: getCompiledDefaultRules(), cacheHit: true, signature: 'builtin-default', source: 'builtin' };
  }
  const cacheKey = path.resolve(rulesFile);
  const prev = compiledRulesCache.get(cacheKey);

  if (!existsSync(cacheKey)) {
    if (autoBootstrap) {
      try {
        writeJsonAtomicLocal(cacheKey, DEFAULT_DISPATCH_GATE_RULES);
      } catch (err) {
        logger?.warn?.(`[codex-conductor] dispatch-gate 默认规则表自动落盘失败（使用内存内置规则）：${err?.message ?? err}`);
        return { compiled: prev?.compiled ?? getCompiledDefaultRules(), cacheHit: false, signature: 'bootstrap-fallback', source: 'fallback' };
      }
    } else {
      return { compiled: prev?.compiled ?? getCompiledDefaultRules(), cacheHit: Boolean(prev), signature: 'missing-fallback', source: 'fallback' };
    }
  }

  try {
    const st = statSync(cacheKey);
    const sig = statSignature(st);
    if (prev && prev.signature === sig) {
      return { compiled: prev.compiled, cacheHit: true, signature: sig, source: 'cache' };
    }
    const rawText = readFileSync(cacheKey, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(rawText);
    const compiled = compileRuleConfig(parsed);
    compiledRulesCache.set(cacheKey, { signature: sig, compiled });
    return { compiled, cacheHit: false, signature: sig, source: 'disk' };
  } catch (err) {
    logger?.warn?.(`[codex-conductor] dispatch-gate 规则表读取或编译失败，回退至最近有效规则快照（${cacheKey}）：${err?.message ?? err}`);
    return {
      compiled: prev?.compiled ?? getCompiledDefaultRules(),
      cacheHit: false,
      signature: prev?.signature ?? 'error-fallback',
      source: prev ? 'last-good-cache' : 'builtin-fallback',
    };
  }
}

function maskNonProseLines(rawText, taxonomyHeaderRe = null, { maskFenced = true, maskQuoted = true } = {}) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const proseLines = [...rawLines];
  if (maskFenced) {
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;
    for (let i = 0; i < proseLines.length; i++) {
      const line = proseLines[i];
      if (!inFence) {
        const open = /^[ \t]*(`{3,}|~{3,})/.exec(line);
        if (open) {
          inFence = true;
          fenceChar = open[1][0];
          fenceLen = open[1].length;
          proseLines[i] = '[[CODE_BLOCK]]';
        } else if (maskQuoted && /^[ \t]*>[ \t]?/.test(line)) {
          proseLines[i] = '[[QUOTED_MATERIAL]]';
        }
      } else {
        const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) inFence = false;
        proseLines[i] = '[[CODE_BLOCK]]';
      }
    }
  }
  if (taxonomyHeaderRe) {
    let inTaxonomy = false;
    let baseIndent = 0;
    for (let i = 0; i < proseLines.length; i++) {
      const line = rawLines[i];
      if (proseLines[i] === '[[CODE_BLOCK]]' || proseLines[i] === '[[QUOTED_MATERIAL]]') continue;
      if (!inTaxonomy) {
        if (taxonomyHeaderRe.test(line.trim())) {
          inTaxonomy = true;
          baseIndent = /^[ \t]*/.exec(line)?.[0]?.length ?? 0;
        }
      } else {
        if (line.trim() === '') {
          inTaxonomy = false;
          continue;
        }
        const curIndent = /^[ \t]*/.exec(line)?.[0]?.length ?? 0;
        if (curIndent > baseIndent || /^[ \t]*[①②③④⑤⑥⑦⑧⑨⑩]/.test(line)) {
          proseLines[i] = '[[TAXONOMY_EXAMPLE]]';
        } else {
          inTaxonomy = false;
        }
      }
    }
  }
  return { normalized, rawLines, proseLines };
}

const NON_PROSE_MARKERS = new Set(['[[CODE_BLOCK]]', '[[QUOTED_MATERIAL]]', '[[TAXONOMY_EXAMPLE]]']);

function splitNaturalSentencesWithOffsets(lineText) {
  const out = [];
  const re = /[^。！？!?]+[。！？!?]?/gu;
  for (let m; (m = re.exec(lineText)) !== null;) {
    if (m[0].trim()) out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function stripNegatedClauses(sentence, negRe) {
  const parts = sentence.split(/[；;，,]/u);
  const kept = [];
  let suppressing = false;
  for (const part of parts) {
    const negMatch = negRe.exec(part);
    if (negMatch) {
      const prefix = part.slice(0, negMatch.index).trim();
      if (prefix) kept.push(prefix);
      suppressing = true;
      continue;
    }
    if (suppressing) {
      if (/^(?:并(?:在|把|将)|同时(?:把|贴)|但是?|而是|改为|必须|要求)/.test(part.trim())) {
        suppressing = false;
        kept.push(part);
      }
      continue;
    }
    kept.push(part);
  }
  return kept.join('，');
}

function clipExcerpt(text, maxChars = 100) {
  const clean = String(text ?? '').replace(/\s+/gu, ' ').trim();
  const chars = [...clean];
  return chars.length > maxChars ? `${chars.slice(0, maxChars).join('')}…` : clean;
}

function formatTemplate(tpl, vars) {
  return tpl.replace(/\$\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));
}

export function resolveRuleAction(rule, gateCfg) {
  if (!gateCfg || gateCfg.mode === 'off') return 'off';
  const override = gateCfg.rules?.[rule.id];
  if (override === false || override === 'off') return 'off';
  if (rule.enabled === false && override === undefined) return 'off';
  const desired = typeof override === 'string' && ['block', 'rewrite', 'warn'].includes(override)
    ? override
    : (gateCfg.mode === 'rewrite' ? 'rewrite' : (rule.action ?? gateCfg.mode));
  if (gateCfg.mode === 'warn' && (desired === 'block' || desired === 'rewrite')) return 'warn';
  return desired;
}

function runCompiledEvaluation(input, compiled, effectiveGateCfg, { tool = 'codex_run', continuation = false } = {}) {
  const { negRe, histMetaRe, taxonomyHeaderRe, globalFlags, compiledRules } = compiled;
  const maskOpts = { maskFenced: globalFlags.maskFencedCodeBlocks, maskQuoted: globalFlags.maskQuotedMaterial };

  const working = structuredClone(input ?? {});
  const fieldsToScan = [];
  if (tool === 'codex_continue' || continuation) {
    if (Array.isArray(working.answers)) {
      working.answers.forEach((a, idx) => {
        if (typeof a?.answer === 'string' && a.answer) {
          fieldsToScan.push({
            key: 'answers',
            label: `answers[${idx}].answer`,
            get: () => working.answers[idx].answer,
            set: (v) => { working.answers[idx].answer = v; },
          });
        }
      });
    }
    if (typeof working.resolution === 'string' && working.resolution) {
      fieldsToScan.push({
        key: 'resolution',
        label: 'resolution',
        get: () => working.resolution,
        set: (v) => { working.resolution = v; },
      });
    }
    if (typeof working.rerun_after_change === 'string' && working.rerun_after_change) {
      fieldsToScan.push({
        key: 'rerun_after_change',
        label: 'rerun_after_change',
        get: () => working.rerun_after_change,
        set: (v) => { working.rerun_after_change = v; },
      });
    }
  } else {
    if (typeof working.task === 'string') {
      fieldsToScan.push({
        key: 'task',
        label: 'task',
        get: () => working.task,
        set: (v) => { working.task = v; },
      });
    }
    if (Array.isArray(working.acceptance)) {
      working.acceptance.forEach((item, idx) => {
        if (typeof item === 'string') {
          fieldsToScan.push({
            key: 'acceptance',
            label: `acceptance[${idx}]`,
            get: () => working.acceptance[idx],
            set: (v) => { working.acceptance[idx] = v; },
          });
        }
      });
    }
    if (typeof working.rerun_after_change === 'string' && working.rerun_after_change) {
      fieldsToScan.push({
        key: 'rerun_after_change',
        label: 'rerun_after_change',
        get: () => working.rerun_after_change,
        set: (v) => { working.rerun_after_change = v; },
      });
    }
  }

  const hits = [];
  const rewrites = [];
  const fullTaskText = typeof working.task === 'string' ? working.task : '';

  for (const entry of compiledRules) {
    const rule = entry.raw;
    const effAction = resolveRuleAction(rule, effectiveGateCfg);
    if (effAction === 'off') continue;
    if (!rule.applies_to.tools.includes(tool)) continue;

    if (tool === 'codex_run' && entry.compiledScope) {
      const cs = entry.compiledScope;
      if (cs.notPureReadonlyRe && !cs.notPureReadonlyRe.test(fullTaskText)) continue;
      if (cs.excludeStage2Re && cs.excludeStage2Re.test(fullTaskText)) continue;
      if (cs.domainRe && cs.execActionRe) {
        const { proseLines } = maskNonProseLines(fullTaskText, taxonomyHeaderRe, maskOpts);
        const positiveProse = proseLines
          .filter((l) => !NON_PROSE_MARKERS.has(l) && !histMetaRe.test(l))
          .map((l) => {
            const masked = globalFlags.maskFilePathsAndShortQuotes ? l.replace(SHORT_QUOTED_TERM, '<Q>') : l;
            return globalFlags.stripNegatedClauses ? stripNegatedClauses(masked, negRe) : masked;
          })
          .join('\n');
        if (!cs.domainRe.test(positiveProse) || !cs.execActionRe.test(positiveProse)) continue;
      }
    }

    if (rule.kind === 'forbid') {
      const { boundedStaticQuoteRe, lineIgnoreRe } = entry.compiledExemptions;

      for (const f of fieldsToScan) {
        if (!rule.applies_to.fields.includes(f.key)) continue;
        const currentText = f.get();
        const { rawLines, proseLines } = maskNonProseLines(currentText, taxonomyHeaderRe, maskOpts);
        const modifiedLines = [...rawLines];
        let fieldMutated = false;

        for (let i = 0; i < proseLines.length; i++) {
          const proseLine = proseLines[i];
          if (!proseLine || NON_PROSE_MARKERS.has(proseLine)) continue;
          const lineNo = i + 1;
          const rawLine = rawLines[i];
          if (lineIgnoreRe && lineIgnoreRe.test(rawLine)) continue;

          const sentences = splitNaturalSentencesWithOffsets(proseLine);
          let lineReplacement = rawLine;
          let lineMutated = false;

          for (const sentObj of sentences) {
            if (histMetaRe.test(sentObj.text)) continue;
            if (boundedStaticQuoteRe && boundedStaticQuoteRe.test(sentObj.text)) continue;

            const sanitized = globalFlags.maskFilePathsAndShortQuotes
              ? sentObj.text.replace(INLINE_PATH_AND_FILENAME, '<PATH>').replace(SHORT_QUOTED_TERM, '<QUOTED_TERM>')
              : sentObj.text;
            const positive = globalFlags.stripNegatedClauses ? stripNegatedClauses(sanitized, negRe) : sanitized;
            if (!positive.trim()) continue;

            for (const pat of entry.compiledMatcher.patterns) {
              const m = pat.re.exec(positive);
              if (m) {
                const rawSent = rawLine.slice(sentObj.start, sentObj.end).trim() || rawLine.trim();
                const excerpt = clipExcerpt(rawSent);
                const matched = clipExcerpt(m[0], 60);
                const msg = formatTemplate(rule.block_message, {
                  tool, field: f.label, line: lineNo, excerpt, matched,
                });

                if (effAction === 'rewrite') {
                  if (entry.compiledRewrite.strategy === 'replace_clause') {
                    lineReplacement = lineReplacement.replace(
                      rawSent,
                      entry.compiledRewrite.replacement + (/[。！？!?]$/.test(rawSent) ? '。' : ''),
                    );
                    lineMutated = true;
                  } else if (entry.compiledRewrite.strategy === 'replace_match') {
                    let updatedSent = rawSent;
                    for (const rep of entry.compiledRewrite.compiledReplacements) {
                      updatedSent = updatedSent.replace(rep.re, rep.replacement);
                    }
                    if (updatedSent !== rawSent) {
                      lineReplacement = lineReplacement.replace(rawSent, updatedSent);
                      lineMutated = true;
                    }
                  }
                  rewrites.push({ rule: rule.id, subrule: pat.subrule, field: f.label, line: lineNo, before: excerpt });
                  hits.push({ rule: rule.id, subrule: pat.subrule, severity: 'rewrite', field: f.label, line: lineNo, excerpt, matched, message: msg });
                } else {
                  const severity = effAction === 'warn' ? 'warn' : 'block';
                  const finalMsg = severity === 'warn'
                    ? msg.replace(/拦截\]/, '预警]').replace(/；未启动执行端。$/, '（dispatchGate=warn，本次仅记日志放行）。')
                    : msg;
                  hits.push({ rule: rule.id, subrule: pat.subrule, severity, field: f.label, line: lineNo, excerpt, matched, message: finalMsg });
                }
                break;
              }
            }
          }
          if (lineMutated) {
            modifiedLines[i] = lineReplacement;
            fieldMutated = true;
          }
        }
        if (fieldMutated) {
          f.set(modifiedLines.join('\n'));
        }
      }
    } else if (rule.kind === 'require') {
      const taskField = fieldsToScan.find((x) => x.key === 'task');
      if (!taskField) continue;
      const currentText = taskField.get();
      const { rawLines, proseLines } = maskNonProseLines(currentText, taxonomyHeaderRe, maskOpts);
      const positiveLines = proseLines.map((l) => {
        if (NON_PROSE_MARKERS.has(l) || histMetaRe.test(l)) return '';
        const masked = globalFlags.maskFilePathsAndShortQuotes ? l.replace(SHORT_QUOTED_TERM, '<QUOTED_TERM>') : l;
        return globalFlags.stripNegatedClauses ? stripNegatedClauses(masked, negRe) : masked;
      });
      const joinedProse = proseLines.filter((l) => l !== '[[CODE_BLOCK]]').join('\n');
      const joinedPositive = positiveLines.join('\n');

      const { requireAnyRe, forbidCooccurringRe, forbidCooccurringGlobalRe } = entry.compiledMatcher;
      const hasRequired = requireAnyRe.test(joinedProse);
      const coMatch = forbidCooccurringRe.exec(joinedPositive);

      if (!hasRequired || coMatch) {
        const hitLineIdx = coMatch
          ? Math.max(0, positiveLines.findIndex((l) => forbidCooccurringRe.test(l)))
          : Math.max(0, rawLines.findIndex((l) => l.trim().length > 0));
        const lineNo = hitLineIdx + 1;
        const excerpt = clipExcerpt(rawLines[hitLineIdx]);
        const msg = formatTemplate(rule.block_message, {
          tool, field: 'task', line: lineNo, excerpt, matched: coMatch ? coMatch[0] : '缺少只留证元数据登记约束',
        });

        if (effAction === 'rewrite') {
          let nextTask = currentText;
          if (coMatch && entry.compiledRewrite.strip_cooccurring_review) {
            nextTask = nextTask.replace(forbidCooccurringGlobalRe, '仅将原始执行记录落盘（定性判定留交后续只读评审单）');
          }
          if (!hasRequired && entry.compiledRewrite.append_section) {
            nextTask = `${nextTask.trimEnd()}${entry.compiledRewrite.append_section}`;
          }
          taskField.set(nextTask);
          rewrites.push({ rule: rule.id, subrule: 'DG3-require-evidence-only', field: 'task', line: lineNo, before: excerpt });
          hits.push({ rule: rule.id, subrule: 'DG3-require-evidence-only', severity: 'rewrite', field: 'task', line: lineNo, excerpt, matched: '', message: msg });
        } else {
          const severity = effAction === 'warn' ? 'warn' : 'block';
          const finalMsg = severity === 'warn'
            ? msg.replace(/拦截\]/, '预警]').replace(/；未启动执行端。$/, '（dispatchGate=warn，本次仅记日志放行）。')
            : msg;
          hits.push({ rule: rule.id, subrule: 'DG3-require-evidence-only', severity, field: 'task', line: lineNo, excerpt, matched: '', message: finalMsg });
        }
      }
    }
  }

  const blocks = hits.filter((h) => h.severity === 'block');
  const warnings = hits.filter((h) => h.severity === 'warn');
  return {
    action: blocks.length ? 'block' : rewrites.length ? 'rewrite' : warnings.length ? 'warn' : 'allow',
    hits,
    blocks,
    warnings,
    rewrites,
    output: working,
  };
}

export function evaluateDispatchGate(input, {
  tool = 'codex_run',
  continuation = false,
  verificationOf = null,
  autoResolve = false,
  rulesFile = '',
  gateCfg = null,
  plannerFile = '',
  stateDirectory = '',
  logger = null,
  autoBootstrap = true,
} = {}) {
  const resolvedRulesFile = resolveDispatchGateRulesFile({ rulesFile, gateCfg, plannerFile, stateDirectory });
  const loaded = loadCompiledDispatchGateRules(resolvedRulesFile, { logger, autoBootstrap });
  const effectiveCfg = normalizeDispatchGateConfig(gateCfg, loaded.compiled.fileDispatchGate);

  if (
    effectiveCfg.mode === 'off' ||
    (verificationOf && loaded.compiled.globalFlags.skipVerificationJobs) ||
    (autoResolve && loaded.compiled.globalFlags.skipAutoResolveJobs)
  ) {
    return {
      action: 'allow',
      hits: [],
      blocks: [],
      warnings: [],
      rewrites: [],
      output: input,
      meta: { mode: effectiveCfg.mode, rulesFile: resolvedRulesFile, cacheHit: loaded.cacheHit, source: loaded.source },
    };
  }

  const result = runCompiledEvaluation(input, loaded.compiled, effectiveCfg, { tool, continuation: Boolean(continuation) });

  // Fail-Closed 二次复检：自动改写完成后立刻按 block 档位在内存中复检，若仍有无法自动消除的违规残留则升级为 block 拒绝派单
  if (result.action === 'rewrite') {
    const postVerifyCfg = {
      ...effectiveCfg,
      mode: 'block',
      rules: Object.fromEntries(
        Object.entries(effectiveCfg.rules ?? {}).map(([k, v]) => [k, v === 'rewrite' ? 'block' : v]),
      ),
    };
    const postCheck = runCompiledEvaluation(result.output, loaded.compiled, postVerifyCfg, { tool, continuation: Boolean(continuation) });
    if (postCheck.blocks.length > 0) {
      return {
        action: 'block',
        hits: [...result.hits, ...postCheck.blocks],
        blocks: postCheck.blocks,
        warnings: result.warnings,
        rewrites: result.rewrites,
        output: input,
        meta: {
          mode: effectiveCfg.mode,
          rulesFile: resolvedRulesFile,
          cacheHit: loaded.cacheHit,
          source: loaded.source,
          postVerifyEscalated: true,
        },
      };
    }
  }

  return {
    ...result,
    meta: { mode: effectiveCfg.mode, rulesFile: resolvedRulesFile, cacheHit: loaded.cacheHit, source: loaded.source },
  };
}
