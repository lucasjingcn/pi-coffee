# 这份技能是 vendored 的（不要手改）

来源：pi-web-ui 仓库 `next/cmd/piwebui/superpowers/`，上游是
[Superpowers v7.0.2](https://github.com/obra/superpowers/tree/22f0b463e7a5e579904dd6211a520321035526f7)（MIT，见 LICENSE）。

为什么要拷一份：pi 的技能发现只认 `~/.agents/skills`、项目 `.pi/skills` 和 settings 里装的包，
Superpowers 是**编译进 pi-web-ui 二进制**的，只在它的临时目录里存在。pi-coffee 的 worker
是另起 pi 进程，拿不到那份，所以这里放一份，用 `--skill <dir>` 显式传给 worker
（同时保留 `--no-skills`，只放这 6 个进去，用户自己的全局技能仍然影响不到 worker）。

升级方式：从 pi-web-ui 重新拷 `skills/`，更新本文件里的版本号，然后跑
`npm run build` 并重启 daemon —— 只改文件不重建不重启不生效。
