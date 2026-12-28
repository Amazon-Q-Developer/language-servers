import { Features } from '@aws/language-server-runtimes/server-interface/server'
import { workspaceUtils } from '@aws/lsp-core'
import { getWorkspaceFolderPaths } from '@aws/lsp-core/out/util/workspaceUtils'
import { sanitize, getUserHomeDir } from '@aws/lsp-core/out/util/path'
import * as fs from 'fs'
import * as path from 'path'
import { CommandCategory } from './executeBash'
import { EmptyPathError } from '../errors'
import { captureCheckedTarget, CheckedTarget } from './checkedFileIo'
import { ExistingFileTarget, FileUpdateOutcome } from '@aws/language-server-runtimes/server-interface'

const resolvedTargets = new WeakMap<object, { toolName: string; targets: readonly CheckedTarget[] }>()
const fileUpdates = new WeakMap<object, FileUpdateOutcome>()

/** Bind immutable checked targets to the exact object passed through the in-process runtime. */
export function withResolvedTargets<T extends object>(
    input: T,
    toolName: string,
    targets: readonly CheckedTarget[]
): T {
    const executionInput = { ...input }
    resolvedTargets.set(executionInput, {
        toolName,
        targets: Object.freeze(targets.map(target => Object.freeze({ ...target }))),
    })
    return executionInput
}

export function recordFileUpdate(input: object, outcome: FileUpdateOutcome | undefined): void {
    if (outcome) fileUpdates.set(input, outcome)
}

export function getFileUpdate(input: object): FileUpdateOutcome | undefined {
    return fileUpdates.get(input)
}

export function discardResolvedTargets(input: object): void {
    resolvedTargets.delete(input)
    fileUpdates.delete(input)
}

/** Consume the checked targets once; model fields and copied inputs cannot grant approval. */
export function requireResolvedTargets(
    input: object,
    toolName: string,
    expectedCount: number
): readonly CheckedTarget[] {
    const entry = resolvedTargets.get(input)
    if (!entry || entry.toolName !== toolName) {
        throw new Error('No checked targets for this operation.')
    }
    resolvedTargets.delete(input)
    if (expectedCount < 1 || entry.targets.length !== expectedCount) {
        throw new Error('Checked targets do not match this operation.')
    }
    return entry.targets
}

export function requireResolvedTarget(input: object, toolName: string): CheckedTarget {
    return requireResolvedTargets(input, toolName, 1)[0]
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
    return Object.assign(new Error(message), { code })
}

/**
 * Resolve a path to its canonical on-disk location in a symlink-aware way,
 * including when the final path segment is a symlink whose target does not
 * yet exist (a "dangling" symlink), or when an ancestor directory is a
 * symlink.
 *
 * Unlike fs.realpath, this does not throw for paths that do not exist yet.
 * It follows a symlink at the leaf (even a dangling one), resolves the
 * longest existing ancestor through the filesystem, then re-appends any
 * remaining not-yet-created segments. The returned path therefore reflects
 * where a subsequent read or write would actually land, so a workspace
 * boundary check cannot be fooled by an in-workspace link name whose target
 * points outside the workspace.
 *
 * Any other failure is propagated rather than recovered from, so a caller can
 * always distinguish a resolved location from one that could not be resolved.
 */
export async function resolveSymlinkAwarePath(inputPath: string): Promise<string> {
    return resolveLinksFirst(inputPath, { links: 0 }, inputPath)
}

/** The most links one resolution follows, as on Linux */
const maxSymbolicLinks = 40

/** The segments of a path, split at each separator */
function pathSegments(inputPath: string): string[] {
    return inputPath.split(process.platform === 'win32' ? /[\\/]/ : '/')
}

/** Appends path segments to a folder without normalizing them, so a ".." in them is kept */
function appendSegments(folder: string, segments: string): string {
    return folder.endsWith(path.sep) || folder.endsWith('/') ? folder + segments : folder + path.sep + segments
}

async function resolveLinksFirst(inputPath: string, state: { links: number }, original: string): Promise<string> {
    // path.resolve() applies ".." before any link is followed, but the file system follows a link
    // first: "<link>/.." is the folder above the link's target. Resolve the part before the first
    // ".." through the file system, then apply the ".." to that location.
    const segments = pathSegments(inputPath)
    const parentSegment = segments.indexOf('..')
    if (parentSegment !== -1) {
        const before = parentSegment === 0 ? '.' : segments.slice(0, parentSegment).join(path.sep) + path.sep
        const parent = path.dirname(await resolveLinksFirst(before, state, original))
        const after = segments.slice(parentSegment + 1).join(path.sep)
        return after ? resolveLinksFirst(appendSegments(parent, after), state, original) : parent
    }

    let current = path.resolve(inputPath)

    // eslint-disable-next-line no-constant-condition
    while (true) {
        let stats: fs.Stats
        try {
            stats = await fs.promises.lstat(current)
        } catch (error) {
            // Only ENOENT means "not created yet"; other errors are propagated.
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                throw error
            }
            // `current` does not exist even as a symlink: resolve its existing
            // ancestor chain (which may traverse symlinked directories) and
            // re-append the final, not-yet-created segment.
            const parent = path.dirname(current)
            if (parent === current) {
                return current
            }
            const resolvedParent = await resolveLinksFirst(parent, state, original)
            return path.join(resolvedParent, path.basename(current))
        }

        if (stats.isSymbolicLink()) {
            if (++state.links > maxSymbolicLinks) {
                throw errnoError('ELOOP', `Too many levels of symbolic links: ${original}`)
            }
            const linkTarget = await fs.promises.readlink(current)
            const next = path.isAbsolute(linkTarget) ? linkTarget : appendSegments(path.dirname(current), linkTarget)
            if (pathSegments(next).includes('..')) {
                return resolveLinksFirst(next, state, original)
            }
            current = path.resolve(next)
            continue
        }

        // `current` exists and is not a symlink: canonicalize it, which also
        // resolves any symlinked ancestor directories.
        return await fs.promises.realpath(current)
    }
}

/**
 * Resolve an input path to the canonical on-disk location a read, write, or
 * list should act on: `sanitize()` (expand `~`, make absolute) followed by
 * `resolveSymlinkAwarePath()` (follow symlinks at every segment). Tools resolve
 * through this helper so the workspace-boundary check and the operation itself
 * derive the path the same way.
 */
