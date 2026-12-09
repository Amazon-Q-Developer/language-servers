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
import { Dirent, promises as fs } from 'fs'
import * as ignore from 'ignore'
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

/** Most files that listFilesWithGitignore lists */
const MAX_LISTED_FILES = 500_000
/**
 * Most time, in milliseconds, that one listing spends reading ignore patterns and checking paths against them.
 * The listing stops there, as it does at MAX_LISTED_FILES, so that a repository can't make it run for long. It
 * is several times what listing MAX_LISTED_FILES files takes with a few hundred ordinary patterns (about 70 s
 * on a 2.5 GHz server processor), so that it stops only a listing whose patterns are slow to match.
 */
const MAX_IGNORE_MATCHING_MS = 300_000
/**
 * How long the listing reads patterns and checks paths before it lets other work run. Reading one pattern or
 * checking one path is not split, so other work waits about this long and the time of one check, which the
 * limits on patterns below keep to tens of milliseconds.
 */
const IGNORE_MATCHING_SLICE_MS = 20
/** Deepest folder, counted from the listed folder, whose files are listed */
export const MAX_LISTED_FOLDER_DEPTH = 64
/** Longest path, relative to the listed folder, of a file that is listed or a folder that is walked */
export const MAX_LISTED_PATH_LENGTH = 1024
/** Most .gitignore files that are read in one listing */
export const MAX_IGNORE_FILES = 1000
/** Most bytes that are read from one .gitignore file */
export const MAX_IGNORE_FILE_BYTES = 256 * 1024
/** Most ignore patterns that apply to one folder, from its own .gitignore and those of the folders above it */
export const MAX_IGNORE_PATTERNS = 1000
/**
 * Longest ignore pattern that is applied: the length of the longest path that is listed. The ignore package
 * takes time that grows with the square of a pattern's length to read it, which is a minute for one line that
 * fills a .gitignore file.
 */
export const MAX_IGNORE_PATTERN_LENGTH = 1024
/**
 * Most wildcards in an ignore pattern that is applied, in the whole pattern and in one path segment. A run of
 * "*", such as "**", counts once. Patterns with more are skipped, because matching them can take seconds for
 * one path.
 */
export const MAX_PATTERN_WILDCARDS = 3
export const MAX_SEGMENT_WILDCARDS = 2
/**
 * Most ignore patterns with MAX_SEGMENT_WILDCARDS wildcards in one path segment, or MAX_PATTERN_WILDCARDS in
 * all, that apply to one folder. Matching such a pattern takes time that grows with the square of a segment's
 * length or the cube of the path's depth, so only this many are applied; the .gitignore files in use have a
 * few of them. With this limit, checking one path takes tens of milliseconds at most.
 */
export const MAX_SLOW_IGNORE_PATTERNS = 100

// Whether names match ignore patterns without regard to case: as git does by default on Windows and macOS,
// where file systems usually don't tell names of different case apart
const IGNORE_PATTERNS_IGNORE_CASE = process.platform === 'win32' || process.platform === 'darwin'

/** A set of ignore rules with no patterns yet */
function newIgnoreRules(): ignore.Ignore {
    return ignore({ ignorecase: IGNORE_PATTERNS_IGNORE_CASE })
}

// The common patterns, which always apply. A pattern for the contents of a folder, such as "**/dist/**", is
// changed to match the folder itself, so that the walk doesn't enter it; as before, it also matches a file of
// that name.
function commonListingPatterns(): string[] {
    return COMMON_GITIGNORE_PATTERNS.map(p => (p.endsWith('/**') ? p.slice(0, -3) : p))
}

// The ignore package can't match a literal "?": it turns "\?", and a "?" in a bracket expression, into a broken
// expression. So each "?" in a checked path is replaced with this private-use character, and a pattern is
// changed to match this character where it matches a literal "?" (patternForIgnore). A "?" wildcard in a
// pattern still matches it, as it matches any one character. A name that already has this character in it is
// checked as if it had a "?" there.
const QUESTION_MARK = '\uE000'

/** A path, relative to the listed folder, as the ignore package checks it */
function pathForIgnore(relativePath: string): string {
    return relativePath.replace(/\?/g, QUESTION_MARK)
}

