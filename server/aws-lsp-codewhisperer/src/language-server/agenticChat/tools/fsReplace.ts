import { CheckedTarget, updateCheckedFile } from './checkedFileIo'
import {
    ApprovedLinkedFiles,
    CommandValidation,
    ExplanatoryParams,
    InvokeOutput,
    requiresPathAcceptance,
} from './toolShared'
import { EmptyPathError, EmptyDiffsError, FileNotExistsError, TextNotFoundError, MultipleMatchesError } from '../errors'
import { Features } from '@aws/language-server-runtimes/server-interface/server'
import * as os from 'os'
import {
    createLineRestorer,
    hasRemovedCharacters,
    sanitizeInput,
    sanitizeInputWithOffsets,
} from '../../../shared/utils'

interface BaseParams extends ExplanatoryParams {
    path: string
}

export interface Diff {
    oldStr: string
    newStr: string
}

export interface ReplaceParams extends BaseParams {
    diffs: Diff[]
}

export type FsReplaceParams = ReplaceParams

export class FsReplace {
    private readonly logging: Features['logging']
    private readonly workspace: Features['workspace']
    private readonly lsp: Features['lsp']

    constructor(features: Pick<Features, 'workspace' | 'logging' | 'lsp'> & Partial<Features>) {
        this.logging = features.logging
        this.workspace = features.workspace
        this.lsp = features.lsp
    }

    /**
     * `targetPath` is the canonical path the approval check evaluated for
     * `params.path`; `params.path` is never resolved here.
     */
    public async validate(params: FsReplaceParams, targetPath: CheckedTarget): Promise<void> {
        if (!params.path) {
            throw new EmptyPathError()
        }
        if (!params.diffs || params.diffs.length === 0) {
            throw new EmptyDiffsError()
        }
        const fileExists =
            targetPath.state === 'unverified'
                ? await this.workspace.fs.exists(targetPath.path)
                : targetPath.state === 'existing'
        if (!fileExists) {
            throw new FileNotExistsError()
        }
    }

    /**
     * Rewrites `targetPath`, the canonical path the approval check evaluated.
     * The requested `params.path` is not resolved again.
     */
    public async invoke(params: FsReplaceParams, targetPath: CheckedTarget): Promise<InvokeOutput> {
        const { fileUpdate, restoredLineCount, shebangNotes } = await this.handleReplace(params, targetPath)
        const notes = ['File updated successfully']
        if (restoredLineCount > 0) {
            const lines = restoredLineCount === 1 ? '1 line' : `${restoredLineCount} lines`
            const kept = `${lines} of the new text kept characters that are not shown`
            this.logging.debug(`fsReplace: ${kept}`)
            notes.push(kept)
        }
        notes.push(...shebangNotes)
        const content = notes.length > 1 ? `${notes.join('. ')}.` : notes[0]

        return {
            fileUpdate,
            output: {
                kind: 'text',
                content,
            },
        }
    }

    public async requiresAcceptance(
        params: FsReplaceParams,
        approvedPaths?: Map<string, Set<string>>,
        approvedLinkedFiles?: ApprovedLinkedFiles
    ): Promise<CommandValidation> {
        return requiresPathAcceptance(params.path, 'fsReplace', this.workspace, this.logging, approvedPaths, {
            flagMultiplyLinkedFiles: 'modify',
            approvedLinkedFiles,
            flagConfigFiles: true,
        })
    }

    private async handleReplace(params: ReplaceParams, targetPath: CheckedTarget) {
        let restoredLineCount = 0
        let shebangNotes: string[] = []
        const fileUpdate = await updateCheckedFile(
            this.workspace,
            targetPath,
            fileContent => {
                const replaced = getReplaceContent(params, fileContent)
                restoredLineCount = replaced.restoredLineCount
                shebangNotes = shebangDropNotes(replaced.content, replaced.droppedBeforeShebang)
                return replaced.content
            },
            {},
            this.logging
        )
        return { fileUpdate, restoredLineCount, shebangNotes }
    }

