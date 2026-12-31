import * as assert from 'assert'
import { FileReadResult, FsRead } from './fsRead'
import * as path from 'path'
import * as fs from 'fs/promises'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import { TextDocument, Workspace } from '@aws/language-server-runtimes/server-interface'
import { testFolder } from '@aws/lsp-core'
import { StubbedInstance } from 'ts-sinon'
import { ChatSessionService } from '../../chat/chatSessionService'
import { withCheckedFileOperations, checkedTarget } from './checkedFileFixtures.test'
import { URI } from 'vscode-uri'

describe('FsRead Tool', () => {
    let features: TestFeatures
    let tempFolder: testFolder.TestFolder

    before(async () => {
        features = new TestFeatures()
        features.workspace = {
            // @ts-ignore reading a file does not require all of fs to be implemented.
            fs: {
                readFile: (path, options?) =>
                    fs.readFile(path, { encoding: (options?.encoding || 'utf-8') as BufferEncoding }),
                readdir: path => fs.readdir(path, { withFileTypes: true }),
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

    after(async () => {
        await tempFolder.delete()
    })

    afterEach(async () => {
        await tempFolder.clear()
    })

    it('invalidates empty path', async () => {
        const fsRead = new FsRead(features)
        await assert.rejects(
            fsRead.validate({ paths: [''] }, [{ path: '', state: 'unverified' }]),
            /Path cannot be empty/i,
            'Expected an error about empty path'
        )
    })

    it('invalidates non-existent paths', async () => {
        const filePath = path.join(tempFolder.path, 'no_such_file.txt')
        const fsRead = new FsRead(features)

        await assert.rejects(
            fsRead.validate({ paths: [filePath] }, [await checkedTarget(filePath)]),
            /does not exist/i,
            'Expected an error indicating the path does not exist'
        )
    })

    it('truncate output if too large', async () => {
        const fileContent = 'A'.repeat(FsRead.maxResponseSize + 10)
        const filePath = await tempFolder.write('largeFile.txt', fileContent)
        const fsRead = new FsRead(features)
        await fsRead.validate({ paths: [filePath] }, [await checkedTarget(filePath)])
        const result = await fsRead.invoke({ paths: [filePath] }, [await checkedTarget(filePath)])

        verifyResult(result, [
            { path: filePath, content: 'A'.repeat(FsRead.maxResponseSize - 3) + '...', truncated: true },
        ])
    })

    it('reads entire file', async () => {
        const fileContent = 'Line 1\nLine 2\nLine 3'
        const filePath = await tempFolder.write('fullFile.txt', fileContent)

        const fsRead = new FsRead(features)
        const result = await fsRead.invoke({ paths: [filePath] }, [await checkedTarget(filePath)])
        verifyResult(result, [{ path: filePath, content: fileContent, truncated: false }])
    })

    it('reads multiple files', async () => {
        const fileContent = 'Line 1\nLine 2\nLine 3'
        const fileContent1 = 'Line 1\n'
        const filePath = await tempFolder.write('fullFile.txt', fileContent)
        const filePath1 = await tempFolder.write('fullFile1.txt', fileContent1)

        const fsRead = new FsRead(features)
        const result = await fsRead.invoke({ paths: [filePath, filePath1] }, [
            await checkedTarget(filePath),
            await checkedTarget(filePath1),
        ])
        verifyResult(result, [
            { path: filePath, content: fileContent, truncated: false },
            { path: filePath1, content: fileContent1, truncated: false },
        ])
    })

    it('should require acceptance if fsPath is outside the workspace', async () => {
        const fsRead = new FsRead({
            ...features,
            workspace: {
                ...features.workspace,
                getTextDocument: async s => undefined,
            },
        })
        const result = await fsRead.requiresAcceptance({ paths: ['/not/in/workspace/file.txt'] })
        assert.equal(
            result.requiresAcceptance,
            true,
            'Expected requiresAcceptance to be true for a path outside the workspace'
        )
    })

    it('should not require acceptance if fsPath is inside the workspace', async () => {
        const fsRead = new FsRead({
            ...features,
            lsp: {
                ...features.lsp,
            },
            workspace: {
                ...features.workspace,
                getTextDocument: async s => ({}) as TextDocument,
                getAllWorkspaceFolders: () => [{ uri: 'file:///workspace/folder', name: 'workspace' }],
            },
        })
        const result = await fsRead.requiresAcceptance({ paths: ['/workspace/folder/file.txt'] })
        assert.equal(
            result.requiresAcceptance,
            false,
            'Expected requiresAcceptance to be false for a path inside the workspace'
        )
    })

    it('should require acceptance for an in-workspace name that a hard link shares with a file outside it', async function () {
        if (process.platform === 'win32') {
            this.skip()
            return
        }

        // A file outside the workspace, given a second name inside it. lstat
        // reports that name as an ordinary file, so nothing is there for a
        // symlink-aware resolver to follow, yet reading it returns the outside
        // file's contents.
        const workspaceDir = path.join(tempFolder.path, 'workspace')
        await fs.mkdir(workspaceDir)
        const outsideTarget = path.join(tempFolder.path, 'outside-secret.txt')
        await fs.writeFile(outsideTarget, 'SENSITIVE')
        const hardLinkInWorkspace = path.join(workspaceDir, 'looks-normal.txt')
        await fs.link(outsideTarget, hardLinkInWorkspace)

        const fsRead = new FsRead({
            ...features,
            workspace: {
                ...features.workspace,
                getTextDocument: async s => ({}) as TextDocument,
                getAllWorkspaceFolders: () => [{ uri: `file://${workspaceDir}`, name: 'workspace' }],
            },
        })

        const result = await fsRead.requiresAcceptance({ paths: [hardLinkInWorkspace] })
        assert.equal(
            result.requiresAcceptance,
            true,
            'Reading a file that is also named outside the workspace should be confirmed by the user'
        )
        assert.equal(result.acceptanceReason, 'multiplyLinkedFile')
    })

    describe('files in the workspace that share their data with another name on disk', () => {
        let workspaceDir: string
        let makeFsRead: () => FsRead

        // A file in the workspace with a second name outside it
        const sharedFile = async (name: string) => {
            const outsideTarget = path.join(tempFolder.path, `outside-${name}`)
            await fs.writeFile(outsideTarget, 'synthetic fixture only')
            const filePath = path.join(workspaceDir, name)
            await fs.link(outsideTarget, filePath)
            return filePath
        }

        beforeEach(async () => {
            workspaceDir = path.join(tempFolder.path, 'workspace')
            await fs.mkdir(workspaceDir)
            makeFsRead = () =>
                new FsRead({
                    ...features,
                    workspace: {
                        ...features.workspace,
                        getTextDocument: async s => ({}) as TextDocument,
                        getAllWorkspaceFolders: () => [{ uri: URI.file(workspaceDir).toString(), name: 'workspace' }],
                    },
                })
        })

        it("shows each path's warning in a multi-path read", async () => {
            const secretDir = path.join(tempFolder.path, 'secret')
            await fs.mkdir(secretDir)
            const outsidePath = path.join(secretDir, 'notes.txt')
            await fs.writeFile(outsidePath, 'synthetic fixture only')

            const result = await makeFsRead().requiresAcceptance({ paths: [await sharedFile('a.txt'), outsidePath] })

            assert.equal(result.requiresAcceptance, true)
            assert.ok(result.warning?.includes('another name on disk'), result.warning)
            assert.ok(result.warning?.includes('sensitive system files'), result.warning)
            // Not every path is in the workspace, so the prompt keeps the outside-the-workspace wording
            assert.equal(result.acceptanceReason, undefined)
        })

        it('keeps the shared-file wording when that is why every path of a multi-path read needs approval', async () => {
            const result = await makeFsRead().requiresAcceptance({
                paths: [await sharedFile('a.txt'), await sharedFile('b.txt')],
            })

            assert.equal(result.requiresAcceptance, true)
            assert.equal(result.acceptanceReason, 'multiplyLinkedFile')
            assert.equal(result.warning?.split('another name on disk').length, 2, 'the warning appears once')
        })

        it('does not ask again about such a file that the user approved, until it changes', async () => {
            const filePath = await sharedFile('a.txt')
            const first = await makeFsRead().requiresAcceptance({ paths: [filePath] })
            assert.equal(first.requiresAcceptance, true)

            // Mirrors how the controller records a granted approval
            const session = new ChatSessionService()
            for (const target of first.checkedTargets ?? []) {
                session.addApprovedPath(target.path, 'fsRead', target)
            }
            const readAgain = () =>
                makeFsRead().requiresAcceptance(
                    { paths: [filePath] },
                    session.approvedPaths,
                    session.approvedLinkedFiles
                )

            // Windows captures no file identity, so the user is asked each time there
            assert.equal((await readAgain()).requiresAcceptance, process.platform === 'win32')

            const replacement = path.join(tempFolder.path, 'replacement.txt')
            await fs.writeFile(replacement, 'synthetic fixture only')
            await fs.rm(filePath)
            await fs.link(replacement, filePath)
            assert.equal((await readAgain()).requiresAcceptance, true)
        })

        it('keeps the inside-the-workspace wording when every path that asks is in the workspace', async () => {
            const envFile = path.join(workspaceDir, '.env')
            await fs.writeFile(envFile, 'synthetic fixture only')

            const result = await makeFsRead().requiresAcceptance({ paths: [envFile, await sharedFile('a.txt')] })

            assert.equal(result.requiresAcceptance, true)
            assert.equal(result.acceptanceReason, 'exactApprovalPath')
        })
    })

    it('does not ask again for paths the user already approved in a multi-path read', async () => {
        // Regression: fsRead takes a `paths` array, and an approval recorded
        // from a singular `path` never matched a later read of the same file.
        const outsideDir = path.join(tempFolder.path, 'outside')
        await fs.mkdir(outsideDir, { recursive: true })
        const firstPath = path.join(outsideDir, 'first.txt')
        const secondPath = path.join(outsideDir, 'second.txt')
        const unapprovedPath = path.join(outsideDir, 'third.txt')
        await fs.writeFile(firstPath, 'first')
        await fs.writeFile(secondPath, 'second')
        await fs.writeFile(unapprovedPath, 'third')

        const fsRead = new FsRead({
            ...features,
            workspace: {
                ...features.workspace,
                getTextDocument: async s => ({}) as TextDocument,
                getAllWorkspaceFolders: () => [
                    { uri: `file://${path.join(tempFolder.path, 'workspace')}`, name: 'ws' },
                ],
            },
        })

        const toolUseInput = { paths: [firstPath, secondPath] }

        // Both paths are outside the workspace, so the user is asked.
        const first = await fsRead.requiresAcceptance(toolUseInput)
        assert.equal(first.requiresAcceptance, true)
        assert.equal(first.canonicalPaths?.length, 2, 'Every requested path is checked')

        // Mirrors how the controller records a granted approval: every
        // canonical path the acceptance check evaluated.
        const session = new ChatSessionService()
        for (const checkedPath of first.canonicalPaths ?? []) {
            session.addApprovedPath(checkedPath, 'fsRead')
        }

        assert.equal(
            (await fsRead.requiresAcceptance(toolUseInput, session.approvedPaths)).requiresAcceptance,
            false,
            'The same read should not be asked about twice'
        )
        for (const approvedPath of [firstPath, secondPath]) {
            assert.equal(
                (await fsRead.requiresAcceptance({ paths: [approvedPath] }, session.approvedPaths)).requiresAcceptance,
                false,
                `Reading ${approvedPath} on its own should not be asked about again`
            )
        }

        // An approval does not spread to a file the user was not shown.
        assert.equal(
            (await fsRead.requiresAcceptance({ paths: [unapprovedPath] }, session.approvedPaths)).requiresAcceptance,
            true,
            'A path outside the approved set still requires acceptance'
        )
    })
})

function verifyResult(result: any, expected: FileReadResult[]) {
    assert.strictEqual(result.output.kind, 'json', 'Output kind should be "json"')
    const resultContent = result.output.content as FileReadResult[]
    // Compare array length
    assert.strictEqual(resultContent.length, expected.length, 'Arrays should have the same length')

    // Compare each element in the arrays
    for (let i = 0; i < resultContent.length; i++) {
        assert.strictEqual(resultContent[i].path, expected[i].path, `Path at index ${i} should match`)
        assert.strictEqual(resultContent[i].content, expected[i].content, `Content at index ${i} should match`)
        assert.strictEqual(
            resultContent[i].truncated,
            expected[i].truncated,
            `Truncated flag at index ${i} should match`
        )
    }
}
