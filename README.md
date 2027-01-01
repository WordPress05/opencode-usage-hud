# opencode-usage-hud

Live per-turn token usage, cost, speed and TTFT for **OpenCode Desktop**, shown in the composer, under each reply, and in a side panel.

![Usage panel](docs/usage-panel.png)

## Features

- **Composer pill (always visible)** — the **cumulative session token total** pill (input + output + reasoning + cache read + cache write). The optional current/last-turn pill (elapsed time, streaming output estimate, live TPS, input/output/cost) is off by default.
- **Click the pill** — popover with the full current/last turn breakdown, session total, and a button to open the panel.
- **Under every assistant reply** (`session.message.footer`) — one compact persistent line mirroring OpenCode's native reply footer (**model · variant · duration · tok/s**) without needing to hover. Detailed turn metrics live in the usage panel and popover.
- **Usage panel** (`/usage` or the command palette) — live turn overview, per-step details, session totals, and **subagents listed separately** (never merged into the turn totals).
- **Completion toast** — one-line summary when a turn ends (can be disabled).

## Requirements

- OpenCode Desktop with GUI plugin contract `1.22` or newer (tested on OpenCode Desktop `2.6.6`, macOS).
- The GUI plugin API is experimental and may change between OpenCode releases.

## Install

### From a local checkout

```sh
git clone https://github.com/WordPress05/opencode-usage-hud.git
ln -s "$(pwd)/opencode-usage-hud/gui" ~/.config/opencode/plugins/usage-hud
```

Then open **Settings › Extensions › Plugins**, enable **Usage HUD** (the first launch asks for your approval; the plugin requests no privileged capabilities), and restart or reload if needed.

For a one-off launch without installing:

```sh
opencode-desktop --plugin-dir /path/to/opencode-usage-hud/gui
```

### From GitHub (after publishing)

```sh
opencode plugin add github:WordPress05/opencode-usage-hud
```

## Usage

| Where | What |
| --- | --- |
| Composer pill | `Session total 1.24M` by default; set `turnPill: true` to also show `Running 12.4s · out ~640 · 42.5 t/s` while running and `Last turn 12.8s · in 18.2K · out 639 · $0.012` when idle |
| Pill popover | Click a pill for the full breakdown and **Open usage panel** |
| Timeline footer | Persistent native-style meta line (`Model · Variant · duration · tok/s`) |
| Usage panel | `/usage`, the command palette entry **Usage: open panel**, or the pill popover button |
| Toast | Turn summary when the turn ends |

### Options

Add an object entry to `plugins` in `~/.config/opencode/opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "opencode-usage-hud",
      "options": {
        "toast": true,    // show the completion toast (default true)
        "pill": true,     // show the session-total pill (default true)
        "turnPill": false, // also show the live/last-turn pill (default false)
      },
    },
  ],
}
```

For the local symlink install, `"package": "./plugins/usage-hud"` also works.

## Metric definitions

- **Turn** — one user prompt and every assistant step until the execution ends, including multi-step tool calls. Auxiliary calls (`title`, `compaction`, `generate`) are not included.
- **Input / Output / Reasoning / Cache read / Cache write** — provider-reported counts from each step. Exact totals are taken when a step ends.
- **Output + reasoning** — the `out` figure in the pill and panel. Reasoning is shown separately in the panel.
- **Live estimate** — while a step streams, output tokens are estimated from streamed characters (`~` prefix). It is replaced by the provider's exact count when the step ends.
- **TTFT** — first step's `first-token` time minus the step's start.
- **TPS** — `(output + reasoning) / decode time`, where decode time is the sum over steps of `completed - firstToken` (or `now - firstToken` for the in-flight step).
- **Cache hit** — `cache.read / (input + cache.read + cache.write)`.
- **Subagents** — child sessions are tracked separately and listed in the panel's **Subagents** section. They are **not** included in the current turn's totals.
- **Session total** — cumulative tokens for this conversation, taken from OpenCode's `session.usage.updated` events and the session resource (`/api/session/<id>`). It sums input + output + reasoning + cache read + cache write across all turns, and **excludes subagent sessions**.

## Cost

OpenCode Desktop records per-step cost in USD, and that recorded value is what the plugin shows. The Desktop plugin API does not expose per-token prices, so the plugin does not estimate prices or ship a price table.

| Recorded cost | Model `paid` flag | Shown as |
| --- | --- | --- |
| `> 0` | any | `$0.012` (recorded) |
| `0` | `false` | `free` / `免费` |
| `0` | `true` or unknown | `—` (not billed / no price) |

Session cost in the panel comes from OpenCode and includes subagent sessions, as labelled there.

## Limitations

- GUI only: Desktop app and web client; there is no TUI part for `opencode` in the terminal. When the plugin is loaded remotely (web client against a server), it tracks only its own server's sessions.
- Live output tokens are estimates until the step ends.
- The GUI plugin API is experimental; verify on your OpenCode Desktop version.

## Development

```sh
npm install
npm run typecheck   # tsc against @opencode/plugin/gui-experimental types
npm test            # node --test on the pure usage/format/pricing logic
```

Offscreen check with OpenCode Desktop:

```sh
/Applications/OpenCode.app/Contents/MacOS/OpenCode \
  --plugin-dir "$(pwd)/gui" \
  --plugin-index \
  --snap /tmp/usage-hud.png --at 2 --size 1400x900
```

Project layout:

```
gui/
  plugin.toml      Desktop manifest (contract 1.22)
  init.ts          window half: events, contributions, UI
  usage.ts         pure event reducer + turn summary
  format.ts        formatting helpers
  pricing.ts       recorded / free / unknown cost rules
  locales/         en, zh
tests/             node:test suites
```

## 中文说明

OpenCode Desktop 用量插件：输入框上方有两个常驻胶囊——第一个实时显示本轮耗时、流式输出估算和速度（空闲时显示上一轮输入/输出/费用）；第二个显示**当前对话累计 Token**（输入+输出+思考+缓存读+缓存写，不含子代理）。任务进行中每秒刷新，步骤结束后替换为精确 token；点击胶囊查看明细；每条回复下方常驻一行用量；侧边「用量」面板展示本轮、分步、会话累计（含累计 Token 明细），**子代理单独列出，不并入本轮合计**；轮次结束可选弹出 toast。

- 安装：把 `gui` 目录软链到 `~/.config/opencode/plugins/usage-hud`，然后在 **Settings › Extensions › Plugins** 启用；或 `opencode-desktop --plugin-dir ./gui`。
- 费用：只显示 OpenCode 记录的成本；记录为 0 时，免费模型显示「免费」，其余显示「—」，不做估算、不带价目表。
- 限制：仅图形界面（桌面应用与网页客户端），终端 TUI 无对应实现；网页客户端远程加载时仅跟踪本服务器的会话；流式期间输出 token 为估算值；GUI 插件 API 仍属实验性。

## License

MIT
