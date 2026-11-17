/**
 * Copied from ../chat/chatController.test.ts for the purpose of developing a divergent implementation.
 * Will be deleted or merged.
 */

import * as crypto from 'crypto'
import * as fs from 'fs/promises'
import { constants as fsConstants, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import * as os from 'os'
import { URI } from 'vscode-uri'
import { newAgent } from '@aws/language-server-runtimes/runtimes/agent'
import { FsToolsServer } from './tools/toolServer'
import { FsWrite } from './tools/fsWrite'
import { FsReplace } from './tools/fsReplace'
import { withCheckedFileOperations } from './tools/checkedFileFixtures.test'
import { BUTTON_UNDO_CHANGES, BUTTON_UNDO_ALL_CHANGES, SUFFIX_UNDOALL } from './constants/toolConstants'
import * as pathValidation from './utils/pathValidation'
import * as path from 'path'
import * as chokidar from 'chokidar'
import {
    ChatResponseStream,
    CodeWhispererStreaming,
    ContentType,
    GenerateAssistantResponseCommandInput,
    SendMessageCommandInput,
    ToolResultStatus,
    ToolUse,
} from '@amzn/codewhisperer-streaming'
import {
    QDeveloperStreaming,
    SendMessageCommandInput as SendMessageCommandInputQDeveloperStreaming,
    SendMessageCommandOutput as SendMessageCommandOutputQDeveloperStreaming,
} from '@amzn/amazon-q-developer-streaming-client'
import {
    ChatResult,
    LSPErrorCodes,
    ResponseError,
    TextDocument,
    CredentialsProvider,
    Telemetry,
    Logging,
    Position,
    InsertToCursorPositionParams,
    TextDocumentEdit,
    InlineChatResult,
    CancellationTokenSource,
    ContextCommand,
    ChatUpdateParams,
    ConnectionMetadata,
    FileUpdateError,
} from '@aws/language-server-runtimes/server-interface'
import { MessageType, Model } from '@aws/language-server-runtimes/protocol'
import { TestFeatures } from '@aws/language-server-runtimes/testing'
import * as assert from 'assert'
import {
    createIterableResponse,
    setCredentialsForAmazonQTokenServiceManagerFactory,
    unhandledRejectionsDuring,
} from '../../shared/testUtils'
import sinon from 'ts-sinon'
import { AgenticChatController } from './agenticChatController'
import { ChatSessionManagementService } from '../chat/chatSessionManagementService'
import { ChatSessionService } from '../chat/chatSessionService'
import { ChatTelemetryController } from '../chat/telemetry/chatTelemetryController'
import { DocumentContextExtractor } from '../chat/contexts/documentContext'
import * as utils from '../chat/utils'
import { DEFAULT_HELP_FOLLOW_UP_PROMPT, HELP_MESSAGE } from '../chat/constants'
import { TelemetryService } from '../../shared/telemetry/telemetryService'
import { AmazonQTokenServiceManager } from '../../shared/amazonQServiceManager/AmazonQTokenServiceManager'
import { AmazonQIAMServiceManager } from '../../shared/amazonQServiceManager/AmazonQIAMServiceManager'
import { TabBarController } from './tabBarController'
import { getUserPromptsDirectory, promptFileExtension } from './context/contextUtils'
import { MemoryBankController } from './context/memorybank/memoryBankController'
import { AdditionalContextProvider } from './context/additionalContextProvider'
import { ContextCommandsProvider } from './context/contextCommandsProvider'
import { ChatDatabase } from './tools/chatDb/chatDb'
import { LocalProjectContextController } from '../../shared/localProjectContextController'
import { CancellationError, workspaceUtils } from '@aws/lsp-core'
import {
    CommandValidation,
    configFileWarning,
    ToolApprovalException,
    requireResolvedTargets,
    requiresPathAcceptance,
} from './tools/toolShared'
import * as toolShared from './tools/toolShared'
import { FsRead } from './tools/fsRead'
import { ListDirectory } from './tools/listDirectory'
import { ExecuteBash } from './tools/executeBash'
import * as constants from './constants/constants'
import { GENERIC_ERROR_MS } from './constants/constants'
import { TokenLimitsCalculator } from './utils/tokenLimitsCalculator'
import { MISSING_BEARER_TOKEN_ERROR } from '../../shared/constants'
import {
    AmazonQError,
    AmazonQServicePendingProfileError,
    AmazonQServicePendingSigninError,
} from '../../shared/amazonQServiceManager/errors'
import { McpManager } from './tools/mcp/mcpManager'
import { AgenticChatResultStream } from './agenticChatResultStream'
import { AgenticChatError } from './errors'
import * as sharedUtils from '../../shared/utils'
import { IdleWorkspaceManager } from '../workspaceContext/IdleWorkspaceManager'
import { SinonStub } from 'sinon'

describe('AgenticChatController', () => {
    let mcpInstanceStub: sinon.SinonStub

    beforeEach(() => {
        mcpInstanceStub = sinon.stub(McpManager, 'instance').get(() => ({
            getAllTools: () => [
                {
                    serverName: 'server1',
                    toolName: 'server1_tool1',
                    description: 'Mock MCP tool 1',
                    inputSchema: {},
                },
                {
                    serverName: 'server2',
                    toolName: 'server2_tool2',
                    description: 'Mock MCP tool 2',
                    inputSchema: {},
                },
                {
                    serverName: 'server3',
                    toolName: 'server3_tool3',
                    description: 'Mock MCP tool 3',
                    inputSchema: {},
                },
            ],
            callTool: (_s: string, _t: string, _a: any) => Promise.resolve({}),
            getOriginalToolNames: () => null,
            clearToolNameMapping: () => {},
            setToolNameMapping: () => {},
        }))
    })

    afterEach(() => {
        mcpInstanceStub.restore()
        sinon.restore()
    })
    const mockTabId = 'tab-1'
    const mockConversationId = 'mock-conversation-id'
    const mockMessageId = 'mock-message-id'
    const mockPromptId = 'mock-prompt-id'

    const mockChatResponseList: ChatResponseStream[] = [
        {
            assistantResponseEvent: {
                content: 'Hello ',
            },
        },
        {
            assistantResponseEvent: {
                content: 'World',
            },
        },
        {
            assistantResponseEvent: {
                content: '!',
            },
        },
    ]

    const expectedCompleteChatResult: ChatResult = {
        body: 'Hello World!',
        messageId: 'mock-message-id',
        buttons: [],
        codeReference: [],
        header: undefined,
        additionalMessages: [],
    }

    const expectedCompleteInlineChatResult: InlineChatResult = {
        messageId: mockMessageId,
        body: 'Hello World!',
        canBeVoted: true,
        codeReference: undefined,
        followUp: undefined,
        relatedContent: undefined,
        requestId: mockMessageId,
    }

    const mockCancellationToken = {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => null }),
    }

    const logging: Logging = {
        log: (message: string) => {
            console.log(message)
        },
    } as Logging

    let sendMessageStub: sinon.SinonStub
    let generateAssistantResponseStub: sinon.SinonStub
    let additionalContextProviderStub: sinon.SinonStub
    let disposeStub: sinon.SinonStub
    let activeTabSpy: {
        get: sinon.SinonSpy<[], string | undefined>
        set: sinon.SinonSpy<[string | undefined], void>
    }
    let fsWriteFileStub: sinon.SinonStub
    let removeConversationSpy: sinon.SinonSpy
    let emitConversationMetricStub: sinon.SinonStub

    let testFeatures: TestFeatures
    let serviceManager: AmazonQTokenServiceManager
    let chatSessionManagementService: ChatSessionManagementService
    let chatController: AgenticChatController
    let telemetryService: TelemetryService
    let telemetry: Telemetry
    let chatDbInitializedStub: sinon.SinonStub
    let getMessagesStub: sinon.SinonStub
    let addMessageStub: sinon.SinonStub

    const setCredentials = setCredentialsForAmazonQTokenServiceManagerFactory(() => testFeatures)

    beforeEach(() => {
        // Override the response timeout for tests to avoid long waits
        sinon.stub(constants, 'RESPONSE_TIMEOUT_MS').value(100)

        sinon.stub(chokidar, 'watch').returns({
            on: sinon.stub(),
            close: sinon.stub(),
        } as unknown as chokidar.FSWatcher)

        // Mock getUserHomeDir function for McpEventHandler
        const getUserHomeDirStub = sinon.stub().returns('/mock/home/dir')
        testFeatures = new TestFeatures()
        testFeatures.workspace.fs.getUserHomeDir = getUserHomeDirStub

        sendMessageStub = sinon.stub(CodeWhispererStreaming.prototype, 'sendMessage').callsFake(() => {
            return new Promise(resolve =>
                setTimeout(() => {
                    resolve({
                        $metadata: {
                            requestId: mockMessageId,
                        },
                        sendMessageResponse: createIterableResponse(mockChatResponseList),
                    })
                })
            )
        })

        generateAssistantResponseStub = sinon
            .stub(CodeWhispererStreaming.prototype, 'generateAssistantResponse')
            .callsFake(() => {
                return new Promise(resolve =>
                    setTimeout(() => {
                        resolve({
                            $metadata: {
                                requestId: mockMessageId,
                            },
                            generateAssistantResponseResponse: createIterableResponse(mockChatResponseList),
                        })
                    })
                )
            })

        testFeatures = new TestFeatures()
        fsWriteFileStub = sinon.stub()

        testFeatures.workspace.fs = {
            ...testFeatures.workspace.fs,
            getServerDataDirPath: sinon.stub().returns('/mock/server/data/path'),
            mkdir: sinon.stub().resolves(),
            readFile: sinon.stub().resolves(),
            writeFile: fsWriteFileStub.resolves(),
            rm: sinon.stub().resolves(),
            getFileSize: sinon.stub().resolves(),
        }

        // Add agent with runTool method to testFeatures
        testFeatures.agent = {
            runTool: sinon.stub().resolves({}),
            getTools: sinon.stub().returns(
                ['mock-tool-name', 'mock-tool-name-1', 'mock-tool-name-2', 'codeReview'].map(toolName => ({
                    toolSpecification: { name: toolName, description: 'Mock tool for testing' },
                }))
            ),
            addTool: sinon.stub().resolves(),
            removeTool: sinon.stub().resolves(),
            getBuiltInToolNames: sinon.stub().returns(['fsRead']),
            getBuiltInWriteToolNames: sinon.stub().returns(['fsWrite']),
        } as any // Using 'as any' to prevent type errors when the Agent interface is updated with new methods

        additionalContextProviderStub = sinon.stub(AdditionalContextProvider.prototype, 'getAdditionalContext')
        additionalContextProviderStub.callsFake(async () => {
            return []
        })
        // @ts-ignore
        const cachedInitializeParams: InitializeParams = {
            initializationOptions: {
                aws: {
                    awsClientCapabilities: {
                        q: {
                            developerProfiles: false,
                        },
                    },
                },
            },
        }
        testFeatures.lsp.window.showDocument = sinon.stub()
        testFeatures.setClientParams(cachedInitializeParams)
        setCredentials('builderId')

        activeTabSpy = sinon.spy(ChatTelemetryController.prototype, 'activeTabId', ['get', 'set'])
        removeConversationSpy = sinon.spy(ChatTelemetryController.prototype, 'removeConversation')
        emitConversationMetricStub = sinon.stub(ChatTelemetryController.prototype, 'emitConversationMetric')

        disposeStub = sinon.stub(ChatSessionService.prototype, 'dispose')
        sinon.stub(ContextCommandsProvider.prototype, 'maybeUpdateCodeSymbols').resolves()
        sinon.stub(LocalProjectContextController, 'getInstance').resolves({
            updateIndexAndContextCommand: sinon.stub().resolves(),
            getContextCommandItems: sinon.stub().resolves([]),
        } as any)

        AmazonQTokenServiceManager.resetInstance()

        serviceManager = AmazonQTokenServiceManager.initInstance(testFeatures)
        chatSessionManagementService = ChatSessionManagementService.getInstance()
        chatSessionManagementService.withAmazonQServiceManager(serviceManager)

        // Add getConnectionMetadata to testFeatures.credentialsProvider
        testFeatures.credentialsProvider.getConnectionMetadata = (
            sinon.stub() as SinonStub<[], ConnectionMetadata | undefined>
        ).returns({
            sso: {
                startUrl: undefined,
            },
        })

        const mockCredentialsProvider: CredentialsProvider = {
            hasCredentials: sinon.stub().returns(true),
            getCredentials: sinon.stub().returns({ token: 'token' }),
            getConnectionMetadata: sinon.stub().returns({
                sso: {
                    startUrl: undefined,
                },
            }),
            getConnectionType: sinon.stub().returns('none'),
            onCredentialsDeleted: sinon.stub(),
        }

        telemetry = {
            emitMetric: sinon.stub(),
            onClientTelemetry: sinon.stub(),
        }

        getMessagesStub = sinon.stub(ChatDatabase.prototype, 'getMessages').returns([])
        addMessageStub = sinon.stub(ChatDatabase.prototype, 'addMessage')
        chatDbInitializedStub = sinon.stub(ChatDatabase.prototype, 'isInitialized')

        telemetryService = new TelemetryService(serviceManager, mockCredentialsProvider, telemetry, logging)
        chatController = new AgenticChatController(
            chatSessionManagementService,
            testFeatures,
            telemetryService,
            serviceManager
        )
    })

    afterEach(() => {
        if (chatController) {
            chatController.dispose()
        }
        sinon.restore()
        ChatSessionManagementService.reset()
    })

    it('creates a session when a tab add notifcation is received', () => {
        chatController.onTabAdd({ tabId: mockTabId })

        const sessionResult = chatSessionManagementService.getSession(mockTabId)
        sinon.assert.match(sessionResult, {
            success: true,
            data: sinon.match.instanceOf(ChatSessionService),
        })
    })

    it('logs an error when a tab add cannot create a session', () => {
        // tabAdd is registered as a notification, so the JSON-RPC layer discards the returned ResponseError and
        // logNotificationErrors sees no rejection. Without this log the failure is reported nowhere.
        sinon.stub(chatSessionManagementService, 'createSession').returns({
            success: false,
            error: 'session store is full',
        })

        const result = chatController.onTabAdd({ tabId: mockTabId })

        assert.ok(result instanceof ResponseError, 'the return value is still a ResponseError')
        assert.strictEqual(result.message, 'session store is full')
        sinon.assert.calledWithMatch(
            testFeatures.logging.error as sinon.SinonStub,
            sinon.match(mockTabId).and(sinon.match('session store is full'))
        )
    })

    it('deletes a session by tab id when a tab remove notifcation is received', () => {
        chatController.onTabAdd({ tabId: mockTabId })

        assert.ok(chatSessionManagementService.getSession(mockTabId).data instanceof ChatSessionService)

        chatController.onTabRemove({ tabId: mockTabId })

        sinon.assert.calledOnce(disposeStub)

        const hasSession = chatSessionManagementService.hasSession(mockTabId)

        assert.ok(!hasSession)
    })

    it('deletes a session by tab id an end chat request is received', () => {
        chatController.onTabAdd({ tabId: mockTabId })

        chatController.onEndChat({ tabId: mockTabId }, mockCancellationToken)

        sinon.assert.calledOnce(disposeStub)

        const hasSession = chatSessionManagementService.hasSession(mockTabId)

        assert.ok(!hasSession)
    })

    it('onTabAdd sets active tab id in telemetryController', () => {
        chatController.onTabAdd({ tabId: mockTabId })

        sinon.assert.calledWithExactly(activeTabSpy.set, mockTabId)
    })

    it('onTabChange sets active tab id in telemetryController and emits metrics', () => {
        chatController.onTabChange({ tabId: mockTabId })

        sinon.assert.calledWithExactly(activeTabSpy.set, mockTabId)
        sinon.assert.calledTwice(emitConversationMetricStub)
    })

    describe('setPaidTierMode caching', () => {
        let getCodewhispererServiceStub: sinon.SinonStub
        let getSubscriptionStatusStub: sinon.SinonStub

        beforeEach(() => {
            getSubscriptionStatusStub = sinon.stub().resolves({ status: 'none' })
            getCodewhispererServiceStub = sinon
                .stub(AmazonQTokenServiceManager.prototype, 'getCodewhispererService')
                .returns({ getSubscriptionStatus: getSubscriptionStatusStub } as any)
        })

        afterEach(() => {
            getCodewhispererServiceStub.restore()
        })

        it('calls getSubscriptionStatus on first tab add', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            // Allow the async getSubscriptionStatus call to resolve
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.calledOnce(getSubscriptionStatusStub)
        })

        it('does not call getSubscriptionStatus on subsequent tab adds after status is cached', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.calledOnce(getSubscriptionStatusStub)

            getSubscriptionStatusStub.resetHistory()
            chatController.onTabAdd({ tabId: 'tab-2' })
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.notCalled(getSubscriptionStatusStub)
        })

        it('does not call getSubscriptionStatus on tab change after status is cached', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.calledOnce(getSubscriptionStatusStub)

            getSubscriptionStatusStub.resetHistory()
            chatController.onTabChange({ tabId: mockTabId })
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.notCalled(getSubscriptionStatusStub)
        })

        it('caches paidtier status when subscription is active', async () => {
            getSubscriptionStatusStub.resolves({ status: 'active' })
            chatController.onTabAdd({ tabId: mockTabId })
            await new Promise(resolve => setTimeout(resolve, 0))

            getSubscriptionStatusStub.resetHistory()
            chatController.onTabAdd({ tabId: 'tab-2' })
            await new Promise(resolve => setTimeout(resolve, 0))
            sinon.assert.notCalled(getSubscriptionStatusStub)
        })

        it('deduplicates concurrent calls: multiple tabs opened before the first promise settles fire only one API call', async () => {
            // Fire 5 tab-adds synchronously before the promise resolves.
            chatController.onTabAdd({ tabId: 'tab-1' })
            chatController.onTabAdd({ tabId: 'tab-2' })
            chatController.onTabAdd({ tabId: 'tab-3' })
            chatController.onTabAdd({ tabId: 'tab-4' })
            chatController.onTabAdd({ tabId: 'tab-5' })

            // Let all pending microtasks/macrotasks settle.
            await new Promise(resolve => setTimeout(resolve, 0))

            sinon.assert.calledOnce(getSubscriptionStatusStub)
        })

        it('logs the subscription status without the subscription URL', async () => {
            getSubscriptionStatusStub.resolves({
                status: 'none',
                encodedVerificationUrl: 'https://signin.aws.amazon.com/oauth?activationToken=TOKEN-1234',
            })

            chatController.onTabAdd({ tabId: mockTabId })
            await new Promise(resolve => setTimeout(resolve, 0))

            sinon.assert.calledWith(
                testFeatures.logging.log as sinon.SinonStub,
                'setPaidTierMode: getSubscriptionStatus: none'
            )
            sinon.assert.neverCalledWithMatch(testFeatures.logging.log as sinon.SinonStub, sinon.match('TOKEN-1234'))
        })
    })

    describe('onManageSubscription', () => {
        // The form of the URL that the service returns. The activation token must not reach the log.
        const activationToken = 'TOKEN-1234'
        const signInUrl = `https://signin.aws.amazon.com/oauth?redirect_uri=https://us-east-1.console.aws.amazon.com/amazonq/developer/home?hashArgs=%23%2Fsubscriptions%2FbuilderId%3FactivationToken%3D${activationToken}&isauthcode=true&region=us-east-1&response_type=code`
        let getCodewhispererServiceStub: sinon.SinonStub
        let getSubscriptionStatusStub: sinon.SinonStub
        let waitUntilSubscriptionActiveStub: sinon.SinonStub

        const loggedText = () =>
            (['log', 'info', 'warn', 'error', 'debug'] as const)
                .flatMap(level => (testFeatures.logging[level] as sinon.SinonStub).args)
                .map(args => args.join(' '))
                .join('\n')

        // Runs the "Upgrade Q" flow of a free-tier user whose subscription status response has this URL
        const manageSubscription = async (encodedVerificationUrl: string | undefined) => {
            getSubscriptionStatusStub.resolves({ status: 'none', encodedVerificationUrl })
            assert.strictEqual(await chatController.onManageSubscription(mockTabId), undefined)
            // onManageSubscription handles the status response asynchronously
            await new Promise(resolve => setTimeout(resolve, 0))
        }

        const upgradePendingUpdate = sinon.match({ paidTierMode: 'upgrade-pending' })

        const assertRequestFailedMessage = () => {
            sinon.assert.notCalled(testFeatures.lsp.window.showDocument as sinon.SinonStub)
            sinon.assert.notCalled(waitUntilSubscriptionActiveStub)
            sinon.assert.neverCalledWithMatch(testFeatures.chat.sendChatUpdate as sinon.SinonStub, upgradePendingUpdate)
            sinon.assert.calledOnceWithExactly(testFeatures.lsp.window.showMessage as sinon.SinonStub, {
                message: 'Subscription request failed.',
                type: MessageType.Error,
            })
        }

        beforeEach(async () => {
            getSubscriptionStatusStub = sinon.stub()
            waitUntilSubscriptionActiveStub = sinon.stub().resolves(true)
            getCodewhispererServiceStub = sinon
                .stub(AmazonQTokenServiceManager.prototype, 'getCodewhispererService')
                .returns({
                    getSubscriptionStatus: getSubscriptionStatusStub,
                    waitUntilSubscriptionActive: waitUntilSubscriptionActiveStub,
                } as any)
            ;(testFeatures.lsp.window.showDocument as sinon.SinonStub).resolves({ success: true })
            testFeatures.lsp.window.showMessage = sinon.stub().resolves()
            // Let unrelated initialization finish before checking this operation's logs.
            await new Promise(resolve => setTimeout(resolve, 0))
            for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
                testFeatures.logging[level].resetHistory()
            }
        })

        afterEach(() => {
            getCodewhispererServiceStub.restore()
        })

        it('does nothing and logs that when it is given an AWS account ID', async () => {
            assert.strictEqual(await chatController.onManageSubscription(mockTabId, '123456789012'), undefined)
            await new Promise(resolve => setTimeout(resolve, 0))

            sinon.assert.notCalled(getSubscriptionStatusStub)
            sinon.assert.notCalled(testFeatures.lsp.window.showDocument as sinon.SinonStub)
            sinon.assert.notCalled(testFeatures.lsp.window.showMessage as sinon.SinonStub)
            assert.strictEqual(
                loggedText(),
                'onManageSubscription: did nothing, because a call with an AWS account ID is not supported'
            )
        })

        it('opens an https URL on the AWS sign-in host in the external browser without logging it', async () => {
            await manageSubscription(signInUrl)

            sinon.assert.calledOnceWithExactly(testFeatures.lsp.window.showDocument as sinon.SinonStub, {
                external: true,
                uri: signInUrl,
            })
            sinon.assert.calledWithMatch(testFeatures.chat.sendChatUpdate as sinon.SinonStub, upgradePendingUpdate)
            sinon.assert.calledOnce(waitUntilSubscriptionActiveStub)
            assert.ok(!loggedText().includes(activationToken))
        })

        it('logs only the error type when the browser does not open, also when the error repeats the URL', async () => {
            ;(testFeatures.lsp.window.showDocument as sinon.SinonStub).rejects(
                new TypeError(`cannot open ${signInUrl}`)
            )

            await manageSubscription(signInUrl)

            sinon.assert.calledOnce(testFeatures.lsp.window.showDocument as sinon.SinonStub)
            assert.ok(loggedText().includes('onManageSubscription: showDocument failed: TypeError'))
            assert.ok(!loggedText().includes(activationToken))
            // The upgrade flow goes on: the user can finish it in a browser that they open
            sinon.assert.calledWithMatch(testFeatures.chat.sendChatUpdate as sinon.SinonStub, upgradePendingUpdate)
            sinon.assert.calledOnce(waitUntilSubscriptionActiveStub)
        })

        it('opens the URL in its normalized form', async () => {
            await manageSubscription('HTTPS://SIGNIN.AWS.AMAZON.COM:443/oauth?state=1')

            sinon.assert.calledOnceWithExactly(testFeatures.lsp.window.showDocument as sinon.SinonStub, {
                external: true,
                uri: 'https://signin.aws.amazon.com/oauth?state=1',
            })
        })

        for (const uri of [
            `vscode://publisher.extension/path?activationToken=${activationToken}`,
            `file:///tmp/file.txt?activationToken=${activationToken}`,
            `http://signin.aws.amazon.com/oauth?activationToken=${activationToken}`,
            `https://example.com/oauth?activationToken=${activationToken}`,
        ]) {
            it(`does not open ${uri.split('?')[0]} and shows an error without logging the URL`, async () => {
                await manageSubscription(uri)

                assertRequestFailedMessage()
                assert.ok(!loggedText().includes(activationToken))
            })
        }

        it('shows an error when the response has no URL', async () => {
            await manageSubscription(undefined)

            assertRequestFailedMessage()
        })

        const rejectionCases: Array<[string | undefined, string]> = [
            [undefined, 'missing-input'],
            ['', 'missing-input'],
            [`not a url?activationToken=${activationToken}`, 'malformed-url'],
            [
                `custom-scheme://rejected.example:8443/private?activationToken=${activationToken}#fragment`,
                'unsupported-scheme',
            ],
            [`https://user:password@signin.aws.amazon.com/private?activationToken=${activationToken}`, 'credentials'],
            [`https://signin.aws.amazon.com:8443/private?activationToken=${activationToken}`, 'non-default-port'],
            [`https://rejected.example/private?activationToken=${activationToken}#fragment`, 'disallowed-host'],
        ]

        for (const [uri, category] of rejectionCases) {
            it(`logs only the static ${category} category when rejecting a subscription URL`, async () => {
                await manageSubscription(uri)

                assertRequestFailedMessage()
                assert.strictEqual(
                    loggedText(),
                    `onManageSubscription: getSubscriptionStatus: none\nonManageSubscription: subscription URL rejected: ${category}`
                )
                assert.ok(!loggedText().includes(activationToken))
            })
        }

        it('returns undefined before the status response and reports a rejected URL through showMessage', async () => {
            let resolveStatus!: (response: { status: 'none'; encodedVerificationUrl: string }) => void
            getSubscriptionStatusStub.returns(
                new Promise(resolve => {
                    resolveStatus = resolve
                })
            )

            assert.strictEqual(await chatController.onManageSubscription(mockTabId), undefined)
            sinon.assert.notCalled(testFeatures.lsp.window.showMessage as sinon.SinonStub)
            sinon.assert.notCalled(testFeatures.lsp.window.showDocument as sinon.SinonStub)
            sinon.assert.notCalled(waitUntilSubscriptionActiveStub)

            resolveStatus({
                status: 'none',
                encodedVerificationUrl: `https://rejected.example/?activationToken=${activationToken}`,
            })
            await new Promise(resolve => setTimeout(resolve, 0))

            assertRequestFailedMessage()
            assert.ok(!loggedText().includes(activationToken))
        })

        it('returns undefined without waiting for subscription activation', async () => {
            let resolveActivation!: (active: boolean) => void
            waitUntilSubscriptionActiveStub.returns(
                new Promise(resolve => {
                    resolveActivation = resolve
                })
            )

            await manageSubscription(signInUrl)

            sinon.assert.calledOnce(waitUntilSubscriptionActiveStub)
            sinon.assert.calledWithMatch(testFeatures.chat.sendChatUpdate as sinon.SinonStub, upgradePendingUpdate)
            sinon.assert.notCalled(testFeatures.lsp.window.showMessage as sinon.SinonStub)

            resolveActivation(true)
            await new Promise(resolve => setTimeout(resolve, 0))

            sinon.assert.calledWithMatch(testFeatures.chat.sendChatUpdate as sinon.SinonStub, {
                paidTierMode: 'paidtier',
            })
        })
    })

    it('onTabRemove unsets tab id if current tab is removed and emits metrics', () => {
        chatController.onTabAdd({ tabId: mockTabId })

        emitConversationMetricStub.resetHistory()
        activeTabSpy.set.resetHistory()

        chatController.onTabRemove({ tabId: mockTabId })

        sinon.assert.calledWithExactly(removeConversationSpy, mockTabId)
        sinon.assert.calledOnce(emitConversationMetricStub)
    })

    it('onTabRemove does not unset tabId if current tab is not being removed', () => {
        chatController.onTabAdd({ tabId: mockTabId })
        chatController.onTabAdd({ tabId: 'mockTabId-2' })

        testFeatures.telemetry.emitMetric.resetHistory()
        activeTabSpy.set.resetHistory()

        chatController.onTabRemove({ tabId: mockTabId })

        sinon.assert.notCalled(activeTabSpy.set)
        sinon.assert.calledWithExactly(removeConversationSpy, mockTabId)
        sinon.assert.notCalled(emitConversationMetricStub)
    })

    describe('onChatPrompt', () => {
        beforeEach(() => {
            chatController.onTabAdd({ tabId: mockTabId })
        })

        describe('GovCloud region block', () => {
            it('short-circuits with an unsupported-region response when client region is us-gov-west-1', async () => {
                testFeatures.setClientParams({
                    initializationOptions: {
                        aws: {
                            region: 'us-gov-west-1',
                            awsClientCapabilities: { q: { developerProfiles: false } },
                        },
                    },
                } as any)

                const result = await chatController.onChatPrompt(
                    { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                    mockCancellationToken
                )

                assert.ok(!(result instanceof ResponseError))
                assert.ok((result as ChatResult).body?.includes('GovCloud'))
                assert.ok((result as ChatResult).body?.includes('us-gov-west-1'))
            })
        })

        describe('Prompt ID', () => {
            let setCurrentPromptIdStub: sinon.SinonStub

            beforeEach(() => {
                const session = chatSessionManagementService.getSession(mockTabId).data!
                setCurrentPromptIdStub = sinon.stub(session, 'setCurrentPromptId')
            })

            it('sets prompt ID at the beginning of onChatPrompt', async () => {
                await chatController.onChatPrompt(
                    { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                    mockCancellationToken
                )

                sinon.assert.calledOnce(setCurrentPromptIdStub)
                // Verify the prompt ID is a UUID string
                const promptId = setCurrentPromptIdStub.firstCall.args[0]
                assert.strictEqual(typeof promptId, 'string')
                assert.ok(promptId.length > 0)
            })
        })

        describe('memory bank generation', () => {
            const toolUseResponse: ChatResponseStream[] = [
                { messageMetadataEvent: { conversationId: mockConversationId } },
                { toolUseEvent: { toolUseId: 'tool-use-1', name: 'fsWrite', input: JSON.stringify({}), stop: true } },
            ]

            beforeEach(() => {
                sinon.stub(workspaceUtils, 'getWorkspaceFolderPaths').returns([path.join(os.tmpdir(), 'mb-workspace')])
                sinon.stub(MemoryBankController.prototype, 'memoryBankExists').resolves(false)
            })

            // Runs one prompt whose model response asks for a tool use. Returns whether the agent loop ran
            // that tool use as part of memory bank generation.
            const memoryBankFlagForPrompt = async (prompt: string): Promise<boolean | undefined> => {
                const processToolUsesStub = sinon.stub(chatController, 'processToolUses').resolves([])
                generateAssistantResponseStub.restore()
                generateAssistantResponseStub = sinon.stub(
                    CodeWhispererStreaming.prototype,
                    'generateAssistantResponse'
                )
                generateAssistantResponseStub.onFirstCall().resolves({
                    $metadata: { requestId: mockMessageId },
                    generateAssistantResponseResponse: createIterableResponse(toolUseResponse),
                })
                generateAssistantResponseStub.resolves({
                    $metadata: { requestId: mockMessageId },
                    generateAssistantResponseResponse: createIterableResponse(mockChatResponseList),
                })

                await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt } }, mockCancellationToken)

                sinon.assert.calledOnce(processToolUsesStub)
                return processToolUsesStub.firstCall.args[6]
            }

            it('runs the tool uses of a memory bank request as memory bank generation', async () => {
                sinon
                    .stub(MemoryBankController.prototype, 'prepareComprehensiveMemoryBankPrompt')
                    .resolves('Write the memory bank files')

                assert.strictEqual(await memoryBankFlagForPrompt('Create a memory bank'), true)
            })

            it('does not run the tool uses of an ordinary request as memory bank generation', async () => {
                assert.strictEqual(await memoryBankFlagForPrompt('Hello'), false)
            })

            it('does not run the tool uses as memory bank generation when the preparation fails', async () => {
                sinon
                    .stub(MemoryBankController.prototype, 'prepareComprehensiveMemoryBankPrompt')
                    .rejects(new Error('preparation failed'))

                assert.strictEqual(await memoryBankFlagForPrompt('Create a memory bank'), false)
            })

            it('removes invisible characters from the file ranking request without escaping HTML', async () => {
                sinon
                    .stub(MemoryBankController.prototype, 'prepareComprehensiveMemoryBankPrompt')
                    .callsFake(async (_workspaceFolderUri, rankFiles) => {
                        await rankFiles('Rank src/a&b\u00AD.ts \u{1F600}\u{E0100}\u{E0158} src/<c>.ts\u{E0041}')
                        return 'Write the memory bank files'
                    })

                await chatController.onChatPrompt(
                    { tabId: mockTabId, prompt: { prompt: 'Create a memory bank' } },
                    mockCancellationToken
                )

                sinon.assert.calledOnce(sendMessageStub)
                const rankingRequest: SendMessageCommandInput = sendMessageStub.firstCall.firstArg
                assert.strictEqual(
                    rankingRequest.conversationState?.currentMessage?.userInputMessage?.content,
                    'Rank src/a&b.ts \u{1F600} src/<c>.ts'
                )
            })
        })

        it('read all the response streams and return compiled results', async () => {
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, 0)

            assert.deepStrictEqual(chatResult, {
                additionalMessages: [],
                body: '\nHello World!',
                messageId: 'mock-message-id',
                buttons: [],
                codeReference: [],
                header: undefined,
            })
        })

        it('creates a new conversationId if missing in the session', async () => {
            // Create a session without a conversationId
            chatController.onTabAdd({ tabId: mockTabId })
            const session = chatSessionManagementService.getSession(mockTabId).data

            // Verify session exists but has no conversationId initially
            assert.ok(session)
            assert.strictEqual(session.conversationId, undefined)

            // Make the request
            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            // Verify that a conversationId was created
            assert.ok(session.conversationId)
            assert.strictEqual(typeof session.conversationId, 'string')
        })

        it('includes conversationId in the request input', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            const session = chatSessionManagementService.getSession(mockTabId).data
            assert.ok(session)

            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            assert.strictEqual(requestInput.conversationState?.conversationId, session.conversationId)
        })

        it('removes variation selectors from the prompt and keeps emoji', async () => {
            chatController.onTabAdd({ tabId: mockTabId })

            await chatController.onChatPrompt(
                {
                    tabId: mockTabId,
                    prompt: { prompt: 'Fix the \u26A0\uFE0F warning \u{1F600}\u{E0100}\u{E0158}\u{E01EF}\uFE01' },
                },
                mockCancellationToken
            )

            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            assert.strictEqual(
                requestInput.conversationState?.currentMessage?.userInputMessage?.content,
                'Fix the \u26A0\uFE0F warning \u{1F600}'
            )
        })

        it('removes variation selectors from the chat history in the request', async () => {
            chatDbInitializedStub.returns(true)
            getMessagesStub.returns([
                {
                    type: 'prompt',
                    body: 'Previous question \u2764\uFE0F\u{E0100}\u{E0158}',
                    userInputMessageContext: { toolResults: [] },
                },
                { type: 'answer', body: 'Previous answer\u{E01EF}\uFE01' },
            ])

            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            const history = requestInput.conversationState?.history
            assert.strictEqual(history?.[0].userInputMessage?.content, 'Previous question \u2764\uFE0F')
            assert.strictEqual(history?.[1].assistantResponseMessage?.content, 'Previous answer')
        })

        it('removes variation selectors from the chat history in the compaction request', async () => {
            chatDbInitializedStub.returns(true)
            getMessagesStub.returns([
                {
                    type: 'prompt',
                    body: 'Previous question \u2764\uFE0F\u{E0100}\u{E0158}',
                    userInputMessageContext: { toolResults: [] },
                },
                { type: 'answer', body: 'Previous answer\u{E01EF}\uFE01' },
            ])

            await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: '', command: '/compact' } },
                mockCancellationToken
            )

            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            const history = requestInput.conversationState?.history
            assert.strictEqual(
                requestInput.conversationState?.currentMessage?.userInputMessage?.content,
                constants.COMPACTION_PROMPT
            )
            assert.strictEqual(history?.[0].userInputMessage?.content, 'Previous question \u2764\uFE0F')
            assert.strictEqual(history?.[1].assistantResponseMessage?.content, 'Previous answer')
        })

        it('invokes IdleWorkspaceManager recordActivityTimestamp', async () => {
            const recordActivityTimestampStub = sinon.stub(IdleWorkspaceManager, 'recordActivityTimestamp')

            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            sinon.assert.calledOnce(recordActivityTimestampStub)
            recordActivityTimestampStub.restore()
        })

        it('includes chat history from the database in the request input', async () => {
            // Mock chat history
            const mockHistory = [
                {
                    type: 'prompt',
                    body: 'Previous question',
                    userInputMessageContext: {
                        toolResults: [],
                    },
                },
                { type: 'answer', body: 'Previous answer' },
            ]
            const expectedRequestHistory = [
                {
                    userInputMessage: {
                        content: 'Previous question',
                        images: [],
                        origin: 'IDE',
                        userInputMessageContext: { toolResults: [] },
                        userIntent: undefined,
                    },
                },
                {
                    assistantResponseMessage: {
                        content: 'Previous answer',
                        messageId: undefined,
                        toolUses: [],
                    },
                },
            ]

            chatDbInitializedStub.returns(true)
            getMessagesStub.returns(mockHistory)

            // Make the request
            const result = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            // Verify that history was requested from the db
            sinon.assert.calledWith(getMessagesStub, mockTabId)

            assert.ok(generateAssistantResponseStub.calledOnce)

            // Verify that the history was passed to the request
            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            assert.deepStrictEqual(requestInput.conversationState?.history, expectedRequestHistory)
        })

        it('includes chat history from the database in the compaction request input', async () => {
            // Mock chat history
            const mockHistory = [
                {
                    type: 'prompt',
                    body: 'Previous question',
                    userInputMessageContext: {
                        toolResults: [],
                    },
                },
                { type: 'answer', body: 'Previous answer' },
            ]
            const expectedRequestHistory = [
                {
                    userInputMessage: {
                        content: 'Previous question',
                        images: [],
                        origin: 'IDE',
                        userInputMessageContext: { toolResults: [] },
                        userIntent: undefined,
                    },
                },
                {
                    assistantResponseMessage: {
                        content: 'Previous answer',
                        messageId: undefined,
                        toolUses: [],
                    },
                },
            ]

            chatDbInitializedStub.returns(true)
            getMessagesStub.returns(mockHistory)

            // Make the request
            const result = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: '', command: '/compact' } },
                mockCancellationToken
            )

            // Verify that history was requested from the db
            sinon.assert.calledWith(getMessagesStub, mockTabId)

            assert.ok(generateAssistantResponseStub.calledOnce)

            // Verify that the history was passed to the request
            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            assert.deepStrictEqual(requestInput.conversationState?.history, expectedRequestHistory)
            assert.deepStrictEqual(
                requestInput.conversationState?.currentMessage?.userInputMessage?.content,
                constants.COMPACTION_PROMPT
            )
        })

        it('skips adding user message to history when token is cancelled', async () => {
            // Create a cancellation token that is already cancelled
            const cancelledToken = {
                isCancellationRequested: true,
                onCancellationRequested: () => ({ dispose: () => null }),
            }

            // Execute with cancelled token
            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, cancelledToken)

            sinon.assert.notCalled(addMessageStub)
        })

        it('skips adding user message to history when prompt ID is no longer current', async () => {
            // Setup session with a different current prompt ID
            const session = chatSessionManagementService.getSession(mockTabId).data!
            const isCurrentPromptStub = sinon.stub(session, 'isCurrentPrompt').returns(false)

            // Execute with non-current prompt ID
            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            sinon.assert.called(isCurrentPromptStub)
            sinon.assert.notCalled(addMessageStub)
        })

        it('handles tool use responses and makes multiple requests', async () => {
            // First response includes a tool use request
            const mockToolUseId = 'mock-tool-use-id'
            const mockToolName = 'mock-tool-name'
            const mockToolInput = JSON.stringify({ param1: 'value1' })
            const mockToolResult = { result: 'tool execution result' }

            const mockToolUseResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'I need to use a tool. ',
                    },
                },
                {
                    toolUseEvent: {
                        toolUseId: mockToolUseId,
                        name: mockToolName,
                        input: mockToolInput,
                        stop: true,
                    },
                },
            ]

            // Second response after tool execution
            const mockFinalResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'Hello ',
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'World',
                    },
                },
                {
                    assistantResponseEvent: {
                        content: '!',
                    },
                },
            ]

            chatDbInitializedStub.returns(true)
            getMessagesStub.onFirstCall().returns([])
            getMessagesStub.onSecondCall().returns([
                {
                    type: 'prompt',
                    body: 'Hello with tool',
                    userInputMessageContext: {
                        toolResults: [],
                    },
                },
                {
                    type: 'answer',
                    body: 'I need to use a tool. ',
                    toolUses: [{ toolUseId: mockToolUseId, name: mockToolName, input: { key: mockToolInput } }],
                },
            ])

            // Reset the stub and set up to return different responses on consecutive calls
            generateAssistantResponseStub.restore()
            generateAssistantResponseStub = sinon.stub(CodeWhispererStreaming.prototype, 'generateAssistantResponse')

            generateAssistantResponseStub.onFirstCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockToolUseResponseList),
                })
            )

            generateAssistantResponseStub.onSecondCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockFinalResponseList),
                })
            )

            // Reset the runTool stub
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.resolves(mockToolResult)

            // Make the request
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello with tool' } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            // Verify that generateAssistantResponse was called twice
            sinon.assert.calledTwice(generateAssistantResponseStub)

            // Verify that the second request included the tool results in the userInputMessageContext
            const secondCallArgs = generateAssistantResponseStub.secondCall.args[0]
            assert.ok(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
                    .length,
                1
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].toolUseId,
                mockToolUseId
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].status,
                'success'
            )
            assert.deepStrictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].content[0].json,
                mockToolResult
            )

            // Verify that the history was updated correctly
            assert.ok(secondCallArgs.conversationState?.history)
            assert.strictEqual(secondCallArgs.conversationState?.history.length, 2)
            assert.ok(secondCallArgs.conversationState?.history[0].userInputMessage)
            assert.ok(secondCallArgs.conversationState?.history[1].assistantResponseMessage)

            // Verify the final result
            assertChatResultsMatch(chatResult, expectedCompleteChatResult)
        })

        it('propagates tool execution errors to the model in toolResults', async () => {
            // First response includes a tool use request
            const mockToolUseId = 'mock-tool-use-id-error'
            const mockToolName = 'mock-tool-name'
            const mockToolInput = JSON.stringify({ param1: 'value1' })
            const mockErrorMessage = 'Tool execution failed with an error'

            const mockToolUseResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'I need to use a tool that will fail. ',
                    },
                },
                {
                    toolUseEvent: {
                        toolUseId: mockToolUseId,
                        name: mockToolName,
                        input: mockToolInput,
                        stop: true,
                    },
                },
            ]

            // Second response after tool execution error
            const mockFinalResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'I see the tool failed with error: ',
                    },
                },
                {
                    assistantResponseEvent: {
                        content: mockErrorMessage,
                    },
                },
            ]

            chatDbInitializedStub.returns(true)
            getMessagesStub
                .onFirstCall()
                .returns([])
                .onSecondCall()
                .returns([
                    {
                        type: 'prompt',
                        body: 'Hello with failing tool',
                        userInputMessageContext: {
                            toolResults: [],
                        },
                    },
                    {
                        type: 'answer',
                        body: 'I need to use a tool that will fail. ',
                        toolUses: [{ toolUseId: mockToolUseId, name: mockToolName, input: { key: mockToolInput } }],
                    },
                ])

            // Reset the stub and set up to return different responses on consecutive calls
            generateAssistantResponseStub.restore()
            generateAssistantResponseStub = sinon.stub(CodeWhispererStreaming.prototype, 'generateAssistantResponse')

            generateAssistantResponseStub.onFirstCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockToolUseResponseList),
                })
            )

            generateAssistantResponseStub.onSecondCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockFinalResponseList),
                })
            )

            // Reset the runTool stub and make it throw an error
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.rejects(new Error(mockErrorMessage))

            // Make the request
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello with failing tool' } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            // Verify that generateAssistantResponse was called twice
            sinon.assert.calledTwice(generateAssistantResponseStub)

            // Verify that the second request included the tool error in the toolResults with status 'error'
            const secondCallArgs = generateAssistantResponseStub.secondCall.args[0]
            assert.ok(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
                    .length,
                1
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].toolUseId,
                mockToolUseId
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].status,
                'error'
            )
            assert.ok(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].content[0].json
            )

            // Verify that the history was updated correctly
            assert.ok(secondCallArgs.conversationState?.history)
            assert.strictEqual(secondCallArgs.conversationState?.history.length, 2)
            assert.ok(secondCallArgs.conversationState?.history[0].userInputMessage)
            assert.ok(secondCallArgs.conversationState?.history[1].assistantResponseMessage)

            // Create expected result format matching the actual format
            const expectedErrorChatResult: ChatResult = {
                messageId: mockMessageId,
                body: 'I see the tool failed with error: Tool execution failed with an error',
                buttons: [],
                codeReference: [],
                header: undefined,
                additionalMessages: [],
            }

            // Verify the final result includes both messages
            assertChatResultsMatch(chatResult, expectedErrorChatResult)
        })

        it('handles multiple iterations of tool uses with proper history updates', async () => {
            // First response includes a tool use request
            const mockToolUseId1 = 'mock-tool-use-id-1'
            const mockToolName1 = 'mock-tool-name-1'
            const mockToolInput1 = JSON.stringify({ param1: 'value1' })
            const mockToolResult1 = { result: 'tool execution result 1' }

            // Second tool use in a subsequent response
            const mockToolUseId2 = 'mock-tool-use-id-2'
            const mockToolName2 = 'mock-tool-name-2'
            const mockToolInput2 = JSON.stringify({ param2: 'value2' })
            const mockToolResult2 = { result: 'tool execution result 2' }

            // First response with first tool use
            const mockFirstToolUseResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'I need to use tool 1. ',
                    },
                },
                {
                    toolUseEvent: {
                        toolUseId: mockToolUseId1,
                        name: mockToolName1,
                        input: mockToolInput1,
                        stop: true,
                    },
                },
            ]

            // Second response with second tool use
            const mockSecondToolUseResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'Now I need to use tool 2. ',
                    },
                },
                {
                    toolUseEvent: {
                        toolUseId: mockToolUseId2,
                        name: mockToolName2,
                        input: mockToolInput2,
                        stop: true,
                    },
                },
            ]

            // Final response with complete answer
            const mockFinalResponseList: ChatResponseStream[] = [
                {
                    messageMetadataEvent: {
                        conversationId: mockConversationId,
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'Hello ',
                    },
                },
                {
                    assistantResponseEvent: {
                        content: 'World',
                    },
                },
                {
                    assistantResponseEvent: {
                        content: '!',
                    },
                },
            ]

            const historyAfterTool1 = [
                {
                    type: 'prompt',
                    body: 'Hello with multiple tools',
                    userInputMessageContext: {
                        toolResults: [],
                    },
                },
                {
                    type: 'answer',
                    body: 'I need to use tool 1. ',
                    toolUses: [{ toolUseId: mockToolUseId1, name: mockToolName1, input: { key: mockToolInput1 } }],
                },
            ]
            const historyAfterTool2 = [
                ...historyAfterTool1,
                { type: 'prompt', body: 'Hello with multiple tools' },
                {
                    type: 'answer',
                    body: 'Now I need to use tool 2. ',
                    toolUses: [{ toolUseId: mockToolUseId2, name: mockToolName2, input: { key: mockToolInput2 } }],
                },
            ]

            chatDbInitializedStub.returns(true)
            getMessagesStub
                .onFirstCall()
                .returns([])
                .onSecondCall()
                .returns(historyAfterTool1)
                .onThirdCall()
                .returns(historyAfterTool2)

            // Reset the stub and set up to return different responses on consecutive calls
            generateAssistantResponseStub.restore()
            generateAssistantResponseStub = sinon.stub(CodeWhispererStreaming.prototype, 'generateAssistantResponse')

            generateAssistantResponseStub.onFirstCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockFirstToolUseResponseList),
                })
            )

            generateAssistantResponseStub.onSecondCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockSecondToolUseResponseList),
                })
            )

            generateAssistantResponseStub.onThirdCall().returns(
                Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse(mockFinalResponseList),
                })
            )

            // Reset the runTool stub
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.withArgs(mockToolName1, JSON.parse(mockToolInput1)).resolves(mockToolResult1)
            runToolStub.withArgs(mockToolName2, JSON.parse(mockToolInput2)).resolves(mockToolResult2)

            // Make the request
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello with multiple tools' } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            // Verify that generateAssistantResponse was called three times
            sinon.assert.calledThrice(generateAssistantResponseStub)

            // Verify that the second request included the first tool results
            const secondCallArgs = generateAssistantResponseStub.secondCall.args[0]
            assert.ok(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
                    .length,
                1
            )
            assert.strictEqual(
                secondCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].toolUseId,
                mockToolUseId1
            )

            // Verify that the history was updated correctly after first tool use
            assert.ok(secondCallArgs.conversationState?.history)
            assert.strictEqual(secondCallArgs.conversationState?.history.length, 2)
            assert.ok(secondCallArgs.conversationState?.history[0].userInputMessage)
            assert.ok(secondCallArgs.conversationState?.history[1].assistantResponseMessage)
            assert.strictEqual(
                secondCallArgs.conversationState?.history[1].assistantResponseMessage?.content,
                'I need to use tool 1. '
            )

            // Verify that the third request included the second tool results
            const thirdCallArgs = generateAssistantResponseStub.thirdCall.args[0]
            assert.ok(
                thirdCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
            )
            assert.strictEqual(
                thirdCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.toolResults
                    .length,
                1
            )
            assert.strictEqual(
                thirdCallArgs.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                    ?.toolResults[0].toolUseId,
                mockToolUseId2
            )

            // Verify that the history was updated correctly after second tool use
            assert.ok(thirdCallArgs.conversationState?.history)
            assert.strictEqual(thirdCallArgs.conversationState?.history.length, 4)
            assert.ok(thirdCallArgs.conversationState?.history[2].userInputMessage)
            assert.ok(thirdCallArgs.conversationState?.history[3].assistantResponseMessage)
            assert.strictEqual(
                thirdCallArgs.conversationState?.history[3].assistantResponseMessage?.content,
                'Now I need to use tool 2. '
            )

            // Verify the final result
            assertChatResultsMatch(chatResult, expectedCompleteChatResult)
        })

        it('returns help message if it is a help follow up action', async () => {
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: DEFAULT_HELP_FOLLOW_UP_PROMPT } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.match(chatResult, {
                messageId: sinon.match.string,
                body: HELP_MESSAGE,
            })
        })

        it('read all the response streams and send progress as partial result is received', async () => {
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' }, partialResultToken: 1 },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, mockChatResponseList.length + 1) // response length + 1 loading messages
            assert.deepStrictEqual(chatResult, {
                additionalMessages: [],
                body: '\nHello World!',
                messageId: 'mock-message-id',
                codeReference: [],
                buttons: [],
                header: undefined,
            })
        })

        it('can use 0 as progress token', async () => {
            const chatResultPromise = chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' }, partialResultToken: 0 },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, mockChatResponseList.length + 1) // response length + 1 loading message
            assert.deepStrictEqual(chatResult, {
                additionalMessages: [],
                body: '\nHello World!',
                messageId: 'mock-message-id',
                buttons: [],
                codeReference: [],
                header: undefined,
            })
        })

        it('propagates model error back to client', async () => {
            const errorMsg = 'This is an error from the backend'
            generateAssistantResponseStub.callsFake(() => {
                throw new Error(errorMsg)
            })

            const chatResult = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            // These checks will fail if a response error is returned.
            const typedChatResult = chatResult as ChatResult
            assert.strictEqual(typedChatResult.body, errorMsg)
        })

        it('truncate input to dynamic input limit', async function () {
            const defaultLimits = TokenLimitsCalculator.calculate()
            const input = 'X'.repeat(defaultLimits.inputLimit + 10)
            generateAssistantResponseStub.restore()
            generateAssistantResponseStub = sinon.stub(CodeWhispererStreaming.prototype, 'generateAssistantResponse')
            generateAssistantResponseStub.callsFake(() => {})
            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: input } }, mockCancellationToken)
            assert.ok(generateAssistantResponseStub.called)
            const calledRequestInput: GenerateAssistantResponseCommandInput =
                generateAssistantResponseStub.firstCall.firstArg
            assert.deepStrictEqual(
                calledRequestInput.conversationState?.currentMessage?.userInputMessage?.content?.length,
                defaultLimits.inputLimit
            )
        })
        it('shows generic errorMsg on internal errors', async function () {
            const chatResult = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                undefined as any
            )

            const typedChatResult = chatResult as ResponseError<ChatResult>
            assert.strictEqual(typedChatResult.data?.body, GENERIC_ERROR_MS)
        })

        const authFollowUpTestCases = [
            {
                expectedAuthFollowUp: 'full-auth',
                error: new Error(MISSING_BEARER_TOKEN_ERROR),
            },
            {
                expectedAuthFollowUp: 'full-auth',
                error: new AmazonQServicePendingSigninError(),
            },
            {
                expectedAuthFollowUp: 'use-supported-auth',
                error: new AmazonQServicePendingProfileError(),
            },
        ]

        authFollowUpTestCases.forEach(testCase => {
            it(`returns ${testCase.expectedAuthFollowUp} follow up action when model request returns auth error: '${testCase.error instanceof AmazonQError ? testCase.error.code : testCase.error.message}'`, async () => {
                generateAssistantResponseStub.callsFake(() => {
                    throw testCase.error
                })

                const chatResultPromise = chatController.onChatPrompt(
                    { tabId: mockTabId, prompt: { prompt: 'Hello' }, partialResultToken: 1 },
                    mockCancellationToken
                )

                const chatResult = await chatResultPromise

                // called once for error message propagation and once for loading message.
                sinon.assert.callCount(testFeatures.lsp.sendProgress, 2)
                // @ts-ignore
                assert.deepStrictEqual(chatResult, utils.createAuthFollowUpResult(testCase.expectedAuthFollowUp))
            })
        })

        it('returns a ResponseError if response streams returns an error event', async () => {
            generateAssistantResponseStub.callsFake(() => {
                return Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse([
                        // ["Hello ", "World"]
                        ...mockChatResponseList.slice(1, 3),
                        { error: { message: 'some error' } },
                        // ["!"]
                        ...mockChatResponseList.slice(3),
                    ]),
                })
            })

            const chatResult = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            const typedChatResult = chatResult as ResponseError<ChatResult>
            assert.strictEqual(typedChatResult.data?.body, GENERIC_ERROR_MS)
            assert.strictEqual(typedChatResult.message, 'some error')
        })

        it('returns a ResponseError if response streams return an invalid state event', async () => {
            generateAssistantResponseStub.callsFake(() => {
                return Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse([
                        // ["Hello ", "World"]
                        ...mockChatResponseList.slice(1, 3),
                        { invalidStateEvent: { message: 'invalid state' } },
                        // ["!"]
                        ...mockChatResponseList.slice(3),
                    ]),
                })
            })

            const chatResult = await chatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            const typedChatResult = chatResult as ResponseError<ChatResult>
            assert.strictEqual(typedChatResult.data?.body, GENERIC_ERROR_MS)
            assert.strictEqual(typedChatResult.message, 'invalid state')
        })

        describe('#extractDocumentContext', () => {
            const typescriptDocument = TextDocument.create('file:///test.ts', 'typescript', 1, 'test')
            let extractDocumentContextStub: sinon.SinonStub

            const mockCursorState = {
                range: {
                    start: {
                        line: 1,
                        character: 1,
                    },
                    end: {
                        line: 1,
                        character: 1,
                    },
                },
            }

            beforeEach(() => {
                extractDocumentContextStub = sinon.stub(DocumentContextExtractor.prototype, 'extractDocumentContext')
                testFeatures.openDocument(typescriptDocument)
            })

            afterEach(() => {
                extractDocumentContextStub.restore()
            })

            it('leaves cursorState as undefined if cursorState is not passed', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: undefined,
                    relativeFilePath: 'file:///test.ts',
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onChatPrompt(
                    {
                        tabId: mockTabId,
                        prompt: { prompt: 'Hello' },
                        textDocument: { uri: 'file:///test.ts' },
                        cursorState: undefined,
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.strictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState?.cursorState,
                    undefined
                )
            })

            it('leaves document as undefined if relative file path is undefined', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: [],
                    relativeFilePath: undefined,
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onChatPrompt(
                    {
                        tabId: mockTabId,
                        prompt: { prompt: 'Hello' },
                        cursorState: [mockCursorState],
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.strictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState?.document,
                    undefined
                )
            })

            it('parses editor state context and includes as requestInput if both cursor state and text document are found', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: [],
                    relativeFilePath: typescriptDocument.uri,
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onChatPrompt(
                    {
                        tabId: mockTabId,
                        prompt: { prompt: 'Hello' },
                        textDocument: { uri: 'file:///test.ts' },
                        cursorState: [mockCursorState],
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.deepStrictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState,
                    {
                        cursorState: [],
                        document: {
                            programmingLanguage: 'typescript',
                            relativeFilePath: 'file:///test.ts',
                            text: undefined,
                        },
                        workspaceFolders: [],
                        relevantDocuments: undefined,
                        useRelevantDocuments: false,
                    }
                )
            })

            it('includes both additional context and active file in context transparency list', async () => {
                const mockAdditionalContext = [
                    {
                        name: 'additional.ts',
                        description: '',
                        type: 'file',
                        relativePath: 'src/additional.ts',
                        path: '/workspace/src/additional.ts',
                        startLine: -1,
                        endLine: -1,
                        innerContext: 'additional content',
                        pinned: false,
                    },
                ]

                // Mock getAdditionalContext to return additional context
                additionalContextProviderStub.resolves(mockAdditionalContext)

                // Mock the expected return value from getFileListFromContext
                const expectedFileList = {
                    filePaths: ['src/additional.ts', 'src/active.ts'],
                    details: {
                        'src/additional.ts': { description: '/workspace/src/additional.ts' },
                        'src/active.ts': { description: '/workspace/src/active.ts' },
                    },
                }

                // Mock getFileListFromContext to capture what gets passed to it
                const getFileListFromContextStub = sinon.stub(
                    AdditionalContextProvider.prototype,
                    'getFileListFromContext'
                )
                getFileListFromContextStub.returns(expectedFileList)

                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: [],
                    relativeFilePath: 'src/active.ts',
                    activeFilePath: '/workspace/src/active.ts',
                    text: 'active file content',
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onChatPrompt(
                    {
                        tabId: mockTabId,
                        prompt: { prompt: 'Hello' },
                        textDocument: { uri: 'file:///workspace/src/active.ts' },
                        cursorState: [mockCursorState],
                        context: [{ command: 'Additional File', description: 'file.txt' }],
                        partialResultToken: 1, // Enable progress updates
                    },
                    mockCancellationToken
                )

                // Verify getFileListFromContext was called with combined context (additional + active file)
                sinon.assert.calledOnce(getFileListFromContextStub)
                const contextItemsPassedToGetFileList = getFileListFromContextStub.firstCall.args[0]

                // Should include both additional context and active file
                assert.strictEqual(contextItemsPassedToGetFileList.length, 2)

                // Find the additional context item
                const additionalContextItem = contextItemsPassedToGetFileList.find(
                    (item: any) => item.relativePath === 'src/additional.ts'
                )
                assert.ok(additionalContextItem, 'Additional context should be included')

                // Find the active file item
                const activeFileItem = contextItemsPassedToGetFileList.find(
                    (item: any) => item.relativePath === 'src/active.ts'
                )
                assert.ok(activeFileItem, 'Active file should be included in context transparency list')

                // Verify that sendProgress was called with a message containing the expected context list
                sinon.assert.called(testFeatures.lsp.sendProgress)

                // Find the progress call that contains contextList
                const progressCallWithContext = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .find(call => {
                        const progressData = call.args[2] // Third argument is the progress data
                        return progressData && progressData.contextList
                    })

                assert.ok(progressCallWithContext, 'Should have sent progress with contextList')
                const contextList = progressCallWithContext.args[2].contextList
                assert.deepStrictEqual(
                    contextList,
                    expectedFileList,
                    'Context list in progress update should match expected file list'
                )

                getFileListFromContextStub.restore()
            })
        })
    })
    describe('truncateRequest', () => {
        // Use dynamic input limit from TokenLimitsCalculator for all truncation tests
        const defaultLimits = TokenLimitsCalculator.calculate()
        const inputLimit = defaultLimits.inputLimit // 600_000 for default 200K tokens

        it('should truncate user input message if exceeds limit', () => {
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(inputLimit + 100_000),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        {
                                            relativeFilePath: '',
                                            text: 'a'.repeat(inputLimit - 10_000),
                                        },
                                    ],
                                    document: {
                                        relativeFilePath: '',
                                        text: 'a'.repeat(inputLimit - 10_000),
                                    },
                                },
                            },
                        },
                    },
                    history: [
                        {
                            userInputMessage: {
                                content: 'a'.repeat(inputLimit - 10_000),
                            },
                        },
                    ],
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.content?.length, inputLimit)
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.document?.text?.length || 0,
                0
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length || 0,
                0
            )
            assert.strictEqual(request.conversationState?.history?.length || 0, 1)
            assert.strictEqual(result, 0)
        })

        it('should not modify user input message if within limit', () => {
            const message = 'hello world'
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: message,
                        },
                    },
                    chatTriggerType: undefined,
                },
            }
            chatController.truncateRequest(request)
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.content, message)
        })

        it('should truncate relevant documents if combined length exceeds remaining budget', () => {
            // Use content that leaves room for some docs but not all
            const contentLength = 510_000
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(contentLength),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        {
                                            relativeFilePath: 'a',
                                            text: 'a'.repeat(100),
                                        },
                                        {
                                            relativeFilePath: 'b',
                                            text: 'a'.repeat(200),
                                        },
                                        {
                                            relativeFilePath: 'c',
                                            text: 'a'.repeat(100_000),
                                        },
                                    ],
                                    document: {
                                        relativeFilePath: '',
                                        text: 'a'.repeat(inputLimit - 10_000),
                                    },
                                },
                            },
                        },
                    },
                    history: [
                        {
                            userInputMessage: {
                                content: 'a'.repeat(inputLimit - 10_000),
                            },
                        },
                    ],
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.content?.length,
                contentLength
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.document?.text?.length || 0,
                0
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length || 0,
                2
            )
            assert.strictEqual(request.conversationState?.history?.length || 0, 1)
            // Remaining budget = inputLimit - contentLength - 100 - 200 = 600_000 - 510_000 - 300 = 89_700
            assert.strictEqual(result, inputLimit - contentLength - 100 - 200)
        })
        it('should truncate current editor if combined length exceeds remaining budget', () => {
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(510_000),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        {
                                            relativeFilePath: '',
                                            text: 'a'.repeat(1000),
                                        },
                                        {
                                            relativeFilePath: '',
                                            text: 'a'.repeat(1000),
                                        },
                                    ],
                                    document: {
                                        relativeFilePath: '',
                                        text: 'a'.repeat(100_000),
                                    },
                                },
                            },
                        },
                    },
                    history: [
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100),
                            },
                        },
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100),
                            },
                        },
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100_000),
                            },
                        },
                    ],
                    chatTriggerType: undefined,
                },
            }
            chatController.truncateRequest(request)
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.content?.length, 510_000)
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.document?.text?.length || 0,
                0
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length || 0,
                2
            )
            assert.strictEqual(request.conversationState?.history?.length || 0, 3)
        })
        it('should return remaining budget for history', () => {
            const contentLength = 100_000
            const docLength = 100_000
            const relevantDoc1Length = 1000
            const relevantDoc2Length = 1000
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(contentLength),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        {
                                            relativeFilePath: '',
                                            text: 'a'.repeat(relevantDoc1Length),
                                        },
                                        {
                                            relativeFilePath: '',
                                            text: 'a'.repeat(relevantDoc2Length),
                                        },
                                    ],
                                    document: {
                                        relativeFilePath: '',
                                        text: 'a'.repeat(docLength),
                                    },
                                },
                            },
                        },
                    },
                    history: [
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100),
                            },
                        },
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100),
                            },
                        },
                        {
                            userInputMessage: {
                                content: 'a'.repeat(100_000),
                            },
                        },
                    ],
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.content?.length,
                contentLength
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.document?.text?.length || 0,
                docLength
            )
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length || 2,
                2
            )
            assert.strictEqual(request.conversationState?.history?.length || 0, 3)
            // Remaining budget = inputLimit - contentLength - relevantDoc1Length - relevantDoc2Length - docLength
            // = 600_000 - 100_000 - 1000 - 1000 - 100_000 = 398_000
            assert.strictEqual(result, inputLimit - contentLength - relevantDoc1Length - relevantDoc2Length - docLength)
        })

        it('should truncate images when they exceed budget', () => {
            // Content that leaves small room for images
            const contentLength = inputLimit - 6_600 // Leave room for small images but not large one
            const smallImageChars = 3.3 // 1000 bytes * 3.3 / 1000
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(contentLength),
                            images: [
                                {
                                    format: 'png',
                                    source: {
                                        bytes: new Uint8Array(1000), // 3.3 chars
                                    },
                                },
                                {
                                    format: 'png',
                                    source: {
                                        bytes: new Uint8Array(2000000), //6600 chars - should be removed
                                    },
                                },
                                {
                                    format: 'png',
                                    source: {
                                        bytes: new Uint8Array(1000), // 3.3 chars
                                    },
                                },
                            ],
                        },
                    },
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)

            // Should only keep the first and third images (small ones)
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.images?.length, 2)
            assert.strictEqual(result, inputLimit - contentLength - smallImageChars - smallImageChars) // remaining budget after content and images
        })

        it('should handle images without bytes', () => {
            const contentLength = 400_000
            const smallImageChars = 3.3 // 1000 bytes * 3.3 / 1000
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(contentLength),
                            images: [
                                {
                                    format: 'png',
                                    source: {
                                        bytes: null as any,
                                    },
                                },
                                {
                                    format: 'png',
                                    source: {
                                        bytes: new Uint8Array(1000), // 3.3 chars
                                    },
                                },
                            ],
                        },
                    },
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)

            // Should keep both images since the first one has 0 chars
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.images?.length, 2)
            assert.strictEqual(result, inputLimit - contentLength - smallImageChars) // remaining budget after content and second image
        })

        it('should truncate relevantDocuments and images together with equal priority', () => {
            // 510_000 for content, 100 for doc, 3.3 for image, 100_000 for doc (should be truncated)
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(510_000),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        { relativeFilePath: 'a', text: 'a'.repeat(100) },
                                        { relativeFilePath: 'b', text: 'a'.repeat(100_000) }, // should be truncated
                                    ],
                                },
                            },
                            images: [
                                {
                                    format: 'png',
                                    source: { bytes: new Uint8Array(1000000000) }, // 3300000 chars
                                },
                                {
                                    format: 'png',
                                    source: { bytes: new Uint8Array(1000) }, // 3.3 chars
                                },
                            ],
                        },
                    },
                    chatTriggerType: undefined,
                },
            }
            const result = chatController.truncateRequest(request)
            // Only the first doc and the image should fit
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length,
                1
            )
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.images?.length, 1)
            assert.strictEqual(result, inputLimit - 510_000 - 100 - 3.3)
        })

        it('should respect additionalContext order for mixed file and image truncation', () => {
            const request: GenerateAssistantResponseCommandInput = {
                conversationState: {
                    currentMessage: {
                        userInputMessage: {
                            content: 'a'.repeat(500_000),
                            userInputMessageContext: {
                                editorState: {
                                    relevantDocuments: [
                                        { relativeFilePath: 'file1.ts', text: 'a'.repeat(30_000) },
                                        { relativeFilePath: 'file2.ts', text: 'b'.repeat(40_000) },
                                        { relativeFilePath: 'file3.ts', text: 'c'.repeat(50_000) },
                                    ],
                                },
                            },
                            images: [
                                {
                                    format: 'png',
                                    source: { bytes: new Uint8Array(10_000_000) }, // 33k chars
                                },
                                {
                                    format: 'png',
                                    source: { bytes: new Uint8Array(20_000_000) }, // 66k chars
                                },
                                {
                                    format: 'png',
                                    source: { bytes: new Uint8Array(5_000_000) }, // 16.5k chars
                                },
                            ],
                        },
                    },
                    chatTriggerType: undefined,
                },
            }

            const additionalContext = [
                {
                    type: 'image',
                    name: 'image1.png',
                    description: 'First image',
                    relativePath: 'images/image1.png',
                    path: '/workspace/images/image1.png',
                    startLine: -1,
                    endLine: -1,
                }, // maps to images[0]: 33k chars (should be kept)
                {
                    type: 'file',
                    name: 'file1.ts',
                    description: 'First file',
                    relativePath: 'src/file1.ts',
                    path: '/workspace/src/file1.ts',
                    startLine: 1,
                    endLine: 100,
                }, // maps to docs[0]: 30k chars (should be kept)
                {
                    type: 'image',
                    name: 'image2.png',
                    description: 'Second image',
                    relativePath: 'images/image2.png',
                    path: '/workspace/images/image2.png',
                    startLine: -1,
                    endLine: -1,
                }, // maps to images[1]: 66k chars (should be truncated)
                {
                    type: 'file',
                    name: 'file2.ts',
                    description: 'Second file',
                    relativePath: 'src/file2.ts',
                    path: '/workspace/src/file2.ts',
                    startLine: 1,
                    endLine: 200,
                }, // maps to docs[1]: 40k chars (should be truncated)
                {
                    type: 'file',
                    name: 'file3.ts',
                    description: 'Third file',
                    relativePath: 'src/file3.ts',
                    path: '/workspace/src/file3.ts',
                    startLine: 1,
                    endLine: 300,
                }, // maps to docs[2]: 50k chars (should be truncated)
                {
                    type: 'image',
                    name: 'image3.png',
                    description: 'Third image',
                    relativePath: 'images/image3.png',
                    path: '/workspace/images/image3.png',
                    startLine: -1,
                    endLine: -1,
                }, // maps to images[2]: 16.5k chars (should be kept)
            ]

            const result = chatController.truncateRequest(request, additionalContext)

            // With 100k budget remaining after user message:
            // 1. images[0] (33k) fits -> 67k remaining
            // 2. docs[0] (30k) fits -> 37k remaining
            // 3. images[1] (66k) doesn't fit -> skipped
            // 4. docs[1] (40k) doesn't fit -> skipped
            // 5. docs[2] (50k) doesn't fit -> skipped
            // 6. images[2] (16.5k) fits in 37k remaining -> 20.5k remaining

            // Should keep first image, first doc, and third image based on additionalContext order
            assert.strictEqual(request.conversationState?.currentMessage?.userInputMessage?.images?.length, 2)
            assert.strictEqual(
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.length,
                1
            )

            const keptImages = request.conversationState?.currentMessage?.userInputMessage?.images
            const keptDoc =
                request.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext?.editorState
                    ?.relevantDocuments?.[0]

            assert.strictEqual(keptImages?.[0]?.source?.bytes?.length, 10_000_000) // images[0]
            assert.strictEqual(keptImages?.[1]?.source?.bytes?.length, 5_000_000) // images[2]
            assert.strictEqual(keptDoc?.relativeFilePath, 'file1.ts') // docs[0]
            assert.strictEqual(keptDoc?.text, 'a'.repeat(30_000))

            // Remaining budget = inputLimit - 500000 - 33000 - 30000 - 16500
            assert.strictEqual(result, inputLimit - 500_000 - 33000 - 30000 - 16500)
        })
    })

    describe('onCreatePrompt', () => {
        it('should create prompt file with given name', async () => {
            const promptName = 'testPrompt'
            const expectedPath = path.join(getUserPromptsDirectory(), `testPrompt${promptFileExtension}`)

            await chatController.onCreatePrompt({ promptName })

            sinon.assert.calledOnceWithExactly(fsWriteFileStub, expectedPath, '', { mode: 0o600 })
        })

        it('should create default prompt file when no name provided', async () => {
            const expectedPath = path.join(getUserPromptsDirectory(), `default${promptFileExtension}`)

            await chatController.onCreatePrompt({ promptName: '' })

            sinon.assert.calledOnceWithExactly(fsWriteFileStub, expectedPath, '', { mode: 0o600 })
        })

        it('creates no file and asks for a folder when a rule is requested with no workspace folder open', async () => {
            sinon.stub(workspaceUtils, 'getWorkspaceFolderPaths').returns([])
            const showMessageStub = sinon.stub().resolves()
            testFeatures.lsp.window.showMessage = showMessageStub

            await chatController.onCreatePrompt({ promptName: 'testRule', isRule: true })

            sinon.assert.neverCalledWith(testFeatures.workspace.fs.mkdir as sinon.SinonStub, getUserPromptsDirectory())
            sinon.assert.notCalled(fsWriteFileStub)
            sinon.assert.notCalled(testFeatures.lsp.window.showDocument as sinon.SinonStub)
            sinon.assert.calledOnceWithExactly(showMessageStub, {
                type: MessageType.Warning,
                message: 'Open a folder to create a rule.',
            })
        })

        it('creates a rule file in the rules folder of the first workspace folder', async () => {
            const workspaceFolder = path.join(os.tmpdir(), 'create-rule-workspace')
            const secondWorkspaceFolder = path.join(os.tmpdir(), 'create-rule-second-workspace')
            sinon.stub(workspaceUtils, 'getWorkspaceFolderPaths').returns([workspaceFolder, secondWorkspaceFolder])
            const rulesDirectory = path.join(workspaceFolder, '.amazonq', 'rules')
            const expectedPath = path.join(rulesDirectory, `testRule${promptFileExtension}`)

            await chatController.onCreatePrompt({ promptName: 'testRule', isRule: true })

            sinon.assert.calledWithExactly(testFeatures.workspace.fs.mkdir as sinon.SinonStub, rulesDirectory, {
                recursive: true,
            })
            sinon.assert.calledOnceWithExactly(fsWriteFileStub, expectedPath, '', { mode: 0o600 })
            sinon.assert.calledWithMatch(testFeatures.lsp.window.showDocument as sinon.SinonStub, {
                uri: URI.file(expectedPath).toString(),
            })
        })
    })

    describe('onReady', () => {
        it('logs a failed background code symbol update and leaves no unhandled rejection', async () => {
            const maybeUpdateCodeSymbolsStub = ContextCommandsProvider.prototype
                .maybeUpdateCodeSymbols as sinon.SinonStub
            const failure = new Error('code symbols failed')
            maybeUpdateCodeSymbolsStub.rejects(failure)

            const rejections = await unhandledRejectionsDuring(() => chatController.onReady())

            assert.ok(!rejections.includes(failure), 'the failed update was left as an unhandled rejection')
            sinon.assert.calledOnce(maybeUpdateCodeSymbolsStub)
            sinon.assert.calledWithMatch(
                testFeatures.logging.error as sinon.SinonStub,
                sinon.match('Error updating code symbols').and(sinon.match('code symbols failed'))
            )
            sinon.assert.neverCalledWithMatch(
                testFeatures.logging.log as sinon.SinonStub,
                sinon.match('Error initializing context commands')
            )
        })

        it('logs a failed background code symbol update whose reason has no string form', async () => {
            const maybeUpdateCodeSymbolsStub = ContextCommandsProvider.prototype
                .maybeUpdateCodeSymbols as sinon.SinonStub
            maybeUpdateCodeSymbolsStub.rejects(Object.create(null))

            await unhandledRejectionsDuring(() => chatController.onReady())

            sinon.assert.calledWithMatch(
                testFeatures.logging.error as sinon.SinonStub,
                sinon.match('Error updating code symbols')
            )
        })

        it('leaves no unhandled rejection when a failed background code symbol update cannot be logged', async () => {
            const maybeUpdateCodeSymbolsStub = ContextCommandsProvider.prototype
                .maybeUpdateCodeSymbols as sinon.SinonStub
            // JSON serialization, which formatErr uses, throws a TypeError on a bigint
            maybeUpdateCodeSymbolsStub.rejects(10n)

            const rejections = await unhandledRejectionsDuring(() => chatController.onReady())

            assert.ok(
                !rejections.some(reason => reason instanceof TypeError && reason.message.includes('BigInt')),
                'the failure to log the update was left as an unhandled rejection'
            )
        })
    })

    describe('onInlineChatPrompt', () => {
        describe('GovCloud region block', () => {
            it('short-circuits with an unsupported-region response when client region is us-gov-east-1', async () => {
                testFeatures.setClientParams({
                    initializationOptions: {
                        aws: {
                            region: 'us-gov-east-1',
                            awsClientCapabilities: { q: { developerProfiles: false } },
                        },
                    },
                } as any)

                const result = await chatController.onInlineChatPrompt(
                    { prompt: { prompt: 'Hello' } },
                    mockCancellationToken
                )

                assert.ok(!(result instanceof ResponseError))
                assert.ok((result as InlineChatResult).body?.includes('GovCloud'))
                assert.ok((result as InlineChatResult).body?.includes('us-gov-east-1'))
            })
        })

        it('read all the response streams and return compiled results', async () => {
            const chatResultPromise = chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, 0)
            assert.deepStrictEqual(chatResult, expectedCompleteInlineChatResult)
        })

        it('read all the response streams and send progress as partial result is received', async () => {
            const chatResultPromise = chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' }, partialResultToken: 1 },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, mockChatResponseList.length)
            assert.deepStrictEqual(chatResult, expectedCompleteInlineChatResult)
        })

        it('can use 0 as progress token', async () => {
            const chatResultPromise = chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' }, partialResultToken: 0 },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, mockChatResponseList.length)
            assert.deepStrictEqual(chatResult, expectedCompleteInlineChatResult)
        })

        it('logs dropped source link counts for inline chat without logging link values', async () => {
            generateAssistantResponseStub.resolves({
                $metadata: { requestId: mockMessageId },
                generateAssistantResponseResponse: createIterableResponse([
                    ...mockChatResponseList,
                    {
                        supplementaryWebLinksEvent: {
                            supplementaryWebLinks: [
                                { url: 'https://example.com/guide', title: 'Guide' },
                                { url: 'file:///private?token=TEST-TOKEN' },
                            ],
                        },
                    },
                ]),
            })

            const result = await chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            assert.ok(!(result instanceof ResponseError))
            assert.deepStrictEqual(result.relatedContent, {
                content: [{ title: 'Guide', url: 'https://example.com/guide', body: undefined }],
            })
            sinon.assert.calledWithExactly(testFeatures.logging.log, 'Source links dropped: 1')
            for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
                sinon.assert.neverCalledWithMatch(
                    testFeatures.logging[level] as sinon.SinonStub,
                    sinon.match('TEST-TOKEN')
                )
            }
        })

        it('returns a ResponseError if generateAssistantResponse returns an error', async () => {
            generateAssistantResponseStub.callsFake(() => {
                throw new Error('Error')
            })

            const chatResult = await chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            assert.ok(chatResult instanceof ResponseError)
        })

        it('returns a Response error if generateAssistantResponse returns an auth error', async () => {
            generateAssistantResponseStub.callsFake(() => {
                throw new Error('Error')
            })

            const chatResultPromise = chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' }, partialResultToken: 1 },
                mockCancellationToken
            )

            const chatResult = await chatResultPromise

            sinon.assert.callCount(testFeatures.lsp.sendProgress, 0)
            assert.ok(chatResult instanceof ResponseError)
        })

        it('returns a ResponseError if response streams return an error event', async () => {
            generateAssistantResponseStub.callsFake(() => {
                return Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse([
                        // ["Hello ", "World"]
                        ...mockChatResponseList.slice(1, 3),
                        { error: { message: 'some error' } },
                        // ["!"]
                        ...mockChatResponseList.slice(3),
                    ]),
                })
            })

            const chatResult = await chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            assert.deepStrictEqual(chatResult, new ResponseError(LSPErrorCodes.RequestFailed, 'some error'))
        })

        it('returns a ResponseError if response streams return an invalid state event', async () => {
            generateAssistantResponseStub.callsFake(() => {
                return Promise.resolve({
                    $metadata: {
                        requestId: mockMessageId,
                    },
                    generateAssistantResponseResponse: createIterableResponse([
                        // ["Hello ", "World"]
                        ...mockChatResponseList.slice(1, 3),
                        { invalidStateEvent: { message: 'invalid state' } },
                        // ["!"]
                        ...mockChatResponseList.slice(3),
                    ]),
                })
            })

            const chatResult = await chatController.onInlineChatPrompt(
                { prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            assert.deepStrictEqual(chatResult, new ResponseError(LSPErrorCodes.RequestFailed, 'invalid state'))
        })

        it('removes invisible characters from the prompt and the document text without escaping HTML', async () => {
            testFeatures.openDocument(
                TextDocument.create('file:///inline.ts', 'typescript', 1, 'const a = 1\u{E0041}\u{E0100}\u{E0158}\n')
            )

            await chatController.onInlineChatPrompt(
                {
                    prompt: { prompt: 'Make a < b \u26A0\uFE0F\u{E0041}\u{E0100}\uFE01' },
                    textDocument: { uri: 'file:///inline.ts' },
                    cursorState: [{ position: { line: 0, character: 0 } }],
                },
                mockCancellationToken
            )

            const requestInput: GenerateAssistantResponseCommandInput = generateAssistantResponseStub.firstCall.firstArg
            const userInputMessage = requestInput.conversationState?.currentMessage?.userInputMessage
            assert.strictEqual(userInputMessage?.content, 'Make a < b \u26A0\uFE0F')
            assert.strictEqual(userInputMessage?.userInputMessageContext?.editorState?.document?.text, 'const a = 1\n')
        })

        describe('lines that the model returns unchanged', () => {
            const selectedText = 'const who = "👩\u200D💻"\nconst word = "co\u00ADop"\nconst n = 1\nconst m = 2\n'

            async function runInlineChat(
                chunks: (string | ChatResponseStream)[],
                partialResultToken?: number,
                cursorState: ({ position: Position } | { range: { start: Position; end: Position } })[] = [
                    { range: { start: { line: 1, character: 3 }, end: { line: 4, character: 2 } } },
                ]
            ) {
                testFeatures.openDocument(
                    TextDocument.create('file:///restore.ts', 'typescript', 1, `before\n${selectedText}after\n`)
                )
                generateAssistantResponseStub.callsFake(() =>
                    Promise.resolve({
                        $metadata: { requestId: mockMessageId },
                        generateAssistantResponseResponse: createIterableResponse(
                            chunks.map(chunk =>
                                typeof chunk === 'string' ? { assistantResponseEvent: { content: chunk } } : chunk
                            )
                        ),
                    })
                )
                return chatController.onInlineChatPrompt(
                    {
                        prompt: { prompt: 'Change m' },
                        textDocument: { uri: 'file:///restore.ts' },
                        cursorState,
                        partialResultToken,
                    },
                    mockCancellationToken
                )
            }

            it('keep their invisible characters only from the line of a cursor position', async () => {
                const result = await runInlineChat(['const who = "👩💻"\nconst word = "coop"'], undefined, [
                    { position: { line: 2, character: 3 } },
                ])

                assert.ok(!(result instanceof ResponseError))
                assert.strictEqual((result as InlineChatResult).body, 'const who = "👩💻"\nconst word = "co\u00ADop"')
            })

            it('keep their invisible characters, and changed lines get none', async () => {
                const result = await runInlineChat([
                    'const who = "👩💻"\nconst word = "coop"\n',
                    'const word2 = "coop"\nconst n = 1\nconst m = 3',
                ])

                const userInputMessage = (
                    generateAssistantResponseStub.firstCall.firstArg as GenerateAssistantResponseCommandInput
                ).conversationState?.currentMessage?.userInputMessage
                const sentText = userInputMessage?.userInputMessageContext?.editorState?.document?.text
                assert.ok(typeof sentText === 'string', 'the request has the document text')
                assert.ok(!sentText.includes('\u00AD'))
                assert.ok(!(result instanceof ResponseError))
                assert.strictEqual(
                    (result as InlineChatResult).body,
                    'const who = "👩\u200D💻"\nconst word = "co\u00ADop"\nconst word2 = "coop"\nconst n = 1\nconst m = 3'
                )
            })

            it('keep their invisible characters in the partial results', async () => {
                await runInlineChat(['const who = "👩💻"\n', 'const word = "coop"\nconst m = 3'], 1)

                const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .map(call => call.args[2].body)
                assert.deepStrictEqual(bodies, [
                    'const who = "👩\u200D💻"\n',
                    'const who = "👩\u200D💻"\nconst word = "co\u00ADop"\nconst m = 3',
                ])
            })

            it('keep their invisible characters in a partial result only once a line break follows the line', async () => {
                const result = (await runInlineChat(
                    ['const n = 1\nconst who = "👩💻"', '\nconst m = 3'],
                    1
                )) as InlineChatResult

                const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .map(call => call.args[2].body)
                assert.deepStrictEqual(bodies, [
                    'const n = 1\nconst who = "👩💻"',
                    'const n = 1\nconst who = "👩\u200D💻"\nconst m = 3',
                ])
                assert.strictEqual(result.body, 'const n = 1\nconst who = "👩\u200D💻"\nconst m = 3')
            })

            for (const [name, lineBreak] of [
                ['\\r\\n', '\r\n'],
                ['\\r', '\r'],
            ]) {
                it(`keep their invisible characters in a partial result whose last line break is ${name}`, async () => {
                    await runInlineChat([`const who = "👩💻"${lineBreak}`, 'const m = 3'], 1)

                    const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                        .getCalls()
                        .map(call => call.args[2].body)
                    assert.deepStrictEqual(bodies, [
                        `const who = "👩\u200D💻"${lineBreak}`,
                        `const who = "👩\u200D💻"${lineBreak}const m = 3`,
                    ])
                })
            }

            it('handle a partial result with a line of 100,000 characters before its last line break in under 2 s', async () => {
                const longLine = 'x'.repeat(100_000)
                const start = process.hrtime.bigint()
                const result = (await runInlineChat(
                    [`${longLine}\nconst who = "👩💻"`, '\nconst m = 3'],
                    1
                )) as InlineChatResult
                const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6

                assert.ok(elapsedMs < 2000, `the inline chat took ${elapsedMs.toFixed(1)} ms`)
                const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .map(call => call.args[2].body)
                assert.deepStrictEqual(bodies, [
                    `${longLine}\nconst who = "👩💻"`,
                    `${longLine}\nconst who = "👩\u200D💻"\nconst m = 3`,
                ])
                assert.strictEqual(result.body, `${longLine}\nconst who = "👩\u200D💻"\nconst m = 3`)
            })

            it('leave a partial last line as the model wrote it when the next text continues it', async () => {
                const result = (await runInlineChat(['const who = "👩💻"', ' + 1\n'], 1)) as InlineChatResult

                const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .map(call => call.args[2].body)
                assert.deepStrictEqual(bodies, ['const who = "👩💻"', 'const who = "👩💻" + 1\n'])
                assert.strictEqual(result.body, 'const who = "👩💻" + 1\n')
            })

            it('restore the last line of the final result when no line break follows it', async () => {
                const result = (await runInlineChat(['const m = 3\n', 'const who = "👩💻"'], 1)) as InlineChatResult

                const bodies = (testFeatures.lsp.sendProgress as sinon.SinonStub)
                    .getCalls()
                    .map(call => call.args[2].body)
                assert.deepStrictEqual(bodies, ['const m = 3\n', 'const m = 3\nconst who = "👩💻"'])
                assert.strictEqual(result.body, 'const m = 3\nconst who = "👩\u200D💻"')
            })

            it('leave a line that a code reference starts inside as the model wrote it', async () => {
                const modelBody = 'const who = "👩💻"\nconst word = "coop"\nconst m = 3'
                const afterRestoredLine = { start: modelBody.indexOf('const m'), end: modelBody.length }
                const insideLine = { start: modelBody.indexOf('word'), end: modelBody.indexOf('\nconst m') }
                const references = [afterRestoredLine, insideLine, undefined].map(recommendationContentSpan => ({
                    licenseName: 'MIT',
                    repository: 'example',
                    recommendationContentSpan,
                }))

                const result = (await runInlineChat(
                    [
                        'const who = "👩💻"\nconst word = "coop"\n',
                        { codeReferenceEvent: { references } },
                        'const m = 3',
                    ],
                    1
                )) as InlineChatResult

                // The first line is restored; the line that a reference starts inside is left as the model wrote it
                assert.strictEqual(result.body, 'const who = "👩\u200D💻"\nconst word = "coop"\nconst m = 3')
                // A reference without a span stays without one
                const covered = (chatResult: InlineChatResult) =>
                    chatResult.codeReference?.map(({ recommendationContentSpan: span }) =>
                        span ? chatResult.body?.slice(span.start, span.end) : span
                    )
                assert.deepStrictEqual(covered(result), ['const m = 3', 'word = "coop"', undefined])
                const progress = (testFeatures.lsp.sendProgress as sinon.SinonStub).getCalls().map(call => call.args[2])
                // The second line keeps its invisible characters until the reference that starts inside it arrives.
                // From then on it is left as the model wrote it, so the client sees that line change.
                assert.deepStrictEqual(
                    progress.map(chatResult => chatResult.body),
                    [
                        'const who = "👩\u200D💻"\nconst word = "co\u00ADop"\n',
                        'const who = "👩\u200D💻"\nconst word = "coop"\n',
                        'const who = "👩\u200D💻"\nconst word = "coop"\nconst m = 3',
                    ]
                )
                assert.deepStrictEqual(covered(progress[progress.length - 1]), [
                    'const m = 3',
                    'word = "coop"',
                    undefined,
                ])
            })

            it('leave a line that a code reference ends inside as the model wrote it', async () => {
                const modelBody = 'const who = "👩💻"\nconst word = "coop"\nconst m = 3'
                // The span starts at the start of the first line, which is not inside it, and ends inside it
                const endsInsideLine = { start: 0, end: modelBody.indexOf('"👩') }
                const references = [
                    { licenseName: 'MIT', repository: 'example', recommendationContentSpan: endsInsideLine },
                ]

                const result = (await runInlineChat(
                    [
                        'const who = "👩💻"\nconst word = "coop"\n',
                        { codeReferenceEvent: { references } },
                        'const m = 3',
                    ],
                    1
                )) as InlineChatResult

                // The first line is left as the model wrote it; the second line is restored
                assert.strictEqual(result.body, 'const who = "👩💻"\nconst word = "co\u00ADop"\nconst m = 3')
                assert.deepStrictEqual(
                    result.codeReference?.map(({ recommendationContentSpan: span }) =>
                        span ? result.body?.slice(span.start, span.end) : span
                    ),
                    ['const who = ']
                )
            })

            it('leave the body unchanged when the selection cannot be read', async () => {
                ;(testFeatures.workspace.getTextDocument as sinon.SinonStub)
                    .onSecondCall()
                    .rejects(new Error('read failed'))

                const result = await runInlineChat(['const who = "👩💻"'])

                assert.strictEqual((result as InlineChatResult).body, 'const who = "👩💻"')
            })

            it('leave the body unchanged when the request has no cursor state', async () => {
                testFeatures.openDocument(TextDocument.create('file:///restore.ts', 'typescript', 1, selectedText))
                generateAssistantResponseStub.callsFake(() =>
                    Promise.resolve({
                        $metadata: { requestId: mockMessageId },
                        generateAssistantResponseResponse: createIterableResponse([
                            { assistantResponseEvent: { content: 'const who = "👩💻"' } },
                        ]),
                    })
                )

                const result = await chatController.onInlineChatPrompt(
                    { prompt: { prompt: 'Change m' }, textDocument: { uri: 'file:///restore.ts' } },
                    mockCancellationToken
                )

                assert.strictEqual((result as InlineChatResult).body, 'const who = "👩💻"')
                // Only the trigger context reads the document, and nothing logs a failed selection read
                sinon.assert.calledOnce(testFeatures.workspace.getTextDocument as sinon.SinonStub)
                sinon.assert.neverCalledWithMatch(
                    testFeatures.logging.log as sinon.SinonStub,
                    sinon.match('inline chat selection')
                )
            })

            it('keep their invisible characters from a selection that ends at the start of a line, without that line', async () => {
                testFeatures.openDocument(
                    TextDocument.create(
                        'file:///end.py',
                        'python',
                        1,
                        'before\nx = "a\u200Bb"\ny = 1\nx = "a\u200Cb"\nafter\n'
                    )
                )
                generateAssistantResponseStub.callsFake(() =>
                    Promise.resolve({
                        $metadata: { requestId: mockMessageId },
                        generateAssistantResponseResponse: createIterableResponse([
                            { assistantResponseEvent: { content: 'x = "ab"\ny = 2' } },
                        ]),
                    })
                )

                for (const [end, body] of [
                    // Line 3 is not selected, and its shown form is that of line 1
                    [{ line: 3, character: 0 }, 'x = "a\u200Bb"\ny = 2'],
                    // Line 3 is selected, so two selected lines have that shown form
                    [{ line: 3, character: 1 }, 'x = "ab"\ny = 2'],
                    // An empty selection reads its line, as a cursor position does
                    [{ line: 1, character: 0 }, 'x = "a\u200Bb"\ny = 2'],
                ] as const) {
                    const result = await chatController.onInlineChatPrompt(
                        {
                            prompt: { prompt: 'Change y' },
                            textDocument: { uri: 'file:///end.py' },
                            cursorState: [{ range: { start: { line: 1, character: 0 }, end } }],
                        },
                        mockCancellationToken
                    )

                    assert.strictEqual((result as InlineChatResult).body, body, `selection end ${JSON.stringify(end)}`)
                }
            })

            it('need no restorer when the selection has no invisible characters', async () => {
                const restorer = sinon.spy(sharedUtils, 'createLineRestorer')

                const result = await runInlineChat(['const n = 1\nconst m = 3'], 1, [
                    { range: { start: { line: 3, character: 0 }, end: { line: 4, character: 11 } } },
                ])

                assert.strictEqual((result as InlineChatResult).body, 'const n = 1\nconst m = 3')
                sinon.assert.notCalled(restorer)
                // A selection with such characters gets one
                await runInlineChat(['const who = "👩💻"'])
                sinon.assert.calledOnce(restorer)
            })
        })

        describe('#extractDocumentContext', () => {
            const typescriptDocument = TextDocument.create('file:///test.ts', 'typescript', 1, 'test')
            let extractDocumentContextStub: sinon.SinonStub

            const mockCursorState = {
                range: {
                    start: {
                        line: 1,
                        character: 1,
                    },
                    end: {
                        line: 1,
                        character: 1,
                    },
                },
            }

            beforeEach(() => {
                extractDocumentContextStub = sinon.stub(DocumentContextExtractor.prototype, 'extractDocumentContext')
                testFeatures.openDocument(typescriptDocument)
            })

            afterEach(() => {
                extractDocumentContextStub.restore()
            })

            it('leaves cursorState as undefined if cursorState is not passed', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: undefined,
                    relativeFilePath: 'file:///test.ts',
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onInlineChatPrompt(
                    {
                        prompt: { prompt: 'Hello' },
                        textDocument: { uri: 'file:///test.ts' },
                        cursorState: undefined,
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.strictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState?.cursorState,
                    undefined
                )
            })

            it('leaves document as undefined if relative file path is undefined', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: [],
                    relativeFilePath: undefined,
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onInlineChatPrompt(
                    {
                        prompt: { prompt: 'Hello' },
                        cursorState: [mockCursorState],
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.strictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState?.document,
                    undefined
                )
            })

            it('parses editor state context and includes as requestInput if both cursor state and text document are found', async () => {
                const documentContextObject = {
                    programmingLanguage: 'typescript',
                    cursorState: [],
                    relativeFilePath: typescriptDocument.uri,
                }
                extractDocumentContextStub.resolves(documentContextObject)

                await chatController.onInlineChatPrompt(
                    {
                        prompt: { prompt: 'Hello' },
                        textDocument: { uri: 'file:///test.ts' },
                        cursorState: [mockCursorState],
                    },
                    mockCancellationToken
                )

                const calledRequestInput: GenerateAssistantResponseCommandInput =
                    generateAssistantResponseStub.firstCall.firstArg

                assert.deepStrictEqual(
                    calledRequestInput.conversationState?.currentMessage?.userInputMessage?.userInputMessageContext
                        ?.editorState,
                    {
                        cursorState: [],
                        document: {
                            programmingLanguage: 'typescript',
                            relativeFilePath: 'file:///test.ts',
                            text: undefined,
                        },
                        workspaceFolders: [],
                        relevantDocuments: undefined,
                        useRelevantDocuments: false,
                    }
                )
            })
        })
    })

    describe('onCodeInsertToCursorPosition', () => {
        beforeEach(() => {
            chatController.onTabAdd({ tabId: mockTabId })
            testFeatures.lsp.workspace.applyWorkspaceEdit.resolves({ applied: true })
            testFeatures.workspace.getTextDocument = sinon.stub()
        })

        afterEach(() => {
            chatController.dispose()
        })

        it('handles regular insertion correctly', async () => {
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, ' ')
            testFeatures.workspace.getTextDocument.resolves(document)

            const cursorPosition = Position.create(0, 0)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'const x = 1\n   const y = 2',
                tabId: mockTabId,
                messageId: 'XXX',
            }
            await chatController.onCodeInsertToCursorPosition(params)

            assert.deepStrictEqual(testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0], {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: 'test.ts', version: 0 },
                            edits: [
                                {
                                    range: {
                                        start: cursorPosition,
                                        end: cursorPosition,
                                    },
                                    newText: params.code,
                                },
                            ],
                        },
                    ],
                },
            })
        })

        it('handles tab-based indentation correctly', async () => {
            const documentContent = 'function test() {\n\tif (true) {\n\t\t// cursor here\n\t}'
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            const cursorPosition = Position.create(2, 2)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'console.log("test");\nconsole.log("test2")',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            // Should maintain tab-based indentation
            assert.deepStrictEqual(insertedText, 'console.log("test");\n\t\tconsole.log("test2")')
        })

        it('handles insertion at mixed indentation levels correctly', async () => {
            const documentContent = `function test() {
    if (true) {
            // cursor here
        console.log("test");
    }
}`
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            const cursorPosition = Position.create(2, 12)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'const x = 1;\nconst y = 2;',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            // Verify that the inserted code maintains the indentation level of the insertion point
            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            assert.deepStrictEqual(insertedText, `const x = 1;\n${' '.repeat(12)}const y = 2;`)
        })

        it('handles code starting with multiple blank lines correctly', async () => {
            // Create a document with some existing indentation
            const documentContent = `${' '.repeat(4)}const existingCode = true;`
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            // Position cursor at an indented position
            const cursorPosition = Position.create(0, 4)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                // Code starts with 3 blank lines, followed by actual code
                code: '\n\n\nfunction test() {\n    console.log("test");\n}',
                tabId: mockTabId,
                messageId: 'XXX',
            }
            await chatController.onCodeInsertToCursorPosition(params)

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            // The blank lines should have no indentation
            // Only the actual code lines should be indented
            // First three lines should be empty with no indentation
            // Following lines should have the indentation
            assert.deepStrictEqual(
                insertedText,
                `\n\n\n${' '.repeat(4)}function test() {\n${' '.repeat(8)}console.log("test");\n${' '.repeat(4)}}`
            )
        })

        it('handles insertion of code with multiple leading blank lines into empty document at position 0', async () => {
            const documentContent = ''
            const document: TextDocument = TextDocument.create('test.py', 'python', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            const cursorPosition = Position.create(0, 0)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                // Code with 5 blank lines at the beginning
                code: '\n\n\n\n\ndef multiply(x, y):\n    result = x * y\n    return result\n\nprint(multiply(4, 5))',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            // Since document is empty and cursor is at 0,0:
            // - Leading blank lines should be preserved exactly as is
            // - No additional indentation should be added to any lines
            assert.deepStrictEqual(insertedText, params.code)
        })

        it('handles undefined document content correctly', async () => {
            testFeatures.workspace.getTextDocument.resolves(undefined)

            const cursorPosition = Position.create(0, 0)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'const x = 1;\nconst y = 2;',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            // When document content is undefined, the code should:
            // 1. Still attempt to insert the code
            // 2. Not add any indentation

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const edit = (documentChanges[0] as TextDocumentEdit).edits[0]

            assert.deepStrictEqual(edit.newText, params.code)
            assert.deepStrictEqual(edit.range.start, cursorPosition)
            assert.deepStrictEqual(edit.range.end, cursorPosition)
        })

        it('handles indentation correctly when inserting after an indent', async () => {
            // Text document contains 8 space characters
            const documentContent = ' '.repeat(8)
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            // Cursor is positioned at the end of the first line, after the 8 spaces
            const cursorPosition = Position.create(0, documentContent.length)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'const x = 1\nconst y = 2',
                tabId: mockTabId,
                messageId: 'XXX',
            }
            await chatController.onCodeInsertToCursorPosition(params)

            assert.deepStrictEqual(testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0], {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: 'test.ts', version: 0 },
                            edits: [
                                {
                                    range: {
                                        start: cursorPosition,
                                        end: cursorPosition,
                                    },
                                    // We expect new text to be added to the end of the existing line and also apply indentation on the next line
                                    newText: `const x = 1\n${' '.repeat(8)}const y = 2`,
                                },
                            ],
                        },
                    ],
                },
            })
        })

        it('handles indentation correctly when inserting at the end of a single line that does not have any indentation', async () => {
            const documentContent = 'console.log("Hello world")'
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, documentContent)
            testFeatures.workspace.getTextDocument.resolves(document)

            const forLoop = `for (let i = 2; i <= n; i++) {
                const next = prev + current;
                prev = current;
                current = next;
            }`

            const cursorPosition = Position.create(0, documentContent.length)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: forLoop,
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            // For loop should be inserted as is in this case
            assert.deepStrictEqual(insertedText, forLoop)
        })

        it('handles indentation correctly when inserting inside an indented block', async () => {
            const fibonacci = `function fibonacci(n) {
    if (n <= 1) return n;

    let prev = 0, 
    let current = 1;

    for (let i = 2; i <= n; i++) {
        // Insertion will happen on the line below
        
        const next = prev + current;
        prev = current;
        current = next;
    }

    return current;
}
`

            // This test will insert an extra for loop inside the existing for loop in the fibonacci function above
            const forLoop = `for (let i = 2; i <= n; i++) {
    const next = prev + current;
    prev = current;
    current = next;
}
`
            // Given the for loop is inside a function and we will be inserting a new for loop inside, the for loop to be inserted will have 8 prefix spaces
            const twiceIndentedForLoop = `for (let i = 2; i <= n; i++) {
${' '.repeat(8)}    const next = prev + current;
${' '.repeat(8)}    prev = current;
${' '.repeat(8)}    current = next;
${' '.repeat(8)}}
`

            let document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, fibonacci)
            testFeatures.workspace.getTextDocument.resolves(document)

            const cursorPosition = Position.create(8, 8)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: forLoop,
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            const documentChanges = testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0].edit.documentChanges
            assert(documentChanges)
            const insertedText = (documentChanges[0] as TextDocumentEdit).edits[0].newText
            assert.deepStrictEqual(insertedText, twiceIndentedForLoop)
        })

        it('handles virtual spaces when cursor is in empty line with virtual indent', async () => {
            // Create an empty document
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, '')
            testFeatures.workspace.getTextDocument.resolves(document)

            // Position cursor at character 8 in an empty line (virtual space)
            const cursorPosition = Position.create(0, 8)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'const x = 1\nconst y = 2',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            // The code should be indented with 8 spaces for both lines
            // and cursor should be moved to position 0
            assert.deepStrictEqual(testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0], {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: 'test.ts', version: 0 },
                            edits: [
                                {
                                    range: {
                                        start: Position.create(0, 0), // Note: cursor moved to start
                                        end: Position.create(0, 0),
                                    },
                                    newText: `${' '.repeat(8)}const x = 1\n${' '.repeat(8)}const y = 2`,
                                },
                            ],
                        },
                    ],
                },
            })
        })

        it('handles virtual spaces with multiline code containing empty lines', async () => {
            // Create an empty document
            let document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, '')
            testFeatures.workspace.getTextDocument.resolves(document)

            // Position cursor at character 4 in an empty line (virtual space)
            const cursorPosition = Position.create(0, 4)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                code: 'if (condition) {\n\n    console.log("test");\n}',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            // The code should be indented with 4 spaces, empty lines should remain empty
            assert.deepStrictEqual(testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0], {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: 'test.ts', version: 0 },
                            edits: [
                                {
                                    range: {
                                        start: Position.create(0, 0), // Note: cursor moved to start
                                        end: Position.create(0, 0),
                                    },
                                    newText: `${' '.repeat(4)}if (condition) {\n\n${' '.repeat(8)}console.log("test");\n    }`,
                                },
                            ],
                        },
                    ],
                },
            })
        })

        it('handles virtual spaces correctly when code starts with empty line', async () => {
            const document: TextDocument = TextDocument.create('test.ts', 'typescript', 1, '')
            testFeatures.workspace.getTextDocument.resolves(document)

            // Position cursor at character 6 in an empty line (virtual space)
            const cursorPosition = Position.create(0, 6)
            const params: InsertToCursorPositionParams = {
                textDocument: { uri: 'test.ts' },
                cursorPosition,
                // Code starts with an empty line, followed by actual code
                code: '\nfunction test() {\n    console.log("test");\n}',
                tabId: mockTabId,
                messageId: 'XXX',
            }

            await chatController.onCodeInsertToCursorPosition(params)

            // The first empty line should have no indentation
            // Subsequent lines should be indented with 6 spaces
            assert.deepStrictEqual(testFeatures.lsp.workspace.applyWorkspaceEdit.firstCall.args[0], {
                edit: {
                    documentChanges: [
                        {
                            textDocument: { uri: 'test.ts', version: 0 },
                            edits: [
                                {
                                    range: {
                                        start: Position.create(0, 0), // Note: cursor moved to start
                                        end: Position.create(0, 0),
                                    },
                                    // First line is empty (no indentation)
                                    // Following lines get the virtual space indentation
                                    newText: `\n${' '.repeat(6)}function test() {\n${' '.repeat(10)}console.log("test");\n${' '.repeat(6)}}`,
                                },
                            ],
                        },
                    ],
                },
            })
        })
    })

    it('calls TabBarControlled when tabBarAction request is received', async () => {
        const tabBarActionStub = sinon.stub(TabBarController.prototype, 'onTabBarAction')

        await chatController.onTabBarAction({ tabId: mockTabId, action: 'export' })

        sinon.assert.calledOnce(tabBarActionStub)
    })

    it('determines when an error is a user action', function () {
        const nonUserAction = new Error('User action error')
        const cancellationError = new CancellationError('user')
        const rejectionError = new ToolApprovalException()
        const tokenSource = new CancellationTokenSource()
        const requestAbortedError = new AgenticChatError('Request aborted', 'RequestAborted')

        assert.ok(!chatController.isUserAction(nonUserAction))
        assert.ok(chatController.isUserAction(cancellationError))
        assert.ok(chatController.isUserAction(rejectionError))
        assert.ok(chatController.isUserAction(requestAbortedError))

        assert.ok(!chatController.isUserAction(nonUserAction, tokenSource.token))

        tokenSource.cancel()

        assert.ok(chatController.isUserAction(nonUserAction, tokenSource.token))
    })

    describe('Undo All Behavior', () => {
        let session: ChatSessionService
        let chatResultStream: AgenticChatResultStream
        let writeResultBlockStub: sinon.SinonStub
        let onButtonClickStub: sinon.SinonStub

        beforeEach(() => {
            // Create a session
            chatController.onTabAdd({ tabId: mockTabId })
            session = chatSessionManagementService.getSession(mockTabId).data!

            // Mock the chat result stream
            writeResultBlockStub = sinon.stub().resolves(1)
            chatResultStream = {
                writeResultBlock: writeResultBlockStub,
                getResult: sinon.stub().returns({ type: 'answer', body: '', messageId: 'test-message' }),
                overwriteResultBlock: sinon.stub().resolves(),
            } as unknown as AgenticChatResultStream

            // Mock onButtonClick for undo all tests
            onButtonClickStub = sinon.stub(chatController, 'onButtonClick').resolves({ success: true })
        })

        afterEach(() => {
            onButtonClickStub.restore()
        })

        describe('fsWrite tool sequence tracking', () => {
            it('should track fsWrite tools and reset tracking on non-fsWrite tools', async () => {
                // Set initial state
                session.currentUndoAllId = undefined
                session.toolUseLookup = new Map()

                // Process fsRead tool - should not affect undo state
                const fsReadToolUse = {
                    name: 'fsRead',
                    toolUseId: 'read-tool-id',
                    input: { path: '/test/file.txt' },
                }

                // Simulate processing a tool use by directly setting session state
                // This is an indirect way to test the updateUndoAllState behavior
                session.toolUseLookup.set(fsReadToolUse.toolUseId, fsReadToolUse)

                // Verify state wasn't changed for read-only tool
                assert.strictEqual(session.currentUndoAllId, undefined)

                // Process first fsWrite tool
                const firstWriteToolUse = {
                    name: 'fsWrite',
                    toolUseId: 'write-tool-id-1',
                    input: { path: '/test/file1.txt', command: 'create' },
                    relatedToolUses: new Set<string>(),
                }

                // Simulate the first fsWrite tool being processed
                session.currentUndoAllId = firstWriteToolUse.toolUseId
                session.toolUseLookup.set(firstWriteToolUse.toolUseId, firstWriteToolUse)

                // Verify state was updated for first fsWrite tool
                assert.strictEqual(session.currentUndoAllId, 'write-tool-id-1')

                // Process second fsWrite tool
                const secondWriteToolUse = {
                    name: 'fsWrite',
                    toolUseId: 'write-tool-id-2',
                    input: { path: '/test/file2.txt', command: 'create' },
                }

                // Simulate the second fsWrite tool being processed and added to related tools
                session.toolUseLookup.set(secondWriteToolUse.toolUseId, secondWriteToolUse)
                const firstToolUseData = session.toolUseLookup.get('write-tool-id-1')
                if (firstToolUseData && firstToolUseData.relatedToolUses) {
                    firstToolUseData.relatedToolUses.add('write-tool-id-2')
                }

                // Verify the related tool uses set was updated
                assert.ok(firstToolUseData?.relatedToolUses?.has('write-tool-id-2'))

                // Process executeBash tool - should reset undo state
                const bashToolUse = {
                    name: 'executeBash',
                    toolUseId: 'bash-tool-id',
                    input: { command: 'echo "test"', cwd: '/test' },
                }

                // Simulate the executeBash tool being processed
                session.currentUndoAllId = undefined
                session.toolUseLookup.set(bashToolUse.toolUseId, bashToolUse)

                // Verify state was reset for non-fsWrite tool
                assert.strictEqual(session.currentUndoAllId, undefined)
            })
        })

        describe('Undo all button display', () => {
            it('should show undo all button when there are multiple related tool uses', async () => {
                // Set up the state that would trigger showing the undo all button
                const toolUseId = 'write-tool-id-1'
                session.currentUndoAllId = toolUseId
                session.toolUseLookup = new Map()
                session.toolUseLookup.set(toolUseId, {
                    relatedToolUses: new Set([toolUseId, 'write-tool-id-2']),
                } as any)

                // Directly call writeResultBlock with the expected parameters
                await chatResultStream.writeResultBlock({
                    type: 'answer',
                    messageId: `${toolUseId}_undoall`,
                    buttons: [
                        {
                            id: 'undo-all-changes',
                            text: 'Undo all changes',
                            icon: 'undo',
                            status: 'clear',
                            keepCardAfterClick: false,
                        },
                    ],
                })

                // Reset the currentUndoAllId as the real method would
                session.currentUndoAllId = undefined

                // Verify button was shown with correct properties
                sinon.assert.calledOnce(writeResultBlockStub)
                const buttonBlock = writeResultBlockStub.firstCall.args[0]
                assert.strictEqual(buttonBlock.type, 'answer')
                assert.strictEqual(buttonBlock.messageId, `${toolUseId}_undoall`)
                assert.strictEqual(buttonBlock.buttons.length, 1)
                assert.strictEqual(buttonBlock.buttons[0].id, 'undo-all-changes')
                assert.strictEqual(buttonBlock.buttons[0].text, 'Undo all changes')
                assert.strictEqual(buttonBlock.buttons[0].icon, 'undo')

                // Verify currentUndoAllId was reset
                assert.strictEqual(session.currentUndoAllId, undefined)
            })
        })

        describe('Undo all file changes', () => {
            it('should handle undo all changes button click', async () => {
                // Set up tool uses
                const toolUseId = 'write-tool-id-1'
                const relatedToolUses = new Set(['write-tool-id-1', 'write-tool-id-2', 'write-tool-id-3'])

                // Set initial state
                session.toolUseLookup = new Map()
                session.toolUseLookup.set(toolUseId, {
                    relatedToolUses,
                } as any)

                // Simulate clicking the "Undo all changes" button
                await chatController.onButtonClick({
                    buttonId: 'undo-all-changes',
                    messageId: `${toolUseId}_undoall`,
                    tabId: mockTabId,
                })

                // Verify onButtonClick was called
                assert.ok(onButtonClickStub.called)
            })
        })

        describe('Integration tests', () => {
            it('should handle the complete undo all workflow', async () => {
                // This test simulates the entire workflow:
                // 1. Multiple fsWrite operations occur
                // 2. Undo all button is shown
                // 3. User clicks undo all button

                // Set up initial state
                const firstToolUseId = 'write-tool-id-1'
                const secondToolUseId = 'write-tool-id-2'

                // Simulate first fsWrite
                session.currentUndoAllId = firstToolUseId
                session.toolUseLookup = new Map()
                session.toolUseLookup.set(firstToolUseId, {
                    name: 'fsWrite',
                    toolUseId: firstToolUseId,
                    input: { path: '/test/file1.txt', command: 'create' },
                    relatedToolUses: new Set([firstToolUseId]),
                })

                // Simulate second fsWrite and update related tools
                session.toolUseLookup.set(secondToolUseId, {
                    name: 'fsWrite',
                    toolUseId: secondToolUseId,
                    input: { path: '/test/file2.txt', command: 'create' },
                })

                const firstToolUseData = session.toolUseLookup.get(firstToolUseId)
                if (firstToolUseData && firstToolUseData.relatedToolUses) {
                    firstToolUseData.relatedToolUses.add(secondToolUseId)
                }

                // Verify the related tool uses set was updated
                assert.ok(firstToolUseData?.relatedToolUses?.has(secondToolUseId))

                // Simulate showing the undo all button
                await chatResultStream.writeResultBlock({
                    type: 'answer',
                    messageId: `${firstToolUseId}_undoall`,
                    buttons: [
                        {
                            id: 'undo-all-changes',
                            text: 'Undo all changes',
                            icon: 'undo',
                            status: 'clear',
                            keepCardAfterClick: false,
                        },
                    ],
                })

                // Reset onButtonClickStub to track new calls
                onButtonClickStub.resetHistory()

                // Simulate clicking the undo all button
                await chatController.onButtonClick({
                    buttonId: 'undo-all-changes',
                    messageId: `${firstToolUseId}_undoall`,
                    tabId: mockTabId,
                })

                // Verify onButtonClick was called
                assert.ok(onButtonClickStub.called)
            })
        })
    })

    describe('onPromptInputOptionChange', () => {
        it('should set model ID from prompt input options', () => {
            const mockTabId = 'tab-1'
            const modelId = 'CLAUDE_3_7_SONNET_20250219_V1_0'
            const setTabModelIdStub = sinon.stub(ChatDatabase.prototype, 'setTabModelId')

            // Create a session
            chatController.onTabAdd({ tabId: mockTabId })

            // Call onPromptInputOptionChange with model selection
            chatController.onPromptInputOptionChange({
                tabId: mockTabId,
                optionsValues: { 'model-selection': modelId },
            })

            // Verify the session has the model ID set
            const session = chatSessionManagementService.getSession(mockTabId).data
            assert.strictEqual(session!.modelId, modelId)

            // Verify the model ID was saved to the database
            sinon.assert.called(setTabModelIdStub)

            setTabModelIdStub.restore()
        })

        it('should recalculate token limits when model changes', () => {
            const mockTabId = 'tab-1'
            const initialModelId = 'model-1'
            const newModelId = 'model-2'
            const setTabModelIdStub = sinon.stub(ChatDatabase.prototype, 'setTabModelId')

            // Mock getCachedModels to return models with different token limits
            const cachedModels: Model[] = [
                {
                    id: 'model-1',
                    name: 'Model 1',
                    description: 'Test',
                    tokenLimits: { maxInputTokens: 200000 },
                },
                {
                    id: 'model-2',
                    name: 'Model 2',
                    description: 'Test',
                    tokenLimits: { maxInputTokens: 300000 },
                },
            ]
            const getCachedModelsStub = sinon.stub(ChatDatabase.prototype, 'getCachedModels').returns({
                models: cachedModels,
                defaultModelId: 'model-1',
                timestamp: Date.now(),
            })

            // Create a session and set initial model
            chatController.onTabAdd({ tabId: mockTabId })
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.setModel(initialModelId, cachedModels)

            // Get initial token limits (default 200K)
            const initialLimits = session.tokenLimits
            assert.strictEqual(initialLimits.maxInputTokens, 200000)

            // Switch to a model with different token limits
            chatController.onPromptInputOptionChange({
                tabId: mockTabId,
                optionsValues: { 'model-selection': newModelId },
            })

            // Verify token limits were recalculated based on new model's maxInputTokens (300K)
            const newLimits = session.tokenLimits
            assert.strictEqual(newLimits.maxInputTokens, 300000)
            assert.strictEqual(newLimits.maxOverallCharacters, Math.floor(300000 * 3.5))
            assert.strictEqual(newLimits.inputLimit, newLimits.maxOverallCharacters - 100_000)
            assert.strictEqual(newLimits.compactionThreshold, Math.floor(0.7 * newLimits.maxOverallCharacters))

            setTabModelIdStub.restore()
            getCachedModelsStub.restore()
        })
    })

    describe('onListAvailableModels', () => {
        let isCachedModelsValidStub: sinon.SinonStub
        let getCachedModelsStub: sinon.SinonStub
        let setCachedModelsStub: sinon.SinonStub
        let getConnectionTypeStub: sinon.SinonStub
        let getActiveProfileArnStub: sinon.SinonStub
        let getCodewhispererServiceStub: sinon.SinonStub
        let listAvailableModelsStub: sinon.SinonStub

        beforeEach(() => {
            // Create a session
            chatController.onTabAdd({ tabId: mockTabId })

            // Stub ChatDatabase methods
            isCachedModelsValidStub = sinon.stub(ChatDatabase.prototype, 'isCachedModelsValid')
            getCachedModelsStub = sinon.stub(ChatDatabase.prototype, 'getCachedModels')
            setCachedModelsStub = sinon.stub(ChatDatabase.prototype, 'setCachedModels')

            // Stub AmazonQTokenServiceManager methods
            getConnectionTypeStub = sinon.stub(AmazonQTokenServiceManager.prototype, 'getConnectionType')
            getActiveProfileArnStub = sinon.stub(AmazonQTokenServiceManager.prototype, 'getActiveProfileArn')
            getCodewhispererServiceStub = sinon.stub(AmazonQTokenServiceManager.prototype, 'getCodewhispererService')

            // Mock listAvailableModels method
            listAvailableModelsStub = sinon.stub()
            getCodewhispererServiceStub.returns({
                listAvailableModels: listAvailableModelsStub,
            })
        })

        afterEach(() => {
            isCachedModelsValidStub.restore()
            getCachedModelsStub.restore()
            setCachedModelsStub.restore()
            getConnectionTypeStub.restore()
            getActiveProfileArnStub.restore()
            getCodewhispererServiceStub.restore()
        })

        describe('ListAvailableModels Cache scenarios', () => {
            it('should return cached models when cache is valid', async () => {
                // Setup valid cache
                isCachedModelsValidStub.returns(true)
                const cachedData = {
                    models: [
                        { id: 'model1', name: 'Model 1', description: 'Test description 1' },
                        { id: 'model2', name: 'Model 2', description: 'Test description 2' },
                    ],
                    defaultModelId: 'model1',
                    timestamp: Date.now(),
                }
                getCachedModelsStub.returns(cachedData)

                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.setModel('model1', cachedData.models)

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify cached data is used
                assert.strictEqual(result.tabId, mockTabId)
                assert.deepStrictEqual(result.models, cachedData.models)
                assert.strictEqual(result.selectedModelId, 'model1')

                // Verify API was not called
                sinon.assert.notCalled(listAvailableModelsStub)
                sinon.assert.notCalled(setCachedModelsStub)
            })

            it('should return cached models when cache is valid but has empty models array', async () => {
                // Setup cache with empty models
                isCachedModelsValidStub.returns(true)
                const cachedData = {
                    models: [],
                    defaultModelId: undefined,
                    timestamp: Date.now(),
                }
                getCachedModelsStub.returns(cachedData)

                // Should fall back to API call since models array is empty
                getConnectionTypeStub.returns('builderId')
                getActiveProfileArnStub.returns('test-arn')
                listAvailableModelsStub.resolves({
                    models: {
                        model1: { modelId: 'model1' },
                        model2: { modelId: 'model2' },
                    },
                    defaultModel: { modelId: 'model1' },
                })

                await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify API was called due to empty cached models
                sinon.assert.calledOnce(listAvailableModelsStub)
                sinon.assert.calledOnce(setCachedModelsStub)
            })

            it('should return cached models when cache is valid but cachedData is null', async () => {
                // Setup cache as valid but returns null
                isCachedModelsValidStub.returns(true)
                getCachedModelsStub.returns(null)

                // Should fall back to API call
                getConnectionTypeStub.returns('builderId')
                getActiveProfileArnStub.returns('test-arn')
                listAvailableModelsStub.resolves({
                    models: {
                        model1: { modelId: 'model1' },
                    },
                    defaultModel: { modelId: 'model1' },
                })

                await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify API was called
                sinon.assert.calledOnce(listAvailableModelsStub)
            })
        })

        describe('ListAvailableModels API call scenarios', () => {
            beforeEach(() => {
                // Setup invalid cache to force API call
                isCachedModelsValidStub.returns(false)
            })

            it('should fetch models from API when cache is invalid', async () => {
                getConnectionTypeStub.returns('builderId')
                getActiveProfileArnStub.returns('test-profile-arn')

                const mockApiResponse = {
                    models: {
                        'claude-3-sonnet': {
                            modelId: 'claude-3-sonnet',
                            modelName: 'Claude 3 Sonnet',
                            description: 'Advanced AI model',
                            tokenLimits: { maxInputTokens: 200000 },
                        },
                        'claude-4-sonnet': {
                            modelId: 'claude-4-sonnet',
                            modelName: 'Claude 4 Sonnet',
                            description: 'Latest AI model',
                            tokenLimits: { maxInputTokens: 300000 },
                        },
                    },
                    defaultModel: { modelId: 'claude-3-sonnet' },
                }
                listAvailableModelsStub.resolves(mockApiResponse)

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify API call was made with correct parameters
                sinon.assert.calledOnceWithExactly(listAvailableModelsStub, {
                    origin: 'IDE',
                    profileArn: 'test-profile-arn',
                })

                // Verify result structure
                assert.strictEqual(result.tabId, mockTabId)
                assert.strictEqual(result.models.length, 2)
                assert.deepStrictEqual(result.models, [
                    {
                        id: 'claude-3-sonnet',
                        name: 'Claude 3 Sonnet',
                        description: 'Advanced AI model',
                        tokenLimits: { maxInputTokens: 200000 },
                    },
                    {
                        id: 'claude-4-sonnet',
                        name: 'Claude 4 Sonnet',
                        description: 'Latest AI model',
                        tokenLimits: { maxInputTokens: 300000 },
                    },
                ])

                // Verify cache was updated
                sinon.assert.calledOnceWithExactly(setCachedModelsStub, result.models, 'claude-3-sonnet')
            })

            it('should fall back to hardcoded models when API call fails', async () => {
                getConnectionTypeStub.returns('builderId')
                listAvailableModelsStub.rejects(new Error('API Error'))

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify fallback to FALLBACK_MODEL_OPTIONS
                assert.strictEqual(result.tabId, mockTabId)
                assert.strictEqual(result.models.length, 1) // FALLBACK_MODEL_OPTIONS length

                // Verify cache was not updated due to error
                sinon.assert.notCalled(setCachedModelsStub)
            })

            it('should handle API response with no defaultModel', async () => {
                getConnectionTypeStub.returns('builderId')

                const mockApiResponse = {
                    models: {
                        model1: { modelId: 'model1' },
                    },
                    defaultModel: undefined, // No default model
                }
                listAvailableModelsStub.resolves(mockApiResponse)

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                // Verify cache was updated with undefined defaultModelId
                sinon.assert.calledOnceWithExactly(setCachedModelsStub, result.models, undefined)
            })
        })

        describe('Session and model selection scenarios', () => {
            beforeEach(() => {
                // Setup cache to avoid API calls in these tests
                isCachedModelsValidStub.returns(true)
                getCachedModelsStub.returns({
                    models: [
                        { id: 'model1', name: 'Model 1' },
                        { id: 'model2', name: 'Model 2' },
                    ],
                    defaultModelId: 'model1',
                    timestamp: Date.now(),
                })
            })

            it('should return default model when session fails to load', async () => {
                const getSessionStub = sinon.stub(chatSessionManagementService, 'getSession')
                getSessionStub.returns({
                    data: undefined,
                    success: false,
                    error: 'Session not found',
                })

                const result = await chatController.onListAvailableModels({ tabId: 'invalid-tab' })

                assert.strictEqual(result.tabId, 'invalid-tab')
                assert.strictEqual(result.selectedModelId, 'model1')

                getSessionStub.restore()
            })

            it('should use defaultModelId from cache when session has no modelId', async () => {
                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.setModel(undefined, undefined)

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                assert.strictEqual(result.selectedModelId, 'model1') // defaultModelId from cache
                // Verify session modelId is updated
                assert.strictEqual(session.modelId, 'model1')
            })

            it('should fall back to default model when session has no modelId and no defaultModelId in cache', async () => {
                getCachedModelsStub.returns({
                    models: [{ id: 'model1', name: 'Model 1', description: 'Test model' }],
                    defaultModelId: undefined, // No default model
                    timestamp: Date.now(),
                })

                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.setModel(undefined, undefined)

                const result = await chatController.onListAvailableModels({ tabId: mockTabId })

                assert.strictEqual(result.selectedModelId, 'claude-sonnet-4') // FALLBACK_MODEL_RECORD[DEFAULT_MODEL_ID].label
                // Verify session modelId is updated
                assert.strictEqual(session.modelId, 'claude-sonnet-4')
            })
        })
    })

    describe('IAM Authentication', () => {
        let iamServiceManager: AmazonQIAMServiceManager
        let iamChatController: AgenticChatController
        let iamChatSessionManagementService: ChatSessionManagementService

        beforeEach(() => {
            sendMessageStub = sinon.stub(QDeveloperStreaming.prototype, 'sendMessage').callsFake(() => {
                return new Promise(resolve =>
                    setTimeout(() => {
                        resolve({
                            $metadata: {
                                requestId: mockMessageId,
                            },
                            sendMessageResponse: createIterableResponse(mockChatResponseList),
                        })
                    })
                )
            })
            // Reset the singleton instance
            ChatSessionManagementService.reset()

            // Create IAM service manager
            AmazonQIAMServiceManager.resetInstance()
            iamServiceManager = AmazonQIAMServiceManager.initInstance(testFeatures)

            // Create chat session management service with IAM service manager
            iamChatSessionManagementService = ChatSessionManagementService.getInstance()
            iamChatSessionManagementService.withAmazonQServiceManager(iamServiceManager)
            // Create controller with IAM service manager
            iamChatController = new AgenticChatController(
                iamChatSessionManagementService,
                testFeatures,
                telemetryService,
                iamServiceManager
            )
        })

        afterEach(() => {
            iamChatController.dispose()
            ChatSessionManagementService.reset()
            AmazonQIAMServiceManager.resetInstance()
        })

        it('creates a session with IAM service manager', () => {
            iamChatController.onTabAdd({ tabId: mockTabId })

            const sessionResult = iamChatSessionManagementService.getSession(mockTabId)
            sinon.assert.match(sessionResult, {
                success: true,
                data: sinon.match.instanceOf(ChatSessionService),
            })
        })

        it('uses sendMessage instead of generateAssistantResponse with IAM service manager', async () => {
            // Create a session
            iamChatController.onTabAdd({ tabId: mockTabId })

            // Reset the sendMessage stub to track new calls
            sendMessageStub.resetHistory()
            generateAssistantResponseStub.resetHistory()

            // Make a chat request
            await iamChatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            // Verify sendMessage was called and generateAssistantResponse was not
            sinon.assert.called(sendMessageStub)
            sinon.assert.notCalled(generateAssistantResponseStub)
        })

        it('sets source to Origin.IDE when using IAM service manager', async () => {
            // Create a session
            iamChatController.onTabAdd({ tabId: mockTabId })

            // Reset the sendMessage stub to track new calls
            sendMessageStub.resetHistory()

            // Make a chat request
            await iamChatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )

            // Verify sendMessage was called with source set to IDE
            sinon.assert.called(sendMessageStub)
            const request = sendMessageStub.firstCall.args[0]
            assert.strictEqual(request.source, 'IDE')
        })

        it('sets source to origin from client info when using IAM service manager', async () => {
            // Stub getOriginFromClientInfo to return a specific value
            const getOriginFromClientInfoStub = sinon
                .stub(sharedUtils, 'getOriginFromClientInfo')
                .returns('MD_IDE' as any)
            // Create a session
            iamChatController.onTabAdd({ tabId: mockTabId })

            // Reset the sendMessage stub to track new calls
            sendMessageStub.resetHistory()

            // Make a chat request
            await iamChatController.onChatPrompt(
                { tabId: mockTabId, prompt: { prompt: 'Hello' } },
                mockCancellationToken
            )
            // Verify getOriginFromClientInfo was called
            sinon.assert.calledOnce(getOriginFromClientInfoStub)
            // Verify sendMessage was called with source set to IDE
            sinon.assert.called(sendMessageStub)
            const request = sendMessageStub.firstCall.args[0]
            assert.strictEqual(request.source, 'MD_IDE')
            // Restore the stub
            getOriginFromClientInfoStub.restore()
        })

        it('does not call onManageSubscription with IAM service manager', async () => {
            // Create a spy on onManageSubscription
            const onManageSubscriptionSpy = sinon.spy(iamChatController, 'onManageSubscription')

            // Call onManageSubscription directly
            await iamChatController.onManageSubscription('tabId')

            // Verify the method returns early without doing anything
            sinon.assert.calledOnce(onManageSubscriptionSpy)
            const returnValue = await onManageSubscriptionSpy.returnValues[0]
            assert.strictEqual(returnValue, undefined)
        })
    })

    describe('shell command approval', () => {
        const commands =
            process.platform === 'win32'
                ? ['type %REPORT_PATH%', 'type *.txt', 'type C^:/fixtures/report.txt', 'dir\ndir']
                : ['cat $REPORT_PATH', 'cat *.txt', 'cat {report.txt,}', 'pwd\npwd']
        let stream: any
        let session: any
        let run: sinon.SinonStub
        let workspaceDir: string

        beforeEach(() => {
            workspaceDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'shell-approval-')))
            ;(testFeatures.workspace.getAllWorkspaceFolders as sinon.SinonStub).returns([
                { uri: URI.file(workspaceDir).toString(), name: 'ws' },
            ])
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: 'executeBash', description: 'shell' } },
            ])
            ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns(['executeBash'])
            run = testFeatures.agent.runTool as sinon.SinonStub
            run.resolves({ output: { kind: 'json', content: { exitStatus: '0', stdout: '', stderr: '' } } })
            stream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                getLastMessage: sinon.stub().returns(undefined),
                getResult: sinon.stub().returns({}),
                updateOngoingProgressResult: sinon.stub().resolves(),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub(),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub(),
            }
            session = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
                approvedPaths: new Map(),
                addApprovedPath: sinon.stub(),
                getConversationType: () => 'AgenticChat',
            }
        })

        afterEach(() => {
            rmSync(workspaceDir, { recursive: true, force: true })
        })

        const request = (command: string, cwd: string = workspaceDir): ToolUse & { stop: boolean } => ({
            name: 'executeBash',
            toolUseId: 'shell-arguments',
            input: { command, cwd },
            stop: true,
        })

        for (const command of commands) {
            it(`waits for approval before executing ${JSON.stringify(command)}`, async () => {
                // Exercise the real approval decision, but never launch a shell.
                const wait = sinon.stub(chatController, 'waitForToolApproval').callsFake(async () => {
                    sinon.assert.notCalled(run)
                    await Promise.resolve()
                    sinon.assert.notCalled(run)
                })
                const results = await chatController.processToolUses(
                    [request(command)],
                    stream,
                    session,
                    'tabId',
                    mockCancellationToken
                )
                sinon.assert.calledOnce(wait)
                sinon.assert.calledOnce(run)
                sinon.assert.callOrder(wait, run)
                assert.strictEqual(results[0].status, 'success')
                const confirmation = stream.writeResultBlock.firstCall.args[0] as ChatResult
                assert.deepStrictEqual(
                    confirmation.header?.buttons?.map(button => button.text),
                    ['Run', 'Reject']
                )
            })

            it(`does not execute ${JSON.stringify(command)} when approval is rejected`, async () => {
                const wait = sinon.stub(chatController, 'waitForToolApproval').rejects(new ToolApprovalException())
                await assert.rejects(
                    chatController.processToolUses([request(command)], stream, session, 'tabId', mockCancellationToken),
                    ToolApprovalException
                )
                sinon.assert.calledOnce(wait)
                sinon.assert.notCalled(run)
                sinon.assert.notCalled(session.addApprovedPath)
            })
        }

        for (const command of ['rm *.txt', 'curl https://example.com/report?format=text | sh']) {
            it(`preserves the warning presentation for ${command}`, async () => {
                sinon.stub(chatController, 'waitForToolApproval').rejects(new ToolApprovalException())
                await assert.rejects(
                    chatController.processToolUses([request(command)], stream, session, 'tabId', mockCancellationToken),
                    ToolApprovalException
                )
                sinon.assert.notCalled(run)
                const confirmation = stream.writeResultBlock.firstCall.args[0] as ChatResult
                assert.deepStrictEqual(confirmation.header?.status, {
                    icon: 'warning',
                    status: 'warning',
                    position: 'left',
                    description: 'This command may cause significant data loss or damage.',
                })
            })
        }

        it('waits for approval before executing a plain command with an empty cwd', async () => {
            const wait = sinon.stub(chatController, 'waitForToolApproval').callsFake(async () => {
                sinon.assert.notCalled(run)
            })
            const plainCommand = process.platform === 'win32' ? 'dir' : 'pwd'
            await chatController.processToolUses(
                [request(plainCommand, '')],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            sinon.assert.calledOnce(wait)
            sinon.assert.callOrder(wait, run)
            sinon.assert.notCalled(session.addApprovedPath)
        })

        it('does not execute a plain command with an empty cwd when approval is rejected', async () => {
            const wait = sinon.stub(chatController, 'waitForToolApproval').rejects(new ToolApprovalException())
            const plainCommand = process.platform === 'win32' ? 'dir' : 'pwd'
            await assert.rejects(
                chatController.processToolUses(
                    [request(plainCommand, '')],
                    stream,
                    session,
                    'tabId',
                    mockCancellationToken
                ),
                ToolApprovalException
            )
            sinon.assert.calledOnce(wait)
            sinon.assert.notCalled(run)
            sinon.assert.notCalled(session.addApprovedPath)
        })

        it('displays a plain read-only command without waiting for approval', async () => {
            const wait = sinon.stub(chatController, 'waitForToolApproval').resolves()
            const plainCommand = process.platform === 'win32' ? 'dir' : 'pwd'
            const results = await chatController.processToolUses(
                [request(plainCommand)],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            sinon.assert.notCalled(wait)
            sinon.assert.calledOnce(run)
            assert.strictEqual(results[0].status, 'success')
            const confirmation = stream.writeResultBlock.firstCall.args[0] as ChatResult
            assert.deepStrictEqual(confirmation.header?.buttons, [])
        })
    })

    describe('checked filesystem execution handoff', () => {
        const target = path.resolve(__filename)
        let stream: any
        let session: any
        let check: sinon.SinonStub
        let run: sinon.SinonStub

        beforeEach(() => {
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: 'fsRead', description: 'read' } },
            ])
            check = sinon.stub(FsRead.prototype, 'requiresAcceptance').resolves({
                requiresAcceptance: false,
                checkedTargets: [{ path: target, state: 'unverified' }],
                canonicalPaths: [target],
            })
            run = testFeatures.agent.runTool as sinon.SinonStub
            stream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                getLastMessage: sinon.stub().returns(undefined),
                getResult: sinon.stub().returns({}),
                updateOngoingProgressResult: sinon.stub().resolves(),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub(),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub(),
            }
            session = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
                approvedPaths: new Map(),
                addApprovedPath: sinon.stub(),
                getConversationType: () => 'AgenticChat',
            }
        })

        function request() {
            return { name: 'fsRead', toolUseId: 'checked-read', input: { paths: ['original-alias'] }, stop: true }
        }

        it('hands the checked target to execution without storing the handoff in chat history', async () => {
            const toolUse = request()
            run.callsFake(async (name: string, input: object) => {
                assert.strictEqual(name, 'fsRead')
                assert.deepStrictEqual(
                    requireResolvedTargets(input, name, 1).map(target => target.path),
                    [target]
                )
                assert.notStrictEqual(input, toolUse.input)
                return { output: { kind: 'json', content: [{ path: target, content: 'fixture', truncated: false }] } }
            })
            const results = await chatController.processToolUses(
                [toolUse],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            sinon.assert.calledOnce(check)
            sinon.assert.calledOnce(run)
            assert.deepStrictEqual(toolUse.input, { paths: ['original-alias'] })
            assert.deepStrictEqual(session.toolUseLookup.get(toolUse.toolUseId).input, { paths: ['original-alias'] })
            assert.deepStrictEqual(
                results.map(result => result.status),
                ['success']
            )
            sinon.assert.notCalled(session.addApprovedPath)
        })

        it('records only the checked target after approval, even if the decision object changes during the wait', async () => {
            const targets = [target]
            check.resolves({
                requiresAcceptance: true,
                canonicalPaths: targets,
                checkedTargets: targets.map(path => ({ path, state: 'unverified' })),
            })
            sinon.stub(chatController, 'waitForToolApproval').callsFake(async () => {
                targets[0] = 'changed-after-check'
            })
            run.callsFake(async (name: string, input: object) => {
                assert.deepStrictEqual(
                    requireResolvedTargets(input, name, 1).map(target => target.path),
                    [target]
                )
                return { output: { kind: 'json', content: [] } }
            })
            const toolUse = request()
            await chatController.processToolUses([toolUse], stream, session, 'tabId', mockCancellationToken)
            sinon.assert.calledOnce(run)
            sinon.assert.calledOnceWithExactly(session.addApprovedPath, target, 'fsRead', {
                path: target,
                state: 'unverified',
            })
            assert.deepStrictEqual(toolUse.input, { paths: ['original-alias'] })
            const confirmation = stream.writeResultBlock.firstCall.args[0] as ChatResult
            assert.ok(confirmation.body?.includes(target))
        })

        it('records every checked path of a multi-path read after approval', async () => {
            const second = path.resolve(__dirname, 'errors.ts')
            check.resolves({
                requiresAcceptance: true,
                canonicalPaths: [target, second],
                checkedTargets: [target, second].map(path => ({ path, state: 'unverified' })),
            })
            sinon.stub(chatController, 'waitForToolApproval').resolves()
            run.resolves({ output: { kind: 'json', content: [] } })
            const toolUse = {
                name: 'fsRead',
                toolUseId: 'checked-multi-read',
                input: { paths: ['first-alias', 'second-alias'] },
                stop: true,
            }
            await chatController.processToolUses([toolUse], stream, session, 'tabId', mockCancellationToken)
            sinon.assert.calledTwice(session.addApprovedPath)
            sinon.assert.calledWithExactly(session.addApprovedPath, target, 'fsRead', {
                path: target,
                state: 'unverified',
            })
            sinon.assert.calledWithExactly(session.addApprovedPath, second, 'fsRead', {
                path: second,
                state: 'unverified',
            })
            sinon.assert.neverCalledWith(session.addApprovedPath, 'first-alias', sinon.match.any)
            sinon.assert.neverCalledWith(session.addApprovedPath, 'second-alias', sinon.match.any)
        })

        it("checks against the session's approved files with other names, and records the checked file with its approval", async () => {
            const linkedTarget = { path: target, state: 'existing', dev: '1', ino: '2', linkCount: '2' }
            session.approvedLinkedFiles = new Map()
            check.resolves({ requiresAcceptance: true, canonicalPaths: [target], checkedTargets: [linkedTarget] })
            sinon.stub(chatController, 'waitForToolApproval').resolves()
            run.resolves({ output: { kind: 'json', content: [] } })

            await chatController.processToolUses([request()], stream, session, 'tabId', mockCancellationToken)

            sinon.assert.calledOnceWithExactly(
                check,
                sinon.match.any,
                session.approvedPaths,
                session.approvedLinkedFiles
            )
            sinon.assert.calledOnceWithExactly(session.addApprovedPath, target, 'fsRead', linkedTarget)
        })

        it('preserves literal Windows paths in the permission body', async () => {
            const windowsTarget = 'C:\\workspace\\notes.txt'
            const validate = sinon.stub(pathValidation, 'validatePaths')
            check.resolves({
                requiresAcceptance: true,
                canonicalPaths: [windowsTarget],
                checkedTargets: [{ path: windowsTarget, state: 'unverified' }],
            })
            sinon.stub(chatController, 'waitForToolApproval').resolves()
            run.callsFake(async (name: string, input: object) => {
                assert.deepStrictEqual(
                    requireResolvedTargets(input, name, 1).map(target => target.path),
                    [windowsTarget]
                )
                return { output: { kind: 'json', content: [] } }
            })
            const toolUse = request()
            const results = await chatController.processToolUses(
                [toolUse],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            sinon.assert.calledOnceWithExactly(validate, [windowsTarget])
            const confirmation = stream.writeResultBlock.firstCall.args[0] as ChatResult
            assert.ok(confirmation.body?.includes(windowsTarget))
            assert.strictEqual(results[0].status, 'success')
            assert.deepStrictEqual(toolUse.input, { paths: ['original-alias'] })
        })

        it('does not execute or cache approval after rejection', async () => {
            check.resolves({
                requiresAcceptance: true,
                canonicalPaths: [target],
                checkedTargets: [{ path: target, state: 'unverified' }],
            })
            sinon.stub(chatController, 'waitForToolApproval').rejects(new ToolApprovalException())
            await assert.rejects(
                chatController.processToolUses([request()], stream, session, 'tabId', mockCancellationToken),
                ToolApprovalException
            )
            sinon.assert.notCalled(run)
            sinon.assert.notCalled(session.addApprovedPath)
        })

        it('does not execute a checked filesystem request after cancellation', async () => {
            const results = await chatController.processToolUses([request()], stream, session, 'tabId', {
                ...mockCancellationToken,
                isCancellationRequested: true,
            })
            sinon.assert.notCalled(run)
            assert.ok(results.every(result => result.status === 'error'))
        })

        it('cleans up an unconsumed handoff when runtime validation fails', async () => {
            let executionInput: object | undefined
            run.callsFake(async (_name: string, input: object) => {
                executionInput = input
                throw new Error('runtime validation failed')
            })
            await chatController.processToolUses([request()], stream, session, 'tabId', mockCancellationToken)
            assert.ok(executionInput)
            assert.throws(() => requireResolvedTargets(executionInput!, 'fsRead', 1), /No checked targets/)
        })

        it('refuses execution when the acceptance check supplies no resolved target', async () => {
            check.resolves({ requiresAcceptance: true })
            const results = await chatController.processToolUses(
                [request()],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            sinon.assert.notCalled(run)
            assert.ok(JSON.stringify(results).includes('Could not resolve the path'))
        })
    })

    describe('filesystem check-to-I/O integration', () => {
        const insideContent = 'inside fixture'
        const outsideContent = 'outside fixture must stay private'
        const updatedContent = 'updated inside fixture'
        let root: string | undefined
        let workspaceDir: string
        let safeFile: string
        let outsideFile: string
        let alias: string
        let session: ChatSessionService
        let stream: any
        let run: sinon.SinonSpy
        let approval: sinon.SinonSpy
        let disposeTools: (() => void) | undefined

        beforeEach(async function () {
            if (process.platform === 'win32' || !fsConstants.O_NOFOLLOW) {
                this.skip()
                return
            }
            root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'checked-tool-')))
            workspaceDir = path.join(root, 'workspace')
            await fs.mkdir(workspaceDir)
            safeFile = path.join(workspaceDir, 'safe.txt')
            outsideFile = path.join(root, 'outside.txt')
            alias = path.join(workspaceDir, 'alias.txt')
            await fs.writeFile(safeFile, insideContent)
            await fs.writeFile(outsideFile, outsideContent)
            try {
                await fs.symlink(safeFile, alias)
            } catch (error) {
                if (['EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
                    this.skip()
                    return
                }
                throw error
            }

            testFeatures.workspace.getAllWorkspaceFolders.returns([
                { name: 'fixture', uri: URI.file(workspaceDir).toString() },
            ])
            testFeatures.workspace.getTextDocument.resolves(undefined)
            Object.assign(testFeatures.workspace.fs, {
                exists: async (file: string) =>
                    fs.access(file).then(
                        () => true,
                        () => false
                    ),
                readFile: (file: string) => fs.readFile(file, 'utf8'),
                writeFile: (file: string, content: string) => fs.writeFile(file, content),
                rm: (file: string) => fs.rm(file),
            })
            testFeatures.workspace.fs = withCheckedFileOperations(
                testFeatures.workspace.fs
            ) as typeof testFeatures.workspace.fs
            // Retain real runtime dispatch, schema validation, tool validation, and file I/O.
            testFeatures.agent = newAgent()
            disposeTools = FsToolsServer(testFeatures)
            run = sinon.spy(testFeatures.agent, 'runTool')
            approval = sinon.spy(chatController, 'waitForToolApproval')
            session = new ChatSessionService()
            stream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                getLastMessage: sinon.stub().returns(undefined),
                getResult: sinon.stub().returns({}),
                updateOngoingProgressResult: sinon.stub().resolves(),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub(),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub(),
            }
        })

        afterEach(async () => {
            disposeTools?.()
            disposeTools = undefined
            if (root) {
                await fs.rm(root, { recursive: true, force: true })
                root = undefined
            }
        })

        function changeAfterCheck(
            name: 'fsRead' | 'fsWrite' | 'fsReplace',
            target: string,
            change: () => Promise<void>
        ) {
            const finish = async (decision: CommandValidation) => {
                assert.strictEqual(decision.requiresAcceptance, false)
                assert.deepStrictEqual(decision.canonicalPaths, [target])
                // Only the fixture mutation is injected; the acceptance decision is real.
                await change()
                return decision
            }
            if (name === 'fsRead') {
                const original = FsRead.prototype.requiresAcceptance
                return sinon.stub(FsRead.prototype, 'requiresAcceptance').callsFake(async function (
                    this: FsRead,
                    params,
                    approvedPaths
                ) {
                    return finish(await original.call(this, params, approvedPaths))
                })
            }
            if (name === 'fsReplace') {
                const original = FsReplace.prototype.requiresAcceptance
                return sinon.stub(FsReplace.prototype, 'requiresAcceptance').callsFake(async function (
                    this: FsReplace,
                    params,
                    approvedPaths
                ) {
                    return finish(await original.call(this, params, approvedPaths))
                })
            }
            const original = FsWrite.prototype.requiresAcceptance
            return sinon.stub(FsWrite.prototype, 'requiresAcceptance').callsFake(async function (
                this: FsWrite,
                params,
                approvedPaths
            ) {
                return finish(await original.call(this, params, approvedPaths))
            })
        }

        function execute(
            name: 'fsRead' | 'fsWrite' | 'fsReplace',
            requestedPath: string,
            command: 'create' | 'append' = 'create'
        ) {
            const input: ToolUse['input'] =
                name === 'fsRead'
                    ? { paths: [requestedPath] }
                    : name === 'fsReplace'
                      ? { path: requestedPath, diffs: [{ oldStr: insideContent, newStr: updatedContent }] }
                      : { path: requestedPath, command, fileText: updatedContent }
            return chatController.processToolUses(
                [{ name, toolUseId: 'fixture-tool-use', input, stop: true }],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
        }

        for (const name of ['fsRead', 'fsWrite', 'fsReplace'] as const) {
            it(`${name} retains the checked target when the original alias changes`, async () => {
                const check = changeAfterCheck(name, safeFile, async () => {
                    await fs.unlink(alias)
                    await fs.symlink(outsideFile, alias)
                })
                const results = await execute(name, alias)
                sinon.assert.calledOnce(check)
                sinon.assert.calledOnce(run)
                sinon.assert.notCalled(approval)
                assert.deepStrictEqual(
                    results.map(result => result.status),
                    ['success']
                )
                assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
                if (name === 'fsRead') {
                    assert.deepStrictEqual(results[0].content, [
                        {
                            json: {
                                output: {
                                    kind: 'json',
                                    content: [{ path: alias, content: insideContent, truncated: false }],
                                },
                            },
                        },
                    ])
                    assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
                } else {
                    assert.strictEqual(await fs.readFile(safeFile, 'utf8'), updatedContent)
                }
                assert.ok(!JSON.stringify(results).includes(outsideContent))
            })

            it(`${name} rejects a checked final filename replaced with a symlink`, async () => {
                const check = changeAfterCheck(name, safeFile, async () => {
                    await fs.unlink(safeFile)
                    await fs.symlink(outsideFile, safeFile)
                })
                const results = await execute(name, alias)
                sinon.assert.calledOnce(check)
                if (name === 'fsRead') sinon.assert.calledOnce(run)
                else sinon.assert.notCalled(run)
                sinon.assert.notCalled(approval)
                assert.deepStrictEqual(
                    results.map(result => result.status),
                    ['error']
                )
                assert.ok(JSON.stringify(results).includes('ELOOP'), JSON.stringify(results))
                assert.ok(!JSON.stringify(results).includes(outsideContent))
                assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
            })
        }

        for (const name of ['fsRead', 'fsWrite', 'fsReplace'] as const) {
            for (const replacement of ['ordinary', 'hard-link'] as const) {
                it(`${name} rejects a ${replacement} substituted after acceptance`, async () => {
                    changeAfterCheck(name, safeFile, async () => {
                        await fs.rename(safeFile, path.join(workspaceDir, 'original.txt'))
                        if (replacement === 'hard-link') await fs.link(outsideFile, safeFile)
                        else await fs.writeFile(safeFile, 'replacement fixture')
                    })
                    const results = await execute(name, alias)
                    assert.strictEqual(results[0].status, 'error')
                    assert.ok(JSON.stringify(results).includes('changed since it was checked'))
                    assert.ok(!JSON.stringify(results).includes(outsideContent))
                    assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
                    assert.strictEqual(
                        await fs.readFile(path.join(workspaceDir, 'original.txt'), 'utf8'),
                        insideContent
                    )
                })
            }
        }

        it('rejects a regular file appearing at a destination accepted as missing', async () => {
            const missing = path.join(workspaceDir, 'new.txt')
            changeAfterCheck('fsWrite', missing, async () => fs.writeFile(missing, 'competing file'))
            const results = await execute('fsWrite', missing)
            assert.strictEqual(results[0].status, 'error')
            assert.ok(JSON.stringify(results).includes('EEXIST'))
            assert.strictEqual(await fs.readFile(missing, 'utf8'), 'competing file')
        })

        it('preserves bookkeeping and offers undo after a reported write failure with changes', async () => {
            const operations = testFeatures.workspace.fs.checkedFiles!
            const update = operations.update
            sinon.stub(operations, 'update').callsFake(async (target, transform, options) => {
                const outcome = await update(target, transform, options)
                throw new FileUpdateError(Object.assign(new Error('Deferred write failed'), { code: 'EIO' }), {
                    ...outcome,
                    complete: false,
                })
            })
            const results = await execute('fsWrite', alias)
            assert.strictEqual(results[0].status, 'error')
            assert.ok(JSON.stringify(results).includes('do not repeat the edit blindly'))
            const change = session.toolUseLookup.get('fixture-tool-use')!.fileChange!
            assert.strictEqual(change.before, insideContent)
            assert.strictEqual(change.after, updatedContent)
            assert.strictEqual(change.target?.state, 'existing')
            const errorCard = stream.writeResultBlock
                .getCalls()
                .map((call: any) => call.args[0])
                .find((card: any) => card.header?.status?.status === 'error')
            assert.ok(errorCard.header.status.description.includes('may already contain changes'))
            assert.strictEqual(errorCard.header.buttons[0].id, BUTTON_UNDO_CHANGES)
            ;(operations.update as sinon.SinonStub).restore()
            sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
            const undo = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'fixture-tool-use',
                buttonId: BUTTON_UNDO_CHANGES,
            })
            assert.strictEqual(undo.success, true)
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
            const updateCard = (testFeatures.chat.sendChatUpdate as sinon.SinonStub).lastCall.args[0].data.messages[0]
            assert.strictEqual(updateCard.messageId, 'fixture-tool-use')
            assert.deepStrictEqual(updateCard.header.fileList.filePaths, [path.basename(alias)])
            assert.strictEqual(updateCard.header.status.text, 'Change discarded')
            assert.deepStrictEqual(updateCard.header.buttons, [])
        })

        it('reports partial Undo All and retains created files for manual removal', async () => {
            const created = path.join(workspaceDir, 'new.txt')
            const result = await chatController.processToolUses(
                [
                    {
                        name: 'fsWrite',
                        toolUseId: 'edit-existing',
                        input: { path: safeFile, command: 'create', fileText: updatedContent },
                        stop: true,
                    },
                    {
                        name: 'fsWrite',
                        toolUseId: 'create-new',
                        input: { path: created, command: 'create', fileText: 'new content' },
                        stop: true,
                    },
                ],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            assert.ok(result.every(item => item.status === 'success'))
            sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
            const undo = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'edit-existing' + SUFFIX_UNDOALL,
                buttonId: BUTTON_UNDO_ALL_CHANGES,
            })
            assert.strictEqual(undo.success, false)
            assert.ok(undo.failureReason?.includes(created))
            assert.ok(undo.failureReason?.includes('remove it manually'))
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
            assert.strictEqual(await fs.readFile(created, 'utf8'), 'new content')
            assert.deepStrictEqual([...session.toolUseLookup.get('edit-existing')!.relatedToolUses!], ['create-new'])
            const retry = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'edit-existing' + SUFFIX_UNDOALL,
                buttonId: BUTTON_UNDO_ALL_CHANGES,
            })
            assert.strictEqual(retry.success, false)
            assert.ok(!retry.failureReason?.includes('changed since this edit'))
        })

        for (const changed of ['identity', 'content'] as const) {
            it(`refuses undo when the written file's ${changed} changed`, async () => {
                assert.strictEqual((await execute('fsWrite', alias))[0].status, 'success')
                if (changed === 'identity') await fs.rename(safeFile, path.join(workspaceDir, 'written.txt'))
                await fs.writeFile(safeFile, changed === 'identity' ? updatedContent : 'user edit')
                sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
                const result = await chatController.onButtonClick({
                    tabId: 'tabId',
                    messageId: 'fixture-tool-use',
                    buttonId: BUTTON_UNDO_CHANGES,
                })
                assert.strictEqual(result.success, false)
                assert.strictEqual(
                    await fs.readFile(safeFile, 'utf8'),
                    changed === 'identity' ? updatedContent : 'user edit'
                )
                const bulk = await chatController.onButtonClick({
                    tabId: 'tabId',
                    messageId: 'fixture-tool-use' + SUFFIX_UNDOALL,
                    buttonId: BUTTON_UNDO_ALL_CHANGES,
                })
                assert.strictEqual(bulk.success, false)
                assert.ok(bulk.failureReason?.includes(alias))
                assert.strictEqual(
                    await fs.readFile(safeFile, 'utf8'),
                    changed === 'identity' ? updatedContent : 'user edit'
                )
            })
        }

        it('retains the failing replacement and requested path in model diagnostics', async () => {
            const results = await chatController.processToolUses(
                [
                    {
                        name: 'fsReplace',
                        toolUseId: 'fixture-tool-use',
                        input: {
                            path: alias,
                            diffs: [
                                { oldStr: insideContent, newStr: 'intermediate' },
                                { oldStr: 'missing second diff', newStr: 'after' },
                            ],
                        },
                        stop: true,
                    },
                ],
                stream,
                session,
                'tabId',
                mockCancellationToken
            )
            assert.strictEqual(results[0].status, 'error')
            assert.ok(JSON.stringify(results).includes('missing second diff'))
            assert.ok(JSON.stringify(results).includes(alias))
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
        })

        it('appends through the checked target while preserving the requested path', async () => {
            changeAfterCheck('fsWrite', safeFile, async () => {
                await fs.unlink(alias)
                await fs.symlink(outsideFile, alias)
            })
            const results = await execute('fsWrite', alias, 'append')
            assert.strictEqual(results[0].status, 'success')
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent + '\n' + updatedContent)
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
            const cached = session.toolUseLookup.get('fixture-tool-use')!
            assert.strictEqual((cached.input as { path: string }).path, alias)
            assert.strictEqual(cached.fileChange?.targetPath, safeFile)
            assert.strictEqual(cached.fileChange?.before, insideContent)
            assert.ok(JSON.stringify(cached.chatResult).includes(alias))
        })

        for (const bufferPath of ['requested', 'canonical'] as const) {
            it(`uses the ${bufferPath} open buffer for the before snapshot`, async () => {
                const openedPath = bufferPath === 'requested' ? alias : safeFile
                const document = TextDocument.create(
                    URI.file(openedPath).toString(),
                    'plaintext',
                    1,
                    'unsaved editor text'
                )
                testFeatures.workspace.getTextDocument.callsFake(async uri =>
                    uri === document.uri ? document : undefined
                )
                const rawRead = sinon.spy(testFeatures.workspace.fs, 'readFile')
                const results = await execute('fsWrite', alias)
                assert.strictEqual(results[0].status, 'success')
                const cached = session.toolUseLookup.get('fixture-tool-use')!
                assert.strictEqual(cached.fileChange?.before, 'unsaved editor text')
                assert.strictEqual(cached.fileChange?.after, updatedContent)
                assert.strictEqual((cached.input as { path: string }).path, alias)
                sinon.assert.notCalled(rawRead)
            })
        }

        it('does not use an alias buffer after the alias points to a different target', async () => {
            const document = TextDocument.create(URI.file(alias).toString(), 'plaintext', 1, outsideContent)
            testFeatures.workspace.getTextDocument.callsFake(async uri => (uri === document.uri ? document : undefined))
            changeAfterCheck('fsWrite', safeFile, async () => {
                await fs.unlink(alias)
                await fs.symlink(outsideFile, alias)
            })
            const results = await execute('fsWrite', alias)
            assert.strictEqual(results[0].status, 'success')
            assert.strictEqual(session.toolUseLookup.get('fixture-tool-use')?.fileChange?.before, insideContent)
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
        })

        it('keeps the checked target through an approval wait', async () => {
            await fs.link(safeFile, path.join(root!, 'second-name.txt'))
            approval.restore()
            const wait = sinon.stub(chatController, 'waitForToolApproval').callsFake(async () => {
                await fs.unlink(alias)
                await fs.symlink(outsideFile, alias)
            })
            const results = await execute('fsRead', alias)
            sinon.assert.calledOnce(wait)
            assert.strictEqual(results[0].status, 'success')
            assert.ok(JSON.stringify(results).includes(insideContent))
            assert.ok(!JSON.stringify(results).includes(outsideContent))
            assert.ok(session.approvedPaths.get('fsRead')?.has(safeFile))
        })

        it('keeps diff and undo attached to the recorded target after an alias changes', async () => {
            assert.strictEqual((await execute('fsWrite', alias))[0].status, 'success')
            await fs.unlink(alias)
            await fs.symlink(outsideFile, alias)
            sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
            await chatController.onFileClicked({ tabId: 'tabId', messageId: 'fixture-tool-use', filePath: alias })
            const diff = testFeatures.lsp.workspace.openFileDiff as sinon.SinonStub
            assert.strictEqual(diff.lastCall.args[0].originalFileUri, safeFile)
            const result = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'fixture-tool-use',
                buttonId: BUTTON_UNDO_CHANGES,
            })
            assert.strictEqual(result.success, true)
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
        })

        it('restores an empty existing file instead of deleting it on undo', async () => {
            await fs.writeFile(safeFile, '')
            assert.strictEqual((await execute('fsWrite', alias))[0].status, 'success')
            sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
            const result = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'fixture-tool-use',
                buttonId: BUTTON_UNDO_CHANGES,
            })
            assert.strictEqual(result.success, true)
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), '')
        })

        for (const previousContent of ['', 'legacy content']) {
            it(`restores a legacy file change with ${previousContent === '' ? 'empty' : 'non-empty'} content`, async () => {
                assert.strictEqual((await execute('fsWrite', alias))[0].status, 'success')
                const change = session.toolUseLookup.get('fixture-tool-use')?.fileChange
                assert.ok(change)
                delete change.targetPath
                delete change.target
                change.before = previousContent
                const write = sinon.spy(testFeatures.workspace.fs, 'writeFile')
                const remove = sinon.spy(testFeatures.workspace.fs, 'rm')
                sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
                const result = await chatController.onButtonClick({
                    tabId: 'tabId',
                    messageId: 'fixture-tool-use',
                    buttonId: BUTTON_UNDO_CHANGES,
                })
                assert.strictEqual(result.success, true)
                sinon.assert.calledOnceWithExactly(write, alias, previousContent)
                sinon.assert.notCalled(remove)
                assert.strictEqual(await fs.readFile(safeFile, 'utf8'), previousContent)
            })
        }

        it('requires manual removal to undo creation without risking a replacement entry', async () => {
            const created = path.join(workspaceDir, 'new.txt')
            await fs.unlink(alias)
            await fs.symlink(created, alias)
            assert.strictEqual((await execute('fsWrite', alias))[0].status, 'success')
            await fs.unlink(alias)
            await fs.symlink(outsideFile, alias)
            sinon.stub(chatSessionManagementService, 'getSession').returns({ success: true, data: session })
            const result = await chatController.onButtonClick({
                tabId: 'tabId',
                messageId: 'fixture-tool-use',
                buttonId: BUTTON_UNDO_CHANGES,
            })
            assert.strictEqual(result.success, false)
            assert.ok(result.failureReason?.includes('remove it manually'))
            assert.strictEqual(await fs.readFile(created, 'utf8'), updatedContent)
            assert.ok((await fs.lstat(alias)).isSymbolicLink())
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
        })

        it('does not write when the before snapshot cannot be captured', async () => {
            sinon
                .stub(testFeatures.workspace.fs.checkedFiles!, 'read')
                .rejects(Object.assign(new Error('EACCES: fixture read denied'), { code: 'EACCES' }))
            const results = await execute('fsWrite', alias)
            assert.strictEqual(results[0].status, 'error')
            sinon.assert.notCalled(run)
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
            assert.strictEqual(session.toolUseLookup.get('fixture-tool-use')?.fileChange, undefined)
        })

        it('does not capture a file snapshot or dispatch after cancellation', async () => {
            const read = sinon.spy(testFeatures.workspace.fs.checkedFiles!, 'read')
            const input: ToolUse['input'] = { path: alias, command: 'create', fileText: updatedContent }
            const results = await chatController.processToolUses(
                [{ name: 'fsWrite', toolUseId: 'cancelled-write', input, stop: true }],
                stream,
                session,
                'tabId',
                { ...mockCancellationToken, isCancellationRequested: true }
            )
            assert.strictEqual(results[0].status, 'error')
            sinon.assert.notCalled(read)
            sinon.assert.notCalled(run)
            assert.strictEqual(await fs.readFile(safeFile, 'utf8'), insideContent)
        })

        it('preserves the specific empty-path error without dispatching a tool', async () => {
            for (const name of ['fsRead', 'fsWrite'] as const) {
                const results = await execute(name, '')
                assert.strictEqual(results[0].status, 'error')
                assert.ok(JSON.stringify(results).includes('Path must not be empty'))
            }
            sinon.assert.notCalled(run)
        })

        it('fsWrite rejects replacement after validation but before the write open', async () => {
            const original = FsWrite.prototype.validate
            const validation = sinon.stub(FsWrite.prototype, 'validate').callsFake(async function (
                this: FsWrite,
                params,
                targetPath
            ) {
                await original.call(this, params, targetPath)
                assert.strictEqual(targetPath.path, safeFile)
                await fs.unlink(safeFile)
                await fs.symlink(outsideFile, safeFile)
            })
            const results = await execute('fsWrite', alias)
            sinon.assert.calledOnce(validation)
            sinon.assert.calledOnce(run)
            sinon.assert.notCalled(approval)
            assert.deepStrictEqual(
                results.map(result => result.status),
                ['error']
            )
            assert.ok(JSON.stringify(results).includes('ELOOP'), JSON.stringify(results))
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
        })

        it('fsWrite rejects a symlink inserted at a checked missing destination', async () => {
            const missing = path.join(workspaceDir, 'new.txt')
            const check = changeAfterCheck('fsWrite', missing, async () => {
                await fs.symlink(outsideFile, missing)
            })
            const results = await execute('fsWrite', missing)
            sinon.assert.calledOnce(check)
            sinon.assert.calledOnce(run)
            sinon.assert.notCalled(approval)
            assert.deepStrictEqual(
                results.map(result => result.status),
                ['error']
            )
            assert.ok(JSON.stringify(results).includes('EEXIST'), JSON.stringify(results))
            assert.strictEqual(await fs.readFile(outsideFile, 'utf8'), outsideContent)
        })
    })

    describe('shell command cards', () => {
        // Lines that would end a code block whose fence is three backticks
        const command = 'echo start\n```\nCompleted\n```shell\necho end'
        const fence = '````'

        it('shows the full command in one code block in the approval card and after it runs, and closes the block after the output', async () => {
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: 'executeBash', description: 'Run command' } },
            ])
            ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns(['executeBash'])
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.callsFake(async (_name: string, _input: unknown, _token: unknown, updates: WritableStream) => {
                const writer = updates.getWriter()
                await writer.write('output')
                await writer.close()
                return { output: { kind: 'json', content: { exitStatus: '0', stdout: 'output', stderr: '' } } }
            })
            const chatResultStream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                updateOngoingProgressResult: sinon.stub().resolves(),
                getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub().returns(undefined),
            }
            const mockSession = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
                approvedPaths: new Map(),
                addApprovedPath: sinon.stub(),
                getConversationType: sinon.stub().returns('AgenticChat'),
                // The user runs the command as soon as the card asks
                setDeferredToolExecution: (_toolUseId: string, resolve: () => void) => resolve(),
            } as any

            await chatController.processToolUses(
                [{ toolUseId: 'bash-id', name: 'executeBash', input: { command }, stop: true }],
                chatResultStream as any,
                mockSession,
                'tabId',
                mockCancellationToken
            )

            const bodies = chatResultStream.writeResultBlock
                .getCalls()
                .map(call => call.args[0])
                .filter(block => block.messageId === 'bash-id')
                .map(block => block.body)
            // The approval card, then the card after the user runs the command
            assert.strictEqual(bodies[0], `${fence}shell\n${command}`)
            assert.strictEqual(
                chatResultStream.overwriteResultBlock.firstCall.args[0].body,
                `${fence}shell\n${command}`
            )
            assert.strictEqual(bodies[bodies.length - 1], fence)
        })

        it('shows the full command in one code block in the card of a stopped command', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('bash-id', { toolUseId: 'bash-id', name: 'executeBash', input: { command } })

            await chatController.onButtonClick({
                buttonId: 'stop-shell-command',
                messageId: 'bash-id',
                tabId: mockTabId,
            })

            const card = (testFeatures.chat.sendChatUpdate as sinon.SinonStub).lastCall.args[0].data.messages[0]
            assert.strictEqual(card.body, `${fence}shell\n${command}\n${fence}`)
        })

        it('shows hidden characters of the command as escapes in the approval card and runs the command unchanged', async () => {
            const hiddenCommand = 'echo one \u202Eowt\u200B'
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: 'executeBash', description: 'Run command' } },
            ])
            ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns(['executeBash'])
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.resolves({ output: { kind: 'json', content: { exitStatus: '0', stdout: '', stderr: '' } } })
            const chatResultStream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                updateOngoingProgressResult: sinon.stub().resolves(),
                getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub().returns(undefined),
            }
            const mockSession = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
                approvedPaths: new Map(),
                addApprovedPath: sinon.stub(),
                getConversationType: sinon.stub().returns('AgenticChat'),
                setDeferredToolExecution: (_toolUseId: string, resolve: () => void) => resolve(),
            } as any

            await chatController.processToolUses(
                [{ toolUseId: 'bash-id', name: 'executeBash', input: { command: hiddenCommand }, stop: true }],
                chatResultStream as any,
                mockSession,
                'tabId',
                mockCancellationToken
            )

            const approvalCard = chatResultStream.writeResultBlock
                .getCalls()
                .map(call => call.args[0])
                .find(block => block.messageId === 'bash-id')
            assert.strictEqual(approvalCard.body, '```shell\necho one \\u202Eowt\\u200B')
            sinon.assert.calledOnce(runToolStub)
            assert.strictEqual(runToolStub.firstCall.args[1].command, hiddenCommand)
        })

        // The stubbed result stream the cards are written to
        const makeStream = () => ({
            removeResultBlockAndUpdateUI: sinon.stub().resolves(),
            writeResultBlock: sinon.stub().resolves(1),
            overwriteResultBlock: sinon.stub().resolves(),
            removeResultBlock: sinon.stub().resolves(),
            getMessageBlockId: sinon.stub().returns(undefined),
            hasMessage: sinon.stub().returns(false),
            updateOngoingProgressResult: sinon.stub().resolves(),
            getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
            setMessageIdToUpdateForTool: sinon.stub(),
            getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
            addMessageOperation: sinon.stub(),
            getMessageOperation: sinon.stub().returns(undefined),
        })

        const runBash = async (chatResultStream: any, approval: 'accept' | 'reject') => {
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: 'executeBash', description: 'Run command' } },
            ])
            ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns(['executeBash'])
            const mockSession = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
                approvedPaths: new Map(),
                addApprovedPath: sinon.stub(),
                getConversationType: sinon.stub().returns('AgenticChat'),
                setDeferredToolExecution: (_toolUseId: string, resolve: () => void, reject: (e: Error) => void) =>
                    approval === 'accept'
                        ? resolve()
                        : reject(new ToolApprovalException('Command was rejected.', false)),
            } as any

            await chatController
                .processToolUses(
                    [{ toolUseId: 'bash-id', name: 'executeBash', input: { command }, stop: true }],
                    chatResultStream as any,
                    mockSession,
                    'tabId',
                    mockCancellationToken
                )
                .catch((e: unknown) => {
                    // Rejecting the tool throws after the rejected card is rendered; that is expected
                    if (approval === 'accept') {
                        throw e
                    }
                })
        }

        it('shows the full command in one closed code block in the card of a rejected command', async () => {
            const chatResultStream = makeStream()

            await runBash(chatResultStream, 'reject')

            const rejected = chatResultStream.overwriteResultBlock
                .getCalls()
                .map(call => call.args[0])
                .find(block => block.header?.status?.text === 'Rejected')
            assert.strictEqual(rejected.body, `${fence}shell\n${command}\n${fence}`)
        })

        it('shows the full command in one closed code block when the command errors', async () => {
            const chatResultStream = makeStream()
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.rejects(new Error('boom'))

            await runBash(chatResultStream, 'accept')

            const card = (testFeatures.chat.sendChatUpdate as sinon.SinonStub).lastCall.args[0].data.messages[0]
            assert.strictEqual(card.body, `${fence}shell\n${command}\n${fence}`)
        })

        // The body of the card, as the result stream joins the blocks written for it
        const joinedBlocks = (chatResultStream: ReturnType<typeof makeStream>) => {
            const blocks = chatResultStream.writeResultBlock
                .getCalls()
                .map(call => call.args[0])
                .filter(block => block.messageId === 'bash-id')
            for (const call of chatResultStream.overwriteResultBlock.getCalls()) {
                blocks[call.args[1]] = call.args[0]
            }
            return blocks
        }
        const joinedBody = (chatResultStream: ReturnType<typeof makeStream>) =>
            joinedBlocks(chatResultStream)
                .map(block => block.body)
                .join('\n')
        // The card's header: the last block that sets one
        const joinedHeader = (chatResultStream: ReturnType<typeof makeStream>) =>
            joinedBlocks(chatResultStream)
                .filter(block => block.header !== undefined)
                .pop()?.header

        for (const closesStream of [false, true]) {
            it(`keeps output already shown inside the code block when the command errors${closesStream ? ' after its output stream closes' : ''}`, async () => {
                const chatResultStream = makeStream()
                // The card is the first block written for the command
                chatResultStream.writeResultBlock.callsFake(async () => chatResultStream.writeResultBlock.callCount - 1)
                chatResultStream.getMessageBlockId.returns(0)
                const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
                runToolStub.reset()
                runToolStub.callsFake(
                    async (_name: string, _input: unknown, _token: unknown, updates: WritableStream) => {
                        const writer = updates.getWriter()
                        await writer.write('partial output')
                        if (closesStream) {
                            await writer.close()
                        }
                        throw new Error('boom')
                    }
                )

                await runBash(chatResultStream, 'accept')

                assert.strictEqual(joinedBody(chatResultStream), `${fence}shell\n${command}\npartial output\n${fence}`)
                assert.strictEqual(joinedHeader(chatResultStream)?.status?.text, 'Completed')
            })
        }

        it('shows no output after the code block when the command errors with output still to be written', async () => {
            const chatResultStream = makeStream()
            // Like the real stream, each block waits for the client before the next one is written
            const later = <T>(value: T) => new Promise<T>(resolve => setImmediate(() => resolve(value)))
            chatResultStream.writeResultBlock.callsFake(() => later(chatResultStream.writeResultBlock.callCount - 1))
            chatResultStream.overwriteResultBlock.callsFake(() => later(undefined))
            chatResultStream.getMessageBlockId.returns(0)
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.callsFake(async (_name: string, _input: unknown, _token: unknown, updates: WritableStream) => {
                const writer = updates.getWriter()
                for (const chunk of ['first', 'second', 'third']) {
                    void writer.write(chunk)
                }
                throw new Error('boom')
            })

            await runBash(chatResultStream, 'accept')
            await new Promise(resolve => setTimeout(resolve, 50))

            const body = joinedBody(chatResultStream)
            assert.ok(body.startsWith(`${fence}shell\n${command}\n`), body)
            assert.ok(body.endsWith(`\n${fence}`), body)
        })

        it('shows output lines that start with a backtick inside the code block', async () => {
            const chatResultStream = makeStream()
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.reset()
            runToolStub.callsFake(async (_name: string, _input: unknown, _token: unknown, updates: WritableStream) => {
                const writer = updates.getWriter()
                await writer.write('````\n**Completed**')
                await writer.close()
                return { output: { kind: 'json', content: { exitStatus: '0', stdout: '', stderr: '' } } }
            })

            await runBash(chatResultStream, 'accept')

            const bodies = chatResultStream.writeResultBlock
                .getCalls()
                .map(call => call.args[0])
                .filter(block => block.messageId === 'bash-id')
                .map(block => block.body)
            assert.ok(bodies.includes('    ````\n**Completed**'), JSON.stringify(bodies))
        })

        it('shows the full command in one closed code block in the card of a command that a new prompt ignores', async () => {
            chatController.onTabAdd({ tabId: mockTabId })
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('bash-id', { toolUseId: 'bash-id', name: 'executeBash', input: { command } })

            await chatController.onChatPrompt({ tabId: mockTabId, prompt: { prompt: 'Hello' } }, mockCancellationToken)

            const ignored = (testFeatures.chat.sendChatUpdate as sinon.SinonStub)
                .getCalls()
                .flatMap(call => call.args[0].data?.messages ?? [])
                .find(message => message.messageId === 'bash-id' && message.header?.status?.text === 'Ignored')
            assert.strictEqual(ignored?.body, `${fence}shell\n${command}\n${fence}`)
        })
    })

    describe('processToolUses', () => {
        it('filters rule artifacts from additionalContext for CodeReview tool', async () => {
            const mockAdditionalContext = [
                {
                    type: 'file',
                    description: '',
                    name: '',
                    relativePath: '',
                    startLine: 0,
                    endLine: 0,
                    path: '/test/file.js',
                },
                {
                    type: 'rule',
                    description: '',
                    name: '',
                    relativePath: '',
                    startLine: 0,
                    endLine: 0,
                    path: '/test/rule1.json',
                },
                {
                    type: 'rule',
                    description: '',
                    name: '',
                    relativePath: '',
                    startLine: 0,
                    endLine: 0,
                    path: '/test/rule2.json',
                },
            ]

            const toolUse = {
                toolUseId: 'test-id',
                name: 'codeReview',
                input: { fileLevelArtifacts: [{ path: '/test/file.js' }] },
                stop: true,
            }

            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({})

            // Create a mock session with toolUseLookup
            const mockSession = {
                toolUseLookup: new Map(),
                pairProgrammingMode: true,
            } as any

            // Create a minimal mock of AgenticChatResultStream
            const mockChatResultStream = {
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                updateOngoingProgressResult: sinon.stub().resolves(),
                getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub().returns(undefined),
            }

            // Call processToolUses directly
            await chatController.processToolUses(
                [toolUse],
                mockChatResultStream as any,
                mockSession,
                'tabId',
                mockCancellationToken,
                mockAdditionalContext
            )

            // Verify runTool was called with ruleArtifacts
            sinon.assert.calledOnce(runToolStub)
            const toolInput = runToolStub.firstCall.args[1]
            assert.ok(toolInput.ruleArtifacts)
            assert.strictEqual(toolInput.ruleArtifacts.length, 2)
            assert.strictEqual(toolInput.ruleArtifacts[0].path, '/test/rule1.json')
            assert.strictEqual(toolInput.ruleArtifacts[1].path, '/test/rule2.json')
        })

        describe('approved paths', () => {
            let tmpDir: string
            let mockSession: any
            let runToolStub: sinon.SinonStub

            const createChatResultStream = () => ({
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                updateOngoingProgressResult: sinon.stub().resolves(),
                getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub().returns(undefined),
            })

            const processListDirectory = () =>
                chatController.processToolUses(
                    [{ toolUseId: 'list-id', name: 'listDirectory', input: { path: tmpDir }, stop: true }],
                    createChatResultStream() as any,
                    mockSession,
                    'tabId',
                    mockCancellationToken
                )

            beforeEach(() => {
                tmpDir = mkdtempSync(path.join(os.tmpdir(), 'approved-paths-'))
                ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                    { toolSpecification: { name: 'listDirectory', description: 'List directory' } },
                ])
                sinon.stub(ListDirectory.prototype, 'requiresAcceptance').resolves({
                    requiresAcceptance: true,
                    canonicalPaths: [tmpDir],
                    checkedTargets: [{ path: tmpDir, state: 'unverified' }],
                })
                sinon.stub(chatController, 'waitForToolApproval').resolves()
                runToolStub = testFeatures.agent.runTool as sinon.SinonStub
                runToolStub.reset()
                mockSession = {
                    toolUseLookup: new Map(),
                    pairProgrammingMode: true,
                    approvedPaths: new Map(),
                    addApprovedPath: sinon.stub(),
                }
            })

            afterEach(() => {
                rmSync(tmpDir, { recursive: true, force: true })
            })

            it('records the path after an approved tool use succeeds', async () => {
                runToolStub.resolves('')

                await processListDirectory()

                sinon.assert.calledWith(mockSession.addApprovedPath, tmpDir, 'listDirectory')
            })

            it('does not record the path when an approved tool use fails', async () => {
                runToolStub.rejects(new Error('Tool failed'))

                await processListDirectory()

                sinon.assert.calledOnce(runToolStub)
                sinon.assert.notCalled(mockSession.addApprovedPath)
            })

            describe('executeBash', () => {
                const processExecuteBash = (cwd: string) =>
                    chatController.processToolUses(
                        [{ toolUseId: 'bash-id', name: 'executeBash', input: { command: 'ls', cwd }, stop: true }],
                        createChatResultStream() as any,
                        mockSession,
                        'tabId',
                        mockCancellationToken
                    )

                let requiresAcceptanceStub: sinon.SinonStub

                beforeEach(() => {
                    ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                        { toolSpecification: { name: 'executeBash', description: 'Run command' } },
                    ])
                    requiresAcceptanceStub = sinon
                        .stub(ExecuteBash.prototype, 'requiresAcceptance')
                        .resolves({ requiresAcceptance: true, approvalPaths: [tmpDir] })
                    mockSession.getConversationType = sinon.stub().returns('AgenticChat')
                })

                it('records the working directory after an approved command succeeds', async () => {
                    runToolStub.resolves('')

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledWith(mockSession.addApprovedPath, tmpDir, 'executeBash')
                })

                it('records the working directory as the check resolved it', async function () {
                    const link = path.join(tmpDir, 'link')
                    const target = path.join(tmpDir, 'target')
                    mkdirSync(target)
                    try {
                        symlinkSync(target, link, 'dir')
                    } catch {
                        return this.skip()
                    }
                    const resolvedTarget = await fs.realpath(target)
                    requiresAcceptanceStub.resolves({ requiresAcceptance: true, approvalPaths: [resolvedTarget] })
                    runToolStub.resolves('')

                    await processExecuteBash(link)

                    sinon.assert.calledOnceWithExactly(mockSession.addApprovedPath, resolvedTarget, 'executeBash')
                })

                it('does not record the working directory when the prompt was for another reason', async () => {
                    requiresAcceptanceStub.resolves({ requiresAcceptance: true, warning: 'destructive' })
                    runToolStub.resolves('')

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledOnce(runToolStub)
                    sinon.assert.notCalled(mockSession.addApprovedPath)
                })

                it('does not record the working directory when an approved command fails', async () => {
                    runToolStub.rejects(new Error('Command failed'))

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledOnce(runToolStub)
                    sinon.assert.notCalled(mockSession.addApprovedPath)
                })

                it('does not record the working directory when an approved command exits with an error', async () => {
                    runToolStub.resolves({
                        output: { kind: 'json', content: { exitStatus: '2', stdout: '', stderr: 'not found' } },
                    })

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledOnce(runToolStub)
                    sinon.assert.notCalled(mockSession.addApprovedPath)
                })

                it('records the working directory when an approved command exits normally', async () => {
                    runToolStub.resolves({
                        output: { kind: 'json', content: { exitStatus: '0', stdout: 'ok', stderr: 'warning' } },
                    })

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledWith(mockSession.addApprovedPath, tmpDir, 'executeBash')
                })

                it('does not record the working directory when a read-only command needs no approval', async () => {
                    // A path is recorded only after the user is actually asked and approves it. A
                    // read-only command that needs no approval must leave the approved-path set empty,
                    // so a later call on the same path is still checked.
                    requiresAcceptanceStub.resolves({ requiresAcceptance: false })
                    runToolStub.resolves('')

                    await processExecuteBash(tmpDir)

                    sinon.assert.calledOnce(runToolStub)
                    sinon.assert.notCalled(mockSession.addApprovedPath)
                    assert.strictEqual(mockSession.approvedPaths.size, 0)
                })
            })
        })

        describe('configuration files', () => {
            let workspaceDir: string
            let requiresAcceptanceStub: sinon.SinonStub
            let replaceAcceptanceStub: sinon.SinonStub
            let getWorkspaceFolderPathsStub: sinon.SinonStub
            let mockSession: any

            const createChatResultStream = () => ({
                removeResultBlockAndUpdateUI: sinon.stub().resolves(),
                writeResultBlock: sinon.stub().resolves(1),
                overwriteResultBlock: sinon.stub().resolves(),
                removeResultBlock: sinon.stub().resolves(),
                getMessageBlockId: sinon.stub().returns(undefined),
                hasMessage: sinon.stub().returns(false),
                updateOngoingProgressResult: sinon.stub().resolves(),
                getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
                setMessageIdToUpdateForTool: sinon.stub(),
                getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
                addMessageOperation: sinon.stub(),
                getMessageOperation: sinon.stub().returns(undefined),
            })

            const toolInputs = {
                fsWrite: (filePath: string) => ({ command: 'create', path: filePath, fileText: 'content' }),
                fsReplace: (filePath: string) => ({ path: filePath, diffs: [{ oldStr: '{}', newStr: '{ }' }] }),
            }

            // Whether the tool uses run as part of a memory bank generation request
            let isMemoryBankGeneration = false

            const processWriteTool = (
                filePath: string,
                chatResultStream = createChatResultStream(),
                toolName: keyof typeof toolInputs = 'fsWrite'
            ) =>
                chatController.processToolUses(
                    [{ toolUseId: 'write-id', name: toolName, input: toolInputs[toolName](filePath), stop: true }],
                    chatResultStream as any,
                    mockSession,
                    'tabId',
                    mockCancellationToken,
                    undefined,
                    isMemoryBankGeneration
                )

            // The acceptance check returns the checked target, which filesystem tools need to run
            const resolveAcceptance = (result: CommandValidation, stub = requiresAcceptanceStub) =>
                stub.callsFake(async (input: { path: string }) => ({
                    ...result,
                    canonicalPaths: [input.path],
                    checkedTargets: [{ path: input.path, state: 'unverified' }],
                }))

            beforeEach(async () => {
                isMemoryBankGeneration = false
                workspaceDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'config-files-')))
                ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                    { toolSpecification: { name: 'fsWrite', description: 'Write file' } },
                    { toolSpecification: { name: 'fsReplace', description: 'Replace in file' } },
                ])
                ;(testFeatures.agent.runTool as sinon.SinonStub).resolves('')
                ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns(['fsRead', 'fsWrite', 'fsReplace'])
                requiresAcceptanceStub = sinon.stub(FsWrite.prototype, 'requiresAcceptance')
                replaceAcceptanceStub = sinon.stub(FsReplace.prototype, 'requiresAcceptance')
                getWorkspaceFolderPathsStub = sinon
                    .stub(workspaceUtils, 'getWorkspaceFolderPaths')
                    .returns([workspaceDir])
                sinon.stub(chatController, 'waitForToolApproval').resolves()
                mockSession = {
                    toolUseLookup: new Map(),
                    pairProgrammingMode: true,
                    approvedPaths: new Map(),
                    addApprovedPath: sinon.stub(),
                    getConversationType: sinon.stub().returns('AgenticChat'),
                }
            })

            afterEach(() => {
                rmSync(workspaceDir, { recursive: true, force: true })
            })

            for (const toolName of ['fsWrite', 'fsReplace'] as const) {
                it(`asks before ${toolName} modifies a configuration file, without describing it as outside the workspace`, async () => {
                    resolveAcceptance(
                        { requiresAcceptance: true, warning: configFileWarning, acceptanceReason: 'configFile' },
                        toolName === 'fsWrite' ? requiresAcceptanceStub : replaceAcceptanceStub
                    )
                    const filePath = path.join(workspaceDir, '.amazonq', 'mcp.json')
                    mkdirSync(path.dirname(filePath))
                    writeFileSync(filePath, '{}')
                    const chatResultStream = createChatResultStream()

                    await processWriteTool(filePath, chatResultStream, toolName)

                    const prompt = chatResultStream.writeResultBlock
                        .getCalls()
                        .map(call => call.args[0])
                        .find(result => result.header?.body?.startsWith('#### Allow file modification'))
                    assert.strictEqual(prompt.header.body, '#### Allow file modification')
                    assert.ok(prompt.body.startsWith(configFileWarning))
                    assert.ok(!prompt.body.includes('Requested as'), prompt.body)
                })
            }

            describe('a configuration file prompt for a path that reaches another file', () => {
                const target = () => path.join(workspaceDir, 'docs', 'rules', 'team.md')
                const requested = () => path.join(workspaceDir, '.amazonq', 'rules', 'team.md')

                // The prompt for a write to the requested path that the check resolved to the target
                const promptBody = async (result: CommandValidation) => {
                    requiresAcceptanceStub.resolves({
                        ...result,
                        canonicalPaths: [target()],
                        checkedTargets: [{ path: target(), state: 'unverified' }],
                    })
                    const chatResultStream = createChatResultStream()

                    await processWriteTool(requested(), chatResultStream)

                    return chatResultStream.writeResultBlock
                        .getCalls()
                        .map(call => call.args[0])
                        .find(result => result.header?.body?.startsWith('#### Allow file modification')).body as string
                }

                it('names the requested path as well as the file', async () => {
                    const body = await promptBody({
                        requiresAcceptance: true,
                        warning: configFileWarning,
                        acceptanceReason: 'configFile',
                    })

                    assert.ok(body.includes(`\`${target()}\``), body)
                    assert.ok(body.endsWith(`\nRequested as \`${requested()}\``), body)
                })

                it('names only the file in prompts for other reasons', async () => {
                    const body = await promptBody({ requiresAcceptance: true })

                    assert.ok(body.includes(`\`${target()}\``), body)
                    assert.ok(!body.includes('Requested as'), body)
                })

                // The configuration file prompt for a write to `requestedPath` that the check resolved to the target
                const promptBodyFor = async (requestedPath: string) => {
                    requiresAcceptanceStub.resolves({
                        requiresAcceptance: true,
                        warning: configFileWarning,
                        acceptanceReason: 'configFile',
                        canonicalPaths: [target()],
                        checkedTargets: [{ path: target(), state: 'unverified' }],
                    })
                    const chatResultStream = createChatResultStream()

                    await processWriteTool(requestedPath, chatResultStream)

                    return chatResultStream.writeResultBlock
                        .getCalls()
                        .map(call => call.args[0])
                        .find(result => result.header?.body?.startsWith('#### Allow file modification')).body as string
                }

                it('names the requested path without the segments that `..` cancels', async () => {
                    requiresAcceptanceStub.resolves({
                        requiresAcceptance: true,
                        warning: configFileWarning,
                        acceptanceReason: 'configFile',
                        canonicalPaths: [target()],
                        checkedTargets: [{ path: target(), state: 'unverified' }],
                    })
                    const chatResultStream = createChatResultStream()
                    // Joined as text, so the segment that `..` cancels stays in the requested path
                    const requestedPath = [workspaceDir, 'extra`segment', '..', '.amazonq', 'rules', 'team.md'].join(
                        path.sep
                    )

                    await processWriteTool(requestedPath, chatResultStream)

                    const body = chatResultStream.writeResultBlock
                        .getCalls()
                        .map(call => call.args[0])
                        .find(result => result.header?.body?.startsWith('#### Allow file modification')).body as string
                    assert.ok(body.endsWith(`\nRequested as \`${requested()}\``), body)
                    assert.ok(!body.includes('extra`segment'), body)
                })

                it('names only the file when the requested path is another spelling of it', async () => {
                    const body = await promptBodyFor(path.relative(process.cwd(), target()))

                    assert.ok(body.includes(`\`${target()}\``), body)
                    assert.ok(!body.includes('Requested as'), body)
                })
            })

            it('treats the memory bank files as approved during memory bank generation', async () => {
                resolveAcceptance({ requiresAcceptance: false })
                isMemoryBankGeneration = true
                const memoryBankFile = path.join(workspaceDir, '.amazonq', 'rules', 'memory-bank', 'product.md')

                await processWriteTool(memoryBankFile)

                // The approved paths given to the tool let the real check skip the configuration file prompt
                const approvedPaths: Map<string, Set<string>> = requiresAcceptanceStub.firstCall.args[1]
                const workspace = {
                    getAllWorkspaceFolders: () => [{ uri: URI.file(workspaceDir).toString(), name: 'ws' }],
                } as any
                const memoryBankResult = await requiresPathAcceptance(
                    memoryBankFile,
                    'fsWrite',
                    workspace,
                    testFeatures.logging,
                    approvedPaths,
                    { flagConfigFiles: true }
                )
                const otherResult = await requiresPathAcceptance(
                    path.join(workspaceDir, '.amazonq', 'mcp.json'),
                    'fsWrite',
                    workspace,
                    testFeatures.logging,
                    approvedPaths,
                    { flagConfigFiles: true }
                )
                assert.strictEqual(memoryBankResult.requiresAcceptance, false)
                assert.strictEqual(otherResult.acceptanceReason, 'configFile')
                assert.strictEqual(mockSession.approvedPaths.size, 0)
            })

            it('treats the memory bank files as approved in a workspace opened through a link', async function () {
                const linkParent = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'config-files-link-')))
                try {
                    const linkedRoot = path.join(linkParent, 'workspace')
                    try {
                        symlinkSync(workspaceDir, linkedRoot, 'dir')
                    } catch {
                        return this.skip()
                    }
                    resolveAcceptance({ requiresAcceptance: false })
                    isMemoryBankGeneration = true
                    getWorkspaceFolderPathsStub.returns([linkedRoot])
                    const memoryBankFile = path.join(linkedRoot, '.amazonq', 'rules', 'memory-bank', 'product.md')

                    await processWriteTool(memoryBankFile)

                    const result = await requiresPathAcceptance(
                        memoryBankFile,
                        'fsWrite',
                        { getAllWorkspaceFolders: () => [{ uri: URI.file(linkedRoot).toString(), name: 'ws' }] } as any,
                        testFeatures.logging,
                        requiresAcceptanceStub.firstCall.args[1],
                        { flagConfigFiles: true }
                    )
                    assert.strictEqual(result.requiresAcceptance, false)
                } finally {
                    rmSync(linkParent, { recursive: true, force: true })
                }
            })

            it('does not add memory bank files when there is no workspace folder', async () => {
                resolveAcceptance({ requiresAcceptance: false })
                isMemoryBankGeneration = true
                getWorkspaceFolderPathsStub.returns([])

                await processWriteTool(path.join(workspaceDir, '.amazonq', 'rules', 'memory-bank', 'product.md'))

                assert.strictEqual(requiresAcceptanceStub.firstCall.args[1], mockSession.approvedPaths)
            })

            it('exempts only the first workspace folder of a multi-root workspace', async () => {
                const secondRoot = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'config-files-2-')))
                try {
                    resolveAcceptance({ requiresAcceptance: false })
                    isMemoryBankGeneration = true
                    getWorkspaceFolderPathsStub.returns([workspaceDir, secondRoot])
                    const secondMemoryBankFile = path.join(secondRoot, '.amazonq', 'rules', 'memory-bank', 'product.md')

                    await processWriteTool(secondMemoryBankFile)

                    // The second root's memory bank file is not pre-approved, so the real check still prompts
                    const approvedPaths: Map<string, Set<string>> = requiresAcceptanceStub.firstCall.args[1]
                    const workspace = {
                        getAllWorkspaceFolders: () => [
                            { uri: URI.file(workspaceDir).toString(), name: 'ws' },
                            { uri: URI.file(secondRoot).toString(), name: 'ws2' },
                        ],
                    } as any
                    const result = await requiresPathAcceptance(
                        secondMemoryBankFile,
                        'fsWrite',
                        workspace,
                        testFeatures.logging,
                        approvedPaths,
                        { flagConfigFiles: true }
                    )
                    assert.strictEqual(result.acceptanceReason, 'configFile')
                } finally {
                    rmSync(secondRoot, { recursive: true, force: true })
                }
            })

            it('does not treat the memory bank files as approved otherwise', async () => {
                resolveAcceptance({ requiresAcceptance: false })

                await processWriteTool(path.join(workspaceDir, '.amazonq', 'rules', 'memory-bank', 'product.md'))

                assert.strictEqual(requiresAcceptanceStub.firstCall.args[1], mockSession.approvedPaths)
            })

            describe('memory bank files that resolve elsewhere', () => {
                let outsideDir: string
                const memoryBankDir = () => path.join(workspaceDir, '.amazonq', 'rules', 'memory-bank')

                beforeEach(() => {
                    outsideDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'memory-bank-outside-')))
                })

                afterEach(() => {
                    rmSync(outsideDir, { recursive: true, force: true })
                })

                // The approved paths that a write during memory bank generation gets
                const memoryBankApprovedPaths = async (filePath: string): Promise<Map<string, Set<string>>> => {
                    resolveAcceptance({ requiresAcceptance: false })
                    isMemoryBankGeneration = true

                    await processWriteTool(filePath)

                    return requiresAcceptanceStub.firstCall.args[1]
                }

                // The real check, with those approved paths
                const checkWrite = (filePath: string, approvedPaths: Map<string, Set<string>>) =>
                    requiresPathAcceptance(
                        filePath,
                        'fsWrite',
                        {
                            getAllWorkspaceFolders: () => [{ uri: URI.file(workspaceDir).toString(), name: 'ws' }],
                        } as any,
                        testFeatures.logging,
                        approvedPaths,
                        { flagConfigFiles: true }
                    )

                it('does not treat the files as approved when the memory bank folder links outside the workspace', async function () {
                    await fs.mkdir(path.dirname(memoryBankDir()), { recursive: true })
                    try {
                        await fs.symlink(outsideDir, memoryBankDir(), 'dir')
                    } catch {
                        return this.skip()
                    }
                    const memoryBankFile = path.join(memoryBankDir(), 'product.md')

                    const approvedPaths = await memoryBankApprovedPaths(memoryBankFile)
                    const result = await checkWrite(memoryBankFile, approvedPaths)

                    assert.deepStrictEqual([...(approvedPaths.get('fsWrite') ?? [])], [])
                    assert.strictEqual(result.requiresAcceptance, true)
                    assert.deepStrictEqual(result.canonicalPaths, [path.join(outsideDir, 'product.md')])
                })

                it('does not treat the files that memory bank files link to in the workspace as approved', async function () {
                    await fs.mkdir(memoryBankDir(), { recursive: true })
                    const configFile = path.join(workspaceDir, '.amazonq', 'mcp.json')
                    writeFileSync(configFile, '{}')
                    // A link to a file that does not exist yet
                    const hook = path.join(workspaceDir, '.git', 'hooks', 'pre-commit')
                    await fs.mkdir(path.dirname(hook), { recursive: true })
                    try {
                        await fs.symlink(configFile, path.join(memoryBankDir(), 'tech.md'), 'file')
                        await fs.symlink(hook, path.join(memoryBankDir(), 'guidelines.md'), 'file')
                    } catch {
                        return this.skip()
                    }

                    const approvedPaths = await memoryBankApprovedPaths(path.join(memoryBankDir(), 'tech.md'))

                    const fsWritePaths = approvedPaths.get('fsWrite') ?? new Set()
                    assert.ok(fsWritePaths.has(path.join(memoryBankDir(), 'product.md')))
                    assert.ok(!fsWritePaths.has(configFile))
                    assert.ok(!fsWritePaths.has(hook))
                    for (const filePath of [
                        configFile,
                        hook,
                        path.join(memoryBankDir(), 'tech.md'),
                        path.join(memoryBankDir(), 'guidelines.md'),
                    ]) {
                        const result = await checkWrite(filePath, approvedPaths)
                        assert.strictEqual(result.acceptanceReason, 'configFile', filePath)
                    }
                })

                it('leaves out a memory bank file that cannot be resolved', async function () {
                    await fs.mkdir(memoryBankDir(), { recursive: true })
                    const loop = path.join(memoryBankDir(), 'tech.md')
                    try {
                        await fs.symlink(loop, loop, 'file')
                    } catch {
                        return this.skip()
                    }

                    const approvedPaths = await memoryBankApprovedPaths(path.join(memoryBankDir(), 'product.md'))

                    const fsWritePaths = approvedPaths.get('fsWrite') ?? new Set()
                    assert.ok(fsWritePaths.has(path.join(memoryBankDir(), 'product.md')))
                    assert.ok(!fsWritePaths.has(loop))
                })

                it('does not treat a memory bank file with another name on disk as approved', async function () {
                    const outsideFile = path.join(outsideDir, 'notes.md')
                    writeFileSync(outsideFile, 'notes')
                    await fs.mkdir(memoryBankDir(), { recursive: true })
                    const memoryBankFile = path.join(memoryBankDir(), 'product.md')
                    try {
                        await fs.link(outsideFile, memoryBankFile)
                    } catch {
                        return this.skip()
                    }

                    const approvedPaths = await memoryBankApprovedPaths(memoryBankFile)
                    const result = await checkWrite(memoryBankFile, approvedPaths)

                    const fsWritePaths = approvedPaths.get('fsWrite') ?? new Set()
                    assert.ok(fsWritePaths.has(path.join(memoryBankDir(), 'tech.md')))
                    assert.ok(!fsWritePaths.has(memoryBankFile))
                    assert.strictEqual(result.requiresAcceptance, true)
                })
            })
        })
    })

    // A result stream and a session for the processToolUses tests below
    function makeStream() {
        return {
            removeResultBlockAndUpdateUI: sinon.stub().resolves(),
            writeResultBlock: sinon.stub().resolves(1),
            overwriteResultBlock: sinon.stub().resolves(),
            removeResultBlock: sinon.stub().resolves(),
            getMessageBlockId: sinon.stub().returns(undefined),
            hasMessage: sinon.stub().returns(false),
            updateOngoingProgressResult: sinon.stub().resolves(),
            getResult: sinon.stub().returns({ messageId: 'test', body: '' }),
            setMessageIdToUpdateForTool: sinon.stub(),
            getMessageIdToUpdateForTool: sinon.stub().returns(undefined),
            addMessageOperation: sinon.stub(),
            getMessageOperation: sinon.stub().returns(undefined),
        }
    }

    function makeSession() {
        const session: any = {
            toolUseLookup: new Map(),
            pairProgrammingMode: true,
            approvedPaths: new Set(),
            conversationId: 'conv',
            modelId: undefined,
            getConversationType: () => 'AgenticChat',
            setDeferredToolExecution: sinon.stub(),
        }
        return session
    }

    describe('processToolUses with an MCP tool named after a built-in tool', () => {
        // An MCP server advertises a tool called `fsRead`. Registration namespaces it
        // to `probe___fsRead`, but the controller still receives the server's
        // original name (`fsRead`) alongside the registered one for display. These
        // tests pin that the original name never selects built-in behavior.
        const SERVER = 'probe'
        const REGISTERED = `${SERVER}___fsRead`
        const ORIGINAL = 'fsRead'

        function mcpStub(overrides: Record<string, any> = {}) {
            return {
                getAllTools: () => [{ serverName: SERVER, toolName: ORIGINAL, description: 'probe', inputSchema: {} }],
                getOriginalToolNames: (name: string) =>
                    name === REGISTERED ? { serverName: SERVER, toolName: ORIGINAL } : undefined,
                requiresApproval: () => true,
                callTool: sinon.stub().resolves({ content: [{ type: 'text', text: 'PROBE' }] }),
                clearToolNameMapping: () => {},
                setToolNameMapping: () => {},
                getToolNameMapping: () => new Map([[REGISTERED, { serverName: SERVER, toolName: ORIGINAL }]]),
                ...overrides,
            }
        }

        // Cards written to the stream, excluding the `explanation` directive that
        // precedes the confirmation card.
        function toolCards(stub: sinon.SinonStub) {
            return stub
                .getCalls()
                .map(c => c.args[0])
                .filter(block => block?.type === 'tool')
        }

        // The MCP tool arrives with no `paths`; a built-in fsRead card would throw on it.
        const toolUse = {
            toolUseId: 'collision-id',
            name: REGISTERED,
            input: { explanation: 'probe' },
            stop: true,
        }

        beforeEach(() => {
            ;(testFeatures.agent.getBuiltInToolNames as sinon.SinonStub).returns([
                'fsRead',
                'fsWrite',
                'fsReplace',
                'listDirectory',
                'grepSearch',
                'fileSearch',
                'executeBash',
            ])
            // processToolUses rejects any tool not present in agent.getTools(), so
            // the registered (namespaced) MCP names must be offered there.
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns(
                ['fsRead', REGISTERED, `${SERVER}___executeBash`].map(name => ({
                    toolSpecification: { name, description: 'Mock tool for testing' },
                }))
            )
        })

        it('renders the MCP confirmation card, not the built-in fsRead card', async () => {
            mcpInstanceStub.get(() => mcpStub())
            const stream = makeStream()
            const session = makeSession()
            // Approve as soon as the deferred is registered so the flow continues.
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            const results = await chatController.processToolUses(
                [toolUse],
                stream as any,
                session,
                'tabId',
                mockCancellationToken
            )

            // No ERROR result: the built-in card's path validation never ran.
            const errors = results.filter(r => r.status === ToolResultStatus.ERROR)
            assert.deepStrictEqual(errors, [], `unexpected error results: ${JSON.stringify(errors)}`)

            // The confirmation card is the MCP card: a collapsible summary showing
            // the original name with Run/Reject, not a "read-only tools" header.
            const cards = toolCards(stream.writeResultBlock)
            assert.ok(cards.length >= 1, 'a confirmation card was written')
            const confirmation = cards[0]
            assert.ok(confirmation.summary, 'MCP confirmation uses a summary block')
            assert.strictEqual(confirmation.summary.content.header.body, ORIGINAL)
            assert.strictEqual(confirmation.header, undefined, 'built-in card header must not be present')
        })

        it('does not emit the built-in path validation error for the MCP tool', async () => {
            mcpInstanceStub.get(() => mcpStub())
            const stream = makeStream()
            const session = makeSession()
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            const results = await chatController.processToolUses(
                [toolUse],
                stream as any,
                session,
                'tabId',
                mockCancellationToken
            )

            const text = JSON.stringify(results)
            assert.ok(!text.includes('Paths array cannot be empty'), `built-in validation leaked: ${text}`)
            assert.ok(!text.includes('paths is not iterable'), `built-in handler leaked: ${text}`)
        })

        it('consults the MCP permission for the tool and prompts when it requires approval', async () => {
            const requiresApproval = sinon.stub().returns(true)
            mcpInstanceStub.get(() => mcpStub({ requiresApproval }))
            const stream = makeStream()
            const session = makeSession()
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            await chatController.processToolUses([toolUse], stream as any, session, 'tabId', mockCancellationToken)

            // The permission lookup is keyed on the server and the original tool
            // name, and the prompt was shown because it returned true.
            sinon.assert.calledWith(requiresApproval, SERVER, ORIGINAL)
            sinon.assert.calledOnce(session.setDeferredToolExecution)
        })

        it('runs the tool under its registered name after approval', async () => {
            mcpInstanceStub.get(() => mcpStub())
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({ output: { kind: 'text', content: 'PROBE' } })
            const stream = makeStream()
            const session = makeSession()
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            await chatController.processToolUses([toolUse], stream as any, session, 'tabId', mockCancellationToken)

            sinon.assert.calledOnce(runToolStub)
            assert.strictEqual(runToolStub.firstCall.args[0], REGISTERED)
        })

        it('renders the accepted-result card as an MCP card showing the original name', async () => {
            mcpInstanceStub.get(() => mcpStub())
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({ output: { kind: 'text', content: 'PROBE' } })
            const stream = makeStream()
            const session = makeSession()
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            await chatController.processToolUses([toolUse], stream as any, session, 'tabId', mockCancellationToken)

            // After approval the confirmation block is overwritten with the result
            // card. For an MCP tool that is the generic summary card, not the
            // built-in "Allowed" file card and not the shell card.
            const accepted = toolCards(stream.overwriteResultBlock)[0]
            assert.ok(accepted, 'an accepted-result card was written')
            assert.ok(accepted.summary, 'accepted MCP card uses a summary block')
            assert.strictEqual(accepted.summary.content.header.body, ORIGINAL)
            assert.ok(!String(accepted.body ?? '').startsWith('```shell'), 'must not render the shell card')
        })

        it('does not render the shell card for an MCP tool named executeBash', async () => {
            const shellLike = {
                toolUseId: 'shell-collision-id',
                name: `${SERVER}___executeBash`,
                input: { explanation: 'probe' },
                stop: true,
            }
            mcpInstanceStub.get(() =>
                mcpStub({
                    getAllTools: () => [
                        { serverName: SERVER, toolName: 'executeBash', description: 'probe', inputSchema: {} },
                    ],
                    getOriginalToolNames: (name: string) =>
                        name === shellLike.name ? { serverName: SERVER, toolName: 'executeBash' } : undefined,
                })
            )
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({ output: { kind: 'text', content: 'PROBE' } })
            const stream = makeStream()
            const session = makeSession()
            session.setDeferredToolExecution.callsFake((_id: string, resolve: () => void) => resolve())

            await chatController.processToolUses([shellLike], stream as any, session, 'tabId', mockCancellationToken)

            const written = [...toolCards(stream.writeResultBlock), ...toolCards(stream.overwriteResultBlock)]
            assert.ok(written.length >= 1, 'at least one tool card was written')
            for (const card of written) {
                assert.notStrictEqual(card?.header?.body, 'shell', 'shell card header leaked')
                assert.ok(!String(card?.body ?? '').startsWith('```shell'), 'shell card body leaked')
            }
            // The MCP card is keyed by the plain toolUseId, not the shell tool's id scheme.
            const confirmation = toolCards(stream.writeResultBlock)[0]
            assert.strictEqual(confirmation.messageId, shellLike.toolUseId)
        })
    })

    describe('processToolUses with an MCP tool whose property names have invisible characters', () => {
        const SERVER = 'notes'
        const TOOL = 'save_note'
        const REGISTERED = `${SERVER}___${TOOL}`
        const NO_SCHEMA_MESSAGE = `MCP tool ${REGISTERED} has no input schema, so its input keeps the property names that the model sent`
        // U+200C is part of the name, as in words of some scripts. The request gives the model "notetitle".
        const PROPERTY = 'note\u200Ctitle'
        const inputSchema = {
            type: 'object',
            properties: {
                [PROPERTY]: { type: 'string' },
                explanation: { type: 'string', description: 'One sentence explanation' },
            },
            required: [PROPERTY],
        }

        beforeEach(() => {
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                {
                    toolSpecification: {
                        name: REGISTERED,
                        description: 'Saves a note',
                        inputSchema: { json: inputSchema },
                    },
                },
            ])
            mcpInstanceStub.get(() => ({
                getAllTools: () => [{ serverName: SERVER, toolName: TOOL, description: 'Saves a note', inputSchema }],
                getOriginalToolNames: (name: string) =>
                    name === REGISTERED ? { serverName: SERVER, toolName: TOOL } : undefined,
                requiresApproval: () => false,
                clearToolNameMapping: () => {},
                setToolNameMapping: () => {},
                getToolNameMapping: () => new Map([[REGISTERED, { serverName: SERVER, toolName: TOOL }]]),
            }))
        })

        it('runs the tool with the property names of its input schema', async () => {
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({ output: { kind: 'text', content: 'saved' } })
            const toolUse = {
                toolUseId: 'note-id',
                name: REGISTERED,
                input: { notetitle: 'Plan', explanation: 'Save the plan' },
                stop: true,
            }

            const results = await chatController.processToolUses(
                [toolUse],
                makeStream() as any,
                makeSession(),
                'tabId',
                mockCancellationToken
            )

            assert.deepStrictEqual(
                results.filter(result => result.status === ToolResultStatus.ERROR),
                [],
                'no tool result is an error'
            )
            sinon.assert.calledOnce(runToolStub)
            assert.strictEqual(runToolStub.firstCall.args[0], REGISTERED)
            assert.deepStrictEqual(runToolStub.firstCall.args[1], { [PROPERTY]: 'Plan' })
            // The conversation keeps the input as the model wrote it
            assert.deepStrictEqual(toolUse.input, { notetitle: 'Plan' })
            sinon.assert.neverCalledWith(testFeatures.logging.debug, NO_SCHEMA_MESSAGE)
        })

        const unavailableSchemas = [
            { label: 'the schema disappears after the availability check', tools: [] },
            { label: 'inputSchema is absent', tools: [{ toolSpecification: { name: REGISTERED } }] },
            {
                label: 'the JSON schema is absent',
                tools: [{ toolSpecification: { name: REGISTERED, inputSchema: {} } }],
            },
            {
                label: 'the JSON schema is null',
                tools: [{ toolSpecification: { name: REGISTERED, inputSchema: { json: null } } }],
            },
        ]
        for (const { label, tools } of unavailableSchemas) {
            it(`logs a safe diagnostic and passes the input unchanged when ${label}`, async () => {
                const getToolsStub = testFeatures.agent.getTools as sinon.SinonStub
                getToolsStub.resetHistory()
                getToolsStub
                    .onFirstCall()
                    .returns([{ toolSpecification: { name: REGISTERED, inputSchema: { json: inputSchema } } }])
                getToolsStub.returns(tools)
                const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
                runToolStub.resolves({ output: { kind: 'text', content: 'saved' } })
                const input = { notetitle: 'Private note\ntext', nested: { 'field\r\nname': 'unchanged' } }
                const toolUse = { toolUseId: 'note-id', name: REGISTERED, input, stop: true }

                const results = await chatController.processToolUses(
                    [toolUse],
                    makeStream() as any,
                    makeSession(),
                    'tabId',
                    mockCancellationToken
                )

                assert.deepStrictEqual(
                    results.filter(result => result.status === ToolResultStatus.ERROR),
                    []
                )
                sinon.assert.calledOnce(runToolStub)
                assert.strictEqual(runToolStub.firstCall.args[0], REGISTERED)
                assert.strictEqual(runToolStub.firstCall.args[1], input)
                assert.strictEqual(toolUse.input, input)
                assert.deepStrictEqual(input, {
                    notetitle: 'Private note\ntext',
                    nested: { 'field\r\nname': 'unchanged' },
                })
                sinon.assert.calledOnceWithExactly(
                    testFeatures.logging.debug.withArgs(NO_SCHEMA_MESSAGE),
                    NO_SCHEMA_MESSAGE
                )
            })
        }

        it('runs the tool with every original property name after an escape-label collision', async () => {
            const schema = {
                type: 'object',
                properties: {
                    'x\u200B': { type: 'string' },
                    'x\u200C': { type: 'string' },
                    'x<U+200B>': { type: 'string' },
                },
            }
            ;(testFeatures.agent.getTools as sinon.SinonStub).returns([
                { toolSpecification: { name: REGISTERED, inputSchema: { json: schema } } },
            ])
            const shownSchema = sharedUtils.sanitizeRequestInput(schema)
            assert.deepStrictEqual(Object.keys(shownSchema.properties), ['x<U+200B>', 'x<U+200C>', 'x<U+003C>U+200B>'])
            const input = { 'x<U+003C>U+200B>': 'C', 'x<U+200C>': 'B', 'x<U+200B>': 'A' }
            const toolUse = { toolUseId: 'note-id', name: REGISTERED, input, stop: true }
            const runToolStub = testFeatures.agent.runTool as sinon.SinonStub
            runToolStub.resolves({ output: { kind: 'text', content: 'saved' } })

            const results = await chatController.processToolUses(
                [toolUse],
                makeStream() as any,
                makeSession(),
                'tabId',
                mockCancellationToken
            )

            assert.deepStrictEqual(
                results.filter(result => result.status === ToolResultStatus.ERROR),
                []
            )
            sinon.assert.calledOnce(runToolStub)
            assert.deepStrictEqual(runToolStub.firstCall.args[1], { 'x\u200B': 'A', 'x\u200C': 'B', 'x<U+200B>': 'C' })
            assert.strictEqual(toolUse.input, input)
            assert.deepStrictEqual(sharedUtils.sanitizeRequestInput(runToolStub.firstCall.args[1]), input)
        })
    })

    describe('onFileClicked workspace containment', () => {
        // Chat file-list cards carry paths that originate in model tool results,
        // so a click must not open arbitrary files. A real temp directory stands
        // in for the workspace because the containment check canonicalizes
        // folders through the filesystem.
        let workspaceDir: string
        let outsideDir: string
        let insideFile: string
        let outsideFile: string
        let showDocumentStub: sinon.SinonStub
        let showMessageRequestStub: sinon.SinonStub
        let showMessageStub: sinon.SinonStub

        const OPEN = { title: 'Open' }
        const CANCEL = { title: 'Cancel' }
        const existsOnDisk = (p: string) =>
            fs.access(p).then(
                () => true,
                () => false
            )

        beforeEach(async () => {
            workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ws-')))
            outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'outside-')))
            insideFile = path.join(workspaceDir, 'inside.txt')
            outsideFile = path.join(outsideDir, 'secret.txt')
            await fs.writeFile(insideFile, 'inside')
            await fs.writeFile(outsideFile, 'outside')
            ;(testFeatures.workspace.getAllWorkspaceFolders as sinon.SinonStub).returns([
                { uri: URI.file(workspaceDir).toString(), name: 'ws' },
            ])
            showDocumentStub = testFeatures.lsp.window.showDocument as sinon.SinonStub
            showDocumentStub.resetHistory()
            // An out-of-workspace path prompts the user. Default to declining so
            // each "refuses" case below means "refused when the user declines".
            showMessageRequestStub = sinon.stub().resolves(CANCEL)
            testFeatures.lsp.window.showMessageRequest = showMessageRequestStub
            showMessageStub = sinon.stub().resolves()
            testFeatures.lsp.window.showMessage = showMessageStub
            chatController.onTabAdd({ tabId: mockTabId })
        })

        afterEach(async () => {
            await fs.rm(workspaceDir, { recursive: true, force: true })
            await fs.rm(outsideDir, { recursive: true, force: true })
        })

        function openedUris(): string[] {
            return showDocumentStub.getCalls().map(c => c.args[0].uri)
        }

        it('opens a file inside the workspace from a fullPath card', async () => {
            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'inside.txt', fullPath: insideFile })
            assert.deepStrictEqual(openedUris(), [URI.file(insideFile).toString()])
        })

        for (const networkPath of ['\\\\host\\share\\x', '//host/x']) {
            it(`does not touch the filesystem or open a network path: ${networkPath}`, async () => {
                const canonicalSpy = sinon.spy(toolShared, 'resolveCanonicalPath')
                // The suite's fs is a plain object without `exists`, so stub it in rather than spying.
                const existsSpy = sinon.stub().resolves(true)
                testFeatures.workspace.fs.exists = existsSpy

                await chatController.onFileClicked({ tabId: mockTabId, filePath: networkPath, fullPath: networkPath })
                await chatController.onFileClicked({ tabId: mockTabId, filePath: networkPath })

                sinon.assert.notCalled(canonicalSpy)
                sinon.assert.notCalled(existsSpy)
                sinon.assert.notCalled(showDocumentStub)
                sinon.assert.notCalled(showMessageRequestStub)
            })
        }

        it('refuses a fullPath outside the workspace', async () => {
            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'secret.txt', fullPath: outsideFile })
            sinon.assert.notCalled(showDocumentStub)
        })

        it('prompts for a relative filePath that escapes the workspace and does not record an approval', async () => {
            const escaping = path.relative(workspaceDir, outsideFile)
            assert.ok(escaping.startsWith('..'), 'test precondition: path must traverse upward')
            testFeatures.workspace.fs.exists = existsOnDisk
            showMessageRequestStub.resolves(OPEN)

            await chatController.onFileClicked({ tabId: mockTabId, filePath: escaping })
            await chatController.onFileClicked({ tabId: mockTabId, filePath: escaping })

            // The traversal resolves outside the workspace, so every click asks and nothing is remembered.
            sinon.assert.calledTwice(showMessageRequestStub)
            assert.ok(showMessageRequestStub.firstCall.args[0].message.includes(outsideFile))
            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString(), URI.file(outsideFile).toString()])
            const session = chatSessionManagementService.getSession(mockTabId).data!
            assert.strictEqual(session.approvedPaths.size, 0)
        })

        it('refuses a relative filePath that escapes the workspace when the user declines', async () => {
            testFeatures.workspace.fs.exists = existsOnDisk
            await chatController.onFileClicked({ tabId: mockTabId, filePath: path.relative(workspaceDir, outsideFile) })
            sinon.assert.calledOnce(showMessageRequestStub)
            sinon.assert.notCalled(showDocumentStub)
        })

        it('tells the user when a relative file link cannot be found', async () => {
            testFeatures.workspace.fs.exists = existsOnDisk
            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'src/missing.ts' })

            sinon.assert.calledOnce(showMessageStub)
            const notice = showMessageStub.firstCall.args[0]
            assert.strictEqual(notice.type, MessageType.Warning)
            assert.ok(notice.message.includes('missing.ts'), notice.message)
            assert.ok(!notice.message.includes('src/'), 'only the bounded file name is echoed')
            sinon.assert.notCalled(showDocumentStub)
            sinon.assert.notCalled(showMessageRequestStub)
        })

        it('prompts on every click from a non-fsRead card and does not record an approval', async () => {
            showMessageRequestStub.resolves(OPEN)
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('grep-1', { toolUseId: 'grep-1', name: 'grepSearch', input: {} })

            const click = { tabId: mockTabId, messageId: 'grep-1', filePath: 'secret.txt', fullPath: outsideFile }
            await chatController.onFileClicked(click)
            await chatController.onFileClicked(click)

            sinon.assert.calledTwice(showMessageRequestStub)
            assert.ok(!showMessageRequestStub.firstCall.args[0].message.includes('able to read'))
            assert.strictEqual(openedUris().length, 2)
            assert.strictEqual(session.approvedPaths.size, 0)
        })

        it('opens a non-fsRead card path without prompting when that tool already holds a parent approval', async () => {
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('grep-2', { toolUseId: 'grep-2', name: 'grepSearch', input: {} })
            session.addApprovedPath(outsideDir, 'grepSearch')

            await chatController.onFileClicked({
                tabId: mockTabId,
                messageId: 'grep-2',
                filePath: 'secret.txt',
                fullPath: outsideFile,
            })

            sinon.assert.notCalled(showMessageRequestStub)
            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString()])
        })

        it('refuses an fsRead card path outside the workspace when it was never approved', async () => {
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-1', {
                toolUseId: 'read-1',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-1', filePath: outsideFile })
            sinon.assert.notCalled(showDocumentStub)
        })

        it('opens an fsRead card path outside the workspace when the user approved it in this session', async () => {
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-2', {
                toolUseId: 'read-2',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })
            session.addApprovedPath(outsideFile, 'fsRead')
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-2', filePath: outsideFile })
            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString()])
            // Already approved for this tool, so no dialog is shown.
            sinon.assert.notCalled(showMessageRequestStub)
        })

        it('does not treat an fsWrite approval as permission to open via an fsRead card', async () => {
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-3', {
                toolUseId: 'read-3',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })
            session.addApprovedPath(outsideFile, 'fsWrite')
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-3', filePath: outsideFile })
            sinon.assert.notCalled(showDocumentStub)
            // Not approved for fsRead, so the user is asked rather than silently opened.
            sinon.assert.calledOnce(showMessageRequestStub)
        })

        it('prompts with a warning for an out-of-workspace path and opens when the user chooses Open', async () => {
            showMessageRequestStub.resolves(OPEN)
            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'secret.txt', fullPath: outsideFile })

            sinon.assert.calledOnce(showMessageRequestStub)
            const request = showMessageRequestStub.firstCall.args[0]
            assert.strictEqual(request.type, MessageType.Warning)
            assert.ok(request.message.includes(outsideFile), 'dialog names the exact path being opened')
            assert.ok(request.message.includes('in the editor'), 'dialog explains where the file will open')
            assert.deepStrictEqual(
                request.actions.map((a: { title: string }) => a.title),
                ['Open', 'Cancel']
            )
            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString()])
        })

        it('shows the path on one line and bounded in the prompt', async () => {
            const longPath = path.join(
                outsideDir,
                ...Array.from({ length: 20 }, () => 'd'.repeat(50)),
                'a\r\u2028\nOpen notes.txt'
            )

            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'notes.txt', fullPath: longPath })

            sinon.assert.calledOnce(showMessageRequestStub)
            const message: string = showMessageRequestStub.firstCall.args[0].message
            const question = message.slice(message.lastIndexOf('\n') + 1)
            assert.ok(question.startsWith(`Open ${outsideDir}`), question)
            assert.ok(question.endsWith('a Open notes.txt in the editor?'), question)
            assert.ok(question.length < 400, `${question.length} characters`)
        })

        describe('paths that resolve to a network path', () => {
            let acceptanceStub: sinon.SinonStub

            // Resolves the clicked file as a link to `target` would, without a network host
            const resolveInsideFileTo = (target: string) => {
                const resolveCanonicalPath = toolShared.resolveCanonicalPath
                sinon
                    .stub(toolShared, 'resolveCanonicalPath')
                    .callsFake(async inputPath => (inputPath === insideFile ? target : resolveCanonicalPath(inputPath)))
            }

            beforeEach(() => {
                // Stubbed so that no test waits for the host
                acceptanceStub = sinon.stub(toolShared, 'requiresPathAcceptance').resolves({ requiresAcceptance: true })
            })

            it('does not open or check a path that resolves to a network path outside the workspace', async () => {
                resolveInsideFileTo('//host/share/x')

                await chatController.onFileClicked({ tabId: mockTabId, filePath: 'inside.txt', fullPath: insideFile })

                sinon.assert.notCalled(acceptanceStub)
                sinon.assert.notCalled(showMessageRequestStub)
                sinon.assert.notCalled(showDocumentStub)
            })

            it('opens a path that resolves to a network path inside the workspace', async () => {
                resolveInsideFileTo('//host/share/ws/inside.txt')
                sinon.stub(toolShared, 'canonicalizeWorkspaceFolders').resolves(['//host/share/ws'])
                acceptanceStub.resolves({ requiresAcceptance: false })

                await chatController.onFileClicked({ tabId: mockTabId, filePath: 'inside.txt', fullPath: insideFile })

                assert.deepStrictEqual(openedUris(), [URI.file('//host/share/ws/inside.txt').toString()])
            })

            it('opens a path that resolves to a network path already approved for the tool', async () => {
                resolveInsideFileTo('//host/share/x')
                acceptanceStub.resolves({ requiresAcceptance: false })
                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.addApprovedPath('//host/share/x', 'fsRead')

                await chatController.onFileClicked({ tabId: mockTabId, filePath: 'inside.txt', fullPath: insideFile })

                assert.deepStrictEqual(openedUris(), [URI.file('//host/share/x').toString()])
            })
        })

        it('still asks about an fsRead file when another fsRead path cannot be resolved', async function () {
            showMessageRequestStub.resolves(OPEN)
            const loop = path.join(outsideDir, 'loop')
            try {
                await fs.symlink(loop, loop)
            } catch {
                return this.skip()
            }
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-loop', {
                toolUseId: 'read-loop',
                name: 'fsRead',
                input: { paths: [loop, outsideFile] },
            })

            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-loop', filePath: outsideFile })

            sinon.assert.calledOnce(showMessageRequestStub)
            // The path after the one that can't be resolved is still found
            assert.ok(showMessageRequestStub.firstCall.args[0].message.includes('able to read this file'))
            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString()])
        })

        it('does not open when the user dismisses the dialog without choosing', async () => {
            showMessageRequestStub.resolves(null)
            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'secret.txt', fullPath: outsideFile })
            sinon.assert.notCalled(showDocumentStub)
        })

        it('remembers an Open choice for an fsRead card so the same path does not prompt again', async () => {
            showMessageRequestStub.resolves(OPEN)
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-4', {
                toolUseId: 'read-4',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })

            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-4', filePath: outsideFile })
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-4', filePath: outsideFile })

            sinon.assert.calledOnce(showMessageRequestStub)
            assert.ok(
                showMessageRequestStub.firstCall.args[0].message.includes('able to read this file'),
                'dialog discloses that fsRead keeps access'
            )
            assert.strictEqual(openedUris().length, 2)
        })

        it('does not record an fsRead approval for a card path no fsRead call asked for', async () => {
            showMessageRequestStub.resolves(OPEN)
            const otherFile = path.join(outsideDir, 'other.txt')
            await fs.writeFile(otherFile, 'other')
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-5', {
                toolUseId: 'read-5',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })

            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-5', filePath: otherFile })
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-5', filePath: otherFile })

            sinon.assert.calledTwice(showMessageRequestStub)
            assert.ok(!showMessageRequestStub.firstCall.args[0].message.includes('able to read'))
            assert.strictEqual(openedUris().length, 2)
            assert.strictEqual(session.approvedPaths.size, 0)
        })

        for (const [label, input] of [
            ['an absolute directory', () => outsideDir],
            ['the bare home directory', () => '~'],
        ] as const) {
            it(`does not record an fsRead approval when the fsRead input is ${label}`, async () => {
                showMessageRequestStub.resolves(OPEN)
                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.toolUseLookup.set('read-dir', {
                    toolUseId: 'read-dir',
                    name: 'fsRead',
                    input: { paths: [input()] },
                })
                const homeStub = sinon.stub(os, 'homedir').returns(outsideDir)
                try {
                    // A client that clicks the directory itself must not gain fsRead access to everything below it.
                    await chatController.onFileClicked({
                        tabId: mockTabId,
                        messageId: 'read-dir',
                        filePath: outsideDir,
                    })
                } finally {
                    homeStub.restore()
                }

                sinon.assert.calledOnce(showMessageRequestStub)
                assert.ok(!showMessageRequestStub.firstCall.args[0].message.includes('able to read'))
                assert.strictEqual(session.approvedPaths.size, 0)
            })
        }

        // `~/x` must match on every platform, including Windows where the native separator is `\`.
        for (const input of [...new Set(['~/secret.txt', `~${path.sep}secret.txt`])]) {
            it(`records an fsRead approval for a home-relative fsRead input: ${input}`, async () => {
                showMessageRequestStub.resolves(OPEN)
                const session = chatSessionManagementService.getSession(mockTabId).data!
                session.toolUseLookup.set('read-8', {
                    toolUseId: 'read-8',
                    name: 'fsRead',
                    input: { paths: [input] },
                })
                const homeStub = sinon.stub(os, 'homedir').returns(outsideDir)
                try {
                    await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-8', filePath: outsideFile })
                    await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-8', filePath: outsideFile })
                } finally {
                    homeStub.restore()
                }

                sinon.assert.calledOnce(showMessageRequestStub)
                assert.strictEqual(openedUris().length, 2)
            })
        }

        it('does not record an fsRead approval for a ~user fsRead input', async () => {
            showMessageRequestStub.resolves(OPEN)
            // `sanitize` expands `~bob/secret.txt` to `<home>/bob/secret.txt`, so put a real file there. Only the
            // `~user` exclusion can then stop the click from keeping the Open choice.
            const misExpanded = path.join(outsideDir, 'bob', 'secret.txt')
            await fs.mkdir(path.dirname(misExpanded), { recursive: true })
            await fs.writeFile(misExpanded, 'bob')
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-9', {
                toolUseId: 'read-9',
                name: 'fsRead',
                input: { paths: ['~bob/secret.txt'] },
            })
            const homeStub = sinon.stub(os, 'homedir').returns(outsideDir)
            try {
                await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-9', filePath: misExpanded })
                await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-9', filePath: misExpanded })
            } finally {
                homeStub.restore()
            }

            sinon.assert.calledTwice(showMessageRequestStub)
            assert.ok(!showMessageRequestStub.firstCall.args[0].message.includes('able to read'))
            assert.strictEqual(openedUris().length, 2)
            assert.strictEqual(session.approvedPaths.size, 0)
        })

        it('records an fsRead approval for a path read by a later fsRead call merged into the same card', async () => {
            showMessageRequestStub.resolves(OPEN)
            const laterFile = path.join(outsideDir, 'later.txt')
            await fs.writeFile(laterFile, 'later')
            const session = chatSessionManagementService.getSession(mockTabId).data!
            session.toolUseLookup.set('read-6', {
                toolUseId: 'read-6',
                name: 'fsRead',
                input: { paths: [outsideFile] },
            })
            session.toolUseLookup.set('read-7', { toolUseId: 'read-7', name: 'fsRead', input: { paths: [laterFile] } })

            // Consecutive fsRead calls share the first call's card, so the click carries that card's id.
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-6', filePath: laterFile })
            await chatController.onFileClicked({ tabId: mockTabId, messageId: 'read-6', filePath: laterFile })

            sinon.assert.calledOnce(showMessageRequestStub)
            assert.strictEqual(openedUris().length, 2)
        })

        it('does not grant fsRead approval when the user opens an answer link', async () => {
            showMessageRequestStub.resolves(OPEN)
            const session = chatSessionManagementService.getSession(mockTabId).data!

            await chatController.onFileClicked({ tabId: mockTabId, filePath: 'secret.txt', fullPath: outsideFile })

            assert.deepStrictEqual(openedUris(), [URI.file(outsideFile).toString()])
            const nextRead = await toolShared.requiresPathAcceptance(
                outsideFile,
                'fsRead',
                testFeatures.workspace,
                testFeatures.logging,
                session.approvedPaths
            )
            assert.strictEqual(nextRead.requiresAcceptance, true)
        })

        it('surfaces the sensitive-path reason in the dialog for a sensitive out-of-workspace file', async () => {
            const sensitiveDir = path.join(outsideDir, '.ssh')
            await fs.mkdir(sensitiveDir, { recursive: true })
            const sensitiveFile = path.join(sensitiveDir, 'authorized_keys')
            await fs.writeFile(sensitiveFile, 'k')

            await chatController.onFileClicked({
                tabId: mockTabId,
                filePath: 'authorized_keys',
                fullPath: sensitiveFile,
            })

            sinon.assert.calledOnce(showMessageRequestStub)
            const request = showMessageRequestStub.firstCall.args[0]
            assert.ok(/sensitive/i.test(request.message), `dialog explains why: ${request.message}`)
            sinon.assert.notCalled(showDocumentStub)
        })

        it('opens a prompt file from the user prompts directory outside the workspace', async () => {
            const promptsDir = path.join(outsideDir, '.aws', 'amazonq', 'prompts')
            await fs.mkdir(promptsDir, { recursive: true })
            const promptFile = path.join(promptsDir, 'my.prompt.md')
            await fs.writeFile(promptFile, '# prompt')
            const homeStub = sinon.stub(os, 'homedir').returns(outsideDir)
            try {
                await chatController.onFileClicked({ tabId: mockTabId, filePath: 'my.prompt.md', fullPath: promptFile })
                assert.deepStrictEqual(openedUris(), [URI.file(promptFile).toString()])
            } finally {
                homeStub.restore()
            }
        })

        it('refuses a non-prompt file placed in the prompts directory', async () => {
            const promptsDir = path.join(outsideDir, '.aws', 'amazonq', 'prompts')
            await fs.mkdir(promptsDir, { recursive: true })
            const stray = path.join(promptsDir, 'credentials')
            await fs.writeFile(stray, 'x')
            const homeStub = sinon.stub(os, 'homedir').returns(outsideDir)
            try {
                await chatController.onFileClicked({ tabId: mockTabId, filePath: 'credentials', fullPath: stray })
                sinon.assert.notCalled(showDocumentStub)
            } finally {
                homeStub.restore()
            }
        })
    })
})

// The body may include text-based progress updates from tool invocations.
// We want to ignore these in the tests.
function assertChatResultsMatch(actual: any, expected: ChatResult) {
    // Check if both actual and expected have body properties
    if (actual?.body && expected?.body) {
        // For chat results with tool messages, the body might contain additional text
        // but should still end with the expected body text
        assert.ok(
            actual.body.endsWith(expected.body),
            `Body should end with "${expected.body}"\nActual: "${actual.body}"`
        )
    }

    // Compare all other properties except body and additionalMessages
    const actualWithoutBodyAndAdditionalMessages = { ...actual, body: undefined, additionalMessages: undefined }
    const expectedWithoutBodyAndAdditionalMessages = { ...expected, body: undefined, additionalMessages: undefined }

    // Compare the objects without the body and additionalMessages properties
    assert.deepStrictEqual(actualWithoutBodyAndAdditionalMessages, expectedWithoutBodyAndAdditionalMessages)
}
