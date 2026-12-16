## Exports

    ── CreateJsonLanguageServer - a function that creates and returns a new instance of DEXP Language Server
    ── JsonLanguageService - JSON language service. Provides language features like hover, completion, diagnostics and formatting

## Loading schemas

Without a `uriResolver`, the built-in loader fetches only https URLs. It allows the default schema and files in the
default schema's folder. A `$schema` or `$ref` in a document that points anywhere else is refused (a warning is logged
once) and redirects are not followed.

- `defaultSchemaUri` that is `''` or not https: nothing is loaded. This is the secure default.
- `allowedSchemaHosts` (optional last argument, or a props field): https host names, exact match, no wildcards, default
  port only. Every https URL on those hosts may be loaded. Use it to keep remote `$schema` working with `''` and no
  resolver. Do not list a shared host such as `raw.githubusercontent.com`.
- `uriResolver`: you load every URL yourself; `allowedSchemaHosts` is ignored.
