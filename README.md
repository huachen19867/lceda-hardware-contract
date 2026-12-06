# 嘉立创 EDA 硬件契约回归检查工具 (`lceda-contract`)

#嘉立创EDA AI生态热身赛

一款面向**嘉立创 EDA 专业版**（V4.1.70+）工具生态的确定性硬件契约测试与回归检查 CLI 工具。它通过官方内置 CLI `lceda-pro` 无头打开真实 `.eprj3` 工程并导出 `JLCEDA` 结构化网表，按随工程版本维护的连接契约自动校验关键引脚连通性、网络隔离与必需端点存在性，输出可追溯到位号与引脚的终端报告与 `--json` 结构化定位结果。

既可用于硬件工程师日常改版回归与 CI 门禁，也可直接作为 AI Agent / MCP 驱动 EDA 改图后的确定性验收层（零外部大模型 API Key 依赖，开箱可复现）。

## 环境要求

- **Node.js**：`>= 18.0.0`（零第三方 npm 依赖，无需 `npm install`）
- **嘉立创 EDA 专业版桌面客户端**：`V4.1.70` 及以上（已实测 `4.1.126.e878aa07`）
- 若 `lceda-pro` 未加入系统 `PATH`，可通过 `--cli <可执行文件路径>` 或环境变量 `LCEDA_PRO_CLI` 指定

## 快速开始

检查本机 CLI 与桥接状态（`--boot` 会在客户端未运行时以隐藏模式拉起后台桥接）：

```bash
node bin/lceda-contract.mjs doctor --boot
```

对真实 `.eprj3` 工程执行硬件契约回归检查：

```bash
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/baseline \
  --contract examples/esp32-i2c-demo/contract.json
```

输出面向 CI 或 AI Coding Agent 消费的结构化 JSON 报告，或生成 Markdown 回归报告：

```bash
node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/case2-pins-swapped \
  --contract examples/esp32-i2c-demo/contract.json \
  --json

node bin/lceda-contract.mjs check \
  --project examples/esp32-i2c-demo/baseline \
  --contract examples/esp32-i2c-demo/contract.json \
  --format markdown --out-report report.md
```

从已验证通过的基准 `.eprj3` 工程一键生成初始契约模板：

```bash
node bin/lceda-contract.mjs init \
  --project examples/esp32-i2c-demo/baseline \
  --out my-contract.json
```

导出标准化网表 JSON（供排查或离线复现）：

```bash
node bin/lceda-contract.mjs dump-netlist \
  --project examples/esp32-i2c-demo/baseline \
  --out netlist.json
```

运行内置单元测试：

```bash
node --test test/checker.test.mjs
```

## 退出码约定

| 退出码 | 状态 | 含义 |
| --- | --- | --- |
| `0` | `PASS` | 全部契约断言通过 / 命令执行成功 |
| `1` | `VIOLATION` | 网表导出成功，但存在一条或多条契约违例 |
| `2` | `ERROR` | 参数错误、契约格式错误、CLI 不可用或网表导出/解析失败 |

## 目标验收表与可运行测试案例

`examples/esp32-i2c-demo/` 包含一套由真实 ESP32-S3 (`U1`)、BME280 I²C 传感器 (`U2`)、100nF 去耦电容 (`C1`) 及上拉电阻 (`R1`/`R2`) 构成的 `.eprj3` 示例工程（validate / ERC 0 错误、lint 100/100、DRC 100/100），共享同一份契约 [contract.json](examples/esp32-i2c-demo/contract.json)：

| 案例 | 工程目录 | 对工程的操作 | 运行命令 | 预期结果与退出码 | 实测状态 |
| --- | --- | --- | --- | --- | --- |
| 基准工程 | `examples/esp32-i2c-demo/baseline` | 初始通过全部契约的原理图 | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/baseline --contract examples/esp32-i2c-demo/contract.json` | 7/7 断言全部通过，退出码 `0` | 已通过 |
| 案例一：布局调整 | `examples/esp32-i2c-demo/case1-layout-moved` | 平移外设 `U2` 坐标并保持原连接 | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case1-layout-moved --contract examples/esp32-i2c-demo/contract.json` | 忽略无关布局挪动，7/7 全部通过，退出码 `0` | 已通过 |
| 案例二：引脚接反 | `examples/esp32-i2c-demo/case2-pins-swapped` | 交换 `U2` 的 SDA(`U2.3`) 与 SCL(`U2.4`) 连接 | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case2-pins-swapped --contract examples/esp32-i2c-demo/contract.json` | 报告精准定位 `U2.3 -> I2C_SCL` 与 `U2.4 -> I2C_SDA` 错接，退出码 `1` | 已通过 |
| 案例三：信号短接 | `examples/esp32-i2c-demo/case3-signals-shorted` | 将 SDA 与 SCL 误接到同一网络 `I2C_SDA` | `node bin/lceda-contract.mjs check --project examples/esp32-i2c-demo/case3-signals-shorted --contract examples/esp32-i2c-demo/contract.json` | 报告指出 `iso-i2c-sda-scl` 独立网络约束失败并定位共同网络 `I2C_SDA`，退出码 `1` | 已通过 |
| 异常路径 | 不存在的工程目录 | 验证环境/数据异常退出码 | `node bin/lceda-contract.mjs check --project examples/not-exist --contract examples/esp32-i2c-demo/contract.json --json` | 输出 `PROJECT_NOT_FOUND` 结构化错误，退出码 `2` | 已通过 |

## 仓库结构

- `bin/lceda-contract.mjs`：命令行入口（`doctor` / `dump-netlist` / `init` / `check`）
- `src/cli-bridge.mjs`：`lceda-pro` 无头桥接会话管理与 `JLCEDA` 网表导出
- `src/netlist.mjs`：`JLCEDA` 网表 JSON 标准化与位号/引脚索引
- `src/contract.mjs`：契约文件加载、格式校验与从基准网表初始化模板（`init`）
- `src/checker.mjs`：核心断言引擎（`connected` / `isolated` / `required`）
- `src/reporter.mjs`：中文终端报告与异常报告格式化
- `examples/esp32-i2c-demo/`：真实 ESP32 + I²C 示例 `.eprj3` 工程与三项验收案例
- `test/checker.test.mjs`：Node 内置单元测试
- [参赛立项草案](参赛立项草案.md) · [技术日志](技术日志.md) · [赛事官方页](https://oshwhub.com/activities/ai-hardware-tool-ecosystem)