export async function resolveCanonicalPath(inputPath: string): Promise<string> {
    return resolveSymlinkAwarePath(sanitize(inputPath))
}

/** Whether `filePath` is a regular file (after following symlinks). Unreadable targets count as not a file. */
export async function isRegularFile(filePath: string): Promise<boolean> {
    try {
        return (await fs.promises.stat(filePath)).isFile()
    } catch {
        return false
    }
}

/**
 * Canonicalize workspace folder paths through the filesystem so boundary
 * comparisons stay accurate even when a workspace lives under a symlinked
 * directory (for example, macOS exposes temp directories under /var and /tmp
 * which are symlinks into /private). Falls back to a lexical resolve for any
 * folder that cannot be resolved.
 */
export async function canonicalizeWorkspaceFolders(workspaceFolderPaths: string[]): Promise<string[]> {
    return Promise.all(
        workspaceFolderPaths.map(async folder => {
            try {
                return await fs.promises.realpath(folder)
            } catch {
                return path.resolve(folder)
            }
        })
    )
}

/**
 * True when `canonicalPath` is a regular file reachable under more than one
 * name. The other names are not discoverable from this path — an inode has no
 * location and there is no reverse inode-to-paths lookup — so a boundary check
 * cannot prove they are inside the workspace: reading the path exposes data that
 * also lives elsewhere, and an in-place write changes it under every name.
 *
 * Directories are excluded because their link count is always above one ('.',
 * '..', and each subdirectory).
 */
export async function hasAdditionalHardLinks(canonicalPath: string): Promise<boolean> {
    try {
        const stats = await fs.promises.stat(canonicalPath)
        return stats.isFile() && stats.nlink > 1
    } catch {
        // Nothing on disk yet (for example a create), so no existing data is shared.
        return false
    }
}

/** How a tool accesses the path, which decides the wording of the prompt. */
export type FileAccessKind = 'read' | 'modify'

export const multiplyLinkedFileWarning = (access: FileAccessKind): string =>
    access === 'read'
        ? 'This file is also reachable under another name on disk, which may be outside the ' +
          'workspace. Its contents are shared with that name.'
        : 'This file is also reachable under another name on disk, which may be outside the ' +
          'workspace. Writing to it changes the contents under every name.'

/**
 * Files with more than one hard link that the user approved, per tool name, as they were when
 * approved: the identity and link count captured by the check the user was asked about.
 */
export type ApprovedLinkedFiles = ReadonlyMap<string, readonly ExistingFileTarget[]>

export const configFileWarning = 'This file is part of the Amazon Q, editor, Git, or shell configuration.'
export const uncheckedConfigLinksWarning =
    'Amazon Q could not check every link in the configuration folders of this workspace, so this file ' +
    'may be part of the Amazon Q, editor, or Git configuration.'

// Folders inside a workspace that hold Amazon Q, editor, or Git configuration: Amazon Q, VS Code, Git, Git
// hooks set up by husky, dev containers, JetBrains IDEs (.idea, and .run for shared run configurations), and
// Eclipse project settings and builders. They are searched for links as described in isInConfigFolder.
const configFolderNames = new Set([
    '.amazonq',
    '.vscode',
    '.git',
    '.husky',
    '.devcontainer',
    '.idea',
    '.run',
    '.settings',
    '.externalToolBuilders',
])

// Configuration folders that are not searched for links: Visual Studio keeps large caches in .vs, and a
// searched configuration folder with more links and folders than the search reads makes writes ask (see
// isInConfigFolder). A link inside such a folder is not resolved, but when the folder itself is a link,
// its target still counts as configuration.
const unsearchedConfigFolderNames = new Set(['.vs'])

const allConfigFolderNames = [...configFolderNames, ...unsearchedConfigFolderNames]

// Lowercase names of the configuration folders, to match a folder on a path in any case
const configFolderNameKeys = new Set(allConfigFolderNames.map(name => name.toLowerCase()))

// Lowercase names and extensions of editor configuration files in any folder of a workspace: dev
// container, Visual Studio, .NET launch and Eclipse project configuration, VS Code workspace files,
// JetBrains project files and run configurations, and Eclipse launch configurations. Also the user's
// shell startup files, which apply when the workspace is the home folder (.gitconfig files are matched
// by configFilePrefixes).
const configFileNames = new Set([
    '.devcontainer.json',
    'tasks.vs.json',
    'launch.vs.json',
    'launchsettings.json',
    '.project',
    '.cproject',
    '.factorypath',
    '.bashrc',
    '.bash_profile',
    '.bash_login',
    '.bash_logout',
    '.profile',
    '.zshrc',
    '.zshenv',
    '.zprofile',
    '.zlogin',
    '.zlogout',
])
const configFileExtensions = ['.code-workspace', '.run.xml', '.ipr', '.iws', '.launch']
// Lowercase starts of configuration file names: Git config files that a .gitconfig includes, such as
// .gitconfig.local or .gitconfig-work
const configFilePrefixes = ['.gitconfig']

// Folders of a Git directory that are not searched for links: they can be large and hold no
// configuration
const skippedGitFolders = new Set(['objects', 'lfs', 'logs', 'refs', 'rr-cache'])

// The most links and folders to read when searching one configuration folder for links, at any
// depth. Other files in the folder don't count.
const maxLinkSearchEntries = 2000
// How many folders the search reads at a time
const linkSearchConcurrency = 16
// Configuration folders whose link search stopped at that limit, logged once each
const truncatedLinkSearches = new Set<string>()

/** Thrown when the link search of a configuration folder inside the workspace stops at the limit */
class LinkSearchLimitError extends Error {}

// Rules file that Amazon Q loads from the root of each workspace folder
const rootRulesFileName = 'AmazonQ.md'

// Configuration links whose target can't be resolved, logged once each
const unresolvedConfigLinks = new Set<string>()

/**
 * Where a link in or to a configuration location resolves to, or undefined when it can't be resolved,
 * such as a link to itself or a path through a file or a folder that can't be read. Nothing can be
 * written at such a target, so the link is skipped.
 */
async function resolveConfigLinkTarget(linkPath: string, logging?: Features['logging']): Promise<string | undefined> {
    try {
        return await resolveSymlinkAwarePath(linkPath)
    } catch (error) {
        if (!unresolvedConfigLinks.has(linkPath)) {
            unresolvedConfigLinks.add(linkPath)
            logging?.debug(
                `Skipping configuration link ${linkPath}, which can't be resolved: ${(error as NodeJS.ErrnoException).code ?? 'error'}`
            )
        }
        return undefined
    }
}