/**
 * A character that a pattern has after a backslash, written so that the ignore package reads it literally, in
 * a bracket expression or outside one.
 * - A letter, a digit or "/" loses the backslash: the package would read "\d" or "\b" as it is read in a
 *   regular expression, and "\/" as a backslash and a slash.
 * - Outside a bracket expression, "*" and "\" are written in one, as "[\*]" and "[\\]": the package reads "\*"
 *   at the end of a pattern as a wildcard, and can't read "\\" before some characters, such as ")".
 */
function escapedForIgnore(character: string, inBracket: boolean): string {
    if (/[A-Za-z0-9/]/.test(character)) {
        return character
    }
    return !inBracket && (character === '*' || character === '\\') ? `[\\${character}]` : `\\${character}`
}

/**
 * The inside of a bracket expression of a pattern, as the ignore package can read it. It is changed to match
 * QUESTION_MARK where it matches "?": as one of its characters, or in a range such as " -~". A "*" gets a
 * backslash, because the package reads one without it as a wildcard.
 */
function bracketContentForIgnore(content: string): string {
    // The characters of the expression, and how each is written for the package
    const characters: { character: string; written: string }[] = []
    for (let i = 0; i < content.length; i++) {
        const character = content[i]
        if (character === '\\' && i + 1 < content.length) {
            characters.push({ character: content[++i], written: escapedForIgnore(content[i], true) })
        } else {
            characters.push({ character, written: character === '*' ? '\\*' : character })
        }
    }
    let out = ''
    let matchesQuestionMark = false
    for (let i = 0; i < characters.length; i++) {
        const from = characters[i]
        if (characters[i + 1]?.written !== '-' || i + 2 >= characters.length) {
            // One character
            if (from.character === '?') {
                matchesQuestionMark = true
            } else {
                out += from.written
            }
            continue
        }
        // A range. It is written as its parts below and above "/", which a bracket expression never matches
        // but the package would let it match, and below and above "?".
        const to = characters[i + 2]
        i += 2
        let lowest = from
        for (const left of ['/', '?']) {
            if (lowest.character <= left && left <= to.character) {
                if (lowest.character < left) {
                    out += `${lowest.written}-${String.fromCharCode(left.charCodeAt(0) - 1)}`
                }
                if (left === '?') {
                    matchesQuestionMark = true
                }
                const next = String.fromCharCode(left.charCodeAt(0) + 1)
                lowest = { character: next, written: next }
            }
        }
        if (lowest.character <= to.character) {
            out += `${lowest.written}-${to.written}`
        }
    }
    return matchesQuestionMark ? out + QUESTION_MARK : out
}

/**
 * Whether the ignore package can read a bracket expression with this inside as git does. It can't read a
 * negated one, such as "[!a]": it takes the "!" as one of the characters, so the pattern would match the names
 * it is meant to leave out. It can't read one that has "]" as a character, written "[]a]" or "[a\]]": it ends
 * the expression at the first "]" and gets one that matches nothing. And it doesn't read one with "/" in it
 * as a bracket expression.
 */
function isBracketContentReadAsGit(content: string): boolean {
    let backslashesAtEnd = 0
    while (content[content.length - 1 - backslashesAtEnd] === '\\') {
        backslashesAtEnd++
    }
    return (
        content !== '' &&
        content[0] !== '!' &&
        content[0] !== '^' &&
        !content.includes('/') &&
        backslashesAtEnd % 2 === 0
    )
}

/**
 * A .gitignore pattern as the ignore package can apply it, or undefined when it can't: the pattern has a
 * bracket expression that the package can't read as git does (isBracketContentReadAsGit), or a "[" with no
 * "]" after it, with which git matches nothing and the package would match some names.
 * The pattern is changed where the package would read it differently from git: "\?", and a bracket
 * expression that matches "?", such as "[?]" or "[ -~]", match QUESTION_MARK, and a character after a backslash
 * is written as escapedForIgnore says.
 */
function patternForIgnore(pattern: string): string | undefined {
    let out = ''
    for (let i = 0; i < pattern.length; i++) {
        const character = pattern[i]
        if (character === '\\' && i + 1 < pattern.length) {
            const escaped = pattern[++i]
            out += escaped === '?' ? QUESTION_MARK : escapedForIgnore(escaped, false)
            continue
        }
        if (character !== '[') {
            out += character
            continue
        }
        // A bracket expression: up to the next "]"
        const close = pattern.indexOf(']', i + 1)
        const content = close === -1 ? undefined : pattern.slice(i + 1, close)
        if (content === undefined || !isBracketContentReadAsGit(content)) {
            return undefined
        }
        out += `[${bracketContentForIgnore(content)}]`
        i = close
    }
    return out
}

