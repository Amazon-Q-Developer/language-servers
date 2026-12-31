import { TestFeatures } from '@aws/language-server-runtimes/testing'
import sinon from 'ts-sinon'
import { ChatInteractionType, ChatTelemetryEventName } from '../../../shared/telemetry/types'
import { CONVERSATION_ID_METRIC_KEY, ChatTelemetryController } from './chatTelemetryController'
import assert = require('assert')
import { ChatUIEventName } from './clientTelemetry'
import { TelemetryService } from '../../../shared/telemetry/telemetryService'
import {
    INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_EXHAUSTED,
    INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_RETRYING,
} from '../../agenticChat/constants/constants'
import { readFileSync } from 'fs'
import * as path from 'path'
import { URI } from 'vscode-uri'

describe('TelemetryController', () => {
    const mockTabId = 'mockTabId'
    const mockConversationId = 'mockConversationId'

    let testFeatures: TestFeatures
    let telemetryController: ChatTelemetryController

    beforeEach(() => {
        const telemetryServiceStub = <TelemetryService>{}
        testFeatures = new TestFeatures()
        telemetryController = new ChatTelemetryController(testFeatures, telemetryServiceStub)
    })

    it('able to set and get activeTabId', () => {
        assert.strictEqual(telemetryController.activeTabId, undefined)

        telemetryController.activeTabId = mockTabId

        assert.strictEqual(telemetryController.activeTabId, mockTabId)
    })

    it('able to set and get conversationId for a tab id', () => {
        assert.strictEqual(telemetryController.getConversationId(mockTabId), undefined)

        telemetryController.setConversationId(mockTabId, mockConversationId)

        assert.strictEqual(telemetryController.getConversationId(mockTabId), mockConversationId)
    })

    it('able to remove conversation id by tab id from the map', () => {
        telemetryController.setConversationId(mockTabId, mockConversationId)

        assert.strictEqual(telemetryController.getConversationId(mockTabId), mockConversationId)

        telemetryController.removeConversation(mockTabId)

        assert.strictEqual(telemetryController.getConversationId(mockTabId), undefined)
    })

    it('handles enter focus client telemetry', () => {
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg

        telemetryHandler({
            name: ChatUIEventName.EnterFocusChat,
        })

        sinon.assert.calledOnceWithExactly(testFeatures.telemetry.emitMetric, {
            name: ChatTelemetryEventName.EnterFocusChat,
            data: { credentialStartUrl: undefined, result: 'Succeeded' },
        })
    })

    it('handles exit focus client telemetry', () => {
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg

        telemetryHandler({
            name: ChatUIEventName.ExitFocusChat,
        })

        sinon.assert.calledOnceWithExactly(testFeatures.telemetry.emitMetric, {
            name: ChatTelemetryEventName.ExitFocusChat,
            data: { credentialStartUrl: undefined, result: 'Succeeded' },
        })
    })

    // Positive delivery signal.
    it('handles chatMessageRendered client telemetry', () => {
        testFeatures.runtime.serverInfo = { version: '1.70.0', name: 'AmazonQ' }
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg

        telemetryHandler({
            name: ChatUIEventName.ChatMessageRendered,
        })

        sinon.assert.calledOnceWithExactly(testFeatures.telemetry.emitMetric, {
            name: ChatTelemetryEventName.ChatMessageRendered,
            data: { credentialStartUrl: undefined, result: 'Succeeded', languageServerVersion: '1.70.0' },
        })
    })

    // Negative signal, with reason. Note result stays 'Succeeded' (codebase convention).
    it('handles chatPostMessageRejected client telemetry', () => {
        testFeatures.runtime.serverInfo = { version: '1.70.0', name: 'AmazonQ' }
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg

        telemetryHandler({
            name: ChatUIEventName.ChatPostMessageRejected,
            reason: 'unknownCommand',
            command: 'bogusCommand',
        })

        sinon.assert.calledOnceWithExactly(testFeatures.telemetry.emitMetric, {
            name: ChatTelemetryEventName.ChatPostMessageRejected,
            data: {
                credentialStartUrl: undefined,
                result: 'Succeeded',
                reason: 'unknownCommand',
                command: 'bogusCommand',
                languageServerVersion: '1.70.0',
            },
        })
    })

    // Double-emit guard: vscode-jsonrpc registers notification handlers in a Map keyed by
    // method (last registration wins), so a single telemetry/event must produce exactly ONE emit
    // even when multiple ChatTelemetryControllers exist. This locks in that behavior.
    it('emits a metric only once when multiple controllers are constructed', () => {
        const telemetryServiceStub = <TelemetryService>{}
        // Construct a second controller against the SAME features (each calls onClientTelemetry).
        new ChatTelemetryController(testFeatures, telemetryServiceStub)
        testFeatures.runtime.serverInfo = { version: '1.70.0', name: 'AmazonQ' }

        // Fire via the LAST-registered handler (what the jsonrpc Map.get would dispatch to).
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.lastCall.firstArg
        telemetryHandler({ name: ChatUIEventName.ChatMessageRendered })

        sinon.assert.calledOnce(testFeatures.telemetry.emitMetric)
    })

    it('does not handle unknown client telemetry', () => {
        const telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg

        telemetryHandler({
            params: { name: 'Unknown event' },
        })

        sinon.assert.notCalled(testFeatures.telemetry.emitMetric)
    })

    it('does not emit metrics if conversation id is not present', () => {
        telemetryController.emitConversationMetric({
            name: ChatTelemetryEventName.EnterFocusConversation,
            data: { credentialStartUrl: undefined },
        })

        sinon.assert.notCalled(testFeatures.telemetry.emitMetric)
    })

    it('emits metrics only if conversation id for active tab is present', () => {
        telemetryController.setConversationId(mockTabId, mockConversationId)
        telemetryController.activeTabId = mockTabId

        telemetryController.emitConversationMetric({
            name: ChatTelemetryEventName.EnterFocusConversation,
            data: {},
        })

        sinon.assert.calledOnceWithExactly(testFeatures.telemetry.emitMetric, {
            name: ChatTelemetryEventName.EnterFocusConversation,
            data: {
                [CONVERSATION_ID_METRIC_KEY]: mockConversationId,
                credentialStartUrl: undefined,
                result: 'Succeeded',
            },
        })
    })

    describe('link click client telemetry', () => {
        let emitChatInteractWithMessage: sinon.SinonStub
        let telemetryHandler: (params: unknown) => Promise<void>

        beforeEach(() => {
            emitChatInteractWithMessage = sinon.stub().resolves()
            testFeatures = new TestFeatures()
            telemetryController = new ChatTelemetryController(testFeatures, <TelemetryService>(<unknown>{
                emitChatInteractWithMessage,
            }))
            telemetryController.setConversationId(mockTabId, mockConversationId)
            telemetryHandler = testFeatures.telemetry.onClientTelemetry.firstCall.firstArg
        })

        const events = [
            [ChatUIEventName.LinkClick, ChatInteractionType.ClickBodyLink],
            [ChatUIEventName.InfoLinkClick, ChatInteractionType.ClickBodyLink],
            [ChatUIEventName.SourceLinkClick, ChatInteractionType.ClickLink],
        ] as const
        for (const [name, interactionType] of events) {
            it(`records an opened ${name} with the link as the target`, async () => {
                await telemetryHandler({
                    name,
                    tabId: mockTabId,
                    messageId: 'message-1',
                    link: 'https://example.com/a',
                })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    {
                        cwsprChatMessageId: 'message-1',
                        cwsprChatInteractionType: interactionType,
                        cwsprChatInteractionTarget: 'https://example.com/a',
                        codewhispererCustomizationArn: undefined,
                    },
                    { conversationId: mockConversationId, refusal: undefined }
                )
            })

            // The target is left out even when a link comes with the refusal, also a link that an opened click records
            it(`records a refused ${name} with the refusal and without a target`, async () => {
                await telemetryHandler({
                    name,
                    tabId: mockTabId,
                    messageId: 'message-1',
                    refusal: 'unsupported-scheme',
                    link: 'vscode://settings/x',
                })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    {
                        cwsprChatMessageId: 'message-1',
                        cwsprChatInteractionType: interactionType,
                        cwsprChatInteractionTarget: undefined,
                        codewhispererCustomizationArn: undefined,
                    },
                    { conversationId: mockConversationId, refusal: 'unsupported-scheme' }
                )
            })
        }

        // The category comes from the chat client, so a value that is not in the form of a category is recorded as
        // unknown, and the click still has no target
        for (const refusal of [
            'https://user:secret@example.com/',
            'Credentials',
            'a'.repeat(33),
            '',
            null,
            42,
            { reason: 'credentials' },
        ]) {
            it(`records the refusal ${JSON.stringify(refusal)} as unknown`, async () => {
                await telemetryHandler({
                    name: ChatUIEventName.LinkClick,
                    tabId: mockTabId,
                    messageId: 'm',
                    link: 'https://example.com/a',
                    refusal,
                })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    sinon.match({ cwsprChatInteractionTarget: undefined }),
                    { conversationId: mockConversationId, refusal: 'unknown' }
                )
            })
        }

        // Also from a chat client that sends no refusal, no target is recorded for a link with a user name or a
        // password, or for a value that is not text
        for (const link of [
            'https://user:secret@example.com/',
            'https://user@example.com/x?y#z',
            'wss://user@example.com/',
            'https:\\\\user:secret@example.com/',
            '//user:secret@example.com/',
            '\\\\user:secret@example.com/',
            ' \u00a0https://user:secret@example.com/',
            // The WHATWG URL parser reads these schemes also with one or no slash, a backslash, or a tab or line break
            // between the slashes
            'https:user:secret@example.com/',
            'HTTPS:/user@example.com/',
            'http:\\user:secret@example.com/',
            'https:/\t/user:secret@example.com/',
            'https:/\n/user:secret@example.com/',
            'https:/\r/user@example.com/',
            'ftp:user@example.com/',
            // A link that holds such a URL in its query or fragment
            'https://example.com/a?next=https://user:secret@example.com/',
            'https://example.com/a#https://user:secret@example.com/',
            'https://example.com/a?u=https:user:secret@example.com',
            // With another scheme, a backslash is part of the user name or the password
            'smb://CORP\\alice:secret@example.com/share',
            'ssh://user:p\\ss@example.com/',
            // vscode-uri decodes %40 in the authority into the @ before the host
            'https://user%3Asecret%40example.com/',
            'smb://user%3Asecret%40host/share',
            // A value that is not text
            42,
            { link: 'https://example.com/' },
        ]) {
            it(`records the opened click of ${JSON.stringify(link)} without a target`, async () => {
                await telemetryHandler({ name: ChatUIEventName.LinkClick, tabId: mockTabId, messageId: 'm', link })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    sinon.match({ cwsprChatInteractionTarget: undefined }),
                    { conversationId: mockConversationId, refusal: undefined }
                )
            })
        }

        // Recorded: no @ or %40 here follows two slashes or backslashes with no slash, ? or # in between, or follows
        // http, https, ftp, ws or wss in any case (not after an ASCII letter, digit or _), a colon and any slashes or
        // backslashes, with no slash, backslash, ? or # in between
        for (const link of [
            'https://example.com/path@user',
            'https://www.npmjs.com/package/@aws/name',
            'https://www.npmjs.com/package/%40aws/name',
            'https://example.com/a?u=user:secret@example.com',
            'https://example.com/a#user:secret@example.com',
            'https://example.com?u=user:secret@example.com',
            'https://example.com#user@example.com',
            'https:example.com\\a@example.com',
            'sftp:user:pw@example.com/',
            'mailto:someone@example.com',
            'src/a@b.ts',
        ]) {
            it(`records the opened click of ${link} with its link`, async () => {
                await telemetryHandler({ name: ChatUIEventName.LinkClick, tabId: mockTabId, messageId: 'm', link })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    sinon.match({ cwsprChatInteractionTarget: link }),
                    { conversationId: mockConversationId, refusal: undefined }
                )
            })
        }

        // The links of the table that the chat client and the language server share: each one that the WHATWG URL
        // parser or vscode-uri reads with a user name or a password is recorded without a target
        it('records no target for a link of the shared link table that has a user name or a password', async () => {
            const cases: { url: string }[] = JSON.parse(
                readFileSync(
                    path.join(
                        __dirname,
                        '..',
                        '..',
                        '..',
                        '..',
                        '..',
                        '..',
                        'chat-client',
                        'src',
                        'client',
                        'webLinkCases.json'
                    ),
                    'utf8'
                )
            ).cases
            const hasUserInfo = (url: string): boolean => {
                try {
                    const parsed = new URL(url)
                    if (parsed.username || parsed.password) {
                        return true
                    }
                } catch {
                    // Not a URL for the WHATWG parser
                }
                try {
                    return URI.parse(url).authority.includes('@')
                } catch {
                    // Not a URI for vscode-uri, such as a link with a scheme that it refuses
                    return false
                }
            }
            const links = cases.map(({ url }) => url).filter(hasUserInfo)
            assert.ok(links.length > 0)

            for (const link of links) {
                await telemetryHandler({ name: ChatUIEventName.LinkClick, tabId: mockTabId, messageId: 'm', link })
            }

            assert.deepStrictEqual(
                emitChatInteractWithMessage.args.map(([metric]) => metric.cwsprChatInteractionTarget),
                links.map(() => undefined)
            )
        })

        // A link of up to 2048 characters is checked and recorded; a longer one is recorded without a target
        for (const [length, recorded] of [
            [2048, true],
            [2049, false],
        ] as const) {
            it(`records the opened click of a link of ${length} characters ${recorded ? 'with' : 'without'} its link`, async () => {
                const link = 'https://example.com/' + 'a'.repeat(length - 'https://example.com/'.length)

                await telemetryHandler({ name: ChatUIEventName.LinkClick, tabId: mockTabId, messageId: 'm', link })

                sinon.assert.calledOnceWithExactly(
                    emitChatInteractWithMessage,
                    sinon.match({ cwsprChatInteractionTarget: recorded ? link : undefined }),
                    { conversationId: mockConversationId, refusal: undefined }
                )
            })
        }

        for (const refusal of ['unsupported-scheme', 'a'.repeat(32)]) {
            it(`records the refusal ${refusal} as it is`, async () => {
                await telemetryHandler({ name: ChatUIEventName.LinkClick, tabId: mockTabId, messageId: 'm', refusal })

                sinon.assert.calledOnceWithExactly(emitChatInteractWithMessage, sinon.match.object, {
                    conversationId: mockConversationId,
                    refusal,
                })
            })
        }
    })

    describe('emitAgencticLoop_InvokeLLM reason', () => {
        // The `reason` field lets downstream metrics tell a transient, self-recovering agent-loop
        // failure apart from a terminal one, so it must survive the emit unchanged.
        const emitInvokeLLM = (reason?: string) =>
            telemetryController.emitAgencticLoop_InvokeLLM(
                'mockRequestId',
                mockConversationId,
                'AgenticChatWithToolUse',
                undefined,
                undefined,
                'Failed',
                '1.0.0',
                'mockModelId',
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                undefined,
                reason
            )

        it('forwards the reason when one is supplied', () => {
            emitInvokeLLM(INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_RETRYING)

            sinon.assert.calledOnce(testFeatures.telemetry.emitMetric)
            const emitted = testFeatures.telemetry.emitMetric.firstCall.firstArg
            assert.strictEqual(emitted.name, ChatTelemetryEventName.AgencticLoop_InvokeLLM)
            assert.strictEqual(emitted.data.reason, INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_RETRYING)
            // `result` must stay 'Failed' so raw failure counts are unchanged for diagnostics.
            assert.strictEqual(emitted.data.result, 'Failed')
        })

        it('distinguishes the terminal give-up from the retrying case', () => {
            emitInvokeLLM(INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_EXHAUSTED)

            const emitted = testFeatures.telemetry.emitMetric.firstCall.firstArg
            assert.strictEqual(emitted.data.reason, INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_EXHAUSTED)
            assert.notStrictEqual(
                INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_EXHAUSTED,
                INVOKE_LLM_REASON_INCOMPLETE_TOOL_USE_RETRYING
            )
        })

        it('leaves reason undefined for failures with no specific classification', () => {
            emitInvokeLLM(undefined)

            const emitted = testFeatures.telemetry.emitMetric.firstCall.firstArg
            assert.strictEqual(emitted.data.reason, undefined)
            assert.strictEqual(emitted.data.result, 'Failed')
        })
    })

    describe('enqueueCodeDiffEntry', () => {
        const mockTextDocumentUri = 'file:///path/to/file.ts'
        const mockCode = 'const x = 42;'
        const mockCursorPosition = { line: 0, character: 0 }
        const mockMessageId = 'mockMessageId'
        const mockTabId = 'mockTabId'
        const mockConversationId = 'mockConversationId'
        const mockCustomizationArn = 'mockCustomizationArn'

        beforeEach(() => {
            sinon.stub(telemetryController, 'getCustomizationId').returns(mockCustomizationArn)
            telemetryController.setConversationId(mockTabId, mockConversationId)
        })

        afterEach(() => {
            telemetryController.dispose()
            sinon.restore()
        })

        it('should enqueue a code diff entry with single line insertion', () => {
            const insertToCursorPositionParams = {
                code: mockCode,
                cursorPosition: mockCursorPosition,
                textDocument: { uri: mockTextDocumentUri },
                messageId: mockMessageId,
                tabId: mockTabId,
            }

            telemetryController.enqueueCodeDiffEntry(insertToCursorPositionParams)

            const enqueuedEntry = telemetryController.codeDiffTracker.eventQueue[0]
            assert.deepStrictEqual(enqueuedEntry, {
                conversationId: mockConversationId,
                messageId: mockMessageId,
                fileUrl: mockTextDocumentUri,
                time: enqueuedEntry.time,
                originalString: mockCode,
                customizationArn: mockCustomizationArn,
                startPosition: mockCursorPosition,
                endPosition: { line: 0, character: mockCode.length },
            })
        })

        it('should enqueue a code diff entry with multi-line insertion', () => {
            const multiLineCode = 'const x = 42;\nconsole.log(x);'
            const insertToCursorPositionParams = {
                code: multiLineCode,
                cursorPosition: mockCursorPosition,
                textDocument: { uri: mockTextDocumentUri },
                messageId: mockMessageId,
                tabId: mockTabId,
            }

            telemetryController.enqueueCodeDiffEntry(insertToCursorPositionParams)

            const enqueuedEntry = telemetryController.codeDiffTracker.eventQueue[0]
            assert.deepStrictEqual(enqueuedEntry, {
                conversationId: mockConversationId,
                messageId: mockMessageId,
                fileUrl: mockTextDocumentUri,
                time: enqueuedEntry.time,
                originalString: multiLineCode,
                customizationArn: mockCustomizationArn,
                startPosition: mockCursorPosition,
                endPosition: { line: 1, character: 'console.log(x);'.length },
            })
        })

        it('should handle empty lines in multi-line code insertion', () => {
            const multiLineCodeWithEmptyLines = 'if (true) {\n\n  console.log("Hello");\n}'
            const mockCursorPosition = { line: 15, character: 5 }
            const insertToCursorPositionParams = {
                code: multiLineCodeWithEmptyLines,
                cursorPosition: mockCursorPosition,
                textDocument: { uri: mockTextDocumentUri },
                messageId: mockMessageId,
                tabId: mockTabId,
            }

            telemetryController.enqueueCodeDiffEntry(insertToCursorPositionParams)

            const enqueuedEntry = telemetryController.codeDiffTracker.eventQueue[0]
            assert.deepStrictEqual(enqueuedEntry, {
                conversationId: mockConversationId,
                messageId: mockMessageId,
                fileUrl: mockTextDocumentUri,
                time: enqueuedEntry.time,
                originalString: multiLineCodeWithEmptyLines,
                customizationArn: mockCustomizationArn,
                startPosition: mockCursorPosition,
                endPosition: { line: 18, character: 1 },
            })
        })

        it('should not enqueue a code diff entry if code is falsy', () => {
            const insertToCursorPositionParams = {
                code: '',
                cursorPosition: mockCursorPosition,
                textDocument: { uri: mockTextDocumentUri },
                messageId: mockMessageId,
                tabId: mockTabId,
            }

            telemetryController.enqueueCodeDiffEntry(insertToCursorPositionParams)

            assert.deepStrictEqual(telemetryController.codeDiffTracker.eventQueue, [])
        })

        it('should not enqueue a code diff entry if cursorPosition is falsy', () => {
            const insertToCursorPositionParams = {
                code: mockCode,
                cursorPosition: undefined,
                textDocument: { uri: mockTextDocumentUri },
                messageId: mockMessageId,
                tabId: mockTabId,
            }

            telemetryController.enqueueCodeDiffEntry(insertToCursorPositionParams)

            assert.deepStrictEqual(telemetryController.codeDiffTracker.eventQueue, [])
        })

        it('should not enqueue when required parameters are missing', () => {
            const params = {}
            telemetryController.enqueueCodeDiffEntry(params as any)
            assert.deepStrictEqual(telemetryController.codeDiffTracker.eventQueue, [])
        })
    })
})
