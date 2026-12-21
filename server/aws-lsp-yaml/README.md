## Exports

    ── CreateYamlLanguageServer - a function that creates and returns a new instance of DEXP Language Server
    ── YamlLanguageService - YAML language service. Provides language features like hover, completion, diagnostics and formatting

## Temporary Patch for yaml-language-server Dependency

In the current state of this package, we need to apply a temporary patch to the yaml-language-server dependency.

The script applies 2 patches:
- `patches/markdown`: adds hover setting to enable/disable Title and Source from hover tooltip. [PR](https://github.com/redhat-developer/yaml-language-server/pull/892)
- `patches/unsafe-eval`: adds skipSchemaValidation settings to enable/disable json schema validation. [PR draft](https://github.com/redhat-developer/yaml-language-server/pull/965).


The patch file is applied during the installation process using the `postinstall` script in the `package.json` file. This script runs the `patchYamlPackage.js` script, which searches path to the `yaml-language-server` package and applies the patches once.

### Note: This is a temporary solution, and we plan to remove the custom patching once the yaml-language-server package is updated. The features from PRs above should be merged to yaml-language-server package. After features are merged we need to update the version and enable skipSchemaValidation setting.

## Loading schemas

Without a `uriResolver`, the built-in loader fetches only https URLs. It allows the default schema and any https file
under the default schema's folder, subfolders included. A default at the root of its site (`https://h.example/schema.json`
or `https://h.example/`) allows every path on that site.

A URL that is not allowed is not loaded and makes no request. The service answers the library with an empty schema
and adds one warning to the document's diagnostics for each refused URL that the document's own schema chain reached:
severity warning, `code` `SCHEMA_URL_NOT_ALLOWED`, `source` `aws-lsp-schema`, a message that names the URL (`SCHEMA_URL_NOT_ALLOWED: <url> is
not allowed by this server's schema rules, so the schema was not loaded.`), at the start of the document. `SchemaUrlNotAllowedError.code` and the exported constant
`SCHEMA_URL_NOT_ALLOWED` in `@aws/lsp-core` carry the same code for a host that writes its own resolver. The reason (the URL and
the rule) is also written to the console once per default schema.

- A document whose own `$schema` is refused is not validated against any schema (syntax errors are still shown). The
  library lets a document's `$schema` replace the default schema, so it does not fall back to the default.
- A `$ref` to another file, inside a schema that did load, that is refused: every other check of that schema still runs,
  as before, and the warning is added. The exception is a refused `$ref` with a `#/...` fragment: the library reports
  it as unresolved and skips the rest of that schema's checks, as it did before this warning existed. The warning is
  added there too.
- A host `uriResolver` that throws an error with `code` `SCHEMA_URL_NOT_ALLOWED` (such as `SchemaUrlNotAllowedError`)
  is treated like a built-in refusal: an empty schema and the coded warning, not the library's load error. Any other
  error from a host `uriResolver` is still shown as the library's load error.
- A document only gets the warning for a refused URL that its own schema chain reaches, not for one reached by another
  document's schema.
- Known gap: some unusual URL spellings, relative schema paths and uncommon YAML modeline forms may be refused without
  a warning. They are never fetched.
- A same-document `$ref` (`#/definitions/...`) and the default schema and its folder are not affected. The YAML service
  has no built-in meta-schemas, so a draft-04 or draft-07 `$schema` shows the warning too.
- A default schema that is not an https URL is a host setting the user cannot change: it writes one error to the
  console for the host developer, and no document shows a warning for it.

A real load failure of an allowed URL (404, 500, a redirect) is shown on the document.

Redirects are not followed (`redirect: 'error'`), so an allowed URL that answers with a redirect fails to load. Listing
the host that redirects does not help. Write the final URL in `$schema` or `defaultSchemaUri` and list that host:
`json.schemastore.org` answers 301 to `www.schemastore.org`, so use the `www.schemastore.org` URL.

- `defaultSchemaUri` that is `''` or not https: the default is not loaded and no other URL is allowed, except the hosts in
  `allowedSchemaHosts`.
- `allowedSchemaHosts` (optional last argument, or a props field): https host names, exact match, no wildcards, default
  port only. Write each entry as a plain lower-case host name (punycode for a Unicode name), with no port, scheme, path,
  wildcard or trailing dot. An entry in another form does not match. Every https URL on those hosts may be loaded. Use it to keep
  remote `$schema` working with `''` and no resolver. Do not list a shared host such as `raw.githubusercontent.com`.
- `uriResolver`: you load every URL yourself; `allowedSchemaHosts` is ignored.
- The YAML service has no built-in meta-schemas, so a `$schema` of `json-schema.org` is refused unless that host is in
  `allowedSchemaHosts`.
