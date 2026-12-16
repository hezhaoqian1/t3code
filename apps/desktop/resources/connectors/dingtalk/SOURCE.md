# DingTalk connector resources

The bundled `dingtalk-*` Skills are copied unchanged from the `multi` layout of
`dws-skills.zip` in the npm package `dingtalk-workspace-cli@1.0.72`.

- Source: `https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli`
- License: Apache-2.0 (see LICENSE and NOTICE in this folder)

The `dws` binary is not committed: `scripts/stage-dingtalk-cli.ts` verifies the
matching platform archive against the package's checksums.txt and stages it into
the desktop package (or `apps/desktop/.connectors` for development).

To bump: change the version in apps/desktop/package.json, run `pnpm install`, then
`node scripts/stage-dingtalk-cli.ts --update-skills`.
