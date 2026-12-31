import {
    BearerCredentials,
    CredentialsProvider,
    Position,
    SsoConnectionType,
} from '@aws/language-server-runtimes/server-interface'
import { distance } from 'fastest-levenshtein'
import { Suggestion } from './codeWhispererService'
import { CodewhispererCompletionType } from './telemetry/types'
import {
    COMMON_GITIGNORE_PATTERNS,
    crashMonitoringDirName,
    driveLetterRegex,
    MISSING_BEARER_TOKEN_ERROR,
    SAGEMAKER_UNIFIED_STUDIO_SERVICE,
} from './constants'
import { AccessDeniedExceptionReason } from '@amzn/codewhisperer-runtime'
import {
    CodeWhispererStreamingServiceException,
    Origin,
    ThrottlingException,
    ThrottlingExceptionReason,
} from '@amzn/codewhisperer-streaming'
// eslint-disable-next-line import/no-nodejs-modules
import * as path from 'path'
import { ServiceException } from '@smithy/smithy-client'
// eslint-disable-next-line import/no-nodejs-modules
import { promises as fs } from 'fs'
import * as fg from 'fast-glob'
import { getAuthFollowUpType } from '../language-server/chat/utils'
import { InitializeParams } from '@aws/language-server-runtimes/server-interface'
import { QClientCapabilities } from '../language-server/configuration/qConfigurationServer'
import escapeHTML = require('escape-html')

export function isServiceException(error: unknown): error is ServiceException {
    return error instanceof ServiceException
}

export function isAwsError(error: unknown): error is Error & { code: string; time: Date } {
    if (error === undefined) {
        return false
    }

    // AWS SDK v3 errors extend ServiceException
    return error instanceof ServiceException || (error instanceof Error && '$metadata' in error)
}

/**
 * Whether `e` (or anything in its cause chain) is Amazon Q Developer refusing this identity because
 * Builder ID plugin access is blocked.
 *
 * RTS gates Q Developer plugin traffic (identified by the shared
 * `AWS-Language-Servers-AWS-CodeWhisperer` language-server user-agent token) in
 * `QDevPluginAccessGateHandler`: Builder ID identities created on or after 2026-07-25 are denied with
 * an `AccessDeniedException` whose reason is `FEATURE_NOT_SUPPORTED`. IdC (Enterprise) identities are
 * exempt from that gate, so in practice this only fires for Builder ID callers.
 *
 * Because the gate runs before the activity, *every* API call from a blocked identity fails this way --
 * there is no need to probe a specific operation, the first request is enough to detect it.
 *
 * The match is deliberately narrow: it requires the reason to be exactly `FEATURE_NOT_SUPPORTED`. The
 * other modeled reasons -- `UNAUTHORIZED_CUSTOMIZATION_RESOURCE_ACCESS`,
 * `UNAUTHORIZED_WORKSPACE_CONTEXT_FEATURE_ACCESS` and `TEMPORARILY_SUSPENDED` -- must NOT match. The
 * last especially: it is transient and recoverable, so treating it as a permanent block would strand a
 * user whose access is coming back.
 *
 * Matching is by exception `name` rather than `instanceof` because the same modeled exception is
 * generated separately into the runtime and streaming clients, and because callers frequently rethrow
 * it wrapped. The cause chain is walked for the same reason, with a visited set so a cyclic chain
 * terminates.
 *
 * Note that `FEATURE_NOT_SUPPORTED` is not unique to this gate (other handlers reuse it), so callers
 * should surface the service's own message rather than substituting their own copy.
 */
export function isQDevPluginAccessBlockedError(e: unknown): boolean {
    const seen = new Set<unknown>()
    let current: unknown = e

    while (current !== undefined && current !== null && !seen.has(current)) {
        seen.add(current)

        const name = (current as { name?: unknown }).name
        const reason = (current as { reason?: unknown }).reason
        if (name === 'AccessDeniedException' && reason === AccessDeniedExceptionReason.FEATURE_NOT_SUPPORTED) {
            return true
        }

        current = (current as { cause?: unknown }).cause
    }

    return false
}

export function isAwsThrottlingError(e: unknown): e is ThrottlingException {
    if (!e) {
        return false
    }

    // Non-AWS HTTP throttling error:
    // const statusCode = getHttpStatusCode(e)
    // if (statusCode === 429 || e.message.includes('Too many requests')) {
    //     return true
    // }

    if (
        e instanceof ThrottlingException ||
        (isAwsError(e) && e.code === 'ThrottlingException') ||
        (isServiceException(e) && e.name === 'ThrottlingException')
    ) {
        return true
    }

    return false
}

/**
 * Special case of throttling error: monthly limit reached. This is most common
 * for "free tier" users, but is technically possible for "pro tier" also.
 *
 * See `client/token/bearer-token-service.json`.
 */
export function isUsageLimitError(e: unknown): e is ThrottlingException {
    if (!e) {
        return false
    }

    if (hasCode(e) && (e.code === 'AmazonQUsageLimitError' || e.code === 'E_AMAZON_Q_USAGE_LIMIT')) {
        return true
    }

    if ((e as Error).name === 'AmazonQUsageLimitError') {
        return true
    }

    if (!isAwsThrottlingError(e)) {
        return false
    }

    if (e.reason == ThrottlingExceptionReason.MONTHLY_REQUEST_COUNT) {
        return true
    }

    return false
}

/**
 * Returns the identifier the given error.
 * Depending on the implementation, the identifier may exist on a
 * different property.
 */
