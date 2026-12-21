# Keyrings: one secret for every provider key

A keyring is all of your app's provider keys (Anthropic, OpenAI, a search API, ...) sealed into one line of text,
each pinned to the hosts it may go to. An unlock key, kept somewhere else, opens it inside the engine. Neither one
gives a key by itself, your code and your policy never read a key, and each key is only ever sent to its own hosts.

It works the same in the open-source engine and with Limitr Cloud. The only difference is where the unlock key comes
from: your own secret manager, or Limitr Cloud over the engine's live connection (which can take it back in about a
second).

Keyrings are built on [Stof's keyrings](https://stof.dev/libs/keyring-library) (Stof 0.14.9): post-quantum
[age](https://age-encryption.org) encryption (hybrid ML-KEM-768 and X25519).

## The three pieces

| Piece | Looks like | Where it lives | Secret? |
| --- | --- | --- | --- |
| Provider keys | `sk-ant-...`, `sk-proj-...` | Typed once on your machine when you seal. Not saved. | Yes |
| Keyring | `stof-keyring-1:...` (about 0.7KB, plus about 2KB per unlock key) | With your app: an env var, a config file, even the repo | Useless without an unlock key |
| Unlock key | `AGE-SECRET-KEY-PQ-1...` (77 characters) | Your secret manager, or Limitr Cloud | Yes, but opens nothing without the keyring |

Each unlock key has a public half (`age1pq1...`, about 2KB) that seals keyrings and can't open anything.

## Open source

Install the [stof CLI](https://github.com/dev-formata-io/stof-cli) (0.17.9 or later), then on your own machine:

```bash
stof keyring unlock -n 2 > unlock.keys      # two unlock keys (one plus a spare); public halves in unlock.pub
stof keyring seal --to unlock.pub --key anthropic=api.anthropic.com --key openai=api.openai.com -o keyring.txt
stof keyring check keyring.txt --unlock unlock.keys   # the names and hosts, never the keys
```

`seal` asks for each key in a hidden prompt (or reads one per line from stdin, or `--keys-file` takes JSON). Name each
key for its provider in the router's catalog (`anthropic`, `openai`, `gemini`, `groq`, ...) and the router uses it for
that provider.

Put one unlock key in your secret manager as `LIMITR_UNLOCK`, keep the spare offline, and deploy the keyring as
`LIMITR_KEYRING`. Then:

```ts
const limitr = await Limitr.new(policy);
await limitr.keyring(process.env.LIMITR_KEYRING!, process.env.LIMITR_UNLOCK!);   // ['anthropic', 'openai']

const router = await limitr.router();   // no keys option: the keyring's are used
```

```python
limitr = Limitr(policy)
limitr.keyring(os.environ['LIMITR_KEYRING'], os.environ['LIMITR_UNLOCK'])   # ['anthropic', 'openai']

router = limitr.router()
```

An unlock key that doesn't open the keyring is an error, so a bad deploy fails at startup, not on the first call.

## With Limitr Cloud

Limitr Cloud keeps the unlock keys, so your servers hold only the keyring and your Cloud token:

1. In Limitr Cloud, Developers > Keyring makes two unlock keys and shows their public halves (`unlock.pub`).
2. Seal on your machine with `stof keyring seal --to unlock.pub ...`. The provider keys never reach Cloud.
3. Deploy the keyring as `LIMITR_KEYRING`, next to `LIMITR_TOKEN`.

```ts
const limitr = await Limitr.cloud({ token: process.env.LIMITR_TOKEN!, keyring: process.env.LIMITR_KEYRING });
const router = await limitr.router();
```

```python
limitr = Limitr.cloud(os.environ['LIMITR_TOKEN'], keyring=os.environ.get('LIMITR_KEYRING'))
router = limitr.router()
```

When the engine connects, it tells Cloud it has a keyring (`keyring` in its hello's `accepts`), and Cloud sends the
unlock keys in a `keyring-unlock` record, again whenever they change. The engine keeps them in memory only and opens
the keyring with them. When you revoke an unlock key in Cloud and the keyring no longer opens, the engine removes its
keys right away and emits `keyring-locked`; calls that need one fail with a `LimitrRouterError` of kind `auth` that
says the key is locked. A Cloud engine can also be given its keyring later: `await limitr.keyring(keyring)` with no
unlock key asks Cloud for them.

Cloud sends unlock keys only to engines connected with a secret token. Browser engines (client tokens) never get
them, and neither does the policy, its versions, or the Analyst.

## Who holds what

| | Provider keys | Keyring | Unlock key |
| --- | --- | --- | --- |
| Your machine | Typed once, not saved | Makes it | Public halves only |
| App server, open source | In memory | Env or config | Secret manager |
| App server, with Cloud | In memory | Env or config | In memory, from Cloud |
| Limitr Cloud | Never | Never | Encrypted |
| Browser engines, the policy | Never | Never | Never |

## When something changes

| What happened | Open source | With Limitr Cloud |
| --- | --- | --- |
| Add or change a provider key | Seal again, redeploy `LIMITR_KEYRING` | The same. Cloud isn't involved. |
| The keyring leaked (Ex. committed) | Nothing opens it without an unlock key. Seal again to be safe. | The same. |
| Rotate the unlock key | Switch `LIMITR_UNLOCK` to the spare, make a new spare, and seal to both | Rotate in Cloud: engines switch to the spare live. Seal to the new pair when convenient. |
| Stop all model spend now | Remove `LIMITR_UNLOCK` and restart | Revoke the unlock keys: engines drop the keys in about a second |
| A server was compromised | Rotate the keys at each provider, then seal again | The same |

A compromised server had both pieces in memory, like any key it used, so rotate the provider keys. A keyring is never
worse than one env var per provider, and it's one secret to manage instead of many.

## Reference

| TypeScript | Python | |
| --- | --- | --- |
| `await limitr.keyring(keyring, unlock?)` | `limitr.keyring(keyring, unlock=None)` | Open it (unlock: one key or a list). Returns the key names. |
| `Limitr.cloud({ token, keyring })` | `Limitr.cloud(token, keyring=...)` | Cloud's unlock keys open it |
| `limitr.keyringNames()` | `limitr.keyring_names()` | The names open now |
| `limitr.keyringLocked(name)` | `limitr.keyring_locked(name)` | Why a key that was open is locked |
| `limitr.hasKeyring()` | `limitr.has_keyring()` | |
| `await limitr.removeKeyring()` | `limitr.remove_keyring()` | Remove it and its keys |

Events (with `addHandler` / `add_handler`): `keyring-opened` (`names`, all open now) when it gives new keys, and
`keyring-locked` (`names`, `reason`) when keys that were open are locked.

- **The router:** a key named for a catalog provider is that provider's key, on that provider's hosts. A router's own
  `keys` option wins over the keyring's key with the same name, so you can move one provider at a time.
- **The policy:** any key is `Keyring::secret(name)` (the same as `Http::secret(name)`) in policy code, Ex.
  `Http::fetch(url, bearer = Keyring::secret('search'))`. On an open-source engine, let the policy reach that host with
  `limitr.doc.allowHttp([...])`.
- **Hosts are sealed in.** A key goes only to the hosts it was sealed with, whatever the router's `hosts` say. To send
  it somewhere new (Ex. a proxy), seal again.
- **Opening one never runs code.** A keyring's contents are read as data only.
