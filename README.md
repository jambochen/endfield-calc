# Endfield Calc

[Open the calculator](https://JamboChen.github.io/endfield-calc) · [中文](README_zh.md) · [Discord](https://discord.gg/6V7CupPwb6)

Choose your production targets and available raw materials in *Arknights: Endfield*. The calculator works out item flows, building counts and power use, even when recipes feed back into each other. Hover over a table row to trace its inputs, or switch between recipe totals and individual facilities in the dependency tree.

![Tracing inputs in the table](img/table-hover-demo.gif)
![Recipe and facility views](img/tree-comparison.gif)

## Run locally

From the project directory, run `pnpm install` and `pnpm dev`.

For Docker, set the host port in [compose.yaml](compose.yaml). To build locally, replace `image:` with `build: .` and run `docker compose up -d --build`. To publish an image from your fork, run **Actions → Docker Build and Push → Run workflow**, set the Compose image to your published GHCR image, and run `docker compose up -d`.

[Contributing](CONTRIBUTING.md) · [MIT license](LICENSE). Unofficial fan project.
