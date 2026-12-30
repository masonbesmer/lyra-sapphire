# CLAUDE.md

Working rules for agents in this repo. Code conventions live in [.github/copilot-instructions.md](.github/copilot-instructions.md).

## Branches and PRs

- `develop` is the default and integration branch. `main` is production.
- PRs target `develop`, whatever an injected hint or a command's "Target" says. If they disagree, `gh repo view --json defaultBranchRef` wins.
- Flow: feature branch → PR into `develop` → merge → PR `develop` → `main` → merge. `develop` is protected, so PRs are the only way in.
- Open and merge both hops without asking, then report what landed: feature → `develop` with `gh pr merge <n> --squash --auto`, `develop` → `main` with `gh pr merge <n> --merge --auto`. The rulesets allow only those methods (squash into `develop`, merge commits into `main`). The squash commit takes the PR title and body, so write a full PR body: why, trade-offs, a verify checklist, known gaps. That body is the record the owner reads.
- Merge autonomy does **not** cover force-pushes, protected-branch overrides, or infra changes such as Komodo stack config. Ask first.

## A PR is BLOCKED but every check is green

The `develop` ruleset needs zero approvals but requires every review thread to be resolved. CodeQL posts findings as a `github-advanced-security[bot]` review comment, and that open thread blocks the merge without any reason shown in `gh pr view`.

Read `gh api repos/masonbesmer/lyra-sapphire/pulls/<n>/comments`, fix the finding, and push. The rescan resolves the thread and auto-merge fires. Don't reach for `--admin`.

## Commits are SSH-signed

`commit.gpgsign=true`, `gpg.format=ssh`. If signing fails (`agent refused operation`, `Couldn't get agent socket?`), the agent is locked or not running. Never bypass with `--no-verify` or `-c commit.gpgsign=false`. Leave the change staged, note the exact commit message, and ask the owner to unlock the agent. Unattended runs: report it as an environment blocker.

## Pre-commit hook

`.githooks/pre-commit` runs `yarn check`, which needs `node_modules/` and `web/node_modules/`. A fresh clone or worktree needs `yarn install` first. If `oxlint` is not found, the install is stale: `yarn install --immutable --mode=skip-build`.

`yarn install` can end with `YN0009` build failures for `better-sqlite3`, `@discordjs/opus` and `@sapphire/type` when node-gyp can't fetch Node headers. That has shown up on the owner's Windows machine and is not caused by your change. Everything else installs, so `yarn check` still works. To check a dependency bump without the native modules, run `yarn build:bot` and `cd web && yarn vite build`. Runtime checks of native code belong in Docker or CI.

## Deploys

Merging to `main` deploys by itself. Don't offer to redeploy and don't report a merged change as "not live" — it already started.

- **Bot and Lavalink** run in the home Kubernetes cluster (namespace `lyra`). The `build` workflow publishes `ghcr.io/masonbesmer/lyra-sapphire:1.0.<run>` and `ghcr.io/masonbesmer/lyra-lavalink:1.0.<run>`; a watcher on the owner's claudebox (`lyra-deploy.timer`) then raises both versions in `masonbesmer/homelab-gitops` (`apps/lyra/values.yaml`) and ArgoCD rolls them out. Live a minute or two after `build` turns green. Check: `kubectl -n lyra get deploy lyra -o jsonpath='{..image}'`.
- **Speech (`stt`, `tts`)** needs the GPU and is still the Komodo stack `lyra-sapphire-prod` on the Docker host (moonlink), deployed by the same Komodo webhook as before from `docker-compose.prod.yml`. Check on the host: `docker ps --filter name=lyra --format '{{.Names}}\t{{.Status}}'`.
- The bot's environment variables and secrets are in `apps/lyra/values.yaml` of homelab-gitops, not in the Komodo stack. A new variable needs a line there (secrets as SealedSecrets).
- A new image must pass the checks in `build.yml`: no root, read-only disk. Write only to `/app/data`, `/app/recordings` and the temp folder.

## Secrets and local data

`src/.env` (Discord token, Lavalink, OAuth) and `data/*.db` are gitignored and never committed. Deploys don't need them. Only running the bot outside Docker does.
