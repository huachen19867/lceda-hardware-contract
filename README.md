# 嘉立创 EDA 硬件契约回归检查工具 (`lceda-contract`)

#嘉立创EDA AI生态热身赛

一款面向**嘉立创 EDA 专业版**（V4.1.70+）工具生态的**软硬协同与全链路硬件回归门禁 CLI / MCP 工具**。

它通过官方内置 CLI `lceda-pro` 无头打开真实 `.eprj3` 工程并导出结构化网表，彻底打通三条以往割裂的硬件质量防线：
1. **声明式原理图契约检查（`init` + `check`）**：支持按引脚号（`U1.3`）或**引脚名**（`U1:IO21_SDA`）断言连通性、独立网络隔离与必需端点；可从基准工程一键 `init` 自动抽取，天然忽略无关布局挪动。
2. **固件代码 ↔ 原理图双向对账（`firmware-sync`）**：无需手写任何契约，直接解析嵌入式固件里的引脚定义（ESP-IDF/Arduino C/C++ 头文件 `#define`、`constexpr` 或 STM32CubeMX `.ioc`），与原理图主控真实连线比对，一秒揪出软硬引脚分配冲突与隐蔽短接。
3. **原理图 ↔ PCB 网表贯通校验（`pcb-sync`）**：单次会话同时导出原理图与 PCB 真实 `JLCEDA` 网表，逐位号逐焊盘核对封装遗漏、孤立器件及“忘了更新到 PCB”导致的焊盘网络不一致。

同时内置 **零依赖标准 stdio MCP Server（`mcp`）**、违例时**编辑器画布联动高亮聚焦（`--highlight`）**，以及终端、JSON、Markdown、**单文件交互式 HTML（`--format html`）**四种报告输出（零第三方 npm 依赖，零外部大模型 API Key 依赖，开箱可复现）。

## 环境要求

- **Node.js**：`>= 18.0.0`（零第三方 npm 依赖，无需 `npm install`）
- **嘉立创 EDA 专业版桌面客户端**：`V4.1.70` 及以上（已实测 `4.1.126.e878aa07`）
- 若 `lceda-pro` 未加入系统 `PATH`，可通过 `--cli <可执行文件路径>` 或环境变量 `LCEDA_PRO_CLI` 指定

## 快速开始

### 1. 环境探针

```bash
node bin/lceda-contract.mjs doctor --boot
```

### 2. 一键初始化契约 & 执行回归检查

```bash
# 从基准工程一键抽出初始契约（无需手敲引脚号）
node bin/lceda-contract.mjs init \
  --project examples/esp32-i2c-demo/baseline \
  --out my-contract.json

# 执行回归检查（支持 --highlight 在编辑器中自动选中并缩放定位违例器件）
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/case1-layout-moved \
  --contract examples/esp32-i2c-demo/contract.json
```

### 3. 固件引脚定义 ↔ 原理图对账（无需手写契约）

```bash
# 正常固件定义 -> 匹配 U1:IO21_SDA / U1:IO22_SCL，返回退出码 0
node bin/lceda-contract.mjs firmware-sync \
  --project examples/esp32-i2c-demo/case1-layout-moved \
  --firmware examples/esp32-i2c-demo/firmware/board_pins.h \
  --mcu U1

# 错配固件定义 -> 精准定位到头文件行号与原理图引脚，返回退出码 1
node bin/lceda-contract.mjs firmware-sync \
  --project examples/esp32-i2c-demo/case1-layout-moved \
  --firmware examples/esp32-i2c-demo/firmware/board_pins_wrong.h \
  --mcu U1
```

### 4. 原理图 ↔ PCB 网表贯通校验 & 交互式 HTML 报告

```bash
node bin/lceda-contract.mjs pcb-sync \
  --project examples/esp32-i2c-demo/case1-layout-moved \
  --format html \
  --out-report demo/sample-report.html
```

### 5. 作为标准 MCP Server 接入 AI Coding Agent

直接将以下配置加入 Claude Desktop / Cursor / Antigravity / Codex 等 MCP 宿主：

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

暴露 4 个标准 MCP 工具：`lceda_check_contract`、`lceda_init_contract`、`lceda_firmware_sync`、`lceda_pcb_sync`。

### 6. 运行内置单元测试

```bash
node --test test/checker.test.mjs
```

