import * as sinon from 'sinon'
import * as assert from 'assert'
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
    })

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
    })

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
