import { testFolder } from '@aws/lsp-core'
import * as path from 'path'
import * as assert from 'assert'
import * as fs from 'fs/promises'
import { InvokeOutput } from './toolShared'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import { Workspace } from '@aws/language-server-runtimes/server-interface'
import { StubbedInstance } from 'ts-sinon'
import { FsReplace, ReplaceParams } from './fsReplace'
import * as os from 'os'
import { withCheckedFileOperations, checkedTarget } from './checkedFileFixtures.test'
import * as sinon from 'sinon'
import * as utils from '../../../shared/utils'

describe('FsReplace Tool', function () {
    let tempFolder: testFolder.TestFolder
    let features: TestFeatures
    const expectedOutput: InvokeOutput = {
        output: {
            kind: 'text',
            content: 'File updated successfully',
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
    })

    afterEach(async function () {
        await tempFolder.clear()
    })

    after(async function () {
        await tempFolder.delete()
    })

    it('says in the spec when it drops characters that are not shown before #! at the start of the file', function () {
        const { description } = new FsReplace(features).getSpec()

        assert.ok(
            description.includes(
                '- After all diffs, when the file starts with characters that are not shown, which you cannot see, directly followed by `#!`, and it did not start that way before the diffs, those characters are dropped so that the file starts with `#!`\n'
            )
        )
    })

    describe('handleReplace', async function () {
        before(async function () {
            tempFolder = await testFolder.TestFolder.create()
        })

        it('replaces a single occurrence of a string', async function () {
            const filePath = path.join(tempFolder.path, 'file1.txt')
            await fs.writeFile(filePath, 'Hello World')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'Hello',
                        newStr: 'Goodbye',
                    },
                ],
            }
            const fsReplace = new FsReplace(features)
            const output = await fsReplace.invoke(params, await checkedTarget(params.path))

            const content = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(content, 'Goodbye World')

            assert.deepStrictEqual(output.output, expectedOutput.output)
        })

        it('throws error when no matches are found', async function () {
            const filePath = await tempFolder.write('file1.txt', 'some text is here')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'Invalid',
                        newStr: 'Goodbye',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await assert.rejects(
                async () => fsReplace.invoke(params, await checkedTarget(params.path)),
                /No occurrences of "Invalid" were found/
            )
        })

        it('throws error when multiple matches are found', async function () {
            const filePath = path.join(tempFolder.path, 'file2.txt')
            await fs.writeFile(filePath, 'Hello Hello World')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'Hello',
                        newStr: 'Goodbye',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await assert.rejects(
                async () => fsReplace.invoke(params, await checkedTarget(params.path)),
                /Multiple occurrences of "Hello" were found when only 1 is expected/
            )
        })

        it('handles regular expression special characters correctly', async function () {
            const filePath = path.join(tempFolder.path, 'file3.txt')
            await fs.writeFile(filePath, 'Text with special chars: .*+?^${}()|[]\\')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: '.*+?^${}()|[]\\',
                        newStr: 'REPLACED',
                    },
                ],
            }
            const fsReplace = new FsReplace(features)
            const output = await fsReplace.invoke(params, await checkedTarget(params.path))

            const content = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(content, 'Text with special chars: REPLACED')

            assert.deepStrictEqual(output.output, expectedOutput.output)
        })

        it('preserves whitespace and newlines during replacement', async function () {
            const filePath = path.join(tempFolder.path, 'file4.txt')
            await fs.writeFile(filePath, 'Line 1\n  Indented line\nLine 3')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: '  Indented line\n',
                        newStr: '    Double indented\n',
                    },
                ],
            }
            const fsReplace = new FsReplace(features)
            const output = await fsReplace.invoke(params, await checkedTarget(params.path))

            const content = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(content, 'Line 1\n    Double indented\nLine 3')

            assert.deepStrictEqual(output.output, expectedOutput.output)
        })
    })

    describe('getStrReplaceContent', function () {
        it('preserves CRLF line endings in file when oldStr uses LF', async () => {
            const filePath = await tempFolder.write('test1.txt', 'before\r\nline 1\r\nline 2\r\nline 3\r\nafter')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'line 1\nline 2\nline 3',
                        newStr: 'new line 1\nnew line 2\nnew line 3',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'before\r\nnew line 1\r\nnew line 2\r\nnew line 3\r\nafter')
        })

        it('preserves LF line endings in file when oldStr uses CRLF', async () => {
            const filePath = await tempFolder.write('test2.txt', 'before\nline 1\nline 2\nline 3\nafter')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'line 1\r\nline 2\r\nline 3',
                        newStr: 'new line 1\r\nnew line 2\r\nnew line 3',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'before\nnew line 1\nnew line 2\nnew line 3\nafter')
        })

        it('preserves CR line endings in file when oldStr uses LF', async () => {
            const filePath = await tempFolder.write('test3.txt', 'before\rline 1\rline 2\rline 3\rafter')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'line 1\nline 2\nline 3',
                        newStr: 'new line 1\nnew line 2\nnew line 3',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'before\rnew line 1\rnew line 2\rnew line 3\rafter')
        })

        it('handles mixed line endings in newStr by normalizing to file line ending', async () => {
            const filePath = await tempFolder.write('test4.txt', 'before\r\nline 1\r\nline 2\r\nafter')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'line 1\nline 2',
                        newStr: 'new line 1\r\nnew line 2\nnew line 3\rend',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'before\r\nnew line 1\r\nnew line 2\r\nnew line 3\r\nend\r\nafter')
        })

        it('handles content with no line endings', async () => {
            const filePath = await tempFolder.write('test5.txt', 'before simple text after')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'simple text',
                        newStr: 'replacement',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'before replacement after')
        })

        it('uses OS default line ending when file has no line endings and adding new lines', async () => {
            const filePath = await tempFolder.write('test6.txt', 'before text after')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'text',
                        newStr: 'line 1\nline 2',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, `before line 1${os.EOL}line 2 after`)
        })

        it('preserves line endings when only portion of line is replaced', async () => {
            const filePath = await tempFolder.write('test8.txt', 'start\r\nprefix middle suffix\r\nend')

            const params: ReplaceParams = {
                path: filePath,
                diffs: [
                    {
                        oldStr: 'middle',
                        newStr: 'center',
                    },
                ],
            }

            const fsReplace = new FsReplace(features)
            await fsReplace.invoke(params, await checkedTarget(params.path))

            const result = await features.workspace.fs.readFile(filePath)
            assert.strictEqual(result, 'start\r\nprefix center suffix\r\nend')
        })
    })

    describe('when the file has characters that the model does not see', function () {
        async function replace(fileText: string, oldStr: string, newStr: string) {
            const filePath = await tempFolder.write('invisible.txt', fileText)
            const params: ReplaceParams = { path: filePath, diffs: [{ oldStr, newStr }] }
            await new FsReplace(features).invoke(params, await checkedTarget(params.path))
            return features.workspace.fs.readFile(filePath)
        }

        it('replaces text with U+FEFF inside it and keeps the U+FEFF before it', async function () {
            const result = await replace('\uFEFFlet x = "a\uFEFFb"\nnext', 'x = "ab"', 'x = "c"')

            assert.strictEqual(result, '\uFEFFlet x = "c"\nnext')
        })

        it('replaces text with an emoji that has U+200D', async function () {
            const result = await replace(
                'say("\u{1F469}\u200D\u{1F4BB} hi")\nend',
                'say("\u{1F469}\u{1F4BB} hi")',
                'say("\u{1F469}\u200D\u{1F4BB} bye")'
            )

            assert.strictEqual(result, 'say("\u{1F469}\u200D\u{1F4BB} bye")\nend')
        })

        it('keeps them on the matched lines that newStr leaves unchanged, and a changed line gets none', async function () {
            const result = await replace('say("👩\u200D💻")\nx = a\u200Bb', 'say("👩💻")\nx = ab', 'say("👩💻")\nx = c')

            assert.strictEqual(result, 'say("👩\u200D💻")\nx = c')
        })

        it('removes a character that an exact match names in oldStr and newStr leaves out', async function () {
            const result = await replace(
                'say("👩\u200D💻")\nx = a\u200Bb',
                'say("👩\u200D💻")\nx = a\u200Bb',
                'say("👩💻")\nx = ab'
            )

            assert.strictEqual(result, 'say("👩💻")\nx = ab')
        })

        it('replaces text with a tag character inside it', async function () {
            const result = await replace('a\u{E0041}b c', 'ab', 'x')

            assert.strictEqual(result, 'x c')
        })

        for (const [name, char] of [
            ['U+200C', '\u200C'],
            ['U+00AD', '\u00AD'],
            ['an ideographic variation selector', '\u{E0100}'],
            ['U+202F', '\u202F'],
        ]) {
            it(`replaces text with ${name} inside it and keeps the one after it`, async function () {
                const result = await replace(`(\u845B${char}1)${char}2`, '(\u845B1)', '[x]')

                assert.strictEqual(result, `[x]${char}2`)
            })
        }

        it('keeps the presentation selector of an emoji in the text that it matches', async function () {
            assert.strictEqual(await replace('\u26A0\uFE0F a\u200Bb', '\u26A0\uFE0F ab', 'ok'), 'ok')
            await assert.rejects(replace('\u26A0\uFE0F a\u200Bb', '\u26A0 ab', 'ok'), /No occurrences of/)
        })

        it('keeps the line endings of the file', async function () {
            const result = await replace('a\r\nb\u200Bc\r\nd', 'a\nbc', 'a\ne')

            assert.strictEqual(result, 'a\r\ne\r\nd')
        })

        it('takes the line ending from the file text without those characters', async function () {
            // The U+200B between \r and \n of the first line does not make the line ending \r
            const result = await replace('x\r\u200B\ny\r\nz', 'y\nz', 'Q')

            assert.strictEqual(result, 'x\r\u200B\nQ')
        })

        it('throws when the text matches more than once without those characters', async function () {
            await assert.rejects(
                replace('a\u200Bb a\u200Cb', 'ab', 'x'),
                /Multiple occurrences of "ab" were found when only 1 is expected/
            )
        })

        it('throws and changes nothing when an exact match is one of more matches without those characters', async function () {
            const filePath = await tempFolder.write('invisible.txt', 'ab a\u200Bb')
            const params: ReplaceParams = { path: filePath, diffs: [{ oldStr: 'ab', newStr: 'x' }] }

            await assert.rejects(
                new FsReplace(features).invoke(params, await checkedTarget(params.path)),
                /Multiple occurrences of "ab" were found when only 1 is expected/
            )
            assert.strictEqual(await features.workspace.fs.readFile(filePath), 'ab a\u200Bb')
        })

        it('uses an exact match when the text without those characters has one match', async function () {
            assert.strictEqual(await replace('ab c\u200Bd', 'ab', 'x'), 'x c\u200Bd')
        })

        it('uses the exact match of an oldStr that has those characters', async function () {
            assert.strictEqual(await replace('co\u00ADop coop', 'co\u00ADop', 'coop'), 'coop coop')
            // The U+FE0F after b is removed, so the text without those characters has no match
            assert.strictEqual(await replace('b\uFE0F a', '\uFE0F a', 'x'), 'bx')
        })

        it('throws and changes nothing when the one match without those characters is not at the exact match', async function () {
            // Each exact match has a U+FE0F that is removed there. In the text without them, the one match has a U+FE0F
            // that belongs to an emoji
            for (const [fileText, oldStr] of [
                ['b\uFE0F a \u26A0\uFE0F\u200B a', '\uFE0F a'],
                ['a 1\uFE0Fz a\u200B 1\uFE0F\u20E3', 'a 1\uFE0F'],
            ]) {
                const filePath = await tempFolder.write('invisible.txt', fileText)
                const params: ReplaceParams = { path: filePath, diffs: [{ oldStr, newStr: 'x' }] }

                await assert.rejects(
                    new FsReplace(features).invoke(params, await checkedTarget(params.path)),
                    (error: Error) =>
                        error.message.includes(`Multiple occurrences of "${oldStr}" were found when only 1 is expected`)
                )
                assert.strictEqual(await features.workspace.fs.readFile(filePath), fileText)
            }
        })

        it('throws and changes nothing when an oldStr that starts or ends inside an emoji matches twice without those characters', async function () {
            // In oldStr alone each U+FE0F is removed; in the file it belongs to an emoji, so it stays
            for (const [fileText, oldStr] of [
                ['\u26A0\uFE0F a \u26A0\uFE0F\u200B a', '\uFE0F a'],
                ['a 1\uFE0F\u20E3 a\u200B 1\uFE0F\u20E3', 'a 1\uFE0F'],
            ]) {
                const filePath = await tempFolder.write('invisible.txt', fileText)
                const params: ReplaceParams = { path: filePath, diffs: [{ oldStr, newStr: 'x' }] }

                await assert.rejects(
                    new FsReplace(features).invoke(params, await checkedTarget(params.path)),
                    (error: Error) =>
                        error.message.includes(`Multiple occurrences of "${oldStr}" were found when only 1 is expected`)
                )
                assert.strictEqual(await features.workspace.fs.readFile(filePath), fileText)
            }
        })

        describe('the tool output and the debug log', function () {
            async function replaceWithOutput(fileText: string, diffs: ReplaceParams['diffs']) {
                const filePath = await tempFolder.write('invisible.txt', fileText)
                const debug = features.logging.debug
                debug.resetHistory()
                const result = await new FsReplace(features).invoke(
                    { path: filePath, diffs },
                    await checkedTarget(filePath)
                )
                const keptLogs = debug.getCalls().filter(call => String(call.args[0]).includes('not shown'))
                return {
                    output: result.output.content,
                    keptLogs: keptLogs.map(call => String(call.args[0])),
                    content: await features.workspace.fs.readFile(filePath),
                    bytes: await fs.readFile(filePath),
                }
            }

            it('counts the lines of the new text that kept characters that are not shown', async function () {
                const { output, keptLogs, content } = await replaceWithOutput('say("👩\u200D💻")\nx = a\u200Bb', [
                    { oldStr: 'say("👩💻")\nx = ab', newStr: 'say("👩💻")\nx = c' },
                ])

                assert.strictEqual(content, 'say("👩\u200D💻")\nx = c')
                assert.strictEqual(
                    output,
                    'File updated successfully. 1 line of the new text kept characters that are not shown.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsReplace: 1 line of the new text kept characters that are not shown',
                ])
            })

            it('counts the lines over all diffs', async function () {
                const { output, keptLogs } = await replaceWithOutput('p = a\u200Bb\nq = 1\nr = c\u00ADd\ns = 2', [
                    { oldStr: 'p = ab\nq = 1', newStr: 'p = ab\nq = 3' },
                    { oldStr: 'r = cd\ns = 2', newStr: 'r = cd\ns = 4' },
                ])

                assert.strictEqual(
                    output,
                    'File updated successfully. 2 lines of the new text kept characters that are not shown.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsReplace: 2 lines of the new text kept characters that are not shown',
                ])
            })

            it('does not count a line that a later diff changes', async function () {
                const { output, keptLogs, content } = await replaceWithOutput('p = a\u200Bb\nq = 1\n', [
                    { oldStr: 'p = ab\nq = 1', newStr: 'p = ab\nq = 2' },
                    { oldStr: 'p = ab', newStr: 'p = AB' },
                ])

                assert.strictEqual(content, 'p = AB\nq = 2\n')
                assert.strictEqual(output, 'File updated successfully')
                assert.deepStrictEqual(keptLogs, [])
            })

            it('counts once a line that two diffs restore', async function () {
                const { output, keptLogs, content } = await replaceWithOutput('p = a\u200Bb\nq = 1\nr = 2\n', [
                    { oldStr: 'p = ab\nq = 1', newStr: 'p = ab\nq = 3' },
                    { oldStr: 'p = ab\nq = 3\nr = 2', newStr: 'p = ab\nq = 3\nr = 4' },
                ])

                assert.strictEqual(content, 'p = a\u200Bb\nq = 3\nr = 4\n')
                assert.strictEqual(
                    output,
                    'File updated successfully. 1 line of the new text kept characters that are not shown.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsReplace: 1 line of the new text kept characters that are not shown',
                ])
            })

            it('finds a counted line where it moves when later diffs change the text around it', async function () {
                const kept = 'File updated successfully. 1 line of the new text kept characters that are not shown.'
                // In each row the first diff restores the line "b = xy" and adds a line after it
                const restore = { oldStr: 'b = xy', newStr: 'b = xy\nc = 2' }
                for (const [diffs, expected, output] of [
                    // The second diff makes the first line longer. The third diff changes only the first line, which
                    // now covers the offsets where the restored line was before the second diff
                    [
                        [restore, { oldStr: 'a = 1', newStr: 'a = 1000000' }, { oldStr: '1000000', newStr: '2' }],
                        'a = 2\nb = x\u200By\nc = 2\n',
                        kept,
                    ],
                    // The second diff makes the first line longer. The third diff changes the restored line where it is
                    // now
                    [
                        [
                            restore,
                            { oldStr: 'a = 1', newStr: 'a = 10000000000' },
                            { oldStr: 'b = xy', newStr: 'b = zz' },
                        ],
                        'a = 10000000000\nb = zz\nc = 2\n',
                        'File updated successfully',
                    ],
                    // The second diff removes the first line, so its match ends where the restored line starts. The
                    // third diff's match starts where the restored line ends. Both leave the restored line whole
                    [
                        [restore, { oldStr: 'a = 1\n', newStr: '' }, { oldStr: '\nc = 2', newStr: ' # x\nc = 3' }],
                        'b = x\u200By # x\nc = 3\n',
                        kept,
                    ],
                ] as const) {
                    const result = await replaceWithOutput('a = 1\nb = x\u200By\n', [...diffs])

                    assert.strictEqual(result.content, expected)
                    assert.strictEqual(result.output, output)
                }
            })

            it('stays "File updated successfully" with no debug line about characters that are not shown when no line kept such characters', async function () {
                const sanitizedMatch = await replaceWithOutput('let x = "a\uFEFFb"\nnext', [
                    { oldStr: 'x = "ab"', newStr: 'x = "c"' },
                ])
                const exactMatch = await replaceWithOutput('a\u200Bb\nc', [{ oldStr: 'c', newStr: 'd' }])

                for (const { output, keptLogs } of [sanitizedMatch, exactMatch]) {
                    assert.strictEqual(output, 'File updated successfully')
                    assert.deepStrictEqual(keptLogs, [])
                }
            })

            it('keeps the characters of an unchanged line when newStr leaves out a U+FE0F that the model sees', async function () {
                // The first line of the match starts with the U+FE0F of the warning sign before the match
                const { output, keptLogs, content } = await replaceWithOutput('\u26A0\uFE0F\u200Babc\nx = a\u200Bb', [
                    { oldStr: '\uFE0Fabc\nx = ab', newStr: 'abc\nx = ab' },
                ])

                assert.strictEqual(content, '\u26A0abc\nx = a\u200Bb')
                assert.strictEqual(
                    output,
                    'File updated successfully. 1 line of the new text kept characters that are not shown.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsReplace: 1 line of the new text kept characters that are not shown',
                ])
            })

            it('keeps no character on a line whose new neighbors would make that character show', async function () {
                // The line has a U+FE0F that is removed where it was; after the warning sign (the line moves up), or
                // before the U+20E3 (the line after it goes), it would belong to an emoji
                for (const [fileText, oldStr, newStr, expected] of [
                    ['\u26A0X\n\uFE0F\u200Babc', 'X\nabc', 'abc', '\u26A0abc'],
                    ['a\u200B1\uFE0F\nX\u20E3', 'a1\nX', 'a1', 'a1\u20E3'],
                ]) {
                    const { output, keptLogs, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                    assert.strictEqual(content, expected)
                    assert.strictEqual(output, 'File updated successfully')
                    assert.deepStrictEqual(keptLogs, [])
                }
            })

            it('keeps the characters of the other lines when only the first or the last line of newStr would make a character show', async function () {
                const kept = 'File updated successfully. 1 line of the new text kept characters that are not shown.'
                for (const [fileText, oldStr, newStr, expected] of [
                    // Restored, the first line would put its U+FE0F after the warning sign, where it shows. The last
                    // line keeps its U+200D
                    [
                        '\u26A0X\n\uFE0F\u200Babc\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                        'X\nabc\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        'abc\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        '\u26A0abc\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                    ],
                    // Restored, the last line would put its U+FE0F before the U+20E3, where it shows. The first line
                    // keeps its U+200D
                    [
                        'say("\uD83D\uDC69\u200D\uD83D\uDCBB")\na\u200B1\uFE0F\nX\u20E3\n',
                        'say("\uD83D\uDC69\uD83D\uDCBB")\na1\nX',
                        'say("\uD83D\uDC69\uD83D\uDCBB")\na1',
                        'say("\uD83D\uDC69\u200D\uD83D\uDCBB")\na1\u20E3\n',
                    ],
                    // As in the first row, with a first line of one UTF-16 unit
                    [
                        '\u26A0X\n\uFE0F\u200Bc\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                        'X\nc\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        'c\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        '\u26A0c\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                    ],
                ]) {
                    const { output, keptLogs, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                    assert.strictEqual(content, expected)
                    assert.strictEqual(output, kept)
                    assert.deepStrictEqual(keptLogs, [
                        'fsReplace: 1 line of the new text kept characters that are not shown',
                    ])
                }
            })

            it('keeps the characters of a middle line when both the first and the last line of newStr would make a character show', async function () {
                // Restored, the first line would put its U+FE0F after the warning sign and the last line its U+FE0F
                // before the U+20E3, where each shows. The middle line keeps its U+200D
                const { output, keptLogs, content } = await replaceWithOutput(
                    '\u26A0X\n\uFE0F\u200Babc\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\nk = 1\uFE0F\nY\u20E3\n',
                    [
                        {
                            oldStr: 'X\nabc\nsay("\uD83D\uDC69\uD83D\uDCBB")\nk = 1\nY',
                            newStr: 'abc\nsay("\uD83D\uDC69\uD83D\uDCBB")\nk = 1',
                        },
                    ]
                )

                assert.strictEqual(content, '\u26A0abc\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\nk = 1\u20E3\n')
                assert.strictEqual(
                    output,
                    'File updated successfully. 1 line of the new text kept characters that are not shown.'
                )
                assert.deepStrictEqual(keptLogs, [
                    'fsReplace: 1 line of the new text kept characters that are not shown',
                ])
            })

            describe('which lines of a diff keep characters when a first or a last line would make one show', function () {
                // The same text with CR LF line breaks, as the file has them; diffs use LF
                const crlf = (text: string) => text.replace(/\n/g, '\r\n')
                const counted = (lines: number) =>
                    `File updated successfully. ${lines} lines of the new text kept characters that are not shown.`

                async function check(
                    fileText: string,
                    oldStr: string,
                    newStr: string,
                    expected: string,
                    lines: number
                ) {
                    for (const [file, result] of [
                        [fileText, expected],
                        [crlf(fileText), crlf(expected)],
                    ]) {
                        const { output, content } = await replaceWithOutput(file, [{ oldStr, newStr }])

                        assert.strictEqual(content, result)
                        assert.strictEqual(output, counted(lines))
                    }
                }

                it('keeps the characters of the first, a middle and the last line when none of them would make one show', async function () {
                    await check(
                        'p = a\u200Bb\nq = c\u200Bd\nr = 1\ns = e\u200Bf\n',
                        'p = ab\nq = cd\nr = 1\ns = ef',
                        'p = ab\nq = cd\nr = 2\ns = ef',
                        'p = a\u200Bb\nq = c\u200Bd\nr = 2\ns = e\u200Bf\n',
                        3
                    )
                })

                it('keeps the characters of a middle and the last line when only the first line would make one show', async function () {
                    // Restored, the first line would put its U+FE0F after the warning sign, where it shows
                    await check(
                        '\u26A0X\n\uFE0F\u200Babc\nm = a\u200Bb\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                        'X\nabc\nm = ab\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        'abc\nm = ab\nsay("\uD83D\uDC69\uD83D\uDCBB")',
                        '\u26A0abc\nm = a\u200Bb\nsay("\uD83D\uDC69\u200D\uD83D\uDCBB")\n',
                        2
                    )
                })

                it('keeps the characters of the first and a middle line when only the last line would make one show', async function () {
                    // Restored, the last line would put its U+FE0F before the U+20E3, where it shows
                    await check(
                        'say("\uD83D\uDC69\u200D\uD83D\uDCBB")\nm = a\u200Bb\na\u200B1\uFE0F\nX\u20E3\n',
                        'say("\uD83D\uDC69\uD83D\uDCBB")\nm = ab\na1\nX',
                        'say("\uD83D\uDC69\uD83D\uDCBB")\nm = ab\na1',
                        'say("\uD83D\uDC69\u200D\uD83D\uDCBB")\nm = a\u200Bb\na1\u20E3\n',
                        2
                    )
                })
            })

            it('removes a U+FE0F that the model sees at the start or end of the match when newStr leaves it out', async function () {
                // Each U+FE0F belongs to an emoji that the match cuts (the warning sign before it, or the U+20E3 after
                // it), so the model sees it
                for (const [fileText, oldStr, newStr, expected] of [
                    ['\u26A0\uFE0F\u200Babc', '\uFE0Fabc', 'abc', '\u26A0abc'],
                    ['ab\u200Bc 1\uFE0F\u20E3', 'abc 1\uFE0F', 'abc 1', 'abc 1\u20E3'],
                    // The U+200B between \r and \n gives the matched text one more line than the text without it
                    ['x\r\n\u26A0\uFE0F\u200Babc\r\u200B\nd', '\uFE0Fabc\nd', 'abc\nd', 'x\r\n\u26A0abc\r\nd'],
                ]) {
                    const { output, keptLogs, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                    assert.strictEqual(content, expected)
                    assert.strictEqual(output, 'File updated successfully')
                    assert.deepStrictEqual(keptLogs, [])
                }
            })

            describe('when the file starts with a byte-order mark', function () {
                const dropped =
                    'The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!'

                it('drops the mark when newStr puts #! right after it, so the file starts with #!, and says so', async function () {
                    for (const [fileText, oldStr, newStr, expected, expectedOutput] of [
                        // An exact match
                        [
                            '\uFEFFimport os\n',
                            'import os',
                            '#!/usr/bin/env python3\nimport os',
                            '#!/usr/bin/env python3\nimport os\n',
                            `File updated successfully. ${dropped}.`,
                        ],
                        // A match in the text as the model reads it. The last line keeps its U+200B
                        [
                            '\uFEFFimport os\nx = "a\u200Bb"\n',
                            'import os\nx = "ab"',
                            '#!/usr/bin/env python3\nimport os\nx = "ab"',
                            '#!/usr/bin/env python3\nimport os\nx = "a\u200Bb"\n',
                            `File updated successfully. 1 line of the new text kept characters that are not shown. ${dropped}.`,
                        ],
                    ]) {
                        const { output, content, bytes } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                        assert.strictEqual(content, expected)
                        assert.strictEqual(output, expectedOutput)
                    }
                })

                it('keeps a mark that was before #! at the start of the file before the diffs', async function () {
                    const { output, content } = await replaceWithOutput('\uFEFF#!/bin/sh\necho a\n', [
                        { oldStr: 'echo a', newStr: 'echo b' },
                    ])

                    assert.strictEqual(content, '\uFEFF#!/bin/sh\necho b\n')
                    assert.strictEqual(output, 'File updated successfully')
                })

                it('does not count a kept line that starts with the dropped mark', async function () {
                    // The line "#!/bin/sh" gets back the U+FEFF before it, which then starts the file before #!
                    const { output, keptLogs, content } = await replaceWithOutput('X\n\uFEFF#!/bin/sh\n', [
                        { oldStr: 'X\n#!/bin/sh', newStr: '#!/bin/sh' },
                    ])

                    assert.strictEqual(content, '#!/bin/sh\n')
                    assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                    assert.deepStrictEqual(keptLogs, [])
                })

                it('keeps it at offset 0 when the diffs leave the first line as it is, also before #!', async function () {
                    for (const [fileText, oldStr, newStr, expected] of [
                        ['\uFEFFimport os\nx = 1\n', 'x = 1', 'x = 2', '\uFEFFimport os\nx = 2\n'],
                        ['\uFEFF#!/bin/sh\necho a\n', 'echo a', 'echo b', '\uFEFF#!/bin/sh\necho b\n'],
                        ['\uFEFF\u200B#!/bin/sh\necho a\n', 'echo a', 'echo b', '\uFEFF\u200B#!/bin/sh\necho b\n'],
                    ]) {
                        const { output, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.strictEqual(content.indexOf('\uFEFF'), 0)
                        assert.strictEqual(content, expected)
                        assert.strictEqual(output, 'File updated successfully')
                    }
                })
            })

            describe('when the file after the diffs starts with characters that are not shown before #!', function () {
                const dropped =
                    'The characters that are not shown before #! at the start of the file were dropped, so the file starts with #!'

                it('drops two U+FEFF that the file started with when newStr puts #! after them', async function () {
                    const { output, content, bytes } = await replaceWithOutput('\uFEFF\uFEFFimport os\n', [
                        { oldStr: 'import os', newStr: '#!/bin/sh\nimport os' },
                    ])

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(content, '#!/bin/sh\nimport os\n')
                    assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                })

                it('drops a U+FEFF and a U+200B that the file started with when newStr puts #! after them', async function () {
                    const { output, content, bytes } = await replaceWithOutput('\uFEFF\u200Bimport os\n', [
                        { oldStr: 'import os', newStr: '#!/bin/sh\nimport os' },
                    ])

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(content, '#!/bin/sh\nimport os\n')
                    assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                })

                it('drops the U+200B of a kept line that becomes line 1, and does not count that line', async function () {
                    const { output, keptLogs, content, bytes } = await replaceWithOutput(
                        'notes\n\u200B#!/bin/sh\necho ok\n',
                        [{ oldStr: 'notes\n#!/bin/sh', newStr: '#!/bin/sh' }]
                    )

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(content, '#!/bin/sh\necho ok\n')
                    assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                    assert.deepStrictEqual(keptLogs, [])
                })

                it('counts a kept line that becomes line 1 when the rest of it still has such a character, and says so', async function () {
                    const lineOne = 'Line 1 still has one or more characters that are not shown'
                    for (const [fileText, oldStr, newStr, expected] of [
                        [
                            'notes\n\u200B#!/bin/s\u200Ch\necho ok\n',
                            'notes\n#!/bin/sh',
                            '#!/bin/sh',
                            '#!/bin/s\u200Ch\necho ok\n',
                        ],
                        [
                            'notes\n\u200B#!/usr/bin/env bash\u200B\necho ok\n',
                            'notes\n#!/usr/bin/env bash\necho ok',
                            '#!/usr/bin/env bash\necho ok',
                            '#!/usr/bin/env bash\u200B\necho ok\n',
                        ],
                    ]) {
                        const { output, keptLogs, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.strictEqual(content, expected)
                        assert.strictEqual(
                            output,
                            `File updated successfully. 1 line of the new text kept characters that are not shown. ${dropped}. ${lineOne}.`
                        )
                        assert.deepStrictEqual(keptLogs, [
                            'fsReplace: 1 line of the new text kept characters that are not shown',
                        ])
                    }
                })

                it('says that line 1 still has such a character also when no counted line has it', async function () {
                    for (const [fileText, oldStr, newStr, expected] of [
                        // newStr puts the characters there, in an exact match
                        [
                            'import os\n',
                            'import os',
                            '\u200B#!/bin/s\u200Ch\nimport os',
                            '#!/bin/s\u200Ch\nimport os\n',
                        ],
                        // The U+200B after "bash" is after the match, so it is not part of the kept line
                        [
                            'notes\n\u200B#!/usr/bin/env bash\u200B\necho ok\n',
                            'notes\n#!/usr/bin/env bash',
                            '#!/usr/bin/env bash',
                            '#!/usr/bin/env bash\u200B\necho ok\n',
                        ],
                    ]) {
                        const { output, keptLogs, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.strictEqual(content, expected)
                        assert.strictEqual(
                            output,
                            `File updated successfully. ${dropped}. Line 1 still has one or more characters that are not shown.`
                        )
                        assert.deepStrictEqual(keptLogs, [])
                    }
                })

                it('gives the same count and notes for two calls that write the same file', async function () {
                    const fileText = 'notes\n\u200B#!/bin/s\u200Ch\necho ok\n'
                    // One diff that removes the first line in the text that the model reads, so the kept line starts at
                    // offset 0; or a diff that removes it exactly, then a match that starts after the U+200B
                    const oneDiff = await replaceWithOutput(fileText, [
                        { oldStr: 'notes\n#!/bin/sh', newStr: '#!/bin/sh' },
                    ])
                    const threeDiffs = await replaceWithOutput(fileText, [
                        { oldStr: 'notes\n', newStr: '' },
                        { oldStr: '#!/bin/sh\necho ok', newStr: '#!/bin/sh\necho ko' },
                        { oldStr: 'echo ko', newStr: 'echo ok' },
                    ])

                    assert.strictEqual(oneDiff.content, '#!/bin/s\u200Ch\necho ok\n')
                    assert.deepStrictEqual(threeDiffs.bytes, oneDiff.bytes)
                    assert.strictEqual(threeDiffs.output, oneDiff.output)
                    assert.strictEqual(
                        oneDiff.output,
                        `File updated successfully. 1 line of the new text kept characters that are not shown. ${dropped}. Line 1 still has one or more characters that are not shown.`
                    )
                })

                it('does not count a kept line that starts inside the dropped characters', async function () {
                    // The match starts after the U+FEFF, so the kept line "<U+200B>#!/bin/sh" starts at offset 1
                    const { output, keptLogs, content, bytes } = await replaceWithOutput(
                        '\uFEFFX\n\u200B#!/bin/sh\necho ok\n',
                        [{ oldStr: 'X\n#!/bin/sh', newStr: '#!/bin/sh' }]
                    )

                    assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                    assert.strictEqual(content, '#!/bin/sh\necho ok\n')
                    assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                    assert.deepStrictEqual(keptLogs, [])
                })

                it('still counts the other kept lines', async function () {
                    const { output, content } = await replaceWithOutput('notes\n\u200B#!/bin/sh\nx = a\u200Bb\n', [
                        { oldStr: 'notes\n#!/bin/sh\nx = ab', newStr: '#!/bin/sh\nx = ab' },
                    ])

                    assert.strictEqual(content, '#!/bin/sh\nx = a\u200Bb\n')
                    assert.strictEqual(
                        output,
                        `File updated successfully. 1 line of the new text kept characters that are not shown. ${dropped}.`
                    )
                })

                it('drops a run of any characters that sanitizeInput removes, and newStr characters too', async function () {
                    for (const [fileText, newStr] of [
                        // A tag character (two UTF-16 units)
                        ['\u{E0041}import os\n', '#!/bin/sh\nimport os'],
                        // A U+FE0F that no emoji is before, so sanitizeInput removes it
                        ['\uFE0Fimport os\n', '#!/bin/sh\nimport os'],
                        // newStr itself starts with U+FEFF, after the U+FEFF of the file
                        ['\uFEFFimport os\n', '\uFEFF#!/bin/sh\nimport os'],
                    ]) {
                        const { output, content, bytes } = await replaceWithOutput(fileText, [
                            { oldStr: 'import os', newStr },
                        ])

                        assert.deepStrictEqual([...bytes.subarray(0, 2)], [0x23, 0x21])
                        assert.strictEqual(content, '#!/bin/sh\nimport os\n')
                        assert.strictEqual(output, `File updated successfully. ${dropped}.`)
                    }
                })

                it('keeps characters that are not shown at the start when #! does not directly follow them', async function () {
                    for (const [fileText, oldStr, newStr, expected, expectedOutput] of [
                        // A kept line that starts with U+FEFF becomes line 1
                        [
                            'X\n\uFEFFfoo\n',
                            'X\nfoo',
                            'foo',
                            '\uFEFFfoo\n',
                            'File updated successfully. 1 line of the new text kept characters that are not shown.',
                        ],
                        // The kept line that becomes line 1 has a U+200C between # and !, so it has no #!
                        [
                            'X\n\u200B#\u200C!/bin/sh\n',
                            'X\n#!/bin/sh',
                            '#!/bin/sh',
                            '\u200B#\u200C!/bin/sh\n',
                            'File updated successfully. 1 line of the new text kept characters that are not shown.',
                        ],
                        // The text has no #!, and all of it but the last unit is a character that sanitizeInput removes
                        ['x\u200Ba', 'x', '', '\u200Ba', 'File updated successfully'],
                    ]) {
                        const { output, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.strictEqual(content, expected)
                        assert.strictEqual(output, expectedOutput)
                    }
                })

                it('keeps them when the file started with characters that are not shown before #!', async function () {
                    for (const [fileText, oldStr, newStr, expected] of [
                        ['\uFEFF#!/bin/sh\necho a\n', '#!/bin/sh', '#!/bin/bash', '\uFEFF#!/bin/bash\necho a\n'],
                        [
                            '\u200B#!/bin/sh\necho a\n',
                            '#!/bin/sh',
                            '\uFEFF#!/bin/sh',
                            '\u200B\uFEFF#!/bin/sh\necho a\n',
                        ],
                    ]) {
                        const { output, content } = await replaceWithOutput(fileText, [{ oldStr, newStr }])

                        assert.strictEqual(content, expected)
                        assert.strictEqual(output, 'File updated successfully')
                    }
                })
            })
        })

        it('throws when the text is not found with or without those characters', async function () {
            await assert.rejects(replace('a\u200Bb', 'zz', 'x'), /No occurrences of "zz" were found/)
        })

        it('builds the text without those characters only for a file that has some', async function () {
            const view = sinon.spy(utils, 'sanitizeInputWithOffsets')
            try {
                await assert.rejects(replace('plain \u26A0\uFE0F text', 'zz', 'x'), /No occurrences of "zz" were found/)
                assert.strictEqual(await replace('plain \u26A0\uFE0F text', 'plain', 'x'), 'x \u26A0\uFE0F text')
                sinon.assert.notCalled(view)

                await assert.rejects(replace('a\u200Bb', 'zz', 'x'), /No occurrences of "zz" were found/)
                sinon.assert.calledOnce(view)
            } finally {
                view.restore()
            }
        })
    })
})
