# 嘉立创高频主控与子系统硬件契约预设模板（`presets/`）

面向立创开源广场（OSHWHUB）常见主控与存储子系统的**开箱即用契约模板**。无论是工程师离线回归，还是 AI Agent 在改图后自动校验，都可以直接按位号微调套用，无需从零手写 YAML。所有模板均已纳入 `test/presets.test.mjs` 自动化 Schema 校验。

| 预设模板 | 一句话适用场景 | 核心守卫规则 |
| --- | --- | --- |
| [`esp32-s3-i2c-minimal.yaml`](esp32-s3-i2c-minimal.yaml) | 守住 ESP32-S3 最小系统 3.3V 供电、I2C 防 `0Ω` 暗桥与 5.0 mm 去耦距，防止改图把传感器总线短死或拉偏电容。 | `required` / `connected` / `must_not_reach` / `voltage_domain` / `decoupling_distance` |
| [`stm32f103-swd-uart.yaml`](stm32f103-swd-uart.yaml) | 核对 SWD 调试口与 USART1 TX/RX 防低阻暗桥、区分 3.3V 与 5V 容忍脚耐压域及 5.0 mm 去耦，确保板子回来一次连上烧录器。 | `required` / `must_not_reach` / `voltage_domain` / `decoupling_distance` |
| [`rp2040-qspi-usb.yaml`](rp2040-qspi-usb.yaml) | 卡死 USB D+/D- 差分防短接、QSPI 时钟/片选防 `0Ω` 桥接与 4.0 mm IOVDD 去耦半径，专防 RP2040 认不到 USB 或启动异常。 | `required` / `must_not_reach` / `decoupling_distance` |
| [`ra6e2-core-board.yaml`](ra6e2-core-board.yaml) | 源自真实瑞萨 RA6E2 双面多角度核心板基准，校验 3.3V 耐压域与跨顶底层/旋转焊盘 5.0 mm 去耦距离。 | `required` / `connected` / `voltage_domain` / `decoupling_distance` |
| [`spi-flash-3v3-guard.yaml`](spi-flash-3v3-guard.yaml) | 源自 H610 千器件工业主板真实案例，拦截 3.3V 系统误换 1.8V 同封装 Flash（`W25Q128JW`）烧芯片及 SPI 总线暗桥短路。 | `required` / `must_not_reach` / `voltage_domain` / `decoupling_distance` |

## 快速套用

```bash
# 直接拷贝对应模板并按你的原理图位号（如 U1 / C1 / R1）核对后运行
node bin/lceda-contract.mjs check \
  --project <你的嘉立创工程目录> \
  --contract presets/esp32-s3-i2c-minimal.yaml
```
