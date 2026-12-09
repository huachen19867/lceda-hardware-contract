# 嘉立创 EDA 硬件契约回归检查工具 (`lceda-contract`)

#嘉立创EDA AI生态热身赛

> [!IMPORTANT]
> **项目深度图文解读（微信公众号）**：[**给嘉立创 EDA 装一个硬件“编译器” —— 为什么 AI 画电路需要确定性兜底门禁（含真实主板拦截案例与接入实践）**](https://mp.weixin.qq.com/s/vNVqJBW4lSyRdCtS0bKRQg)
>
> **98 秒真机演示视频（Bilibili）**：[观看完整对比与四大模型厂商 4/4 PASS 实测](https://www.bilibili.com/video/BV1WhCFzPErt/)

> **定位：面向嘉立创 EDA 专业版的 AI Agent 硬件契约回归门禁与 Skill / MCP 工具链（AI Agent 赛道）。**
>
> 在 AI Agent（Codex / Antigravity / Claude / DeepSeek Harness 等）辅助修改嘉立创 EDA 原理图、PCB 及配套嵌入式固件时，模型容易出现引脚幻觉、误换耐压不符的同封装料号、遗漏 `0Ω` 跳线隐蔽短路、或把去耦电容推离主控焊盘等隐蔽失误。本工具将确定性硬件契约引擎封装为标准 **Agent Skill（`skills/lceda-hardware-contract/SKILL.md`）+ 标准 stdio MCP Server + 离线 CLI**，输出严格的四态退出码（`0 PASS / 1 VIOLATION / 2 ERROR / 3 UNKNOWN`）及精确到器件与焊盘 ID 的 `highlightTargets`，在 AI 改图闭环的最后一公里充当“类 C++ 编译器”的确定性兜底门禁，驱动多厂商大模型进入 **`改图 → 确定性报错 → 自修复 → 退出码 0 放行`** 的可靠闭环（同时也支持离线 CLI 独立运行与画布高亮复核）。
>
> **分工与边界**：嘉立创 EDA 原生 ERC/DRC 负责守住「板厂能不能造出来」的几何制造底线；本工具站在更高一层的系统契约维度，守住「通电不烧板、关键拓扑不断裂、固件与硬件脚位严丝合缝」的逻辑与物理底线，不替代完整 SI/PI 仿真与打板前的人工终审。

一款面向**嘉立创 EDA 专业版**（V4.1.70+）工具生态的**确定性硬件契约回归门禁 CLI / MCP 工具**。

它通过官方内置 CLI `lceda-pro` 无头打开真实 `.eprj3` 工程导出结构化网表，并结合 `.eprj3` / `.epcb2` / `.elib2` 真实物理快照日志解析，建立四道确定性硬件质量防线（零第三方 npm 依赖、零外部大模型 API Key 依赖，开箱可复现）：

1. **声明式硬件契约引擎（`init` + `check`，支持 JSON 与零依赖严格子集 YAML）**：除基础连通（`connected`）、隔离（`isolated`）与必需端点（`required`）外，内置**拓扑路径与图割旁路检验**（`must_reach_via` / `must_not_reach`，识别 `0Ω` 跳线桥接、跨地/电源轨旁路、排阻通道隔离与 DNP 装配冲突）、**数据手册级跨域耐压模型**（`voltage_domain`，整簇低阻驱动追踪，区分供电脚、标准 IO `VDDIO + offset` 与 5V 容忍 `FT` 引脚，禁止旧契约 `deviceMap` 覆盖工程实际新料号）以及 **PCB 物理去耦距离检查**（`decoupling_distance`，独立核验 `PAD_NET` 归网证据、底面镜像与旋转仿射坐标变换、无序 Kuhn 最大二分匹配）。
2. **固件代码 ↔ 原理图双向对账（`firmware-sync`）**：直接解析嵌入式固件引脚定义（C/C++ 头文件 `#define` / `constexpr` / 条件编译栈 / `#undef` / 跨行注释，或 STM32CubeMX `.ioc`），叠加芯片数据手册引脚合法性与方向能力校验（例如拦截 `ESP32-S3` 非法 `GPIO22` 或经典 `ESP32` 仅输入脚 `IO34` 驱动 `UART_TX`），并与原理图主控真实网表逐脚对账。
3. **原理图 ↔ PCB 网表贯通校验（`pcb-sync`）**：单次会话同时导出原理图与指定 PCB 的真实 `JLCEDA` 网表，逐位号逐引脚核对封装遗漏、孤立封装、PCB 缺焊盘及焊盘网络不一致。
4. **同源证据绑定与三端同构（CLI / MCP / 内核）**：内置零依赖标准 stdio MCP Server（`mcp`）、离线回放同源校验清单（`.manifest.json`，绑定网表 SHA-256、工程 `profileDigest`、板/原理图/页/PCB UUID 与设计文档哈希）、违例定位 `highlightTargets` 与编辑器联动高亮（`--highlight`），以及终端、JSON、Markdown、单文件交互式 HTML（`--format html`）四种报告输出。

## 环境要求

- **Node.js**：`>= 18.0.0`（零第三方 npm 依赖，无需 `npm install`）
- **嘉立创 EDA 专业版桌面客户端**：`V4.1.70` 及以上（已实测 `4.1.126.e878aa07`）
- 若 `lceda-pro` 未加入系统 `PATH`，可通过 `--cli <可执行文件路径>` 或环境变量 `LCEDA_PRO_CLI` 指定

## 快速开始

### 1. 环境探针

```bash
node bin/lceda-contract.mjs doctor --boot
```

### 2. 一键初始化契约 & 执行高级回归检查（含拓扑、耐压与 PCB 物理去耦距离）

```bash
# 从基准工程一键抽出初始契约（无需手敲引脚号）
node bin/lceda-contract.mjs init \
  --project examples/esp32-i2c-demo/baseline \
  --out my-contract.json

# 执行高级 YAML 契约回归检查（真机导出网表 + 物理快照核验）
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/baseline \
  --contract examples/esp32-i2c-demo/contract-advanced.yaml

# 捕获 0Ω 跳线隐蔽桥接（退出码 1，返回 highlightTargets）
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/case5-zero-ohm-bridge \
  --contract examples/esp32-i2c-demo/contract-advanced.yaml --json

# 捕获去耦电容移远超限（退出码 1，精准定位到焊盘 ID 与毫米数）
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/case6-decoupling-far \
  --contract examples/esp32-i2c-demo/contract-advanced.yaml --json
```

### 3. 离线同源导出与回放（防跨版本混用假绿）

```bash
# 真机导出网表并自动生成同源配对清单 <out>.manifest.json
node bin/lceda-contract.mjs dump-netlist \
  --project examples/esp32-i2c-demo/baseline \
  --out tmp/baseline-netlist.json --json

# 使用同源清单离线回放（无清单降级为 UNKNOWN/3，跨版混用报 OFFLINE_MANIFEST_MISMATCH/2）
node bin/lceda-contract.mjs check \
  --from-netlist tmp/baseline-netlist.json \
  --snapshot-dir examples/esp32-i2c-demo/baseline \
  --contract examples/esp32-i2c-demo/contract-advanced.yaml --json
```

### 4. 固件引脚定义 ↔ 原理图对账（含芯片合法性检查）

```bash
# 合法 ESP32-S3 引脚定义（IO8_SDA / IO9_SCL）-> 退出码 0
node bin/lceda-contract.mjs firmware-sync \
  --project examples/esp32-i2c-demo/baseline \
  --firmware examples/esp32-i2c-demo/firmware/board_pins.h \
  --mcu U1

# 错配固件定义 -> 定位到头文件行号与原理图引脚，退出码 1
node bin/lceda-contract.mjs firmware-sync \
  --project examples/esp32-i2c-demo/baseline \
  --firmware examples/esp32-i2c-demo/firmware/board_pins_wrong.h \
  --mcu U1

# 非法芯片引脚（ESP32-S3 上使用不存在的 GPIO22，即使固件与原理图同时错写也坚决拦截）-> 退出码 1
node bin/lceda-contract.mjs firmware-sync \
  --project examples/esp32-i2c-demo/case4-illegal-gpio22 \
  --firmware examples/esp32-i2c-demo/firmware/board_pins_s3_gpio22.h \
  --mcu U1
```

### 5. 原理图 ↔ PCB 网表贯通校验 & 交互式 HTML 报告

```bash
node bin/lceda-contract.mjs pcb-sync \
  --project examples/esp32-i2c-demo/baseline \
  --format html \
  --out-report demo/sample-report.html
```

### 6. 作为标准 MCP Server 接入 AI Coding Agent

将以下配置加入 Claude Desktop / Cursor / Antigravity / Codex 等 MCP 宿主：

```json
{
  "mcpServers": {
    "lceda-hardware-contract": {
      "command": "node",
      "args": ["bin/lceda-contract.mjs", "mcp"]
    }
  }
}
```

暴露 4 个标准 MCP 工具：`lceda_check_contract`、`lceda_init_contract`、`lceda_firmware_sync`、`lceda_pcb_sync`（与 CLI 共享同一核心门禁与 `highlightTargets` 结构）。同时提供开箱即用的标准 Agent Skill：[`skills/lceda-hardware-contract/SKILL.md`](skills/lceda-hardware-contract/SKILL.md)，可直接导入 Codex / Antigravity / Claude Code / DeepSeek Harness 等 Agent 宿主，建立闭环约束：**每次修改 `.eprj3` 原理图、PCB 或固件引脚定义后，必须调用门禁校验，仅当返回 `exitCode === 0`（`PASS`）时才允许向用户交付；若返回 `1/2/3`，则依据 `results[].reason`、`fixHint` 与 `highlightTargets` 自动修复并复检。**

### 7. 多模型厂商同任务闭环实测（AI Agent 赛道兼容性验证）

使用统一可复现脚手架 [`eval/benchmark.mjs`](eval/benchmark.mjs) 在同一真实任务（`T1-esp32-s3-firmware-sync-repair`：同时注入 `ESP32-S3` 非法 `GPIO22` 与 `I2C_SCL=8` 脚位错配）上跨厂商实测，由宿主机真机 `lceda-pro` 独立核验 `EXIT 1 -> EXIT 0`（完整记录见 [`docs/multi-model-eval.md`](docs/multi-model-eval.md)）：

| 模型厂商 | 实测模型 / Agent | 修复前 → 修复后 | 状态 | 证据文件 |
| --- | --- | --- | --- | --- |
| **Google** | `Gemini (Antigravity Flash)` / Antigravity | `EXIT 1 (0/2)` → `EXIT 0 (2/2)` | **PASS** | [`eval/results/google.json`](eval/results/google.json) |
| **OpenAI** | `gpt-6.2-sol` / Codex CLI `v0.162.1` | `EXIT 1 (0/2)` → `EXIT 0 (2/2)` | **PASS** | [`eval/results/openai.json`](eval/results/openai.json) |
| **DeepSeek** | `deepseek-v4-flash` / DeepSeek Harness (`dsh.cmd`) | `EXIT 1 (0/2)` → `EXIT 0 (2/2)` | **PASS** | [`eval/results/deepseek.json`](eval/results/deepseek.json) |
| **Anthropic** | `Claude` / Antigravity | `EXIT 1 (0/2)` → `EXIT 0 (2/2)` | **PASS** | [`eval/results/anthropic.json`](eval/results/anthropic.json) |

### 8. 运行全量自动化测试（154 条：单元测试 + 黄金语料 + 真实板校准 + 预设模板）

```bash
node --test test/*.test.mjs
```

## 四态确定性退出码约定

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `PASS` | 证据完整且全部契约 / 软硬对账 / 图板贯通断言通过 |
| `1` | `VIOLATION` | 存在明确的电气连接、拓扑旁路、跨域耐压、物理距离、型号冲突或软硬/图板违例 |
| `2` | `ERROR` | 参数错误、契约/YAML/JSON 重复键或语法错误、CLI 不可用、多板/多页歧义或清单错配 |
| `3` | `UNKNOWN` | 关键证据缺失或无法静态判定（如缺 `PAD_NET`、缺坐标、未决预处理分支、无同源清单、未知阻值），**严禁返回 `0`** |

## 验证覆盖与可运行样例

- **自制教学与回归样例（`examples/esp32-i2c-demo/`，7 套真实 `.eprj3` 工程）**：
  - `baseline`（合法 `ESP32-S3 IO8/IO9`、`100nF` 去耦 `2.2357 mm`）：高级契约 `8/8 PASS`（退出码 `0`）
  - `case1-layout-moved`（仅调整原理图布局）：忽略无关位置挪动，`PASS`（退出码 `0`）
  - `case2-pins-swapped`（SDA/SCL 接反）：定位 `U2.3`/`U2.4` 错接，`VIOLATION`（退出码 `1`）
  - `case3-signals-shorted`（SDA/SCL 同网短接）：拦截隔离违例，`VIOLATION`（退出码 `1`）
  - `case4-illegal-gpio22`（ESP32-S3 非法 GPIO22 负向回归）：软硬同时写错仍拦截，`VIOLATION`（退出码 `1`）
  - `case5-zero-ohm-bridge`（新增 `R99=0R` 隐蔽跨接 SDA/SCL）：拓扑引擎穿透短接并定位 `R99`，`VIOLATION`（退出码 `1`）；仅在同步设为 DNP 且 `Add into BOM=no` 后通过
  - `case6-decoupling-far`（`C1` 移远至 `15.9573 mm`）：物理引擎精准超限并输出 `U1.1#e1` / `C1.1#e15` 坐标，`VIOLATION`（退出码 `1`）
- **真实公开工程校准与压测（`examples/real-boards/` 与 `test/real-boards.test.mjs`）**：
  - **多板真实工程 RA6E2**：拒绝盲选多 PCB / 多原理图，显式锁定 `Schematic1 + PCB1`（`7/7 PASS`），跨板配对 `PCB3` 报错 `BOARD_PCB_MISMATCH`（退出码 `2`）；46 个双面与多角度焊盘经真实客户端编辑器坐标校准，最大误差 `<= 0.01 mm`（实测 `0.0013 mm`）。
  - **千器件工业主板 H610**：全量解析 1060 器件 / 6529 个焊盘（含 45° 斜置与底层封装），0 冲突，子系统契约 `6/6 PASS`；将 `U18` 换为 1.8V 型号 `W25Q128JWSIQ` 时即使保留旧 `deviceMap` 也立即拦截（退出码 `1`）。
- **全量回归套件**：`node --test test/*.test.mjs` 共 **154 条**（含 `GC-01` 至 `GC-131` 黄金语料、5 套开箱即用 `presets/` 模板 Schema 校验、API/CLI/MCP 三端同构校验、20 次连续确定性 SHA-256 哈希一致验证），实测 **154 通过 / 0 失败 / 0 跳过**。

## 仓库结构

- `bin/lceda-contract.mjs`：命令行入口（`doctor` / `snapshot` / `dump-netlist` / `init` / `check` / `firmware-sync` / `pcb-sync` / `mcp`）
- `src/cli-bridge.mjs`：`lceda-pro` 无头桥接会话、严格选页/双网表导出与编辑器联动高亮（`--highlight`）
- `src/snapshot.mjs`：`.eprj3` / `.esch2` / `.epcb2` / `.elib2` 最终一致性日志合并、选板校验、导出后不变性与离线同源 `.manifest.json` 校验
- `src/netlist.mjs`：`JLCEDA` 网表标准化、引脚名/号双寻址与多单元引脚冲突保留
- `src/yaml-lite.mjs` / `src/contract.mjs`：零依赖严格 YAML 子集解析、JSON 词法重复键拦截与契约 Schema 校验
- `src/checker.mjs` / `src/gate.mjs`：四态门禁裁决、1:1 规则执行不变式、同源绑定核验与统一 `highlightTargets` 汇总
- `src/topology.mjs` / `src/device-models.mjs` / `src/units.mjs`：电路图建模、图割旁路检验、整簇低阻耐压分析、数据手册器件库与单位/装配解析
- `src/pcb-physics.mjs`：双面/旋转仿射焊盘坐标提取、独立 `PAD_NET` 核验与 Kuhn 二分去耦距离匹配
- `src/firmware.mjs` / `src/pcb-sync.mjs`：固件 C 预处理/IOC 解析、芯片能力校验与图板贯通校验
- `src/mcp-server.mjs` / `src/reporter.mjs`：零依赖 stdio MCP Server 与多格式报告生成器
- `examples/esp32-i2c-demo/`、`examples/real-boards/`：7 套 `.eprj3` 教学回归工程与真实公开板子系统契约
- `presets/`：5 套立创开源广场高频主控与存储子系统开箱即用契约预设模板（`ESP32-S3`、`STM32F103`、`RP2040`、`RA6E2`、`3.3V SPI Flash`）及 [使用索引](presets/README.md)
- `skills/lceda-hardware-contract/SKILL.md`：标准 Agent Skill（规范 `Edit -> Gate -> Self-Repair -> Pass` 闭环工作流）
- `eval/benchmark.mjs`、`eval/results/`、`docs/multi-model-eval.md`、`docs/submission-guide.md`：可复现多模型厂商同任务评测脚手架、`EXIT 3` 抗幻觉边界实测、原始证据 JSON 与终审提交页/答辩 Q&A 素材
- `test/`：`checker.test.mjs`、`golden-corpus.test.mjs`、`real-boards.test.mjs`、`presets.test.mjs`（共 154 条测试）
- [微信公众号深度解读](https://mp.weixin.qq.com/s/vNVqJBW4lSyRdCtS0bKRQg) · [B站演示视频](https://www.bilibili.com/video/BV1WhCFzPErt/) · [参赛立项草案](参赛立项草案.md) · [技术日志](技术日志.md) · [赛事官方页](https://oshwhub.com/activities/ai-hardware-tool-ecosystem)
