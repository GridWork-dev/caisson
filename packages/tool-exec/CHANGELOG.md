# Changelog of @caisson-sh/tool-exec

## 0.5.0 (not released yet)

- A command stopped by the time limit counted as successful if it ended with 0. It is now a failure.
- An approval is tied to the real folder the command will run in. Before, a link could be pointed elsewhere after the approval. What to do: ask again for approvals that are still open when you update, and show `cwd` to the person who approves. The folder must exist on the machine that calls `propose`.
- Breaking: Duplicate command names now throw at configuration time. The last policy for a name previously won silently. Give each command a unique name.

Earlier versions: see the changelog inside the package on npm.
