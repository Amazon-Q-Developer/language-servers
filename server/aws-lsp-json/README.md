## Exports

    ── CreateJsonLanguageServer - a function that creates and returns a new instance of DEXP Language Server
    ── JsonLanguageService - JSON language service. Provides language features like hover, completion, diagnostics and formatting

## Loading schemas

Without a `uriResolver`, the built-in loader fetches only https URLs. It allows the default schema and files in the
default schema's folder. A default URL with no folder (`https://h.example/`) allows every path on its origin.

A `$schema` or `$ref` in a document that points anywhere else is ignored quietly: the document looks like one with no
`$schema`, and no warning is put on it. The reason (the URL and the rule) is written to the console once per default
schema. A real load failure of an allowed URL (404, 500) still shows on the document.

Redirects are not followed (`redirect: 'error'`), so an allowed host that answers with a redirect fails to load. List
the final host instead: `json.schemastore.org` answers 301 to `www.schemastore.org`, so list `www.schemastore.org`.

- `defaultSchemaUri` that is `''` or not https: nothing is loaded. This is the secure default.
- `allowedSchemaHosts` (optional last argument, or a props field): https host names, exact match, no wildcards, default
  port only. Every https URL on those hosts may be loaded. Use it to keep remote `$schema` working with `''` and no
  resolver. Do not list a shared host such as `raw.githubusercontent.com`.
- `uriResolver`: you load every URL yourself; `allowedSchemaHosts` is ignored.
- The JSON Schema meta-schemas draft-04 and draft-07 that `vscode-json-languageservice` ships load with no request,
  under `http` and `https`, with or without the trailing `#`. Draft 2019-09 and 2020-12 are not shipped, so they are
  ignored like any other refused URL (list `json-schema.org` in `allowedSchemaHosts` to fetch them).
