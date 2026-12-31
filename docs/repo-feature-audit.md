# June 2026 repository cleanup

The June 14 inventory covered commands, services and projects that shared this repository. The [2.13.0 release notes](../CHANGELOG.md#2130---2026-06-21) record the decisions shipped on June 21.

- Removed `/pokedex`, `/typechart` and `/rickandmorty`. Kept `/creator`.
- Replaced `/timeout` with the existing `/mute` and `/unmute` commands.
- Moved `dashboard-vercel`, `forums-site`, `recipes-site`, `pokedex-mcp` and `pokedex-mcp-cf` into separate repositories. The worker still serves the [dashboard](../src/dashboard) and handles [recipe imports](../src/recipes).

For the current command list, see the [README](../README.md#commands) or run `/help` in Discord. The [command loader test](../test/commandLoader.test.js) checks which commands the worker registers.
