import * as sinon from 'sinon'
import * as assert from 'assert'
import { URI } from 'vscode-uri'
import { Logging, Workspace, WorkspaceFolder } from '@aws/language-server-runtimes/server-interface'
import { ArtifactManager } from './artifactManager'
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
            // The files of the directory are zipped as part of the same folder, under the same relative path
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
})
