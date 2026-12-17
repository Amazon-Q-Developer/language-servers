import { CheckedTarget, readCheckedFile, updateCheckedFile } from './checkedFileIo'
import {
    ApprovedLinkedFiles,
    CommandValidation,
    ExplanatoryParams,
    InvokeOutput,
    requiresPathAcceptance,
} from './toolShared'
import {
    EmptyPathError,
    MissingContentError,
    FileExistsWithSameContentError,
    FileDiffersOnlyByHiddenCharactersError,
    EmptyAppendContentError,
} from '../errors'
import { Features } from '@aws/language-server-runtimes/server-interface/server'
import { LocalProjectContextController } from '../../../shared/localProjectContextController'
import { URI } from 'vscode-uri'
import { createLineRestorer, hasRemovedCharacters, sanitizeInput } from '../../../shared/utils'
import { dropHiddenRunBeforeShebang, droppedBeforeShebangNote } from './fsReplace'

interface BaseParams extends ExplanatoryParams {
    path: string
}

export interface CreateParams extends BaseParams {
    command: 'create'
    fileText: string
}

export interface AppendParams extends BaseParams {
    command: 'append'
    fileText: string
}

export type FsWriteParams = CreateParams | AppendParams

export interface FsWriteBackup {
    content: string
    isNew: boolean
}

export class FsWrite {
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
     * `params.path`. It is required so validation looks at the same file the
     * write will touch; `params.path` is never resolved here.
     */
    public async validate(params: FsWriteParams, targetPath: CheckedTarget): Promise<void> {
        if (!params.path) {
            throw new EmptyPathError()
        }
        switch (params.command) {
            case 'create': {
                if (params.fileText === undefined) {
                    throw new MissingContentError()
                }
                const fileExists =
                    targetPath.state === 'unverified'
                        ? await this.workspace.fs.exists(targetPath.path)
                        : targetPath.state === 'existing'
                if (fileExists) {
                    const oldContent = await readCheckedFile(this.workspace, targetPath, this.logging)
                    if (oldContent === params.fileText) {
                        throw new FileExistsWithSameContentError()
                    }
                    // The model reads the file without invisible characters, so this text is the file as the model
                    // sees it
                    if (sanitizeInput(oldContent) === params.fileText) {
                        throw new FileDiffersOnlyByHiddenCharactersError()
                    }
                }
                break
            }
            case 'append':
                if (!params.fileText) {
                    throw new EmptyAppendContentError()
                }
                break
        }
    }

    /** Uses the checked target without resolving the original alias again. */
    public async invoke(params: FsWriteParams, targetPath: CheckedTarget): Promise<InvokeOutput> {
        let content = ''
        let fileUpdate: InvokeOutput['fileUpdate']
        switch (params.command) {
            case 'create': {
                const created = await this.handleCreate(params, targetPath)
                fileUpdate = created.fileUpdate
                const notes = ['File created successfully']
                if (created.restoredLines.length > 0) {
                    const kept = describeKeptLines(created.restoredLines)
                    this.logging.debug(`fsWrite: ${kept}`)
                    notes.push(kept)
                }
                if (created.keptByteOrderMark) {
                    notes.push('The file kept the byte-order mark at its start')
                }
                if (created.droppedBeforeShebang) {
                    notes.push(droppedBeforeShebangNote)
                }
                content = joinNotes(notes)
                break
            }
            case 'append': {
                const appended = await this.handleAppend(params, targetPath)
                fileUpdate = appended.fileUpdate
                const notes = ['File appended successfully']
                if (appended.droppedBeforeShebang) {
                    notes.push(droppedBeforeShebangNote)
                }
                content = joinNotes(notes)
                break
            }
        }

        return {
            fileUpdate,
            output: {
                kind: 'text',
                content,
            },
        }
    }

