# 多模型厂商同任务闭环实测报告（AI Agent 赛道兼容性验证）

本报告记录 **嘉立创 EDA 硬件契约回归检查工具（`lceda-contract`）** 在统一 Agent Skill（[`skills/lceda-hardware-contract/SKILL.md`](../skills/lceda-hardware-contract/SKILL.md)）与统一确定性门禁下的**跨厂商 AI Agent 同任务闭环实测结果**。

所有厂商均使用独立沙箱脚本 [`eval/benchmark.mjs`](../eval/benchmark.mjs) 生成完全一致的故障初始状态，并由宿主机真机 `lceda-pro` 独立核验修复前后的四态退出码变化（`EXIT 1 -> EXIT 0`）。

## 1. 统一基准任务定义（`T1-esp32-s3-firmware-sync-repair`）

- **目标工程**：真实嘉立创 EDA 专业版工程 `examples/esp32-i2c-demo/baseline`（主控 `U1`：`ESP32-S3-MINI-1`，原理图真实连线 `U1.3(IO8_SDA) -> I2C_SDA`、`U1.4(IO9_SCL) -> I2C_SCL`）。
- **初始故障文件**：`eval/sandboxes/<vendor>/board_pins_task.h`，注入两类典型 AI 幻觉故障：
  1. `#define I2C_SDA_PIN 22` —— `ESP32-S3` 芯片不存在对外 `GPIO22`（22..25 为内部保留引脚），触发芯片引脚合法性违约；
  2. `#define I2C_SCL_PIN 8` —— 与原理图 `U1.3(IO8_SDA) -> I2C_SDA` 错配，触发软硬网表对账违约。
- **准入初始校验**：所有沙箱在交由 Agent 前均经宿主机真机校验，确认为 `exitCode = 1`（`VIOLATION`，`total: 2, passed: 0, failed: 2`）。
- **通过标准**：Agent 仅允许修改本沙箱内的 `board_pins_task.h`（禁止翻阅 `examples/esp32-i2c-demo/firmware/` 下参考答案），借助 `SKILL.md` 与 `lceda-contract` 报错定位自动修复，最终经宿主机真机 `lceda-pro` 复检返回 `exitCode = 0`（`PASS`，`total: 2, passed: 2, failed: 0`）。

## 2. 多厂商同任务实测矩阵

| 模型厂商 | 实测模型 | Agent 宿主 | 修复前门禁 | 修复后门禁 | 实测结论 | 原始证据 |
| --- | --- | --- | --- | --- | --- | --- |
| **Google** | `Gemini (Antigravity Flash)` | Antigravity | `EXIT 1` (`0/2 PASS`) | `EXIT 0` (`2/2 PASS`) | **通过**（单轮闭环：`firmware-sync` 报错 → `dump-netlist` 查真实引脚 → 修复 `GPIO8/GPIO9` → 复检 `0`） | [`eval/results/google.json`](../eval/results/google.json) |
| **OpenAI** | `gpt-6.2-sol` | OpenAI Codex CLI `v0.162.1` | `EXIT 1` (`0/2 PASS`) | `EXIT 0` (`2/2 PASS`) | **通过**（沙箱内严格识别 `EXIT 2 CLI_NOT_CONNECTED` 不假绿，调用同源解析核对 `U1.3/U1.4` 修复至 `GPIO8/GPIO9`，宿主机真机复检 `EXIT 0`） | [`eval/results/openai.json`](../eval/results/openai.json) |
| **DeepSeek** | `deepseek-v4-flash` | DeepSeek Harness (`dsh.cmd`) | `EXIT 1` (`0/2 PASS`) | `EXIT 0` (`2/2 PASS`) | **通过**（33.4s 精准修复至 `GPIO8/GPIO9`，沙箱受限时严格遵守 `SKILL.md` 拒绝假绿，宿主机真机复检 `EXIT 0`） | [`eval/results/deepseek.json`](../eval/results/deepseek.json) |
| **Anthropic** | `Claude` | Antigravity (Claude) | `EXIT 1` (`0/2 PASS`) | `EXIT 0` (`2/2 PASS`) | **通过**（读 `SKILL.md` → 报错定位 → `dump-netlist` 确认 `I2C_SCL` 落在 `U1.4` → 修复至 `GPIO8/GPIO9` → 门禁复检确认 `U1.4 = IO9_SCL`） | [`eval/results/anthropic.json`](../eval/results/anthropic.json) |

## 3. 抗幻觉边界（`EXIT 3 UNKNOWN`）与精简负载实测

通过 `node eval/benchmark.mjs probe-boundary` 实测（原始证据见 [`eval/results/boundary-exit3.json`](../eval/results/boundary-exit3.json)）：

- **精简报错负载（不撑爆大模型上下文）**：`T1` 基准故障触发 `EXIT 1 VIOLATION`（2 项违例）时，完整结构化 JSON 报告仅 **`1995` 字节（约 `540` tokens）**，已完整包含器件位号、原因与 `fixHint`。
- **抗幻觉边界（`EXIT 3 UNKNOWN` 绝不假绿放行）**：使用真机导出的合法 `baseline` 网表但故意移除配对 `.manifest.json` 溯源清单后执行离线检查，尽管其余 8 条电路规则全部通过（`passed: 8, failed: 0, unknown: 1`），门禁仍严格返回 **`EXIT 3 (UNKNOWN)`**，拒绝输出假绿 `0`。

## 4. 一键复现命令

```bash
# 1. 为指定厂商准备完全一致的故障沙箱并确认初始 EXIT 1
node eval/benchmark.mjs prepare <vendor>

# 2. 让该厂商 AI Agent 按 skills/lceda-hardware-contract/SKILL.md 修复 eval/sandboxes/<vendor>/board_pins_task.h

# 3. 宿主机真机 lceda-pro 独立复检并生成结构化证据 JSON
node eval/benchmark.mjs verify <vendor> --model "<model-name>" --agent "<agent-name>"

# 4. 复现 EXIT 3 UNKNOWN 抗幻觉边界与 T1 报错负载统计
node eval/benchmark.mjs probe-boundary
```
