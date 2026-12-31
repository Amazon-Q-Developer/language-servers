import { MetricEvent, Telemetry } from '@aws/language-server-runtimes/server-interface/telemetry'
import { TriggerType } from '@aws/chat-client-ui-types'
import {
    AgenticChatInteractionType,
    ChatInteractionType,
    ChatTelemetryEventMap,
    ChatTelemetryEventName,
    CombinedConversationEvent,
    CompactHistoryActionType,
    InteractWithMessageEvent,
} from '../../../shared/telemetry/types'
import { Features, KeysMatching } from '../../types'
import {
    ChatUIEventName,
    InsertToCursorPositionParams,
    RelevancyVoteType,
    isClientTelemetryEvent,
} from './clientTelemetry'
import { ToolUse, UserIntent } from '@amzn/codewhisperer-streaming'
import { TriggerContext } from '../contexts/triggerContext'

import { CredentialsProvider, Logging } from '@aws/language-server-runtimes/server-interface'
import { AcceptedSuggestionEntry, CodeDiffTracker } from '../../inline-completion/tracker/codeDiffTracker'
import { TelemetryService } from '../../../shared/telemetry/telemetryService'
import { getEndPositionForAcceptedSuggestion, getTelemetryReasonDesc } from '../../../shared/utils'
import { CodewhispererLanguage } from '../../../shared/languageDetection'

export const CONVERSATION_ID_METRIC_KEY = 'cwsprChatConversationId'

/**
 * The form of the category that the chat client sends with a link click that it did not open, such as
 * 'unsupported-scheme'. A value of another form, which could hold a link, is recorded as UNKNOWN_LINK_REFUSAL. The
 * form is checked, not the chat client's list of categories, so that a category that a newer chat client adds is
 * recorded as it is.
 */
const LINK_REFUSAL_CATEGORY = /^[a-z][a-z-]{0,31}$/

/** The reason that is recorded for a refused link click whose category does not have the form of one */
const UNKNOWN_LINK_REFUSAL = 'unknown'

/** The reason to record for the refusal category of a link click event */
function linkRefusalReason(refusal: unknown): string {
    return typeof refusal === 'string' && LINK_REFUSAL_CATEGORY.test(refusal) ? refusal : UNKNOWN_LINK_REFUSAL
}

/**
 * A user name or a password before a host, as the text of a link can show it: two slashes or backslashes, then text
 * without a slash, `?` or `#`, then `@`; or the name http, https, ftp, ws or wss in any case (not after an ASCII
 * letter, digit or `_`), a colon, any slashes or backslashes, then text without a slash, backslash, `?` or `#`, then
 * `@`. The `@` may
 * also be written `%40`, which vscode-uri decodes in the authority. The WHATWG URL parser (as in browsers and Node)
 * reads these five schemes also without their slashes and reads a backslash after them as a slash, which ends the
 * host; with another scheme a backslash is part of the user name or the password. `sftp:user:pw@host`, with another
 * scheme and no two slashes, has no user name or password for URL parsers, and the pattern does not match it. The
 * pattern matches only text that has two slashes or backslashes in a row, or one of the five names in any case and a
 * colon (not after an ASCII letter, digit or `_`, so also at the end of `git+https:` or after the dot of
 * `sftp:user.http:`), before an `@` or `%40`.
 */
