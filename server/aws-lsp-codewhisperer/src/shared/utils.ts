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
 * Most wildcards in an ignore pattern that is applied, in the whole pattern and in one path segment. A run of
 * "*", such as "**", counts once. Patterns with more are skipped, because matching them can take seconds for
 * one path.
 */
export const MAX_PATTERN_WILDCARDS = 3
export const MAX_SEGMENT_WILDCARDS = 2

// The common patterns, which always apply. A pattern for the contents of a folder, such as "**/dist/**", is
// changed to match the folder itself, so that the walk doesn't enter it; as before, it also matches a file of
// that name.
let commonIgnore: ignore.Ignore | undefined
function getCommonIgnore(): ignore.Ignore {
    commonIgnore ??= ignore().add(COMMON_GITIGNORE_PATTERNS.map(p => (p.endsWith('/**') ? p.slice(0, -3) : p)))
    return commonIgnore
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
 * A line of a .gitignore file in the folder at folderPath (relative to the listed folder, with / separators),
 * as a pattern that applies from the listed folder, or undefined for a blank line or a comment. As in
 * .gitignore, a pattern with a slash before its end is relative to its folder, and any other pattern matches
 * at any depth below its folder.
 */
function patternFromListedFolder(line: string, folderPath: string): string | undefined {
    if (line.trim() === '' || line.startsWith('#')) {
        return undefined
    }
    if (folderPath === '') {
        return line
    }
    const negative = line.startsWith('!')
    let pattern = negative ? line.slice(1) : line
    const isRelative = pattern.trimEnd().replace(/\/+$/, '').includes('/')
    if (pattern.startsWith('/')) {
        pattern = pattern.slice(1)
    }
    const folder = folderPath.replace(/[\\*?[\]]/g, '\\$&')
    return `${negative ? '!' : ''}/${folder}/${isRelative ? '' : '**/'}${pattern}`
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
 * long.
 * @param directory The absolute path of the folder.
 * @returns The absolute paths of the files.
 */
export async function listFilesWithGitignore(directory: string): Promise<string[]> {
    const files: string[] = []
    const skipped = { ignoreFiles: 0, patterns: 0 }
    let ignoreFilesRead = 0

    // Lists the files in the folder at folderPath, relative to the listed folder. rules holds the patterns
    // of the .gitignore files that apply to the folder, written to apply from the listed folder.
    const listFolder = async (
        folderPath: string,
        depth: number,
        rules: ignore.Ignore,
        ruleCount: number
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

        // The patterns of this folder's .gitignore are added after those of the folders above it, so that they
        // override them
        const ownPatterns: string[] = []
        if (entries.some(entry => entry.name === '.gitignore' && entry.isFile())) {
            let content: string | undefined
            if (ignoreFilesRead < MAX_IGNORE_FILES) {
                ignoreFilesRead++
                content = await readIgnoreFile(path.join(directory, folderPath, '.gitignore'))
            } else {
                skipped.ignoreFiles++
            }
            for (const line of content?.replace(/^\uFEFF/, '').split(/\r?\n/) ?? []) {
                const pattern = patternFromListedFolder(line, folderPath)
                if (pattern === undefined) {
                    continue
                }
                const wildcards = countWildcards(pattern)
                if (
                    ruleCount + ownPatterns.length >= MAX_IGNORE_PATTERNS ||
                    wildcards.total > MAX_PATTERN_WILDCARDS ||
                    wildcards.inSegment > MAX_SEGMENT_WILDCARDS
                ) {
                    skipped.patterns++
                    continue
                }
                ownPatterns.push(pattern)
            }
        }
        const folderRules = ownPatterns.length > 0 ? ignore().add(rules).add(ownPatterns) : rules
        const folderRuleCount = ruleCount + ownPatterns.length

        // A path that the ignore package can't check is left out
        const isIgnored = (relativePath: string) => {
            try {
                return getCommonIgnore().ignores(relativePath) || folderRules.ignores(relativePath)
            } catch {
                return true
            }
        }
        for (const entry of entries) {
            if (files.length >= MAX_LISTED_FILES) {
                return
            }
            const relativePath = folderPath ? `${folderPath}/${entry.name}` : entry.name
            if (relativePath.length > MAX_LISTED_PATH_LENGTH) {
                continue
            }
            if (entry.isDirectory()) {
                if (depth < MAX_LISTED_FOLDER_DEPTH && !isIgnored(relativePath + '/')) {
                    await listFolder(relativePath, depth + 1, folderRules, folderRuleCount)
                }
            } else if (entry.isFile() && !isIgnored(relativePath)) {
                files.push(path.join(directory, relativePath))
            }
        }
    }

    await listFolder('', 0, ignore(), 0)
    if (skipped.ignoreFiles > 0 || skipped.patterns > 0) {
        console.log(
            `Preindexing walk: skipped ${skipped.ignoreFiles} .gitignore files and ${skipped.patterns} ignore patterns over the limits`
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
