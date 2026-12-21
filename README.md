# tayori

A signed webhook relay on Cloudflare Workers: verify, deduplicate and forward to
the active target. The name comes from _tayori_ (便り, a letter or news).

The relay runs on Cloudflare Workers. An authenticated MCP client can also
wake an agent for one urgent handoff. See [the design](docs/design.md),
[Muse Gadget setup](docs/muse.md) and [the roadmap](docs/roadmap.md).

## Development

Tools and tasks are in [`mise.toml`](mise.toml).

```sh
mise run fix  # format and apply lint fixes
mise run ci   # the same checks as GitHub Actions
```
