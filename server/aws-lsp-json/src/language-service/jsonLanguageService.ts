import {
    AwsLanguageService,
    MutuallyExclusiveLanguageService,
    SchemaUrlNotAllowedError,
    builtInMetaSchema,
    warnUnusableAllowedHosts,
    UriResolver,
    fetchAllowedSchema,
} from '@aws/lsp-core/out/base'
import { JSONDocument, LanguageService, getLanguageService } from 'vscode-json-languageservice'
import { CompletionList, Diagnostic, FormattingOptions, Hover, Range } from 'vscode-languageserver'
import { Position, TextDocument, TextEdit } from 'vscode-languageserver-textdocument'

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

    constructor(private readonly props: JsonLanguageServiceProps) {
        if (!props.uriResolver) {
            warnUnusableAllowedHosts(props.allowedSchemaHosts)
        }
        const resolveUri =
            props.uriResolver ?? ((url: string) => fetchSchema(url, props.defaultSchemaUri, props.allowedSchemaHosts))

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

    public doValidation(textDocument: TextDocument): Thenable<Diagnostic[]> {
        const jsonDocument = this.parse(textDocument)

        return this.jsonService.doValidation(textDocument, jsonDocument)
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
    let result
    try {
        result = await fetchAllowedSchema(url, defaultSchemaUri, allowedSchemaHosts)
    } catch (error) {
        if (error instanceof SchemaUrlNotAllowedError) {
            // A refused URL gives an empty schema and no warning on the document. The reason is in the console.
            // This is not the same as a document with no `$schema`: the library lets a document's `$schema` replace the
            // default schema, so a document whose `$schema` is refused is not validated at all. A refused `$ref` to
            // another file makes the library report that `$ref` as unresolved and skip the rest of that schema.
            return '{}'
        }
        throw error
    }
    const { ok, content } = result
    if (!ok) {
        throw new Error(`Schema not loaded: ${url} (request failed)`)
    }
    return content
}

export function create(props: JsonLanguageServiceProps): AwsLanguageService {
    const jsonService = new JsonLanguageService(props)
    return new MutuallyExclusiveLanguageService([jsonService])
}
