# Changelog of @caisson-sh/local-inference

## 0.3.0 (not released yet)

- The on-device model could load files that nobody had checked. Every file now needs its checksum under its path in the model, such as `onnx/model.onnx`, and `config.json` needs one too. Files from the cache are checked again. What to do: list every file the model needs, for the default model too: `config.json`, `tokenizer.json`, `tokenizer_config.json` and `onnx/model.onnx`. The old form with only `model.onnx` throws.
- Model downloads follow redirects only to the model's host and to `downloadHosts`, at most five. What to do: if you use a mirror that redirects, add its hosts.
- The time limit of a download covers the whole file. The default is 120 seconds. It was 30 seconds for the first answer.
- Hosted models refuse redirects, which could have carried your key and the text to another host. A path in the base address is kept.
- A reply that was paid for but could not be used left no usage record. It now leaves one. A reply without a token count is recorded as one request. What to do: set a price for requests too.
- Trailing slashes on a configured base URL are trimmed in linear time. This covers the base URLs of the OpenRouter and Azure OpenAI connections.

Earlier versions: see the changelog inside the package on npm.
