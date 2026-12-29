# @caisson-sh/ai-config

Checks your app's AI settings and tells you which provider and model a named use ("chat", "summaries") should go to, so changing a model is an edit to settings and not to code. It makes no model calls. [ai-kit](../ai-kit/README.md) does that with these settings.

## Install

```sh
npm install @caisson-sh/ai-config
```

## Example

```ts
import { parseAiSettings, resolveProvider } from "@caisson-sh/ai-config";

// A lane is a name you choose for one use of a model.
const settings = parseAiSettings({
  defaultLane: "chat",
  lanes: {
    chat: {
      provider: "openai",
      model: "gpt-4o-mini",
      apiKeyEnv: "OPENAI_API_KEY",
    },
    summaries: {
      provider: "groq",
      model: "my-model",
      apiKeyEnv: "GROQ_API_KEY",
    },
  },
});

console.log(resolveProvider(settings).model);
console.log(resolveProvider(settings, "summaries").provider);

try {
  resolveProvider(settings, "translate");
} catch (error) {
  console.log((error as Error).message);
}

try {
  parseAiSettings({
    defaultLane: "chat",
    lanes: { chat: { provider: "openai", model: "gpt-4o-mini" } },
  });
} catch {
  console.log("rejected: the lane does not name its key");
}
```

Prints:

```text
gpt-4o-mini
groq
AI lane not configured: translate
rejected: the lane does not name its key
```

## What it gives you

- `parseAiSettings`: checks a settings object and returns it typed. It throws `ValidationError` on an unknown provider, an unknown field or a missing required field.
- `resolveProvider`: returns the settings of one lane, or of the default lane if you name none. It throws `NotFoundError` if the lane does not exist. Both errors come from [kernel](../kernel/README.md).
- `AiSettings`, `ProviderConfig`: the types of the whole object and of one lane.

A lane has a `provider`, a `model` and, for most lanes, `apiKeyEnv`: the name of the environment variable that holds the key. Provider names are `openai`, `anthropic`, `google`, `openrouter`, `bedrock`, `azure-openai`, `groq`, `mistral`, `together`, `ollama` and `local`. Optional fields are `baseUrl`, `region`, `apiVersion` and `apiSecretEnv`.

`azure-openai` also needs `baseUrl` and `apiVersion`. `bedrock` may leave out `apiKeyEnv`. With `keySource: "tenant"`, each tenant (one customer's data) brings its own key, and the lane must not name `apiKeyEnv`.

## What it does not do

- It does not read a settings file. Load your JSON or object yourself and pass it in.
- It has no list of models. Any text that is not empty passes as `model`, so a misspelled or retired model fails only when you call the provider.
- It does not read keys or check that the environment variable is set. It only carries the name.
- It does not notice a key pasted into `apiKeyEnv` by mistake. Any text passes.
- `parseAiSettings` refuses a `defaultLane` that is not one of your lanes. `resolveProvider` throws `NotFoundError` for any other unknown name.
- It asks for `apiKeyEnv` on `ollama` and `local` lanes too, even if your server needs no key. It does not ask for their `baseUrl`, but ai-kit throws without one.
- It does not check where a `baseUrl` points. ai-kit does. It accepts only public `https` addresses, unless a `local` or `ollama` lane sets `allowPrivateBaseUrl: true`.

## Where it runs

- `@caisson-sh/ai-config`: Node, Bun and browsers. There is one entry. It needs no service and no peer dependency.

## Status

Version 0.4.0, not released yet. npm has 0.3.12, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