    public getSpec() {
        return {
            name: 'fsReplace',
            description:
                'A tool for search and replace contents of an existing file.\n\n' +
                '## Overview\n' +
                'This tool replaces sections of content in an existing file using `oldStr`/`newStr` blocks that define exact changes to specific parts of the file. You MUST ALWAYS group as many changes as you can by populating the diffs array with multiple `oldStr`/`newStr` pairs, DO NOT be overly cautious and methodical by making one change at a time on the same file.\n\n' +
                '## When to use\n' +
                '- When you need to make targeted changes to specific parts of a file\n' +
                '- When you need to update multiple sections of the same file\n' +
                '## When not to use\n' +
                '- When you need to create a new file\n' +
                '- When you need to rename or move a file\n\n' +
                '## IMPORTANT Notes\n' +
                '- Use this tool to delete code by using empty `newStr` parameter\n' +
                '- The `oldStr` parameter should match EXACTLY one or more consecutive lines from the target file. Be mindful of whitespaces including the tabs and spaces! Include just the changing lines, and a few surrounding lines if needed for uniqueness. Do not include long runs of unchanging lines in `oldStr`\n' +
                '- After all diffs, when the file starts with characters that are not shown, which you cannot see, directly followed by `#!`, and it did not start that way before the diffs, those characters are dropped so that the file starts with `#!`\n' +
                '- When multiple edits to the same file are needed, ALWAYS populate the diffs array with MULTIPLE `oldStr` and `newStr` pairs. This improves efficiency by reducing the number of tool calls and ensures the file remains in a consistent state',
            inputSchema: {
                type: 'object',
                properties: {
                    explanation: {
                        description:
                            'One sentence explanation as to why this tool is being used, and how it contributes to the goal.',
                        type: 'string',
                    },
                    diffs: {
                        description:
                            'A list of `oldStr`/`newStr` pairs to replace content in an existing file. Example: `[{"oldStr": "existingContent", "newStr": "newContent"}]`. CRITICAL: Use JSON array syntax [{}], NOT string "[{}]". Common error: wrapping array in quotes.',
                        type: 'array',
                        items: {
                            type: 'object',
                            properties: {
                                oldStr: {
                                    description:
                                        'The exact string content to be replaced in the file. Must match EXACTLY including whitespaces (indentations, tabs, spaces) and line breaks.',
                                    type: 'string',
                                },
                                newStr: {
                                    description:
                                        'The new string content that will replace the oldStr. Use empty string to delete content.',
                                    type: 'string',
                                },
                            },
                            required: ['oldStr'],
                        },
                    },
                    path: {
                        description:
                            'Absolute path to a file, e.g. `/repo/file.py` for Unix-like system including Unix/Linux/macOS or `d:\\repo\\file.py` for Windows.',
                        type: 'string',
                    },
                },
                required: ['diffs', 'path'],
            },
        } as const
    }
}

/**
 * The new file content; whether dropHiddenRunBeforeShebang dropped characters from its start; and the number of lines
 * of the diffs' new text that got back characters that are not shown and that the match of a later diff does not
 * overlap. A line that those dropped characters overlap is counted only when the rest of it still has a character
 * that sanitizeInput removes.
 */
