// Port from VSC https://github.com/aws/aws-toolkit-vscode/blob/741c2c481bcf0dca2d9554e32dc91d8514b1b1d1/packages/core/src/codewhispererChat/tools/executeBash.ts#L134

import {
    CommandValidation,
    ExplanatoryParams,
    InvokeOutput,
    isPathExactlyApproved,
    isSamePath,
    multiplyLinkedFileWarning,
    needsExactApproval,
    resolveSymlinkAwarePath,
    canonicalizeWorkspaceFolders,
} from './toolShared'
import { split } from 'shlex'
import { Logging } from '@aws/language-server-runtimes/server-interface'
import { CancellationError, processUtils, workspaceUtils } from '@aws/lsp-core'
import { CancellationToken } from 'vscode-languageserver'
import { ChildProcess, ChildProcessOptions } from '@aws/lsp-core/out/util/processUtils'
// eslint-disable-next-line import/no-nodejs-modules
import { isAbsolute, resolve, extname, join, parse, dirname, basename, win32 as win32Path } from 'path' // Safe to import on web since this is part of path-browserify
import { Features } from '../../types'
import { getWorkspaceFolderPaths } from '@aws/lsp-core/out/util/workspaceUtils'
// eslint-disable-next-line import/no-nodejs-modules
import { existsSync, statSync, lstatSync, accessSync, realpathSync, constants as fsConstants } from 'fs'
// eslint-disable-next-line import/no-nodejs-modules
import { homedir } from 'os'
import { parseBaseCommands } from '../utils/commandParser'
import { shellCommandBlock } from '../textFormatting'
import { BashCommandEvent, ChatTelemetryEventName } from '../../../shared/telemetry/types'

export enum CommandCategory {
    ReadOnly,
    Mutate,
    Destructive,
}

export const splitOperators = new Set(['|', '&&', '||', '>'])
export const splitOperatorsArray = Array.from(splitOperators)
export const commandCategories = new Map<string, CommandCategory>([
    // ReadOnly commands
    ['ls', CommandCategory.ReadOnly],
    ['cat', CommandCategory.ReadOnly],
    ['pwd', CommandCategory.ReadOnly],
    ['which', CommandCategory.ReadOnly],
    ['head', CommandCategory.ReadOnly],
    ['tail', CommandCategory.ReadOnly],
    ['dir', CommandCategory.ReadOnly],
    ['type', CommandCategory.ReadOnly],

    // Mutable commands
    ['chmod', CommandCategory.Mutate],
    ['curl', CommandCategory.Mutate],
    ['wget', CommandCategory.Mutate],
    ['mount', CommandCategory.Mutate],
    ['umount', CommandCategory.Mutate],
    ['systemctl', CommandCategory.Mutate],
    ['service', CommandCategory.Mutate],
    ['crontab', CommandCategory.Mutate],
    ['at', CommandCategory.Mutate],
    ['nc', CommandCategory.Mutate],
    ['ssh', CommandCategory.Mutate],
    ['scp', CommandCategory.Mutate],
    ['ftp', CommandCategory.Mutate],
    ['sftp', CommandCategory.Mutate],
    ['rsync', CommandCategory.Mutate],
    ['chroot', CommandCategory.Mutate],
    ['strace', CommandCategory.Mutate],
    ['gdb', CommandCategory.Mutate],
    ['apt', CommandCategory.Mutate],
    ['yum', CommandCategory.Mutate],
    ['dnf', CommandCategory.Mutate],
    ['pacman', CommandCategory.Mutate],
    ['exec', CommandCategory.Mutate],
    ['eval', CommandCategory.Mutate],
    ['xargs', CommandCategory.Mutate],
    ['echo', CommandCategory.Mutate],
    ['grep', CommandCategory.Mutate],
    ['find', CommandCategory.Mutate],

    // Destructive commands
    ['rm', CommandCategory.Destructive],
    ['dd', CommandCategory.Destructive],
    ['mkfs', CommandCategory.Destructive],
    ['fdisk', CommandCategory.Destructive],
    ['shutdown', CommandCategory.Destructive],
    ['reboot', CommandCategory.Destructive],
    ['poweroff', CommandCategory.Destructive],
    ['sudo', CommandCategory.Destructive],
    ['su', CommandCategory.Destructive],
    ['useradd', CommandCategory.Destructive],
    ['userdel', CommandCategory.Destructive],
    ['passwd', CommandCategory.Destructive],
    ['visudo', CommandCategory.Destructive],
    ['insmod', CommandCategory.Destructive],
    ['rmmod', CommandCategory.Destructive],
    ['modprobe', CommandCategory.Destructive],
    ['kill', CommandCategory.Destructive],
    ['killall', CommandCategory.Destructive],
    ['pkill', CommandCategory.Destructive],
    ['iptables', CommandCategory.Destructive],
    ['route', CommandCategory.Destructive],
    ['chown', CommandCategory.Destructive],
])
export const maxToolResponseSize: number = 1024 * 1024 // 1MB
export const lineCount: number = 1024
export const destructiveCommandWarningMessage = 'WARNING: Potentially destructive command detected:\n\n'
export const mutateCommandWarningMessage = 'Mutation command:\n\n'
export const outOfWorkspaceWarningmessage = 'Execution out of workspace scope:\n\n'
export const credentialFileWarningMessage =
    'WARNING: Command involves credential files that require secure permissions:\n\n'
export const binaryFileWarningMessage = 'WARNING: Command involves binary files that require secure permissions:\n\n'

/**
 * Parameters for executing a command on the system shell.
 * Works cross-platform: uses cmd.exe on Windows and bash on Unix-like systems.
 */
export interface ExecuteBashParams extends ExplanatoryParams {
    command: string
    cwd?: string
}

interface TimestampedChunk {
    timestamp: number
    isStdout: boolean
    content: string
    isFirst: boolean
}

/**
 * Output from executing a command on the system shell.
 * Format is consistent across platforms (Windows, macOS, Linux).
 */
export interface ExecuteBashOutput {
    exitStatus: string
    stdout: string
    stderr: string
}

/**
 * Static determination if the current platform should use Windows-style commands
 * true if the platform should use Windows command shell, false for Unix-like shells
 */
const IS_WINDOWS_PLATFORM = process.platform === 'win32'

/**
 * Splits a command into its words. cmd.exe does not read "\" as an escape: it separates the
 * segments of a Windows path ("D:\data\notes.txt", "docs\notes.txt"), so on Windows each "\" is
 * kept in the word instead of being dropped as a POSIX escape.
 */
export function splitCommandWords(command: string, isWindows: boolean = IS_WINDOWS_PLATFORM): string[] {
    if (!isWindows) {
        return split(command)
    }
    // Double each "\" that split() would read as an escape (outside quotes and inside double
    // quotes), so it yields a single "\". Inside single quotes split() keeps "\" as it is.
    let kept = ''
    let quote: string | undefined
    for (const char of command) {
        if (quote) {
            quote = char === quote ? undefined : quote
        } else if (char === "'" || char === '"') {
            quote = char
        }
        kept += char === '\\' && quote !== "'" ? '\\\\' : char
    }
    return split(kept)
}

/**
 * True on Windows when the command word as written differs from the first word of
 * {@link splitCommandWords}. cmd.exe keeps quotes in the command word, so `d"i"r` or `dir""` is not
 * its built-in dir: it runs a program of that name from the cwd or PATH instead. Other shells
 * remove the quotes as split() does.
 */
export function commandWordChangesWhenSplit(command: string, isWindows: boolean = IS_WINDOWS_PLATFORM): boolean {
    if (!isWindows) {
        return false
    }
    const asWritten = /^[ \t\r\n]*([^ \t\r\n]*)/.exec(command)![1]
    return splitCommandWords(command, true)[0] !== asWritten
}

