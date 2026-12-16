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
- The YAML service has no built-in meta-schemas, so a `$schema` of `json-schema.org` is ignored unless the host is in
  `allowedSchemaHosts`.
