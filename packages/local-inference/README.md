# @caisson-sh/local-inference

One small interface for turning text into vectors and for getting text from a model, with three versions behind it: a fake one for tests, a model on your own machine, and a hosted model you pay for. For TypeScript apps that want to switch between them without changing their code.

## Install

```sh
npm install @caisson-sh/local-inference
```

Runs on a server (Node or Bun), not in a browser. `@caisson-sh/local-inference/browser` has the fake version and the types. The on-device model also needs version 4 of [@huggingface/transformers](https://www.npmjs.com/package/@huggingface/transformers), which is not installed for you.

## Example

The fake version needs no model and no network:

```ts
import {
  StubInferenceBackend,
  type InferenceBackend,
} from "@caisson-sh/local-inference";

const backend: InferenceBackend = new StubInferenceBackend();

const first = await backend.embed("a red car");
const again = await backend.embed("a red car");
const reply = await backend.complete({ prompt: "Say hello" });

console.log("numbers per vector:", first.length);
console.log(
  "same text, same vector:",
  first.every((n, i) => n === again[i]),
);
console.log("reply comes from:", reply.model);
```

Prints:

```text
numbers per vector: 384
same text, same vector: true
reply comes from: caisson-stub-embed
```

A hosted model. This one needs an OpenRouter key, and it throws unless you list the host:

```ts
import {
  RentedInferenceBackend,
  createEgressGuard,
  createOpenRouterRentedTransport,
  localOnlyPolicy,
} from "@caisson-sh/local-inference";

export function hostedBackend(apiKey: string, tenantId: string) {
  const guard = createEgressGuard(
    localOnlyPolicy([{ host: "openrouter.ai", kind: "rented-backend" }]),
  );
  return new RentedInferenceBackend({
    endpoint: "https://openrouter.ai/api/v1",
    guard,
    transport: createOpenRouterRentedTransport({
      guard,
      apiKey,
      completionModel: "openai/gpt-4o-mini",
      embeddingModel: "qwen/qwen3-embedding-8b",
    }),
    meter: (record) => console.log(record.unit, record.quantity), // Save it instead.
    tenantId,
    feature: "search",
    model: "openrouter",
  });
}
```

## What it gives you

- `InferenceBackend`: the interface. `embed` turns text into a vector (a list of numbers used for search), `complete` returns text.
- `StubInferenceBackend`: the fake version for tests. The same text gives the same vector.
- `OnnxEmbeddingBackend`, `DEFAULT_ONNX_MODEL`: vectors from a small model on your machine. The first call downloads the model.
- `RentedInferenceBackend`: a hosted model. It passes a usage record to your `meter` function before it returns, and the call fails if `meter` throws.
- `createOpenRouterRentedTransport`, `createAzureOpenAIRentedTransport`, `createBedrockRentedTransport`: the connections to three hosts, without their SDKs.
- `createLiveRentedTransport`: a connection to your own server with `/embed` and `/complete`.
- `createEgressGuard`, `localOnlyPolicy`: the host list from [local-privacy](../local-privacy/README.md).

## What it does not do

- The fake vectors have no meaning. Similar texts do not get similar vectors, so do not judge search quality with them.
- `OnnxEmbeddingBackend` makes vectors only. Its `complete` throws. There is no version here that writes text on your machine.
- You must give `OnnxEmbeddingBackend` the SHA-256 of every file the model needs. `DEFAULT_ONNX_MODEL` has none. For it, pin `config.json`, `tokenizer.json`, `tokenizer_config.json` and `onnx/model.onnx`. All of them are checked before the model starts, also from the cache and with `offline: true`.
- Hugging Face sends files from other hosts, and these can change. If loading stops with `egress blocked`, add the host it names to `downloadHosts`, or fill the cache yourself and set `offline: true`.
- Hosted models refuse redirects. A model download follows them only to its own host and those in `downloadHosts`.
- Every accepted reply gets a usage record, also when its vectors have the wrong shape and the call throws. If the host reports no token count, the record says one request, so set a price for requests too.
- It has no retries, streaming, chat history or tool calls.
- The hosted connections wait 10 seconds by default for an answer to start. Reading the answer can take longer. Set `timeoutMs` for slow models.
- Vectors have 384 numbers by default, and another length throws. The Bedrock connection asks for no length unless you set `dimensions`. Set `dim` to the same value.
- It reads no environment variables. You load the keys and pass them in.

## Where it runs

- `@caisson-sh/local-inference`: Node 20.12 or newer, and Bun. It does not work in a browser bundle.
- `@caisson-sh/local-inference/browser`: also browsers. It has `StubInferenceBackend`, the types and two constants.
- Hosted models need an account and a key with that host. The on-device model needs disk space for its cache.

## Status

Version 0.3.0, not released yet. npm has 0.2.2, which may differ from this page. Early software, maintained as time allows. Part of [Caisson](../../README.md). License: [Apache-2.0](LICENSE).