/**
 * The rule for one pattern, or undefined when the ignore package can't apply the pattern: it turns a pattern
 * into a regular expression, and for some patterns the expression is not valid. A path that is checked
 * against such a rule can't be checked at all.
 */
function ruleForPattern(pattern: string): ignore.Ignore | undefined {
    const rule = newIgnoreRules().add([pattern])
    try {
        // test() makes the expression of the pattern; ignores() doesn't make the one of a negated pattern.
        // The second call, with another path, lets the JavaScript engine finish compiling the expression
        // here, pattern by pattern, and not for every pattern of the folder in the first check of a path.
        rule.test('a')
        rule.test('b')
        return rule
    } catch {
        return undefined
    }
}

/**
 * A folder path, relative to the listed folder, written as the start of a pattern that matches it literally.
 * "*", "[" and "]" are escaped with a backslash, "\" is written as "[\\]" (a trailing "\" can't be escaped with
 * a backslash), and "?" is replaced as in pathForIgnore.
 */
function folderForPattern(folderPath: string): string {
    return pathForIgnore(folderPath).replace(/[*[\]\\]/g, c => (c === '\\' ? '[\\\\]' : `\\${c}`))
}

/** The runs of "*" outside escapes in a pattern, in total and at most in one path segment */
function countWildcards(pattern: string): { total: number; inSegment: number } {
    let total = 0
    let current = 0
    let inSegment = 0
    let inRun = false
    for (let i = 0; i < pattern.length; i++) {
        const character = pattern[i]
        if (character === '*') {
            if (!inRun) {
                total++
                current++
                inSegment = Math.max(inSegment, current)
            }
            inRun = true
            continue
        }
        inRun = false
        if (character === '\\') {
            i++
        } else if (character === '/') {
            current = 0
        }
    }
    return { total, inSegment }
}

/**
 * A pattern line of a .gitignore file in the folder at folderPath (relative to the listed folder, with /
 * separators), as a pattern that applies from the listed folder, or undefined when the ignore package can't
 * apply it (see patternForIgnore). As in .gitignore, a pattern with a slash before its end is relative to its
 * folder, and any other pattern matches at any depth below its folder.
 */
function patternFromListedFolder(line: string, folderPath: string): string | undefined {
    const negative = line.startsWith('!')
    // Consecutive "**" segments match what one does. The ignore package would read a "**" after a leading "**/"
    // as "*", so they are written as one.
    let pattern = (negative ? line.slice(1) : line).replace(/(^|\/)\*\*(?:\/\*\*)+(?=\/|\s*$)/g, '$1**')
    // "**/" at the end of a pattern matches the folders at any depth below the one before it. The ignore
    // package would match that one too, and leave out its files, so the pattern is written with "*/" after it.
    if (/(^|\/)\*\*\/\s*$/.test(pattern)) {
        pattern = `${pattern.trimEnd()}*/`
    }
    let prefix = ''
    if (folderPath === '') {
        // "/**" matches everything, as "**" does. The package would match the names in the listed folder only.
        if (/^\/\*\*\s*$/.test(pattern)) {
            pattern = '**'
        }
    } else {
        const isRelative = pattern.trimEnd().replace(/\/+$/, '').includes('/')
        if (pattern.startsWith('/')) {
            pattern = pattern.slice(1)
        }
        prefix = `/${folderForPattern(folderPath)}/${isRelative ? '' : '**/'}`
    }
    const forIgnore = patternForIgnore(pattern)
    return forIgnore === undefined ? undefined : `${negative ? '!' : ''}${prefix}${forIgnore}`
}

/** The start of a file, up to MAX_IGNORE_FILE_BYTES, without a line that the limit cuts off */
async function readIgnoreFile(filePath: string): Promise<string | undefined> {
    let handle: fs.FileHandle | undefined
    try {
        handle = await fs.open(filePath, 'r')
        const { size } = await handle.stat()
        const buffer = Buffer.alloc(Math.min(size, MAX_IGNORE_FILE_BYTES))
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
        const text = buffer.toString('utf8', 0, bytesRead)
        return size > MAX_IGNORE_FILE_BYTES ? text.slice(0, text.lastIndexOf('\n') + 1) : text
    } catch (err) {
        console.log('Preindexing walk: .gitignore file could not be read', err)
        return undefined
    } finally {
        await handle?.close()
    }
}

