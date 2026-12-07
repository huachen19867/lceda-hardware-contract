# 一键实机交互演示脚本（适用于 OBS / Win+Alt+R 实机录屏）
# 用法：powershell -ExecutionPolicy Bypass -File demo\run-live-demo.ps1
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

Write-Host "`n============================================================" -ForegroundColor Cyan
Write-Host "  嘉立创 EDA 硬件契约回归检查工具 (lceda-contract) 实机演示" -ForegroundColor Cyan
Write-Host "  #嘉立创EDA AI生态热身赛" -ForegroundColor Yellow
Write-Host "============================================================`n" -ForegroundColor Cyan

function Run-DemoStep($title, $compareNote, $cmdArgs) {
  Write-Host "`n>>> [$title]" -ForegroundColor Cyan
  Write-Host "    对比说明: $compareNote" -ForegroundColor DarkGray
  Write-Host "    执行命令: node bin/lceda-contract.mjs $($cmdArgs -join ' ')" -ForegroundColor Blue
  Start-Sleep -Milliseconds 900
  & node bin/lceda-contract.mjs @cmdArgs
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    Write-Host "    --> 判决结果: PASS (退出码 $code)" -ForegroundColor Green
  } elseif ($code -eq 1) {
    Write-Host "    --> 判决结果: VIOLATION 精准拦截 (退出码 $code)" -ForegroundColor Red
  } else {
    Write-Host "    --> 判决结果: ERROR/UNKNOWN 拒签保护 (退出码 $code)" -ForegroundColor Yellow
  }
  Start-Sleep -Seconds 2
}

Run-DemoStep "场景 1：正常基准工程体检" `
  "先对正常板卡跑一遍全量基线体检（连线 + 拓扑 + 耐压 + PCB 物理去耦距离）" `
  @("check", "--project", "examples/esp32-i2c-demo/baseline", "--contract", "examples/esp32-i2c-demo/contract-advanced.yaml")

Run-DemoStep "场景 2：0Ω 跳线隐蔽短路 + 嘉立创画布自动高亮定位" `
  "传统只看网名以为 SDA/SCL 隔离；本工具穿透 0Ω 元件揪出 R99 并在编辑器中自动选中缩放聚焦" `
  @("check", "--project", "examples/esp32-i2c-demo/case5-zero-ohm-bridge", "--contract", "examples/esp32-i2c-demo/contract-advanced.yaml", "--highlight")

Run-DemoStep "场景 3：PCB 去耦电容移远 15.96mm 物理拦截" `
  "传统原理图/网表对比 0 差异会误放行；本工具直读底层 .epcb2 焊盘坐标算出 15.96mm > 5mm 立即拦停" `
  @("check", "--project", "examples/esp32-i2c-demo/case6-decoupling-far", "--contract", "examples/esp32-i2c-demo/contract-advanced.yaml")

Run-DemoStep "场景 4：固件代码与原理图同时写错 GPIO22（专治 AI 幻觉）" `
  "传统字面比对两边都是 GPIO22 会误判一致；本工具内置芯片手册模型识破 ESP32-S3 无此引脚" `
  @("firmware-sync", "--project", "examples/esp32-i2c-demo/case4-illegal-gpio22", "--firmware", "examples/esp32-i2c-demo/firmware/board_pins_s3_gpio22.h", "--mcu", "U1")

$ra6e2 = Resolve-Path "..\.references\easyeda-viewer\samples\RA6E2-eprj3" -ErrorAction SilentlyContinue
if ($ra6e2) {
  Run-DemoStep "场景 5：真实多板工程 RA6E2（防跨板错配 + 7/7 通过）" `
    "先故意指定错误板卡 PCB3 演示拦截，再锁定 Schematic1 + PCB1 全绿通过" `
    @("check", "--project", $ra6e2.Path, "--contract", "examples/real-boards/ra6e2-subsystem.yaml")
}

$h610 = Resolve-Path "..\.references\easyeda-viewer\samples\H610-eprj3" -ErrorAction SilentlyContinue
if ($h610) {
  Run-DemoStep "场景 6：1060 器件工业主板 H610（6529 焊盘全量解析）" `
    "1060 颗器件真实电脑主板，6/6 子系统契约秒级验收" `
    @("check", "--project", $h610.Path, "--contract", "examples/real-boards/h610-subsystem.yaml")
}

Write-Host "`n>>> [收尾：运行 149 条自动化回归测试]" -ForegroundColor Cyan
& node --test test/*.test.mjs
