import { afterEach } from 'mocha'
import * as sinon from 'sinon'
import { assert } from 'sinon'
import {
    createMynahUi,
    InboundChatApi,
    handleChatPrompt,
    DEFAULT_HELP_PROMPT,
    handlePromptInputChange,
    uiComponentsTexts,
} from './mynahUi'
import { Messager, OutboundChatApi } from './messager'
import { TabFactory } from './tabs/tabFactory'
import { ChatItemType, MynahUI, NotificationType } from '@aws/mynah-ui'
import { ChatClientAdapter } from '../contracts/chatClientAdapter'
import { ChatMessage, ContextCommand, ListAvailableModelsResult } from '@aws/language-server-runtimes-types'
import { ChatHistory } from './features/history'
import { pairProgrammingModeOn, pairProgrammingModeOff } from './texts/pairProgramming'
import { deprecationCard } from './texts/deprecation'
import { deepStrictEqual, strictEqual } from 'assert'

describe('MynahUI', () => {
    let messager: Messager
    let mynahUi: MynahUI
    let inboundChatApi: InboundChatApi
    let outboundChatApi: OutboundChatApi

    let getSelectedTabIdStub: sinon.SinonStub
    let createTabStub: sinon.SinonStub
    let getChatItemsStub: sinon.SinonStub
    let getAllTabsStub: sinon.SinonStub
    let updateStoreSpy: sinon.SinonSpy
    let addChatItemSpy: sinon.SinonSpy
    let onChatPromptSpy: sinon.SinonSpy
    let onQuickActionSpy: sinon.SinonSpy
    let onOpenTabSpy: sinon.SinonSpy
    let selectTabSpy: sinon.SinonSpy
    let serializeChatStub: sinon.SinonStub
    let notifySpy: sinon.SinonSpy
    const requestId = '1234'

    beforeEach(() => {
        outboundChatApi = {
            sendChatPrompt: sinon.stub(),
            sendQuickActionCommand: sinon.stub(),
            tabAdded: sinon.stub(),
            tabChanged: sinon.stub(),
            tabRemoved: sinon.stub(),
            telemetry: sinon.stub(),
            insertToCursorPosition: sinon.stub(),
            copyToClipboard: sinon.stub(),
            authFollowUpClicked: sinon.stub(),
            followUpClicked: sinon.stub(),
            sendFeedback: sinon.stub(),
            linkClick: sinon.stub(),
            sourceLinkClick: sinon.stub(),
            infoLinkClick: sinon.stub(),
            uiReady: sinon.stub(),
            disclaimerAcknowledged: sinon.stub(),
            chatPromptOptionAcknowledged: sinon.stub(),
            onOpenTab: sinon.stub(),
            createPrompt: sinon.stub(),
            fileClick: sinon.stub(),
            listConversations: sinon.stub(),
            conversationClick: sinon.stub(),
            listMcpServers: sinon.stub(),
            mcpServerClick: sinon.stub(),
            tabBarAction: sinon.stub(),
            onGetSerializedChat: sinon.stub(),
            promptInputOptionChange: sinon.stub(),
            promptInputButtonClick: sinon.stub(),
            stopChatResponse: sinon.stub(),
            sendButtonClickEvent: sinon.stub(),
            onOpenSettings: sinon.stub(),
            onRuleClick: sinon.stub(),
            listRules: sinon.stub(),
            onAddPinnedContext: sinon.stub(),
            onRemovePinnedContext: sinon.stub(),
            onListAvailableModels: sinon.stub(),
            onOpenFileDialogClick: sinon.stub(),
            onFilesDropped: sinon.stub(),
            filterContextCommands: sinon.stub(),
        }

        messager = new Messager(outboundChatApi)
        onChatPromptSpy = sinon.spy(messager, 'onChatPrompt')
        onQuickActionSpy = sinon.spy(messager, 'onQuickActionCommand')
        onOpenTabSpy = sinon.spy(messager, 'onOpenTab')

        const tabFactory = new TabFactory({})
        createTabStub = sinon.stub(tabFactory, 'createTab')
        createTabStub.returns({})
        getChatItemsStub = sinon.stub(tabFactory, 'getChatItems')
        getChatItemsStub.returns([])
        const mynahUiResult = createMynahUi(messager, tabFactory, true, false, undefined, undefined, true)
        mynahUi = mynahUiResult[0]
        inboundChatApi = mynahUiResult[1]
        getSelectedTabIdStub = sinon.stub(mynahUi, 'getSelectedTabId')
        getAllTabsStub = sinon.stub(mynahUi, 'getAllTabs').returns({})
        updateStoreSpy = sinon.spy(mynahUi, 'updateStore')
        addChatItemSpy = sinon.spy(mynahUi, 'addChatItem')
        selectTabSpy = sinon.spy(mynahUi, 'selectTab')
        serializeChatStub = sinon.stub(mynahUi, 'serializeChat')
        notifySpy = sinon.spy(mynahUi, 'notify')
    })

    afterEach(() => {
        mynahUi.destroy()
        sinon.restore()
    })

    describe('handleChatPrompt', () => {
        it('should handle normal chat prompt', () => {
            const tabId = 'tab-1'
            const prompt = { prompt: 'Test prompt', escapedPrompt: 'Test prompt' }

            handleChatPrompt(mynahUi, tabId, prompt, messager, undefined, undefined, true)

            assert.notCalled(onQuickActionSpy)
            assert.calledWith(onChatPromptSpy, { prompt, tabId, context: undefined })
            assert.calledWith(addChatItemSpy, tabId, { type: ChatItemType.PROMPT, body: prompt.escapedPrompt })
            assert.calledWith(updateStoreSpy, tabId, {
                loadingChat: true,
                promptInputDisabledState: false,
                cancelButtonWhenLoading: true,
            })
            assert.calledWith(addChatItemSpy, tabId, { type: ChatItemType.ANSWER_STREAM })
        })

        it('should handle clear quick action', () => {
            const tabId = 'tab-1'
            const prompt = { prompt: 'Test prompt', escapedPrompt: 'Test prompt', command: '/clear' }

            handleChatPrompt(mynahUi, tabId, prompt, messager)

            assert.notCalled(onChatPromptSpy)
            assert.calledWith(onQuickActionSpy, { quickAction: prompt.command, prompt: prompt.prompt, tabId })
            assert.calledOnce(updateStoreSpy)
            assert.calledWith(updateStoreSpy.firstCall, tabId, { chatItems: [] })
        })

        it('should handle quick actions', () => {
            const tabId = 'tab-1'
            const prompt = { prompt: 'Test prompt', escapedPrompt: 'Test prompt', command: '/help' }

            handleChatPrompt(mynahUi, tabId, prompt, messager, undefined, undefined, true)

            assert.notCalled(onChatPromptSpy)
            assert.calledWith(onQuickActionSpy, {
                quickAction: prompt.command,
                prompt: DEFAULT_HELP_PROMPT,
                tabId,
            })
            assert.calledOnce(updateStoreSpy)
            assert.calledWith(updateStoreSpy, tabId, {
                loadingChat: true,
                promptInputDisabledState: false,
                cancelButtonWhenLoading: true,
            })
        })
    })

    describe('openTab', () => {
        it('should show the deprecation card while initializing the first tab', () => {
            sinon.assert.calledWith(getChatItemsStub, true, true)
        })

        it('should show the deprecation card in each new tab until it is acknowledged', () => {
            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()

            inboundChatApi.openTab(requestId, {})

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            sinon.assert.calledOnceWithExactly(getChatItemsStub, true, true, undefined)
            sinon.assert.notCalled(selectTabSpy)
            sinon.assert.calledOnce(onOpenTabSpy)
        })

        it('should create a new tab with messages if tabId is not passed and previous messages are passed', () => {
            const mockMessages: ChatMessage[] = [
                {
                    messageId: 'msg1',
                    body: 'Test message 1',
                    type: ChatItemType.PROMPT,
                },
                {
                    messageId: 'msg2',
                    body: 'Test message 2',
                    type: ChatItemType.ANSWER,
                },
            ]

            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()

            inboundChatApi.openTab(requestId, {
                newTabOptions: {
                    data: {
                        messages: mockMessages,
                    },
                },
            })

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            sinon.assert.calledOnceWithExactly(getChatItemsStub, false, false, mockMessages)
            sinon.assert.notCalled(selectTabSpy)
            sinon.assert.calledOnce(onOpenTabSpy)
        })

        it('should show the deprecation card in a new tab after a restored chat is opened', () => {
            const mockMessages: ChatMessage[] = [
                {
                    messageId: 'restored-message',
                    body: 'Restored response',
                    type: ChatItemType.ANSWER,
                },
            ]

            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()

            inboundChatApi.openTab(requestId, {
                newTabOptions: {
                    data: {
                        messages: mockMessages,
                    },
                },
            })
            inboundChatApi.openTab(requestId, {})

            sinon.assert.calledWithExactly(getChatItemsStub.firstCall, false, false, mockMessages)
            sinon.assert.calledWithExactly(getChatItemsStub.secondCall, true, true, undefined)
        })

        it('should call onOpenTab if a new tab if tabId not passed and tab not created', () => {
            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()
            updateStoreSpy.restore()
            sinon.stub(mynahUi, 'updateStore').returns(undefined)

            inboundChatApi.openTab(requestId, {})

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            sinon.assert.notCalled(selectTabSpy)
            sinon.assert.calledOnceWithMatch(onOpenTabSpy, requestId, { type: 'InvalidRequest' })
        })

        it('should open existing tab if tabId passed and tabId not selected', () => {
            createTabStub.resetHistory()

            getSelectedTabIdStub.returns('1')
            const tabId = '2'

            inboundChatApi.openTab(requestId, { tabId })

            sinon.assert.notCalled(createTabStub)
            sinon.assert.calledOnceWithExactly(selectTabSpy, tabId)
            sinon.assert.calledOnceWithExactly(onOpenTabSpy, requestId, { tabId })
        })

        it('should not open existing tab if tabId passed but tabId already selected', () => {
            createTabStub.resetHistory()

            const tabId = '1'
            getSelectedTabIdStub.returns(tabId)

            inboundChatApi.openTab(requestId, { tabId })

            sinon.assert.notCalled(createTabStub)
            sinon.assert.notCalled(selectTabSpy)
            sinon.assert.calledOnceWithExactly(onOpenTabSpy, requestId, { tabId })
        })
    })

    describe('sendGenericCommand', () => {
        it('should create a new tab if none exits', function () {
            this.timeout(10000) // Increase timeout to 10 seconds
            // clear create tab stub since set up process calls it twice
            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()
            // Stub setTimeout to execute immediately
            const setTimeoutStub = sinon.stub(global, 'setTimeout').callsFake((fn: Function) => {
                fn()
                return {} as any
            })

            const genericCommand = 'Explain'
            const selection = 'const x = 5;'
            const tabId = ''
            const triggerType = 'click'
            getSelectedTabIdStub.returns(undefined)
            inboundChatApi.sendGenericCommand({ genericCommand, selection, tabId, triggerType })

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            sinon.assert.calledOnceWithExactly(getChatItemsStub, true, true, [])
            // updateStore is called four times for a brand new tab:
            //   1. onTabAdd seeds the tab (chatItems + welcome tabHeaderDetails)
            //   2. handleChatPrompt clears the welcome splash before the first prompt
            //   3. handleChatPrompt sets loadingChat / cancelButton state
            //   4. handleChatPrompt resets disabled state once streaming begins
            sinon.assert.callCount(updateStoreSpy, 4)
            setTimeoutStub.restore()
        })

        it('should create a new tab if current tab is loading', function () {
            this.timeout(30000)
            // clear create tab stub since set up process calls it twice
            createTabStub.resetHistory()
            // Stub setTimeout to execute immediately
            const setTimeoutStub = sinon.stub(global, 'setTimeout').callsFake((fn: Function) => {
                fn()
                return {} as any
            })
            getAllTabsStub.returns({ 'tab-1': { store: { loadingChat: true } } })

            const genericCommand = 'Explain'
            const selection = 'const x = 5;'
            const tabId = 'tab-1'
            const triggerType = 'click'
            getSelectedTabIdStub.returns(tabId)
            inboundChatApi.sendGenericCommand({ genericCommand, selection, tabId, triggerType })

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            // See note above on the four updateStore calls.
            sinon.assert.callCount(updateStoreSpy, 4)
            setTimeoutStub.restore()
        })

        it('should not create a new tab if one exists already', () => {
            createTabStub.resetHistory()
            // Stub setTimeout to execute immediately
            const setTimeoutStub = sinon.stub(global, 'setTimeout').callsFake((fn: Function) => {
                fn()
                return {} as any
            })
            const genericCommand = 'Explain'
            const selection = 'const x = 5;'
            const tabId = 'tab-1'
            const triggerType = 'click'
            getSelectedTabIdStub.returns(tabId)
            inboundChatApi.sendGenericCommand({ genericCommand, selection, tabId, triggerType })

            sinon.assert.notCalled(createTabStub)
            sinon.assert.calledOnce(updateStoreSpy)
            setTimeoutStub.restore()
        })

        it('should call handleChatPrompt when sendGenericCommand is called', () => {
            // Stub setTimeout to execute immediately
            const setTimeoutStub = sinon.stub(global, 'setTimeout').callsFake((fn: Function) => {
                fn()
                return {} as any
            })
            const genericCommand = 'Explain'
            const selection = 'const x = 5;'
            const tabId = 'tab-1'
            const triggerType = 'click'
            const expectedPrompt = `${genericCommand} the following part of my code:\n~~~~\n${selection}\n~~~~\n`

            getSelectedTabIdStub.returns(tabId)

            inboundChatApi.sendGenericCommand({ genericCommand, selection, tabId, triggerType })

            assert.calledOnceWithMatch(onChatPromptSpy, {
                prompt: { prompt: expectedPrompt, escapedPrompt: expectedPrompt },
            })

            sinon.assert.calledTwice(addChatItemSpy)

            sinon.assert.calledWithMatch(addChatItemSpy.firstCall, tabId, {
                type: ChatItemType.PROMPT,
                body: expectedPrompt,
            })

            sinon.assert.calledWithMatch(addChatItemSpy.secondCall, tabId, {
                type: ChatItemType.ANSWER_STREAM,
            })

            sinon.assert.calledOnceWithMatch(updateStoreSpy, tabId, {
                loadingChat: true,
                promptInputDisabledState: false,
            })
            setTimeoutStub.restore()
        })
    })

    describe('onTabBarButtonClick', () => {
        it('should list conversations when Chat History button is clicked', () => {
            const listConversationsSpy = sinon.spy(messager, 'onListConversations')

            // @ts-ignore
            mynahUi.props.onTabBarButtonClick('tab-123', ChatHistory.TabBarButtonId)

            sinon.assert.calledOnce(listConversationsSpy)
        })

        it('should export conversation when Export button is clicked', () => {
            const listConversationsSpy = sinon.spy(messager, 'onTabBarAction')

            // @ts-ignore
            mynahUi.props.onTabBarButtonClick('tab-123', 'export')

            sinon.assert.calledOnceWithExactly(listConversationsSpy, {
                tabId: 'tab-123',
                action: 'export',
            })
        })
    })

    describe('conversationClicked result', () => {
        it('should list conversations if successfully deleted conversation', () => {
            const listConversationsSpy = sinon.spy(messager, 'onListConversations')

            // Successful conversation deletion
            inboundChatApi.conversationClicked({
                success: true,
                action: 'delete',
                id: 'test-conversation-id',
            })

            sinon.assert.calledOnce(listConversationsSpy)
        })
        it('should not list conversarions if conversartion click processing failed', () => {
            const listConversationsSpy = sinon.spy(messager, 'onListConversations')

            // Unsuccessful conversation deletion
            inboundChatApi.conversationClicked({
                success: false,
                action: 'delete',
                id: 'test-conversation-id',
            })

            sinon.assert.neverCalledWith(listConversationsSpy)
        })
    })

    describe('handlePromptInputChange', () => {
        it('should add pairProgrammingModeOn message when switching from off to on', () => {
            const tabId = 'tab-1'
            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions: [{ id: 'pair-programmer-mode', value: 'false' }],
                }),
            })

            handlePromptInputChange(mynahUi, tabId, { 'pair-programmer-mode': 'true' })

            sinon.assert.calledWith(addChatItemSpy, tabId, pairProgrammingModeOn)
        })

        it('should add pairProgrammingModeOff message when switching from on to off', () => {
            const tabId = 'tab-1'
            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions: [{ id: 'pair-programmer-mode', value: 'true' }],
                }),
            })

            handlePromptInputChange(mynahUi, tabId, { 'pair-programmer-mode': 'false' })

            sinon.assert.calledWith(addChatItemSpy, tabId, pairProgrammingModeOff)
        })

        it('should not add any message when pair programming mode is not changed', () => {
            const tabId = 'tab-1'
            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions: [{ id: 'pair-programmer-mode', value: 'true' }],
                }),
            })

            addChatItemSpy.resetHistory()
            handlePromptInputChange(mynahUi, tabId, { 'pair-programmer-mode': 'true' })

            sinon.assert.notCalled(addChatItemSpy)
        })

        it('should update all promptInputOptions with new values', () => {
            const tabId = 'tab-1'
            const promptInputOptions = [
                { id: 'pair-programmer-mode', value: 'true' },
                { id: 'model-selection', value: 'auto' },
            ]
            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions,
                }),
            })

            const newValues = {
                'pair-programmer-mode': 'true',
                'model-selection': 'CLAUDE_3_7_SONNET_20250219_V1_0',
            }

            handlePromptInputChange(mynahUi, tabId, newValues)

            const expectedOptions = [
                { id: 'pair-programmer-mode', value: 'true' },
                { id: 'model-selection', value: 'CLAUDE_3_7_SONNET_20250219_V1_0' },
            ]

            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptInputOptions: expectedOptions,
            })
        })

        it('should add model selection notification when model is changed', () => {
            const tabId = 'tab-1'
            const modelOptions = [
                { value: 'CLAUDE_3_7_SONNET_20250219_V1_0', label: 'Claude Sonnet 3.7' },
                { value: 'CLAUDE_SONNET_4_20250514_V1_0', label: 'Claude Sonnet 4' },
            ]
            const promptInputOptions = [
                {
                    id: 'model-selection',
                    type: 'select',
                    value: 'CLAUDE_3_7_SONNET_20250219_V1_0',
                    options: modelOptions,
                },
            ]

            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions,
                }),
            })

            // Reset addChatItem spy to track new calls
            addChatItemSpy.resetHistory()

            // Change model from Claude 3.7 to Claude 4
            const newValues = {
                'model-selection': 'CLAUDE_SONNET_4_20250514_V1_0',
            }

            handlePromptInputChange(mynahUi, tabId, newValues)

            // Verify that a model selection notification was added
            sinon.assert.calledOnce(addChatItemSpy)
            sinon.assert.calledWithMatch(addChatItemSpy, tabId, {
                type: ChatItemType.DIRECTIVE,
                contentHorizontalAlignment: 'center',
                fullWidth: true,
                body: 'Switched model to Claude Sonnet 4',
            })
        })
    })

    describe('getSerializedChat', () => {
        it('should return serialized chat content for supported formats', () => {
            const onGetSerializedChatSpy = sinon.spy(messager, 'onGetSerializedChat')
            serializeChatStub.returns('Test Serialized Chat')

            inboundChatApi.getSerializedChat(requestId, {
                format: 'markdown',
                tabId: 'tab-1',
            })

            sinon.assert.calledWith(onGetSerializedChatSpy, requestId, { content: 'Test Serialized Chat' })
        })

        it('should show an error if requested format is not supported', () => {
            const onGetSerializedChatSpy = sinon.spy(messager, 'onGetSerializedChat')
            serializeChatStub.returns('Test Serialized Chat')

            inboundChatApi.getSerializedChat(requestId, {
                // @ts-ignore
                format: 'unsupported-format',
                tabId: 'tab-1',
            })

            sinon.assert.calledWith(onGetSerializedChatSpy, requestId, {
                type: 'InvalidRequest',
                message: 'Failed to get serialized chat content, unsupported-format is not supported',
            })
            sinon.assert.calledWith(notifySpy, {
                content: `Failed to export chat`,
                type: NotificationType.ERROR,
            })
        })
    })

    describe('listAvailableModels', () => {
        it('should update promptInputOptions with available models', () => {
            const tabId = 'tab-1'

            // Setup tab data with existing promptInputOptions
            const getTabDataStub = sinon.stub(mynahUi, 'getTabData')
            getTabDataStub.returns({
                getStore: () => ({
                    // @ts-expect-error partial object
                    promptInputOptions: [{ id: 'model-selection', options: [] }],
                }),
            })

            // Simulate the response from the server
            const models = [
                { id: 'CLAUDE_3_7_SONNET_20250219_V1_0', name: 'Claude Sonnet 3.7' },
                { id: 'CLAUDE_SONNET_4_20250514_V1_0', name: 'Claude Sonnet 4', description: 'Test description' },
            ]

            const result: ListAvailableModelsResult = {
                tabId,
                models,
                selectedModelId: 'CLAUDE_3_7_SONNET_20250219_V1_0',
            }

            // Call the listAvailableModels method
            inboundChatApi.listAvailableModels(result)

            // Verify updateStore was called with the correct options
            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptInputOptions: [
                    {
                        id: 'model-selection',
                        options: [
                            { value: 'CLAUDE_3_7_SONNET_20250219_V1_0', label: 'Claude Sonnet 3.7', description: '' },
                            {
                                value: 'CLAUDE_SONNET_4_20250514_V1_0',
                                label: 'Claude Sonnet 4',
                                description: 'Test description',
                            },
                        ],
                        type: 'select',
                        value: 'CLAUDE_3_7_SONNET_20250219_V1_0',
                    },
                ],
            })
        })
    })

    describe('sendPinnedContext', () => {
        it('should update UI with pinned context items', () => {
            const tabId = 'tab-1'
            const pinnedContextCommands = [
                {
                    id: 'pinned-file-1',
                    command: 'File 1',
                    label: 'file',
                    route: ['/workspace', 'src/file1.ts'],
                    icon: 'file',
                },
            ] as ContextCommand[]

            // Call sendPinnedContext with pinned context items
            inboundChatApi.sendPinnedContext({
                tabId,
                contextCommandGroups: [{ commands: pinnedContextCommands }],
                showRules: true,
            })

            // Verify updateStore was called with the correct parameters
            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptTopBarContextItems: [
                    {
                        id: 'pinned-file-1',
                        command: 'File 1',
                        label: 'file',
                        route: ['/workspace', 'src/file1.ts'],
                        icon: 'file',
                        children: undefined,
                        disabled: false,
                    },
                ],
                promptTopBarTitle: '@',
                promptTopBarButton: {
                    id: 'Rules',
                    status: 'clear',
                    text: 'Rules',
                    icon: 'check-list',
                },
            })
        })

        it('should show full title when no pinned context items exist', () => {
            const tabId = 'tab-1'

            // Call sendPinnedContext with empty context items
            inboundChatApi.sendPinnedContext({
                tabId,
                contextCommandGroups: [{ commands: [] }],
                showRules: false,
            })

            // Verify updateStore was called with the correct parameters
            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptTopBarContextItems: [],
                promptTopBarTitle: '@Pin Context',
                promptTopBarButton: null,
            })
        })

        it('should handle active editor context item', () => {
            const tabId = 'tab-1'
            const activeEditorCommand = {
                id: 'active-editor',
                command: 'Active file',
                label: 'file',
                icon: 'file',
                description: '',
            }

            // Call sendPinnedContext with active editor context
            inboundChatApi.sendPinnedContext({
                tabId,
                contextCommandGroups: [{ commands: [activeEditorCommand] as ContextCommand[] }],
                showRules: true,
                textDocument: { uri: 'file:///workspace/src/active.ts' },
            })

            // Verify updateStore was called with the correct parameters
            // Active editor description should be updated with the URI
            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptTopBarContextItems: [
                    {
                        ...activeEditorCommand,
                        description: 'file:///workspace/src/active.ts',
                        children: undefined,
                        disabled: false,
                    },
                ],
                promptTopBarTitle: '@Pin Context',
                promptTopBarButton: {
                    id: 'Rules',
                    status: 'clear',
                    text: 'Rules',
                    icon: 'check-list',
                },
            })
        })

        it('should remove active editor when no textDocument is provided', () => {
            const tabId = 'tab-1'
            const activeEditorCommand = {
                id: 'active-editor',
                command: 'Active file',
                label: 'file',
                icon: 'file',
            }

            const fileCommand = {
                id: 'pinned-file-1',
                command: 'File 1',
                label: 'file',
                route: ['/workspace', 'src/file1.ts'],
                icon: 'file',
            }

            // Call sendPinnedContext with active editor context but no textDocument
            inboundChatApi.sendPinnedContext({
                tabId,
                contextCommandGroups: [{ commands: [activeEditorCommand, fileCommand] as ContextCommand[] }],
                showRules: false,
            })

            // Verify updateStore was called with empty context items
            // Active editor should be removed since no textDocument was provided
            sinon.assert.calledWith(updateStoreSpy, tabId, {
                promptTopBarContextItems: [{ ...fileCommand, children: undefined, disabled: false }],
                promptTopBarTitle: '@',
                promptTopBarButton: null,
            })
        })
    })

    describe('stringOverrides', () => {
        it('should apply string overrides to config texts', () => {
            const stringOverrides = {
                spinnerText: 'Custom loading message...',
                stopGenerating: 'Custom stop text',
                showMore: 'Custom show more text',
            }

            const messager = new Messager(outboundChatApi)
            const tabFactory = new TabFactory({})
            const [customMynahUi] = createMynahUi(
                messager,
                tabFactory,
                true,
                true,
                undefined,
                undefined,
                true,
                stringOverrides
            )

            try {
                // Access the config texts from the instance
                const configTexts = (customMynahUi as any).props.config.texts

                // Verify that string overrides were applied and defaults are preserved
                strictEqual(configTexts.spinnerText, 'Custom loading message...')
                strictEqual(configTexts.stopGenerating, 'Custom stop text')
                strictEqual(configTexts.showMore, 'Custom show more text')
                strictEqual(configTexts.clickFileToViewDiff, uiComponentsTexts.clickFileToViewDiff)
            } finally {
                customMynahUi.destroy()
            }
        })
    })

    describe('chat answer link clicks', () => {
        const props = () => (mynahUi as any).props
        const telemetryNamed = (name: string) =>
            (outboundChatApi.telemetry as sinon.SinonStub).getCalls().filter(c => c.args[0].name === name)
        // The events of link clicks, in order; the set-up also records events of other names
        const linkClickEvents = () =>
            (outboundChatApi.telemetry as sinon.SinonStub)
                .getCalls()
                .map(c => c.args[0])
                .filter(event => ['linkClick', 'infoLinkClick', 'sourceLinkClick'].includes(event.name))

        it('sends a relative link as a file click without the answer messageId', () => {
            props().onLinkClick('tab-1', 'answer-1', 'src/foo.ts#L10', undefined, 'event-1')

            sinon.assert.calledOnceWithExactly(outboundChatApi.fileClick as sinon.SinonStub, {
                tabId: 'tab-1',
                filePath: 'src/foo.ts',
                fullPath: undefined,
            })
            sinon.assert.notCalled(outboundChatApi.linkClick as sinon.SinonStub)
        })

        it('records link-click telemetry for a file link without sending it to the IDE link opener', () => {
            props().onLinkClick('tab-1', 'answer-1', 'src/foo.ts', undefined, 'event-1')
            props().onInfoLinkClick('tab-1', '/home/x/a.ts', undefined, 'event-2')

            deepStrictEqual(
                telemetryNamed('linkClick').map(c => c.args[0]),
                [{ tabId: 'tab-1', messageId: 'answer-1', link: 'src/foo.ts', eventId: 'event-1', name: 'linkClick' }]
            )
            deepStrictEqual(
                telemetryNamed('infoLinkClick').map(c => c.args[0]),
                [{ tabId: 'tab-1', link: '/home/x/a.ts', eventId: 'event-2', name: 'infoLinkClick' }]
            )
            sinon.assert.notCalled(outboundChatApi.linkClick as sinon.SinonStub)
            sinon.assert.notCalled(outboundChatApi.infoLinkClick as sinon.SinonStub)
            sinon.assert.notCalled(notifySpy)
        })

        it('records a file click with the link as written, not with the file path that it opens', () => {
            props().onLinkClick('tab-1', 'answer-1', 'src/foo.ts#L10', undefined, 'event-1')
            props().onInfoLinkClick('tab-1', '/home/x/a.ts:3', undefined, 'event-2')

            deepStrictEqual(
                linkClickEvents().map(event => event.link),
                ['src/foo.ts#L10', '/home/x/a.ts:3']
            )
            deepStrictEqual(
                (outboundChatApi.fileClick as sinon.SinonStub).getCalls().map(c => c.args[0].filePath),
                ['src/foo.ts', '/home/x/a.ts']
            )
        })

        it('sends an absolute Windows answer link as a file click with fullPath', () => {
            props().onLinkClick('tab-1', 'answer-1', 'C:\\work\\src\\a.ts#L10', undefined, 'event-1')

            sinon.assert.calledOnceWithExactly(outboundChatApi.fileClick as sinon.SinonStub, {
                tabId: 'tab-1',
                filePath: 'C:\\work\\src\\a.ts',
                fullPath: 'C:\\work\\src\\a.ts',
            })
            sinon.assert.notCalled(outboundChatApi.linkClick as sinon.SinonStub)
        })

        it('sends an https link as a link click and records it with the link', () => {
            props().onLinkClick('tab-1', 'answer-1', 'https://example.com/doc', undefined, 'event-1')

            sinon.assert.calledOnceWithExactly(outboundChatApi.linkClick as sinon.SinonStub, {
                tabId: 'tab-1',
                messageId: 'answer-1',
                link: 'https://example.com/doc',
                eventId: 'event-1',
            })
            sinon.assert.notCalled(outboundChatApi.fileClick as sinon.SinonStub)
            deepStrictEqual(
                telemetryNamed('linkClick').map(c => c.args[0]),
                [
                    {
                        tabId: 'tab-1',
                        messageId: 'answer-1',
                        link: 'https://example.com/doc',
                        eventId: 'event-1',
                        name: 'linkClick',
                    },
                ]
            )
        })

        // The IDE opens the link with its own URL parser, so it gets the URL that the check read
        it('sends a web link to the IDE and to telemetry as classifyChatLink read it', () => {
            const link = ' HTTPS://Example.COM:443/a/../doc b'
            const checked = 'https://example.com/doc%20b'
            props().onLinkClick('tab-1', 'answer-1', link, undefined, 'event-1')
            props().onInfoLinkClick('tab-1', link, undefined, 'event-2')
            props().onSourceLinkClick('tab-1', 'answer-1', link, undefined, 'event-3')

            sinon.assert.calledOnceWithExactly(outboundChatApi.linkClick as sinon.SinonStub, {
                tabId: 'tab-1',
                messageId: 'answer-1',
                link: checked,
                eventId: 'event-1',
            })
            sinon.assert.calledOnceWithExactly(outboundChatApi.infoLinkClick as sinon.SinonStub, {
                tabId: 'tab-1',
                link: checked,
                eventId: 'event-2',
            })
            sinon.assert.calledOnceWithExactly(outboundChatApi.sourceLinkClick as sinon.SinonStub, {
                tabId: 'tab-1',
                messageId: 'answer-1',
                link: checked,
                eventId: 'event-3',
            })
            deepStrictEqual(linkClickEvents(), [
                { tabId: 'tab-1', messageId: 'answer-1', link: checked, eventId: 'event-1', name: 'linkClick' },
                { tabId: 'tab-1', link: checked, eventId: 'event-2', name: 'infoLinkClick' },
                {
                    tabId: 'tab-1',
                    messageId: 'answer-1',
                    link: checked,
                    eventId: 'event-3',
                    name: 'sourceLinkClick',
                },
            ])
            sinon.assert.notCalled(notifySpy)
        })

        // A refused link can hold a user name and a password, so its event has the reason in place of the link
        it('opens nothing for a network path, another scheme, credentials or a backslash, and records the reason in place of the link', () => {
            props().onLinkClick('tab-1', 'answer-1', '\\\\host\\share\\x', undefined, 'event-1')
            props().onInfoLinkClick('tab-1', 'vscode://x', undefined, 'event-2')
            props().onLinkClick('tab-1', 'answer-1', 'https://user:secret@example.com/', undefined, 'event-3')
            props().onInfoLinkClick('tab-1', 'https://trusted.example\\@attacker.example/', undefined, 'event-4')
            // A backslash alone, with no user name or password
            props().onLinkClick('tab-1', 'answer-1', 'https://example.com\\path', undefined, 'event-5')

            sinon.assert.notCalled(outboundChatApi.linkClick as sinon.SinonStub)
            sinon.assert.notCalled(outboundChatApi.infoLinkClick as sinon.SinonStub)
            sinon.assert.notCalled(outboundChatApi.fileClick as sinon.SinonStub)
            strictEqual(notifySpy.callCount, 5)
            for (const call of notifySpy.getCalls()) {
                deepStrictEqual(call.args, [
                    {
                        type: NotificationType.WARNING,
                        title: 'Link not opened',
                        content:
                            'Chat opens only web (http or https) links and local file paths. ' +
                            'It does not open a web link with a user name, a password or a backslash before any ? or #.',
                    },
                ])
            }
            const answer = { tabId: 'tab-1', messageId: 'answer-1', name: 'linkClick' }
            const info = { tabId: 'tab-1', name: 'infoLinkClick' }
            deepStrictEqual(linkClickEvents(), [
                { ...answer, eventId: 'event-1', refusal: 'network-path' },
                { ...info, eventId: 'event-2', refusal: 'unsupported-scheme' },
                { ...answer, eventId: 'event-3', refusal: 'credentials' },
                { ...info, eventId: 'event-4', refusal: 'backslash' },
                { ...answer, eventId: 'event-5', refusal: 'backslash' },
            ])
        })

        it('sends a web link with a backslash after the first ? or # as a link click', () => {
            props().onLinkClick('tab-1', 'answer-1', 'https://example.com/search?q=C:\\Users\\x', undefined, 'event-1')

            sinon.assert.calledOnceWithExactly(outboundChatApi.linkClick as sinon.SinonStub, {
                tabId: 'tab-1',
                messageId: 'answer-1',
                link: 'https://example.com/search?q=C:\\Users\\x',
                eventId: 'event-1',
            })
            sinon.assert.notCalled(outboundChatApi.fileClick as sinon.SinonStub)
            sinon.assert.notCalled(notifySpy)
        })

        it('sends an absolute info link path as a file click with fullPath', () => {
            props().onInfoLinkClick('tab-1', '/home/x/a.ts', undefined, 'event-1')

            sinon.assert.calledOnceWithExactly(outboundChatApi.fileClick as sinon.SinonStub, {
                tabId: 'tab-1',
                filePath: '/home/x/a.ts',
                fullPath: '/home/x/a.ts',
            })
            sinon.assert.notCalled(outboundChatApi.infoLinkClick as sinon.SinonStub)
        })
    })

    describe('source link clicks', () => {
        const props = () => (mynahUi as any).props
        const sourceLinkTelemetry = () =>
            (outboundChatApi.telemetry as sinon.SinonStub).getCalls().filter(c => c.args[0].name === 'sourceLinkClick')

        it('sends an https or http source link to the IDE and records telemetry with the link', () => {
            props().onSourceLinkClick('tab-1', 'answer-1', 'https://example.com/doc', undefined, 'event-1')
            props().onSourceLinkClick('tab-1', 'answer-1', 'http://example.com/page', undefined, 'event-2')

            const sourceLinkClick = outboundChatApi.sourceLinkClick as sinon.SinonStub
            sinon.assert.calledTwice(sourceLinkClick)
            deepStrictEqual(sourceLinkClick.firstCall.args[0], {
                tabId: 'tab-1',
                messageId: 'answer-1',
                link: 'https://example.com/doc',
                eventId: 'event-1',
            })
            strictEqual(sourceLinkClick.secondCall.args[0].link, 'http://example.com/page')
            deepStrictEqual(
                sourceLinkTelemetry().map(c => c.args[0]),
                [
                    {
                        tabId: 'tab-1',
                        messageId: 'answer-1',
                        link: 'https://example.com/doc',
                        eventId: 'event-1',
                        name: 'sourceLinkClick',
                    },
                    {
                        tabId: 'tab-1',
                        messageId: 'answer-1',
                        link: 'http://example.com/page',
                        eventId: 'event-2',
                        name: 'sourceLinkClick',
                    },
                ]
            )
            sinon.assert.notCalled(notifySpy)
        })

        it('sends no source link that chat does not open as a web link, and records the reason in place of the link', () => {
            const links: [string, string][] = [
                ['javascript:x', 'unsupported-scheme'],
                ['file:///etc/hosts', 'unsupported-scheme'],
                ['vscode://settings/x', 'unsupported-scheme'],
                ['command:workbench.action.reloadWindow', 'unsupported-scheme'],
                ['src/foo.ts', 'local-path'],
                ['/home/x/a.ts', 'local-path'],
                ['\\\\host\\share\\x', 'network-path'],
                ['', 'empty'],
                ['https://user:pass@example.com/', 'credentials'],
                ['https://trusted.example\\@attacker.example/', 'backslash'],
                // A backslash alone, with no user name or password, also in the path before a query
                ['https://example.com\\path', 'backslash'],
                ['https://example.com/a\\b?q=x', 'backslash'],
            ]
            for (const [link] of links) {
                props().onSourceLinkClick('tab-1', 'answer-1', link, undefined, 'event-1')
            }

            sinon.assert.notCalled(outboundChatApi.sourceLinkClick as sinon.SinonStub)
            sinon.assert.notCalled(outboundChatApi.fileClick as sinon.SinonStub)
            sinon.assert.notCalled(outboundChatApi.linkClick as sinon.SinonStub)
            strictEqual(notifySpy.callCount, links.length)
            for (const call of notifySpy.getCalls()) {
                deepStrictEqual(call.args, [
                    {
                        type: NotificationType.WARNING,
                        title: 'Link not opened',
                        content:
                            'Chat opens only web (http or https) source links. ' +
                            'It does not open a link with a user name, a password or a backslash before any ? or #.',
                    },
                ])
            }
            // Each refused click is recorded with the reason in place of the link
            deepStrictEqual(
                sourceLinkTelemetry().map(c => c.args[0]),
                links.map(([, refusal]) => ({
                    tabId: 'tab-1',
                    messageId: 'answer-1',
                    eventId: 'event-1',
                    refusal,
                    name: 'sourceLinkClick',
                }))
            )
        })

        it('sends a source link with a backslash after the first ? or # to the IDE', () => {
            const links = ['https://example.com/search?q=C:\\Users\\x', 'https://example.com/a#C:\\Users\\x']
            for (const link of links) {
                props().onSourceLinkClick('tab-1', 'answer-1', link, undefined, 'event-1')
            }

            deepStrictEqual(
                (outboundChatApi.sourceLinkClick as sinon.SinonStub).getCalls().map(c => c.args[0].link),
                links
            )
            deepStrictEqual(
                sourceLinkTelemetry().map(c => c.args[0].link),
                links
            )
            sinon.assert.notCalled(notifySpy)
        })
    })

    describe('onMessageDismiss', () => {
        it('acknowledges the deprecation card and removes it from every open and future new chat', () => {
            const updateTabDefaultsSpy = sinon.spy(mynahUi, 'updateTabDefaults')
            const retainedItem = {
                messageId: 'retained-message',
                type: ChatItemType.ANSWER,
                body: 'Keep me',
            }
            getAllTabsStub.returns({
                'tab-1': {
                    store: {
                        chatItems: [deprecationCard, retainedItem],
                    },
                },
                'tab-2': {
                    store: {
                        chatItems: [deprecationCard],
                    },
                },
                'tab-3': {
                    store: {
                        chatItems: [retainedItem],
                    },
                },
            })
            updateStoreSpy.resetHistory()
            ;(mynahUi as any).props.onMessageDismiss('tab-1', deprecationCard.messageId)

            sinon.assert.calledWithExactly(
                outboundChatApi.chatPromptOptionAcknowledged as sinon.SinonStub,
                deprecationCard.messageId
            )
            sinon.assert.calledWithExactly(updateStoreSpy, 'tab-1', { chatItems: [retainedItem] })
            sinon.assert.calledWithExactly(updateStoreSpy, 'tab-2', { chatItems: [] })
            sinon.assert.neverCalledWith(updateStoreSpy, 'tab-3', sinon.match.any)
            sinon.assert.calledWithExactly(getChatItemsStub, true, false)
            sinon.assert.calledWithExactly(updateTabDefaultsSpy, {
                store: {
                    chatItems: [],
                },
            })

            createTabStub.resetHistory()
            getChatItemsStub.resetHistory()

            inboundChatApi.openTab(requestId, {})

            sinon.assert.calledOnceWithExactly(createTabStub, false)
            sinon.assert.calledOnceWithExactly(getChatItemsStub, true, false, undefined)
        })
    })
})

