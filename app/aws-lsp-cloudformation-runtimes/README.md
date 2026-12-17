# aws-lsp-cloudformation-runtimes

CloudFormation language server runtime.

## Loading schemas

`createJsonSchemaResolver(defaultSchemaUri, allowedSchemaHosts?)` loads only the default schema, files in its folder,
and https URLs on `allowedSchemaHosts` (exact host names). Everything else is refused without a request (the resolver
throws `SchemaUrlNotAllowedError`). The JSON and YAML services answer the library with an empty schema, so every other
check of the schema that named the URL still runs (except after a `$ref` with a `#/...` fragment, which the library
reports as unresolved and then skips that schema's other checks), and show a warning on the document with the code
`SCHEMA_URL_NOT_ALLOWED`; the reason is also written to the console once. A template whose own `$schema` is refused is
not validated against any schema (syntax errors are still shown), because a document's `$schema` replaces the default
schema. A resolver you pass to the JSON or YAML service that throws an error with `code` `SCHEMA_URL_NOT_ALLOWED` gets
the same result: an empty schema and the coded warning, not the library's load error.

- `file:` schemas no longer load. Before, a `$schema` of `file:///...` read a local file; an edited template must not be
  able to do that. A host that needs local schema files passes its own resolver.
- `http:` URLs, other hosts and other repositories on `raw.githubusercontent.com` are refused.
- Redirects are not followed. An allowed host that redirects fails to load; list the final host. This holds in Node only:
  the browser build of request-light uses XMLHttpRequest, which follows redirects.
- The draft-04 and draft-07 JSON Schema meta-schemas load from the JSON library's copy with no request, for JSON
  documents. YAML documents get no meta-schema validation. Draft 2019-09 and 2020-12 are refused.
- An `allowedSchemaHosts` entry is a plain lower-case host name (punycode for a Unicode name), with no port, scheme, path,
  wildcard or trailing dot. An entry in another form does not match.
- The content cache still serves the default schema and its folder. A cached copy of a refused URL is not served.
- Known gap: some unusual URL spellings, relative schema paths and uncommon YAML modeline forms may be refused without
  a warning. They are never fetched.
