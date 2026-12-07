@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动嘉立创 EDA 硬件契约可视化检查台...
node bin\lceda-contract.mjs ui
pause
