# Endfield Calc

[使用计算器](https://JamboChen.github.io/endfield-calc) · [English](README.md) · [Discord](https://discord.gg/6V7CupPwb6)

选好《明日方舟：终末地》的生产目标和可用原料，就能算出物料流量、设施数量和耗电量。可以同时规划多个目标，也可以计算有循环配方的生产链。把鼠标移到表格中的某一行，就能看到它的上游原料。依赖树可以按配方汇总，也可以展开查看单台设施。

![在表格中追踪上游原料](img/table-hover-demo.gif)
![配方与设施视图](img/tree-comparison.gif)

## 本地运行

在项目目录运行 `pnpm install` 和 `pnpm dev`。

使用 Docker 时，先在 [compose.yaml](compose.yaml) 中设置主机端口。本地构建请将 `image:` 替换为 `build: .`，然后运行 `docker compose up -d --build`。要从自己的 fork 发布镜像，请在 **Actions → Docker Build and Push → Run workflow** 启动构建。发布后，把 Compose 里的镜像地址改成对应的 GHCR 地址，再运行 `docker compose up -d`。

[贡献指南](CONTRIBUTING.md) · [MIT 许可证](LICENSE)。本项目为玩家自制工具。