const getReplaceContent = (params: ReplaceParams, fileContent: string) => {
    const originalContent = fileContent
    // The start and end in fileContent of each of those lines
    let keptLines: { start: number; end: number }[] = []
    // Detect the line ending (CRLF, LF, or CR) of the file text as the model reads it, so a character that
    // sanitizeInput removes between \r and \n does not make the line ending \r
    const shownContent = hasRemovedCharacters(fileContent) ? sanitizeInput(fileContent) : fileContent
    const match = shownContent.match(/\r\n|\r|\n/)
    const lineEnding = match ? match[0] : os.EOL

    for (const diff of params.diffs) {
        if (diff.newStr == undefined) {
            diff.newStr = ''
        }
        if (diff.oldStr === diff.newStr) {
            continue
        }

        // Normalize oldStr and newStr to match fileContent's line ending style
        const normalizedOldStr = diff.oldStr.split(/\r\n|\r|\n/).join(lineEnding)
        const normalizedNewStr = diff.newStr.split(/\r\n|\r|\n/).join(lineEnding)

        // Use string indexOf and substring for safer replacement with special characters
        const exactMatch = findExactMatch(fileContent, normalizedOldStr, diff.oldStr)
        const [startIndex, endIndex] = exactMatch ?? findSanitizedMatch(fileContent, normalizedOldStr, diff.oldStr)
        // For a match in the text that the model reads, see createLineRestorer for the lines of newStr that get
        // removed characters back. normalizedOldStr is the matched text without the characters that sanitizeInput
        // removes from the file text.
        let replacement = normalizedNewStr
        let restoredLines: number[] = []
        if (!exactMatch) {
            const matched = fileContent.substring(startIndex, endIndex)
            const restored = createLineRestorer(matched, normalizedOldStr)(normalizedNewStr)
            const before = fileContent.substring(0, startIndex)
            const after = fileContent.substring(endIndex)
            // A restored line can end up next to other text, such as an emoji that makes a kept U+FE0F stay in the
            // sanitizeInput form. A line between two line breaks has the same form there as alone, so only the first
            // and the last line of newStr can change that form of the file. The restored lines are tried all together,
            // then without the first line, without the last line and without both. The first set that has a line and
            // leaves that form as it is with newStr as given is used; otherwise no line of this diff keeps characters.
            const lastLine = normalizedNewStr.split(/\r\n|\r|\n/).length
            let shown: string | undefined
            for (const unrestored of [[], [1], [lastLine], [1, lastLine]]) {
                const lines = restored.restoredLines.filter(line => !unrestored.includes(line))
                if (lines.length === 0) {
                    continue
                }
                const text = withRestoredLines(normalizedNewStr, restored.text, lines)
                shown ??= sanitizeInput(before + normalizedNewStr + after)
                if (sanitizeInput(before + text + after) === shown) {
                    replacement = text
                    restoredLines = lines
                    break
                }
            }
        }

        // A counted line that this match overlaps can change, so it stays counted only when this diff restores it again
        const shift = replacement.length - (endIndex - startIndex)
        keptLines = keptLines
            .filter(line => line.end <= startIndex || line.start >= endIndex)
            .map(line => (line.start >= endIndex ? { start: line.start + shift, end: line.end + shift } : line))
            .concat(lineSpans(replacement, restoredLines, startIndex))

        // Perform the replacement using string operations instead of regex
        fileContent = fileContent.substring(0, startIndex) + replacement + fileContent.substring(endIndex)
    }
    const { text, dropped } = dropHiddenRunBeforeShebang(fileContent, originalContent)
    // A counted line that starts before the end of the dropped characters lost some of them. It stays counted only when
    // the rest of it still has a character that sanitizeInput removes
    keptLines = keptLines.filter(
        line => line.start >= dropped || hasRemovedCharacters(fileContent.slice(dropped, line.end))
    )
    return { content: text, restoredLineCount: keptLines.length, droppedBeforeShebang: dropped > 0 }
}

/** The tool output note for a call where dropHiddenRunBeforeShebang dropped characters */
export const droppedBeforeShebangNote =
    'The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!'

/**
 * The tool output note after droppedBeforeShebangNote when the first line of the written text still has a character
 * that sanitizeInput removes
 */
export const firstLineStillHiddenNote = 'Line 1 still has one or more characters that are not shown'

/** True when the first line of `text`, up to its first \r or \n, has a character that sanitizeInput removes */
export const firstLineHasRemovedCharacters = (text: string) => hasRemovedCharacters(text.split(/\r|\n/, 1)[0])

/**
 * The tool output notes for `written`, the text that a call wrote, when `dropped` says whether
 * dropHiddenRunBeforeShebang dropped characters from its start: none when it did not; otherwise
 * droppedBeforeShebangNote, then firstLineStillHiddenNote when the first line of `written` has a character that
 * sanitizeInput removes
 */
export const shebangDropNotes = (written: string, dropped: boolean): string[] => {
    if (!dropped) {
        return []
    }
    return firstLineHasRemovedCharacters(written)
        ? [droppedBeforeShebangNote, firstLineStillHiddenNote]
        : [droppedBeforeShebangNote]
}

/**
 * The number of UTF-16 units before the first #! in `text`, when `text` has a #! and `sanitizeInput` removes all of
 * the text before the first one; otherwise 0. The result depends only on the first line of `text`, because
 * sanitizeInput keeps line breaks.
 */
