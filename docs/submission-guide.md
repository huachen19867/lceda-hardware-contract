# 终审作品提交文案与答辩素材（AI Agent 赛道）

本文件整理了可直接粘贴至 **立创开源硬件平台（OSHWHUB）终审作品提交页** 的完整工程介绍文案、15 秒演示视频片尾加分字幕脚本，以及评委高频追问 Q&A（所有数据、文件路径与命令均与仓库真实代码和实测证据逐项对齐）。

---

## 一、OSHWHUB 终审作品提交页正文（可直接复制）

### 嘉立创 EDA 硬件契约回归检查工具（`lceda-contract`）

#### 一、项目定位：给 AI 画电路装上“编译器级”确定性门禁

当前大模型与 AI Agent 已经能够辅助修改原理图、调整 PCB 布局或生成嵌入式引脚代码，但在硬件工程中，AI 的概率性幻觉往往意味着打板烧芯片。

`lceda-contract` 面向 **嘉立创 EDA 专业版**，提供一套**零第三方依赖的确定性硬件回归门禁与 AI Agent 工具链**（包含标准 `stdio MCP Server`、标准 `Agent Skill (SKILL.md)`、离线 `CLI` 以及嘉立创专业版扩展 `.eext`）。它不替代工程师做设计，也不替大模型做模糊猜测，而是像 C++ 编译器一样，在每次改图、改固件后执行硬规则断言，输出结构化违例定位（`highlightTargets`）与精简修复建议，驱动多厂商 AI Agent 形成 **`改图 → 确定性报错 → 自修复 → 退出码 0 放行`** 的可靠闭环。

#### 二、四大核心防线与真板实测数据

围绕硬件开发中最容易在“常规检查全绿”状态下溜过去、上电才暴露的系统级隐患，工具内置四道确定性校验防线：

1. **声明式硬件契约检查（`init` + `check`）**：支持 `0Ω` 电阻“暗桥穿透”全路径追踪（拦截隐性总线或电源短路）、数据手册级耐压域校验（拦截 3.3V 供电误接 1.8V 同封装芯片），以及基于真实焊盘仿射坐标的 PCB 物理去耦欧氏距离约束。
2. **固件与原理图双向对账（`firmware-sync`）**：直接解析 C/C++ 引脚头文件（`.h`）及 STM32CubeMX `.ioc` 配置，叠加芯片数据手册合法引脚约束库（如拦截 ESP32-S3 不存在的 `GPIO22` 或经典 ESP32 仅输入脚驱动 `UART_TX`），与原理图主控真实网表逐脚比对。
3. **原理图 ↔ PCB 网表贯通校验（`pcb-sync`）**：单次会话同步导出原理图与指定 PCB 的真实网表，核对封装遗漏、孤立器件、缺焊盘及焊盘网络漂移。
4. **离线同源防篡改清单（`.manifest.json`）**：密码学绑定导出网表 SHA-256、工程 `profileDigest` 与板/页/PCB UUID，确保离线回归校验基于同一份工程快照，杜绝跨版本混用造成的假绿。

真实工程与自动化测试数据：

- **大型复杂主板**：实测 **1060 个器件、6529 个焊盘** 的 H610 工控主板工程，解析过程零冲突；将 BIOS 芯片 `U18` 悄悄误换为 1.8V 型号 `W25Q128JWSIQ` 时，在传统网表对比 0 差异的情况下直接拦截（`EXIT 1`）。
- **高密度双面核心板**：实测瑞萨 RA6E2 双面核心板，覆盖顶底层与 0°/90°/180°/270° 旋转，**46 个真焊盘**坐标校准误差 **≤ 0.01 mm**（实测 `0.0013 mm`）；跨子板配对直接拦截（`BOARD_PCB_MISMATCH`，`EXIT 2`）。
- **工程稳定性**：零外部 npm 依赖，内置 **149 项自动化回归测试**（含 20 次连跑 SHA-256 逐字节一致校验）全部通过。

#### 三、为什么敢称“抗幻觉”：严格的四态退出码与精简负载

传统脚本往往只有“通过/失败”二元状态，遇到证据缺失时容易默认放行。`lceda-contract` 严格执行四态退出码规范：

- **`EXIT 0 (PASS)`**：证据完整且全部契约、软硬对账与图板贯通断言通过。
- **`EXIT 1 (VIOLATION)`**：存在明确的电气、耐压、拓扑、物理距离或软硬违例，返回精简的结构化定位与 `fixHint`（基准故障任务实测完整报错 JSON 仅 **1995 字节 / 约 540 tokens**，不会撑爆大模型上下文）。
- **`EXIT 2 (ERROR)`**：参数错误、契约语法或重复键错误、多板歧义或离线同源清单不匹配。
- **`EXIT 3 (UNKNOWN)`**：**核心抗幻觉边界**——当遇到未建库参数、缺失 `PAD_NET` 坐标或缺失 `.manifest.json` 溯源清单时，即使其余 8 条电路规则全部通过，工具也**绝不瞎猜、绝不假绿放行**，而是严格降级为 `EXIT 3 UNKNOWN` 并交回人工核验（可运行 `node eval/benchmark.mjs probe-boundary` 一键复现，证据见 `eval/results/boundary-exit3.json`）。