describe('withAdapter', () => {
    let mynahUi: MynahUI
    let mynahUIRef: { mynahUI: MynahUI | undefined }
    let chatClientAdapter: ChatClientAdapter

    beforeEach(() => {
        // Set up chat client adapter
        chatClientAdapter = {
            createChatEventHandler: newMynahUIRef => {
                mynahUIRef = newMynahUIRef

                return {}
            },
            isSupportedTab: sinon.stub().callsFake(tabId => tabId === 'supported-tab'),
            isSupportedQuickAction: sinon.stub().callsFake(command => command === '/supported-command'),
            handleMessageReceive: sinon.stub(),
            handleQuickAction: sinon.stub(),
        }

        // @ts-ignore
        const messager: Partial<Messager> = new Messager({
            uiReady: sinon.stub(),
            tabAdded: sinon.stub(),
            telemetry: sinon.stub(),
            onListAvailableModels: sinon.stub(),
        } as OutboundChatApi)
        const tabFactory = new TabFactory({})
        const mynahUiResult = createMynahUi(
            messager as Messager,
            tabFactory,
            true,
            true,
            chatClientAdapter,
            undefined,
            true
        )
        mynahUi = mynahUiResult[0]
    })

    afterEach(() => {
        mynahUi.destroy()
        sinon.restore()
    })

    it('should instantiate and inject mynahUIRef to Adapter', () => {
        assert.match(mynahUIRef.mynahUI, mynahUi)
    })
})