/**
 * Lists the files in a folder that its .gitignore files and the common ignore patterns don't exclude. The
 * .gitignore files of every folder apply, as git applies them: a pattern applies to the folder of its file
 * and the folders below it, a later pattern overrides an earlier one, a pattern in a deeper folder overrides
 * one above it, and a file in an excluded folder can't be included again. .npmignore files don't apply: they
 * say what an npm package leaves out, which is often the source folder. Links are not followed or listed.
 * Folders deeper than MAX_LISTED_FOLDER_DEPTH and paths longer than MAX_LISTED_PATH_LENGTH are not listed,
 * and ignore patterns past the limits above are skipped, so that a repository can't make the listing take
 * long. A pattern that the ignore package can't apply is skipped too. The listing lets other work run after
 * each IGNORE_MATCHING_SLICE_MS of reading patterns and checking paths, and stops after maxFiles files or
 * matchingBudgetMs of that work.
 * A tracked file that a .gitignore pattern matches isn't listed, although git keeps it. The listing with
 * fast-glob before did that only with the root .gitignore, the one it read; this one does it with the
 * .gitignore of every folder.
 * Names match patterns without regard to case on Windows and macOS, and with it elsewhere, as git does by
 * default. A "?" or a bracket expression in a pattern matches one character of a name, where git matches one
 * byte, so the two differ for a name with characters outside ASCII.
 * @param directory The absolute path of the folder.
 * @param limits The limits, which tests can lower: maxFiles (default MAX_LISTED_FILES) and matchingBudgetMs
 * (default MAX_IGNORE_MATCHING_MS).
 * @returns The absolute paths of the files.
 */
