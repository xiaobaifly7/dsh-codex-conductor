# `planner-prompt.md` 补丁说明（0.9.255）

> 本文件只提供可离线审阅与手动执行的补丁方案，**不直接修改线上文件**。
>
> 目标线上文件：`D:\software\DeepSeekHarness-ASA\data\local\dsh-codex-conductor\planner-prompt.md`（UTF-8 无 BOM，CRLF 换行，共 212 行）。

## 改动摘要

1. 将文件末尾的 `## 多目的管理规则` 整节（原第 198–212 行，共 15 行，含标题、空行与 1–13 条）原样移动到 `## DeepSeek 派单和验收自检` 一节之后（即 `## 授权内自己往下推进，不把球踢回给用户` 之前）。
2. 在该节第 2 条末尾追加一句（不改动原句其他文字）：
   > 本对话还没有任何目的时（包括老对话），派第一张写入单前也要先开目的。

## 移动前后行号对照

| 区块 | 移动前行号 | 移动后行号 | 说明 |
|---|---:|---:|---|
| `## DeepSeek 派单和验收自检` 整节 | L31–L113 | L31–L113 | 原样不动（L114 为节后空行） |
| `## 多目的管理规则` 标题与空行 | L198–L199 | L115–L116 | 整节前移 83 行 |
| `## 多目的管理规则` 第 1 条 | L200 | L117 | 原样不动 |
| `## 多目的管理规则` 第 2 条 | L201 | L118 | 句末新增：`本对话还没有任何目的时（包括老对话），派第一张写入单前也要先开目的。` |
| `## 多目的管理规则` 第 3–13 条 | L202–L212 | L119–L129 | 原样不动（L130 为原 L197 分隔空行） |
| `## 授权内自己往下推进，不把球踢回给用户` 至 `## 本机网络由用户管...` 正文 | L115–L196 | L131–L212 | 原样顺移 16 行（总行数保持 212 行，末尾保留 CRLF） |

### 第 2 条修改前后对比

- 修改前（原 L201）：
  > `2. 用户提出新目的时，先调用 codex_intent(action="open") 引用用户原话（source_utterance 默认最新一条 uN）；quote 必须是用户原话子串、禁止改写，tag 限 12 字以内且必须是 quote 中按顺序出现的字。`
- 修改后（新 L118）：
  > `2. 用户提出新目的时，先调用 codex_intent(action="open") 引用用户原话（source_utterance 默认最新一条 uN）；quote 必须是用户原话子串、禁止改写，tag 限 12 字以内且必须是 quote 中按顺序出现的字。本对话还没有任何目的时（包括老对话），派第一张写入单前也要先开目的。`

（说明：以上行内反引号与原文完全一致，实际应用由下方脚本直接基于原行追加，不做任何重写。）

## 可直接执行的 PowerShell 脚本（Windows PowerShell 5.1 / 7+）

> 注：可直接粘贴到 PowerShell / `pwsh` 窗口执行；若另存为 `.ps1` 文件并用 Windows PowerShell 5.1 运行，请以 **UTF-8 with BOM** 保存（`pwsh` 无此限制）。

脚本行为：
1. 先检查目标文件为纯 CRLF、无 BOM，并校验锚点与未重复打补丁；
2. 在同目录生成带时间戳的备份文件 `planner-prompt.md.bak-<yyyyMMdd-HHmmss>`；
3. 仅执行整节移动与第 2 条句末追加一句，以 UTF-8 无 BOM + CRLF 写回；
4. 用严格等价核对 + `git diff --no-index` 输出差异，确认**只发生了整节移动和这一句新增**。

