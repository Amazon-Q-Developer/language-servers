import {
    AwsLanguageService,
    MutuallyExclusiveLanguageService,
    builtInMetaSchema,
    SchemaRefusals,
    UriResolver,
    fetchAllowedSchema,
    reportRefusedDefaultSchema,
} from '@aws/lsp-core/out/base'
import { JSONDocument, LanguageService, getLanguageService } from 'vscode-json-languageservice'
import { CompletionList, Diagnostic, FormattingOptions, Hover, Range } from 'vscode-languageserver'
import { Position, TextDocument, TextEdit } from 'vscode-languageserver-textdocument'

// vscode-json-languageservice resolves a relative `$schema` against the workspace root, not the document's folder.
const JSON_RELATIVE_BASE = 'file:///'

export type JsonLanguageServiceProps = {
    defaultSchemaUri?: string
    /**
     * https host names (exact match, no wildcards) whose files the built-in loader may fetch, in addition to the
     * default schema and its folder. Ignored when `uriResolver` is set. With `defaultSchemaUri` '' and no hosts,
     * every `$schema` URL is refused.
     */
    allowedSchemaHosts?: string[]
    uriResolver?: UriResolver
    allowComments?: boolean
}

/**
 * This is a thin wrapper around the VS Code Json Language Service
 * https://github.com/microsoft/vscode-json-languageservice/
 */
export class JsonLanguageService implements AwsLanguageService {
    private jsonService: LanguageService
    private readonly refusals = new SchemaRefusals()

    constructor(private readonly props: JsonLanguageServiceProps) {
        if (!props.uriResolver) {
            reportRefusedDefaultSchema('@aws/lsp-json', props.defaultSchemaUri, props.allowedSchemaHosts)
        }
        // A refused URL is answered with an empty schema, so the library validates as it does for any schema, and is
        // recorded: doValidation adds the warning for it.
        const resolveUri = this.refusals.wrap(
            props.uriResolver ?? ((url: string) => fetchSchema(url, props.defaultSchemaUri, props.allowedSchemaHosts))
        )

        this.jsonService = getLanguageService({
            schemaRequestService: resolveUri.bind(this),
        })
        const schemas = props.defaultSchemaUri ? [{ fileMatch: ['*'], uri: props.defaultSchemaUri }] : undefined
        this.jsonService.configure({ allowComments: props.allowComments ?? true, schemas })
    }

    public isSupported(document: TextDocument): boolean {
        const languageId = document.languageId
        // placeholder-test-json comes from the sample Visual Studio Client (Extension) in the repo
        // see client/visualStudio/IdesLspPoc/ContentDefinitions/JsonContentType.cs
        return languageId === 'json' || languageId === 'placeholder-test-json'
    }

    public async doValidation(textDocument: TextDocument): Promise<Diagnostic[]> {
        const jsonDocument = this.parse(textDocument)

        const diagnostics = await this.jsonService.doValidation(textDocument, jsonDocument)
        // The library replaces the default schema with the document's own `$schema`, so that is where the chain starts.
        const documentSchema =
            jsonDocument.root?.type === 'object'
                ? jsonDocument.root.properties.find(p => p.keyNode.value === '$schema')?.valueNode
                : undefined
        const rootUrl = documentSchema?.type === 'string' ? documentSchema.value : this.props.defaultSchemaUri
        return [...diagnostics, ...this.refusals.diagnostics(rootUrl, this.props.defaultSchemaUri, JSON_RELATIVE_BASE)]
    }

    public doComplete(textDocument: TextDocument, position: Position): Thenable<CompletionList | null> {
        const jsonDocument = this.parse(textDocument)

        return this.jsonService.doComplete(textDocument, position, jsonDocument)
    }

    public doHover(textDocument: TextDocument, position: Position): Thenable<Hover | null> {
        const jsonDocument = this.parse(textDocument)

        return this.jsonService.doHover(textDocument, position, jsonDocument)
    }

    public format(textDocument: TextDocument, range: Range, options: FormattingOptions): TextEdit[] {
        return this.jsonService.format(textDocument, range, options)
    }

    private parse(textDocument: TextDocument): JSONDocument {
        const jsonDocument = this.jsonService.parseJSONDocument(textDocument)

        if (!jsonDocument) {
            throw new Error(`Unable to parse document with uri: ${textDocument.uri}`)
        }

        return jsonDocument
    }
}

async function fetchSchema(
    url: string,
    defaultSchemaUri: string | undefined,
    allowedSchemaHosts: string[] | undefined
): Promise<string> {
    const metaSchema = builtInMetaSchema(url)
    if (metaSchema) {
        return metaSchema
    }
    // A refused URL throws SchemaUrlNotAllowedError before any request. SchemaRefusals answers it with an empty schema.
    const { ok, content } = await fetchAllowedSchema(url, defaultSchemaUri, allowedSchemaHosts)
    if (!ok) {
        throw new Error(`Schema not loaded: ${url} (request failed)`)
    }
    return content
}

export function create(props: JsonLanguageServiceProps): AwsLanguageService {
    const jsonService = new JsonLanguageService(props)
    return new MutuallyExclusiveLanguageService([jsonService])
}
