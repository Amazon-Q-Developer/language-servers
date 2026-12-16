## Exports

    ── CreateJsonLanguageServer - a function that creates and returns a new instance of DEXP Language Server
    ── JsonLanguageService - JSON language service. Provides language features like hover, completion, diagnostics and formatting

## Loading schemas

Without a `uriResolver`, the built-in loader fetches only https URLs. It allows the default schema and any https file
under the default schema's folder, subfolders included. A default at the root of its site (`https://h.example/schema.json`
or `https://h.example/`) allows every path on that site.

A URL that is not allowed is not loaded and is answered with an empty schema, with no warning on the document. The
reason (the URL and the rule) is written to the console once per default schema. An empty schema is not the same as no
`$schema`:

- A document whose own `$schema` is refused is not validated at all (no errors, completion or hover). The library
  lets a document's `$schema` replace the default schema, so it does not fall back to the default.
- A `$ref` to another file, inside a schema that did load, that is refused: the library reports that `$ref` as
  unresolved at the start of the document and skips the rest of that schema's checks.

A real load failure of an allowed URL (404, 500, a redirect) is shown on the document.

Redirects are not followed (`redirect: 'error'`), so an allowed URL that answers with a redirect fails to load. Listing
the host that redirects does not help. Write the final URL in `$schema` or `defaultSchemaUri` and list that host:
`json.schemastore.org` answers 301 to `www.schemastore.org`, so use the `www.schemastore.org` URL.

- `defaultSchemaUri` that is `''` or not https: the default is not loaded and no other URL is allowed, except the hosts in
  `allowedSchemaHosts` and the built-in meta-schemas below.
- `allowedSchemaHosts` (optional last argument, or a props field): https host names, exact match, no wildcards, default
  port only. Write each entry as a plain lower-case host name (punycode for a Unicode name), with no port, scheme, path,
  wildcard or trailing dot. An entry that cannot match is logged once and ignored. Every https URL on those hosts may be loaded. Use it to keep remote `$schema` working with `''` and no
  resolver. Do not list a shared host such as `raw.githubusercontent.com`.
- `uriResolver`: you load every URL yourself; `allowedSchemaHosts` is ignored.
- Without a `uriResolver`, the JSON Schema meta-schemas draft-04 and draft-07 that `vscode-json-languageservice` ships
  load with no request, under `http` and `https`, with or without the trailing `#`. With a `uriResolver`, the https forms
  go to your resolver; only the plain `http` forms with `#` are served by the library itself. Draft 2019-09 and 2020-12
  are not shipped and are refused like any other URL. Listing `json-schema.org` in `allowedSchemaHosts` does not give
  working validation for them with this library version: their relative `$ref`s are not resolved.
