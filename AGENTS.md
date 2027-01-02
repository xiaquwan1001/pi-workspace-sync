# pi-workspace-sync

离线同步对象，宿主运行态只读；实时控制由 pi-hub 负责。配置、布局和[验证命令](README.md#验证)见 README，合并语义见[设计说明](docs/pi-workspace-sync-design.md)。

仓内不保留 `package-lock.json`。提交按路径暂存，不用 `git add -A`。本机路径和远端地址由[硬编码检查](scripts/check-hardcode.mjs)覆盖。
