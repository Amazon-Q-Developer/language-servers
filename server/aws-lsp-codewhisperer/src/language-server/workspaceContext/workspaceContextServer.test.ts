import { InitializeParams, Server, WorkspaceFolder } from '@aws/language-server-runtimes/server-interface'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import sinon, { StubbedInstance, stubInterface } from 'ts-sinon'
import { URI } from 'vscode-uri'
import { ArtifactManager } from './artifactManager'
import { DependencyEventBundler } from './dependency/dependencyEventBundler'
import { FileUploadJobManager, FileUploadJobType } from './fileUploadJobManager'
import { WorkspaceContextServer } from './workspaceContextServer'
import { WorkspaceFolderManager } from './workspaceFolderManager'
import { AmazonQTokenServiceManager } from '../../shared/amazonQServiceManager/AmazonQTokenServiceManager'

describe('WorkspaceContext Server', () => {
    let features: TestFeatures
    let server: Server
    let disposeServer: () => void

    beforeEach(() => {
        // The server reads the Amazon Q service manager when it is initialized, and creates the workspace
        // folder manager once per process
        sinon.stub(AmazonQTokenServiceManager, 'getInstance').returns(stubInterface<AmazonQTokenServiceManager>())
        ;(WorkspaceFolderManager as any).instance = undefined
        features = new TestFeatures()
        // No tools are registered
        ;(features.agent.getTools as sinon.SinonStub).returns([])
        server = WorkspaceContextServer()
        disposeServer = server(features)
    })

    afterEach(() => {
        sinon.restore()
        disposeServer()
        features.dispose()
    })

    describe('Initialization', () => {
        it('should generate a workspace identifier when none is provided', async () => {
            // Set up the test to simulate no workspaceIdentifier in initialization
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'AmazonQ-For-VSCode',
                            version: '0.0.1',
                            extension: {
                                name: 'AmazonQ-For-VSCode',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            await features.initialize(server)

            // Verify that a warning was logged (indicating the workspaceIdentifier was generated)
            sinon.assert.calledWith(features.logging.warn, sinon.match(/No workspaceIdentifier set/))
        })
    })

    describe('UpdateConfiguration', () => {
        it('should opt in for VSCode extension with server-sideContext enabled', async () => {
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'AmazonQ-For-VSCode',
                            version: '0.0.1',
                            extension: {
                                name: 'AmazonQ-For-VSCode',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            features.lsp.workspace.getConfiguration.withArgs('amazonQ').resolves({
                'server-sideContext': true,
            })

            await features.initialize(server)
            await features.doChangeConfiguration()

            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: true/))
        })

        it('should opt out for VSCode extension with server-sideContext disabled', async () => {
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'AmazonQ-For-VSCode',
                            version: '0.0.1',
                            extension: {
                                name: 'AmazonQ-For-VSCode',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            features.lsp.workspace.getConfiguration.withArgs('amazonQ').resolves({
                'server-sideContext': false,
            })

            await features.initialize(server)
            await features.doChangeConfiguration()

            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: false/))
        })

        it('should opt in for VSCode extension with server-sideContext missing for internal & BuilderID users', async () => {
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'AmazonQ-For-VSCode',
                            version: '0.0.1',
                            extension: {
                                name: 'AmazonQ-For-VSCode',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            features.lsp.workspace.getConfiguration.withArgs('amazonQ').resolves({})
            await features.initialize(server)

            // Internal users
            features.credentialsProvider.getConnectionMetadata.returns({
                sso: {
                    startUrl: 'https://amzn.awsapps.com/start',
                },
            })
            await features.doChangeConfiguration()
            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: true/))

            // BuilderID users
            sinon.restore()
            features.credentialsProvider.getConnectionMetadata.returns({
                sso: {
                    startUrl: 'https://view.awsapps.com/start',
                },
            })
            await features.doChangeConfiguration()
            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: true/))
        })

        it('should opt in for JetBrains extension with server-sideContext enabled', async () => {
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'Amazon Q For JetBrains',
                            version: '0.0.1',
                            extension: {
                                name: 'Amazon Q For JetBrains',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            features.lsp.workspace.getConfiguration.withArgs('aws.codeWhisperer').resolves({
                workspaceContext: true,
            })

            await features.initialize(server)
            await features.doChangeConfiguration()

            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: true/))
        })

        it('should opt out for JetBrains extension with server-sideContext disabled', async () => {
            features.lsp.getClientInitializeParams.returns({
                initializationOptions: {
                    aws: {
                        clientInfo: {
                            name: 'Amazon Q For JetBrains',
                            version: '0.0.1',
                            extension: {
                                name: 'Amazon Q For JetBrains',
                                version: '0.0.1',
                            },
                        },
                    },
                },
            } as InitializeParams)

            features.lsp.workspace.getConfiguration.withArgs('aws.codeWhisperer').resolves({
                workspaceContext: false,
            })

            await features.initialize(server)
            await features.doChangeConfiguration()

            sinon.assert.calledWith(features.logging.log, sinon.match(/Workspace context server opt-in flag is: false/))
        })
    })

    // Not run on Windows, where creating a symbolic link needs a privilege that a test run may not have
    if (process.platform !== 'win32') {
        describe('file events on a temporary directory tree', () => {
            let tempDir: string
            let ws: string
            let folder: WorkspaceFolder
            let workspaceFolderManager: StubbedInstance<WorkspaceFolderManager>
            let fileUploadJobManager: FileUploadJobManager

            beforeEach(async () => {
                tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-context-server-'))
                ws = path.join(tempDir, 'ws')
                fs.mkdirSync(path.join(ws, 'src'), { recursive: true })
                folder = { uri: URI.file(ws).toString(), name: 'ws' }

                // The file event handlers act only for an eligible user (isUserEligibleForWorkspaceContext). Here the
                // user opts in, signs in with a bearer token and is in the A/B treatment, which the workflow reads in an
                // interval of 5 seconds. The stubbed folder manager reports no opt-out and no disabled feature, and
                // the server makes a workspace identifier
                const clock = sinon.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
                const serviceManager = stubInterface<AmazonQTokenServiceManager>()
                serviceManager.getCodewhispererService.returns({
                    listFeatureEvaluations: sinon.stub().resolves({
                        featureEvaluations: [{ feature: 'BuilderIdServiceSideProjectContext', variation: 'TREATMENT' }],
                    }),
                } as any)
                ;(AmazonQTokenServiceManager.getInstance as sinon.SinonStub).returns(serviceManager)
                workspaceFolderManager = stubInterface<WorkspaceFolderManager>()
                workspaceFolderManager.getWorkspaceFolder.returns(folder)
                sinon.stub(WorkspaceFolderManager, 'createInstance').returns(workspaceFolderManager)
                // The upload job consumer would empty the job queue that these tests check
                const startFileUploadJobConsumer = sinon.stub(
                    FileUploadJobManager.prototype,
                    'startFileUploadJobConsumer'
                )
                sinon.stub(DependencyEventBundler.prototype, 'startDependencyEventBundler')
                features.lsp.getClientInitializeParams.returns({
                    initializationOptions: {
                        aws: {
                            clientInfo: {
                                name: 'AmazonQ-For-VSCode',
                                version: '0.0.1',
                                extension: {
                                    name: 'AmazonQ-For-VSCode',
                                    version: '0.0.1',
                                },
                            },
                        },
                    },
                } as InitializeParams)
                features.lsp.workspace.getConfiguration.withArgs('amazonQ').resolves({
                    'server-sideContext': true,
                })
                features.credentialsProvider.hasCredentials.returns(true)

                await features.initialize(server)
                await clock.tickAsync(5000)

                sinon.assert.calledWith(features.logging.log, 'Workspace context workflow initialized')
                fileUploadJobManager = startFileUploadJobConsumer.firstCall.thisValue
            })

            afterEach(() => {
                fs.rmSync(tempDir, { recursive: true, force: true })
            })

            it('processes the next file of a create event after a file that is a symbolic link', async () => {
                fs.writeFileSync(path.join(tempDir, 'secret.ts'), 'export const secret = 1\n')
                fs.symlinkSync(path.join(tempDir, 'secret.ts'), path.join(ws, 'src', 'link.ts'))
                fs.writeFileSync(path.join(ws, 'src', 'valid.ts'), 'export const valid = 1\n')
                const linkFile = { uri: URI.file(path.join(ws, 'src', 'link.ts')).toString() }
                const validFile = { uri: URI.file(path.join(ws, 'src', 'valid.ts')).toString() }

                await features.lsp.workspace.onDidCreateFiles.firstCall.args[0]({ files: [linkFile, validFile] })

                assert.deepStrictEqual(
                    fileUploadJobManager.jobQueue.map(job => [job.eventType, job.file, job.fileMetadata.relativePath]),
                    [[FileUploadJobType.DID_CREATE_FILE, validFile, path.join('ws', 'src', 'valid.ts', 'files.zip')]]
                )
            })

            for (const order of ['before', 'after'] as const) {
                it(`processes a created file ${order} a file of the same event that is a link to a missing file`, async () => {
                    fs.symlinkSync(path.join(tempDir, 'missing.ts'), path.join(ws, 'src', 'dangling.ts'))
                    fs.writeFileSync(path.join(ws, 'src', 'valid.ts'), 'export const valid = 1\n')
                    const danglingFile = { uri: URI.file(path.join(ws, 'src', 'dangling.ts')).toString() }
                    const validFile = { uri: URI.file(path.join(ws, 'src', 'valid.ts')).toString() }
                    const files = order === 'before' ? [validFile, danglingFile] : [danglingFile, validFile]

                    await features.lsp.workspace.onDidCreateFiles.firstCall.args[0]({ files })

                    assert.deepStrictEqual(
                        fileUploadJobManager.jobQueue.map(job => [
                            job.eventType,
                            job.file,
                            job.fileMetadata.relativePath,
                        ]),
                        [
                            [
                                FileUploadJobType.DID_CREATE_FILE,
                                validFile,
                                path.join('ws', 'src', 'valid.ts', 'files.zip'),
                            ],
                        ]
                    )
                    sinon.assert.calledWith(
                        features.logging.warn,
                        sinon.match((message: string) =>
                            message.startsWith(`Error processing created file ${danglingFile.uri}: Error: ENOENT`)
                        )
                    )
                    sinon.assert.neverCalledWith(features.logging.error, sinon.match(/Error handling create event/))
                })

                it(`processes a renamed file ${order} a file of the same event renamed to a link to a missing file`, async () => {
                    fs.symlinkSync(path.join(tempDir, 'missing.ts'), path.join(ws, 'src', 'dangling.ts'))
                    fs.writeFileSync(path.join(ws, 'src', 'valid.ts'), 'export const valid = 1\n')
                    const danglingRename = {
                        oldUri: URI.file(path.join(ws, 'src', 'old-dangling.ts')).toString(),
                        newUri: URI.file(path.join(ws, 'src', 'dangling.ts')).toString(),
                    }
                    const validRename = {
                        oldUri: URI.file(path.join(ws, 'src', 'old-valid.ts')).toString(),
                        newUri: URI.file(path.join(ws, 'src', 'valid.ts')).toString(),
                    }
                    const files = order === 'before' ? [validRename, danglingRename] : [danglingRename, validRename]

                    await features.lsp.workspace.onDidRenameFiles.firstCall.args[0]({ files })

                    assert.deepStrictEqual(
                        fileUploadJobManager.jobQueue.map(job => [
                            job.eventType,
                            job.file,
                            job.fileMetadata.relativePath,
                        ]),
                        [
                            [
                                FileUploadJobType.DID_RENAME_FILE,
                                validRename,
                                path.join('ws', 'src', 'valid.ts', 'files.zip'),
                            ],
                        ]
                    )
                    sinon.assert.calledWith(
                        features.logging.warn,
                        sinon.match((message: string) =>
                            message.startsWith(
                                `Error processing renamed file ${danglingRename.oldUri} to ${danglingRename.newUri}: Error: ENOENT`
                            )
                        )
                    )
                    sinon.assert.neverCalledWith(features.logging.error, sinon.match(/Error handling rename event/))
                })
            }

            it('processes a created directory whose name has no file extension', async () => {
                fs.writeFileSync(path.join(ws, 'src', 'real.ts'), 'export const real = 1\n')
                const addNewDirectories = sinon.spy(ArtifactManager.prototype, 'addNewDirectories')
                const srcDirectory = { uri: URI.file(path.join(ws, 'src')).toString() }

                await features.lsp.workspace.onDidCreateFiles.firstCall.args[0]({ files: [srcDirectory] })

                sinon.assert.calledOnce(addNewDirectories)
                const [directories, workspaceFolder] = addNewDirectories.firstCall.args
                assert.deepStrictEqual(
                    directories.map(directory => directory.toString()),
                    [srcDirectory.uri]
                )
                // The folder that getWorkspaceFolder returned
                assert.strictEqual(workspaceFolder, folder)
                assert.deepStrictEqual(
                    fileUploadJobManager.jobQueue.map(job => [job.eventType, job.file, job.fileMetadata.relativePath]),
                    [[FileUploadJobType.DID_CREATE_FILE, srcDirectory, path.join('ws', 'src', 'files.zip')]]
                )
            })

            // In each test of the two lists below, the skipped entry comes first, so the test also shows that the next
            // entry of the event is processed
            const createSkips: { name: string; makeUri: () => string }[] = [
                {
                    name: 'a created file outside every workspace folder',
                    makeUri: () => {
                        fs.mkdirSync(path.join(tempDir, 'elsewhere'))
                        fs.writeFileSync(path.join(tempDir, 'elsewhere', 'other.ts'), 'export const other = 1\n')
                        const uri = URI.file(path.join(tempDir, 'elsewhere', 'other.ts')).toString()
                        workspaceFolderManager.getWorkspaceFolder.withArgs(uri).returns(undefined)
                        return uri
                    },
                },
                {
                    name: 'a created file that an ignore pattern matches',
                    makeUri: () => {
                        fs.mkdirSync(path.join(ws, 'node_modules', 'pkg'), { recursive: true })
                        fs.writeFileSync(path.join(ws, 'node_modules', 'pkg', 'index.ts'), 'export const pkg = 1\n')
                        return URI.file(path.join(ws, 'node_modules', 'pkg', 'index.ts')).toString()
                    },
                },
                {
                    name: 'a created file whose name gives no language',
                    makeUri: () => {
                        fs.writeFileSync(path.join(ws, 'src', 'notes.txt'), 'notes\n')
                        return URI.file(path.join(ws, 'src', 'notes.txt')).toString()
                    },
                },
                {
                    name: 'a created file of a language that workspace context does not support',
                    makeUri: () => {
                        fs.writeFileSync(path.join(ws, 'src', 'main.go'), 'package main\n')
                        return URI.file(path.join(ws, 'src', 'main.go')).toString()
                    },
                },
                {
                    name: 'a created empty directory',
                    makeUri: () => {
                        fs.mkdirSync(path.join(ws, 'empty'))
                        return URI.file(path.join(ws, 'empty')).toString()
                    },
                },
            ]
            for (const { name, makeUri } of createSkips) {
                it(`skips ${name} with no warning and processes the next file of the event`, async () => {
                    const skippedFile = { uri: makeUri() }
                    fs.writeFileSync(path.join(ws, 'src', 'valid.ts'), 'export const valid = 1\n')
                    const validFile = { uri: URI.file(path.join(ws, 'src', 'valid.ts')).toString() }
                    const processNewFile = sinon.spy(ArtifactManager.prototype, 'processNewFile')
                    const addNewDirectories = sinon.spy(ArtifactManager.prototype, 'addNewDirectories')
                    // The setup logs warnings of its own; the handler logs none
                    features.logging.warn.resetHistory()

                    await features.lsp.workspace.onDidCreateFiles.firstCall.args[0]({
                        files: [skippedFile, validFile],
                    })

                    assert.deepStrictEqual(
                        processNewFile.getCalls().map(call => call.args[1]),
                        [validFile.uri]
                    )
                    sinon.assert.notCalled(addNewDirectories)
                    assert.deepStrictEqual(
                        fileUploadJobManager.jobQueue.map(job => [
                            job.eventType,
                            job.file,
                            job.fileMetadata.relativePath,
                        ]),
                        [
                            [
                                FileUploadJobType.DID_CREATE_FILE,
                                validFile,
                                path.join('ws', 'src', 'valid.ts', 'files.zip'),
                            ],
                        ]
                    )
                    sinon.assert.notCalled(features.logging.warn)
                })
            }

            const renameSkips: { name: string; makeNewUri: () => string }[] = [
                {
                    name: 'a file renamed to a path outside every workspace folder',
                    makeNewUri: () => {
                        const uri = URI.file(path.join(tempDir, 'elsewhere', 'other.ts')).toString()
                        workspaceFolderManager.getWorkspaceFolder.withArgs(uri).returns(undefined)
                        return uri
                    },
                },
                {
                    name: 'a file renamed to a path that an ignore pattern matches',
                    makeNewUri: () => URI.file(path.join(ws, 'node_modules', 'pkg', 'index.ts')).toString(),
                },
            ]
            for (const { name, makeNewUri } of renameSkips) {
                it(`skips ${name} with no warning and processes the next file of the event`, async () => {
                    const skippedRename = {
                        oldUri: URI.file(path.join(ws, 'src', 'old-skipped.ts')).toString(),
                        newUri: makeNewUri(),
                    }
                    fs.writeFileSync(path.join(ws, 'src', 'valid.ts'), 'export const valid = 1\n')
                    const validRename = {
                        oldUri: URI.file(path.join(ws, 'src', 'old-valid.ts')).toString(),
                        newUri: URI.file(path.join(ws, 'src', 'valid.ts')).toString(),
                    }
                    const handleRename = sinon.spy(ArtifactManager.prototype, 'handleRename')
                    // The setup logs warnings of its own; the handler logs none
                    features.logging.warn.resetHistory()

                    await features.lsp.workspace.onDidRenameFiles.firstCall.args[0]({
                        files: [skippedRename, validRename],
                    })

                    assert.deepStrictEqual(
                        handleRename.getCalls().map(call => call.args[2]),
                        [validRename.newUri]
                    )
                    assert.deepStrictEqual(
                        fileUploadJobManager.jobQueue.map(job => [
                            job.eventType,
                            job.file,
                            job.fileMetadata.relativePath,
                        ]),
                        [
                            [
                                FileUploadJobType.DID_RENAME_FILE,
                                validRename,
                                path.join('ws', 'src', 'valid.ts', 'files.zip'),
                            ],
                        ]
                    )
                    sinon.assert.notCalled(features.logging.warn)
                })
            }
        })
    }
})
