import {
    SemanticTokenTypes,
    SemanticTokens,
    SemanticTokenModifiers,
    Range,
} from '@aws/language-server-runtimes/server-interface'
import { SemanticTokensBuilder } from 'vscode-languageserver/node'
import { semanticTokensLegend } from '../language-service'
import { globalParser, ensureParserInitialized } from '../tree-sitter-parser/parserUtil'

export interface SemanticToken {
    range: Range
    tokenType: SemanticTokenTypes
    tokenLength: number
    /**
     * An optional array of modifiers for this token
     */
    tokenModifiers?: SemanticTokenModifiers[]
}

export const string2TokenTypes: { [key: string]: SemanticTokenTypes } = {
    tuple_punc_start: SemanticTokenTypes.operator,
    tuple_punc_end: SemanticTokenTypes.operator,
    tuple_punc_separator: SemanticTokenTypes.operator,
    pair_punc_separator: SemanticTokenTypes.operator,
    array_punc_start: SemanticTokenTypes.operator,
    array_punc_end: SemanticTokenTypes.operator,
    array_punc_separator: SemanticTokenTypes.operator,
    bag_punc_start: SemanticTokenTypes.operator,
    bag_punc_end: SemanticTokenTypes.operator,
    bag_punc_separator: SemanticTokenTypes.operator,
    ion: SemanticTokenTypes.string,
}

export async function findNodes(sourceCode: string, nodeType: SemanticTokenTypes | string): Promise<SemanticToken[]> {
    return findNodesOfTypes(sourceCode, [nodeType])
}

/**
 * The tokens of the nodes of the given types in the source code, type by type. The source code is parsed once
 * for all the types.
 */
export async function findNodesOfTypes(
    sourceCode: string,
    nodeTypes: (SemanticTokenTypes | string)[]
): Promise<SemanticToken[]> {
    await ensureParserInitialized()
    const data: SemanticToken[] = []
    const tree = globalParser!.parse(sourceCode)
    try {
        for (const nodeType of nodeTypes) {
            const query = globalParser!.getLanguage().query(`
                (${nodeType}) @${nodeType}
            `)
            try {
                const tokenType =
                    nodeType in string2TokenTypes ? string2TokenTypes[nodeType] : (nodeType as SemanticTokenTypes)
                for (const { node } of query.captures(tree.rootNode)) {
                    data.push({
                        range: {
                            start: { line: node.startPosition.row, character: node.startPosition.column },
                            end: { line: node.endPosition.row, character: node.endPosition.column },
                        },
                        tokenType,
                        tokenLength: node.text.length,
                    })
                }
            } finally {
                query.delete()
            }
        }
    } finally {
        // The tree and the queries are in the memory of the WebAssembly module, which is not freed when their
        // JavaScript objects are. Without this, the module runs out of memory after some requests and aborts.
        tree.delete()
    }
    return data
}

function _sortSemanticTokens(tokens: SemanticToken[]): SemanticToken[] {
    return tokens.sort((a, b) => {
        // Compare start line
        if (a.range.start.line !== b.range.start.line) {
            return a.range.start.line - b.range.start.line
        }
        // Compare start character
        if (a.range.start.character !== b.range.start.character) {
            return a.range.start.character - b.range.start.character
        }
        // Compare end line
        if (a.range.end.line !== b.range.end.line) {
            return a.range.end.line - b.range.end.line
        }
        // Compare end character
        if (a.range.end.character !== b.range.end.character) {
            return a.range.end.character - b.range.end.character
        }
        return 0
    })
}

function _breakMultilineTokens(tokens: SemanticToken[]): SemanticToken[] {
    const breakDownTokens: SemanticToken[] = []
    for (const token of tokens) {
        const startLine = token.range.start.line
        const endLine = token.range.end.line
        const startCharacter = token.range.start.character
        const endCharacter = token.range.end.character
        const originalLength = token.tokenLength
        if (startLine === endLine) {
            breakDownTokens.push(token)
        } else {
            const FirstToken: SemanticToken = {
                range: {
                    start: { line: startLine, character: startCharacter },
                    end: { line: startLine, character: startCharacter + originalLength },
                },
                tokenType: token.tokenType,
                tokenLength: originalLength,
            }
            breakDownTokens.push(FirstToken)
            for (let i = startLine + 1; i < endLine; i++) {
                const innerToken: SemanticToken = {
                    range: {
                        start: { line: i, character: 0 },
                        end: { line: i, character: originalLength },
                    },
                    tokenType: token.tokenType,
                    tokenLength: originalLength,
                }
                breakDownTokens.push(innerToken)
            }
            const lastToken: SemanticToken = {
                range: {
                    start: { line: endLine, character: 0 },
                    end: { line: endLine, character: endCharacter },
                },
                tokenType: token.tokenType,
                tokenLength: endCharacter,
            }
            breakDownTokens.push(lastToken)
        }
    }
    return breakDownTokens
}

export function encodeSemanticTokens(tokens: SemanticToken[], multilineTokenSupport: boolean): SemanticTokens | null {
    if (!tokens || tokens.length === 0) {
        return null
    }
    let sortedTokens = _sortSemanticTokens(tokens)
    if (multilineTokenSupport) {
        sortedTokens = _breakMultilineTokens(sortedTokens)
    }
    const builder = new SemanticTokensBuilder()
    for (const token of sortedTokens) {
        builder.push(
            token.range.start.line,
            token.range.start.character,
            // Token length
            token.tokenLength,
            // Token Type Index
            semanticTokensLegend.tokenTypes.indexOf(token.tokenType),
            // Token Modifier: Currently not supported
            0
        )
    }
    return builder.build()
}
