# @dsshap/pi-concise

**Pi Concise** — appends a short system prompt to every agent turn: be concise, avoid jargon, prefer KISS / single happy paths, answer questions directly, and ask clarifying questions only when ambiguity demands it.

## Install

```bash
pi install npm:@dsshap/pi-concise
```

Or as part of the monorepo:

```bash
pi install git:github.com/dsshap/pi-packages
```

Try without installing:

```bash
cd packages/pi-concise
pi -e .
```

## What it does

On every `before_agent_start` event, appends the following to the session system prompt:

> Be concise in your response, avoid using jargon where possible. Adhere to KISS principles with minimal code indirection. Single happy paths are preferred over code that has lots of optionality. When asked a question, answer it, avoid immediately doing work. When there is too much ambiguity ask clarifying questions, avoid over-asking.

No commands, no tools, no configuration — just the prompt.

## License

MIT. See [LICENSE](./LICENSE).
