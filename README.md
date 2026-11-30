# dsh-Next-Prompt

Context-aware ghost-text input prediction plugin for **DeepSeek Harness (DSH)** — predicts your next prompt from the assistant's reply, press **Tab** to accept.

DeepSeek Harness 输入框语义预测插件：根据模型上一条回答自动预测你的下一句输入，在输入框内以浅灰色幽灵文字呈现，按 **Tab** 一键补全。

- **npm package**: [`dsh-plugin-next-prompt`](https://www.npmjs.com/package/dsh-plugin-next-prompt)
- **GitHub**: [xxll569/dsh-Next-Prompt](https://github.com/xxll569/dsh-Next-Prompt)

---

## Features / 功能特点

- **Empty-input prediction / 空输入框直接预测**  
  Once the assistant finishes answering, the plugin calls your active default LLM in the background (lowest reasoning effort, low token budget) to predict likely follow-up replies and displays the top suggestion directly inside the composer as grey ghost text with a `Tab` key cap. Press `Tab` (or click the cap) to fill it in.
- **Inline typing continuation / 打字实时续写**  
  As you type, it immediately matches pre-generated replies with zero latency. If you type something else (single line, ≥2 chars), it requests a live continuation after a ~450 ms pause and shows the suffix inline.
- **Non-intrusive & safe fallback / 自动避让与兜底**  
  Automatically hides while a turn is running, for multi-line drafts, for `/` commands, when `@` reference chips are present, or when the caret is not at the end. Falls back to a built-in Chinese/English phrase pool if the model request fails.
- **Clean host integration / 无冲突融入宿主界面**  
  Temporarily hides the default placeholder while showing an empty-draft suggestion so text never overlaps and the cursor remains visible.

---

## Installation / 安装方式

### From npm (Recommended) / 从 npm 安装（推荐）

In **DeepSeek Harness**:

1. Open **Plugins** → **Add plugin** (插件 → 添加插件).
2. Enter the npm package name:
   ```text
   dsh-plugin-next-prompt
   ```
3. Install and enable the bundle. Restart DSH Desktop if prompted so the Host route activates.

### From local directory / 本地目录安装

```bash
git clone https://github.com/xxll569/dsh-Next-Prompt.git
```

In **DeepSeek Harness**, open **Plugins** → **Add plugin** and select the cloned `dsh-Next-Prompt` folder.

---

## How It Works / 工作原理

- **Host (`index.js`)**: Registers an authenticated `POST /api/input-prediction/suggest` route via `ctx.connection.fetch.register`. Uses `ctx.llm` with the current default model (`agentDefaultModel`), lowest reasoning effort, `maxTokens: 120`, `temperature: 0.3`, a 12 s timeout, and an in-memory LRU cache keyed by the assistant's last answer.
- **Client (`client.js`)**: Mounts into the `conversation.input.overlay` slot, reads the draft via `useInput` and the last settled assistant answer via `useChat`, and inserts accepted completions via `inputActions.setDraft` / `inputActions.insertText`.

---

## Privacy & Cost / 隐私与消耗说明

- This plugin sends the tail of the assistant's last reply (up to 1,500 chars) and, when mid-sentence, your current single-line draft (up to 200 chars) to **your own configured default LLM in DSH** — nothing is sent to any third-party server.
- Each prediction consumes a small number of tokens. Turning off or removing the plugin immediately stops all extra model requests.

---

## License

[Apache-2.0](./LICENSE)