## 退出码约定

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `PASS` | 全部契约 / 软硬对账 / 图板贯通断言通过 |
| `1` | `VIOLATION` | 网表导出成功，但存在契约违例、软硬不一致或图板不一致 |
| `2` | `ERROR` | 参数错误、契约/固件格式错误、CLI 不可用或网表导出/解析失败 |

## 目标验收表与可运行测试案例

`examples/esp32-i2c-demo/` 包含一套由真实 ESP32-S3 (`U1`)、BME280 I²C 传感器 (`U2`)、100nF 去耦电容 (`C1`) 及上拉电阻 (`R1`/`R2`) 构成的 `.eprj3` 示例工程（validate / ERC 0 错误、lint 100/100、DRC 100/100），配套契约 [contract.json](examples/esp32-i2c-demo/contract.json) 与固件样例 [board_pins.h](examples/esp32-i2c-demo/firmware/board_pins.h)：

| 案例 | 测试对象 | 运行命令 | 预期结果与退出码 | 实测状态 |
| --- | --- | --- | --- | --- |
| 基准工程 | `baseline` | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/baseline --contract examples/esp32-i2c-demo/contract.json` | 7/7 断言全部通过，退出码 `0` | 已通过 |
| 案例一：布局调整 | `case1-layout-moved` | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case1-layout-moved --contract examples/esp32-i2c-demo/contract.json` | 忽略无关布局挪动，7/7 通过，退出码 `0` | 已通过 |
| 案例二：引脚接反 | `case2-pins-swapped` | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case2-pins-swapped --contract examples/esp32-i2c-demo/contract.json` | 精准定位 `U2.3 -> I2C_SCL` 与 `U2.4 -> I2C_SDA`，退出码 `1` | 已通过 |
| 案例三：信号短接 | `case3-signals-shorted` | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case3-signals-shorted --contract examples/esp32-i2c-demo/contract.json` | 捕获 `iso-i2c-sda-scl` 违例并定位 `I2C_SDA`，退出码 `1` | 已通过 |
| 案例四：软硬协同对账 | `firmware/board_pins_wrong.h` | `node bin/lceda-contract.mjs firmware-sync --project examples/esp32-i2c-demo/case1-layout-moved --firmware examples/esp32-i2c-demo/firmware/board_pins_wrong.h --mcu U1` | 定位头文件第 5/6 行与原理图 `U1.4`/`U1.3` 错配，退出码 `1` | 已通过 |
| 案例五：图板贯通校验 | `case1-layout-moved` | `node bin/lceda-contract.mjs pcb-sync --project examples/esp32-i2c-demo/case1-layout-moved --format html --out-report demo/sample-report.html` | 原理图 5 器件/14 引脚与 PCB 焊盘网络 100% 一致，退出码 `0` | 已通过 |
| 异常路径 | 不存在的工程目录 | `node bin/lceda-contract.mjs check --project examples/not-exist --contract examples/esp32-i2c-demo/contract.json --json` | 输出 `PROJECT_NOT_FOUND` 结构化错误，退出码 `2` | 已通过 |

## 仓库结构

- `bin/lceda-contract.mjs`：命令行入口（`doctor` / `dump-netlist` / `init` / `check` / `firmware-sync` / `pcb-sync` / `mcp`）
- `src/cli-bridge.mjs`：`lceda-pro` 无头桥接会话管理、双网表导出与编辑器联动高亮（`--highlight`）
- `src/netlist.mjs`：`JLCEDA` 网表标准化，支持引脚号与引脚名双模式寻址
- `src/contract.mjs`：契约文件加载、格式校验与基准网表模板初始化（`init`）
- `src/checker.mjs`：核心连接断言引擎（`connected` / `isolated` / `required`）
- `src/firmware.mjs`：嵌入式固件引脚解析（C/C++ 头文件、STM32CubeMX `.ioc`）与软硬对账引擎
- `src/pcb-sync.mjs`：原理图 ↔ PCB 网表一致性贯通校验引擎
- `src/mcp-server.mjs`：零依赖标准 stdio MCP Server
- `src/reporter.mjs`：终端文本 / Markdown / 单文件交互式 HTML 报告生成器
- `examples/esp32-i2c-demo/`：真实 ESP32 + I²C `.eprj3` 工程、契约与固件样例
- `test/checker.test.mjs`：Node 内置单元测试（10/10 通过）
- [参赛立项草案](参赛立项草案.md) · [技术日志](技术日志.md) · [赛事官方页](https://oshwhub.com/activities/ai-hardware-tool-ecosystem)