/**
 * On Windows, the name that the file system opens for `name`: without trailing dots or spaces, or a
 * `:` stream suffix. Elsewhere, `name` itself.
 */
function windowsFileName(name: string): string {
    return process.platform === 'win32' ? name.replace(/:.*$/, '').replace(/[. ]+$/, '') : name
}

/**
 * True when `name` is the name of an editor configuration file (see configFileNames,
 * configFileExtensions and configFilePrefixes), compared in any case and, on Windows, as the file system opens it (see
 * windowsFileName)
 */
function isConfigFileName(name: string): boolean {
    const key = windowsFileName(name).toLowerCase()
    return (
        configFileNames.has(key) ||
        configFileExtensions.some(extension => key.endsWith(extension)) ||
        configFilePrefixes.some(prefix => key.startsWith(prefix))
    )
}

/** The path relative to `folder` when `filePath` is inside it, otherwise undefined */
function pathInside(folder: string, filePath: string): string | undefined {
    // Case-insensitive where the file system usually is, as in isSamePath
    const comparable = (value: string) =>
        process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value
    const relativePath = path.relative(comparable(folder), comparable(filePath))
    if (
        !relativePath ||
        relativePath === '..' ||
        relativePath.startsWith('..' + path.sep) ||
        path.isAbsolute(relativePath)
    ) {
        return undefined
    }
    return relativePath
}

/** The git directory that a .git file names on its `gitdir:` line */
async function resolveGitDirFile(gitFile: string): Promise<string | undefined> {
    try {
        const handle = await fs.promises.open(gitFile, 'r')
        try {
            const buffer = Buffer.alloc(4096)
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
            const firstLine = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]
            const gitDir = /^gitdir:(.*)$/.exec(firstLine)?.[1].trim()
            return gitDir ? await resolveSymlinkAwarePath(path.resolve(path.dirname(gitFile), gitDir)) : undefined
        } finally {
            await handle.close()
        }
    } catch {
        return undefined
    }
}

/**
 * Where a configuration folder entry resolves to when it is a link, or the git directory that a
 * .git file names. Undefined for an ordinary folder or a missing entry.
 */
async function resolveConfigLink(entryPath: string, logging?: Features['logging']): Promise<string | undefined> {
    let stats: fs.Stats
    try {
        stats = await fs.promises.lstat(entryPath)
    } catch {
        return undefined
    }
    if (stats.isSymbolicLink()) {
        return resolveConfigLinkTarget(entryPath, logging)
    }
    return stats.isFile() && path.basename(entryPath) === '.git' ? resolveGitDirFile(entryPath) : undefined
}

/**
 * Where the links inside a configuration folder resolve to, at any depth. The search goes breadth
 * first, so that a large folder cannot hide the links nearest the top. A folder with more links and
 * folders than the limit can't be searched in full: the search then throws LinkSearchLimitError, or
 * with `failAtLimit` false returns the links found so far. In a Git folder, the folders of a Git
 * directory (one with a HEAD entry) that hold no configuration are not searched.
 */
async function linkedLocationsInside(
    folder: string,
    isGitFolder: boolean,
    logging?: Features['logging'],
    failAtLimit = true
): Promise<string[]> {
    const links: string[] = []
    let remainingEntries = maxLinkSearchEntries
    let dirs = [folder]
    search: while (dirs.length > 0) {
        const nextDirs: string[] = []
        for (let start = 0; start < dirs.length; start += linkSearchConcurrency) {
            // A folder that can't be read has no entries to search
            const listings = await Promise.all(
                dirs.slice(start, start + linkSearchConcurrency).map(async dir => ({
                    dir,
                    entries: await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => [] as fs.Dirent[]),
                }))
            )
            for (const { dir, entries } of listings) {
                const isGitDirectory = isGitFolder && entries.some(entry => entry.name === 'HEAD')
                for (const entry of entries) {
                    const isSearchedFolder =
                        entry.isDirectory() && !(isGitDirectory && skippedGitFolders.has(entry.name))
                    if (!entry.isSymbolicLink() && !isSearchedFolder) {
                        continue
                    }
                    if (--remainingEntries < 0) {
                        if (!truncatedLinkSearches.has(folder)) {
                            truncatedLinkSearches.add(folder)
                            logging?.warn(
                                `Searched only the first ${maxLinkSearchEntries} links and folders of ${folder} for links`
                            )
                        }
                        if (failAtLimit) {
                            throw new LinkSearchLimitError(folder)
                        }
                        break search
                    }
                    const entryPath = path.join(dir, entry.name)
                    if (isSearchedFolder) {
                        nextDirs.push(entryPath)
                    } else {
                        links.push(entryPath)
                    }
                }
            }
        }
        dirs = nextDirs
    }
    const targets = await Promise.all(links.map(link => resolveConfigLinkTarget(link, logging)))
    return targets.filter((target): target is string => target !== undefined)
}

/** True for a Git directory: a folder with a HEAD file and objects and refs folders */
async function isGitDirectory(dir: string): Promise<boolean> {
    const [head, objects, refs] = await Promise.all(
        ['HEAD', 'objects', 'refs'].map(name => fs.promises.stat(path.join(dir, name)).catch(() => undefined))
    )
    return !!head?.isFile() && !!objects?.isDirectory() && !!refs?.isDirectory()
}

// Folders in .config that hold the user's Git configuration and the fish and PowerShell startup files
const userSetupConfigFolders = new Set(['git', 'fish', 'powershell'])
// Folders in Documents that hold the Windows PowerShell profiles
const powerShellProfileFolders = new Set(['powershell', 'windowspowershell'])

/**
 * True when path segments name the user's own Git configuration or shell startup files: a file in
 * .config/git, .config/fish or .config/powershell, or a PowerShell profile (a name ending with
 * profile.ps1) in Documents/PowerShell or Documents/WindowsPowerShell
 */
function isInUserSetupFolder(segments: string[]): boolean {
    const keys = segments.map(segment => windowsFileName(segment).toLowerCase())
    const last = keys.length - 1
    return (
        keys.some((key, index) => key === '.config' && userSetupConfigFolders.has(keys[index + 1])) ||
        (last >= 2 &&
            keys[last].endsWith('profile.ps1') &&
            powerShellProfileFolders.has(keys[last - 1]) &&
            keys[last - 2] === 'documents')
    )
}

