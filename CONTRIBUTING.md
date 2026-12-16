# Contributing to Limitr

Thanks for helping. Limitr is an engine written in Stof (`src/`), with SDKs that carry it (`typescript/`, `python/`),
skills for agents (`skill/`), and docs at [limitr.dev](https://limitr.dev). This guide covers what's welcome, how to
set up, and what a pull request needs.

## What you can help with

- **The model catalog.** Add a provider or a model, or fix a price. A provider is one file and one import line, and
  the tests check it with nothing to write: see the [catalog guide](src/router/catalog/README.md). Prices go stale
  fast, so corrections are always welcome (link the provider's pricing page).
- **Bugs.** A bug report with the smallest policy that shows it is the most useful thing you can send. A failing test
  is even better.
- **Tests.** Cases for limits near and past their value, resets, grants, caps, holds, and the router's steps, in each
  limit mode.
- **Recipes and examples.** A provider SDK, agent framework, or web framework working under a policy
  (`typescript/recipes`, `python/tests`, `typescript/examples`).
- **Docs, tutorials, and skills.** The tutorials live here (`typescript/tutorial`, `python/tutorial`) and are synced
  to limitr.dev. The skills (`skill/limitr`, `skill/limitr-network`, `typescript/skill/limitr-ts`,
  `python/skill/limitr-py`) are what coding agents read, so a wrong or missing line there matters.
- **SDK parity.** A feature in one SDK belongs in the other, with the same names (camelCase in TypeScript, snake_case
  in Python).

For something bigger (a new policy section, an engine change, a new SDK language), open an issue first so we can agree
on the shape before you build it. Questions are welcome on [Discord](https://discord.gg/AUyAUnxAZJ).

A bug in Stof itself (the language and runtime Limitr is written in) goes to
[Stof](https://github.com/dev-formata-io/stof).

## Set up

You need the [stof CLI](https://github.com/dev-formata-io/stof-cli) at the version CI uses (`STOF_CLI` in
`.github/workflows/ci.yml`), Node 22 or newer, and Python 3.9 or newer.

For editing `.stof` files, install the [Stof extension for VS Code](https://marketplace.visualstudio.com/items?itemName=Formata.stof)
(`Formata.stof`): highlighting, errors as you type, go to definition, hover docs, and completion. Everything past
highlighting comes from the language server in the stof CLI, so install the CLI first.

```bash
stof test                  # the engine, Network, and Router tests (in Stof)
stof test --leaks          # the same, checking nothing is left behind

stof run project.stof      # compiles the engine and modules into both SDKs (after any change in src/)

cd typescript && npm ci && npm run build
cd recipes/router && npm ci && npm test      # each folder in typescript/recipes has its own tests

pip install build pytest && python -m build python
pip install python/dist/*.whl
cd python/tests && python -m pytest -q
```

## A pull request

- **Tests.** Each test fails when the behavior it names breaks: break the code and watch it fail before you add it.
  Put a case in the file that already tests that area before adding a file. Anything that reads a limit is tested
  under each mode (hard, soft, observe), near and past the limit, and checks the bill, not only that the call ran.
- **Changelog.** An entry in `CHANGELOG.md` under the next version, written for someone using Limitr.
- **Generated files.** Don't edit them by hand: `typescript/limitr.ts` and `python/limitr/*.bstf` come from
  `stof run project.stof`, and the skill copies in `plugin/skills` and `typescript/skill/limitr*` come from
  `npm run skills` and `npm run plugin` in `typescript`. Change the source, then regenerate.
- **Skills and docs.** A change to what a policy can do goes in the skills too. Say in the pull request if it needs a
  page on limitr.dev.
- **Style.** Stof follows the Stof skill (library calls are `Lib::func(..)`), and policies follow the `limitr` skill.
  Comments and docs say what something does and why, plainly. Files keep their line endings (most are LF).
- **Versions.** Leave them alone: a release sets every version at once (`.github/check-versions.sh` checks them).

CI runs the Stof tests (with and without `--leaks`), every TypeScript recipe, and the Python tests on each push and
pull request.

## License

Limitr is Apache 2.0. By sending a contribution you agree it's licensed the same way (see [LICENSE](LICENSE)).
Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
