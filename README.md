<p align="center">
  <img src="assets/melo-icon.png" width="96" alt="Melo icon">
</p>

<h1 align="center">Melo</h1>
<p align="center"><strong>One workspace for your models, projects, and memory.</strong></p>

Melo is a local-first AI workspace for macOS, iPhone, and Android. Connect Claude, OpenAI, OpenRouter, or a compatible local model, organize work into projects, and keep useful context across conversations.

Use it to research, write, code, and work with images and documents. Customize Agents for different tasks, let them collaborate, and follow their progress in a neural workspace. Conversations, saved knowledge, and memory are stored locally, with optional workspace sync; model requests use the connection you choose.

## What you can do

- **Choose your models.** Connect Claude, OpenAI, OpenRouter, other supported APIs, or local models, and choose a model for each conversation.
- **Keep work together.** Organize conversations, instructions, and reference documents by project, with generated results kept separately from your knowledge library.
- **Build on past work.** Recall relevant history, share project memory, and save personal preferences for future conversations.
- **Work with Agents.** Give each Agent its own instructions, model, and capabilities. Delegate tasks or bring a team together for research, implementation, and review.
- **Use tools and media.** Work with files, commands, web research, MCP tools, and reusable skills on desktop. Use supported image, document, and voice features across devices.
- **See what is happening.** Follow execution steps, elapsed time, sources, and results, then revisit saved activity later.

## Compatibility

Melo connects to existing model and tool ecosystems, so you can choose the services that fit your work.

| Connection | Available setup |
| --- | --- |
| **Anthropic / Claude** | Anthropic Messages API with an API key. |
| **OpenAI** | OpenAI API and supported Codex OAuth connections. |
| **OpenRouter** | API key or supported browser authorization. |
| **Other providers** | Compatible API endpoints, with presets for DeepSeek, Gemini, Kimi, Qwen, and Doubao. |
| **Local and custom models** | Endpoints using a supported Chat Completions or Anthropic Messages protocol. |
| **Tools** | MCP servers and reusable skills, controlled by Agent capabilities and approvals. |

Model access, tool use, and media features depend on the selected provider, model, and account. Test your connection in Melo; see [model connections](docs/llm-connections.md) for setup details.

## Across your devices

- **macOS:** the full workspace for conversations, projects, memory, files, and tool execution.
- **iPhone:** a native app with its own model connections, conversations, media workflows, and text-based Agent teams. Independent chat works while the Mac is off; workspace synchronization is optional and configured separately.
- **Android (in active development):** a native app with chat, shared context, web search, and phone actions controlled by local permissions. See the [Android build and validation notes](android/README.md).
- **Terminal:** interactive chat, single prompts, history search, and diagnostics.

Melo is actively developed, and the available tools differ by platform. Telegram and Discord integrations are temporarily archived; existing settings and conversation history are preserved.

## Recent updates

**October 21, 2026**

- Android integration with shared Agent behavior and execution records.
- Topic navigation and better handling of long conversations on mobile.
- More accurate completion status and reliable previews of older images.
- Refined desktop settings, permissions, and cross-device consistency.

See the [changelog](CHANGELOG.md) for a brief update history.

## Run from source

You will need macOS 13 or newer, Node.js 22.22.2 or newer (Node.js 24 needs 24.15 or newer), and Xcode Command Line Tools. iPhone development also requires Xcode and device signing. Configure a model connection to start chatting.

```bash
git clone https://github.com/MortredVigoss/Melo.git
cd Melo
npm ci
npm run build
npm run build:desktop
npm run install:desktop
open "$HOME/Applications/Melo.app"
```

The first desktop build may download local embedding assets. Installation replaces `~/Applications/Melo.app` with your build. In Melo, open **System → Models**, add a connection, test it, and activate it.

For the terminal interface:

```bash
node src/index.js doctor
node src/index.js
node src/index.js chat "Summarize the project I am working on."
```

## Your data and permissions

Desktop and CLI data live in `.tmp/melo-home-user/` inside the checkout by default. Set `MELO_HOME` or use `--home` to choose another location. **Preserve this directory when updating:** it holds your conversations, settings, and memory.

Built-in memory retrieval runs locally. When you use a cloud model, the context needed for that request is sent to your configured provider. File and command access follows workspace permissions, Agent capabilities, and approvals. On iPhone, system data and selected files require local permissions; those grants do not transfer between devices.

## Development

The desktop and CLI use a modular Node.js backend; iPhone uses SwiftUI, and Android uses Kotlin and Jetpack Compose. Shared Agent logic keeps execution rules consistent, while each client handles its own model connections and platform tools. Workspace sync is optional.

```bash
npm run test:plan -- --files <changed files>    # preview the checks for your changes
npm test -- --files <changed files>             # run them; CI runs the wide checks on the pull request
npm run test:full   # run the full release gate
```

The full gate includes build, install, and native launch checks. See the [testing workflow](docs/testing-workflow.md) before running it.

- [Backend architecture](docs/backend-architecture.md)
- [Model connections](docs/llm-connections.md)
- [Memory architecture](docs/memory-architecture.md)
- [Image setup](docs/generation-setup.md)
- [iPhone development](ios/README.md)
- [Android development](android/README.md)
- [UI design language](docs/ui-design-language.md)

Found a problem? Open a [GitHub issue](https://github.com/MortredVigoss/Melo/issues) with your platform and steps to reproduce. Remove credentials and private conversations from shared logs. For a security problem, follow the [security policy](SECURITY.md) instead of opening an issue.

## License

Copyright (C) 2026 MortredVigoss

Melo is free software: you can redistribute it and/or modify it under the terms of the GNU Affero General Public License as published by the Free Software Foundation, either version 3 of the License, or (at your option) any later version. It is distributed in the hope that it will be useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the [LICENSE](LICENSE) file for the full text.

Third-party code keeps its own license. The desktop pet's vendored upstream in `desktop-pet/upstream` is MIT-licensed; see [its license](desktop-pet/upstream/LICENSE).