// The largest Git config or commondir file read to find core.hooksPath
const maxGitFileBytes = 1024 * 1024

/** The text of a regular file no larger than maxGitFileBytes, or undefined */
async function readGitFile(filePath: string): Promise<string | undefined> {
    try {
        const stats = await fs.promises.stat(filePath)
        // Checked first so that a folder or a pipe with this name is not opened
        if (!stats.isFile() || stats.size > maxGitFileBytes) {
            return undefined
        }
        return await fs.promises.readFile(filePath, 'utf8')
    } catch {
        return undefined
    }
}

/**
 * The value that starts at `start` in Git configuration text, read as Git reads it: quotes are removed,
 * \n, \t, \b, \" and \\ are escapes, a backslash at the end of a line continues the value on the next
 * line, # or ; outside quotes starts a comment, and spaces around the value are dropped. `end` is where
 * the next line starts. The value is undefined after an escape Git does not accept.
 */
function readGitConfigValue(text: string, start: number): { value: string | undefined; end: number } {
    const escapes: Record<string, string> = { n: '\n', t: '\t', b: '\b', '"': '"', '\\': '\\' }
    let value = ''
    let spaces = ''
    let quoted = false
    let i = start
    for (; i < text.length && text[i] !== '\n'; i++) {
        const char = text[i]
        if (!quoted && (char === '#' || char === ';')) {
            const lineEnd = text.indexOf('\n', i)
            i = lineEnd === -1 ? text.length : lineEnd
            break
        }
        if (char === '\\') {
            const next = text[i + 1]
            if (next === '\n' || (next === '\r' && text[i + 2] === '\n')) {
                i += next === '\n' ? 1 : 2
                continue
            }
            if (next === undefined || !(next in escapes)) {
                const lineEnd = text.indexOf('\n', i)
                return { value: undefined, end: lineEnd === -1 ? text.length : lineEnd + 1 }
            }
            value += spaces + escapes[next]
            spaces = ''
            i++
        } else if (char === '"') {
            quoted = !quoted
            value += spaces
            spaces = ''
        } else if (!quoted && (char === ' ' || char === '\t' || char === '\r')) {
            // Spaces before the value are dropped, and spaces after it once the line ends
            spaces = value ? spaces + char : ''
        } else {
            value += spaces + char
            spaces = ''
        }
    }
    return { value, end: i + 1 }
}

/**
 * The last value of `name` (lowercase) in the section `section` (lowercase, with no subsection) of Git
 * configuration text.
 */
function gitConfigValue(text: string, section: string, name: string): string | undefined {
    let inSection = false
    let found: string | undefined
    let pos = 0
    while (pos < text.length) {
        const lineEnd = text.indexOf('\n', pos)
        const rest = text.slice(pos, lineEnd === -1 ? text.length : lineEnd + 1)
        const header = /^[ \t]*\[([^\]\n]*)\]/.exec(rest)
        if (header) {
            inSection = header[1].trim().toLowerCase() === section
            // The rest of the line may hold an entry
            pos += header[0].length
            continue
        }
        const entry = /^[ \t]*([A-Za-z][A-Za-z0-9-]*)[ \t]*=/.exec(rest)
        if (entry) {
            const { value, end } = readGitConfigValue(text, pos + entry[0].length)
            if (inSection && entry[1].toLowerCase() === name) {
                found = value
            }
            pos = end
            continue
        }
        pos += rest.length
    }
    return found
}

/** The core.hooksPath value in the Git config file at `configFile`, read as text */
async function hooksPathIn(configFile: string): Promise<string | undefined> {
    const config = await readGitFile(configFile)
    return (config === undefined ? undefined : gitConfigValue(config, 'core', 'hookspath')) || undefined
}

/**
 * The core.hooksPath value in the user's own Git config files (~/.config/git/config, then ~/.gitconfig;
 * the last one set wins, as in Git), read only from those files that are inside the workspace
 */
async function userHooksPath(
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<string | undefined> {
    let found: string | undefined
    for (const configFile of [
        path.join(getUserHomeDir(), '.config', 'git', 'config'),
        path.join(getUserHomeDir(), '.gitconfig'),
    ]) {
        const location = await resolveConfigLinkTarget(configFile, logging)
        if (location !== undefined && workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, location)) {
            found = (await hooksPathIn(location)) ?? found
        }
    }
    return found
}

/**
 * The core.hooksPath value in the Git configuration of the repository at the top of `workspaceFolder`,
 * read from the text of its config file (the shared one for a worktree) without running Git
 */
async function repositoryHooksPath(
    workspaceFolder: string,
    logging?: Features['logging']
): Promise<string | undefined> {
    const dotGit = path.join(workspaceFolder, '.git')
    const gitDir = (await resolveConfigLink(dotGit, logging)) ?? dotGit
    const commonDir = (await readGitFile(path.join(gitDir, 'commondir')))?.split(/\r?\n/, 1)[0].trim()
    return hooksPathIn(path.join(commonDir ? path.resolve(gitDir, commonDir) : gitDir, 'config'))
}

/**
 * Where a core.hooksPath value resolves to for the repository at the top of `workspaceFolder`. A relative
 * folder is taken from the top of the workspace folder, as Git takes it from the top of the working tree.
 */
function resolveHooksPath(
    hooksPath: string,
    workspaceFolder: string,
    logging?: Features['logging']
): Promise<string | undefined> {
    const folder = /^~(?=[\\/]|$)/.test(hooksPath) ? path.join(getUserHomeDir(), hooksPath.slice(1)) : hooksPath
    return resolveConfigLinkTarget(path.resolve(workspaceFolder, folder), logging)
}

/**
 * Where the hooks folders that core.hooksPath names for each workspace folder resolve to, when they are
 * inside the workspace, and where the links inside them resolve to. The value comes from the config file
 * of the repository at the top of the workspace folder, and from the user's own Git config files when
 * those are inside the workspace (see userHooksPath), since the user's value applies to the other
 * repositories there too. A hooks folder outside the workspace is left out: writes there ask anyway.
 *
 * shortcut: does not read files that a Git config file includes, a config.worktree file, or the user's
 * config files when they are outside the workspace, and reads a repository's own value only for the
 * repository at the top of each workspace folder. Read those too if a hooks folder set there should ask.
 */