```powershell
$ErrorActionPreference = 'Stop'

$TargetPath = 'D:\software\DeepSeekHarness-ASA\data\local\dsh-codex-conductor\planner-prompt.md'
$AppendSentence = '本对话还没有任何目的时（包括老对话），派第一张写入单前也要先开目的。'
$AnchorAfterSectionHeading = '## 授权内自己往下推进，不把球踢回给用户'
$IntentSectionHeading = '## 多目的管理规则'

if (-not (Test-Path -LiteralPath $TargetPath)) {
    throw "找不到目标文件: $TargetPath"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$rawBytes = [System.IO.File]::ReadAllBytes($TargetPath)
$hasBom = ($rawBytes.Length -ge 3 -and $rawBytes[0] -eq 0xEF -and $rawBytes[1] -eq 0xBB -and $rawBytes[2] -eq 0xBF)
if ($hasBom) {
    throw '检测到 UTF-8 BOM，与预期的无 BOM 文件不符，已中止。'
}

$rawText = $utf8NoBom.GetString($rawBytes)
$bareLfCount = ([regex]::Matches($rawText, '(?<!\r)\n')).Count
if ($bareLfCount -gt 0) {
    throw "目标文件包含 $bareLfCount 处裸 LF，非纯 CRLF，已中止。"
}
if (-not $rawText.EndsWith("`r`n")) {
    throw '目标文件末尾缺少 CRLF，与预期不符，已中止。'
}

# 去掉末尾单个 CRLF 后按 CRLF 拆行，保证行索引精确对应 1..N 行
$bodyText = $rawText.Substring(0, $rawText.Length - 2)
$lines = [System.Collections.Generic.List[string]]::new([string[]]($bodyText -split "`r`n", -1, 'SimpleMatch'))

if ($rawText.Contains($AppendSentence)) {
    throw '目标文件已包含新增句子，疑似已打过补丁，已中止。'
}

$insertIdx = $lines.IndexOf($AnchorAfterSectionHeading)
$intentIdx = $lines.IndexOf($IntentSectionHeading)

if ($insertIdx -lt 0) {
    throw "未找到目标位置锚点行: $AnchorAfterSectionHeading"
}
if ($intentIdx -lt 0) {
    throw "未找到待移动章节标题行: $IntentSectionHeading"
}
if ($intentIdx -lt $insertIdx) {
    throw "「$IntentSectionHeading」已在 L$($intentIdx + 1)（早于 L$($insertIdx + 1)），疑似已移动，已中止。"
}
if ($intentIdx -lt 1 -or $lines[$intentIdx - 1] -ne '') {
    throw "预期「$IntentSectionHeading」前一行（L$intentIdx）为空行，实际不符，已中止。"
}

# 1. 先备份原文件
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$BackupPath = "$TargetPath.bak-$stamp"
Copy-Item -LiteralPath $TargetPath -Destination $BackupPath -Force
Write-Host "已备份原文件到: $BackupPath"

# 2. 提取 "## 多目的管理规则" 整节（含至文件末尾的全部 15 行）
$movedSection = [System.Collections.Generic.List[string]]::new()
for ($i = $intentIdx; $i -lt $lines.Count; $i++) {
    $movedSection.Add($lines[$i])
}

# 校验并在第 2 条句末追加一句
$rule2RelIdx = -1
for ($i = 0; $i -lt $movedSection.Count; $i++) {
    if ($movedSection[$i].StartsWith('2. 用户提出新目的时，')) {
        $rule2RelIdx = $i
        break
    }
}
if ($rule2RelIdx -lt 0) {
    throw '未在「## 多目的管理规则」中找到第 2 条（以 "2. 用户提出新目的时，" 开头），已中止。'
}
$movedSection[$rule2RelIdx] = $movedSection[$rule2RelIdx] + $AppendSentence

# 3. 组装新行列表：移除原末尾空行 + 整节，插入到 "## DeepSeek 派单和验收自检" 节后（即 $insertIdx 之前）
$newLines = [System.Collections.Generic.List[string]]::new()
for ($i = 0; $i -lt $insertIdx; $i++) {
    $newLines.Add($lines[$i])
}
foreach ($sLine in $movedSection) {
    $newLines.Add($sLine)
}
$newLines.Add('')
for ($i = $insertIdx; $i -lt ($intentIdx - 1); $i++) {
    $newLines.Add($lines[$i])
}

$newText = ([string]::Join("`r`n", $newLines)) + "`r`n"
[System.IO.File]::WriteAllText($TargetPath, $newText, $utf8NoBom)

# 4. 校验编码、CRLF 与“仅移动 + 仅新增一句”
$writtenBytes = [System.IO.File]::ReadAllBytes($TargetPath)
$writtenText = $utf8NoBom.GetString($writtenBytes)
$writtenBareLf = ([regex]::Matches($writtenText, '(?<!\r)\n')).Count
$writtenCrlf = ([regex]::Matches($writtenText, "`r`n")).Count
$writtenBom = ($writtenBytes.Length -ge 3 -and $writtenBytes[0] -eq 0xEF -and $writtenBytes[1] -eq 0xBB -and $writtenBytes[2] -eq 0xBF)

if ($writtenBom -or $writtenBareLf -ne 0 -or -not $writtenText.EndsWith("`r`n")) {
    throw "写回校验失败：BOM=$writtenBom, BareLF=$writtenBareLf, EndsCRLF=$($writtenText.EndsWith("`r`n"))"
}

# 结构等价反演校验：把新文件里的该节还原回末尾并去掉这一句，必须与备份逐字节一致
$verifyLines = [System.Collections.Generic.List[string]]::new([string[]]($writtenText.Substring(0, $writtenText.Length - 2) -split "`r`n", -1, 'SimpleMatch'))
$newIntentIdx = $verifyLines.IndexOf($IntentSectionHeading)
$newAnchorIdx = $verifyLines.IndexOf($AnchorAfterSectionHeading)
$extracted = [System.Collections.Generic.List[string]]::new()
for ($i = $newIntentIdx; $i -lt ($newAnchorIdx - 1); $i++) {
    $extracted.Add($verifyLines[$i])
}
$extracted[$rule2RelIdx] = $extracted[$rule2RelIdx].Substring(0, $extracted[$rule2RelIdx].Length - $AppendSentence.Length)
$restored = [System.Collections.Generic.List[string]]::new()
for ($i = 0; $i -lt $newIntentIdx; $i++) { $restored.Add($verifyLines[$i]) }
for ($i = $newAnchorIdx; $i -lt $verifyLines.Count; $i++) { $restored.Add($verifyLines[$i]) }
$restored.Add('')
foreach ($eLine in $extracted) { $restored.Add($eLine) }
$restoredText = ([string]::Join("`r`n", $restored)) + "`r`n"
if ($restoredText -cne $rawText) {
    throw '反演一致性校验失败：变更超出了「整节移动 + 第 2 条追加一句」，请立即从备份恢复！'
}

Write-Host "核对通过：总行数=$($verifyLines.Count)，CRLF=$writtenCrlf，裸LF=0，无BOM，仅发生整节移动（L$($intentIdx + 1)–L$($lines.Count) -> L$($newIntentIdx + 1)–L$($newAnchorIdx - 1)）及第 2 条（L$($newIntentIdx + $rule2RelIdx + 1)）句末新增一句。"

# 5. 输出 diff 供人工复核（git diff --no-index 有差异时返回码为 1，属正常）
if (Get-Command git -ErrorAction SilentlyContinue) {
    Write-Host "`n--- git diff --no-index 复核 ---"
    & git diff --no-index --color=never -- $BackupPath $TargetPath
    if ($LASTEXITCODE -gt 1) {
        throw "git diff 执行异常，退出码 $LASTEXITCODE"
    }
}
```
