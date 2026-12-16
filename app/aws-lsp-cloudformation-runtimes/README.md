# aws-lsp-cloudformation-runtimes

CloudFormation language server runtime.

## Loading schemas

`createJsonSchemaResolver(defaultSchemaUri, allowedSchemaHosts?)` loads only the default schema, files in its folder,
and https URLs on `allowedSchemaHosts` (exact host names). Everything else is answered with an empty schema and no
warning on the document; the reason is written to the console once. A template whose own `$schema` is refused is not
validated at all, because a document's `$schema` replaces the default schema.

- `file:` schemas no longer load. Before, a `$schema` of `file:///...` read a local file; an edited template must not be
  able to do that. A host that needs local schema files passes its own resolver.
- `http:` URLs, other hosts and other repositories on `raw.githubusercontent.com` are refused.
- Redirects are not followed. This holds in Node only: the browser build of request-light uses XMLHttpRequest, which follows redirects.
- The draft-04 and draft-07 JSON Schema meta-schemas load from the JSON library's copy with no request. Draft 2019-09 and
  2020-12 are refused.
- `allowedSchemaHosts` entries must be plain lower-case host names (see the JSON README); an entry that cannot match is logged once. An allowed host that redirects fails to load; list the final host.
- The content cache still serves the default schema and its folder. A cached copy of a refused URL is not served.
