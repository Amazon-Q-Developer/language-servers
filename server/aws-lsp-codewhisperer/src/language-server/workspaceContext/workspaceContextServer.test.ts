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

                // The file event handlers act only for an eligible user: opted in, signed in with a bearer token and
                // in the A/B treatment, which the workflow reads in an interval of 5 seconds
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
        })
    }
})
