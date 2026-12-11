# The model catalog

What the router knows about each provider: how to reach it, and what its models cost. One file per provider, imported
in [`mod.stof`](mod.stof), which also documents every field. A policy's `router.catalog` has the same shape and goes
over this one, so most changes don't need a release (see [Without a change here](#without-a-change-here)).

## Add a model or fix a price

Edit the provider's file: add the model under `models`, or change its `prices` (USD per million tokens), and set
`checked` to today's date. A price that changes on an announced date goes in the model's `changes` (`{ from:
'2027-01-01', prices: { ... } }`), so the old price holds until then.

## Add a provider

1. Copy the template below to `<provider>.stof` (lowercase, the name calls use: `'<provider>/<model>'`).
2. Fill in where it is (`url`, `hosts`), which adapter speaks its API, its key's name, where its prices come from
   (`source`), when you checked them (`checked`), and its models.
3. Import it in `mod.stof`: `import './<provider>' as self.providers.<provider>;`
4. Run the tests from the repository root:

   ```bash
   stof run project.stof     # rebuilds the module the SDKs carry
   stof test                 # every provider and model is checked and priced
   ```

   `src/router/tests/catalog.stof` walks every provider: each has an adapter the AI package has, a URL, hosts, a key
   name (unless it's free), a source and a date, and each model a label, a context window, and input and output
   prices that make sense, priced on a call the way the provider bills it. The TypeScript and Python router tests
   (`typescript/recipes/router/test.mjs`, `python/tests/test_router.py`) call every provider through its SDK against
   a stand-in API, whole and streamed. A new file is covered by all of them with no test to write.

```stof
/*!
 * <Provider>'s models with published prices: USD per million tokens and limits from its pricing page, checked on
 * `checked`. (Anything a reader should know: how it bills cache, model IDs with a '/', regional prices, ...)
 */

adapter: 'openai_chat'                      // the format it speaks: 'openai_chat', 'openai', 'anthropic', 'gemini', ...
url: 'https://api.example.com/v1'           // its API, up to the path the adapter adds
hosts: ['api.example.com']                  // where its key may go, and which SDK requests are priced as it
key: 'example'                              // the key's name: limitr.router({ keys: { example: '...' } })
source: 'https://example.com/pricing'       // where the prices come from
checked: 'YYYY-MM-DD'                       // when they were checked there

models: {
    'example-1': {
        label: 'Example 1'
        context: 128000                     // the context window, in tokens
        max_output: 16384                   // (optional) the most output a call can ask for
        prices: { input: 1, output: 4, cache_read: 0.1 }
    }
}
```

A provider whose API speaks none of the adapters' formats needs an adapter in the AI package first (Stof's
`official/ai/adapters`: a type extending `AiAdapter` that encodes a request and decodes the answer), or, for one
app, a model of its own (below).

## Without a change here

An app can do all of this in its own policy and setup, with no release:

- **A model or a price the catalog doesn't have** (a new model, a negotiated rate): the policy's `router.catalog`,
  in this shape. It goes over the bundled catalog, so it can also change one model's price.
- **A provider the catalog doesn't have**, in a format an adapter speaks: its entry in the policy's `router.catalog`
  (`adapter`, `hosts`, `key`, `models`), its `url` in the router's `providers` (or the entry), and its key in `keys`.
  A provider SDK pointed at one of its hosts is priced as it.
- **A model of its own** (a local model, a vendor's SDK, a company gateway): a function in the router's
  `providers` that takes the call and gives its events, with its models priced in the policy's `router.catalog`.

The router reference (the limitr skill's `references/router.md`, "Your own models and providers") shows each.
