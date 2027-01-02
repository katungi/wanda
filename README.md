<p align="center">
  <img src="port/assets/icon.png" alt="" width="112">
</p>

<h1 align="center">Wanda</h1>

<p align="center">
  A light, native code editor with the coding agent you already pay for.
</p>

<p align="center">
  <a href="#agents">Agents</a>
  &nbsp;·&nbsp;
  <a href="#build">Build</a>
  &nbsp;·&nbsp;
  <a href="#status">Status</a>
  &nbsp;·&nbsp;
  <a href="#credits">Credits</a>
</p>

![Wanda with a file open and a chat beside it](port/assets/wanda-dark.png)

Wanda puts a Cursor-like chat next to a fast editor, and leaves the choice of agent to you. Sign in with your Claude, ChatGPT or Cursor plan, or bring your own keys. Wanda has no account, no subscription of its own and no telemetry.

It is built on [RSCode](https://github.com/rokartur/rscode), a port of VS Code to Rust and [GPUI](https://www.gpui.rs). There is no Electron, and VS Code extensions, settings and shortcuts still work.

## What you get

- **Chat in the side bar.** Streaming replies, tool calls and diffs you can open, plans, images, `@` files, slash commands, and a history for each folder.
- **You approve what runs.** When an agent asks for permission, the question appears in the chat with the exact command or edit.
- **Undo for edits.** Every file an agent edits is listed with its line counts, and you can review or undo the changes. Undo does not cover files changed by a shell command.
- **Add code with <kbd>⌘L</kbd>** (<kbd>Ctrl+L</kbd> on Linux and Windows). The selection goes to the chat.
- **Wanda Dark, Wanda Light and Wanda Icons** are the defaults.

| Pick an agent the first time you open Wanda | Wanda Light |
| --- | --- |
| ![The first screen, listing the agents found on this computer](port/assets/wanda-onboarding.png) | ![Wanda in the light theme](port/assets/wanda-light.png) |

## Agents

Wanda talks to agents over the [Agent Client Protocol](https://agentclientprotocol.com). It finds the ones on your computer and uses the sign-in they already have.

| Agent | Works with | Tested |
| --- | --- | --- |
| Claude Code | Claude Pro, Max, Team or API | Yes |
| Codex | ChatGPT Plus, Pro, Business or API | Yes |
| OpenCode | Any provider, your own keys | Yes |
| Cursor | Cursor Pro or Business | Not yet |
| Gemini CLI | Google account or API key | Not yet |
| GitHub Copilot | Copilot Pro or Business | Not yet |
| Qwen Code | Qwen account or API key | Not yet |
| Goose | Any provider, your own keys | Not yet |

Claude Code and Codex need a small adapter. Wanda downloads a pinned version the first time you use one of them, so that first chat needs a network connection.

The models you can choose come from the agent you have installed, so an old version lacks the newest ones. Wanda asks npm or Homebrew for the latest version and offers the update in the model menu. Set `wanda.checkAgentUpdates` to `false` to turn that off.

Any other agent that speaks the protocol works too. Add it to your settings:

```json
"wanda.customAgents": {
  "My Agent": { "command": "my-agent", "args": ["acp"] }
}
```

## Build

There are no downloads yet, so you build Wanda from source. So far it has been built and run on Apple silicon Macs only.

You need stable Rust, [cargo-gc](https://cargo-gc.leostera.dev) 0.2.0, [Bun](https://bun.sh) 1.4.5, Node.js 24 and [Zig](https://ziglang.org) 0.17. From the root of this repository:

```sh
./dev setup   # once: gets and compiles VS Code's source, and installs cargo-gc
./dev         # builds what changed and runs Wanda
```

`./dev` makes a debug build, which is quick to rebuild but slower to use; `./dev release` makes the fast one. Both keep their settings in `~/.wanda-dev`, apart from an installed Wanda. `./dev fresh` starts as on the first launch, and `./dev help` lists the rest.

`./dev app` makes `native/target/Wanda.app`. Without a Developer ID certificate the app is signed for your own computer only, and macOS warns anyone else who opens it.

The chat, onboarding and agent code is in [extensions/builtin/wanda-agent](extensions/builtin/wanda-agent), which `build-exthost` bundles into its `dist` folder. After a change, run `./dev` again, or keep `./dev watch` open and restart Wanda with `./dev start`. `bun run lint` checks the code and its types, and `bun run test` runs its tests; both need Node.js. [ARCHITECTURE.md](ARCHITECTURE.md) and [CONTRIBUTING.md](CONTRIBUTING.md) come from RSCode and describe the rest of the editor.

## Status

Wanda is an early preview.

- Linux and Windows packages have not been built or tested.
- There is no automatic update.
- Tab completion and inline edit (<kbd>⌘K</kbd>) are not there yet.
- Some parts of VS Code are left out or incomplete. The [compatibility ledger](port/ledger.md) lists them.

## Credits

Wanda is a fork of [RSCode](https://github.com/rokartur/rscode) by Artur Rok, who did the hard work of porting the editor. If Wanda is useful to you, consider [sponsoring RSCode](https://github.com/sponsors/rokartur).

Wanda Icons are based on [Catppuccin Icons](https://github.com/catppuccin/vscode-icons), under the MIT License.

## License

[Apache-2.0](LICENSE.txt). RSCode is derived from Visual Studio Code by Microsoft, whose MIT notice is kept in [NOTICE.txt](NOTICE.txt).

<sub>Not affiliated with RSCode, Microsoft, Anthropic, OpenAI or Cursor. Visual Studio Code is a trademark of Microsoft.</sub>
