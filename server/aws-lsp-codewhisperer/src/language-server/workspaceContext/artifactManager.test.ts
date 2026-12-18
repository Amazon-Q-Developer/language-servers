import * as sinon from 'sinon'
import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { URI } from 'vscode-uri'
import { Logging, Workspace, WorkspaceFolder } from '@aws/language-server-runtimes/server-interface'
import { ArtifactManager, FileMetadata } from './artifactManager'
import * as util from './util'

describe('ArtifactManager', () => {
    const logging = {
        log: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
    } as unknown as Logging
    const proj: WorkspaceFolder = { uri: URI.file('/work/proj').toString(), name: 'proj' }
    const projOther: WorkspaceFolder = { uri: URI.file('/work/proj-other').toString(), name: 'proj-other' }

    let artifactManager: ArtifactManager
    let processDirectory: sinon.SinonStub
    let processFilesByLanguage: sinon.SinonStub

    beforeEach(() => {
        // Two workspace folders
        artifactManager = new ArtifactManager({} as Workspace, logging, [proj, projOther])
        // The directory processing reads the disk, so these tests stub it and check the arguments that it gets; some
        // also check the file metadata that is returned
        processDirectory = sinon.stub(artifactManager, 'processDirectory').resolves(new Map())
        processFilesByLanguage = sinon.stub(artifactManager as any, 'processFilesByLanguage').resolves([])
        // The real-path check of addNewDirectories reads the disk too, and the paths of these tests do not exist
        sinon.stub(artifactManager as any, 'isRealPathInWorkspaceFolder').returns(true)
    })

    /**
     * Creates the workspace folder ws, with src/real.ts, and next to it the folder outside, with secret.ts and
     * sub/secret.ts. ws/linkdir links to outside.
     */
    function createTreeWithLinkedDirectory(tempDir: string): { ws: string; folder: WorkspaceFolder } {
        const ws = path.join(tempDir, 'ws')
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
        fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
        fs.mkdirSync(path.join(tempDir, 'outside', 'sub'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'outside', 'secret.ts'), 'export const secret = 1\n')
        fs.writeFileSync(path.join(tempDir, 'outside', 'sub', 'secret.ts'), 'export const subSecret = 1\n')
        fs.symlinkSync(path.join(tempDir, 'outside'), path.join(ws, 'linkdir'))
        return { ws, folder: { uri: URI.file(ws).toString(), name: 'ws' } }
    }

    /**
     * Creates the workspace folder ws and next to it the folder other. ws/linkdir links to ../other/deep, and ws/x links
     * to linkdir/../realdir. ws/realdir and other/realdir each hold app.ts and sub/app.ts. The operating system applies
     * the .. after linkdir to other/deep, so ws/x is other/realdir. fs.realpathSync removes linkdir/.. from the link text,
     * so it does not resolve linkdir and gives ws/realdir.
     */
    function createTreeWithLinkThroughLinkedDirectory(tempDir: string): { ws: string; folder: WorkspaceFolder } {
        const ws = path.join(tempDir, 'ws')
        const other = path.join(tempDir, 'other')
        for (const folder of [ws, other]) {
            const name = path.basename(folder)
            fs.mkdirSync(path.join(folder, 'realdir', 'sub'), { recursive: true })
            fs.writeFileSync(path.join(folder, 'realdir', 'app.ts'), `export const where = '${name}/realdir/app.ts'\n`)
            fs.writeFileSync(
                path.join(folder, 'realdir', 'sub', 'app.ts'),
                `export const where = '${name}/realdir/sub/app.ts'\n`
            )
        }
        fs.mkdirSync(path.join(other, 'deep'))
        // Link texts as written, as path.join would remove the ..
        fs.symlinkSync('../other/deep', path.join(ws, 'linkdir'))
        fs.symlinkSync('linkdir/../realdir', path.join(ws, 'x'))
        return { ws, folder: { uri: URI.file(ws).toString(), name: 'ws' } }
    }

    /**
     * Creates the workspace folder ws, with src/real.ts, the real folders ws/deep/er and ws/deep/x, and next to ws the
     * folder outside. ws/b links to ws/deep/er and ws/x links to outside. ws/deep/x and outside each hold secret.ts.
     * The operating system reads ws/b/../x as ws/deep/x. Without b/.. in the text, the path is ws/x.
     */
    function createTreeWithDotDotAfterLink(tempDir: string): { ws: string; folder: WorkspaceFolder } {
        const ws = path.join(tempDir, 'ws')
        fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
        fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
        fs.mkdirSync(path.join(ws, 'deep', 'er'), { recursive: true })
        fs.mkdirSync(path.join(ws, 'deep', 'x'))
        fs.writeFileSync(path.join(ws, 'deep', 'x', 'secret.ts'), "export const where = 'ws/deep/x'\n")
        fs.mkdirSync(path.join(tempDir, 'outside'))
        fs.writeFileSync(path.join(tempDir, 'outside', 'secret.ts'), "export const where = 'outside'\n")
        fs.symlinkSync(path.join(ws, 'deep', 'er'), path.join(ws, 'b'))
        fs.symlinkSync(path.join(tempDir, 'outside'), path.join(ws, 'x'))
        return { ws, folder: { uri: URI.file(ws).toString(), name: 'ws' } }
    }

    /**
     * Adds to a tree of createTreeWithDotDotAfterLink the folders ws/src2, with kept.ts, and ws/deep/src2, with
     * other.ts. As ws/b links to ws/deep/er, the operating system reads ws/b/../src2 as ws/deep/src2. Without b/.. in
     * the text, the path is ws/src2.
     */
    function addFoldersAtDotDotAfterLink(ws: string): void {
        fs.mkdirSync(path.join(ws, 'src2'))
        fs.writeFileSync(path.join(ws, 'src2', 'kept.ts'), "export const where = 'ws/src2'\n")
        fs.mkdirSync(path.join(ws, 'deep', 'src2'))
        fs.writeFileSync(path.join(ws, 'deep', 'src2', 'other.ts'), "export const where = 'ws/deep/src2'\n")
    }

    /**
     * Adds to a tree of createTreeWithDotDotAfterLink the folder ws/deep/lk/sub, with inside.ts, the folder outside/sub,
     * with secret.ts, and the link ws/lk to outside. As ws/b links to ws/deep/er, the operating system reads
     * ws/b/../lk/sub as ws/deep/lk/sub, a folder of the workspace folder. Without b/.. in the text, the path is
     * ws/lk/sub, whose real path is outside/sub.
     */
    function addLinkAtDotDotAfterLink(ws: string, tempDir: string): void {
        fs.mkdirSync(path.join(ws, 'deep', 'lk', 'sub'), { recursive: true })
        fs.writeFileSync(path.join(ws, 'deep', 'lk', 'sub', 'inside.ts'), "export const where = 'ws/deep/lk/sub'\n")
        fs.mkdirSync(path.join(tempDir, 'outside', 'sub'), { recursive: true })
        fs.writeFileSync(path.join(tempDir, 'outside', 'sub', 'secret.ts'), "export const where = 'outside/sub'\n")
        fs.symlinkSync(path.join(tempDir, 'outside'), path.join(ws, 'lk'))
    }

    /** The paths of the files that `manager` stored for `folder`, in all languages */
    function storedFilePaths(manager: ArtifactManager, folder: WorkspaceFolder): string[] {
        return [...(manager.getLanguagesForWorkspaceFolder(folder)?.values() ?? [])].flatMap(files =>
            files.map(file => file.filePath)
        )
    }

    afterEach(() => {
        sinon.restore()
    })

    describe('addNewDirectories', () => {
        it('processes a new directory with the workspace folder that the caller found', async () => {
            await artifactManager.addNewDirectories([URI.file('/work/proj-other/src')], projOther)

            sinon.assert.calledOnceWithExactly(processDirectory, projOther, '/work/proj-other/src', 'src')
            // processFilesByLanguage, which zips the files, gets the same folder and the same relative path
            sinon.assert.calledOnceWithExactly(
                processFilesByLanguage,
                projOther,
                sinon.match.object,
                sinon.match.map,
                'src'
            )
        })

        it('processes a new directory under a workspace folder whose URI has a drive letter, relative to that folder', async () => {
            const driveFolder: WorkspaceFolder = { uri: 'file:///C:/work/proj', name: 'proj' }

            await artifactManager.addNewDirectories([URI.parse('file:///C:/work/proj/lib')], driveFolder)

            sinon.assert.calledOnceWithExactly(processDirectory, driveFolder, '/C:/work/proj/lib', 'lib')
            sinon.assert.calledOnceWithExactly(
                processFilesByLanguage,
                driveFolder,
                sinon.match.object,
                sinon.match.map,
                'lib'
            )
        })

        it('returns the file metadata of every directory that it processes', async () => {
            const srcFile = { filePath: '/work/proj/src/a.ts' }
            const libFile = { filePath: '/work/proj/lib/b.ts' }
            processFilesByLanguage.onFirstCall().resolves([srcFile])
            processFilesByLanguage.onSecondCall().resolves([libFile])

            const result = await artifactManager.addNewDirectories(
                [URI.file('/work/proj/src'), URI.file('/work/proj/lib')],
                proj
            )

            assert.deepStrictEqual(result, [srcFile, libFile])
        })

        it('leaves out a directory that fails and returns the metadata of the others', async () => {
            const libFile = { filePath: '/work/proj/lib/b.ts' }
            processDirectory.onFirstCall().rejects(new Error('read failed'))
            processFilesByLanguage.resolves([libFile])

            const result = await artifactManager.addNewDirectories(
                [URI.file('/work/proj/src'), URI.file('/work/proj/lib')],
                proj
            )

            assert.deepStrictEqual(result, [libFile])
        })

        it('processes a new directory only when no ignore pattern matches its path in the workspace folder', async () => {
            // The workspace folder is in a directory named build, which is not part of the paths in the folder
            const folder: WorkspaceFolder = { uri: URI.file('/work/build/proj').toString(), name: 'proj' }

            await artifactManager.addNewDirectories(
                ['dist', 'src/build', 'node_modules/pkg', 'build2', 'my.build', 'src'].map(directory =>
                    URI.file(`/work/build/proj/${directory}`)
                ),
                folder
            )

            assert.deepStrictEqual(
                processDirectory.getCalls().map(call => call.args[2]),
                ['build2', 'my.build', 'src']
            )
        })

        // Not run on Windows, where creating a directory symbolic link needs a privilege that a test run may not have
        if (process.platform !== 'win32') {
            describe('on a temporary directory tree', () => {
                let tempDir: string

                beforeEach(() => {
                    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-manager-'))
                })

                afterEach(() => {
                    fs.rmSync(tempDir, { recursive: true, force: true })
                })

                it('returns no file metadata and stores no file for a new directory named node_modules', async () => {
                    const ws = path.join(tempDir, 'ws')
                    fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true })
                    fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n')
                    fs.mkdirSync(path.join(ws, 'src'))
                    fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
                    const folder: WorkspaceFolder = { uri: URI.file(ws).toString(), name: 'ws' }
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.addNewDirectories([URI.file(path.join(ws, 'node_modules'))], folder)

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'node_modules')}: its path in the workspace folder matches an ignore pattern`
                    )

                    // The directory beside it is processed
                    const srcResult = await manager.addNewDirectories([URI.file(path.join(ws, 'src'))], folder)

                    assert.deepStrictEqual(
                        srcResult.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(
                        manager
                            .getLanguagesForWorkspaceFolder(folder)
                            ?.get('typescript')
                            ?.map(metadata => metadata.filePath),
                        [path.join(ws, 'src', 'real.ts')]
                    )
                })

                it('returns no file metadata for a new directory that is a symbolic link', async () => {
                    // ws/linkdir links to a folder outside the workspace folder ws
                    const ws = path.join(tempDir, 'ws')
                    fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
                    fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
                    fs.mkdirSync(path.join(tempDir, 'outside'))
                    fs.writeFileSync(path.join(tempDir, 'outside', 'secret.ts'), 'export const secret = 1\n')
                    fs.symlinkSync(path.join(tempDir, 'outside'), path.join(ws, 'linkdir'))
                    const folder: WorkspaceFolder = { uri: URI.file(ws).toString(), name: 'ws' }
                    // A manager of its own, without the stubs of the other tests, so that it reads the disk
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.addNewDirectories(
                        [URI.file(path.join(ws, 'src')), URI.file(path.join(ws, 'linkdir'))],
                        folder
                    )

                    // Only src gives file metadata
                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(
                        manager
                            .getLanguagesForWorkspaceFolder(folder)
                            ?.get('typescript')
                            ?.map(metadata => metadata.filePath),
                        [path.join(ws, 'src', 'real.ts')]
                    )
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'linkdir')}: it is a symbolic link`
                    )
                })

                it('returns no file metadata and stores no file for a directory below a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    // ws/linkdir/sub is a real directory, outside/sub, so lstat does not report a symbolic link
                    const result = await manager.addNewDirectories([URI.file(path.join(ws, 'linkdir', 'sub'))], folder)

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'linkdir', 'sub')}: its real path is outside the workspace folder`
                    )
                })

                it('processes the next directory of the batch after a directory below a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.addNewDirectories(
                        [URI.file(path.join(ws, 'linkdir', 'sub')), URI.file(path.join(ws, 'src'))],
                        folder
                    )

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(
                        manager
                            .getLanguagesForWorkspaceFolder(folder)
                            ?.get('typescript')
                            ?.map(metadata => metadata.filePath),
                        [path.join(ws, 'src', 'real.ts')]
                    )
                })

                it('processes a directory of a workspace folder that is opened through a symbolic link', async () => {
                    const { ws } = createTreeWithLinkedDirectory(tempDir)
                    const wsLink = path.join(tempDir, 'ws-link')
                    fs.symlinkSync(ws, wsLink)
                    const linkedFolder: WorkspaceFolder = { uri: URI.file(wsLink).toString(), name: 'ws' }
                    const manager = new ArtifactManager({} as Workspace, logging, [linkedFolder])

                    const result = await manager.addNewDirectories([URI.file(path.join(wsLink, 'src'))], linkedFolder)

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(
                        manager
                            .getLanguagesForWorkspaceFolder(linkedFolder)
                            ?.get('typescript')
                            ?.map(metadata => metadata.filePath),
                        [path.join(wsLink, 'src', 'real.ts')]
                    )
                })

                it('skips a new directory whose URI path without the .. segments is a symbolic link', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    // ws/b/../x is ws/x, a symbolic link
                    const result = await manager.addNewDirectories([URI.file(`${ws}/b/../x`)], folder)

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(debug, `Skipped new directory ${path.join(ws, 'x')}: it is a symbolic link`)
                })

                it('processes the folder without the .. segments for a new directory whose URI path has a .. after a symbolic link', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    // ws/b/../src2 is ws/src2 without the .. segments, and ws/deep/src2 for the operating system
                    addFoldersAtDotDotAfterLink(ws)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.addNewDirectories([URI.file(`${ws}/b/../src2`)], folder)

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src2', 'files.zip')]
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [path.join(ws, 'src2', 'kept.ts')])
                })

                it('skips a new directory whose URI path without the .. segments has its real path outside the workspace folder', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    // ws/b/../lk/sub is ws/lk/sub without the .. segments, and ws/deep/lk/sub for the operating system
                    addLinkAtDotDotAfterLink(ws, tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.addNewDirectories([URI.file(`${ws}/b/../lk/sub`)], folder)

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'lk', 'sub')}: its real path is outside the workspace folder`
                    )
                })

                it('processes a new directory whose URI path has a .. that stays in the workspace folder', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.addNewDirectories([URI.file(`${ws}/deep/../src`)], folder)

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [path.join(ws, 'src', 'real.ts')])
                })

                it('skips a new directory that is a symbolic link also when its URI path ends with a separator', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    // A link to a folder in the workspace folder, so the real-path check accepts it
                    fs.symlinkSync(path.join(ws, 'src'), path.join(ws, 'inlink'))
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const added = await manager.addNewDirectories([URI.file(`${ws}/inlink/`)], folder)
                    const renamed = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(`${ws}/inlink/`).toString()
                    )

                    assert.deepStrictEqual(added, [])
                    assert.deepStrictEqual(renamed, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'inlink')}: it is a symbolic link`
                    )
                })

                it('does not read the symbolic links inside a new directory', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    // A link to a file and a link to a folder, both outside the workspace folder
                    fs.symlinkSync(path.join(tempDir, 'outside', 'secret.ts'), path.join(ws, 'src', 'linkedfile.ts'))
                    fs.symlinkSync(path.join(tempDir, 'outside'), path.join(ws, 'src', 'linkeddir'))
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.addNewDirectories([URI.file(path.join(ws, 'src'))], folder)

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'files.zip')]
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [path.join(ws, 'src', 'real.ts')])
                })
            })
        }
    })

    describe('processNewFile', () => {
        // Not run on Windows, where creating a directory symbolic link needs a privilege that a test run may not have
        if (process.platform !== 'win32') {
            describe('on a temporary directory tree', () => {
                let tempDir: string

                beforeEach(() => {
                    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-manager-'))
                })

                afterEach(() => {
                    fs.rmSync(tempDir, { recursive: true, force: true })
                })

                it('rejects a file below a link whose target has a .. after a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkThroughLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    await assert.rejects(
                        manager.processNewFile(folder, URI.file(path.join(ws, 'x', 'app.ts')).toString()),
                        (error: unknown) => error === 'real path outside the workspace folder'
                    )
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                })

                it('rejects a new file whose URI path without the .. segments has its real path outside the workspace folder', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    // ws/b/../x/secret.ts is ws/x/secret.ts, whose real path is outside/secret.ts
                    await assert.rejects(
                        manager.processNewFile(folder, URI.file(`${ws}/b/../x/secret.ts`).toString()),
                        (error: unknown) => error === 'real path outside the workspace folder'
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })

                it('rejects a new file whose URI path without the .. segments is a symbolic link', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    // ws/b/../alias.ts is ws/alias.ts without the .. segments, a link to a file of the workspace
                    // folder, and the file ws/deep/alias.ts for the operating system
                    fs.symlinkSync(path.join(ws, 'src', 'real.ts'), path.join(ws, 'alias.ts'))
                    fs.writeFileSync(path.join(ws, 'deep', 'alias.ts'), "export const where = 'ws/deep/alias.ts'\n")
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    await assert.rejects(
                        manager.processNewFile(folder, URI.file(`${ws}/b/../alias.ts`).toString()),
                        (error: unknown) => error === 'symbolic link'
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })

                it('processes a new file whose URI path has a .. that stays in the workspace folder', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.processNewFile(
                        folder,
                        URI.file(`${ws}/deep/../src/real.ts`).toString()
                    )

                    assert.strictEqual(result.relativePath, path.join('ws', 'src', 'real.ts', 'files.zip'))
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [path.join(ws, 'src', 'real.ts')])
                })
            })
        }
    })

    describe('handleRename', () => {
        it('processes a renamed directory with the workspace folder of its new path', async () => {
            sinon.stub(util, 'isDirectory').returns(true)
            sinon.stub(util, 'isEmptyDirectory').returns(false)

            await artifactManager.handleRename(
                projOther,
                URI.file('/work/proj-other/old').toString(),
                URI.file('/work/proj-other/src').toString()
            )

            sinon.assert.calledOnceWithExactly(processDirectory, projOther, '/work/proj-other/src', 'src')
            sinon.assert.calledOnceWithExactly(
                processFilesByLanguage,
                projOther,
                sinon.match.object,
                sinon.match.map,
                'src'
            )
        })

        // Not run on Windows, where creating a directory symbolic link needs a privilege that a test run may not have
        if (process.platform !== 'win32') {
            describe('on a temporary directory tree', () => {
                let tempDir: string

                beforeEach(() => {
                    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-manager-'))
                })

                afterEach(() => {
                    fs.rmSync(tempDir, { recursive: true, force: true })
                })

                it('returns no file metadata for a directory renamed to a path below a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(path.join(ws, 'linkdir', 'sub')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                })

                it('returns no file metadata for a directory renamed to a path below a link whose target has a .. after a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkThroughLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(path.join(ws, 'x', 'sub')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'x', 'sub')}: its real path is outside the workspace folder`
                    )
                })

                it('skips a directory renamed to a URI path that is a symbolic link once the .. segments are removed', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    // ws/b/../x is ws/x, a symbolic link
                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(`${ws}/b/../x`).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(debug, `Skipped new directory ${path.join(ws, 'x')}: it is a symbolic link`)
                })

                it('processes the folder without the .. segments for a directory renamed to a URI path with a .. after a symbolic link', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    // ws/b/../src2 is ws/src2 without the .. segments, and ws/deep/src2 for the operating system
                    addFoldersAtDotDotAfterLink(ws)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(`${ws}/b/../src2`).toString()
                    )

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src2', 'files.zip')]
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [path.join(ws, 'src2', 'kept.ts')])
                })

                it('skips a directory renamed to a URI path whose real path is outside the workspace folder once the .. segments are removed', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    // ws/b/../lk/sub is ws/lk/sub without the .. segments, and ws/deep/lk/sub for the operating system
                    addLinkAtDotDotAfterLink(ws, tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(`${ws}/b/../lk/sub`).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'lk', 'sub')}: its real path is outside the workspace folder`
                    )
                })

                it('returns no file metadata for a renamed file whose URI path without the .. segments has its real path outside the workspace folder', async () => {
                    const { ws, folder } = createTreeWithDotDotAfterLink(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'src', 'old.ts')).toString(),
                        URI.file(`${ws}/b/../x/secret.ts`).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })

                it('returns no file metadata for a file renamed to a link to a file outside the workspace folder', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    fs.symlinkSync(path.join(tempDir, 'outside', 'secret.ts'), path.join(ws, 'src', 'renamed.ts'))
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'src', 'old.ts')).toString(),
                        URI.file(path.join(ws, 'src', 'renamed.ts')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                })

                it('returns no file metadata for a file renamed to a link to a file of the workspace folder', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    // The real path of the link is in the workspace folder, so only the link check leaves it out
                    fs.symlinkSync(path.join(ws, 'src', 'real.ts'), path.join(ws, 'src', 'alias.ts'))
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'src', 'old.ts')).toString(),
                        URI.file(path.join(ws, 'src', 'alias.ts')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                })

                it('returns no file metadata for a file renamed to a path below a linked directory', async () => {
                    const { ws, folder } = createTreeWithLinkedDirectory(tempDir)
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    // ws/linkdir/secret.ts is the real file outside/secret.ts, so lstat does not report a symbolic link
                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'src', 'old.ts')).toString(),
                        URI.file(path.join(ws, 'linkdir', 'secret.ts')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.strictEqual(manager.getLanguagesForWorkspaceFolder(folder), undefined)
                })

                it('processes a file renamed in a workspace folder that is opened through a symbolic link', async () => {
                    const { ws } = createTreeWithLinkedDirectory(tempDir)
                    const wsLink = path.join(tempDir, 'ws-link')
                    fs.symlinkSync(ws, wsLink)
                    const linkedFolder: WorkspaceFolder = { uri: URI.file(wsLink).toString(), name: 'ws' }
                    const manager = new ArtifactManager({} as Workspace, logging, [linkedFolder])

                    const result = await manager.handleRename(
                        linkedFolder,
                        URI.file(path.join(wsLink, 'src', 'old.ts')).toString(),
                        URI.file(path.join(wsLink, 'src', 'real.ts')).toString()
                    )

                    assert.deepStrictEqual(
                        result.map(metadata => metadata.relativePath),
                        [path.join('ws', 'src', 'real.ts', 'files.zip')]
                    )
                    assert.deepStrictEqual(
                        manager
                            .getLanguagesForWorkspaceFolder(linkedFolder)
                            ?.get('typescript')
                            ?.map(metadata => metadata.filePath),
                        [path.join(wsLink, 'src', 'real.ts')]
                    )
                })
            })
        }
    })

    // Not run on Windows, where creating a directory symbolic link needs a privilege that a test run may not have
    if (process.platform !== 'win32') {
        describe('the workspace folder boundary on a temporary directory tree', () => {
            let tempDir: string

            beforeEach(() => {
                tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-manager-'))
            })

            afterEach(() => {
                fs.rmSync(tempDir, { recursive: true, force: true })
            })

            describe('a folder next to the workspace folder whose name starts with the workspace folder name', () => {
                let ws: string
                let folder: WorkspaceFolder

                beforeEach(() => {
                    // ws/l2 links to ws2, which holds a.ts and sub/b.ts
                    ws = path.join(tempDir, 'ws')
                    fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
                    fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
                    fs.mkdirSync(path.join(tempDir, 'ws2', 'sub'), { recursive: true })
                    fs.writeFileSync(path.join(tempDir, 'ws2', 'a.ts'), 'export const a = 1\n')
                    fs.writeFileSync(path.join(tempDir, 'ws2', 'sub', 'b.ts'), 'export const b = 1\n')
                    fs.symlinkSync('../ws2', path.join(ws, 'l2'))
                    folder = { uri: URI.file(ws).toString(), name: 'ws' }
                })

                it('rejects a new file whose real path is in that folder', async () => {
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    await assert.rejects(
                        manager.processNewFile(folder, URI.file(path.join(ws, 'l2', 'a.ts')).toString()),
                        (error: unknown) => error === 'real path outside the workspace folder'
                    )
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })

                it('returns no file metadata for a new directory whose real path is in that folder', async () => {
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.addNewDirectories([URI.file(path.join(ws, 'l2', 'sub'))], folder)

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })

                it('returns no file metadata for a file renamed to a path whose real path is in that folder', async () => {
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'src', 'old.ts')).toString(),
                        URI.file(path.join(ws, 'l2', 'a.ts')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })
            })

            describe('the parent folder of the workspace folder', () => {
                let ws: string
                let folder: WorkspaceFolder

                beforeEach(() => {
                    // The workspace folder is p/ws, next to p/other/c.ts. p/ws/lk links to ../.., the temporary
                    // directory, so p/ws/lk/p is p.
                    ws = path.join(tempDir, 'p', 'ws')
                    fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
                    fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
                    fs.mkdirSync(path.join(tempDir, 'p', 'other'))
                    fs.writeFileSync(path.join(tempDir, 'p', 'other', 'c.ts'), 'export const c = 1\n')
                    fs.symlinkSync('../..', path.join(ws, 'lk'))
                    folder = { uri: URI.file(ws).toString(), name: 'ws' }
                })

                it('returns no file metadata for a new directory whose real path is that parent folder', async () => {
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])
                    const debug = sinon.spy(logging, 'debug')

                    const result = await manager.addNewDirectories([URI.file(path.join(ws, 'lk', 'p'))], folder)

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                    sinon.assert.calledWith(
                        debug,
                        `Skipped new directory ${path.join(ws, 'lk', 'p')}: its real path is outside the workspace folder`
                    )
                })

                it('returns no file metadata for a directory renamed to a path whose real path is that parent folder', async () => {
                    const manager = new ArtifactManager({} as Workspace, logging, [folder])

                    const result = await manager.handleRename(
                        folder,
                        URI.file(path.join(ws, 'old')).toString(),
                        URI.file(path.join(ws, 'lk', 'p')).toString()
                    )

                    assert.deepStrictEqual(result, [])
                    assert.deepStrictEqual(storedFilePaths(manager, folder), [])
                })
            })
        })
    }

    describe('handleDeletedPathAndGetLanguages', () => {
        const inSrc = { filePath: '/work/proj/src/a.ts', language: 'typescript' } as FileMetadata
        const inSrc2 = { filePath: '/work/proj/src2/b.ts', language: 'typescript' } as FileMetadata
        const nextToSrc = { filePath: '/work/proj/srcgen.ts', language: 'typescript' } as FileMetadata
        const inSrcOld = { filePath: '/work/proj/src-old/x.py', language: 'python' } as FileMetadata

        beforeEach(async () => {
            // updateWorkspaceFiles is the step of processFilesByLanguage that stores files for later events
            await (artifactManager as any).updateWorkspaceFiles(
                proj,
                new Map([
                    ['typescript', [inSrc, inSrc2, nextToSrc]],
                    ['python', [inSrcOld]],
                ])
            )
        })

        it('removes the files below a deleted folder, not those of a sibling whose name starts the same', () => {
            const languages = artifactManager.handleDeletedPathAndGetLanguages(
                URI.file('/work/proj/src').toString(),
                proj
            )

            assert.deepStrictEqual(languages, ['typescript'])
            assert.deepStrictEqual(
                artifactManager.getLanguagesForWorkspaceFolder(proj),
                new Map([
                    ['typescript', [inSrc2, nextToSrc]],
                    ['python', [inSrcOld]],
                ])
            )
        })

        it('removes only the deleted file when the deleted path is a file', () => {
            const languages = artifactManager.handleDeletedPathAndGetLanguages(
                URI.file('/work/proj/srcgen.ts').toString(),
                proj
            )

            assert.deepStrictEqual(languages, ['typescript'])
            assert.deepStrictEqual(
                artifactManager.getLanguagesForWorkspaceFolder(proj),
                new Map([
                    ['typescript', [inSrc, inSrc2]],
                    ['python', [inSrcOld]],
                ])
            )
        })
    })
})
