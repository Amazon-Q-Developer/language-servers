# aws-lsp-cloudformation-runtimes

CloudFormation language server runtime.

## Loading schemas

`createJsonSchemaResolver(defaultSchemaUri, allowedSchemaHosts?)` loads only the default schema, files in its folder,
and https URLs on `allowedSchemaHosts` (exact host names). Everything else is ignored quietly: the template looks like
one with no `$schema`, and the reason is written to the console once.

- `file:` schemas no longer load. Before, a `$schema` of `file:///...` read a local file; an edited template must not be
  able to do that. A host that needs local schema files passes its own resolver.
- `http:` URLs, other hosts and other repositories on `raw.githubusercontent.com` are refused.
- Redirects are not followed. An allowed host that redirects fails to load; list the final host.
- The content cache still serves the default schema and its folder. A cached copy of a refused URL is not served.