    public async queueDescription(updates: WritableStream): Promise<void> {
        const updateWriter = updates.getWriter()
        // Write an empty string because FsWrite should only show a chat message with header
        await updateWriter.write(' ')
        await updateWriter.close()
        updateWriter.releaseLock()
    }

    public async requiresAcceptance(
        params: FsWriteParams,
        approvedPaths?: Map<string, Set<string>>,
        approvedLinkedFiles?: ApprovedLinkedFiles
    ): Promise<CommandValidation> {
        return requiresPathAcceptance(params.path, 'fsWrite', this.workspace, this.logging, approvedPaths, {
            flagMultiplyLinkedFiles: 'modify',
            approvedLinkedFiles,
            flagConfigFiles: true,
        })
    }

    private async handleCreate(params: CreateParams, targetPath: CheckedTarget) {
        const content = params.fileText
        const fileExists =
            targetPath.state === 'unverified'
                ? await this.workspace.fs.exists(targetPath.path)
                : targetPath.state === 'existing'
        // The model reads the file without invisible characters. createLineRestorer says which lines get them back.
        let readDone = false
        let restoredLines: number[] = []
        let keptByteOrderMark = false
        let droppedBeforeShebang = false
        const write = (readExisting: boolean) =>
            updateCheckedFile(
                this.workspace,
                targetPath,
                existing => {
                    readDone = true
                    if (!readExisting) {
                        // A new file is written as fsWrite writes over an empty file
                        const written = dropHiddenRunBeforeShebang(content, '')
                        droppedBeforeShebang = written.dropped > 0
                        return written.text
                    }
                    // The restorer reads the file without a byte-order mark at the start, so it cannot move the mark
                    // to another line
                    const BOM = '\uFEFF'
                    const hadBom = existing.startsWith(BOM)
                    const withoutBom = hadBom ? existing.slice(1) : existing
                    let text = content
                    // Without characters that sanitizeInput removes, every line is its own shown form, so the
                    // restorer would return fileText unchanged
                    if (hasRemovedCharacters(withoutBom)) {
                        const restored = createLineRestorer(withoutBom)(content)
                        restoredLines = restored.restoredLines
                        text = restored.text
                    }
                    // The text gets the mark back, at its start, only when it is not empty and its first line is the
                    // line after the mark. Before another first line, such as a shebang, the mark can stop that line
                    // from working
                    keptByteOrderMark = hadBom && text !== '' && firstLine(text) === firstLine(withoutBom)
                    // With the mark back, the first line is the first line of `existing`. What
                    // dropHiddenRunBeforeShebang drops depends only on the first lines of the two texts, so it drops
                    // nothing then
                    const written = dropHiddenRunBeforeShebang(keptByteOrderMark ? BOM + text : text, existing)
                    droppedBeforeShebang = written.dropped > 0
                    if (droppedBeforeShebang) {
                        // The dropped characters were at the start of line 1, so a kept line 1 no longer has all of
                        // its characters and is not counted
                        restoredLines = restoredLines.filter(line => line !== 1)
                    }
                    return written.text
                },
                { create: true, readExisting },
                this.logging
            )
        const outcome = await write(fileExists).catch(error => {
            // An unverified target that is gone when it is read is written as a new file
            if (targetPath.state !== 'unverified' || readDone || (error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
                throw error
            }
            return write(false)
        })

        // Add created file to @Files list
        void LocalProjectContextController.getInstance().then(controller => {
            const filePath = URI.file(targetPath.path).fsPath
            return controller.updateIndexAndContextCommand([filePath], true)
        })
        return { fileUpdate: outcome, restoredLines, keptByteOrderMark, droppedBeforeShebang }
    }

    private async handleAppend(params: AppendParams, targetPath: CheckedTarget) {
        let droppedBeforeShebang = false
        const fileUpdate = await updateCheckedFile(
            this.workspace,
            targetPath,
            fileContent => {
                const written = dropHiddenRunBeforeShebang(getAppendContent(params, fileContent), fileContent)
                droppedBeforeShebang = written.dropped > 0
                return written.text
            },
            {},
            this.logging
        )
        return { fileUpdate, droppedBeforeShebang }
    }

    public getSpec() {
        const commands = ['create', 'append']
        return {
            name: 'fsWrite',
            description:
                'A tool for creating and appending files. This tool does NOT automatically create parent directories if they do not exist, so you must ensure the directory exists before file creation.\n\n' +
                '## Overview\n' +
                'This tool provides commands for file operations including creating new files and appending content to existing files.\n\n' +
                '## When to use\n' +
                '- When creating new files or overwriting existing files with new content (create)\n' +
                '- When adding text to the end of an existing file (append)\n\n' +
                '## When not to use\n' +
                '- When you need to modify or delete specific portions of a file (use fsReplace instead)\n' +
                '- When you need to rename, move, or delete a file\n\n' +
                '## Command details\n' +
                '- `create`: Creates a new file at `path` with the specified `fileText` content. If the file already exists, it is overwritten, except that a line of `fileText` that is not blank and that equals the shown form of exactly one distinct line of the file, read without a byte-order mark at its start, keeps the characters of that line that are not shown, also when it becomes the first line. A byte-order mark at the start of the file stays there only when `fileText` is not empty and the new first line is the same as the old first line after the mark, including the characters that are not shown. Otherwise that mark is dropped, but the new first line can still start with characters that it kept. You cannot see these characters. To remove them, use a shell command, or fsReplace with an `oldStr` that includes them. A `fileText` that equals the file, or the file as shown, is refused. Use this command for initial file creation, scaffolding new projects, or replacing entire file contents.\n' +
                '- `append`: Adds the specified `fileText` content to the end of an existing file at `path`. Automatically adds a newline if the file does not end with one. The file must exist before using this command.\n' +
                '- For `create`, on a new or an existing file, and for `append`: when the text that the command writes would start with characters that are not shown directly followed by `#!`, and the file did not start that way before the command, those characters are dropped so that the file starts with `#!`. A file that did not exist counts as empty.',
            inputSchema: {
                type: 'object',
                properties: {
                    command: {
                        type: 'string',
                        enum: commands,
                        description: 'The command to run. Allowed options are: `create`, `append`.',
                    },
                    explanation: {
                        description:
                            'One sentence explanation as to why this tool is being used, and how it contributes to the goal.',
                        type: 'string',
                    },
                    fileText: {
                        description:
                            'The content to write to the file. For `create`, this is the entire file content. For `append`, this is the content to add to the end of the file.',
                        type: 'string',
                    },
                    path: {
                        description:
                            'Absolute path to a file, e.g. `/repo/file.py` for Unix-like system including Unix/Linux/macOS or `d:\\repo\\file.py` for Windows.',
                        type: 'string',
                    },
                },
                required: ['command', 'path', 'fileText'],
            },
        } as const
    }
}

/** The tool output: the notes joined into sentences, or the first note alone when there is only one */
const joinNotes = (notes: string[]) => (notes.length > 1 ? `${notes.join('. ')}.` : notes[0])

/** The text before the first line break, which is all of `text` when it has none */
const firstLine = (text: string) => text.split(/\r|\n/, 1)[0]

/** For example "2 lines kept characters that are not shown: 1, 2", with at most 10 line numbers listed */
const describeKeptLines = (lines: number[]) => {
    const listed = lines.slice(0, 10).join(', ')
    const more = lines.length > 10 ? ` and ${lines.length - 10} more` : ''
    return `${lines.length === 1 ? '1 line' : `${lines.length} lines`} kept characters that are not shown: ${listed}${more}`
}

const getAppendContent = (params: AppendParams, oldContent: string) => {
    const needsNewline = oldContent.length !== 0 && !oldContent.endsWith('\n')

    let contentToAppend = params.fileText
    if (needsNewline) {
        contentToAppend = '\n' + contentToAppend
    }

    return oldContent + contentToAppend
}
