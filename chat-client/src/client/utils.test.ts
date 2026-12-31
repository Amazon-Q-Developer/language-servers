import * as assert from 'assert'
import * as fs from 'fs'
import * as path from 'path'
import { MynahIcons } from '@aws/mynah-ui'
import { Button, ChatMessage } from '@aws/language-server-runtimes-types'
import { FeatureContext } from '@aws/chat-client-ui-types'
import {
    toMynahIcon,
    toMynahButtons,
    toMynahHeader,
    toMynahFileList,
    toDetailsWithoutIcon,
    toMynahContextCommand,
    classifyChatLink,
    ChatLinkRefusal,
} from './utils'

describe('utils', () => {
    describe('toMynahIcon', () => {
        it('returns valid MynahIcon when icon exists', () => {
            const result = toMynahIcon(MynahIcons.CHAT)
            assert.equal(result, MynahIcons.CHAT)
        })

        it('returns undefined for invalid icon', () => {
            const result = toMynahIcon('invalid-icon')
            assert.equal(result, undefined)
        })

        it('returns undefined for undefined input', () => {
            const result = toMynahIcon(undefined)
            assert.equal(result, undefined)
        })
    })

    describe('toMynahButtons', () => {
        it('converts buttons with valid icons', () => {
            const buttons: Button[] = [
                { id: 'btn1', text: 'Button 1', icon: MynahIcons.CHAT },
                { id: 'btn2', text: 'Button 2', icon: 'invalid-icon' },
            ]

            const result = toMynahButtons(buttons)
            assert.equal(result?.length, 2)
            assert.equal(result?.[0].icon, MynahIcons.CHAT)
            assert.equal(result?.[1].icon, undefined)
        })

        it('returns undefined for undefined input', () => {
            const result = toMynahButtons(undefined)
            assert.equal(result, undefined)
        })

        it('handles empty array', () => {
            const result = toMynahButtons([])
            assert.deepEqual(result, [])
        })
    })

    describe('toMynahHeader', () => {
        it('converts header with all properties', () => {
            const header: ChatMessage['header'] = {
                icon: MynahIcons.CHAT,
                buttons: [{ id: 'btn1', text: 'Button', icon: MynahIcons.OK }],
                status: { text: 'Status', icon: MynahIcons.WARNING },
                summary: {
                    content: {
                        body: 'Test summary',
                    },
                },
            }

            const result = toMynahHeader(header)
            assert.equal(result?.icon, MynahIcons.CHAT)
            assert.equal(result?.buttons?.length, 1)
            assert.equal(result?.status?.text, 'Status')
            assert.equal(result?.status?.icon, MynahIcons.WARNING)
            assert.equal(result?.summary?.content?.body, 'Test summary')
        })

        it('handles header without status', () => {
            const header: ChatMessage['header'] = {
                icon: MynahIcons.CHAT,
            }

            const result = toMynahHeader(header)
            assert.equal(result?.status, undefined)
        })

        it('returns undefined for undefined header', () => {
            const result = toMynahHeader(undefined)
            assert.equal(result, undefined)
        })

        it('handles header with invalid icons', () => {
            const header: ChatMessage['header'] = {
                icon: 'invalid-icon',
                status: { text: 'Status', icon: 'invalid-status-icon' },
            }

            const result = toMynahHeader(header)
            assert.equal(result?.icon, undefined)
            assert.equal(result?.status?.icon, undefined)
        })
    })

    describe('toMynahFileList', () => {
        it('converts file list with all properties', () => {
            const fileList: ChatMessage['fileList'] = {
                filePaths: ['src/file1.ts', 'src/file2.ts'],
                rootFolderTitle: 'Project Root',
                details: {
                    'src/file1.ts': {
                        lineRanges: [{ first: 1, second: 10 }],
                        description: 'First file',
                        fullPath: '/full/path/src/file1.ts',
                    },
                    'src/file2.ts': {
                        lineRanges: [{ first: -1, second: -1 }],
                        description: 'Second file',
                    },
                },
            }

            const result = toMynahFileList(fileList)
            assert.equal(result?.rootFolderTitle, 'Project Root')
            assert.equal(result?.filePaths?.length, 2)
            assert.equal(result?.flatList, true)
            assert.equal(result?.hideFileCount, true)
            assert.equal(result?.collapsed, true)
            assert.equal(result?.details?.['src/file1.ts']?.label, 'line 1 - 10')
            assert.equal(result?.details?.['src/file1.ts']?.description, 'First file')
            assert.equal(result?.details?.['src/file1.ts']?.visibleName, 'file1.ts')
            assert.equal(result?.details?.['src/file2.ts']?.label, '')
        })

        it('uses default root folder title when not provided', () => {
            const fileList: ChatMessage['fileList'] = {
                filePaths: ['file.ts'],
            }

            const result = toMynahFileList(fileList)
            assert.equal(result?.rootFolderTitle, 'Context')
        })

        it('returns undefined for undefined input', () => {
            const result = toMynahFileList(undefined)
            assert.equal(result, undefined)
        })

        it('handles file paths with different structures', () => {
            const fileList: ChatMessage['fileList'] = {
                filePaths: ['simple.ts', 'folder/nested.ts', 'deep/nested/path/file.ts'],
                details: {
                    'simple.ts': {},
                    'folder/nested.ts': {},
                    'deep/nested/path/file.ts': {},
                },
            }

            const result = toMynahFileList(fileList)
            assert.equal(result?.details?.['simple.ts']?.visibleName, 'simple.ts')
            assert.equal(result?.details?.['folder/nested.ts']?.visibleName, 'nested.ts')
            assert.equal(result?.details?.['deep/nested/path/file.ts']?.visibleName, 'file.ts')
        })

        it('handles multiple line ranges', () => {
            const fileList: ChatMessage['fileList'] = {
                filePaths: ['file.ts'],
                details: {
                    'file.ts': {
                        lineRanges: [
                            { first: 1, second: 5 },
                            { first: 10, second: 15 },
                        ],
                    },
                },
            }

            const result = toMynahFileList(fileList)
            assert.equal(result?.details?.['file.ts']?.label, 'line 1 - 5, line 10 - 15')
        })
    })

    describe('toDetailsWithoutIcon', () => {
        it('removes icons from details', () => {
            const details = {
                'file1.ts': {
                    label: 'File 1',
                    icon: MynahIcons.FILE,
                    description: 'First file',
                },
                'file2.ts': {
                    label: 'File 2',
                    description: 'Second file',
                },
            }

            const result = toDetailsWithoutIcon(details)
            assert.equal(result['file1.ts'].icon, null)
            assert.equal(result['file1.ts'].label, 'File 1')
            assert.equal(result['file2.ts'].icon, null)
            assert.equal(result['file2.ts'].label, 'File 2')
        })

        it('handles undefined input', () => {
            const result = toDetailsWithoutIcon(undefined)
            assert.deepEqual(result, {})
        })

        it('handles empty object', () => {
            const result = toDetailsWithoutIcon({})
            assert.deepEqual(result, {})
        })
    })

    describe('toMynahContextCommand', () => {
        it('converts feature context with string value', () => {
            const feature: FeatureContext = {
                value: { stringValue: 'test-command' },
                variation: 'Test Command Description',
            }

            const result = toMynahContextCommand(feature)
            assert.equal(result.command, 'test-command')
            assert.equal(result.id, 'test-command')
            assert.equal(result.description, 'Test Command Description')
        })

        it('returns empty object for undefined feature', () => {
            const result = toMynahContextCommand(undefined)
            assert.deepEqual(result, {})
        })

        it('returns empty object for feature without string value', () => {
            const feature: FeatureContext = {
                value: {},
                variation: 'Description',
            }

            const result = toMynahContextCommand(feature)
            assert.deepEqual(result, {})
        })

        it('returns empty object for feature with empty string value', () => {
            const feature: FeatureContext = {
                value: { stringValue: '' },
                variation: 'Description',
            }

            const result = toMynahContextCommand(feature)
            assert.deepEqual(result, {})
        })
    })

    describe('classifyChatLink', () => {
        // The IDE gets the URL that the check read, in the form of URL.href
        const web: [string, string][] = [
            ['https://example.com/a', 'https://example.com/a'],
            ['http://example.com', 'http://example.com/'],
            [' \u0001https://example.com/ ', 'https://example.com/'],
            ['https://exa\tmple.com/a\nb', 'https://example.com/ab'],
            ['HTTPS://EXAMPLE.COM:443/A/./b/../C', 'https://example.com/A/C'],
            ['https://example.com/a b"c<d>', 'https://example.com/a%20b%22c%3Cd%3E'],
            ['https://b\u00fccher.example/', 'https://xn--bcher-kva.example/'],
            ['http://0x7f.1/', 'http://127.0.0.1/'],
        ]
        for (const [href, normalized] of web) {
            it(`opens ${JSON.stringify(href)} as the link ${normalized}`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'link', href: normalized })
            })
        }

        // The same table tests isWebUrl in the language server, so the two rules cannot drift apart.
        // The table is read in the test, so that a moved or missing table fails only this test.
        it('judges every link of the shared table as the language server does', () => {
            const { cases } = JSON.parse(fs.readFileSync(path.join(__dirname, 'webLinkCases.json'), 'utf8')) as {
                cases: { url: string; web: boolean }[]
            }
            assert.ok(cases.length > 0)
            assert.deepStrictEqual(
                cases.filter(({ url, web }) => (classifyChatLink(url).kind === 'link') !== web),
                []
            )
        })

        // A user name or password before the host can make a link show one host and open another
        for (const href of [
            'https://user:pass@example.com/',
            'https://trusted.example@attacker.example/',
            'https://:pass@example.com/',
        ]) {
            it(`sends nothing for the web link with credentials ${href}`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'none', refusal: 'credentials' })
            })
        }

        it('sends nothing when there is no link', () => {
            assert.deepEqual(classifyChatLink(undefined), { kind: 'none', refusal: 'empty' })
        })

        // A browser reads a backslash before the first ? or # as a slash, but another URL parser may read the part
        // before @ as a user name
        it('sends nothing for a web link with a backslash before the first ? or #', () => {
            assert.deepEqual(classifyChatLink('https://trusted.example\\@attacker.example/'), {
                kind: 'none',
                refusal: 'backslash',
            })
            assert.deepEqual(classifyChatLink('https://trusted.example\\?@attacker.example/'), {
                kind: 'none',
                refusal: 'backslash',
            })
        })

        // A backslash after the first ? or # is in the query or fragment, and URL keeps it there
        for (const href of ['https://example.com/search?q=C:\\Users\\x', 'https://example.com/a#C:\\Users\\x']) {
            it(`opens ${JSON.stringify(href)} as a link`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'link', href })
            })
        }

        // A browser skips only leading C0 control characters and spaces, so these are not web links
        for (const href of ['\u00a0https://example.com/', '\u007fhttps://example.com/']) {
            it(`sends nothing for ${JSON.stringify(href)}, and still opens the path after other leading spaces`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'none', refusal: 'malformed' })
                assert.deepEqual(classifyChatLink(href.replace('https://example.com/', 'src/foo.ts')), {
                    kind: 'file',
                    filePath: 'src/foo.ts',
                })
            })
        }

        const relative: [string, string][] = [
            ['src/foo.ts', 'src/foo.ts'],
            ['./a.ts', './a.ts'],
            ['../b.ts', '../b.ts'],
            ['file/////', 'file/////'],
            ['src/foo.ts#L10', 'src/foo.ts'],
            ['src/foo.ts?x=1', 'src/foo.ts'],
            ['..%2F..%2Fx', '../../x'],
            ['src/a%23b.ts', 'src/a#b.ts'],
            ['src/a%3Fb.ts#L2', 'src/a?b.ts'],
            ['foo.ts:10', 'foo.ts'],
            ['src/foo.ts:10:5', 'src/foo.ts'],
            ['./Makefile:3', './Makefile'],
        ]
        for (const [href, filePath] of relative) {
            it(`routes ${href} as a file click with filePath`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'file', filePath })
            })
        }

        const absolute: [string, string][] = [
            ['/abs/x.ts', '/abs/x.ts'],
            ['C:\\abs\\x.ts', 'C:\\abs\\x.ts'],
            ['C:/abs/x.ts#L10', 'C:/abs/x.ts'],
            ['C:\\abs\\x.ts:12', 'C:\\abs\\x.ts'],
            ['/abs/x.ts:3:1', '/abs/x.ts'],
        ]
        for (const [href, filePath] of absolute) {
            it(`routes ${href} as a file click with fullPath`, () => {
                assert.deepEqual(classifyChatLink(href), {
                    kind: 'file',
                    filePath,
                    fullPath: filePath,
                })
            })
        }

        const ignored: [string, ChatLinkRefusal][] = [
            ['//host/x', 'network-path'],
            ['\\\\host\\share\\x', 'network-path'],
            ['\\/host', 'network-path'],
            ['/\\host', 'network-path'],
            ['%2F%2Fhost%2Fx', 'network-path'],
            ['\\\\?\\UNC\\h\\s', 'network-path'],
            ['\\\\.\\pipe\\x', 'network-path'],
            ['///etc/passwd', 'network-path'],
            ['file:///etc/passwd', 'unsupported-scheme'],
            ['vscode://x', 'unsupported-scheme'],
            ['command:x', 'unsupported-scheme'],
            ['mailto:a@b', 'unsupported-scheme'],
            ['javascript:x', 'unsupported-scheme'],
            ['C:relative.txt', 'unsupported-scheme'],
            ['httpx://example.com/', 'unsupported-scheme'],
            ['mailto%3Asomeone@example.com', 'unsupported-scheme'],
            // http and https links that URL cannot read, also links that read as http or https once decoded
            ['https://', 'malformed'],
            ['HTTP:', 'malformed'],
            ['https://exa mple.com/', 'malformed'],
            ['https://example.com:99999/', 'malformed'],
            ['http%3A//example.com/', 'malformed'],
            ['%68ttps://example.com/', 'malformed'],
            // A link whose part before ? or # cannot be decoded, also with a scheme
            ['mailto:%', 'malformed'],

            // Only a fragment or a query, a network path once decoded, and a scheme before a line number
            ['#only-fragment', 'empty'],
            ['?only-query', 'empty'],
            ['%2F%2Fhost#x', 'network-path'],
            ['command:foo.bar:1', 'unsupported-scheme'],
            ['vscode://x:10', 'unsupported-scheme'],
            ['javascript:10', 'unsupported-scheme'],
            ['C:10', 'unsupported-scheme'],
            // A bare name with a line suffix stays ambiguous with a URI scheme, so it is not opened.
            ['Makefile:3', 'unsupported-scheme'],

            // Nothing left once trimmed, and a percent escape that cannot be decoded
            ['', 'empty'],
            [' \t\u0001', 'empty'],
            ['%E0%A4%A', 'malformed'],
            // Leading spaces and control characters, and tabs and line breaks anywhere, don't hide a scheme or host.
            [' javascript:x', 'unsupported-scheme'],
            ['\u0001\tjavascript:x', 'unsupported-scheme'],
            ['java\nscript:x', 'unsupported-scheme'],
            [' //host/x', 'network-path'],
        ]
        for (const [href, refusal] of ignored) {
            it(`sends nothing for ${JSON.stringify(href)}, for the reason ${refusal}`, () => {
                assert.deepEqual(classifyChatLink(href), { kind: 'none', refusal })
            })
        }
    })
})
