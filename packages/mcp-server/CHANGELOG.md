# Changelog of @caisson-sh/mcp-server

## 2.0.0 (not released yet)

- The HTTP transport reads the `Authorization` header with a prefix check instead of a regular
  expression. The same headers are accepted and rejected as before.
- Fix the `create-caisson` and `caisson` commands and the local design-system discovery server doing
  nothing on Node versions without `import.meta.main` (before 22.18, and 24.0 to 24.1): they exited 0
  with no output. `@caisson-sh/kernel/node` now exports `isMainModule`, which these entries use to
  tell that they were started directly.
- Refuse settings whose default lane does not exist, check the arguments of `check_usage`, and repeat nothing of the caller in any error.
- `write_forge_config` and `validate_setup` now refuse settings whose `defaultLane` names no configured lane.
- `validate_setup` checks Bedrock's `apiSecretEnv`, and generated `.env.example` files include it.
- The guided setup now works for `azure-openai`, `local`, `ollama` and `bedrock`: `propose_ai_config` accepts `apiVersion`, `region`, `apiSecretEnv` and `allowPrivateBaseUrl`, and the `setup_ai_config` prompt names what each of these providers needs. Before, an Azure lane could not be proposed, a `local` or `ollama` lane came out without its address, and the second half of a Bedrock key was not mentioned.
- `check_usage` validates its input against `doctorUsageSchema` and returns a 400 `ValidationError` instead of a 500 error on wrong arguments.
- Version 1.0.1 on npm still repeats a wrong name or property, to the same caller only, in errors of `describe_component`, `describe_pro_component`, `run_start`, `run_status`, the `compliance_evidence_walkthrough` prompt and the discovery server. Fixed here: these errors have a fixed text.
- An error the MCP SDK writes itself, before a handler of this package runs, no longer reaches the client in the SDK's words: it named arguments, values and paths of the request. It has a fixed text now, over stdio and over HTTP, and in the discovery server. The HTTP answers to a wrong `Host`, `Origin` or `Mcp-Protocol-Version` header no longer repeat the header.
- Require `@modelcontextprotocol/sdk` 1.32 or newer, which fixes published security advisories.

What to do:

- Set `defaultLane` to one of your lanes in settings passed to `write_forge_config` and `validate_setup`.
- Set the Bedrock `apiSecretEnv` environment variable before calling `validate_setup`.
- If your code read `details.framework` of the compliance prompt's error, read `details.field`: it says which argument is wrong.
- If a variable name is refused, rename it or split it with an underscore: `OPENAI_APIKEYPRODUCTION2` instead of `OPENAIAPIKEYPRODUCTION2`. A name with 20 or more letters and digits in a row, at least one of them a digit, counts as a key. Version 1.0.1 does the same.
- Update `@caisson-sh/ai-config` to 0.4.0.

## 1.0.1

Security release. Please update. Your calls stay as they are.

### Fixed

- With the `coach` option, `write_forge_config` took any text as the name of an environment variable. A real key pasted there was written into `forge.config.json` and `.env.example`, and the second file is made to be committed. Affected: servers that pass the `coach` option. What to do: update, then look into both files. If a real key ever stood in a committed file, replace it at its provider. Deleting the line is not enough, because the key stays in the git history.

  Text that looks like a key is now refused, in every field, and no error of the `coach` tools repeats what was typed. The check is a help, not a guarantee. It knows common key forms only, so look through both files before you commit them.

- Names that every object has, such as `constructor` or `__proto__`, were accepted as lanes and written to the file, or the lane was lost without a word. They are now refused as lane names and as the default lane. As names of variables they were reported as set. Now they are reported as set only if they are.
- In `createMcpServer`, errors about an unknown tool, resource, prompt or module repeated the name that was sent. So did errors of `describe_module`, `generate` and the prompts about an unknown property. They now have a fixed text. If your code read `details.module` of `generate` or `integrate_module`, read `details.field` instead: it says which argument is wrong.
- The `setup_ai_config` prompt now accepts only the providers that `ai-config` knows. Before, another name led to an error three steps later.

This version also uses the fixed `@caisson-sh/kernel`. Update together with the other `@caisson-sh` packages, so that only one version of the kernel is installed.

Earlier versions: see the changelog inside the package on npm.