const USERINFO = /(?:[/\\]{2}[^/?#]*|\b(?:https?|ftp|wss?):[/\\]*[^/\\?#]*)(?:@|%40)/i

/**
 * The longest link that a click records as its interaction target. The time of the USERINFO check grows with the
 * square of the length of the text, so a longer link is not checked and is recorded without a target.
 */
const MAX_LINK_TARGET_LENGTH = 2048

/**
 * The interaction target to record for a link click event: its link, or none for a refused click, for a value that is
 * not text, for a link longer than MAX_LINK_TARGET_LENGTH, and for a link whose text, without tabs and line breaks
 * (which the WHATWG URL parser removes), has the form of USERINFO anywhere: in its authority, path, query or
 * fragment. The chat client sends a refusal and no link for a click that it did not open. The length and USERINFO
 * checks apply to every click without a refusal, so they also cover a chat client that sends the link of such a click
 * without a refusal.
 */
function linkClickTarget(link: unknown, refused: boolean): string | undefined {
    if (refused || typeof link !== 'string' || link.length > MAX_LINK_TARGET_LENGTH) {
        return undefined
    }
    return USERINFO.test(link.replace(/[\t\n\r]/g, '')) ? undefined : link
}

export interface ChatMetricEvent<
    TName extends ChatTelemetryEventName,
    TData extends ChatTelemetryEventMap[TName] = ChatTelemetryEventMap[TName],
> extends MetricEvent {
    name: TName
    data: TData
}

type ConversationMetricName = KeysMatching<ChatTelemetryEventMap, { [CONVERSATION_ID_METRIC_KEY]: string }>

interface MessageTrigger extends TriggerContext {
    messageId?: string
    followUpActions?: Set<string>
}

interface StartTrigger {
    triggerType?: TriggerType
    hasUserSnippet?: boolean
}

interface ConversationTriggerInfo {
    conversationId: string
    startTrigger?: StartTrigger
    lastMessageTrigger?: MessageTrigger
}

interface AcceptedSuggestionChatEntry extends AcceptedSuggestionEntry {
    conversationId: string
    messageId: string
}

export class ChatTelemetryController {
    #activeTabId?: string
    #tabTelemetryInfoByTabId: { [tabId: string]: ConversationTriggerInfo }
    #currentTriggerByTabId: { [tabId: string]: TriggerType } = {}
    #customizationInfoByTabAndMessageId: { [tabId: string]: { [messageId: string]: string } }
    #credentialsProvider: CredentialsProvider
    #telemetry: Telemetry
    #logging: Logging
    #runtime: Features['runtime']
    #codeDiffTracker: CodeDiffTracker<AcceptedSuggestionChatEntry>
    #telemetryService: TelemetryService

    constructor(features: Features, telemetryService: TelemetryService) {
        this.#tabTelemetryInfoByTabId = {}
        this.#currentTriggerByTabId = {}
        this.#customizationInfoByTabAndMessageId = {}
        this.#telemetry = features.telemetry
        this.#logging = features.logging
        this.#credentialsProvider = features.credentialsProvider
        this.#runtime = features.runtime
        this.#telemetry.onClientTelemetry(async params => await this.#handleClientTelemetry(params))
        this.#codeDiffTracker = new CodeDiffTracker(features.workspace, features.logging, (entry, percentage) =>
            this.emitModifyCodeMetric(entry, percentage)
        )
        this.#telemetryService = telemetryService
    }

    public get activeTabId(): string | undefined {
        return this.#activeTabId
    }

    public set activeTabId(activeTabId: string | undefined) {
        this.#activeTabId = activeTabId
    }

    public getCurrentTrigger(tabId: string) {
        return this.#currentTriggerByTabId[tabId]
    }

    public getConversationId(tabId?: string) {
        return tabId && this.#tabTelemetryInfoByTabId[tabId]?.conversationId
    }

    public getCustomizationId(tabId: string, messageId: string) {
        return tabId && messageId && this.#customizationInfoByTabAndMessageId[tabId]?.[messageId]
    }

    public removeConversation(tabId: string) {
        delete this.#tabTelemetryInfoByTabId[tabId]
        delete this.#customizationInfoByTabAndMessageId[tabId]
    }

    public setConversationId(tabId: string, conversationId: string) {
        this.updateTriggerInfo(tabId, { conversationId })
    }

    public updateTriggerInfo(tabId: string, info: Partial<ConversationTriggerInfo>) {
        this.#tabTelemetryInfoByTabId[tabId] = { ...this.#tabTelemetryInfoByTabId[tabId], ...info }
    }

    public getLastMessageTrigger(tabId: string) {
        return this.#tabTelemetryInfoByTabId[tabId]?.lastMessageTrigger
    }

    // Used for accessing codeDiffTracker in unit tests
    public get codeDiffTracker(): CodeDiffTracker<AcceptedSuggestionChatEntry> {
        return this.#codeDiffTracker
    }

    public emitModifyCodeMetric(entry: AcceptedSuggestionChatEntry, percentage: number) {
        return this.#telemetryService.emitChatUserModificationEvent({
            conversationId: entry.conversationId,
            messageId: entry.messageId,
            modificationPercentage: percentage,
            customizationArn: entry.customizationArn,
        })
    }

    public emitChatMetric<TName extends ChatTelemetryEventName>(
        metric: ChatMetricEvent<TName, ChatTelemetryEventMap[TName]>
    ) {
        this.#telemetry.emitMetric({
            ...metric,
            data: {
                ...metric.data,
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                result: 'Succeeded',
            },
        })
    }

    public emitConversationMetric<
        TName extends ConversationMetricName,
        TEvent extends ChatMetricEvent<TName, ChatTelemetryEventMap[TName]>,
    >(
        metric: Omit<TEvent, 'data'> & {
            data: Omit<TEvent['data'], typeof CONVERSATION_ID_METRIC_KEY | 'credentialStartUrl'>
        },
        tabId = this.activeTabId
    ) {
        const conversationId = this.getConversationId(tabId)
        if (conversationId) {
            this.#telemetry.emitMetric({
                ...metric,
                data: {
                    ...metric.data,
                    credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                    [CONVERSATION_ID_METRIC_KEY]: conversationId,
                    result: 'Succeeded',
                },
            })
        }
    }

    public emitActiveUser() {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.ActiveUser,
            data: {
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                result: 'Succeeded',
            },
        })
    }

    public emitAgencticLoop_InvokeLLM(
        requestId: string,
        conversationId: string,
        conversationType: string,
        toolNames: string[] | undefined,
        toolUseId: string[] | undefined,
        result: string,
        languageServerVersion: string,
        modelId: string | undefined,
        latency?: number,
        toolCallLatency?: number[],
        cwsprChatTimeToFirstChunk?: number,
        cwsprChatTimeBetweenChunks?: number[],
        agenticCodingMode?: boolean,
        experimentName?: string,
        userVariation?: string,
        reason?: string
    ) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.AgencticLoop_InvokeLLM,
            data: {
                [CONVERSATION_ID_METRIC_KEY]: conversationId,
                cwsprChatConversationType: conversationType,
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                cwsprToolName: toolNames?.join(',') ?? '',
                cwsprToolUseId: toolUseId?.join(',') ?? '',
                result,
                languageServerVersion: languageServerVersion,
                latency: latency,
                toolCallLatency: toolCallLatency?.join(','),
                cwsprChatTimeToFirstChunk: cwsprChatTimeToFirstChunk,
                cwsprChatTimeBetweenChunks: cwsprChatTimeBetweenChunks?.join(','),
                requestId,
                enabled: agenticCodingMode,
                modelId,
                experimentName: experimentName,
                userVariation: userVariation,
                reason,
            },
        })
    }

    public emitCompactHistory(type: CompactHistoryActionType, characters: number, languageServerVersion: string) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.CompactHistory,
            data: {
                type,
                characters,
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                languageServerVersion: languageServerVersion,
            },
        })
    }

    public emitCompactNudge(characters: number, languageServerVersion: string) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.CompactNudge,
            data: {
                characters,
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                languageServerVersion: languageServerVersion,
            },
        })
    }

    public emitToolUseSuggested(
        toolUse: ToolUse,
        conversationId: string,
        languageServerVersion: string,
        latency?: number,
        agenticCodingMode?: boolean,
        experimentName?: string,
        userVariation?: string,
        result?: string
    ) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.ToolUseSuggested,
            data: {
                [CONVERSATION_ID_METRIC_KEY]: conversationId,
                cwsprChatConversationType: 'AgenticChatWithToolUse',
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                cwsprToolName: toolUse.name ?? '',
                cwsprToolUseId: toolUse.toolUseId ?? '',
                perfE2ELatency: latency,
                result: result,
                languageServerVersion: languageServerVersion,
                enabled: agenticCodingMode,
                experimentName: experimentName,
                userVariation: userVariation,
            },
        })
    }

    public emitInteractWithAgenticChat(
        interactionType: AgenticChatInteractionType,
        tabId: string,
        agenticCodingMode?: boolean,
        conversationType?: string,
        experimentName?: string,
        userVariation?: string
    ) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.InteractWithAgenticChat,
            data: {
                [CONVERSATION_ID_METRIC_KEY]: this.getConversationId(tabId) ?? '',
                cwsprChatConversationType: conversationType,
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                cwsprAgenticChatInteractionType: interactionType,
                result: 'Succeeded',
                enabled: agenticCodingMode,
                experimentName: experimentName,
                userVariation: userVariation,
            },
        })
    }

    public emitAddMessageMetric(
        tabId: string,
        metric: Partial<CombinedConversationEvent>,
        result?: string,
        errorMessage?: string,
        errorCode?: string,
        modelId?: string
    ) {
        const conversationId = this.getConversationId(tabId)
        // Store the customization value associated with the message
        if (metric.cwsprChatMessageId && metric.codewhispererCustomizationArn) {
            this.#customizationInfoByTabAndMessageId[tabId] = {
                ...this.#customizationInfoByTabAndMessageId[tabId],
                [metric.cwsprChatMessageId]: metric.codewhispererCustomizationArn,
            }
        }
        return this.#telemetryService.emitChatAddMessage(
            {
                conversationId: conversationId,
                messageId: metric.cwsprChatMessageId,
                customizationArn: metric.codewhispererCustomizationArn,
                userIntent: metric.cwsprChatUserIntent as UserIntent,
                hasCodeSnippet: metric.cwsprChatHasCodeSnippet,
                programmingLanguage: metric.cwsprChatProgrammingLanguage as CodewhispererLanguage,
                activeEditorTotalCharacters: metric.cwsprChatActiveEditorTotalCharacters,
                timeToFirstChunkMilliseconds: metric.cwsprTimeToFirstChunk,
                timeBetweenChunks: metric.cwsprChatTimeBetweenChunks,
                fullResponselatency: metric.cwsprChatFullResponseLatency,
                requestLength: metric.cwsprChatRequestLength,
                responseLength: metric.cwsprChatResponseLength,
                numberOfCodeBlocks: metric.cwsprChatResponseCodeSnippetCount,
                agenticCodingMode: metric.enabled,
                result: result,
                modelId: modelId,
            },
            {
                chatTriggerInteraction: metric.cwsprChatTriggerInteraction,
                chatResponseCode: metric.cwsprChatResponseCode,
                chatSourceLinkCount: metric.cwsprChatSourceLinkCount,
                chatReferencesCount: metric.cwsprChatReferencesCount,
                chatFollowUpCount: metric.cwsprChatFollowUpCount,
                chatConversationType: metric.cwsprChatConversationType,
                chatActiveEditorImportCount: metric.cwsprChatActiveEditorImportCount,
                cwsprChatHasContextList: metric.cwsprChatHasContextList,
                cwsprChatFolderContextCount: metric.cwsprChatFolderContextCount,
                cwsprChatFileContextCount: metric.cwsprChatFileContextCount,
                cwsprChatRuleContextCount: metric.cwsprChatRuleContextCount,
                cwsprChatPromptContextCount: metric.cwsprChatPromptContextCount,
                cwsprChatFileContextLength: metric.cwsprChatFileContextLength,
                cwsprChatRuleContextLength: metric.cwsprChatRuleContextLength,
                cwsprChatTotalRuleContextCount: metric.cwsprChatTotalRuleContextCount,
                cwsprChatPromptContextLength: metric.cwsprChatPromptContextLength,
                cwsprChatCodeContextLength: metric.cwsprChatCodeContextLength,
                cwsprChatCodeContextCount: metric.cwsprChatCodeContextCount,
                cwsprChatFocusFileContextLength: metric.cwsprChatFocusFileContextLength,
                cwsprChatPinnedCodeContextCount: metric.cwsprChatPinnedCodeContextCount,
                cwsprChatPinnedFileContextCount: metric.cwsprChatPinnedFileContextCount,
                cwsprChatPinnedFolderContextCount: metric.cwsprChatPinnedFolderContextCount,
                cwsprChatPinnedPromptContextCount: metric.cwsprChatPinnedPromptContextCount,
                languageServerVersion: metric.languageServerVersion,
                requestIds: metric.requestIds,
                experimentName: metric.experimentName,
                userVariation: metric.userVariation,
                errorMessage: errorMessage,
                errorCode: errorCode,
            }
        )
    }

    public emitMCPConfigEvent(data?: {
        numActiveServers?: number
        numGlobalServers?: number
        numProjectServers?: number
        numToolsAlwaysAllowed?: number
        numToolsDenied?: number
        languageServerVersion?: string
    }) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.MCPConfig,
            data: {
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                languageServerVersion: data?.languageServerVersion,
                numActiveServers: data?.numActiveServers,
                numGlobalServers: data?.numGlobalServers,
                numProjectServers: data?.numProjectServers,
                numToolsAlwaysAllowed: data?.numToolsAlwaysAllowed,
                numToolsDenied: data?.numToolsDenied,
            },
        })
    }

    public emitMCPServerInitializeEvent(data?: {
        command?: string
        url?: string
        enabled?: boolean
        initializeTime?: number
        numTools?: number
        scope?: string
        source?: string
        transportType?: string
        languageServerVersion?: string
    }) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.MCPServerInit,
            data: {
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                command: data?.command,
                url: data?.url,
                enabled: data?.enabled,
                initializeTime: data?.initializeTime,
                languageServerVersion: data?.languageServerVersion,
                numTools: data?.numTools,
                scope: data?.scope,
                source: data?.source,
                transportType: data?.transportType,
            },
        })
    }

    public emitStartConversationMetric(tabId: string, metric: Partial<CombinedConversationEvent>) {
        this.emitConversationMetric(
            {
                name: ChatTelemetryEventName.StartConversation,
                data: {
                    cwsprChatHasCodeSnippet: metric.cwsprChatHasCodeSnippet,
                    cwsprChatTriggerInteraction: metric.cwsprChatTriggerInteraction,
                    cwsprChatUserIntent: metric.cwsprChatUserIntent,
                    cwsprChatProgrammingLanguage: metric.cwsprChatProgrammingLanguage,
                    cwsprChatConversationType: metric.cwsprChatConversationType,
                },
            },
            tabId
        )
    }

    public emitInteractWithMessageMetric(
        tabId: string,
        metric: Omit<InteractWithMessageEvent, 'cwsprChatConversationId'>,
        acceptedLineCount?: number,
        conversationId?: string
    ) {
        return this.#telemetryService.emitChatInteractWithMessage(metric, {
            conversationId: conversationId ?? this.getConversationId(tabId),
            acceptedLineCount,
        })
    }

    public emitMessageResponseError(
        tabId: string,
        metric: Partial<CombinedConversationEvent>,
        requestId?: string,
        errorReason?: string,
        agenticCodingMode?: boolean,
        modelId?: string
    ) {
        this.#telemetry.emitMetric({
            name: ChatTelemetryEventName.MessageResponseError,
            data: {
                cwsprChatHasCodeSnippet: metric.cwsprChatHasCodeSnippet,
                cwsprChatTriggerInteraction: metric.cwsprChatTriggerInteraction,
                cwsprChatUserIntent: metric.cwsprChatUserIntent,
                cwsprChatProgrammingLanguage: metric.cwsprChatProgrammingLanguage,
                cwsprChatActiveEditorTotalCharacters: metric.cwsprChatActiveEditorTotalCharacters,
                cwsprChatActiveEditorImportCount: metric.cwsprChatActiveEditorImportCount,
                cwsprChatResponseCode: metric.cwsprChatResponseCode,
                cwsprChatRequestLength: metric.cwsprChatRequestLength,
                cwsprChatConversationType: metric.cwsprChatConversationType,
                requestId: requestId,
                reasonDesc: getTelemetryReasonDesc(errorReason),
                credentialStartUrl: this.#credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                result: 'Succeeded',
                enabled: agenticCodingMode,
                [CONVERSATION_ID_METRIC_KEY]: this.getConversationId(tabId),
                languageServerVersion: metric.languageServerVersion,
                experimentName: metric.experimentName,
                userVariation: metric.userVariation,
                modelId: modelId,
            },
        })
    }

    public enqueueCodeDiffEntry(params: Omit<InsertToCursorPositionParams, 'name'>) {
        if (!params.code || !params.cursorPosition || !params.textDocument?.uri) {
            return
        }

        // Calculate the new cursor position
        const endPosition = getEndPositionForAcceptedSuggestion(params.code, params.cursorPosition)

        this.#codeDiffTracker.enqueue({
            conversationId: this.getConversationId(params.tabId) || '',
            messageId: params.messageId,
            fileUrl: params.textDocument.uri,
            time: Date.now(),
            originalString: params.code,
            customizationArn: this.getCustomizationId(params.tabId, params.messageId),
            startPosition: params.cursorPosition,
            endPosition,
        })
    }

    // Current clients don't send the inserToCursorPosition event to server as a chat request but the information comes as a telemetry notification
    // Therefore currently modifyCode telemetry is calculated in the chatTelemetryController
    // Once clients start sending the inserToCursorPosition chat event and stops sending the telemetry event, we can remove this private function and its invocation
    #enqueueCodeDiffEntry(params: InsertToCursorPositionParams) {
        const documentUri = params.textDocument?.uri
        const cursorRangeOrPosition = params.cursorState?.[0]

        if (params.code && documentUri && cursorRangeOrPosition) {
            const startPosition =
                'position' in cursorRangeOrPosition ? cursorRangeOrPosition.position : cursorRangeOrPosition.range.start
            const endPosition =
                'position' in cursorRangeOrPosition ? cursorRangeOrPosition.position : cursorRangeOrPosition.range.end

            this.#codeDiffTracker.enqueue({
                conversationId: this.getConversationId(params.tabId) || '',
                messageId: params.messageId,
                fileUrl: documentUri,
                time: Date.now(),
                originalString: params.code,
                customizationArn: this.getCustomizationId(params.tabId, params.messageId),
                startPosition,
                endPosition,
            })
        }
    }

    async #handleClientTelemetry(params: unknown) {
        try {
            if (isClientTelemetryEvent(params)) {
                switch (params.name) {
                    case ChatUIEventName.AddMessage:
                        // we are trusting that the notification comes just right before the request
                        this.#currentTriggerByTabId[params.tabId] = params.triggerType
                        break
                    case ChatUIEventName.TabAdd:
                        this.#tabTelemetryInfoByTabId[params.tabId] = {
                            ...this.#tabTelemetryInfoByTabId[params.tabId],
                            startTrigger: {
                                triggerType: params.triggerType,
                            },
                        }
                        break
                    case ChatUIEventName.EnterFocusChat:
                        this.emitChatMetric({
                            name: ChatTelemetryEventName.EnterFocusChat,
                            data: {},
                        })
                        break
                    case ChatUIEventName.ExitFocusChat:
                        this.emitChatMetric({
                            name: ChatTelemetryEventName.ExitFocusChat,
                            data: {},
                        })
                        break
                    // Positive delivery signal — the chat client handed an
                    // inbound message to mynah-ui. A drop in this rate per product/os surfaces a
                    // silent delivery failure. Stateless (does not read controller/tab state).
                    case ChatUIEventName.ChatMessageRendered:
                        this.emitChatMetric({
                            name: ChatTelemetryEventName.ChatMessageRendered,
                            data: {
                                languageServerVersion: this.#runtime.serverInfo.version ?? 'unknown',
                            },
                        })
                        break
                    // Negative signal — the chat client rejected/dropped an
                    // inbound message in handleInboundMessage. `reason` distinguishes the branch.
                    case ChatUIEventName.ChatPostMessageRejected:
                        this.emitChatMetric({
                            name: ChatTelemetryEventName.ChatPostMessageRejected,
                            data: {
                                reason: params.reason,
                                command: params.command,
                                languageServerVersion: this.#runtime.serverInfo.version ?? 'unknown',
                            },
                        })
                        break
                    case ChatUIEventName.Vote:
                        const voteData: Omit<InteractWithMessageEvent, 'cwsprChatConversationId'> = {
                            cwsprChatMessageId: params.messageId,
                            cwsprChatInteractionType:
                                params.vote === RelevancyVoteType.UP
                                    ? ChatInteractionType.Upvote
                                    : ChatInteractionType.Downvote,
                            codewhispererCustomizationArn: this.getCustomizationId(params.tabId, params.messageId),
                        }
                        await this.#telemetryService.emitChatInteractWithMessage(voteData, {
                            conversationId: this.getConversationId(params.tabId),
                        })
                        break
                    case ChatUIEventName.InsertToCursorPosition:
                    case ChatUIEventName.CopyToClipboard:
                        if (params.name === ChatUIEventName.InsertToCursorPosition) {
                            this.#enqueueCodeDiffEntry(params)
                        }

                        const interactData: Omit<InteractWithMessageEvent, 'cwsprChatConversationId'> = {
                            cwsprChatMessageId: params.messageId,
                            cwsprChatInteractionType:
                                params.name === ChatUIEventName.InsertToCursorPosition
                                    ? ChatInteractionType.InsertAtCursor
                                    : ChatInteractionType.CopySnippet,
                            cwsprChatAcceptedCharactersLength: params.code?.length ?? 0,
                            cwsprChatHasReference: Boolean(params.referenceTrackerInformation?.length),
                            cwsprChatCodeBlockIndex: params.codeBlockIndex,
                            cwsprChatTotalCodeBlocks: params.totalCodeBlocks,
                            codewhispererCustomizationArn: this.getCustomizationId(params.tabId, params.messageId),
                        }
                        await this.#telemetryService.emitChatInteractWithMessage(interactData, {
                            conversationId: this.getConversationId(params.tabId),
                            acceptedLineCount:
                                params.name === ChatUIEventName.InsertToCursorPosition
                                    ? params.code?.split('\n').length
                                    : undefined,
                        })
                        break
                    case ChatUIEventName.LinkClick:
                    case ChatUIEventName.InfoLinkClick:
                    case ChatUIEventName.SourceLinkClick:
                        // A click event with a refusal of any value, also null, is a refused click: it is recorded with
                        // its category, or unknown for a value of another form, and no target
                        const refused = params.refusal !== undefined
                        const linkClickData: Omit<InteractWithMessageEvent, 'cwsprChatConversationId'> = {
                            cwsprChatMessageId: params.messageId,
                            cwsprChatInteractionType:
                                params.name === ChatUIEventName.SourceLinkClick
                                    ? ChatInteractionType.ClickLink
                                    : ChatInteractionType.ClickBodyLink,
                            cwsprChatInteractionTarget: linkClickTarget(params.link, refused),
                            codewhispererCustomizationArn: this.getCustomizationId(params.tabId, params.messageId),
                        }
                        // As the vote and copy cases above, this calls the service directly, because
                        // emitInteractWithMessageMetric takes no refusal. That helper only calls
                        // emitChatInteractWithMessage(metric, { conversationId: conversationId ?? this.getConversationId(tabId),
                        // acceptedLineCount }), and a link click has no accepted line count
                        await this.#telemetryService.emitChatInteractWithMessage(linkClickData, {
                            conversationId: this.getConversationId(params.tabId),
                            refusal: refused ? linkRefusalReason(params.refusal) : undefined,
                        })
                        break
                    case ChatUIEventName.HistoryButtonClick:
                        this.#telemetryService.emitUiClick({ elementId: 'amazonq_historyTabButton' })
                        break
                }
            }
        } catch (err) {
            this.#logging.log(`Exception Thrown from ChatTelemetryController: ${err}`)
        }
    }

    public dispose() {
        // eslint-disable-next-line @typescript-eslint/no-floating-promises
        this.#codeDiffTracker.shutdown()
    }
}

export function convertToTelemetryUserIntent(userIntent?: UserIntent) {
    switch (userIntent) {
        case UserIntent.EXPLAIN_CODE_SELECTION:
            return 'explainCodeSelection'
        case UserIntent.SUGGEST_ALTERNATE_IMPLEMENTATION:
            return 'suggestAlternateImplementation'
        case UserIntent.APPLY_COMMON_BEST_PRACTICES:
            return 'applyCommonBestPractices'
        case UserIntent.IMPROVE_CODE:
            return 'improveCode'
        case UserIntent.CITE_SOURCES:
            return 'citeSources'
        case UserIntent.EXPLAIN_LINE_BY_LINE:
            return 'explainLineByLine'
        case UserIntent.SHOW_EXAMPLES:
            return 'showExamples'
        default:
            return ''
    }
}