/**
 * The words cmd.exe passes to a built-in command such as type or dir. Outside double quotes it ends a
 * word at a space, a tab, ",", ";", "=" and a few other separators, and it drops the double quotes.
 * A single quote is a plain character to cmd.exe, so `'a,\data\notes.txt,'b` holds the word
 * `\data\notes.txt`.
 */
export function cmdExeWords(command: string): string[] {
    const words: string[] = []
    let word = ''
    let quoted = false
    for (const char of command) {
        if (char === '"') {
            quoted = !quoted
        } else if (!quoted && /[ \t,;=\v\f\u00a0\u00ff]/.test(char)) {
            if (word) {
                words.push(word)
            }
            word = ''
        } else {
            word += char
        }
    }
    if (word) {
        words.push(word)
    }
    return words
}

// The PATHEXT value Windows sets by default; a custom PATHEXT adds to it below
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC'

/**
 * True on Windows when the cwd has a program that cmd.exe could run for this command name, such as
 * "ls.bat" or "cat.cmd". cmd.exe looks in the cwd before PATH, so "ls" would run that program.
 * The built-in dir and type are checked the same way, which keeps one rule for every read-only name.
 */
export function hasProgramInCwd(
    name: string,
    cwd: string | undefined,
    isWindows: boolean = IS_WINDOWS_PLATFORM,
    pathExt: string | undefined = process.env.PATHEXT
): boolean {
    if (!isWindows || !cwd) {
        return false
    }
    return windowsProgramExtensions(pathExt).some(ext => existsSync(join(cwd, name + ext)))
}

/** The extensions cmd.exe tries for a command name, in lower case */
function windowsProgramExtensions(pathExt: string | undefined): string[] {
    return [
        ...new Set(
            `${DEFAULT_PATHEXT};${pathExt ?? ''}`
                .split(';')
                .filter(ext => ext.length > 0)
                .map(ext => ext.toLowerCase())
        ),
    ]
}

// The PATH bash uses when none is set
const DEFAULT_BASH_PATH = '/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin:.'

// Read-only names that the shell runs itself, without looking at PATH
const POSIX_SHELL_COMMANDS = new Set(['pwd', 'type'])
const WINDOWS_SHELL_COMMANDS = new Set(['dir', 'type'])

export interface ProgramOnPath {
    /** The file the shell starts */
    file: string
    /** True when the PATH entry that holds it is relative or empty, so it is read against the cwd */
    fromRelativeEntry: boolean
}

/**
 * The program the shell starts for a command name, found the way the shell walks PATH: the first
 * entry that holds an executable file of that name (bash), or a file of that name with a PATHEXT
 * extension (cmd.exe, which looks in the cwd first; {@link hasProgramInCwd} checks that). A relative
 * or empty entry is read against the cwd. Undefined when no entry holds one.
 */
export function findProgramOnPath(
    name: string,
    cwd: string | undefined,
    isWindows: boolean = IS_WINDOWS_PLATFORM,
    pathValue: string | undefined = process.env.PATH,
    pathExt: string | undefined = process.env.PATHEXT
): ProgramOnPath | undefined {
    const fileNames = isWindows ? windowsProgramExtensions(pathExt).map(ext => name + ext) : [name]
    const entries = isWindows ? splitWindowsPath(pathValue ?? '') : (pathValue ?? DEFAULT_BASH_PATH).split(':')
    for (const entry of entries) {
        // cmd.exe skips an empty entry; bash reads an empty one as the cwd
        if (isWindows && entry.length === 0) {
            continue
        }
        // bash expands "~" at the start of an entry; for "~name" the folder is not known here
        if (!isWindows && entry.startsWith('~') && entry !== '~' && !entry.startsWith('~/')) {
            return { file: join(entry, name), fromRelativeEntry: true }
        }
        const isAbsoluteEntry = isWindows
            ? /^(?:[a-zA-Z]:[\\/]|[\\/]{2})/.test(entry)
            : entry.startsWith('/') || entry.startsWith('~')
        const folder = isAbsoluteEntry
            ? entry.startsWith('~')
                ? join(homedir(), entry.slice(1))
                : entry
            : resolve(cwd ?? '.', entry)
        for (const fileName of fileNames) {
            const file = join(folder, fileName)
            if (isProgramFile(file, isWindows)) {
                return { file, fromRelativeEntry: !isAbsoluteEntry }
            }
        }
    }
    return undefined
}

/**
 * The entries of a Windows PATH value as cmd.exe reads them: split at each ";" outside double quotes,
 * with the quotes dropped, so "C:\a;b" is one entry
 */
export function splitWindowsPath(pathValue: string): string[] {
    const entries: string[] = []
    let entry = ''
    let quoted = false
    for (const char of pathValue) {
        if (char === '"') {
            quoted = !quoted
        } else if (char === ';' && !quoted) {
            entries.push(entry)
            entry = ''
        } else {
            entry += char
        }
    }
    entries.push(entry)
    return entries
}

/** True for a file the shell would start: not a folder, and on other systems than Windows, executable */
function isProgramFile(file: string, isWindows: boolean): boolean {
    try {
        if (statSync(file).isDirectory()) {
            return false
        }
        if (!isWindows) {
            accessSync(file, fsConstants.X_OK)
        }
        return true
    } catch {
        return false
    }
}

/**
 * True when the shell would start a read-only command name from a relative PATH entry, or from a
 * program in one of the folders (the workspace folders and the cwd), instead of the system's program.
 * The folder of the program is checked as written and with its links followed. Names the shell runs
 * itself are not looked up.
 */
export async function runsProgramFromFolders(
    name: string,
    cwd: string | undefined,
    folders: string[],
    isWindows: boolean = IS_WINDOWS_PLATFORM,
    pathValue: string | undefined = process.env.PATH,
    pathExt: string | undefined = process.env.PATHEXT,
    longName: (filePath: string) => string = withLongNames
): Promise<boolean> {
    if ((isWindows ? WINDOWS_SHELL_COMMANDS : POSIX_SHELL_COMMANDS).has(name)) {
        return false
    }
    const program = findProgramOnPath(name, cwd, isWindows, pathValue, pathExt)
    if (!program) {
        return false
    }
    if (program.fromRelativeEntry) {
        return true
    }
    const places = [
        program.file,
        join(await resolveSymlinkAwarePath(dirname(program.file)), basename(program.file)),
        await resolveSymlinkAwarePath(program.file),
        // On Windows an entry may use short (8.3) names or the \\?\ form; compare long names too
        longName(program.file),
    ]
    const allFolders = [...folders, ...folders.map(longName)]
    return places.some(place => workspaceUtils.isInWorkspace(allFolders, place))
}

/**
 * True when an approval of the cwd covers a path argument: the cwd of this command was itself
 * approved, and the argument is that folder or an entry directly in it. It does not cover folders
 * below the cwd, or the same paths named from another cwd.
 */
export function isCoveredByApprovedCwd(
    fullPath: string,
    canonicalCwd: string | undefined,
    approvedPaths: Map<string, Set<string>>
): boolean {
    return (
        canonicalCwd !== undefined &&
        isPathExactlyApproved(canonicalCwd, 'executeBash', approvedPaths) &&
        (isSamePath(fullPath, canonicalCwd) || isSamePath(dirname(fullPath), canonicalCwd))
    )
}

/**
 * True for a path argument in a folder or file that needs its own approval (needsExactApproval:
 * .ssh, .aws, .kube, .netrc, ...) when that path was not itself approved, also inside the workspace
 */
