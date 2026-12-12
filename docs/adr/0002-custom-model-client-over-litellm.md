# ADR 0002: Embedded `ModelGateway` (`ai` SDK Adapters) Over LiteLLM & Raw SSE Parsers

- **Status**: Accepted (Updated v3.0)
- **Date**: 2026-12-11

## Context
Ailora needs reliable streaming, tool calling, structured Zod outputs, prompt caching, error-classified fallbacks, and exact per-run token/cost tracking across OpenAI, Anthropic, Gemini, OpenRouter, and local OpenAI-compatible endpoints—without introducing heavy external proxies.

## Decision
Build a lightweight TypeScript **`ModelGateway`** inside `apps/server/src/llm/` wrapping **`ai` (Vercel AI SDK Core)** and official provider packages (`@ai-sdk/openai`, `@ai-sdk/anthropic`, `@ai-sdk/google`, `@ai-sdk/openai-compatible`). Every call records authoritative usage directly into `model_usage`.

## Rejected Alternatives
- **LiteLLM Proxy**: Introduces a heavyweight Python runtime sidecar and carried severe critical CVE exposure in 2026 (SQLi, command injection, sandbox bypass, SSRF, supply-chain compromise).
- **Hand-rolled Raw `fetch` SSE Parsers**: Reinventing multi-provider tool-call deltas, reasoning chunks, and cache token accounting across vendors is brittle and error-prone.

## Consequences
- Zero external proxy attack surface and minimal memory overhead.
- Battle-tested streaming & structured output parsing across providers while keeping Ailora in 100% control of routing tiers, fallback policies, and `model_usage` billing.
