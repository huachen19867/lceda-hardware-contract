---
name: lceda-hardware-contract
description: Deterministic compiler-grade hardware contract gate for LCEDA Pro (.eprj3) projects and paired embedded firmware. Use whenever an AI Agent creates, edits, or reviews LCEDA schematics, PCBs, BOM part numbers, or firmware pin headers so every hardware edit passes exit code 0 before delivery.
---

# LCEDA Hardware Contract Gate (`lceda-contract`)

Use this skill as a **deterministic hardware compiler gate** in AI-assisted hardware development workflows. Never report a circuit or firmware pin change as complete until `lceda-contract` returns **`exitCode === 0` (`PASS`)**.

## Core Workflow (Edit -> Gate -> Self-Repair -> Pass)

1. **Locate, reuse a preset, or initialize the hardware contract**
   - If the project already has a `.yaml` or `.json` hardware contract, use it directly.
   - For common OSHWHUB boards (`ESP32-S3`, `STM32F103`, `RP2040`, `RA6E2`, `3.3V SPI NOR Flash`), start from a ready-to-use template under `presets/` (see `presets/README.md`) and adapt component designators.
   - Otherwise, extract a baseline contract from a verified reference project:
     ```bash
     node bin/lceda-contract.mjs init --project <baseline-project> --out contract.json
     ```
2. **Run the deterministic check (prefer MCP when configured, otherwise CLI)**
   - **MCP tools** (exposed via `node bin/lceda-contract.mjs mcp`):
     - `lceda_check_contract`: topology, `0Ω` low-ohm bridge bypass, voltage-domain & BOM part-number checks, and PCB decoupling distance checks.
     - `lceda_firmware_sync`: cross-checks C/C++ pin headers or STM32CubeMX `.ioc` against the schematic MCU netlist and MCU datasheet pin capabilities.
     - `lceda_pcb_sync`: verifies schematic-to-PCB netlist & footprint consistency.
     - `lceda_init_contract`: generates a baseline contract from an existing `.eprj3` project.
   - **CLI equivalents**:
     ```bash
     node bin/lceda-contract.mjs check --project <project> --contract <contract.yaml> --json
     node bin/lceda-contract.mjs firmware-sync --project <project> --firmware <pins.h> --mcu U1 --json
     node bin/lceda-contract.mjs pcb-sync --project <project> --json
     ```
3. **Interpret the four-state exit code strictly**
   - `0` (`PASS`): all contract rules passed. Safe to deliver.
   - `1` (`VIOLATION`): real hardware/firmware defect detected. Inspect `results[].reason`, `results[].fixHint`, `results[].details`, and `highlightTargets` (`schRefs`, `pcbRefs`, `padIds`), apply the exact fix, and re-run until `0`.
   - `2` (`ERROR`): invalid contract, mismatched board/PCB target, or offline manifest mismatch. Fix the target configuration or contract error; never ignore exit code `2`.
   - `3` (`UNKNOWN`): missing environment, file, or provenance manifest. Resolve the missing dependency before claiming completion.
4. **Optional visual highlight in LCEDA Pro**
   - Append `--highlight` during CLI checks when LCEDA Pro is open locally to focus violating components directly on the schematic or PCB canvas.

## Non-Negotiable Rules for Agents

- Do **not** guess pin numbers or datasheet voltage ratings when `lceda-contract` reports a violation; read the exact `reason`, `actual`, `expected`, and `fixHint` fields from the JSON output.
- Do **not** weaken or delete contract rules to force exit code `0`; fix the underlying schematic, PCB, BOM part, or firmware pin header instead.
- Always run a final verification check after your last edit and include the final `exitCode` and summary counts in your report.