export function needsOwnApproval(
    candidate: string,
    fullPath: string,
    approvedPaths?: Map<string, Set<string>>
): boolean {
    return (
        (needsExactApproval(candidate) || needsExactApproval(fullPath)) &&
        !isPathExactlyApproved(fullPath, 'executeBash', approvedPaths)
    )
}

/**
 * True on Windows for a path with a short (8.3) name segment such as "SSH~1". Windows opens it as
 * the long name (".ssh"), which the name checks would not see.
 */
export function hasShortNameSegment(
    filePath: string,
    isWindows: boolean = IS_WINDOWS_PLATFORM,
    folders: string[] = []
): boolean {
    if (!isWindows) {
        return false
    }
    // Segments of a folder that holds the path (a workspace folder) are as the IDE gave them
    const comparable = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    const target = comparable(filePath)
    const holder = folders
        .map(comparable)
        .filter(folder => folder.length > 0 && (target === folder || target.startsWith(folder + '\\')))
        .sort((a, b) => b.length - a.length)[0]
    return filePath
        .slice(holder?.length ?? 0)
        .split(/[\\/]/)
        .some(segment => /~\d/.test(segment))
}

/**
 * Folders that every user's programs share (C:\ProgramData, C:\Users\Public), which an approval does
 * not allow as the cwd for later commands. The folders the environment names are used on any system.
 */
export function sharedDataFolders(
    env: NodeJS.ProcessEnv = process.env,
    isWindows: boolean = IS_WINDOWS_PLATFORM
): string[] {
    const drive = /^[a-zA-Z]:$/.test(env.SystemDrive ?? '') ? env.SystemDrive : 'C:'
    const fixed = isWindows ? [`${drive}\\ProgramData`, `${drive}\\Users\\Public`] : []
    return [env.ProgramData, env.ALLUSERSPROFILE, env.PUBLIC, ...fixed].filter(
        (folder): folder is string => folder !== undefined && (isAbsolute(folder) || /^[a-zA-Z]:[\\/]/.test(folder))
    )
}

/** The path with Windows short (8.3) names expanded, when it exists; otherwise the path */
function withLongNames(filePath: string): string {
    return longNameOf(filePath) ?? filePath
}

/** The path with Windows short (8.3) names expanded, or undefined when it cannot be read */
function longNameOf(filePath: string): string | undefined {
    if (!IS_WINDOWS_PLATFORM) {
        return filePath
    }
    try {
        return realpathSync.native(filePath)
    } catch {
        return undefined
    }
}

/**
 * True on Windows for a path written with a short (8.3) name segment below the folders (such as
 * "SSH~1") whose long name needs its own approval or looks like a credential file, or whose long name
 * cannot be read. Other short names, such as the temporary folder "C:\Users\RUNNER~1\...", are
 * checked as written.
 */
export function shortNameHidesProtectedPath(
    filePath: string,
    isCredentialName: (filePath: string) => boolean,
    isWindows: boolean = IS_WINDOWS_PLATFORM,
    folders: string[] = [],
    longName: (filePath: string) => string | undefined = longNameOf
): boolean {
    if (!hasShortNameSegment(filePath, isWindows, folders)) {
        return false
    }
    const long = longName(filePath)
    return long === undefined || needsExactApproval(long) || isCredentialName(long)
}

/**
 * True when `folder` is, on disk, the same folder as `other` or a folder above it. Device and inode
 * are compared, so another spelling of the same folder that is not a link (such as the macOS path
 * /System/Volumes/Data/Users/<name> for /Users/<name>) still matches.
 */
export function isSameOrAboveOnDisk(folder: string, other: string): boolean {
    const folderId = diskId(folder)
    if (folderId === undefined) {
        return false
    }
    for (let current = other; ; current = dirname(current)) {
        if (diskId(current) === folderId) {
            return true
        }
        if (dirname(current) === current) {
            return false
        }
    }
}

function diskId(filePath: string): string | undefined {
    try {
        const stats = statSync(filePath, { bigint: true })
        return stats.ino === BigInt(0) ? undefined : `${stats.dev}:${stats.ino}`
    } catch {
        return undefined
    }
}

/**
 * The full paths of the Windows programs validate starts: where.exe and cmd.exe in System32, so a
 * where.bat or cmd.exe.bat in the server's folder or on PATH is not run. ComSpec is used only when it
 * names a cmd.exe under SystemRoot.
 */
export function windowsSystemPrograms(env: NodeJS.ProcessEnv = process.env): {
    system32: string
    where: string
    cmd: string
} {
    const systemRoot =
        env.SystemRoot && /^[a-zA-Z]:[\\/]/.test(env.SystemRoot)
            ? win32Path.normalize(env.SystemRoot).replace(/\\+$/, '')
            : 'C:\\Windows'
    const system32 = win32Path.join(systemRoot, 'System32')
    const comSpec = env.ComSpec ? win32Path.normalize(env.ComSpec) : undefined
    const cmd =
        comSpec &&
        win32Path.basename(comSpec).toLowerCase() === 'cmd.exe' &&
        comSpec.toLowerCase().startsWith(systemRoot.toLowerCase() + '\\')
            ? comSpec
            : win32Path.join(system32, 'cmd.exe')
    return { system32, where: win32Path.join(system32, 'where.exe'), cmd }
}

/** True for a command name made only of letters, digits, "_", "-" and ".", as cmd.exe built-in names are */
export function isPlainCommandName(name: string): boolean {
    return /^[A-Za-z0-9_.-]+$/.test(name)
}

/**
 * True on Windows when a path has a segment that ends in "." or a space (other than "." and "..").
 * Windows drops those characters when it opens the path ("docs." opens "docs"), while Node's path
 * functions keep them, so the checks would look at a different place than the one opened.
 */
export function hasSegmentWindowsTrims(filePath: string, isWindows: boolean = IS_WINDOWS_PLATFORM): boolean {
    return (
        isWindows &&
        filePath.split(/[\\/]/).some(segment => segment !== '.' && segment !== '..' && /[. ]$/.test(segment))
    )
}

/**
 * True on Windows for a drive-relative argument ("D:notes.txt", "D:", "e:data\notes.txt"). It names
 * a place in the current folder of that drive, not in the cwd.
 */
export function isDriveRelative(arg: string, isWindows: boolean = IS_WINDOWS_PLATFORM): boolean {
    return isWindows && /^[a-zA-Z]:(?![\\/])/.test(arg)
}

export class ExecuteBash {
    private childProcess?: ChildProcess
    private readonly logging: Features['logging']
    private readonly workspace: Features['workspace']
    private readonly telemetry: Features['telemetry']
    private readonly credentialsProvider: Features['credentialsProvider']
    private readonly features: Pick<Features, 'logging' | 'workspace' | 'telemetry' | 'credentialsProvider'> &
        Partial<Features>
    constructor(
        features: Pick<Features, 'logging' | 'workspace' | 'telemetry' | 'credentialsProvider'> & Partial<Features>
    ) {
        this.features = features
        this.logging = features.logging
        this.workspace = features.workspace
        this.telemetry = features.telemetry
        this.credentialsProvider = features.credentialsProvider
    }

    public async validate(input: ExecuteBashParams): Promise<void> {
        const command = input.command
        if (!command.trim()) {
            throw new Error('Command cannot be empty.')
        }

        const args = split(command)
        if (!args || args.length === 0) {
            throw new Error('No command found.')
        }

        try {
            await ExecuteBash.whichCommand(this.logging, args[0])
        } catch {
            throw new Error(`Command '${args[0]}' not found on PATH.`)
        }
    }

    private static handleTimestampedChunk(
        chunk: TimestampedChunk,
        stdoutBuffer: string[],
        stderrBuffer: string[],
        writer?: WritableStreamDefaultWriter
    ): void {
        const buffer = chunk.isStdout ? stdoutBuffer : stderrBuffer
        ExecuteBash.handleChunk(chunk.content, buffer, writer)
    }