export function getErrorId(error: Error): string {
    // prioritize code over the name
    return hasCode(error) ? error.code : error.name
}

/**
 * Derives an error message from the given error object.
 * Depending on the Error, the property used to derive the message can vary.
 *
 * @param withCause Append the message(s) from the cause chain, recursively.
 *                  The message(s) are delimited by ' | '. Eg: msg1 | causeMsg1 | causeMsg2
 */
export function getErrorMsg(err: Error | undefined, withCause: boolean = false): string | undefined {
    if (err === undefined) {
        return undefined
    }

    // Non-standard SDK fields added by the OIDC service, to conform to the OAuth spec
    // (https://datatracker.ietf.org/doc/html/rfc6749#section-4.1.2.1) :
    // - error: code per the OAuth spec
    // - error_description: improved error message provided by OIDC service. Prefer this to
    //   `message` if present.
    //   https://github.com/aws/aws-toolkit-jetbrains/commit/cc9ed87fa9391dd39ac05cbf99b4437112fa3d10
    // - error_uri: not provided by OIDC currently?
    //
    // Example:
    //
    //      [error] API response (oidc.us-east-1.amazonaws.com /token): {
    //        name: 'InvalidGrantException',
    //        '$fault': 'client',
    //        '$metadata': {
    //          httpStatusCode: 400,
    //          requestId: '7f5af448-5af7-45f2-8e47-5808deaea4ab',
    //          extendedRequestId: undefined,
    //          cfId: undefined
    //        },
    //        error: 'invalid_grant',
    //        error_description: 'Invalid refresh token provided',
    //        message: 'UnknownError'
    //      }
    const anyDesc = (err as any).error_description
    const errDesc = typeof anyDesc === 'string' ? anyDesc.trim() : ''
    let msg = errDesc !== '' ? errDesc : err.message?.trim()

    if (typeof msg !== 'string') {
        return undefined
    }

    // append the cause's message
    if (withCause) {
        const errorId = getErrorId(err)
        // - prepend id to message
        // - If a generic error does not have the `name` field explicitly set, it returns a generic 'Error' name. So skip since it is useless.
        if (errorId && errorId !== 'Error') {
            msg = `${errorId}: ${msg}`
        }

        const cause = (err as any).cause
        return `${msg}${cause ? ' | ' + getErrorMsg(cause, withCause) : ''}`
    }

    return msg
}

/**
 * Gets a useful, but not excessive, error message for logs and user messages.
 */
export function fmtError(e: any): string {
    const code = getErrorId(e)
    const requestId = getRequestID(e)
    const msg = getErrorMsg(e as Error)

    return `${code}: "${msg}", requestId: ${requestId}`
}

/**
 * Removes potential PII from a string, for logging/telemetry.
 *
 * Examples:
 * - "Failed to save c:/fooß/bar/baz.txt" => "Failed to save c:/xß/x/x.txt"
 * - "EPERM for dir c:/Users/user1/.aws/sso/cache/abc123.json" => "EPERM for dir c:/Users/x/.aws/sso/cache/x.json"
 */
