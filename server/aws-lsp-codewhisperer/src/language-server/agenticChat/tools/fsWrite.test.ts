import { AppendParams, CreateParams, FsWrite } from './fsWrite'
import { testFolder } from '@aws/lsp-core'
import * as path from 'path'
import * as assert from 'assert'
import * as fs from 'fs/promises'
import { InvokeOutput } from './toolShared'
import { checkedTarget as resolveCanonicalPath } from './checkedFileFixtures.test'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import { Workspace } from '@aws/language-server-runtimes/server-interface'
import { StubbedInstance } from 'ts-sinon'
import * as sinon from 'sinon'
import { LocalProjectContextController } from '../../../shared/localProjectContextController'
import { URI } from 'vscode-uri'
import { withCheckedFileOperations } from './checkedFileFixtures.test'
import { FileDiffersOnlyByHiddenCharactersError, FileExistsWithSameContentError } from '../errors'
import * as utils from '../../../shared/utils'

describe('FsWrite Tool', function () {
    let tempFolder: testFolder.TestFolder
    let features: TestFeatures
    let localProjectContextControllerStub: sinon.SinonStub
    let mockController: {
        updateIndexAndContextCommand: sinon.SinonStub
    }
    const expectedOutput: InvokeOutput = {
        output: {
            kind: 'text',
            content: 'File created successfully',
        },
    }
    const expectedOutputAppend: InvokeOutput = {
        output: {
            kind: 'text',
            content: 'File appended successfully',
        },
    }

    before(async function () {
        features = new TestFeatures()
        features.workspace = {
            // @ts-ignore writing a file does not require all of fs to be implemented
            fs: {
                writeFile: fs.writeFile,
                readFile: (path, options?) =>
                    fs.readFile(path, { encoding: (options?.encoding || 'utf-8') as BufferEncoding }),
                exists: path =>
                    fs
                        .access(path)
                        .then(() => true)
                        .catch(() => false),
            } as Workspace['fs'],
        } as StubbedInstance<Workspace>
        features.workspace.fs = withCheckedFileOperations(features.workspace.fs) as typeof features.workspace.fs
        tempFolder = await testFolder.TestFolder.create()

        // Set up LocalProjectContextController mock
        mockController = {
            updateIndexAndContextCommand: sinon.stub().resolves(),
        }
        localProjectContextControllerStub = sinon
            .stub(LocalProjectContextController, 'getInstance')
            .resolves(mockController as any)
    })

    afterEach(async function () {
        await tempFolder.clear()
        // Reset the mock between tests
        mockController.updateIndexAndContextCommand.resetHistory()
    })

    after(async function () {
        await tempFolder.delete()
        // Restore the stub
        localProjectContextControllerStub.restore()
    })

    it('writes a empty space to updates stream', async function () {
        const fsRead = new FsWrite(features)
        const chunks: string[] = []
        const stream = new WritableStream({
            write: c => {
                chunks.push(c)
            },
        })
        await fsRead.queueDescription(stream)
        assert.strictEqual(chunks.length, 1)
        assert.ok(chunks[0], ' ')
        assert.ok(!stream.locked)
    })

    it('says in the spec which lines of an overwritten file keep characters that are not shown, when it keeps a byte-order mark, and which fileText is refused', function () {
        const { description } = new FsWrite(features).getSpec()

        assert.ok(
            description.includes(
                'If the file already exists, it is overwritten, except that a line of `fileText` that is not blank and that equals the shown form of exactly one distinct line of the file, read without a byte-order mark at its start, keeps the characters of that line that are not shown, also when it becomes the first line. A byte-order mark at the start of the file stays there only when `fileText` is not empty and the new first line is the same as the old first line after the mark, including the characters that are not shown. Otherwise that mark is dropped, but the new first line can still start with characters that it kept. You cannot see these characters. To remove them, use a shell command, or fsReplace with an `oldStr` that includes them. A `fileText` that equals the file, or the file as shown, is refused.'
            )
        )
        assert.ok(!description.includes('it will be overwritten'))
    })

    it('says in the spec that create, on a new or an existing file, and append drop characters that are not shown before #! at the start', function () {
        const { description } = new FsWrite(features).getSpec()

        assert.ok(
            description.includes(
                '- For `create`, on a new or an existing file, and for `append`: when the text that the command writes would start with characters that are not shown directly followed by `#!`, and the file did not start that way before the command, those characters are dropped so that the file starts with `#!`. A file that did not exist counts as empty.'
            )
        )
        assert.ok(!description.includes('Then, when the new text starts with'))
    })

    describe('handleCreate', function () {
        it('creates a new file with fileText content', async function () {
            const filePath = path.join(tempFolder.path, 'file1.txt')
            const fileExists = await features.workspace.fs.exists(filePath)
            assert.ok(!fileExists)

            const params: CreateParams = {
                command: 'create',
                fileText: 'Hello World',
                path: filePath,
            }
            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const content = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(content, 'Hello World')

            assert.deepStrictEqual({ output: output.output }, expectedOutput)

            // Verify LocalProjectContextController was called
            assert.ok(localProjectContextControllerStub.calledOnce)

            // Wait a bit for the async void call to complete
            await new Promise(resolve => setTimeout(resolve, 10))

            // Verify updateIndexAndContextCommand was called with correct parameters.
            // The tool writes to the resolved path, so the indexed path is the
            // canonical one (on Windows that expands 8.3 short names such as
            // RUNNER~1 to their long form).
            assert.ok(mockController.updateIndexAndContextCommand.calledOnce)
            const [paths, isAdded] = mockController.updateIndexAndContextCommand.firstCall.args
            assert.deepStrictEqual(paths, [URI.file(await fs.realpath(filePath)).fsPath])
            assert.strictEqual(isAdded, true)
        })

        it('replaces existing file with fileText content', async function () {
            const filePath = await tempFolder.write('file1.txt', 'Hello World')
            const fileExists = await features.workspace.fs.exists(filePath)
            assert.ok(fileExists)

            const params: CreateParams = {
                command: 'create',
                fileText: 'Goodbye',
                path: filePath,
            }
            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const content = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(content, 'Goodbye')

            assert.deepStrictEqual({ output: output.output }, expectedOutput)
        })
    })

    describe('when the file has characters that the model does not see', function () {
        const existing = 'who = "👩\u200D💻"\nword = "co\u00ADop"\nn = 1\nzw = "a\u200Bb"\n'
        // The text that the model reads for `existing`
        const modelView = 'who = "👩💻"\nword = "coop"\nn = 1\nzw = "ab"\n'

        async function create(fileText: string, filePath: string) {
            const params: CreateParams = { command: 'create', fileText, path: filePath }
            const fsWrite = new FsWrite(features)
            const target = await resolveCanonicalPath(params.path)
            await fsWrite.validate(params, target)
            await fsWrite.invoke(params, target)
            return features.workspace.fs.readFile(filePath)
        }

        it('keeps them on the lines that a rewrite leaves unchanged, and changed lines get none', async function () {
            const filePath = await tempFolder.write('restore.txt', existing)

            const content = await create('who = "👩💻"\nword = "coop"\nn = 2\nzw = "ac"\n', filePath)

            assert.strictEqual(content, 'who = "👩\u200D💻"\nword = "co\u00ADop"\nn = 2\nzw = "ac"\n')
        })

        describe('the tool output and the debug log', function () {
            async function createWithOutput(fileText: string, fileContent: string) {
                const filePath = await tempFolder.write('restore.txt', fileContent)
                const debug = features.logging.debug
                debug.resetHistory()
                const result = await new FsWrite(features).invoke(
                    { command: 'create', fileText, path: filePath },
                    await resolveCanonicalPath(filePath)
                )
                const keptLogs = debug.getCalls().filter(call => String(call.args[0]).includes('not shown'))
                return { output: result.output.content, keptLogs: keptLogs.map(call => String(call.args[0])) }
            }

            it('lists the lines that kept characters that are not shown', async function () {
                const { output, keptLogs } = await createWithOutput(
                    'who = "👩💻"\nword = "coop"\nn = 2\nzw = "ac"\n',
                    existing
                )

                assert.strictEqual(
                    output,
                    'File created successfully. 2 lines kept characters that are not shown: 1, 2.'
                )
                assert.deepStrictEqual(keptLogs, ['fsWrite: 2 lines kept characters that are not shown: 1, 2'])
                for (const text of ['who', 'word', 'coop', '👩']) {
                    assert.ok(!keptLogs[0].includes(text), `the debug line has "${text}"`)
                }
            })

            it('says "1 line" for one line', async function () {
                const { output } = await createWithOutput('n = 2\nword = "coop"\n', existing)

                assert.strictEqual(output, 'File created successfully. 1 line kept characters that are not shown: 2.')
            })

            it('lists at most 10 line numbers and counts the rest', async function () {
                const lines = Array.from({ length: 12 }, (_, i) => `v${i + 1} = "a\u200Bb"`)
                const fileText = [...lines.map(line => line.replace('\u200B', '')), 'end'].join('\n')

                const { output, keptLogs } = await createWithOutput(fileText, lines.join('\n'))

                assert.strictEqual(
                    output,
                    'File created successfully. 12 lines kept characters that are not shown: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsWrite: 12 lines kept characters that are not shown: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 2 more',
                ])

                const ten = lines.slice(0, 10)
                const tenText = [...ten.map(line => line.replace('\u200B', '')), 'end'].join('\n')
                assert.strictEqual(
                    (await createWithOutput(tenText, ten.join('\n'))).output,
                    'File created successfully. 10 lines kept characters that are not shown: 1, 2, 3, 4, 5, 6, 7, 8, 9, 10.'
                )
            })

            it('stays "File created successfully" with no debug line about characters that are not shown when no line kept such characters', async function () {
                const changed = await createWithOutput('who = "x"\nn = 1\n', existing)
                const plain = await createWithOutput('n = 2\n', 'n = 1\n')

                for (const { output, keptLogs } of [changed, plain]) {
                    assert.strictEqual(output, 'File created successfully')
                    assert.deepStrictEqual(keptLogs, [])
                }
            })
        })

        it('validate refuses a rewrite equal to what the model read, saying that only hidden characters differ', async function () {
            const filePath = await tempFolder.write('restore.txt', existing)
            const params: CreateParams = { command: 'create', fileText: modelView, path: filePath }

            await assert.rejects(
                new FsWrite(features).validate(params, await resolveCanonicalPath(params.path)),
                (error: Error) =>
                    error instanceof FileDiffersOnlyByHiddenCharactersError &&
                    error.message.includes('only by characters that are not shown') &&
                    error.message.includes('exactly one distinct line of the file') &&
                    error.message.includes('fsReplace') &&
                    error.customerMessage ===
                        'The file differs only by characters that are not shown, so no change was made.'
            )
            assert.strictEqual(await features.workspace.fs.readFile(filePath), existing)
        })

        it('validate refuses an exact copy as the same content', async function () {
            const filePath = await tempFolder.write('restore.txt', existing)
            const params: CreateParams = { command: 'create', fileText: existing, path: filePath }

            await assert.rejects(
                new FsWrite(features).validate(params, await resolveCanonicalPath(params.path)),
                FileExistsWithSameContentError
            )
        })

        it('keeps them on unchanged lines and creates a new file when the target has no checked identity', async function () {
            const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
            Object.defineProperty(process, 'platform', { value: 'win32' })
            try {
                const filePath = await tempFolder.write('restore.txt', existing)
                const newPath = path.join(tempFolder.path, 'new.txt')
                const fsWrite = new FsWrite(features)

                const rewritten = await fsWrite.invoke(
                    { command: 'create', fileText: 'who = "👩💻"\nn = 2\n', path: filePath },
                    { path: filePath, state: 'unverified' }
                )
                const created = await fsWrite.invoke(
                    { command: 'create', fileText: modelView, path: newPath },
                    { path: newPath, state: 'unverified' }
                )

                assert.strictEqual(await features.workspace.fs.readFile(filePath), 'who = "👩\u200D💻"\nn = 2\n')
                assert.strictEqual(
                    rewritten.output.content,
                    'File created successfully. 1 line kept characters that are not shown: 1.'
                )
                assert.strictEqual(await features.workspace.fs.readFile(newPath), modelView)
                assert.strictEqual(created.output.content, 'File created successfully')
            } finally {
                Object.defineProperty(process, 'platform', platform)
            }
        })

        describe('when a target without a checked identity exists at the check and a later call fails', function () {
            const enoent = () => Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' })

            async function createOnWin32(
                readFile: sinon.SinonStub,
                writeFile: sinon.SinonSpy = sinon.spy(features.workspace.fs.writeFile),
                fileText = modelView
            ) {
                const filePath = path.join(tempFolder.path, 'gone.txt')
                let error: NodeJS.ErrnoException | undefined
                let output: unknown
                const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
                Object.defineProperty(process, 'platform', { value: 'win32' })
                try {
                    const fsWrite = new FsWrite({
                        ...features,
                        workspace: {
                            ...features.workspace,
                            fs: { ...features.workspace.fs, exists: sinon.stub().resolves(true), readFile, writeFile },
                        },
                    } as unknown as TestFeatures)
                    const result = await fsWrite.invoke(
                        { command: 'create', fileText, path: filePath },
                        { path: filePath, state: 'unverified' }
                    )
                    output = result.output.content
                } catch (e) {
                    error = e as NodeJS.ErrnoException
                } finally {
                    Object.defineProperty(process, 'platform', platform)
                }
                return { error, writeFile, filePath, output }
            }

            it('creates the file that is gone as given when nothing is dropped before #!', async function () {
                const { error, writeFile, filePath, output } = await createOnWin32(sinon.stub().rejects(enoent()))

                assert.strictEqual(error, undefined)
                sinon.assert.calledOnceWithExactly(writeFile, filePath, modelView)
                assert.strictEqual(await fs.readFile(filePath, 'utf-8'), modelView)
                assert.strictEqual(output, 'File created successfully')
            })

            it('drops characters that are not shown before #! at the start when it creates the file that is gone', async function () {
                const { error, writeFile, filePath, output } = await createOnWin32(
                    sinon.stub().rejects(enoent()),
                    undefined,
                    '\u200B#!/bin/sh\necho ok\n'
                )

                assert.strictEqual(error, undefined)
                sinon.assert.calledOnceWithExactly(writeFile, filePath, '#!/bin/sh\necho ok\n')
                assert.strictEqual(
                    output,
                    'File created successfully. The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!.'
                )
            })

            it('fails and writes nothing for an EACCES read error', async function () {
                const { error, writeFile } = await createOnWin32(
                    sinon.stub().rejects(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }))
                )

                assert.strictEqual(error?.code, 'EACCES')
                sinon.assert.notCalled(writeFile)
            })

            it('fails without a second write when the write itself finds no file', async function () {
                const { error, writeFile } = await createOnWin32(
                    sinon.stub().resolves('who = "a"\n'),
                    sinon.stub().rejects(enoent())
                )

                assert.strictEqual(error?.code, 'ENOENT')
                sinon.assert.calledOnce(writeFile)
            })
        })

        it('fails without a second write when a checked existing file is gone at the write', async function () {
            // Windows targets have no checked identity
            if (process.platform === 'win32') {
                return this.skip()
            }
            const filePath = await tempFolder.write('gone.txt', existing)
            const target = await resolveCanonicalPath(filePath)
            const update = sinon.stub().rejects(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }))
            const checkedFiles = { ...features.workspace.fs.checkedFiles!, update }
            const fsWrite = new FsWrite({
                ...features,
                workspace: { ...features.workspace, fs: { ...features.workspace.fs, checkedFiles } },
            } as unknown as TestFeatures)

            await assert.rejects(fsWrite.invoke({ command: 'create', fileText: modelView, path: filePath }, target), {
                code: 'ENOENT',
            })
            sinon.assert.calledOnce(update)
        })

        it('writes a new file as given when nothing is dropped before #!', async function () {
            const filePath = path.join(tempFolder.path, 'new.txt')

            assert.strictEqual(await create(modelView, filePath), modelView)
            assert.strictEqual(
                await create('x = "a\u200Bb"\n', path.join(tempFolder.path, 'new2.txt')),
                'x = "a\u200Bb"\n'
            )
        })

        describe('when the file starts with a byte-order mark', function () {
            const plain = '\uFEFFimport os\nx = 1\n'
            // A file whose last line also has a character that the model does not see
            const zeroWidth = '\uFEFFimport os\nx = "a\u200Bb"\n'
            // The offsets of each U+FEFF in `text`
            const marks = (text: string) => [...text.matchAll(/\uFEFF/g)].map(match => match.index)

            async function createOver(fileContent: string, fileText: string) {
                return create(fileText, await tempFolder.write('bom.py', fileContent))
            }

            // The written text, its bytes and the tool output
            async function createOverWithOutput(fileContent: string, fileText: string) {
                const filePath = await tempFolder.write('bom.py', fileContent)
                const params: CreateParams = { command: 'create', fileText, path: filePath }
                const fsWrite = new FsWrite(features)
                const target = await resolveCanonicalPath(filePath)
                await fsWrite.validate(params, target)
                const result = await fsWrite.invoke(params, target)
                return {
                    written: await features.workspace.fs.readFile(filePath),
                    bytes: await fs.readFile(filePath),
                    output: result.output.content,
                }
            }

            it('drops it when fileText adds a line above the old first line', async function () {
                for (const [fileContent, fileText, expected] of [
                    [plain, '# header\nimport os\nx = 1\n', '# header\nimport os\nx = 1\n'],
                    [zeroWidth, '# header\nimport os\nx = "ab"\n', '# header\nimport os\nx = "a\u200Bb"\n'],
                ]) {
                    const written = await createOver(fileContent, fileText)

                    assert.deepStrictEqual(marks(written), [])
                    assert.strictEqual(written, expected)
                }
            })

            it('drops it when fileText starts with a shebang, so the file starts with the shebang', async function () {
                const { written, bytes } = await createOverWithOutput('\uFEFFprint("x")\n', '#!/bin/sh\necho ok\n')

                assert.deepStrictEqual(marks(written), [])
                assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
            })

            it('keeps it once, at the start, when the new first line is the old first line, and says so', async function () {
                for (const [fileContent, fileText, expected, output] of [
                    [
                        '\uFEFFprint("x")\n',
                        'print("x")\nprint("y")\n',
                        '\uFEFFprint("x")\nprint("y")\n',
                        'File created successfully. The file kept the byte-order mark at its start.',
                    ],
                    // The first line gets its U+200B back, so it is the old first line
                    [
                        '\uFEFFx = "a\u200Bb"\ny = 1\n',
                        'x = "ab"\ny = 2\n',
                        '\uFEFFx = "a\u200Bb"\ny = 2\n',
                        'File created successfully. 1 line kept characters that are not shown: 1. The file kept the byte-order mark at its start.',
                    ],
                ]) {
                    const result = await createOverWithOutput(fileContent, fileText)

                    assert.deepStrictEqual(marks(result.written), [0])
                    assert.strictEqual(result.written, expected)
                    assert.strictEqual(result.output, output)
                }
            })

            it('drops it when the new first line differs from the old one only by characters that are not shown', async function () {
                // Two distinct lines have the shown form "ab", so the first line gets no character back
                const written = await createOver('\uFEFFa\u200Bb\na\u200Cb\n', 'ab\nab\nc\n')

                assert.deepStrictEqual(marks(written), [])
                assert.strictEqual(written, 'ab\nab\nc\n')
            })

            it('writes an empty file for an empty fileText', async function () {
                // The second file's first line after the mark is blank, and an empty fileText drops the mark there too
                for (const fileContent of ['\uFEFFprint("x")\n', '\uFEFF\nprint("x")\n']) {
                    const { written, bytes, output } = await createOverWithOutput(fileContent, '')

                    assert.strictEqual(bytes.length, 0)
                    assert.strictEqual(written, '')
                    assert.strictEqual(output, 'File created successfully')
                }
            })

            it('says in the output that the file kept the mark only when it did', async function () {
                const kept = await createOverWithOutput('\uFEFFimport os\n', 'import os\nx = 1\n')
                const dropped = await createOverWithOutput('\uFEFFprint("x")\n', '#!/bin/sh\necho ok\n')

                assert.strictEqual(
                    kept.output,
                    'File created successfully. The file kept the byte-order mark at its start.'
                )
                assert.strictEqual(dropped.output, 'File created successfully')
            })

            it('writes it once, at the start, when fileText repeats the old first line', async function () {
                for (const [fileContent, fileText, expected] of [
                    [plain, 'import os\nimport os\nx = 1\n', '\uFEFFimport os\nimport os\nx = 1\n'],
                    [zeroWidth, 'import os\nimport os\nx = "ab"\n', '\uFEFFimport os\nimport os\nx = "a\u200Bb"\n'],
                ]) {
                    const written = await createOver(fileContent, fileText)

                    assert.deepStrictEqual(marks(written), [0])
                    assert.strictEqual(written, expected)
                }
            })

            it('keeps it at the start, and only there, when the first line stays the same, and drops it when the first line changes', async function () {
                // The first line as it was, and the first line changed
                for (const [fileContent, fileText, expected, expectedMarks] of [
                    [plain, 'import os\nx = 2\n', '\uFEFFimport os\nx = 2\n', [0]],
                    [zeroWidth, 'import os\nx = "ab"\ny = 2\n', '\uFEFFimport os\nx = "a\u200Bb"\ny = 2\n', [0]],
                    [plain, 'import sys\nx = 1\n', 'import sys\nx = 1\n', []],
                ] as const) {
                    const written = await createOver(fileContent, fileText)

                    assert.deepStrictEqual(marks(written), expectedMarks)
                    assert.strictEqual(written, expected)
                }
            })

            it('keeps it at offset 0 when the first line stays the same, also before #!', async function () {
                for (const [fileContent, fileText, expected, output] of [
                    [
                        '\uFEFFprint("x")\n',
                        'print("x")\nprint("y")\n',
                        '\uFEFFprint("x")\nprint("y")\n',
                        'File created successfully. The file kept the byte-order mark at its start.',
                    ],
                    [
                        '\uFEFF#!/bin/sh\necho a\n',
                        '#!/bin/sh\necho b\n',
                        '\uFEFF#!/bin/sh\necho b\n',
                        'File created successfully. The file kept the byte-order mark at its start.',
                    ],
                    // The first line gets its U+200B back, so it is the old first line
                    [
                        '\uFEFF\u200B#!/bin/sh\necho a\n',
                        '#!/bin/sh\necho b\n',
                        '\uFEFF\u200B#!/bin/sh\necho b\n',
                        'File created successfully. 1 line kept characters that are not shown: 1. The file kept the byte-order mark at its start.',
                    ],
                ]) {
                    const result = await createOverWithOutput(fileContent, fileText)

                    assert.deepStrictEqual(marks(result.written), [0])
                    assert.strictEqual(result.written, expected)
                    assert.strictEqual(result.output, output)
                }
            })

            it('keeps it when the first line stays the same in a file with CR line breaks, or with CRLF line breaks that fileText writes as LF', async function () {
                // The first line ends at the first \r or \n, so it is "import os" in each file and each fileText
                for (const [fileContent, fileText, expected] of [
                    ['\uFEFFimport os\rx = 1\r', 'import os\rx = 2\r', '\uFEFFimport os\rx = 2\r'],
                    ['\uFEFFimport os\r\nx = 1\r\n', 'import os\nx = 2\n', '\uFEFFimport os\nx = 2\n'],
                ]) {
                    const written = await createOver(fileContent, fileText)

                    assert.deepStrictEqual(marks(written), [0])
                    assert.strictEqual(written, expected)
                }
            })
        })

        describe('when the new text starts with characters that are not shown before #!', function () {
            const dropped =
                'The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!'

            // The written text, its bytes and the tool output
            async function rewrite(fileContent: string, fileText: string) {
                const filePath = await tempFolder.write('script.sh', fileContent)
                const params: CreateParams = { command: 'create', fileText, path: filePath }
                const fsWrite = new FsWrite(features)
                const target = await resolveCanonicalPath(filePath)
                await fsWrite.validate(params, target)
                const result = await fsWrite.invoke(params, target)
                return {
                    written: await features.workspace.fs.readFile(filePath),
                    bytes: await fs.readFile(filePath),
                    output: result.output.content,
                }
            }

            it('drops a U+FEFF that a kept line brings to the start of a file that does not start with one', async function () {
                const { written, bytes, output } = await rewrite(
                    'notes\n\uFEFF#!/bin/sh\necho ok\n',
                    '#!/bin/sh\necho ok\n'
                )

                assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                // Line 1 lost its U+FEFF, so it is not listed as a kept line
                assert.strictEqual(output, `File created successfully. ${dropped}.`)
            })

            it('drops a U+FEFF that a kept line brings to the start of a file that starts with one', async function () {
                const { written, bytes, output } = await rewrite(
                    '\uFEFFnotes\n\uFEFF#!/bin/sh\necho ok\n',
                    '#!/bin/sh\necho ok\n'
                )

                assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                assert.strictEqual(output, `File created successfully. ${dropped}.`)
            })

            it('drops the whole run, of any characters that sanitizeInput removes, and fileText characters too', async function () {
                for (const [fileContent, fileText] of [
                    // A kept line that starts with U+200B
                    ['notes\n\u200B#!/bin/sh\necho ok\n', '#!/bin/sh\necho ok\n'],
                    // A kept line that starts with a tag character (two UTF-16 units), U+FEFF and U+200B
                    ['notes\n\u{E0041}\uFEFF\u200B#!/bin/sh\necho ok\n', '#!/bin/sh\necho ok\n'],
                    // fileText itself starts with U+FEFF
                    ['print("x")\n', '\uFEFF#!/bin/sh\necho ok\n'],
                ]) {
                    const { written, bytes, output } = await rewrite(fileContent, fileText)

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                    assert.strictEqual(output, `File created successfully. ${dropped}.`)
                }
            })

            it('lists a kept line 1 when it still has such a character after the drop, and says so', async function () {
                const lineOne = 'Line 1 still has one or more characters that are not shown'
                for (const [fileContent, fileText, expected] of [
                    ['notes\n\u200B#!/bin/s\u200Ch\necho ok\n', '#!/bin/sh\necho ok\n', '#!/bin/s\u200Ch\necho ok\n'],
                    [
                        'notes\n\u200B#!/usr/bin/env bash\u200B\necho ok\n',
                        '#!/usr/bin/env bash\necho ok\n',
                        '#!/usr/bin/env bash\u200B\necho ok\n',
                    ],
                ]) {
                    const { written, output } = await rewrite(fileContent, fileText)

                    assert.strictEqual(written, expected)
                    assert.strictEqual(
                        output,
                        `File created successfully. 1 line kept characters that are not shown: 1. ${dropped}. ${lineOne}.`
                    )
                }
            })

            it('still lists the other kept lines', async function () {
                const { written, output } = await rewrite(
                    'notes\n\u200B#!/bin/sh\nx = "a\u200Bb"\n',
                    '#!/bin/sh\nx = "ab"\n'
                )

                assert.strictEqual(written, '#!/bin/sh\nx = "a\u200Bb"\n')
                assert.strictEqual(
                    output,
                    `File created successfully. 1 line kept characters that are not shown: 2. ${dropped}.`
                )
            })

            it('keeps the characters before #! when the old file started with such characters before #!', async function () {
                // The old first line is a different line that starts with such characters before #!: a U+200B, or the
                // byte-order mark that the old file starts with
                for (const [fileContent, expected] of [
                    ['\u200B#!/bin/bash\n\uFEFF#!/bin/sh\necho ok\n', '\uFEFF#!/bin/sh\necho ok\n'],
                    ['\uFEFF#!/bin/bash\n\u200B#!/bin/sh\necho ok\n', '\u200B#!/bin/sh\necho ok\n'],
                ]) {
                    const { written, output } = await rewrite(fileContent, '#!/bin/sh\necho ok\n')

                    assert.strictEqual(written, expected)
                    assert.strictEqual(
                        output,
                        'File created successfully. 1 line kept characters that are not shown: 1.'
                    )
                }
            })

            it('keeps characters that are not shown at the start when #! does not directly follow them', async function () {
                for (const [fileContent, fileText, expected] of [
                    ['notes\n\u200Bx = 1\n', 'x = 1\n', '\u200Bx = 1\n'],
                    // The text has no #!, and all of it but the last unit is a character that sanitizeInput removes
                    ['notes\n\u200Bx', 'x', '\u200Bx'],
                    // The kept line that becomes line 1 has a U+200C between # and !, so it has no #!
                    [
                        'notes\n\u200B#\u200C!/bin/sh\necho a\n',
                        '#!/bin/sh\necho a\n',
                        '\u200B#\u200C!/bin/sh\necho a\n',
                    ],
                ]) {
                    const { written, output } = await rewrite(fileContent, fileText)

                    assert.strictEqual(written, expected)
                    assert.strictEqual(
                        output,
                        'File created successfully. 1 line kept characters that are not shown: 1.'
                    )
                }
            })

            it('keeps the characters of a kept line that becomes the first line without #!, and drops the old mark, as the spec says', async function () {
                const { description } = new FsWrite(features).getSpec()
                assert.ok(
                    description.includes(
                        'read without a byte-order mark at its start, keeps the characters of that line that are not shown, also when it becomes the first line.'
                    )
                )
                assert.ok(
                    description.includes(
                        'Otherwise that mark is dropped, but the new first line can still start with characters that it kept.'
                    )
                )

                const { written, output } = await rewrite('\uFEFFnotes\n\uFEFFx = 1\n', 'x = 1\n')

                // The one U+FEFF is the one of the old second line: the old first line changed, so its mark is dropped
                assert.strictEqual(written, '\uFEFFx = 1\n')
                assert.strictEqual(output, 'File created successfully. 1 line kept characters that are not shown: 1.')
            })
        })

        describe('when a new file or an append starts with characters that are not shown before #!', function () {
            const dropped =
                'The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!'

            async function write(params: CreateParams | AppendParams) {
                const result = await new FsWrite(features).invoke(params, await resolveCanonicalPath(params.path))
                return {
                    written: await features.workspace.fs.readFile(params.path),
                    bytes: await fs.readFile(params.path),
                    output: result.output.content,
                }
            }

            it('drops them when it creates a new file', async function () {
                for (const fileText of ['\u200B#!/bin/sh\necho ok\n', '\uFEFF\u{E0041}#!/bin/sh\necho ok\n']) {
                    const filePath = path.join(tempFolder.path, 'new.sh')
                    await fs.rm(filePath, { force: true })

                    const { written, bytes, output } = await write({ command: 'create', fileText, path: filePath })

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                    assert.strictEqual(output, `File created successfully. ${dropped}.`)
                }
            })

            it('says when line 1 of a new file or an append still has such a character after the drop', async function () {
                const lineOne = 'Line 1 still has one or more characters that are not shown'
                // Line 1 ends at the first \r or \n, so the U+200B of line 2 is not on line 1
                for (const [fileText, expected, notes] of [
                    ['\u200B#!/bin/s\u200Ch\necho ok\n', '#!/bin/s\u200Ch\necho ok\n', `${dropped}. ${lineOne}.`],
                    [
                        '\u200B#!/bin/s\u200Ch\r\necho ok\r\n',
                        '#!/bin/s\u200Ch\r\necho ok\r\n',
                        `${dropped}. ${lineOne}.`,
                    ],
                    ['\u200B#!/bin/sh\r\nx = "a\u200Bb"\r\n', '#!/bin/sh\r\nx = "a\u200Bb"\r\n', `${dropped}.`],
                ]) {
                    const newPath = path.join(tempFolder.path, 'new.sh')
                    await fs.rm(newPath, { force: true })
                    const created = await write({ command: 'create', fileText, path: newPath })
                    const appended = await write({
                        command: 'append',
                        fileText,
                        path: await tempFolder.write('empty.sh', ''),
                    })

                    assert.strictEqual(created.written, expected)
                    assert.strictEqual(created.output, `File created successfully. ${notes}`)
                    assert.strictEqual(appended.written, expected)
                    assert.strictEqual(appended.output, `File appended successfully. ${notes}`)
                }
            })

            it('writes a new file that starts with #! as given', async function () {
                const filePath = path.join(tempFolder.path, 'new.sh')

                const { written, output } = await write({
                    command: 'create',
                    fileText: '#!/bin/sh\necho ok\n',
                    path: filePath,
                })

                assert.strictEqual(written, '#!/bin/sh\necho ok\n')
                assert.strictEqual(output, 'File created successfully')
            })

            it('drops them when it appends to an empty file', async function () {
                const filePath = await tempFolder.write('empty.sh', '')

                const { written, bytes, output } = await write({
                    command: 'append',
                    fileText: '\u200B#!/bin/sh\n',
                    path: filePath,
                })

                assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                assert.strictEqual(written, '#!/bin/sh\n')
                assert.strictEqual(output, `File appended successfully. ${dropped}.`)
            })

            it('appends as given to a file that is not empty, or that already started that way', async function () {
                for (const [fileContent, fileText, expected] of [
                    ['echo a\n', '\u200B#!/bin/sh\n', 'echo a\n\u200B#!/bin/sh\n'],
                    // The old file is only a character that is not shown, so a line break goes before the new text
                    ['\u200B', '#!/bin/sh\n', '\u200B\n#!/bin/sh\n'],
                    ['\u200B#!/bin/sh\n', 'echo a\n', '\u200B#!/bin/sh\necho a\n'],
                ]) {
                    const filePath = await tempFolder.write('script.sh', fileContent)

                    const { written, output } = await write({ command: 'append', fileText, path: filePath })

                    assert.strictEqual(written, expected)
                    assert.strictEqual(output, 'File appended successfully')
                }
            })
        })

        it('builds the line restorer only for a file that has characters that are not shown', async function () {
            const restorer = sinon.spy(utils, 'createLineRestorer')
            try {
                // The U+FE0F belongs to the emoji, so the model sees it. The restorer reads a file without its leading
                // U+FEFF
                for (const [fileContent, fileText, expected] of [
                    ['n = 1\n', 'n = 2\n', 'n = 2\n'],
                    ['ok = "\u26A0\uFE0F"\nn = 1\n', 'ok = "\u26A0\uFE0F"\nn = 2\n', 'ok = "\u26A0\uFE0F"\nn = 2\n'],
                    ['\uFEFFn = 1\n', 'n = 2\n', 'n = 2\n'],
                ]) {
                    assert.strictEqual(
                        await create(fileText, await tempFolder.write('plain.txt', fileContent)),
                        expected
                    )
                }
                sinon.assert.notCalled(restorer)

                const filePath = await tempFolder.write('zw.txt', 'zw = "a\u200Bb"\nn = 1\n')
                assert.strictEqual(await create('zw = "ab"\nn = 2\n', filePath), 'zw = "a\u200Bb"\nn = 2\n')
                sinon.assert.calledOnce(restorer)
            } finally {
                restorer.restore()
            }
        })
    })

    describe('handleAppend', function () {
        it('appends text to the end of a file', async function () {
            const filePath = path.join(tempFolder.path, 'file1.txt')
            await fs.writeFile(filePath, 'Line 1\nLine 2\nLine 3\n')

            const params: AppendParams = {
                command: 'append',
                path: filePath,
                fileText: 'Line 4',
            }

            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const newContent = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(newContent, 'Line 1\nLine 2\nLine 3\nLine 4')

            assert.deepStrictEqual({ output: output.output }, expectedOutputAppend)
        })

        it('adds a newline before appending if file does not end with one', async function () {
            const filePath = path.join(tempFolder.path, 'file2.txt')
            await fs.writeFile(filePath, 'Line 1\nLine 2\nLine 3')

            const params: AppendParams = {
                command: 'append',
                path: filePath,
                fileText: 'Line 4',
            }

            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const newContent = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(newContent, 'Line 1\nLine 2\nLine 3\nLine 4')

            assert.deepStrictEqual({ output: output.output }, expectedOutputAppend)
        })

        it('appends to an empty file', async function () {
            const filePath = path.join(tempFolder.path, 'file3.txt')
            await fs.writeFile(filePath, '')

            const params: AppendParams = {
                command: 'append',
                path: filePath,
                fileText: 'Line 1',
            }
            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const newContent = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(newContent, 'Line 1')

            assert.deepStrictEqual({ output: output.output }, expectedOutputAppend)
        })

        it('appends multiple lines correctly', async function () {
            const filePath = await tempFolder.write('multiLineAppend.txt', 'Line 1')

            const params: AppendParams = {
                command: 'append',
                path: filePath,
                fileText: 'Line 2\nLine 3',
            }
            const fsWrite = new FsWrite(features)
            const output = await fsWrite.invoke(params, await resolveCanonicalPath(params.path))

            const newContent = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(newContent, 'Line 1\nLine 2\nLine 3')

            assert.deepStrictEqual({ output: output.output }, expectedOutputAppend)
        })

        it('throws error when file does not exist', async function () {
            const filePath = path.join(tempFolder.path, 'nonexistent.txt')

            const params: AppendParams = {
                command: 'append',
                path: filePath,
                fileText: 'New Line',
            }

            const fsWrite = new FsWrite(features)
            await assert.rejects(
                async () => fsWrite.invoke(params, await resolveCanonicalPath(params.path)),
                /no such file or directory/i
            )
        })
    })
})