    public async requiresAcceptance(
        params: ExecuteBashParams,
        approvedPaths?: Map<string, Set<string>>
    ): Promise<CommandValidation> {
        try {
            // On Windows, pre-check the raw command for backslash-based traversal patterns
            // before shlex parsing. shlex.split() treats backslashes as escape characters
            // (Unix shell semantics), which mangles Windows paths like "src\..\..\..\etc"
            // into "src......etc", hiding ".." traversal sequences from downstream checks.
            if (IS_WINDOWS_PLATFORM && /\\\.\./.test(params.command)) {
                return {
                    requiresAcceptance: true,
                    warning: outOfWorkspaceWarningmessage,
                    commandCategory: CommandCategory.ReadOnly,
                }
            }

            // Tokenization does not evaluate shell syntax. Retain the raw approval requirement,
            // including quoted or escaped markers, while collecting category and warning metadata.
            const expansionPattern = IS_WINDOWS_PLATFORM ? /[%!^*?[\]]/ : /[$`{}*?[\]]/
            const args = splitCommandWords(params.command)
            if (!args || args.length === 0) {
                return { requiresAcceptance: true }
            }
            // On Windows the command word is also checked as written: cmd.exe reads `dir""` as a program
            // name, not as its built-in dir
            const requiresShellApproval =
                expansionPattern.test(params.command) ||
                /[<>();&|\r\n]/.test(params.command) ||
                commandWordChangesWhenSplit(params.command)

            // Split commands by operators and process each segment
            let currentCmd: string[] = []
            const allCommands: string[][] = []

            for (const arg of args) {
                if (splitOperators.has(arg)) {
                    if (currentCmd.length > 0) {
                        allCommands.push(currentCmd)
                    }
                    currentCmd = []
                } else if (splitOperatorsArray.some(op => arg.includes(op))) {
                    return { requiresAcceptance: true }
                } else {
                    currentCmd.push(arg)
                }
            }

            if (currentCmd.length > 0) {
                allCommands.push(currentCmd)
            }

            // Track highest command category (ReadOnly < Mutate < Destructive)
            let highestCommandCategory = CommandCategory.ReadOnly
            let hasPathNeedingOwnApproval = false

            // Canonicalize the workspace folders once so every boundary check below
            // is symlink-aware: a workspace reached through a symlinked directory
            // (e.g. macOS /tmp -> /private/tmp) still compares correctly.
            const workspaceFolderPaths = getWorkspaceFolderPaths(this.workspace)
            const canonicalWorkspaceFolders = await canonicalizeWorkspaceFolders(workspaceFolderPaths)
            // Short (8.3) names in the workspace folder paths themselves are as the IDE gave them
            const knownFolders = [...workspaceFolderPaths, ...canonicalWorkspaceFolders]
            // The cwd, when running in it needs approval. An approval of an out-of-workspace prompt
            // allows the cwd for later commands only for a read-only command without shell syntax,
            // and only for a cwd that canAllowCwd accepts: the card does not show the cwd.
            const canonicalCwd = params.cwd ? await resolveSymlinkAwarePath(params.cwd) : undefined
            const cwdNeedingApproval = canonicalCwd
                ? this.cwdNeedingApproval(canonicalCwd, canonicalWorkspaceFolders, approvedPaths)
                : undefined
            // A program in these folders is one the user did not choose to run
            const programFolders = canonicalCwd
                ? [...canonicalWorkspaceFolders, canonicalCwd]
                : canonicalWorkspaceFolders
            const isReadOnlyCommand = allCommands.every(
                cmdArgs => commandCategories.get(cmdArgs[0]) === CommandCategory.ReadOnly
            )
            const cwdApproval =
                cwdNeedingApproval &&
                isReadOnlyCommand &&
                !requiresShellApproval &&
                (await ExecuteBash.canAllowCwd(params.cwd!, cwdNeedingApproval))
                    ? { approvalPaths: [cwdNeedingApproval] }
                    : {}

            // On Windows the arguments are also checked as cmd.exe splits them: "type README.md,\data\x"
            // opens "\data\x" as well. A command with more than one part always asks (see above).
            const cmdExeArgs = IS_WINDOWS_PLATFORM
                ? cmdExeWords(params.command)
                      .slice(1)
                      .filter(word => !args.includes(word))
                : []

            for (const cmdArgs of allCommands) {
                if (cmdArgs.length === 0) {
                    return { requiresAcceptance: true, commandCategory: highestCommandCategory }
                }

                // For each command, validate arguments for path safety within workspace
                for (const arg of cmdArgs === allCommands[0] ? [...cmdArgs, ...cmdExeArgs] : cmdArgs) {
                    // looksLikePath catches obvious paths (absolute, ./, ../, ".."
                    // traversal, Windows drive letters, tilde, ...).
                    // looksLikeRelativePath additionally catches bare relative
                    // arguments such as "notes.txt" or "sub/notes.txt" that would
                    // otherwise bypass the boundary and credential checks. Flags and
                    // plain-text tokens are intentionally not treated as paths.
                    // Tilde paths in Unix-like systems are treated as absolute paths (the shell expands
                    // them), including one after "=" or ":", which bash also expands ("a=~/notes").
                    if (!IS_WINDOWS_PLATFORM && /(^|[=:])~/.test(arg)) {
                        return {
                            requiresAcceptance: true,
                            warning: destructiveCommandWarningMessage,
                            commandCategory: CommandCategory.Destructive,
                        }
                    }

                    if (isDriveRelative(arg)) {
                        return {
                            requiresAcceptance: true,
                            warning: outOfWorkspaceWarningmessage,
                            commandCategory: highestCommandCategory,
                        }
                    }

                    if (!this.looksLikePath(arg) && !this.looksLikeRelativePath(arg, params.cwd)) {
                        continue
                    }

                    // Windows opens "docs.\notes.txt" as "docs\notes.txt", which the checks below
                    // would not look at
                    if (hasSegmentWindowsTrims(arg)) {
                        return {
                            requiresAcceptance: true,
                            warning: outOfWorkspaceWarningmessage,
                            commandCategory: highestCommandCategory,
                        }
                    }

                    // Resolve to an absolute path against cwd, then canonicalize it in
                    // a symlink-aware way (follows a symlink whose name is in-workspace
                    // but whose target is outside). The cwd and the argument are passed
                    // unnormalized, so a ".." applies after the links before it, as the
                    // shell applies it.
                    const relativeToCwd = !isAbsolute(arg) && params.cwd
                    const candidate = relativeToCwd ? resolve(params.cwd!, arg) : resolve(arg)
                    const fullPath = await resolveSymlinkAwarePath(
                        relativeToCwd ? `${params.cwd}${IS_WINDOWS_PLATFORM ? '\\' : '/'}${arg}` : arg
                    )

                    // Check if this is a credential or binary file that needs
                    // protection. The existence / regular-file guard stays on the
                    // canonical fullPath (as before), but the sensitivity
                    // heuristic considers BOTH the lexical spelling (candidate)
                    // and the canonical target (fullPath). Otherwise a symlink
                    // named ".env" or "tool.exe" whose target is an ordinary file
                    // would hide a credential/binary name behind an innocuous
                    // canonical name. This only widens the warning; approval
                    // (isPathApproved) and the workspace boundary remain
                    // canonical-only and are unchanged.
                    try {
                        if (existsSync(fullPath) && statSync(fullPath).isFile()) {
                            // Check for credential files by lexical name OR canonical target.
                            if (this.isLikelyCredentialFile(candidate) || this.isLikelyCredentialFile(fullPath)) {
                                this.logging.info(`Detected credential file in command: ${fullPath}`)
                                return {
                                    requiresAcceptance: true,
                                    warning: credentialFileWarningMessage,
                                    commandCategory: CommandCategory.Mutate,
                                }
                            }

                            // Check for binary files by lexical name OR canonical target.
                            if (this.isLikelyBinaryFile(candidate) || this.isLikelyBinaryFile(fullPath)) {
                                this.logging.info(`Detected binary file in command: ${fullPath}`)
                                return {
                                    requiresAcceptance: true,
                                    warning: binaryFileWarningMessage,
                                    commandCategory: CommandCategory.Mutate,
                                }
                            }
                        }
                    } catch (err) {
                        // Ignore errors for files that don't exist or can't be accessed
                        this.logging.debug(`Error checking file ${fullPath}: ${(err as Error).message}`)
                    }

                    // A file that shares its data with another name on disk, which may be outside the
                    // workspace, needs approval wherever it is
                    if (ExecuteBash.hasOtherNames(fullPath)) {
                        return {
                            requiresAcceptance: true,
                            warning: multiplyLinkedFileWarning(isReadOnlyCommand ? 'read' : 'modify'),
                            commandCategory: highestCommandCategory,
                        }
                    }

                    // Windows opens "SSH~1\id_ed25519" as ".ssh\id_ed25519", which the name checks
                    // would not see. It asks after the file checks above, so their warning is kept.
                    if (
                        shortNameHidesProtectedPath(
                            candidate,
                            p => this.isLikelyCredentialFile(p),
                            IS_WINDOWS_PLATFORM,
                            knownFolders
                        )
                    ) {
                        return {
                            requiresAcceptance: true,
                            warning: outOfWorkspaceWarningmessage,
                            commandCategory: highestCommandCategory,
                        }
                    }

                    // An approved path skips the workspace check, not the file checks above
                    if (approvedPaths && this.isApprovedArgument(candidate, fullPath, canonicalCwd, approvedPaths)) {
                        continue
                    }

                    const isInWorkspace = workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, fullPath)
                    if (!isInWorkspace) {
                        return {
                            requiresAcceptance: true,
                            warning: outOfWorkspaceWarningmessage,
                            commandCategory: highestCommandCategory,
                        }
                    }

                    // A credential folder or file in the workspace (.kube, .netrc, ...) asks as it does
                    // outside. The checks of the command below keep their own warning.
                    if (needsOwnApproval(candidate, fullPath, approvedPaths)) {
                        hasPathNeedingOwnApproval = true
                    }
                }

                const command = cmdArgs[0]
                const category = commandCategories.get(command)

                // On Windows "ls" runs an ls.bat or ls.exe in the cwd, not the ls on PATH
                if (category === CommandCategory.ReadOnly && hasProgramInCwd(command, params.cwd)) {
                    return { requiresAcceptance: true, commandCategory: highestCommandCategory }
                }

                // PATH can lead "cat" to a program in the workspace or the cwd, or to one in a relative entry
                if (
                    category === CommandCategory.ReadOnly &&
                    (await runsProgramFromFolders(command, params.cwd, programFolders))
                ) {
                    return { requiresAcceptance: true, commandCategory: highestCommandCategory }
                }

                // A recursive ls or dir that follows links lists folders that the checks above never see
                if ((command === 'ls' || command === 'dir') && ExecuteBash.listsThroughLinks(cmdArgs.slice(1))) {
                    return {
                        requiresAcceptance: true,
                        warning: outOfWorkspaceWarningmessage,
                        commandCategory: highestCommandCategory,
                    }
                }

                // Special case: curl/wget with pipes should be treated as destructive (curl | bash pattern)
                if ((command === 'curl' || command === 'wget') && params.command.includes('|')) {
                    return {
                        requiresAcceptance: true,
                        warning: 'WARNING: Downloading and piping to shell execution is dangerous:\n\n',
                        commandCategory: CommandCategory.Destructive,
                    }
                }

                // Update the highest command category if current command has higher risk
                if (category === CommandCategory.Destructive) {
                    highestCommandCategory = CommandCategory.Destructive
                } else if (
                    category === CommandCategory.Mutate &&
                    highestCommandCategory !== CommandCategory.Destructive
                ) {
                    highestCommandCategory = CommandCategory.Mutate
                }

                switch (category) {
                    case CommandCategory.Destructive:
                        return {
                            requiresAcceptance: true,
                            warning: destructiveCommandWarningMessage,
                            commandCategory: CommandCategory.Destructive,
                        }
                    case CommandCategory.Mutate:
                        return {
                            requiresAcceptance: true,
                            warning: mutateCommandWarningMessage,
                            commandCategory: CommandCategory.Mutate,
                        }
                    case CommandCategory.ReadOnly:
                        continue
                    default:
                        return {
                            requiresAcceptance: true,
                            commandCategory: highestCommandCategory,
                        }
                }
            }
            if (hasPathNeedingOwnApproval) {
                return {
                    requiresAcceptance: true,
                    warning: credentialFileWarningMessage,
                    commandCategory: CommandCategory.Mutate,
                }
            }

            // Finally, check the cwd. A command without one runs in the language server's working
            // directory, which the checks above cannot resolve arguments against. On Windows, a cwd
            // such as "<workspace>\docs." starts the command in "<workspace>\docs", which the
            // checks above did not look at.
            if (
                cwdNeedingApproval ||
                !params.cwd ||
                hasSegmentWindowsTrims(params.cwd) ||
                shortNameHidesProtectedPath(
                    params.cwd,
                    p => this.isLikelyCredentialFile(p),
                    IS_WINDOWS_PLATFORM,
                    knownFolders
                )
            ) {
                return {
                    requiresAcceptance: true,
                    warning: outOfWorkspaceWarningmessage,
                    commandCategory: highestCommandCategory,
                    ...cwdApproval,
                }
            }

            // Only simple commands that passed every check can run without approval.
            return { requiresAcceptance: requiresShellApproval, commandCategory: highestCommandCategory }
        } catch (error) {
            this.logging.warn(`Error while checking acceptance: ${(error as Error).message}`)
            return { requiresAcceptance: true, commandCategory: CommandCategory.ReadOnly }
        }
    }

    /**
     * The canonical cwd (symlink-aware, so a symlinked cwd is compared at its real location) when it
     * is outside the workspace and was not itself approved, otherwise undefined. An approved folder
     * does not cover the folders in it: the prompt names one cwd.
     */
    private cwdNeedingApproval(
        canonicalCwd: string,
        canonicalWorkspaceFolders: string[],
        approvedPaths?: Map<string, Set<string>>
    ): string | undefined {
        if (isPathExactlyApproved(canonicalCwd, 'executeBash', approvedPaths)) {
            return undefined
        }
        // Without workspace folders the cwd cannot be validated
        return workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, canonicalCwd) ? undefined : canonicalCwd
    }

    /**
     * True when an approved path covers a path argument: the path itself was approved, or the
     * approved cwd of this command holds it ({@link isCoveredByApprovedCwd}). A credential or system
     * path needs an approval of that path itself.
     */
    private isApprovedArgument(
        candidate: string,
        fullPath: string,
        canonicalCwd: string | undefined,
        approvedPaths: Map<string, Set<string>>
    ): boolean {
        if (isPathExactlyApproved(fullPath, 'executeBash', approvedPaths)) {
            return true
        }
        return (
            !needsExactApproval(candidate) &&
            !needsExactApproval(fullPath) &&
            isCoveredByApprovedCwd(fullPath, canonicalCwd, approvedPaths)
        )
    }

    /**
     * True when an approval can allow the cwd for later commands: it is not a credential or system
     * folder, a hidden folder or a folder in one, the home folder or a folder above it, a folder for
     * application data in the home folder (Library, AppData), a folder all users share
     * ({@link sharedDataFolders}), or a file system root. On Windows the
     * name checks also look at the long names of short (8.3) ones, and the home checks compare
     * folders on disk ({@link isSameOrAboveOnDisk}).
     */
    private static async canAllowCwd(cwd: string, canonicalCwd: string): Promise<boolean> {
        if (
            needsExactApproval(cwd) ||
            needsExactApproval(canonicalCwd) ||
            parse(canonicalCwd).root === canonicalCwd ||
            canonicalCwd.split(/[\\/]/).some(segment => segment.startsWith('.')) ||
            hasSegmentWindowsTrims(cwd) ||
            hasSegmentWindowsTrims(canonicalCwd) ||
            // "SSH~1" is ".ssh" on disk
            needsExactApproval(withLongNames(canonicalCwd)) ||
            withLongNames(canonicalCwd)
                .split(/[\\/]/)
                .some(segment => segment.startsWith('.'))
        ) {
            return false
        }
        const isSameOrInside = (folder: string) =>
            isSamePath(canonicalCwd, folder) ||
            workspaceUtils.isParentFolder(folder, canonicalCwd) ||
            isSameOrAboveOnDisk(folder, canonicalCwd)
        if (sharedDataFolders().some(isSameOrInside)) {
            return false
        }
        const home = homedir()
        const canonicalHome = await resolveSymlinkAwarePath(home).catch(() => home)
        return [home, canonicalHome].every(
            homeFolder =>
                !isSamePath(canonicalCwd, homeFolder) &&
                !workspaceUtils.isParentFolder(canonicalCwd, homeFolder) &&
                !isSameOrAboveOnDisk(canonicalCwd, homeFolder) &&
                !isSameOrInside(join(homeFolder, 'Library')) &&
                !isSameOrInside(join(homeFolder, 'AppData'))
        )
    }

    /** True when ls flags ask to list folders recursively and to follow links (ls -LR) */
    private static listsThroughLinks(args: string[]): boolean {
        const flags = args.slice(0, args.includes('--') ? args.indexOf('--') : undefined)
        const short = flags.filter(flag => /^-[^-]/.test(flag)).join('')
        // GNU ls also accepts a long option by a unique prefix ("--recur")
        const has = (letter: string, long: string) =>
            short.includes(letter) || flags.some(flag => flag.length > 3 && long.startsWith(flag))
        return has('R', '--recursive') && has('L', '--dereference')
    }

    /** True for a file that shares its data with another name on disk (a hard link) */
    private static hasOtherNames(filePath: string): boolean {
        try {
            const stats = statSync(filePath, { throwIfNoEntry: false })
            return stats !== undefined && stats.isFile() && stats.nlink > 1
        } catch {
            return false
        }
    }

    private looksLikePath(arg: string): boolean {
        // Detect path traversal sequences anywhere in the argument (e.g. "folder/../../../etc")
        const containsTraversal = arg.includes('..') || arg.includes('%2e%2e') || arg.includes('%2E%2E')

        if (IS_WINDOWS_PLATFORM) {
            // Windows path patterns
            return (
                containsTraversal ||
                arg.startsWith('/') ||
                arg.startsWith('./') ||
                arg.startsWith('../') ||
                arg.startsWith('\\\\') || // UNC path
                arg.startsWith('.\\') ||
                arg.startsWith('..\\') ||
                /^[a-zA-Z]:[/\\]/.test(arg) ||
                arg.startsWith('%') // Windows environment variables like %USERPROFILE%
            ) // Drive letter paths like C:\ or C:/
        } else {
            // Unix path patterns
            return (
                containsTraversal ||
                arg.startsWith('/') ||
                arg.startsWith('./') ||
                arg.startsWith('../') ||
                arg.startsWith('~')
            )
        }
    }

    /**
     * Detects bare relative path arguments that {@link looksLikePath} does not,
     * for example "notes.txt" or "sub/notes.txt". Without this, such arguments
     * skip the workspace-boundary and credential checks entirely.
     *
     * To avoid forcing harmless command flags and plain-text arguments
     * out-of-workspace, an argument is treated as a path ONLY when a cwd is
     * available to resolve it against and one of:
     *   - it contains a path separator ("sub/notes.txt"), or
     *   - it has a file extension ("notes.txt"), or
     *   - a real filesystem entry exists at cwd/arg (including a dangling
     *     symlink, detected with lstat rather than stat).
     *
     * A bare relative name resolves inside cwd, so an in-workspace file is not
     * flagged as out-of-workspace. The check exists to catch a bare name that
     * is a symlink escaping the workspace, or that targets a credential file.
     */
    private looksLikeRelativePath(arg: string, cwd?: string): boolean {
        // Without a cwd there is no base to resolve a relative argument against, so it is not
        // treated as a path. requiresAcceptance asks for approval for a command without a cwd.
        // An argument that starts with "-" is still checked: after "--", or after a file name
        // for tools that stop reading flags there, it names a file.
        if (!cwd || arg.length === 0) {
            return false
        }

        // A path separator or a file extension is a strong path signal on its own.
        if (arg.includes('/') || (IS_WINDOWS_PLATFORM && arg.includes('\\'))) {
            return true
        }
        if (extname(arg).length > 1) {
            return true
        }

        // Otherwise, only treat it as a path when a real filesystem entry exists
        // at cwd/arg. lstat (not stat) is used so a dangling symlink still counts,
        // while plain-text tokens and command names that do not exist do not.
        try {
            // Windows opens "notes." as "notes", so look for the entry it would open
            lstatSync(resolve(cwd, hasSegmentWindowsTrims(arg) ? arg.replace(/[. ]+$/, '') || arg : arg))
            return true
        } catch {
            return false
        }
    }

    // Static patterns for faster lookups - defined once, used many times
    private static readonly CREDENTIAL_PATTERNS = new Set([
        'credential',
        'secret',
        'token',
        'password',
        'key',
        'cert',
        'auth',
        '.aws',
        '.ssh',
        '.pgp',
        '.gpg',
        '.pem',
        '.crt',
        '.key',
        '.p12',
        '.pfx',
        'config.json',
        'settings.json',
        '.env',
        '.npmrc',
        '.yarnrc',
    ])

    private static readonly BINARY_EXTENSIONS_WINDOWS = new Set(['.exe', '.dll', '.bat', '.cmd'])

    /**
     * Efficiently checks if a file is likely to contain credentials based on name or extension
     * @param filePath Path to check
     * @returns true if the file likely contains credentials
     */
    private isLikelyCredentialFile(filePath: string): boolean {
        const fileName = filePath.toLowerCase()

        // Fast check using Set for O(1) lookups instead of array iteration
        for (const pattern of ExecuteBash.CREDENTIAL_PATTERNS) {
            if (fileName.includes(pattern)) {
                return true
            }
        }

        return false
    }

    /**
     * Efficiently checks if a file is a binary executable
     * @param filePath Path to check
     * @returns true if the file is likely a binary executable
     */
    private isLikelyBinaryFile(filePath: string): boolean {
        if (IS_WINDOWS_PLATFORM) {
            const ext = extname(filePath).toLowerCase()
            return ExecuteBash.BINARY_EXTENSIONS_WINDOWS.has(ext)
        }

        try {
            // Check if file exists and is executable
            const stats = statSync(filePath)
            return stats.isFile() && (stats.mode & 0o111) !== 0 // Check if any execute bit is set
        } catch (error) {
            this.logging.debug(`Failed to check if file is binary: ${filePath}, error: ${(error as Error).message}`)
            return false
        }
    }

    // TODO: generalize cancellation logic for tools.
    public async invoke(
        params: ExecuteBashParams,
        cancellationToken?: CancellationToken,
        updates?: WritableStream
    ): Promise<InvokeOutput> {
        // use absoluate file path
        const { shellName, shellFlag } = IS_WINDOWS_PLATFORM
            ? { shellName: 'C:\\Windows\\System32\\cmd.exe', shellFlag: '/c' }
            : { shellName: '/bin/bash', shellFlag: '-c' }
        this.logging.info(`Invoking ${shellName} command: "${params.command}" in cwd: "${params.cwd}"`)

        return new Promise(async (resolve, reject) => {
            let finished = false
            const abort = (err: Error) => {
                if (!finished) {
                    finished = true
                    reject(err) // <─ propagate the error to caller
                }
            }

            // Check if cancelled before starting
            if (cancellationToken?.isCancellationRequested) {
                this.logging.debug('Command execution cancelled before starting')
                return abort(new CancellationError('user'))
            }

            this.logging.debug(
                `Spawning process with command: ${shellName} ${shellFlag} "${params.command}" (cwd=${params.cwd})`
            )

            const stdoutBuffer: string[] = []
            const stderrBuffer: string[] = []

            // Use a closure boolean value firstChunk and a function to get and set its value
            let isFirstChunk = true
            const getAndSetFirstChunk = (newValue: boolean): boolean => {
                const oldValue = isFirstChunk
                isFirstChunk = newValue
                return oldValue
            }

            // Use a queue to maintain chronological order of chunks
            // This ensures that the output is processed in the exact order it was generated by the child process.
            const outputQueue: TimestampedChunk[] = []
            let processingQueue = false

            const writer = updates?.getWriter()
            // Process the queue in order
            const processQueue = () => {
                if (processingQueue || outputQueue.length === 0) {
                    return
                }

                processingQueue = true

                try {
                    // Sort by timestamp to ensure chronological order
                    outputQueue.sort((a, b) => a.timestamp - b.timestamp)

                    while (outputQueue.length > 0) {
                        const chunk = outputQueue.shift()!
                        ExecuteBash.handleTimestampedChunk(chunk, stdoutBuffer, stderrBuffer, writer)
                    }
                } finally {
                    processingQueue = false
                }
            }

            // Set up environment variables with AWS CLI identifier for CloudTrail auditability
            const env = { ...process.env }

            // Add Q Developer IDE identifier for AWS CLI commands
            // Check if command contains 'aws ' anywhere (handles multi-command scenarios)
            if (params.command.includes('aws ')) {
                let extensionVersion = 'unknown'
                try {
                    const clientInfo = this.features?.lsp?.getClientInitializeParams()?.clientInfo
                    const initOptions = this.features?.lsp?.getClientInitializeParams()?.initializationOptions
                    extensionVersion =
                        initOptions?.aws?.clientInfo?.extension?.version || clientInfo?.version || 'unknown'
                } catch {
                    extensionVersion = 'unknown'
                }
                const userAgentMetadata = `AmazonQ-For-IDE Version/${extensionVersion}`
                this.logging.info(
                    `AWS command detected: ${params.command}, setting AWS_EXECUTION_ENV to: ${userAgentMetadata}`
                )

                if (env.AWS_EXECUTION_ENV) {
                    env.AWS_EXECUTION_ENV = env.AWS_EXECUTION_ENV.trim()
                        ? `${env.AWS_EXECUTION_ENV} ${userAgentMetadata}`
                        : userAgentMetadata
                } else {
                    env.AWS_EXECUTION_ENV = userAgentMetadata
                }

                this.logging.info(`Final AWS_EXECUTION_ENV value: ${env.AWS_EXECUTION_ENV}`)
            } else {
                this.logging.debug(`Non-AWS command: ${params.command}`)
            }

            const childProcessOptions: ChildProcessOptions = {
                spawnOptions: {
                    cwd: params.cwd,
                    env,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    windowsVerbatimArguments: IS_WINDOWS_PLATFORM, // if true, then arguments are passed exactly as provided. no quoting or escaping is done.
                },
                collect: false,
                waitForStreams: true,
                onStdout: async (chunk: string) => {
                    if (cancellationToken?.isCancellationRequested) {
                        this.logging.debug('Command execution cancelled during stdout processing')
                        return abort(new CancellationError('user'))
                    }
                    const isFirst = getAndSetFirstChunk(false)
                    const timestamp = Date.now()
                    outputQueue.push({
                        timestamp,
                        isStdout: true,
                        content: chunk,
                        isFirst,
                    })
                    processQueue()
                },
                onStderr: async (chunk: string) => {
                    if (cancellationToken?.isCancellationRequested) {
                        this.logging.debug('Command execution cancelled during stderr processing')
                        return abort(new CancellationError('user'))
                    }
                    const isFirst = getAndSetFirstChunk(false)
                    const timestamp = Date.now()
                    outputQueue.push({
                        timestamp,
                        isStdout: false,
                        content: chunk,
                        isFirst,
                    })
                    processQueue()
                },
            }

            const shellArgs = IS_WINDOWS_PLATFORM
                ? ['/u', shellFlag, params.command] // Windows: no need to split arguments when using windowsVerbatimArguments: true
                : [shellFlag, params.command]

            this.childProcess = new ChildProcess(this.logging, shellName, shellArgs, childProcessOptions)

            // Set up cancellation listener
            if (cancellationToken) {
                cancellationToken.onCancellationRequested(() => {
                    this.logging.debug('cancellation detected, killing child process')

                    // Kill the process
                    this.childProcess?.stop(false, 'SIGTERM')

                    // After a short delay, force kill with SIGKILL if still running
                    setTimeout(() => {
                        if (this.childProcess && !this.childProcess.stopped) {
                            this.logging.debug('Process still running after SIGTERM, sending SIGKILL')

                            // Try to kill the process group with SIGKILL
                            this.childProcess.stop(true, 'SIGKILL')
                        }
                    }, 500)
                    // Return from the function after cancellation
                    return abort(new CancellationError('user'))
                })
            }

            let success = false
            try {
                const result = await this.childProcess.run()

                // Check if cancelled after execution
                if (cancellationToken?.isCancellationRequested) {
                    this.logging.debug('Command execution cancelled after completion')
                    return abort(new CancellationError('user'))
                }

                // A command stopped by a signal has no exit code, which is not a success
                const exitStatus = result.signal !== undefined ? -1 : (result.exitCode ?? -1)
                const stdout = stdoutBuffer.join('\n')
                const stderr = stderrBuffer.join('\n')
                success = exitStatus === 0 && !stderr
                const [stdoutTrunc, stdoutSuffix] = ExecuteBash.truncateSafelyWithSuffix(
                    stdout,
                    maxToolResponseSize / 3
                )
                const [stderrTrunc, stderrSuffix] = ExecuteBash.truncateSafelyWithSuffix(
                    stderr,
                    maxToolResponseSize / 3
                )

                const outputJson: ExecuteBashOutput = {
                    exitStatus: exitStatus.toString(),
                    stdout: stdoutTrunc + (stdoutSuffix ? ' ... truncated' : ''),
                    stderr: stderrTrunc + (stderrSuffix ? ' ... truncated' : ''),
                }

                resolve({
                    output: {
                        kind: 'json',
                        content: outputJson,
                        success,
                    },
                })
            } catch (err: any) {
                // Check if this was due to cancellation
                if (cancellationToken?.isCancellationRequested) {
                    return abort(new CancellationError('user'))
                } else {
                    this.logging.error(`Failed to execute ${shellName} command '${params.command}': ${err.message}`)
                    reject(new Error(`Failed to execute command: ${err.message}`))
                }
            } finally {
                // Extract individual base commands for telemetry purposes
                const args = split(params.command)
                const baseCommands = parseBaseCommands(args)
                baseCommands.forEach(command => {
                    const metricPayload = {
                        name: ChatTelemetryEventName.BashCommand,
                        data: {
                            credentialStartUrl: this.credentialsProvider.getConnectionMetadata()?.sso?.startUrl,
                            result: cancellationToken?.isCancellationRequested
                                ? 'Cancelled'
                                : success
                                  ? 'Succeeded'
                                  : 'Failed',
                            command: command,
                        } as BashCommandEvent,
                    }
                    this.telemetry.emitMetric(metricPayload)
                })

                await writer?.close()
                writer?.releaseLock()
            }
        })
    }

    private static handleChunk(chunk: string, buffer: string[], writer?: WritableStreamDefaultWriter<any>) {
        try {
            // Trim trailing newlines from the chunk before writing
            const trimmedChunk = chunk.replace(/\r?\n$/, '')
            void writer?.write(trimmedChunk)

            const lines = chunk.split(/\r?\n/)
            for (const line of lines) {
                buffer.push(line)
                if (buffer.length > lineCount) {
                    buffer.shift()
                }
            }
        } catch (error) {
            // Log the error but don't let it crash the process
            throw new Error('Error handling output chunk')
        }
    }

    private static truncateSafelyWithSuffix(str: string, maxLength: number): [string, boolean] {
        if (str.length > maxLength) {
            return [str.substring(0, maxLength), true]
        }
        return [str, false]
    }

    private static async whichCommand(logger: Logging, cmd: string): Promise<void> {
        if (IS_WINDOWS_PLATFORM) {
            await this.resolveWindowsCommand(logger, cmd)
        } else {
            await this.resolveUnixCommand(logger, cmd)
        }
    }

    private static async resolveWindowsCommand(logger: Logging, cmd: string): Promise<void> {
        // By full path and in System32, so a where.bat or cmd.exe.bat elsewhere is not started
        const programs = windowsSystemPrograms()
        // 1. Check for external command or alias
        try {
            const whereProc = new processUtils.ChildProcess(logger, programs.where, [cmd], {
                collect: true,
                waitForStreams: true,
                spawnOptions: { cwd: programs.system32 },
            })
            const result = await whereProc.run()
            const output = result.stdout.trim()

            if (result.exitCode === 0 && output) {
                return
            }
        } catch (err) {
            logger.debug(`'where ${cmd}' failed: ${(err as Error).message}`)
        }

        // 2. Check for built-in command. Built-in names are plain words; cmd.exe would read any other
        // character in the word as its own syntax
        try {
            if (!isPlainCommandName(cmd)) {
                throw new Error('not a plain command name')
            }
            const helpProc = new processUtils.ChildProcess(logger, programs.cmd, ['/c', 'help', cmd], {
                collect: true,
                waitForStreams: true,
                // cmd.exe finds help.exe in its cwd first
                spawnOptions: { cwd: programs.system32 },
            })
            const result = await helpProc.run()
            const output = result.stdout.trim()

            if (output && !output.includes('This command is not supported by the help utility')) {
                return
            }
        } catch (err) {
            logger.debug(`'help ${cmd}' failed: ${(err as Error).message}`)
        }

        throw new Error(`Command '${cmd}' not found as executable or Windows built-in command`)
    }

    private static async resolveUnixCommand(logger: Logging, cmd: string): Promise<void> {
        try {
            // /bin/sh by full path, as invoke starts /bin/bash, with the name as one parameter
            const proc = new processUtils.ChildProcess(logger, '/bin/sh', ['-c', 'command -v -- "$1"', 'sh', cmd], {
                collect: true,
                waitForStreams: true,
            })
            const result = await proc.run()
            const output = result.stdout.trim()

            if (result.exitCode === 0 && output) {
                return
            }
        } catch (err) {
            logger.debug(`'command -v ${cmd}' failed: ${(err as Error).message}`)
        }

        throw new Error(`Command '${cmd}' not found as executable or shell built-in`)
    }

    public async queueDescription(command: string, updates: WritableStream) {
        const writer = updates.getWriter()
        await writer.write(shellCommandBlock(command))
        await writer.close()
        writer.releaseLock()
    }

    public getSpec() {
        if (IS_WINDOWS_PLATFORM) {
            return this.getWindowsSpec()
        } else {
            return this.getMacOSSpec()
        }
    }

    private getWindowsSpec() {
        return {
            name: 'executeBash',
            description:
                'Execute the specified command on Windows cmd.exe.\n\n' +
                '## Overview\n' +
                'This tool executes commands on Windows cmd.exe and returns the output.\n\n' +
                '## Windows Commands\n' +
                "- ONLY use Windows-specific commands like 'dir', 'type', 'copy', 'move', 'del', 'mkdir'.\n" +
                "- DO NOT use -p flag with mkdir. Use 'mkdir dir1 && mkdir dir2' for multiple directories.\n" +
                "- For multiple directories, use multiple commands with && (e.g., 'mkdir main && mkdir main\\src && mkdir main\\test').\n\n" +
                '## When to use\n' +
                "- When you need to run Windows system commands that aren't covered by specialized tools.\n" +
                '- When you need to interact with Windows applications or utilities.\n' +
                '- When you need to perform Windows-specific operations.\n\n' +
                '## When not to use\n' +
                '- When specialized tools would be more appropriate for the task.\n' +
                '- When you need to perform file operations (use dedicated file tools instead).\n' +
                '- When you need to search through files (use dedicated search tools instead).\n\n' +
                '## Notes\n' +
                '- Output is limited to prevent overwhelming responses.\n',
            inputSchema: {
                type: 'object',
                properties: {
                    explanation: {
                        type: 'string',
                        description:
                            'One sentence explanation as to why this tool is being used, and how it contributes to the goal.',
                    },
                    command: {
                        type: 'string',
                        description: 'Windows command to execute in cmd.exe. Use cmd.exe syntax and commands.',
                    },
                    cwd: {
                        type: 'string',
                        description:
                            'Parameter to set the current working directory for the command execution. Use Windows path format with backslashes (e.g., C:\\Users\\username\\folder\\subfolder).',
                    },
                },
                required: ['command', 'cwd'],
            },
        } as const
    }

    private getMacOSSpec() {
        return {
            name: 'executeBash',
            description:
                'Execute the specified command on the macOS/Unix shell (bash).\n\n' +
                '## Overview\n' +
                'This tool executes commands on macOS/Unix shell and returns the output.\n\n' +
                '## macOS/Unix Commands\n' +
                "- Use Unix commands like 'ls', 'cat', 'cp', 'mv', 'rm', 'mkdir -p', 'grep', 'find'.\n\n" +
                '## When to use\n' +
                "- When you need to run Unix/macOS system commands that aren't covered by specialized tools.\n" +
                '- When you need to interact with installed applications or utilities.\n' +
                '- When you need to perform operations that require shell capabilities.\n\n' +
                '## When not to use\n' +
                '- When specialized tools would be more appropriate for the task.\n' +
                '- When you need to perform file operations (use dedicated file tools instead).\n' +
                '- When you need to search through files (use dedicated search tools instead).\n\n' +
                '## Notes\n' +
                '- Output is limited to prevent overwhelming responses.\n',
            inputSchema: {
                type: 'object',
                properties: {
                    explanation: {
                        type: 'string',
                        description:
                            'One sentence explanation as to why this tool is being used, and how it contributes to the goal.',
                    },
                    command: {
                        type: 'string',
                        description: 'Unix/macOS command to execute in bash. Use Unix-specific syntax and commands.',
                    },
                    cwd: {
                        type: 'string',
                        description: 'Parameter to set the current working directory for the command execution.',
                    },
                },
                required: ['command', 'cwd'],
            },
        } as const
    }
}
