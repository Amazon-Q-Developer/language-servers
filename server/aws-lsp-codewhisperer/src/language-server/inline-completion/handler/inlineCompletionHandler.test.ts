import * as assert from 'assert'
import * as sinon from 'sinon'
import { TextDocument } from 'vscode-languageserver-textdocument'
import { InlineCompletionHandler } from './inlineCompletionHandler'
import { SessionManager } from '../session/sessionManager'
import { CodePercentageTracker } from '../tracker/codePercentageTracker'
import { RecentEditTracker } from '../tracker/codeEditTracker'
import { CursorTracker } from '../tracker/cursorTracker'
import { StreakTracker } from '../tracker/streakTracker'
import { TelemetryService } from '../../../shared/telemetry/telemetryService'
import { UserWrittenCodeTracker } from '../../../shared/userWrittenCodeTracker'
import { InlineCompletionTriggerKind, CancellationToken } from '@aws/language-server-runtimes/server-interface'
import { EMPTY_RESULT } from '../contants/constants'
import * as IdleWorkspaceManagerModule from '../../workspaceContext/IdleWorkspaceManager'
import * as telemetryModule from '../telemetry/telemetry'
import * as textDocumentUtils from '../utils/textDocumentUtils'
import { CodeWhispererServiceIAM, CodeWhispererServiceToken } from '../../../shared/codeWhispererService'
import { WorkspaceFolderManager } from '../../workspaceContext/workspaceFolderManager'