export function scrubNames(s: string, username?: string) {
    let r = ''
    const fileExtRe = /\.[^.\/]+$/
    const slashdot = /^[~.]*[\/\\]*/

    /** Allowlisted filepath segments. */
    const keep = new Set<string>([
        '~',
        '.',
        '..',
        '.aws',
        'aws',
        'sso',
        'cache',
        'credentials',
        'config',
        'Users',
        'users',
        'home',
        'tmp',
        'aws-toolkit-vscode',
        'globalStorage', // from vscode globalStorageUri
        crashMonitoringDirName,
    ])

    if (username && username.length > 2) {
        s = s.replaceAll(username, 'x')
    }

    // Replace contiguous whitespace with 1 space.
    s = s.replace(/\s+/g, ' ')

    // 1. split on whitespace.
    // 2. scrub words that match username or look like filepaths.
    const words = s.split(/\s+/)
    for (const word of words) {
        const pathSegments = word.split(/[\/\\]/)
        if (pathSegments.length < 2) {
            // Not a filepath.
            r += ' ' + word
            continue
        }

        // Replace all (non-allowlisted) ASCII filepath segments with "x".
        // "/foo/bar/aws/sso/" => "/x/x/aws/sso/"
        let scrubbed = ''
        // Get the frontmatter ("/", "../", "~/", or "./").
        const start = word.trimStart().match(slashdot)?.[0] ?? ''
        pathSegments[0] = pathSegments[0].trimStart().replace(slashdot, '')
        for (const seg of pathSegments) {
            if (driveLetterRegex.test(seg)) {
                scrubbed += seg
            } else if (keep.has(seg)) {
                scrubbed += '/' + seg
            } else {
                // Save the first non-ASCII (unicode) char, if any.
                const nonAscii = seg.match(/[^\p{ASCII}]/u)?.[0] ?? ''
                // Replace all chars (except [^…]) with "x" .
                const ascii = seg.replace(/[^$[\](){}:;'" ]+/g, 'x')
                scrubbed += `/${ascii}${nonAscii}`
            }
        }

        // includes leading '.', eg: '.json'
        const fileExt = pathSegments[pathSegments.length - 1].match(fileExtRe) ?? ''
        r += ` ${start.replace(/\\/g, '/')}${scrubbed.replace(/^[\/\\]+/, '')}${fileExt}`
    }

    return r.trim()
}

// Port of implementation in AWS Toolkit for VSCode
// https://github.com/aws/aws-toolkit-vscode/blob/c22efa03e73b241564c8051c35761eb8620edb83/packages/core/src/shared/errors.ts#L455
/**
 * Gets the (partial) error message detail for the `reasonDesc` field.
 *
 * @param err Error object, or message text
 */
export function getTelemetryReasonDesc(err: unknown | undefined): string | undefined {
    const m = typeof err === 'string' ? err : (getErrorMsg(err as Error, true) ?? '')
    const msg = scrubNames(m)

    // Truncate message as these strings can be very long.
    return msg && msg.length > 0 ? msg.substring(0, 350) : undefined
}

function hasCode<T>(error: T): error is T & { code: string } {
    return typeof (error as { code?: unknown }).code === 'string'
}

function hasTime(error: Error): error is typeof error & { time: Date } {
    return (error as { time?: unknown }).time instanceof Date
}

export function isObject(value: unknown): value is { [key: number | string | symbol]: any } {
    return Boolean(value) && typeof value === 'object'
}

export function isNullish(value: unknown): value is null | undefined {
    return value === null || value === undefined
}

export function isBool(value: unknown): value is boolean {
    return typeof value === 'boolean'
}

export function getCompletionType(suggestion: Suggestion): CodewhispererCompletionType {
    const nonBlankLines = suggestion.content?.split('\n').filter(line => line.trim() !== '').length

    return nonBlankLines && nonBlankLines > 1 ? 'Block' : 'Line'
}

export function enabledModelSelection(params: InitializeParams | undefined): boolean {
    const qCapabilities = params?.initializationOptions?.aws?.awsClientCapabilities?.q as
        | QClientCapabilities
        | undefined
    return qCapabilities?.modelSelection || false
}

export function parseJson(jsonString: string) {
    try {
        return JSON.parse(jsonString)
    } catch {
        throw new Error(`error while parsing string: ${jsonString}`)
    }
}

/** @deprecated Use `getErrorMsg()` instead. */
export function getErrorMessage(error: any): string {
    if (error?.cause?.message) {
        return error?.cause?.message
    } else if (error instanceof Error) {
        return error.message
    }
    return String(error)
}

export function getRequestID(error: any): string | undefined {
    if (hasCause(error) && error.cause.$metadata?.requestId) {
        return error.cause.$metadata.requestId
    }
    if (typeof error.requestId === 'string') {
        return error.requestId
    }
    if (error instanceof CodeWhispererStreamingServiceException) {
        return error.$metadata.requestId
    }

    return undefined
}

export function getBearerTokenFromProvider(credentialsProvider: CredentialsProvider) {
    if (!credentialsProvider.hasCredentials('bearer')) {
        throw new Error(MISSING_BEARER_TOKEN_ERROR)
    }

    const credentials = credentialsProvider.getCredentials('bearer') as BearerCredentials

    if (!credentials.token) {
        throw new Error(MISSING_BEARER_TOKEN_ERROR)
    }

    return credentials.token
}

export function getBearerTokenFromProviderWithType(credentialsProvider: CredentialsProvider, credentialType: any) {
    if (!credentialsProvider.hasCredentials(credentialType)) {
        throw new Error(MISSING_BEARER_TOKEN_ERROR)
    }

    const credentials = credentialsProvider.getCredentials(credentialType) as BearerCredentials

    if (!credentials.token) {
        throw new Error(MISSING_BEARER_TOKEN_ERROR)
    }

    return credentials.token
}
function isSagemakerEnv(): boolean {
    return (
        process.env.SAGEMAKER_APP_TYPE !== undefined ||
        process.env.SAGEMAKER_INTERNAL_IMAGE_URI !== undefined ||
        process.env.STUDIO_LOGGING_DIR?.includes('/var/log/studio') === true ||
        process.env.SM_APP_TYPE !== undefined ||
        process.env.SM_INTERNAL_IMAGE_URI !== undefined ||
        process.env.SERVICE_NAME === 'SageMakerUnifiedStudio'
    )
}

export function getClientName(lspParams: InitializeParams | undefined): string | undefined {
    return isSagemakerEnv()
        ? lspParams?.initializationOptions?.aws?.clientInfo?.name || lspParams?.clientInfo?.name
        : lspParams?.clientInfo?.name
}

export function getOriginFromClientInfo(clientName: string | undefined): Origin {
    if (clientName?.startsWith('AmazonQ-For-SMAI-CE') || clientName?.startsWith('AmazonQ-For-SMAI-IDE')) {
        return 'SM_AI_STUDIO_IDE'
    }
    if (clientName?.startsWith('AmazonQ-For-SMUS-IDE') || clientName?.startsWith('AmazonQ-For-SMUS-CE')) {
        return 'MD_IDE'
    }
    return 'IDE'
}

export function isUsingIAMAuth(credentialsProvider?: CredentialsProvider): boolean {
    if (process.env.USE_IAM_AUTH === 'true') {
        return true
    }

    // CRITICAL: Add credential-based detection as fallback
    if (credentialsProvider) {
        try {
            const iamCreds = credentialsProvider.getCredentials('iam')
            const bearerCreds = credentialsProvider.getCredentials('bearer')

            // If only IAM creds available, use IAM
            if (iamCreds && !(bearerCreds as any)?.token) {
                return true
            }
        } catch (error) {
            // If credential access fails, default to bearer
            return false
        }
    }
    return false
}

export const flattenMetric = (obj: any, prefix = '') => {
    const flattened: any = {}

    Object.keys(obj).forEach(key => {
        const value = obj[key]

        if (prefix !== '') {
            key = '_' + key
        }

        if (typeof value === 'object' && value !== null) {
            Object.assign(flattened, flattenMetric(value, prefix + key))
        } else {
            flattened[prefix + key] = value
        }
    })

    return flattened
}

export function getSsoConnectionType(credentialsProvider: CredentialsProvider): SsoConnectionType {
    return credentialsProvider.getConnectionType()
}

// Port of implementation in AWS Toolkit for VSCode
// https://github.com/aws/aws-toolkit-vscode/blob/master/packages/core/src/codewhisperer/util/commonUtil.ts#L81C1-L88C2
// With edit distance, complicate usermodification can be considered as simple edit(add, delete, replace),
// and thus the unmodified part of recommendation length can be deducted/approximated
// ex. (modified > original): originalRecom: foo -> modifiedRecom: fobarbarbaro, distance = 9, delta = 12 - 9 = 3
// ex. (modified == original): originalRecom: helloworld -> modifiedRecom: HelloWorld, distance = 2, delta = 10 - 2 = 8
// ex. (modified < original): originalRecom: CodeWhisperer -> modifiedRecom: CODE, distance = 12, delta = 13 - 12 = 1
export function getUnmodifiedAcceptedTokens(origin: string, after: string) {
    return Math.max(origin.length, after.length) - distance(origin, after)
}

export function getEndPositionForAcceptedSuggestion(content: string = '', startPosition: Position): Position {
    const insertedLines = content.split('\n')
    const numberOfInsertedLines = insertedLines.length

    // Calculate the new cursor position
    let endPosition
    if (numberOfInsertedLines === 1) {
        // If single line, add the length of the inserted code to the character
        endPosition = {
            line: startPosition.line,
            character: startPosition.character + content.length,
        }
    } else {
        // If multiple lines, set the cursor to the end of the last inserted line
        endPosition = {
            line: startPosition.line + numberOfInsertedLines - 1,
            character: insertedLines[numberOfInsertedLines - 1].length,
        }
    }
    return endPosition
}

export function safeGet<T, E extends Error>(object: T | undefined, customError?: E): T {
    if (object === undefined) {
        throw customError ?? new Error(`Expected object: "${String(object)} to be defined, but found undefined`)
    }

    return object
}

export function isStringOrNull(object: any): object is string | null {
    return typeof object === 'string' || object === null
}

// Port of implementation in AWS Toolkit for VSCode
// https://github.com/aws/aws-toolkit-vscode/blob/c22efa03e73b241564c8051c35761eb8620edb83/packages/core/src/shared/errors.ts#L648
export function getHttpStatusCode(err: unknown): number | undefined {
    // RTS throws validation errors with a 400 status code to LSP, we convert them to 500 from the perspective of the user

    if (hasMetadata(err) && err.$metadata?.httpStatusCode !== undefined) {
        return err.$metadata?.httpStatusCode
    }
    if (hasCause(err) && err.cause.$metadata?.httpStatusCode !== undefined) {
        return err.cause.$metadata.httpStatusCode
    }

    return undefined
}

function hasMetadata<T>(error: T): error is T & Pick<CodeWhispererStreamingServiceException, '$metadata'> {
    return typeof (error as { $metadata?: unknown })?.$metadata === 'object'
}

function hasCause<T>(error: T): error is T & { cause: { $metadata?: { httpStatusCode?: number } } } {
    return typeof (error as { cause?: unknown })?.cause === 'object'
}

export function hasConnectionExpired(error: any) {
    if (error instanceof Error) {
        const authFollowType = getAuthFollowUpType(error)
        return authFollowType == 're-auth'
    }
    return false
}

/**
  Lists files in a directory respecting gitignore and npmignore rules.
  @param directory The absolute path of root directory.
  @returns A promise that resolves to an array of absolute file paths.
 */
export async function listFilesWithGitignore(directory: string): Promise<string[]> {
    let ignorePatterns: string[] = [...COMMON_GITIGNORE_PATTERNS]

    // Process .gitignore
    const gitignorePath = path.join(directory, '.gitignore')
    try {
        const gitignoreContent = await fs.readFile(gitignorePath, { encoding: 'utf8' })
        ignorePatterns = ignorePatterns.concat(
            gitignoreContent
                .split('\n')
                .map(line => line.trim())
                .filter(line => line && !line.startsWith('#'))
        )
    } catch (err: any) {
        if (err.code !== 'ENOENT') {
            console.log('Preindexing walk: gitIgnore file could not be read', err)
        }
    }

    // Process .npmignore
    const npmignorePath = path.join(directory, '.npmignore')
    try {
        const npmignoreContent = await fs.readFile(npmignorePath, { encoding: 'utf8' })
        ignorePatterns = ignorePatterns.concat(
            npmignoreContent
                .split('\n')
                .map(line => line.trim())
                .filter(line => line && !line.startsWith('#'))
        )
    } catch (err: any) {
        if (err.code !== 'ENOENT') {
            console.log('Preindexing walk: npmIgnore file could not be read', err)
        }
    }

    const absolutePaths: string[] = []
    let fileCount = 0
    const MAX_FILES = 500_000

    const stream = fg.stream(['**/*'], {
        cwd: directory,
        dot: true,
        ignore: ignorePatterns,
        onlyFiles: true,
        followSymbolicLinks: false,
        absolute: true,
    })

    for await (const entry of stream) {
        if (fileCount >= MAX_FILES) {
            break
        }
        absolutePaths.push(entry.toString())
        fileCount++
    }

    return absolutePaths
}

export function getFileExtensionName(filepath: string): string {
    // Handle null/undefined
    if (!filepath) {
        return ''
    }

    // Handle no dots or file ending with dot
    if (!filepath.includes('.') || filepath.endsWith('.')) {
        return ''
    }

    // Handle hidden files (optional, depending on your needs)
    if (filepath.startsWith('.') && filepath.indexOf('.', 1) === -1) {
        return ''
    }

    return filepath.substring(filepath.lastIndexOf('.') + 1).toLowerCase()
}

/**
 * Characters that sanitizeInput removes, except a presentation selector that belongs to an emoji.
 * Default_Ignorable_Code_Point is the Unicode set of characters that renderers ignore by default. It includes the
 * tag characters (U+E0000-U+E007F), the variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF), the zero-width and
 * bidirectional format characters, the soft hyphen and the Hangul fillers. The explicit ranges also remove the line
 * and paragraph separators, two spaces (U+202F, U+205F) and the rest of the specials block (U+FFF9-U+FFFF), which
 * includes the object replacement character and the replacement character.
 */
const INVISIBLE_CHARACTERS =
    /[\p{Default_Ignorable_Code_Point}\u{E0000}-\u{E007F}\u{200B}-\u{200F}\u{2028}-\u{202F}\u{205F}-\u{206F}\u{FFF0}-\u{FFFF}]/gu
const PICTOGRAPH = /\p{Extended_Pictographic}/u
const KEYCAP_BASE = /^[0-9#*]$/
const TEXT_PRESENTATION_SELECTOR = '\uFE0E'
const EMOJI_PRESENTATION_SELECTOR = '\uFE0F'
const COMBINING_ENCLOSING_KEYCAP = '\u20E3'

/** The code point that ends just before `offset` in `text`, or an empty string at the start of the text */
function codePointBefore(text: string, offset: number): string {
    const low = text.charCodeAt(offset - 1)
    const high = text.charCodeAt(offset - 2)
    const isSurrogatePair = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff
    return text.slice(Math.max(isSurrogatePair ? offset - 2 : offset - 1, 0), offset)
}

/**
 * Whether `char`, at `offset` in `text`, is a presentation selector that belongs to an emoji: directly after a
 * pictograph, or the U+FE0F of a keycap sequence such as 1 U+FE0F U+20E3.
 */
function isPresentationSelectorOfEmoji(char: string, offset: number, text: string): boolean {
    if (char !== TEXT_PRESENTATION_SELECTOR && char !== EMOJI_PRESENTATION_SELECTOR) {
        return false
    }
    const before = codePointBefore(text, offset)
    if (PICTOGRAPH.test(before)) {
        return true
    }
    return (
        char === EMOJI_PRESENTATION_SELECTOR &&
        KEYCAP_BASE.test(before) &&
        text[offset + 1] === COMBINING_ENCLOSING_KEYCAP
    )
}

/**
 * Removes the characters that do not show in text: the Unicode Default_Ignorable_Code_Point characters, the tag
 * characters and the other ranges that it removed before. A presentation selector that belongs to an emoji stays.
 * @param input The input string to sanitize
 * @param enableEscapingHTML Whether to escape HTML in the input first
 * @returns The input without those characters
 */
export function sanitizeInput(input: string, enableEscapingHTML: boolean = false): string {
    if (!input) {
        return input
    }
    if (enableEscapingHTML) {
        input = escapeHTML(input)
    }

    // The model reads file text in this form, and a file edit must match the file exactly. So a presentation
    // selector that belongs to an emoji is kept, and an emoji such as the warning sign (U+26A0 U+FE0F) does not
    // change. In a run of variation selectors, at most the first one can be kept.
    return replaceInvisibleCharacters(input, () => '')
}

/**
 * Replaces each character in `text` that `sanitizeInput` removes with the result of `replacement` for it
 */
function replaceInvisibleCharacters(text: string, replacement: (char: string) => string): string {
    return text.replace(INVISIBLE_CHARACTERS, (char: string, offset: number, whole: string) =>
        isPresentationSelectorOfEmoji(char, offset, whole) ? char : replacement(char)
    )
}

/** True when `text` has a character that `sanitizeInput` removes */
export function hasRemovedCharacters(text: string): boolean {
    for (const match of text.matchAll(INVISIBLE_CHARACTERS)) {
        if (!isPresentationSelectorOfEmoji(match[0], match.index, text)) {
            return true
        }
    }
    return false
}

/**
 * `sanitizeInput(text)` (without HTML escaping), and `toOriginal`, which maps the offset of a UTF-16 unit of it to
 * the offset of that unit in `text`
 */
export function sanitizeInputWithOffsets(text: string): {
    sanitized: string
    toOriginal: (offset: number) => number
} {
    // One entry per run of removed characters: its offset in the sanitized text, and the units removed up to its end
    const runs: { at: number; removed: number }[] = []
    let removed = 0
    const sanitized = text.replace(INVISIBLE_CHARACTERS, (char: string, offset: number, whole: string) => {
        if (isPresentationSelectorOfEmoji(char, offset, whole)) {
            return char
        }
        const at = offset - removed
        removed += char.length
        if (runs.length > 0 && runs[runs.length - 1].at === at) {
            runs[runs.length - 1].removed = removed
        } else {
            runs.push({ at, removed })
        }
        return ''
    })
    const toOriginal = (offset: number) => {
        // The last run at or before `offset` holds the number of units removed before that unit
        let low = 0
        let high = runs.length
        while (low < high) {
            const middle = (low + high) >> 1
            if (runs[middle].at <= offset) {
                low = middle + 1
            } else {
                high = middle
            }
        }
        return offset + (low > 0 ? runs[low - 1].removed : 0)
    }
    return { sanitized, toOriginal }
}

const LINE_BREAK = /(\r\n|\r|\n)/

/**
 * The result of a line restorer: the restored text; `shift`, which maps an offset in the input to `text` when the
 * offset is not strictly inside a restored line; and `restoredLines`, the 1-based numbers of the lines that it changed
 */
export interface RestoredLines {
    text: string
    shift: (offset: number) => number
    restoredLines: number[]
}

/**
 * Returns a function that replaces each line of its `output` that equals the shown form of a line of `original`
 * with that original line, when exactly one distinct line of `original` has that form and the form is not blank,
 * that is, not empty after `trim()`.
 * The shown form of a line is its `sanitizeInput` form, except that, when `shown` is given, the first and the last
 * line of `original` take the first and the last line of `shown`. Pass as `shown` the `sanitizeInput` form of the
 * larger text at the place of `original` when `original` is cut from it, because a character just outside
 * `original` can decide what `sanitizeInput` keeps at its start or end.
 * A line that one of the `keep` offsets falls strictly inside is left as it is.
 */
export function createLineRestorer(
    original: string,
    shown?: string
): (output: string, keep?: number[]) => RestoredLines {
    const lines = original.split(LINE_BREAK).filter((_, i) => i % 2 === 0)
    const forms = lines.map(line => sanitizeInput(line))
    if (shown !== undefined) {
        // A line between two line breaks has the same form alone and in the larger text. The first and the last lines
        // pair up also when removed characters between \r and \n give `original` more lines than `shown`.
        const shownLines = shown.split(LINE_BREAK).filter((_, i) => i % 2 === 0)
        forms[0] = shownLines[0]
        forms[forms.length - 1] = shownLines[shownLines.length - 1]
    }
    // Shown form -> its original line, or undefined when more than one distinct line has that form
    const originals = new Map<string, string | undefined>()
    lines.forEach((line, i) => {
        if (!originals.has(forms[i])) {
            originals.set(forms[i], line)
        } else if (originals.get(forms[i]) !== line) {
            originals.set(forms[i], undefined)
        }
    })
    return (output: string, keep: number[] = []) => {
        // For each restored line: its end offset in `output` and the number of units that it added
        const added: { end: number; length: number }[] = []
        const restoredLines: number[] = []
        let start = 0
        const text = output
            .split(LINE_BREAK)
            .map((part, i) => {
                const end = start + part.length
                const lineStart = start
                start = end
                const restored = i % 2 === 0 && part.trim() !== '' ? originals.get(part) : undefined
                if (restored === undefined || keep.some(offset => offset > lineStart && offset < end)) {
                    return part
                }
                added.push({ end, length: restored.length - part.length })
                if (restored !== part) {
                    restoredLines.push(i / 2 + 1)
                }
                return restored
            })
            .join('')
        const shift = (offset: number) =>
            added.reduce((sum, line) => (line.end <= offset ? sum + line.length : sum), offset)
        return { text, shift, restoredLines }
    }
}

/**
 * `keys` without the characters that `sanitizeInput` removes. A key that changes, and would then equal another key,
 * shows those characters as visible text such as <U+200B> instead, so that no value replaces another one.
 * If those labels still collide, every original '<' and removed character is escaped in all keys.
 */
function sanitizeKeys(keys: string[]): string[] {
    const sanitized = keys.map(key => sanitizeInput(key))
    if (sanitized.every((key, i) => key === keys[i])) {
        return keys
    }
    const counts = new Map<string, number>()
    for (const key of sanitized) {
        counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const escapeCharacter = (char: string) =>
        `<U+${(char.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}>`
    const escaped = sanitized.map((key, i) =>
        key !== keys[i] && (counts.get(key) ?? 0) > 1 ? replaceInvisibleCharacters(keys[i], escapeCharacter) : key
    )
    if (new Set(escaped).size === escaped.length) {
        return escaped
    }

    // Escape original characters in one pass. Generated labels must not be escaped again.
    const charactersToEscape = new RegExp(`${INVISIBLE_CHARACTERS.source}|<`, 'gu')
    return keys.map(key =>
        key.replace(charactersToEscape, (char: string, offset: number, whole: string) =>
            isPresentationSelectorOfEmoji(char, offset, whole) ? char : escapeCharacter(char)
        )
    )
}

type JsonObject = Record<string, unknown>

/** The most schemas that restorePropertyNames applies to one value */
const MAX_SCHEMAS_PER_VALUE = 64
/** The most schema entries that restorePropertyNames looks at for one value, repeated and non-schema ones included */
const MAX_SCHEMA_ENTRIES_PER_VALUE = 16 * MAX_SCHEMAS_PER_VALUE

function isJsonObject(value: unknown): value is JsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `input` with each key changed back to the property name in `schema` that it stands for, after
 * sanitizeRequestInput gave the model the property names of `schema` in their sanitized form. Use it for the input
 * of a tool, with the input schema that the request sent for the tool.
 *
 * It follows properties, additionalProperties, items, prefixItems, allOf, anyOf, oneOf and $ref pointers within
 * `schema`. A key stays as it is when it stands for no property name or for more than one, or when another key of the
 * same object keeps that property name. Returns `input` itself when no key changes.
 */
export function restorePropertyNames<T>(input: T, schema: unknown): T {
    // Schemas can change between calls, so derived name maps belong only to this invocation.
    return restoreNames(input, [schema], schema, new WeakMap()) as T
}

function restoreNames(
    value: unknown,
    schemas: unknown[],
    root: unknown,
    propertyNames: WeakMap<JsonObject, Map<string, string>>
): unknown {
    const applicable = applicableSchemas(schemas, root)
    if (applicable.length === 0) {
        return value
    }
    if (Array.isArray(value)) {
        let changed = false
        const items = value.map((item, index) => {
            const restored = restoreNames(
                item,
                applicable.flatMap(schema => itemSchemas(schema, index)),
                root,
                propertyNames
            )
            changed ||= restored !== item
            return restored
        })
        return changed ? items : value
    }
    if (!isJsonObject(value)) {
        return value
    }

    // Derive each properties object's name map once, even when many array items share it.
    const propertyMaps = applicable.flatMap(schema => {
        const properties = schema.properties
        if (!isJsonObject(properties)) {
            return []
        }
        let names = propertyNames.get(properties)
        if (!names) {
            const keys = Object.keys(properties)
            names = new Map(sanitizeKeys(keys).map((key, i) => [key, keys[i]]))
            propertyNames.set(properties, names)
        }
        return [{ properties, names }]
    })
    const additionalProperties = applicable.map(schema => schema.additionalProperties)

    // Only combine matches for input keys, not every property in every applicable schema.
    const namesByKey = new Map<string, Map<string, unknown[]>>()
    // Reserve unique destination names before restoring values. A literal escape label can reuse a name
    // that another key will release, regardless of the order of the input keys.
    const namesByInputKey = new Map<string, string>()
    const keysByName = new Map<string, string>()
    const unchangedKeys: string[] = []
    for (const key of Object.keys(value)) {
        const schemasByName = new Map<string, unknown[]>()
        for (const { properties, names } of propertyMaps) {
            const name = names.get(key)
            if (name !== undefined) {
                const propertySchemas = schemasByName.get(name) ?? []
                propertySchemas.push(properties[name])
                schemasByName.set(name, propertySchemas)
            }
        }
        if (schemasByName.size > 0) {
            namesByKey.set(key, schemasByName)
        }
        if (schemasByName.size === 1) {
            const [name] = schemasByName.keys()
            if (name !== key && !keysByName.has(name)) {
                namesByInputKey.set(key, name)
                keysByName.set(name, key)
                continue
            }
        }
        unchangedKeys.push(key)
    }
    // A key that keeps its name blocks any rename to that name, including a chain of renames.
    for (let next = 0; next < unchangedKeys.length; next++) {
        const key = keysByName.get(unchangedKeys[next])
        if (key !== undefined && namesByInputKey.delete(key)) {
            unchangedKeys.push(key)
        }
    }

    let changed = false
    const entries = Object.entries(value).map(([key, item]) => {
        const schemasByName = namesByKey.get(key)
        const name = namesByInputKey.get(key) ?? key
        const restored = restoreNames(
            item,
            schemasByName ? (schemasByName.get(name) ?? []) : additionalProperties,
            root,
            propertyNames
        )
        changed ||= name !== key || restored !== item
        return [name, restored] as const
    })
    // Object.fromEntries defines each key as a property, also a key such as __proto__
    return changed ? Object.fromEntries(entries) : value
}

/** `schemas`, the members of their allOf, anyOf and oneOf, and the schemas that their $ref pointers name */
function applicableSchemas(schemas: unknown[], root: unknown): JsonObject[] {
    const applicable: JsonObject[] = []
    const pending = schemas.slice(0, MAX_SCHEMA_ENTRIES_PER_VALUE)
    const add = (entry: unknown) => {
        if (pending.length < MAX_SCHEMA_ENTRIES_PER_VALUE) {
            pending.push(entry)
        }
    }
    for (let next = 0; next < pending.length && applicable.length < MAX_SCHEMAS_PER_VALUE; next++) {
        const schema = pending[next]
        if (!isJsonObject(schema) || applicable.includes(schema)) {
            continue
        }
        applicable.push(schema)
        if (typeof schema.$ref === 'string') {
            add(resolveSchemaPointer(schema.$ref, root))
        }
        for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
            const members = schema[keyword]
            if (Array.isArray(members)) {
                members.slice(0, MAX_SCHEMA_ENTRIES_PER_VALUE).forEach(add)
            }
        }
    }
    return applicable
}

/** The schemas of the item at `index` of an array that `schema` describes */
function itemSchemas(schema: JsonObject, index: number): unknown[] {
    const { items, prefixItems, additionalItems } = schema
    if (Array.isArray(prefixItems)) {
        return [index < prefixItems.length ? prefixItems[index] : items]
    }
    if (Array.isArray(items)) {
        return [index < items.length ? items[index] : additionalItems]
    }
    return [items]
}

/** The value that a $ref such as #/$defs/Item names within `root`, or undefined for another kind of reference */
function resolveSchemaPointer(ref: string, root: unknown): unknown {
    if (!ref.startsWith('#')) {
        return undefined
    }
    let pointer: string
    try {
        pointer = decodeURIComponent(ref.slice(1))
    } catch {
        return undefined
    }
    if (pointer !== '' && !pointer.startsWith('/')) {
        return undefined
    }
    let node = root
    for (const token of pointer.split('/').slice(1)) {
        const key = token.replace(/~1/g, '/').replace(/~0/g, '~')
        if (typeof node !== 'object' || node === null || !Object.prototype.hasOwnProperty.call(node, key)) {
            return undefined
        }
        node = (node as JsonObject)[key]
    }
    return node
}

/**
 * Sanitizes input for logging to prevent log injection attacks
 * @param input The input string to sanitize
 * @returns The sanitized string with control characters replaced
 */
export function sanitizeLogInput(input: string): string {
    // Remove newlines, carriage returns, and other control characters
    return input.replace(/[\r\n\t\x00-\x1f\x7f-\x9f]/g, '_')
}

/**
 * Recursively sanitizes the entire request input to prevent Unicode ASCII smuggling
 * @param input The request input to sanitize
 * @returns The sanitized request input
 */
export function sanitizeRequestInput(input: any): any {
    if (typeof input === 'string') {
        return sanitizeInput(input)
    }
    if (input instanceof Uint8Array) {
        // Don't sanitize binary data like images - return as-is
        return input
    }
    if (Array.isArray(input)) {
        return input.map(item => sanitizeRequestInput(item))
    }
    if (input && typeof input === 'object') {
        const entries = Object.entries(input)
        // Keys reach the model too, for example the property names of a JSON tool result
        const keys = sanitizeKeys(entries.map(([key]) => key))
        // Object.fromEntries defines each key as a property, also a key such as __proto__
        return Object.fromEntries(entries.map(([, value], i) => [keys[i], sanitizeRequestInput(value)]))
    }
    return input
}

/**
 * Whether `url` is an absolute http or https URL with a host name, no user name or password, and no backslash before
 * the first `?` or `#`: a web link that chat opens. classifyChatLink in the chat client follows the same rule, and
 * webLinkCases.json there tests both. A user name or password can make a link show one host and open another, and so
 * can a backslash before the query or fragment, which this parser reads as a slash but another URL parser may not.
 * Any host is accepted, also a loopback or private address. A source link of a response must also pass the stricter
 * isSourceLinkUrl.
 */
export function isWebUrl(url: string | undefined): boolean {
    if (!url) {
        return false
    }
    try {
        // `URL` rejects an http or https URL without a host.
        const { protocol, username, password } = new URL(url)
        return (
            (protocol === 'http:' || protocol === 'https:') &&
            !username &&
            !password &&
            // URL parsers end the host at the first ? or #, so a backslash after it cannot change the host
            !url.split(/[?#]/, 1)[0].includes('\\')
        )
    } catch {
        return false
    }
}

/**
 * A host in lower case whose last label is only digits, or 0x and any hex digits: the forms that URL tries to read as
 * a number (decimal, octal with a leading 0, or hex). URL parses a host whose last label, after at most one final dot,
 * is such a number as an IPv4 address, in any form such as 127.1, 0177.0.0.1 or 0x7f.1, and rejects the URL if that
 * fails. Only with two or more final dots does it keep the text as a name. So a host that, without its final
 * dots, ends in such a label is an IPv4 address in one of its forms, or a text that URL rejects as a host without
 * those dots, such as a.1.
 */
const NUMERIC_LAST_LABEL = /(^|\.)(\d+|0x[0-9a-f]*)$/

/**
 * The text without its final dots, in time linear in its length. A host can hold a long run of dots, and a pattern
 * such as /\.+$/ takes time that grows with the square of the length of a run of dots that does not end the text.
 */
function withoutFinalDots(text: string): string {
    let end = text.length
    while (end > 0 && text[end - 1] === '.') {
        end--
    }
    return text.slice(0, end)
}

/** Whether a host name, in any case and with or without final dots, is `localhost` or a name under it (RFC 6761) */
export function isLocalhostName(host: string): boolean {
    const name = withoutFinalDots(host.toLowerCase())
    return name === 'localhost' || name.endsWith('.localhost')
}

/**
 * Whether `url` is text and a link that chat shows as a source link of a response. Source links come from the service
 * and point to web sites, so the rule is stricter than isWebUrl: the URL must be https, and its host, read without its
 * final dots, must not be empty, `localhost` or a name under `.localhost`, must not be an IPv6 address in brackets,
 * and must not end in a label that NUMERIC_LAST_LABEL matches (as an IPv4 address does). So an IP address is not
 * accepted as the host, and neither is a name such as `a.1..`, and the host of a source link cannot be a loopback,
 * private or link-local address. The host name is not resolved, so a name that resolves to such an address is
 * accepted.
 */
export function isSourceLinkUrl(url: unknown): boolean {
    // Stored data can hold a value that is not text, which URL would read as text
    if (typeof url !== 'string' || !isWebUrl(url)) {
        return false
    }
    // isWebUrl parsed the same text, so this does not throw. URL writes the host in lower case, and an IPv6 address
    // in brackets. It keeps the final dots of a host name, also of a host of only dots.
    const { protocol, hostname } = new URL(url)
    const host = withoutFinalDots(hostname)
    return (
        protocol === 'https:' &&
        host !== '' &&
        !hostname.startsWith('[') &&
        !NUMERIC_LAST_LABEL.test(host) &&
        !isLocalhostName(host)
    )
}