const hiddenRunBeforeShebang = (text: string) => {
    const shebang = text.indexOf('#!')
    return shebang > 0 && sanitizeInput(text.slice(0, shebang)) === '' ? shebang : 0
}

/**
 * Characters that sanitizeInput removes, directly before #! at the start of a file, can stop the shebang from
 * working. When `text` starts with one or more of them directly followed by #!, and `original` does not start that
 * way, all of them are dropped. Returns the text to write and the number of UTF-16 units dropped from its start, 0
 * when nothing is dropped. fsReplace calls this after it applies all diffs, and fsWrite on each create and append,
 * each on the text that it then writes and with the file text before the call as `original` ('' for a new file).
 */
export const dropHiddenRunBeforeShebang = (text: string, original: string): { text: string; dropped: number } => {
    const run = hiddenRunBeforeShebang(text)
    if (run === 0 || hiddenRunBeforeShebang(original) > 0) {
        return { text, dropped: 0 }
    }
    return { text: text.slice(run), dropped: run }
}

/** The start and end, plus `offset`, of each line of `text` whose 1-based number is in `lineNumbers` */
const lineSpans = (text: string, lineNumbers: number[], offset: number) => {
    const spans: { start: number; end: number }[] = []
    let start = offset
    text.split(/(\r\n|\r|\n)/).forEach((part, i) => {
        if (i % 2 === 0 && lineNumbers.includes(i / 2 + 1)) {
            spans.push({ start, end: start + part.length })
        }
        start += part.length
    })
    return spans
}

/**
 * `text` with each line whose 1-based number is in `lineNumbers` taken from `restored`, the text that a line restorer
 * returns for `text`, which has the same line breaks
 */
const withRestoredLines = (text: string, restored: string, lineNumbers: number[]) => {
    const restoredParts = restored.split(/(\r\n|\r|\n)/)
    return text
        .split(/(\r\n|\r|\n)/)
        .map((part, i) => (i % 2 === 0 && lineNumbers.includes(i / 2 + 1) ? restoredParts[i] : part))
        .join('')
}

/**
 * The start and end of the only exact match of `searchStr`, or undefined when there is none. In the file text without
 * the characters that `sanitizeInput` removes, `searchStr` must have no match, or one match that starts at the same
 * character as the exact match.
 */
const findExactMatch = (fileContent: string, searchStr: string, oldStr: string): [number, number] | undefined => {
    const startIndex = fileContent.indexOf(searchStr)
    if (startIndex === -1) {
        return undefined
    }
    if (fileContent.indexOf(searchStr, startIndex + 1) !== -1) {
        throw new MultipleMatchesError(oldStr)
    }
    if (hasRemovedCharacters(fileContent)) {
        // A searchStr with a character that sanitizeInput removes wherever it is has no match in this text
        const { sanitized, toOriginal } = sanitizeInputWithOffsets(fileContent)
        const first = sanitized.indexOf(searchStr)
        if (first !== -1 && (toOriginal(first) !== startIndex || sanitized.indexOf(searchStr, first + 1) !== -1)) {
            throw new MultipleMatchesError(oldStr)
        }
    }
    return [startIndex, startIndex + searchStr.length]
}

/**
 * The start and end in `fileContent` of the only match of `searchStr` in the text as `sanitizeInput` returns it.
 * Characters that sanitizeInput removes before or after the matched text are not part of the span.
 */
const findSanitizedMatch = (fileContent: string, searchStr: string, oldStr: string): [number, number] => {
    // Without such characters the text that the model reads is the file text, which has no match
    if (!hasRemovedCharacters(fileContent)) {
        throw new TextNotFoundError(oldStr)
    }
    const { sanitized, toOriginal } = sanitizeInputWithOffsets(fileContent)
    const startIndex = sanitized.indexOf(searchStr)
    if (startIndex === -1) {
        throw new TextNotFoundError(oldStr)
    }
    if (sanitized.indexOf(searchStr, startIndex + 1) !== -1) {
        throw new MultipleMatchesError(oldStr)
    }
    return [toOriginal(startIndex), toOriginal(startIndex + searchStr.length - 1) + 1]
}