export async function listFilesWithGitignore(
    directory: string,
    limits: { maxFiles?: number; matchingBudgetMs?: number } = {}
): Promise<string[]> {
    const maxFiles = limits.maxFiles ?? MAX_LISTED_FILES
    const matchingBudgetMs = limits.matchingBudgetMs ?? MAX_IGNORE_MATCHING_MS
    const files: string[] = []
    const skipped = { ignoreFiles: 0, patterns: 0, unusablePatterns: 0 }
    let ignoreFilesRead = 0
    // Created for each listing, so that its cache of checked paths goes away with the listing
    const commonRules = newIgnoreRules().add(commonListingPatterns())
    // The time spent reading ignore patterns and checking paths against them
    let matchingMs = 0
    let sliceStarted = performance.now()
    let stopped: 'files' | 'time' | undefined

    const sliceIsOver = () => performance.now() - sliceStarted > IGNORE_MATCHING_SLICE_MS
    // Lets other work run, such as requests from the client
    const letOtherWorkRun = async () => {
        await new Promise(resolve => setImmediate(resolve))
        sliceStarted = performance.now()
    }

    // Lists the files in the folder at folderPath, relative to the listed folder. rules holds the patterns
    // of the .gitignore files that apply to the folder, written to apply from the listed folder; ruleCount and
    // slowRuleCount say how many of them count toward MAX_IGNORE_PATTERNS and MAX_SLOW_IGNORE_PATTERNS.
    const listFolder = async (
        folderPath: string,
        depth: number,
        rules: ignore.Ignore,
        ruleCount: number,
        slowRuleCount: number
    ): Promise<void> => {
        let entries: Dirent[]
        try {
            entries = await fs.readdir(path.join(directory, folderPath), { withFileTypes: true })
        } catch (err: any) {
            if (err.code !== 'ENOENT') {
                console.log('Preindexing walk: folder could not be read', err)
            }
            return
        }

        // The rules of this folder's .gitignore are added after those of the folders above it, so that they
        // override them
        const ownRules: ignore.Ignore[] = []
        let folderRuleCount = ruleCount
        let folderSlowRuleCount = slowRuleCount
        if (entries.some(entry => entry.name === '.gitignore' && entry.isFile())) {
            let content: string | undefined
            if (ignoreFilesRead < MAX_IGNORE_FILES) {
                ignoreFilesRead++
                content = await readIgnoreFile(path.join(directory, folderPath, '.gitignore'))
            } else {
                skipped.ignoreFiles++
            }
            for (const line of content?.replace(/^\uFEFF/, '').split(/\r?\n/) ?? []) {
                // A comment, or a line that names nothing: a blank one, "!" or "/". Git applies none of them;
                // the ignore package would read "!" as including every file again.
                if (line.startsWith('#') || /^!?\/*\s*$/.test(line)) {
                    continue
                }
                if (sliceIsOver()) {
                    await letOtherWorkRun()
                }
                if (folderRuleCount >= MAX_IGNORE_PATTERNS || line.length > MAX_IGNORE_PATTERN_LENGTH) {
                    skipped.patterns++
                    continue
                }
                const started = performance.now()
                const pattern = patternFromListedFolder(line, folderPath)
                const wildcards = countWildcards(pattern ?? '')
                const isSlow = wildcards.inSegment >= MAX_SEGMENT_WILDCARDS || wildcards.total >= MAX_PATTERN_WILDCARDS
                if (
                    wildcards.total > MAX_PATTERN_WILDCARDS ||
                    wildcards.inSegment > MAX_SEGMENT_WILDCARDS ||
                    (isSlow && folderSlowRuleCount >= MAX_SLOW_IGNORE_PATTERNS)
                ) {
                    skipped.patterns++
                } else {
                    // A pattern that can't be applied counts toward the limit too, so that only so many are read
                    folderRuleCount++
                    const rule = pattern === undefined ? undefined : ruleForPattern(pattern)
                    if (rule === undefined) {
                        skipped.unusablePatterns++
                    } else {
                        ownRules.push(rule)
                        folderSlowRuleCount += isSlow ? 1 : 0
                    }
                }
                matchingMs += performance.now() - started
            }
        }
        const folderRules = ownRules.length > 0 ? newIgnoreRules().add(rules).add(ownRules) : rules

        // A path that the ignore package can't check is left out
        const isIgnored = (relativePath: string) => {
            const started = performance.now()
            try {
                const checked = pathForIgnore(relativePath)
                return commonRules.ignores(checked) || folderRules.ignores(checked)
            } catch {
                return true
            } finally {
                matchingMs += performance.now() - started
            }
        }
        for (const entry of entries) {
            if (stopped) {
                return
            }
            if (files.length >= maxFiles) {
                stopped = 'files'
                return
            }
            if (matchingMs > matchingBudgetMs) {
                stopped = 'time'
                return
            }
            if (sliceIsOver()) {
                await letOtherWorkRun()
            }
            const relativePath = folderPath ? `${folderPath}/${entry.name}` : entry.name
            if (relativePath.length > MAX_LISTED_PATH_LENGTH) {
                continue
            }
            if (entry.isDirectory()) {
                if (depth < MAX_LISTED_FOLDER_DEPTH && !isIgnored(relativePath + '/')) {
                    await listFolder(relativePath, depth + 1, folderRules, folderRuleCount, folderSlowRuleCount)
                }
            } else if (entry.isFile() && !isIgnored(relativePath)) {
                files.push(path.join(directory, relativePath))
            }
        }
    }

    await listFolder('', 0, newIgnoreRules(), 0, 0)
    if (skipped.ignoreFiles > 0 || skipped.patterns > 0 || skipped.unusablePatterns > 0) {
        console.log(
            `Preindexing walk: skipped ${skipped.ignoreFiles} .gitignore files and ${skipped.patterns} ignore patterns over the limits, and ${skipped.unusablePatterns} ignore patterns that can't be applied`
        )
    }
    if (stopped) {
        console.warn(
            `Preindexing walk: stopped after ${files.length} files, ${
                stopped === 'files'
                    ? 'the most it lists'
                    : `${Math.round(matchingMs)} ms of reading and matching ignore patterns`
            }. The files after them are not listed.`
        )
    }
    return files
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
 * Sanitizes input by removing dangerous Unicode characters that could be used for ASCII smuggling
 * @param input The input string to sanitize
 * @returns The sanitized string with dangerous characters removed
 */
export function sanitizeInput(input: string, enableEscapingHTML: boolean = false): string {
    if (!input) {
        return input
    }
    if (enableEscapingHTML) {
        input = escapeHTML(input)
    }

    // Remove Unicode tag characters (U+E0000-U+E007F) used in ASCII smuggling
    // Remove other invisible/control characters that could hide content
    return input.replace(
        /[\u{E0000}-\u{E007F}\u{200B}-\u{200F}\u{2028}-\u{202F}\u{205F}-\u{206F}\u{FFF0}-\u{FFFF}]/gu,
        ''
    )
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
        const sanitized: any = {}
        for (const [key, value] of Object.entries(input)) {
            sanitized[key] = sanitizeRequestInput(value)
        }
        return sanitized
    }
    return input
}