async function hooksPathLocations(
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<string[]> {
    const userValue = await userHooksPath(canonicalWorkspaceFolders, logging)
    const locations = await Promise.all(
        canonicalWorkspaceFolders.map(async workspaceFolder => {
            const values = [await repositoryHooksPath(workspaceFolder, logging), userValue]
            const folders = await Promise.all(
                values.map(value => (value ? resolveHooksPath(value, workspaceFolder, logging) : undefined))
            )
            const inside = folders.filter(
                (folder): folder is string =>
                    folder !== undefined && workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, folder)
            )
            return Promise.all(
                inside.map(async folder => {
                    const isFolder = (await fs.promises.stat(folder).catch(() => undefined))?.isDirectory()
                    return [folder, ...(isFolder ? await linkedLocationsInside(folder, false, logging) : [])]
                })
            )
        })
    )
    return [...new Set(locations.flat(2))]
}

/**
 * Where the configuration folders of each workspace folder resolve to, including the git directory
 * a .git file names and the targets of links inside the folders in configFolderNames, and the global
 * configuration folder and the targets of links inside it.
 */
async function configFolderLocations(
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<string[]> {
    const locations = await Promise.all([
        ...canonicalWorkspaceFolders.flatMap(folder =>
            allConfigFolderNames.map(async name => {
                const folderPath = path.join(folder, name)
                const [location, linked] = await Promise.all([
                    resolveConfigLinkTarget(folderPath, logging),
                    resolveConfigLink(folderPath, logging),
                ])
                const searched = linked ?? location
                if (searched === undefined) {
                    return []
                }
                return [
                    ...(location === undefined ? [] : [location]),
                    searched,
                    ...(configFolderNames.has(name)
                        ? await linkedLocationsInside(searched, name === '.git', logging)
                        : []),
                ]
            })
        ),
        resolveConfigLinkTarget(path.join(getUserHomeDir(), '.aws', 'amazonq'), logging).then(async location =>
            location === undefined
                ? []
                : [
                      location,
                      // The user's own folder, not workspace content: a search that stops at the limit
                      // keeps the links it found
                      ...(await linkedLocationsInside(location, false, logging, false)),
                  ]
        ),
    ])
    return [...new Set(locations.flat())]
}

/**
 * Where a configuration folder in a folder below the top of a workspace folder resolves to, when it
 * is a link or a .git file, and, for a folder in configFolderNames, where the links inside it resolve to.
 */
async function nestedConfigFolderLocations(
    folderPath: string,
    name: string,
    logging?: Features['logging']
): Promise<string[]> {
    const linked = await resolveConfigLink(folderPath, logging)
    if (!configFolderNames.has(name)) {
        // Not searched for links
        return linked === undefined ? [] : [linked]
    }
    const searched = linked ?? folderPath
    const isFolder = (await fs.promises.stat(searched).catch(() => undefined))?.isDirectory()
    return [
        ...(linked === undefined ? [] : [linked]),
        ...(isFolder ? await linkedLocationsInside(searched, name === '.git', logging) : []),
    ]
}

/** The folders above `canonicalPath` that are inside a workspace folder, without the workspace folder itself */
function foldersAboveInWorkspace(canonicalPath: string, canonicalWorkspaceFolders: string[]): string[] {
    const folders: string[] = []
    for (
        let dir = path.dirname(canonicalPath);
        dir !== path.dirname(dir) && canonicalWorkspaceFolders.some(folder => pathInside(folder, dir) !== undefined);
        dir = path.dirname(dir)
    ) {
        folders.push(dir)
    }
    return folders
}

/**
 * Configuration locations in the folders above `canonicalPath`, inside the workspace: where
 * configuration folders there and, for the folders in configFolderNames, the links inside them resolve
 * to, the git directory a .git file there names, and any of those folders that is itself a Git
 * directory.
 */
async function configLocationsAbove(
    canonicalPath: string,
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<string[]> {
    const folders = foldersAboveInWorkspace(canonicalPath, canonicalWorkspaceFolders)
    const locations = await Promise.all([
        ...folders.flatMap(dir =>
            allConfigFolderNames.map(name => nestedConfigFolderLocations(path.join(dir, name), name, logging))
        ),
        ...folders.map(async dir => ((await isGitDirectory(dir)) ? [dir] : [])),
    ])
    return locations.flat()
}

/**
 * Where the links with an editor configuration file name (see isConfigFileName) resolve to: the links at
 * the top of each workspace folder and in the folders above `canonicalPath` inside the workspace. Links
 * inside configuration folders are handled by the link search (see isInConfigFolder). Other links with
 * these names, such as links inside .vs, are not resolved.
 */
async function configFileLinkTargets(
    canonicalPath: string,
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<string[]> {
    const folders = [
        ...new Set([
            ...canonicalWorkspaceFolders,
            ...foldersAboveInWorkspace(canonicalPath, canonicalWorkspaceFolders),
        ]),
    ]
    const targets = await Promise.all(
        folders.map(async folder => {
            // A folder that can't be read has no links to resolve
            const entries = await fs.promises.readdir(folder, { withFileTypes: true }).catch(() => [] as fs.Dirent[])
            return Promise.all(
                entries
                    .filter(entry => entry.isSymbolicLink() && isConfigFileName(entry.name))
                    .map(entry => resolveConfigLinkTarget(path.join(folder, entry.name), logging))
            )
        })
    )
    return targets.flat().filter((target): target is string => target !== undefined)
}

/**
 * True when `canonicalPath` is inside a workspace folder and is Amazon Q, editor, or Git configuration:
 * - in a configuration folder there (see configFolderNames and unsearchedConfigFolderNames), by the
 *   name of a folder on the path, or because it is where a top-level configuration folder, a link
 *   inside one, a configuration folder in a folder above the path or a link inside it, or the git
 *   directory named by a .git file resolves to. Folders in unsearchedConfigFolderNames are not
 *   searched for links inside them.
 * - an editor configuration file by its name or by the name it is requested as (see
 *   isConfigFileName), or the file that a link with such a name resolves to, when the link is at the
 *   top of a workspace folder or in a folder above the path
 * - in a Git directory, such as a bare repository or the Git directory of a nested repository
 * - the user's own Git configuration or shell startup files in .config or Documents (see
 *   isInUserSetupFolder)
 * - in the hooks folder that core.hooksPath of the repository at the top of a workspace folder names,
 *   or where a link inside it resolves to (see hooksPathLocations)
 * - the AmazonQ.md rules file at the root of a workspace folder, or the file it links to
 * - in the global Amazon Q configuration folder (~/.aws/amazonq), or where a link inside it resolves
 *   to, when the workspace includes it
 *
 * Returns 'uncheckedLinks' for any other path inside a workspace folder when a configuration folder
 * that is searched for this path (one at the top of a workspace folder, or one in a folder above the
 * path) holds more links and folders than the search reads, because a link that the search didn't reach
 * may point to the path.
 */
async function isInConfigFolder(
    inputPath: string,
    canonicalPath: string,
    workspaceFolders: string[],
    canonicalWorkspaceFolders: string[],
    logging?: Features['logging']
): Promise<'configuration' | 'uncheckedLinks' | false> {
    // Paths outside the workspace keep the outside-workspace prompt
    if (!workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, canonicalPath)) {
        return false
    }

    const hasConfigName = (folder: string, filePath: string) => {
        const segments = pathInside(folder, filePath)?.split(/[\\/]/)
        return (
            segments !== undefined &&
            (segments.some(segment => configFolderNameKeys.has(windowsFileName(segment).toLowerCase())) ||
                isConfigFileName(segments[segments.length - 1]) ||
                isInUserSetupFolder(segments))
        )
    }
    const inputFullPath = path.resolve(sanitize(inputPath))
    const folders = [...new Set([...workspaceFolders, ...canonicalWorkspaceFolders])]
    if (folders.some(folder => hasConfigName(folder, canonicalPath) || hasConfigName(folder, inputFullPath))) {
        return 'configuration'
    }

    const found = await Promise.all([
        configFolderLocations(canonicalWorkspaceFolders, logging),
        configLocationsAbove(canonicalPath, canonicalWorkspaceFolders, logging),
        Promise.all(
            canonicalWorkspaceFolders.map(folder =>
                resolveConfigLinkTarget(path.join(folder, rootRulesFileName), logging)
            )
        ),
        configFileLinkTargets(canonicalPath, canonicalWorkspaceFolders, logging),
        hooksPathLocations(canonicalWorkspaceFolders, logging),
    ]).catch(error => {
        if (error instanceof LinkSearchLimitError) {
            return undefined
        }
        throw error
    })
    if (!found) {
        return 'uncheckedLinks'
    }
    const [locations, linkedAbove, rootRulesFiles, rootConfigFileTargets, hooksFolders] = found
    const isConfigFile = (configFile: string | undefined) =>
        configFile !== undefined &&
        isSamePath(path.dirname(configFile), path.dirname(canonicalPath)) &&
        isSamePath(path.basename(configFile), windowsFileName(path.basename(canonicalPath)))
    const isConfiguration =
        [...locations, ...linkedAbove, ...hooksFolders].some(
            location => isSamePath(location, canonicalPath) || pathInside(location, canonicalPath) !== undefined
        ) || [...rootRulesFiles, ...rootConfigFileTargets].some(isConfigFile)
    return isConfiguration && 'configuration'
}

export interface PathAcceptanceOptions {
    /**
     * Require approval for an in-workspace path that resolves to a file with
     * more than one hard link, because the file's other names may be outside
     * the workspace. Set to 'modify' by tools that write the file in place and
     * 'read' by tools that return its contents.
     */
    flagMultiplyLinkedFiles?: FileAccessKind
    /**
     * With flagMultiplyLinkedFiles, a file with more than one hard link needs no approval only when
     * it is listed here for the tool: the same file, with no more names than when it was approved.
     */
    approvedLinkedFiles?: ApprovedLinkedFiles
    /**
     * Require approval for Amazon Q, editor, or Git configuration inside the workspace (see
     * isInConfigFolder), unless that exact path is approved. This includes every path inside the
     * workspace while a configuration folder at the top of a workspace folder that is searched for
     * links holds more links and folders than are searched, and every path below a folder whose own
     * searched configuration folder holds that many. Set by tools that modify files.
     */
    flagConfigFiles?: boolean
}

/**
 * True when the target is a file the user approved for the tool while it had more than one
 * hard link, and it is still the same file with no more names. A target without a captured
 * identity, as on Windows, is never covered.
 */
function isApprovedLinkedFile(target: CheckedTarget, toolName: string, approved?: ApprovedLinkedFiles): boolean {
    if (target.state !== 'existing') {
        return false
    }
    return (approved?.get(toolName) ?? []).some(
        file =>
            isSamePath(normalizePathSeparators(file.path), normalizePathSeparators(target.path)) &&
            file.dev === target.dev &&
            file.ino === target.ino &&
            BigInt(target.linkCount) <= BigInt(file.linkCount)
    )
}

interface Output<Kind, Content> {
    kind: Kind
    content: Content
    success?: boolean
}

export interface InvokeOutput {
    output: Output<'text', string> | Output<'json', object>
    /** Internal bookkeeping removed by the tool server before returning model output. */
    fileUpdate?: FileUpdateOutcome
}

export interface CommandValidation {
    requiresAcceptance: boolean
    warning?: string
    commandCategory?: CommandCategory
    /**
     * Why acceptance is required, when the reason is not simply that the path
     * lies outside the workspace. The confirmation prompt uses this to describe
     * the right situation: a multiply linked path, a configuration file or a
     * path that needs an approval of the exact path (see needsExactApproval) is
     * inside the workspace, so the usual "outside of your workspace" wording
     * would be wrong.
     */
    acceptanceReason?: 'multiplyLinkedFile' | 'configFile' | 'exactApprovalPath'
    /**
     * The canonical on-disk paths the check evaluated, in input order. Callers
     * that go on to act on these paths must use exactly these values rather
     * than resolving the input again, so the operation lands where the check
     * looked.
     */
    canonicalPaths?: string[]
    checkedTargets?: readonly CheckedTarget[]
    validationError?: Error
    /**
     * Paths to record as approved when the user allows the prompt and the tool succeeds. Set by
     * executeBash to the cwd, only for an out-of-workspace prompt while the cwd is outside the
     * workspace, so a prompt for another reason does not allow the cwd for later commands.
     */
    approvalPaths?: readonly string[]
}

export async function validatePath(path: string, exists: (p: string) => Promise<boolean>) {
    if (!path || path.trim().length === 0) {
        throw new Error('Path cannot be empty.')
    }
    // Check the location the tool will actually operate on. Checking the raw
    // input instead would resolve `~` relative to the process working
    // directory, while the approval check and the operation expand it to the
    // home directory, so validation could pass or fail on a different file.
    const pathExists = await exists(await resolveCanonicalPath(path))
    if (!pathExists) {
        throw new Error(`Path "${path}" does not exist or cannot be accessed.`)
    }
}

export class ToolApprovalException extends Error {
    public override readonly message: string
    public readonly shouldShowMessage: boolean

    constructor(message: string = 'Tool execution invalidated', shouldShowMessage: boolean = true) {
        super(message)
        this.message = message
        this.shouldShowMessage = shouldShowMessage
    }
}
export interface ExplanatoryParams {
    explanation?: string
}

export enum OutputKind {
    Text = 'text',
    Json = 'json',
}

/**
 * Path separators written the way `ChatSessionService.addApprovedPath` stores
 * them, so the approval check and the recorded form agree. Without this, a
 * Windows path recorded as `C:/project/file.ts` is never recognised when it
 * comes back as `C:\project\file.ts`, and the user is asked about the same
 * file on every call.
 */
function normalizePathSeparators(filePath: string): string {
    return filePath.replace(/\\/g, '/')
}

/**
 * Whether two paths name the same file. `isParentFolder` is a strict ancestor
 * check — it reports two equal paths as unrelated — so identity is compared
 * separately. Case is ignored on the platforms whose filesystems ignore it,
 * which is the precedent `isParentFolder` already follows, and a trailing
 * separator does not change identity.
 */
export function isSamePath(left: string, right: string): boolean {
    const comparable = (value: string) => {
        const normalized = path.normalize(value).replace(/[\\/]+$/, '')
        return process.platform === 'win32' || process.platform === 'darwin' ? normalized.toLowerCase() : normalized
    }

    return comparable(left) === comparable(right)
}

/**
 * Checks if this exact path, rather than one of its parent directories, has been approved for a specific tool
 */
export function isPathExactlyApproved(
    filePath: string,
    toolName: string,
    approvedPaths?: Map<string, Set<string>>
): boolean {
    const toolPaths = approvedPaths?.get(toolName)
    if (!toolPaths || toolPaths.size === 0) {
        return false
    }

    const normalizedFilePath = normalizePathSeparators(filePath)
    return [...toolPaths].some(approvedPath => isSamePath(normalizePathSeparators(approvedPath), normalizedFilePath))
}

/**
 * Checks if a path has already been approved for a specific tool
 * @param path The path to check
 * @param toolName The name of the tool requesting access
 * @param approvedPaths Map of tool names to their approved paths
 * @returns True if the path or any parent directory has been approved for this tool
 */
export function isPathApproved(filePath: string, toolName: string, approvedPaths?: Map<string, Set<string>>): boolean {
    if (!approvedPaths || approvedPaths.size === 0) {
        return false
    }

    const toolPaths = approvedPaths.get(toolName)
    if (!toolPaths || toolPaths.size === 0) {
        return false
    }

    // Normalize path separators for consistent comparison
    const normalizedFilePath = normalizePathSeparators(filePath)

    // Check if the exact path is approved for this tool
    if (toolPaths.has(filePath) || toolPaths.has(normalizedFilePath)) {
        return true
    }

    // Check if any approved path is the file itself or one of its parents
    for (const approvedPath of toolPaths) {
        const normalizedApprovedPath = normalizePathSeparators(approvedPath)

        // The approval may be for this very file, which isParentFolder does
        // not report, and the two forms may differ only in case or a trailing
        // separator.
        if (isSamePath(normalizedApprovedPath, normalizedFilePath)) {
            return true
        }

        // Check using the isParentFolder utility
        if (workspaceUtils.isParentFolder(normalizedApprovedPath, normalizedFilePath)) {
            return true
        }

        // Also check with trailing slash variations to ensure consistency
        if (normalizedApprovedPath.endsWith('/')) {
            // Try without trailing slash
            const withoutSlash = normalizedApprovedPath.slice(0, -1)
            if (workspaceUtils.isParentFolder(withoutSlash, normalizedFilePath)) {
                return true
            }
        } else {
            // Try with trailing slash
            const withSlash = normalizedApprovedPath + '/'
            if (workspaceUtils.isParentFolder(withSlash, normalizedFilePath)) {
                return true
            }
        }
    }

    return false
}

/**
 * Shared implementation to check if a file path requires user acceptance.
 * Returns true when the file is not resolvable within our workspace (i.e., is outside of our workspace).
 * If the path or one of its parent directories has already been approved (in approvedPaths), returns false.
 * A credential or system path (see needsExactApproval) returns false only when that exact path has been approved,
 * inside the workspace too.
 * With flagConfigFiles, a configuration file in the workspace returns false only when that exact path has been approved.
 * With flagMultiplyLinkedFiles, a file with more than one hard link returns true unless it is listed in
 * approvedLinkedFiles; an approval of the path or a folder above it does not cover it.
 *
 * @param path The file path to check
 * @param toolName The name of the tool requesting access
 * @param workspace The workspace feature to get workspace folders
 * @param logging Optional logging feature for better error reporting
 * @param approvedPaths Optional map of tool names to their approved paths
 * @param options Optional additional checks; see PathAcceptanceOptions
 * @returns CommandValidation object with requiresAcceptance flag
 */
export async function requiresPathAcceptance(
    inputPath: string,
    toolName: string,
    workspace: Features['workspace'],
    logging: Features['logging'],
    approvedPaths?: Map<string, Set<string>>,
    options?: PathAcceptanceOptions
): Promise<CommandValidation> {
    try {
        if (typeof inputPath !== 'string' || !inputPath.trim()) {
            throw new EmptyPathError()
        }
        // Canonicalize in a symlink-aware way before the workspace-boundary
        // check: a link whose name sits inside the workspace can point outside
        // it, including when the target does not exist yet (a dangling link).
        // The resolved path is returned in `canonicalPaths` so the caller acts
        // on the exact value the check evaluated instead of resolving again.
        const canonicalPath = await resolveCanonicalPath(inputPath)
        const target: CheckedTarget = options?.flagMultiplyLinkedFiles
            ? await captureCheckedTarget(workspace, canonicalPath)
            : Object.freeze({ path: canonicalPath, state: 'unverified' })
        const checked = { canonicalPaths: [canonicalPath], checkedTargets: Object.freeze([target]) }
        const isSensitive = isSensitivePath(inputPath) || isSensitivePath(canonicalPath)
        // The warning when the path is a file with more than one hard link that needs approval. Only
        // an approval of that file as it was when approved covers it (see approvedLinkedFiles).
        const linkedFileWarning = async (): Promise<string | undefined> => {
            const access = options?.flagMultiplyLinkedFiles
            if (!access || isApprovedLinkedFile(target, toolName, options?.approvedLinkedFiles)) {
                return undefined
            }
            const multiplyLinked =
                target.state === 'existing'
                    ? BigInt(target.linkCount) > 1n
                    : target.state === 'unverified' && (await hasAdditionalHardLinks(canonicalPath))
            return multiplyLinked ? multiplyLinkedFileWarning(access) : undefined
        }

        // Configuration files need an approval of the exact path
        if (options?.flagConfigFiles && !isPathExactlyApproved(canonicalPath, toolName, approvedPaths)) {
            const folders = getWorkspaceFolderPaths(workspace) ?? []
            const canonicalFolders = await canonicalizeWorkspaceFolders(folders)
            const configMatch = await isInConfigFolder(inputPath, canonicalPath, folders, canonicalFolders, logging)
            if (configMatch) {
                const configWarning = configMatch === 'configuration' ? configFileWarning : uncheckedConfigLinksWarning
                // A configuration file can also share its data with another name on disk
                const sharedFileWarning = await linkedFileWarning()
                return {
                    requiresAcceptance: true,
                    warning: sharedFileWarning ? `${configWarning}\n\n${sharedFileWarning}` : configWarning,
                    acceptanceReason: 'configFile',
                    ...checked,
                }
            }
        }

        // Credential and system paths need an approval of the exact path, inside the workspace too
        const exactApprovalOnly = needsExactApproval(inputPath) || needsExactApproval(canonicalPath)
        const isApproved = exactApprovalOnly
            ? isPathExactlyApproved(canonicalPath, toolName, approvedPaths)
            : isPathApproved(canonicalPath, toolName, approvedPaths)
        if (isApproved) {
            const warning = await linkedFileWarning()
            if (!warning) {
                return { requiresAcceptance: false, ...checked }
            }
            const isInWorkspace = workspaceUtils.isInWorkspace(
                await canonicalizeWorkspaceFolders(getWorkspaceFolderPaths(workspace)),
                canonicalPath
            )
            return {
                requiresAcceptance: true,
                warning,
                ...(isInWorkspace ? { acceptanceReason: 'multiplyLinkedFile' as const } : {}),
                ...checked,
            }
        }

        const workspaceFolders = getWorkspaceFolderPaths(workspace)
        if (!workspaceFolders || workspaceFolders.length === 0) {
            logging?.debug('No workspace folders found when checking file acceptance')
            return { requiresAcceptance: true, ...checked }
        }

        const canonicalWorkspaceFolders = await canonicalizeWorkspaceFolders(workspaceFolders)
        const inWorkspace = workspaceUtils.isInWorkspace(canonicalWorkspaceFolders, canonicalPath)
        if (inWorkspace && !exactApprovalOnly) {
            const warning = await linkedFileWarning()
            if (warning) {
                return { requiresAcceptance: true, warning, acceptanceReason: 'multiplyLinkedFile', ...checked }
            }
            return { requiresAcceptance: false, ...checked }
        }

        if (isSensitive) {
            return {
                requiresAcceptance: true,
                warning: 'Access to sensitive system files requires explicit approval',
                ...(inWorkspace ? { acceptanceReason: 'exactApprovalPath' as const } : {}),
                ...checked,
            }
        }
        return { requiresAcceptance: true, ...checked }
    } catch (error) {
        if (logging) {
            logging.error(`Error checking file acceptance: ${error}`)
        }
        // In case of error, safer to require acceptance. No canonical path is
        // returned, so a caller that needs one to proceed will refuse.
        return { requiresAcceptance: true, validationError: error instanceof Error ? error : new Error(String(error)) }
    }
}

// Folders and files that hold credentials, and system folders. Case is ignored because the file
// systems of Windows and macOS ignore it.
const exactApprovalPatterns = [
    /[\\/]\.(?:ssh|aws|azure|kube|gnupg|docker)(?:[\\/]|$)/i,
    /[\\/](?:\.config|AppData[\\/]Roaming)[\\/]gcloud(?:[\\/]|$)/i,
    /[\\/](?:\.config[\\/]gh|AppData[\\/]Roaming[\\/]GitHub CLI)[\\/]hosts\.yml$/i,
    /[\\/]Library[\\/]Keychains(?:[\\/]|$)/i,
    /[\\/](?:\.netrc|_netrc|\.git-credentials)$/i,
    /[\\/]\.env(?:\.|$)/i,
    /^(?:[\\/]private)?[\\/](?:etc|proc|sys|dev)(?:[\\/]|$)/i,
    /[\\/]Windows[\\/]System32[\\/]config(?:[\\/]|$)/i,
]

/**
 * True on Windows for a path with a segment that Windows can open under another name: one that
 * ends with a dot or a space, or that contains a colon (other than the drive).
 */
function hasAmbiguousWindowsSegment(filePath: string): boolean {
    return (
        process.platform === 'win32' &&
        filePath
            .split(/[\\/]/)
            .some(
                (segment, index) =>
                    (/[. ]$/.test(segment) && segment !== '.' && segment !== '..') ||
                    (segment.includes(':') && !(index === 0 && /^[a-z]:$/i.test(segment)))
            )
    )
}

/**
 * True for a path in a folder or file that holds credentials (such as .ssh, .aws, .kube or .env
 * files), in a system folder, or, on Windows, with a segment that Windows can open under another
 * name. Approving a parent folder does not approve such a path; only an approval of the path
 * itself does.
 */
export function needsExactApproval(filePath: string): boolean {
    return exactApprovalPatterns.some(pattern => pattern.test(filePath)) || hasAmbiguousWindowsSegment(filePath)
}

function isSensitivePath(filePath: string): boolean {
    const normalizedPath = filePath.replace(/\\/g, '/')
    const sensitivePatterns = [
        /password/i,
        /secret/i,
        /credential/i,
        /private.*key/i,
        /\/etc\//,
        /\/proc\//,
        /\/sys\//,
        /\/dev\//,
    ]

    return needsExactApproval(filePath) || sensitivePatterns.some(pattern => pattern.test(normalizedPath))
}