describe('InlineCompletionHandler', () => {
    const testDocument = TextDocument.create('file:///test.cs', 'csharp', 1, 'test content')

    const completionParams = {
        textDocument: { uri: testDocument.uri },
        position: { line: 0, character: 0 },
        context: { triggerKind: InlineCompletionTriggerKind.Invoked },
    }

    let handler: InlineCompletionHandler
    let completionSessionManager: SessionManager
    let amazonQServiceManager: any
    let codePercentageTracker: sinon.SinonStubbedInstance<CodePercentageTracker>
    let userWrittenCodeTracker: sinon.SinonStubbedInstance<UserWrittenCodeTracker>
    let recentEditTracker: sinon.SinonStubbedInstance<RecentEditTracker>
    let cursorTracker: sinon.SinonStubbedInstance<CursorTracker>
    let streakTracker: sinon.SinonStubbedInstance<StreakTracker>
    let telemetryService: sinon.SinonStubbedInstance<TelemetryService>
    let lsp: any
    let telemetry: any
    let credentialsProvider: any
    let workspace: any
    let logging: any
    let getTextDocumentStub: sinon.SinonStub

    beforeEach(() => {
        SessionManager.reset()
        completionSessionManager = SessionManager.getInstance('COMPLETIONS')

        amazonQServiceManager = {
            getCodewhispererService: sinon.stub(),
            getConfiguration: sinon.stub().returns({ inlineSuggestions: {} }),
        }
        codePercentageTracker = sinon.createStubInstance(CodePercentageTracker)
        userWrittenCodeTracker = sinon.createStubInstance(UserWrittenCodeTracker)
        recentEditTracker = sinon.createStubInstance(RecentEditTracker)
        cursorTracker = sinon.createStubInstance(CursorTracker)
        streakTracker = sinon.createStubInstance(StreakTracker)
        telemetryService = sinon.createStubInstance(TelemetryService)

        workspace = { getWorkspaceFolder: sinon.stub() }
        logging = { log: sinon.stub(), debug: sinon.stub() }
        lsp = { getClientInitializeParams: sinon.stub() } as any
        telemetry = { emitMetric: sinon.stub() } as any
        credentialsProvider = { getConnectionMetadata: sinon.stub() } as any

        // Stub IdleWorkspaceManager, telemetry functions, and textDocumentUtils
        sinon.stub(IdleWorkspaceManagerModule.IdleWorkspaceManager, 'recordActivityTimestamp')
        sinon.stub(telemetryModule, 'emitServiceInvocationTelemetry')
        sinon.stub(telemetryModule, 'emitServiceInvocationFailure')
        sinon.stub(telemetryModule, 'emitUserTriggerDecisionTelemetry')
        getTextDocumentStub = sinon.stub(textDocumentUtils, 'getTextDocument')

        handler = new InlineCompletionHandler(
            logging,
            workspace,
            amazonQServiceManager,
            completionSessionManager,
            codePercentageTracker,
            userWrittenCodeTracker,
            recentEditTracker,
            cursorTracker,
            streakTracker,
            telemetry,
            telemetryService,
            credentialsProvider,
            () => false,
            () => 1000,
            lsp
        )
    })

    afterEach(() => {
        sinon.restore()
    })

    it('should return empty result when concurrent request is in progress', async () => {
        // Make handler busy
        handler['isOnInlineCompletionHandlerInProgress'] = true

        const result = await handler.onInlineCompletion(completionParams, CancellationToken.None)

        assert.deepEqual(result, EMPTY_RESULT)
        sinon.assert.calledWith(logging.log, 'Skip concurrent inline completion')
    })

    it('should return empty result when service manager not initialized', async () => {
        handler = new InlineCompletionHandler(
            logging,
            workspace,
            null as any,
            completionSessionManager,
            codePercentageTracker,
            userWrittenCodeTracker,
            recentEditTracker,
            cursorTracker,
            streakTracker,
            { emitMetric: sinon.stub() } as any,
            telemetryService,
            { getConnectionMetadata: sinon.stub() } as any,
            () => false,
            () => 1000,
            { getClientInitializeParams: sinon.stub() } as any
        )

        const result = await handler.onInlineCompletion(completionParams, CancellationToken.None)

        assert.deepEqual(result, EMPTY_RESULT)
        sinon.assert.calledWith(logging.log, 'Amazon Q Service Manager not initialized yet')
    })

    it('should return empty result when text document not found', async () => {
        getTextDocumentStub.resolves(null)

        const result = await handler.onInlineCompletion(completionParams, CancellationToken.None)

        assert.deepEqual(result, EMPTY_RESULT)
        sinon.assert.calledWith(logging.log, `textDocument [${testDocument.uri}] not found`)
    })

    it('should track cursor position when cursor tracker available', async () => {
        getTextDocumentStub.resolves(null) // Will return early

        await handler.onInlineCompletion(completionParams, CancellationToken.None)

        sinon.assert.calledWith(cursorTracker.trackPosition, testDocument.uri, completionParams.position)
    })

    describe('logging of a new completion request', () => {
        const marker = 'LOGGED_TEXT_MARKER'
        const leftText = `var key = "${marker}-left";\n`
        const rightText = `var other = "${marker}-right";`
        const supplementalContent = `class Other { string edit = "${marker}-edit"; }`
        const document = TextDocument.create('file:///test.cs', 'csharp', 1, leftText + rightText)

        const fieldsOfBothRequests = {
            fileUri: 'file:///test.cs',
            filename: 'test.cs',
            language: 'csharp',
            leftFileContentLength: leftText.length,
            rightFileContentLength: rightText.length,
            maxResults: 5,
            supplementalContextCount: 1,
            supplementalContexts: [
                {
                    filePath: 'file:///other.cs',
                    type: 'PreviousEditorState',
                    contentLength: supplementalContent.length,
                },
            ],
        }
        const fieldsOfTokenRequests = {
            ...fieldsOfBothRequests,
            editorStateFilePath: 'file:///test.cs',
            editorStateTextLength: document.getText().length,
            cursorPosition: { line: 1, character: 0 },
        }
        const serviceCases: {
            serviceName: string
            createService: () =>
                | sinon.SinonStubbedInstance<CodeWhispererServiceToken>
                | sinon.SinonStubbedInstance<CodeWhispererServiceIAM>
            workspaceId?: string
            expectedFields: object
        }[] = [
            {
                serviceName: 'CodeWhispererServiceToken',
                createService: () => sinon.createStubInstance(CodeWhispererServiceToken),
                expectedFields: fieldsOfTokenRequests,
            },
            {
                serviceName: 'CodeWhispererServiceToken, and the ID of a connected workspace',
                createService: () => sinon.createStubInstance(CodeWhispererServiceToken),
                workspaceId: 'workspace-id',
                expectedFields: { ...fieldsOfTokenRequests, workspaceId: 'workspace-id' },
            },
            {
                serviceName: 'CodeWhispererServiceIAM',
                createService: () => sinon.createStubInstance(CodeWhispererServiceIAM),
                expectedFields: fieldsOfBothRequests,
            },
        ]
        for (const { serviceName, createService, workspaceId, expectedFields } of serviceCases) {
            it(`logs lengths in place of the file text and the supplemental context with ${serviceName}`, async () => {
                if (workspaceId) {
                    // The token request gets the ID of a workspace whose connection is open
                    sinon.stub(WorkspaceFolderManager, 'getInstance').returns({
                        getWorkspaceState: () => ({ webSocketClient: { isConnected: () => true }, workspaceId }),
                    } as unknown as WorkspaceFolderManager)
                }
                const allLogging = {
                    log: sinon.stub(),
                    debug: sinon.stub(),
                    info: sinon.stub(),
                    warn: sinon.stub(),
                    error: sinon.stub(),
                }
                const service = createService()
                service.constructSupplementalContext.resolves({
                    items: [
                        { filePath: 'file:///other.cs', content: supplementalContent, type: 'PreviousEditorState' },
                    ],
                    supContextData: {
                        isUtg: false,
                        isProcessTimeout: false,
                        supplementalContextItems: [],
                        contentsLength: supplementalContent.length,
                        latency: 0,
                        strategy: 'recentEdits',
                    },
                })
                service.generateSuggestions.resolves({
                    suggestions: [],
                    responseContext: { requestId: 'request-id', codewhispererSessionId: 'session-id' },
                })
                amazonQServiceManager.getCodewhispererService.returns(service)
                getTextDocumentStub.resolves(document)
                handler = new InlineCompletionHandler(
                    allLogging,
                    workspace,
                    amazonQServiceManager,
                    completionSessionManager,
                    codePercentageTracker,
                    userWrittenCodeTracker,
                    recentEditTracker,
                    cursorTracker,
                    streakTracker,
                    telemetry,
                    telemetryService,
                    credentialsProvider,
                    () => false,
                    () => 1000,
                    lsp
                )

                await handler.onInlineCompletion(
                    { ...completionParams, position: { line: 1, character: 0 } },
                    CancellationToken.None
                )

                // The request that the handler sends holds the marker, and the workspace ID when there is one
                sinon.assert.calledOnce(service.generateSuggestions)
                const sentRequest = JSON.stringify(service.generateSuggestions.firstCall.args[0])
                assert.ok(sentRequest.includes(marker))
                assert.strictEqual(JSON.parse(sentRequest).workspaceId, workspaceId)
                const loggedLines = Object.values(allLogging).flatMap(stub =>
                    stub.getCalls().map(call => call.args.map(String).join(' '))
                )
                for (const line of loggedLines) {
                    assert.ok(!line.includes(marker), `A log line holds file text: ${line}`)
                }
                const requestLine = loggedLines.find(line => line.includes('generateCompletion request = '))
                assert.ok(requestLine, 'No log line for the request')
                const requestFields = JSON.parse(requestLine.split('generateCompletion request = ')[1])
                assert.deepStrictEqual(requestFields, expectedFields)
            })
        }
    })
})
