# Limitr

Limitr is an embedded policy engine for usage, seats, and credits: an engine written in Stof (`src/spec`), with
optional modules (`src/network`, `src/router`), SDKs that embed it (`typescript/`: `@formata/limitr` on npm;
`python/`: `limitr` on PyPI; more languages to come), and skills for agents. Limitr Cloud (a separate service) pushes policy changes to
running SDKs. Most drift happens across these pieces, so this file lists what moves together.

## Ground rules

- **Don't commit or push.** CJ reviews and commits.
- **Stof code follows the Stof skill** (the `stof` skill, from `@formata/stof`), Ex. library calls are always
  `Lib::func(..)`. Policy semantics follow the `limitr` skill (`skill/limitr`).
- **Every test is meaningful**: it fails when the behavior it names breaks. If something isn't right, leave it out.
- **Plain, specific writing** in docs, skills, comments, and the changelog.
- Files keep their line endings (most are LF; check a neighbor before writing a new one).

## Generated, never edited by hand

| File | From | How |
| --- | --- | --- |
| `typescript/limitr.ts` | the engine and each module, as `bstz` in base64 | `stof run project.stof` |
| `python/limitr/engine.bstf`, `network.bstf`, `router.bstf` | the same (`bstz` inside; Stof reads it as `bstf`) | `stof run project.stof` |
| `plugin/skills/*`, `typescript/skill/limitr*` | `skill/limitr`, `skill/limitr-network`, `typescript/skill/limitr-ts`, `python/skill/limitr-py`, and the Stof skill from `@formata/stof` | `npm run skills` and `npm run plugin` in `typescript` |
| `typescript/README.md` | the root README | `npm run readme` in `typescript` |

Regenerate after any change to `src/` (the SDKs carry the compiled engine), and after any skill change.

## The version, everywhere

The engine's `ver version` in `src/spec/limitr.stof` is the version. A release sets the same one in: `pkg.stof`,
`typescript/package.json` (and its lock file), `typescript/main.ts` (`LIMITR_SDK_VERSION`), `python/pyproject.toml`,
`python/limitr/__init__.py` (`__version__`), `python/limitr/engine.py` (`SDK_VERSION`),
`plugin/.claude-plugin/plugin.json`, and a `## <version>` section in `CHANGELOG.md`.
`.github/check-versions.sh` checks all of them, in CI on every push and again before a release. The release notes
get the `stof add` line for `limitr.pkg` from `release.yml`, with the version filled in. The engine version also shows in the skills' `policy.md` and the
Cloud test (`python/tests/test_cloud.py`).

## Stof, the dependency

Limitr runs on Stof, so a Stof release usually means a Limitr pass. Stof releases are slow, so they shift left (see
Stof's AGENTS.md): when Limitr works around Stof, the workaround says so in a comment naming the Stof fix that would
remove it, and the fix goes on the list for the next Stof release (the Router doc's "For the next Stof pass").
After a release, remove the workarounds it fixed. Then:

- `@formata/stof` in `typescript/package.json` (then `npm install`), and `stof` in `python/pyproject.toml`.
- `STOF_CLI` (the stof-cli installer URL) in `.github/workflows/ci.yml` and `release.yml`: the same version in both,
  matching the CLI built on that Stof.
- The Stof skill bundled in the plugin comes from `@formata/stof`: `npm run plugin` after updating it.
- Then `stof run project.stof` and every test below.

## Tests

One place for each kind of test, so a change gets a test where one already lives (add a case to an existing file
before adding a file):

- **The engine and modules, in Stof** (`stof test` and `stof test --leaks` at the root): every rule a policy, the
  Network, or the Router decides. `src/tests` (the engine), `src/network/tests`, and `src/router/tests`
  (`router.stof`: hooks, pricing, events, streams; `catalog.stof`: walks every catalog provider and model, so a new
  provider or model file is tested without a new test; `modes.stof`: each step under hard, soft, and observe limits).
- **Every limit mode.** Limitr controls, bills, or both, by each limit's mode, so anything that reads a limit (an
  engine function, a router step, a hook) follows it: hard caps and refuses, soft never does and bills what's past
  the limit as overage, observe only meters, and caps apply in all three. Test a change under each mode, near and
  past the limit, and check the bill (`meter-overage`'s `overage_price`), not just that the call ran.
- **Each SDK** tests its own surface: the API calling into the engine, and handing requests to and from provider
  SDKs. TypeScript: `npm run build` in `typescript`, then each recipe's tests (`npm ci && npm test` in
  `typescript/recipes/*`; CI runs every recipe folder; a new recipe needs its `package-lock.json` committed).
  Python: build the wheel, then `python -m pytest -q` in `python/tests`.
- **The router through provider SDKs** is one file per SDK with the same tests by the same names:
  `typescript/recipes/router/test.mjs` and `python/tests/test_router.py`. A stand-in API on the machine speaks each
  provider format, and the provider walk covers every catalog provider through its SDK (Anthropic's for `anthropic`,
  OpenAI's for `openai` and `openai_chat`, Gemini's REST requests for `gemini`). Something an SDK does that the
  other doesn't (Ex. Python's async client) is tested only there.

A test fails when the behavior it names breaks; check that it does (break the code, see it fail) before adding it.

## The model catalog

`src/router/catalog` has one file per provider, imported in its `mod.stof`. A provider's file is the only place its
details live: its `adapter` (the AI package adapter that speaks its API), `url`, `hosts` (where its key may go, and
which requests are priced as it), `key` (the secret's name), and `models` with prices in USD per million tokens, each
checked against the provider's `source` on the date in `checked`. Adding a provider is a file and an import line;
adding a model or changing a price is a few lines (an announced change goes in the model's `changes`, from its date).
The SDKs read the catalog from the module (`router.catalog()`), and never keep provider details of their own.
`src/router/catalog/README.md` is the guide for contributors (a template, and what the tests check).

## Every change

- **CHANGELOG.md**: an entry for the next version, written for someone using Limitr.
- **Skills**: a change to what a policy can do goes in `skill/limitr` (and `skill/limitr-network` for the Network);
  a change to an SDK's API goes in `typescript/skill/limitr-ts` and `python/skill/limitr-py`. Then regenerate.
- **Docs**: limitr-site documents Limitr (its tutorial is synced from `typescript/tutorial` and `python/tutorial`;
  see its AGENTS.md). A change people use usually needs a page there too.
- **Both SDKs**: a feature in one SDK is planned for the other, with the same names (camelCase in TypeScript,
  snake_case in Python).
- **Cloud**: Limitr Cloud loads policies and modules into SDKs and injects Stof functions. A change to a policy's
  shape (Ex. a new section like `policy.router`) needs to load, validate, and take updates
  (`#[limitr_valid]`, `#[limitr_policy_updated('part')]`, and the part in `Limitr.keep_module_parts`), the way
  `src/network` does.

## Layout

- `src/spec/`: the engine (policy, plans, credits, entitlements, meters, events). `src/tests/`: its tests.
- `src/network/`: Limitr Network (vouchers between services). `src/router/`: Limitr Router (model calls under a
  policy's `router` section, with the model catalog in `src/router/catalog`).
- `typescript/`, `python/`: the SDKs, their tutorials, recipes, and skills. `skill/`: the policy and Network skills.
- `project.stof`: compiles the engine and modules for the SDKs. `pkg.stof`: the Stof package (`stof add`).