#### 四、跨模型厂商同任务闭环实测与一键复现

仓库提供了统一评测脚手架 `eval/benchmark.mjs` 与标准 `skills/lceda-hardware-contract/SKILL.md`，在同一真机故障任务（`T1-esp32-s3-firmware-sync-repair`：同时注入 `ESP32-S3` 非法 `GPIO22` 与 `I2C_SCL=8` 脚位错配）上跨厂商实测：

- **Google (`Gemini / Antigravity Flash`)**：单轮闭环通过（`EXIT 1 -> dump-netlist -> 修复 GPIO8/GPIO9 -> EXIT 0 PASS`，证据见 `eval/results/google.json`）。
- **OpenAI (`gpt-6.2-sol` / Codex CLI `v0.162.1`)**：沙箱内严格识别 `EXIT 2` 不假绿，核对同源原理图修复至 `GPIO8/GPIO9`，宿主机真机复检 `EXIT 0 PASS`（证据见 `eval/results/openai.json`）。
- **DeepSeek (`deepseek-v4-flash` / DeepSeek Harness `dsh.cmd`)**：33.4 秒精准修复至 `GPIO8/GPIO9`，沙箱受限时严格遵守 `SKILL.md` 拒绝假绿，宿主机真机复检 `EXIT 0 PASS`（证据见 `eval/results/deepseek.json`）。
- **Anthropic (`Claude` / Antigravity)**：读取 `SKILL.md` 后按报错定位，导出真实网表确认 `I2C_SCL` 落在 `U1.4`，修复至 `GPIO8/GPIO9`，宿主机真机复检 `EXIT 0 PASS`（证据见 `eval/results/anthropic.json`）。

四家模型厂商在同一真机故障任务上全部实测通过（**4/4 PASS**），完整记录见 `docs/multi-model-eval.md`。

**一键复现命令**：

```bash
# 1. 运行全量 149 项自动化测试
node --test test/*.test.mjs

# 2. 复现 EXIT 3 UNKNOWN 抗幻觉边界与报错负载统计
node eval/benchmark.mjs probe-boundary

# 3. 准备多模型同任务故障沙箱（验证初始 EXIT 1）
node eval/benchmark.mjs prepare <vendor>
```

#### 五、常见问题（FAQ）

- **Q1：嘉立创 EDA 专业版自带 ERC/DRC，这个工具和内置检查有什么区别？**
  内置 ERC/DRC 负责守住“板厂能不能造出来”的几何与基础电气底线，但管不了跨电压域换错料（3.3V 接 1.8V 芯片）、0Ω 电阻穿透短路、去耦电容毫米级距离或固件代码与芯片引脚对账。本工具补齐的是几何 DRC 之上的**系统级契约与软硬件协同门禁**。
- **Q2：新项目写声明式硬件契约会不会很繁琐？**
  无需手写全量规则。一方面可以用 `lceda-contract init` 直接从验证过的旧版工程自动抽取基线契约，另一方面可由 AI Agent 读取数据手册后自动提取关键耐压与引脚断言，写一次即可在后续几十次改版中零成本自动化回归。
- **Q3：零第三方依赖处理上千器件的大板子，性能与防死循环如何保证？**
  拓扑解析层采用邻接表索引与带 `visited` 剪枝的受限搜索遍历低阻暗桥，实测 1060 器件 / 6529 焊盘的 H610 主板全量校验稳定收敛，空间复杂度严格为 `O(V + E)`，且连续 20 次运行报告 SHA-256 哈希逐字节一致。

- **开源仓库与复现指南**：https://github.com/huachen19867/lceda-hardware-contract
- **参赛标签**：`#嘉立创EDA AI生态热身赛`

---

## 二、15 秒终审视频片尾「多厂商兼容实测」加分字幕脚本（待四厂商齐备后补录）

- **[00:00 - 00:04]**：不挑模型底座，只认物理底线。（角标：`Standard stdio MCP + SKILL.md`）
- **[00:04 - 00:09]**：同一块故障板，实测 Google · OpenAI · DeepSeek · Claude 四大主力模型——统一触发 `EXIT 1` 精准拦截 → 自主推理修复 → `EXIT 0 PASS` 一次闭环。
- **[00:09 - 00:15]**：让任何 AI 都能安全画板，让每一版硬件都有据可依。`lceda-contract` —— 嘉立创 EDA 的确定性安全底座。
