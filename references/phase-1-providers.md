# Phase 1: Providers and chat

## Provider types
| Type | Covers | User supplies |
|---|---|---|
| OpenAI | OpenAI | key, model |
| OpenAI-compatible | OpenRouter, Groq, DeepSeek, Ollama, LM Studio, llama.cpp | base URL, key (optional), model |
| Anthropic | Anthropic and compatible gateways | base URL, key, model |
| Google | Gemini | key, model |
| Custom HTTP | Media and unusual APIs | URL, auth header, request and response mapping |

"Any API" means any API matching one of these. State that in the UI.

## Tasks
1. Use the Vercel AI SDK behind your own `Provider` interface: `listModels`, `stream`, `capabilities`.
2. Add-provider screen with presets, custom headers and a "Test connection" button that checks streaming and tool calling.
3. Capability flags per model (tools, vision, context length), editable by the user because compatible endpoints vary.
4. Chat: streaming, stop, retry, edit, attachments, markdown and code blocks, per-chat model switch.
5. Token usage, and estimated cost only where the user has set prices.
6. Errors: show provider status and message; back off on 429; never print headers.
7. Warn before sending a key over plain HTTP to a non-local address.

## Acceptance
- OpenAI, Anthropic, one custom base URL and Ollama all stream and can be cancelled.
