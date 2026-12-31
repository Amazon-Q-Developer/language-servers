/*!
 * Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
 * SPDX-License-Identifier: Apache-2.0
 */

/* eslint-disable import/no-nodejs-modules */

import { Features } from '@aws/language-server-runtimes/server-interface/server'
import { SKIP_DIRECTORIES, EXTENSION_TO_LANGUAGE, CODE_REVIEW_METRICS_PARENT_NAME } from './codeReviewConstants'
import JSZip = require('jszip')
import { execFile } from 'child_process'
import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import * as https from 'https'
import { InitializeParams } from '@aws/language-server-runtimes/server-interface'
import { QClientCapabilities } from '../../../configuration/qConfigurationServer'
import { CancellationError } from '@aws/lsp-core'
import { InvokeOutput } from '../toolShared'
import { CancellationToken } from '@aws/language-server-runtimes/server-interface'
import { CodeReviewMetric } from './codeReviewTypes'

/** What one git child returned; stdout is a Buffer only when it was asked for as bytes */
interface GitResult {
    error: (Error & { code?: unknown }) | null
    stdout: string | Buffer
    stderr: string
}

/** Filter driver, configured hook and protocol names found in the config git reads */
interface ConfigNames {
    filters: string[]
    hooks: string[]
    protocols: string[]
}

/**
 * Utility functions for CodeReview
 */
export class CodeReviewUtils {
    /**
     * Check if a file should be skipped during zip creation
     * @param fileName Name of the file to check
     * @returns True if the file should be skipped, false otherwise
     */
    public static shouldSkipFile(fileName: string): boolean {
        const extension = path.extname(fileName).toLowerCase()
        if (!extension || extension.trim() === '') {
            return true
        } else {
            return !EXTENSION_TO_LANGUAGE.hasOwnProperty(extension)
        }
    }

    /**
     * Get language of a file based on extension
     * @param fileName Name of the file
     * @returns Language of file
     */
    public static getFileLanguage(fileName: string): string {
        const extension = path.extname(fileName).toLowerCase()
        return EXTENSION_TO_LANGUAGE[extension]
    }

    /**
     * Check if a directory should be skipped during zip creation
     * @param dirName Name of the directory to check
     * @returns True if the directory should be skipped, false otherwise
     */
    public static shouldSkipDirectory(dirName: string): boolean {
        return SKIP_DIRECTORIES.includes(dirName)
    }

    /**
     * Get the folder path from a file or folder path
     * @param inputPath Path to a file or folder
     * @returns The folder path
     */
    public static getFolderPath(inputPath: string): string {
        // Remove trailing slash and get dirname
        const cleanPath = inputPath.replace(/\/$/, '')

        // If it's a file (has extension), get its directory
        // If it's a directory (no extension), return it as-is
        return path.extname(cleanPath) ? path.dirname(cleanPath) : cleanPath
    }

    /**
     * Log a summary of the zip archive contents
     * @param zip JSZip instance to analyze
     * @param logging Logging interface
     */
    public static logZipSummary(zip: JSZip, logging: Features['logging']): void {
        try {
            const files = Object.keys(zip.files)
            const fileCount = files.filter(f => !zip.files[f].dir).length
            const folderCount = files.filter(f => zip.files[f].dir).length

            logging.info(`Zip summary: ${fileCount} files, ${folderCount} folders`)

            // Log the top-level structure
            const topLevel = files
                .filter(path => !path.includes('/') || path.split('/').length === 2)
                .map(path => `  - ${path}${zip.files[path].dir ? '/' : ''}`)
                .join('\n')

            logging.info(`Zip structure:\n${topLevel}`)
        } catch (error) {
            logging.warn(`Failed to generate zip summary: ${error}`)
        }
    }

    /**
     * Generate a unique client token for the request
     * @returns A unique string token
     */
    public static generateClientToken(): string {
        return `code-scan-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`
    }

    /**
     * Wrap a filesystem path as a literal git pathspec.
     *
     * The ":(literal)" prefix tells git to match the path exactly and to NOT
     * interpret pathspec "magic" (a leading ':') or glob wildcards ('*', '?',
     * '[', ']') that may appear in the path. Callers always pass the result
     * after a "--" separator so git treats it as a path, never as an option
     * or revision.
     *
     * @param artifactPath Path to a file or folder
     * @returns The path as a literal git pathspec
     */
    public static toLiteralPathspec(artifactPath: string): string {
        return `:(literal)${artifactPath}`
    }

    /**
     * Options placed before every git subcommand. safe.bareRepository=explicit
     * (git 2.38+) makes Git refuse a repository it finds in a folder not named
     * .git; core.fsmonitor= keeps Git from starting an fsmonitor program on any
     * version. protocol.allow=never keeps a diff in a partial clone from
     * fetching missing objects, which would start the transport programs the
     * config names; such a file gets no diff. Command-line config outranks the
     * repository's own config.
     *
     * A per-protocol `protocol.<name>.allow` key in any config still wins over
     * protocol.allow, so each such name in config is also set to never (see
     * {@link readConfigNames}). GIT_ALLOW_PROTOCOL is never set, and one in this
     * process's environment is removed (see {@link gitEnv}): while it is set git
     * ignores every protocol.* key, and its empty value allows the transport
     * named "". The environment entries added are {@link GIT_ENV}.
     */
    public static readonly GIT_FIXED_OPTIONS = [
        '-c',
        'safe.bareRepository=explicit',
        '-c',
        'core.fsmonitor=',
        '-c',
        'protocol.allow=never',
    ]

    /**
     * Environment entries added for every git child (see {@link gitEnv}).
     * GIT_NO_LAZY_FETCH=1 (git 2.45+) turns off fetching missing objects in a
     * partial clone, on top of the protocol options in {@link GIT_FIXED_OPTIONS}.
     */
    public static readonly GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
        GIT_NO_LAZY_FETCH: '1',
    })

    /** Environment entries never passed on to git; see {@link gitEnv}. */
    private static readonly GIT_ENV_REMOVED = ['GIT_CONFIG', 'GIT_ALLOW_PROTOCOL']

    /** Upper bound for one git call; a call that runs longer is stopped and yields no diff. */
    public static readonly GIT_TIMEOUT_MS = 30_000

    /** Folder checks still running, by cwd; see {@link executeGitCommand}. */
    private static readonly pendingFolderChecks = new Map<string, Promise<boolean>>()

    /** Git lookups by PATH, PATHEXT and the folders to pass over; see {@link findGitExecutable}. */
    private static readonly gitLookups = new Map<string, Promise<string | undefined>>()

    /** Filter driver and hook name reads still running, by cwd and workspace folders; see {@link readConfigNames}. */
    private static readonly pendingConfigReads = new Map<string, Promise<ConfigNames | undefined>>()

    /**
     * Filter driver, hook and protocol names that can be passed in a `-c` option. Git
     * splits `-c` at the first `=`, and git is started with no shell, so other
     * text, spaces and non-ASCII letters included, reaches git as the same
     * UTF-8 bytes. The config listing is decoded as strict UTF-8 first (see
     * {@link readConfigNames}), so a name git stores as other bytes is refused
     * there; U+FFFD is refused here too. The empty name is a real name:
     * `[filter ""]` is the driver that the attribute `filter=` (no value)
     * selects, and `[hook ""]` is a hook.
     */
    private static readonly SAFE_CONFIG_NAME = /^[^=\n\r\0\uFFFD]*$/

    /**
     * Find git on PATH the way a program lookup would, but only in absolute PATH
     * folders that are outside `skipFolders`. Relative and empty PATH entries
     * (such as `.`) are passed over, and so is a git whose real path is inside
     * `skipFolders`. On Windows only the `.com` and `.exe` extensions of PATHEXT
     * are tried, in PATHEXT order, since only those can be started without a shell.
     * Takes its inputs as arguments so the Windows rules can be tested anywhere.
     *
     * @returns The real path of the git to start, or undefined when there is none
     */
    public static async findGitExecutable(lookup: {
        platform: NodeJS.Platform
        pathValue: string | undefined
        pathExt: string | undefined
        skipFolders: string[]
        isExecutableFile: (file: string) => Promise<boolean>
        realpath: (file: string) => Promise<string>
    }): Promise<string | undefined> {
        const windows = lookup.platform === 'win32'
        const p = windows ? path.win32 : path.posix
        const ignoreCase = windows || lookup.platform === 'darwin'
        const key = (value: string) => (ignoreCase ? value.toLowerCase() : value)
        const isInside = (folder: string, target: string) => {
            const relative = p.relative(key(p.normalize(folder)), key(p.normalize(target)))
            return (
                relative === '' || !(relative === '..' || relative.startsWith('..' + p.sep) || p.isAbsolute(relative))
            )
        }
        const isSkipped = (target: string) => lookup.skipFolders.some(folder => isInside(folder, target))
        // On Windows a folder without a drive or a UNC prefix depends on the current drive
        const isAbsoluteEntry = (entry: string) =>
            windows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(entry) : p.isAbsolute(entry)

        let names = ['git']
        if (windows) {
            const extensions = (lookup.pathExt || '.COM;.EXE')
                .split(';')
                .map(extension => extension.trim().toLowerCase())
                .filter(extension => extension === '.com' || extension === '.exe')
            names = [...new Set(extensions.length > 0 ? extensions : ['.com', '.exe'])].map(ext => `git${ext}`)
        }

        for (const rawEntry of (lookup.pathValue ?? '').split(p.delimiter)) {
            const entry = windows ? rawEntry.trim().replace(/^"(.*)"$/, '$1') : rawEntry
            if (!isAbsoluteEntry(entry) || isSkipped(entry)) {
                continue
            }
            for (const name of names) {
                const candidate = p.join(entry, name)
                if (!(await lookup.isExecutableFile(candidate))) {
                    continue
                }
                const real = await lookup.realpath(candidate).catch(() => undefined)
                if (real !== undefined && !isSkipped(real)) {
                    return real
                }
            }
        }
        return undefined
    }

    /**
     * The git to start for a call in `cwd`: {@link findGitExecutable} over this
     * process's PATH, passing over `cwd` and the workspace folders. Starting git
     * by its full path keeps the program lookup from using the folder git runs in.
     * Lookups are kept by their inputs; `refresh` drops the kept one first
     * (see {@link startGit}).
     * shortcut: a lookup that found no git is kept for the life of the server,
     * so a git installed later is found only after a PATH change or a restart.
     */
    private static resolveGitPath(
        cwd: string,
        workspaceFolders: string[],
        refresh = false
    ): Promise<string | undefined> {
        const skipFolders = [cwd, ...workspaceFolders]
        const pathValue = process.env.PATH
        const pathExt = process.env.PATHEXT
        const cacheKey = JSON.stringify([process.platform, pathValue, pathExt, skipFolders])
        if (refresh) {
            CodeReviewUtils.gitLookups.delete(cacheKey)
        }
        let lookup = CodeReviewUtils.gitLookups.get(cacheKey)
        if (!lookup) {
            lookup = CodeReviewUtils.findGitExecutable({
                platform: process.platform,
                pathValue,
                pathExt,
                skipFolders,
                isExecutableFile: async file => {
                    try {
                        if (!(await fs.promises.stat(file)).isFile()) {
                            return false
                        }
                        if (process.platform !== 'win32') {
                            await fs.promises.access(file, fs.constants.X_OK)
                        }
                        return true
                    } catch {
                        return false
                    }
                },
                realpath: file => fs.promises.realpath(file),
            })
            CodeReviewUtils.gitLookups.set(cacheKey, lookup)
        }
        return lookup
    }

    /**
     * True when Git started in `dir` would use a Git directory whose folder is
     * not named .git. Follows Git's own search order: at each level, from `dir`
     * up to the filesystem root, a usable `.git` entry wins (a Git directory,
     * or a file starting with `gitdir:`); otherwise a folder that looks like a
     * Git directory (a `HEAD` entry plus an `objects` or `commondir` entry, of
     * any type) would be used. A `.git` entry that is neither is passed over,
     * as Git does. The search starts from the real path of `dir`, as Git's does.
     * This check does not depend on the installed git version.
     *
     * @param dir Folder git would be started in
     */
    public static async isInsideNonDotGitDirectory(dir: string): Promise<boolean> {
        const exists = async (p: string, kind: 'file' | 'dir'): Promise<boolean> => {
            try {
                const stat = await fs.promises.stat(p)
                return kind === 'file' ? stat.isFile() : stat.isDirectory()
            } catch {
                return false
            }
        }
        // Any entry type, without following symlinks: Git accepts a symlinked HEAD
        // (even one that points nowhere) and checks objects and refs only for access.
        const entryExists = async (p: string): Promise<boolean> => {
            try {
                await fs.promises.lstat(p)
                return true
            } catch {
                return false
            }
        }
        const startsWithGitdir = async (p: string): Promise<boolean> => {
            let handle: fs.promises.FileHandle | undefined
            try {
                handle = await fs.promises.open(p, 'r')
                const buffer = Buffer.alloc(7)
                const { bytesRead } = await handle.read(buffer, 0, 7, 0)
                return buffer.toString('utf8', 0, bytesRead) === 'gitdir:'
            } catch {
                return false
            } finally {
                await handle?.close()
            }
        }
        // Loose match, used for folders not named .git: any of these is treated as a Git directory.
        const looksLikeGitDirectory = async (d: string): Promise<boolean> =>
            (await entryExists(path.join(d, 'HEAD'))) &&
            ((await entryExists(path.join(d, 'objects'))) || (await entryExists(path.join(d, 'commondir'))))
        // Strict match, used for .git folders: only these end the search as an ordinary repository.
        const isUsableDotGitDirectory = async (d: string): Promise<boolean> =>
            (await exists(path.join(d, 'HEAD'), 'file')) &&
            (((await exists(path.join(d, 'objects'), 'dir')) && (await exists(path.join(d, 'refs'), 'dir'))) ||
                (await exists(path.join(d, 'commondir'), 'file')))

        let current = await fs.promises.realpath(dir).catch(() => path.resolve(dir))
        while (true) {
            const dotGit = path.join(current, '.git')
            if (
                ((await exists(dotGit, 'dir')) && (await isUsableDotGitDirectory(dotGit))) ||
                ((await exists(dotGit, 'file')) && (await startsWithGitdir(dotGit)))
            ) {
                return false
            }
            if (await looksLikeGitDirectory(current)) {
                return true
            }
            const parent = path.dirname(current)
            if (parent === current) {
                return false
            }
            current = parent
        }
    }

    /**
     * Execute a git command with a fixed argument vector and return its
     * trimmed stdout.
     *
     * The command runs with execFile (no shell), so every argument — including
     * file paths that may contain shell metacharacters — is passed to git
     * verbatim and is never re-parsed by a shell. This removes the command
     * injection surface that string interpolation into a shell command line
     * would create. Callers pass any artifact-derived path as a literal git
     * pathspec (see {@link toLiteralPathspec}) after a "--" separator.
     *
     * Git reads the config of the repository it finds from cwd, and some config
     * keys name programs for Git to start. A project can carry a folder that is
     * itself a Git directory under a name other than .git, and Git started in
     * or below it would use that folder's config. So git is not run there at
     * all, and every call also passes {@link GIT_FIXED_OPTIONS}.
     *
     * Git is started by the full path {@link resolveGitPath} finds, never from
     * `cwd` or a workspace folder. Filter drivers (clean and process programs)
     * from any config git reads, repository or global, are turned off for the
     * call (see {@link readConfigNames}); diff output is the same for every
     * file that no filter applies to. A working-tree diff of a file a filter
     * applies to would compare the file's raw bytes with the stored blob, so
     * with `workingTreePathspec` such files are left out (see
     * {@link filteredPathExcludes}). When a name in config can't be passed
     * back to git as the same bytes (it holds `=`, a line break, NUL, U+FFFD,
     * or bytes that are not UTF-8), the call returns no diff. Each protocol
     * named in config is set to never (see {@link GIT_FIXED_OPTIONS}). No git hook runs either: see
     * {@link runGit} for hooks in a hooks folder, and each hook named in config
     * (`hook.<name>.*`, git 2.54+) is turned off with `hook.<name>.enabled=false`.
     * `git diff` can refresh the index, which would start the
     * post-index-change hook. The diff callers also pass
     * `--ignore-submodules=dirty --submodule=short`: git then compares only the
     * commit a submodule points at and starts no git inside the submodule, which
     * would read the submodule's own config. A moved submodule commit still
     * shows as a `Subproject commit` change.
     *
     * Calls for the same cwd that overlap share one folder check and one config
     * read, so git starts in the order the calls were made (getGitDiff:
     * unstaged, then staged) unless filtered files are looked up first.
     *
     * @param args Argument vector passed to git (e.g. ['diff', '--', ':(literal)/repo/file.ts'])
     * @param cwd Working directory to run git in
     * @param type Type of command for logging
     * @param logging Logging interface
     * @param workspaceFolders Workspace folders, never searched for git
     * @param workingTreePathspec When `args` is a working-tree diff ending in `--` and
     *   this pathspec, the pathspec whose filtered files are left out
     * @returns Promise resolving to command output, or '' on failure
     */
    public static async executeGitCommand(
        args: string[],
        cwd: string,
        type: string,
        logging: Features['logging'],
        workspaceFolders: string[] = [],
        workingTreePathspec?: string
    ): Promise<string> {
        let folderCheck = CodeReviewUtils.pendingFolderChecks.get(cwd)
        if (!folderCheck) {
            folderCheck = CodeReviewUtils.isInsideNonDotGitDirectory(cwd).finally(() =>
                CodeReviewUtils.pendingFolderChecks.delete(cwd)
            )
            CodeReviewUtils.pendingFolderChecks.set(cwd, folderCheck)
        }
        if (await folderCheck) {
            logging.warn(`Git diff skipped for ${type}: ${cwd} is inside a Git directory not named .git`)
            return ''
        }
        const notFound = `Git diff failed for ${type}: git was not found on PATH outside the workspace folders`
        if ((await CodeReviewUtils.resolveGitPath(cwd, workspaceFolders)) === undefined) {
            logging.warn(notFound)
            return ''
        }
        const configKey = JSON.stringify([cwd, workspaceFolders])
        let configRead = CodeReviewUtils.pendingConfigReads.get(configKey)
        if (!configRead) {
            configRead = CodeReviewUtils.readConfigNames(cwd, workspaceFolders).finally(() =>
                CodeReviewUtils.pendingConfigReads.delete(configKey)
            )
            CodeReviewUtils.pendingConfigReads.set(configKey, configRead)
        }
        const names = await configRead
        if (names === undefined) {
            logging.warn(`Git diff failed for ${type}: the filter and hook settings of ${cwd} could not be read`)
            return ''
        }
        const filterOptions = names.filters.flatMap(driver => [
            '-c',
            `filter.${driver}.clean=`,
            '-c',
            `filter.${driver}.process=`,
            '-c',
            `filter.${driver}.required=false`,
        ])
        const hookOptions = names.hooks.flatMap(hook => ['-c', `hook.${hook}.enabled=false`])
        // protocol.allow (no name part) maps to "", so protocol..allow=never also covers the transport ""
        const protocolOptions = names.protocols.flatMap(protocol => ['-c', `protocol.${protocol}.allow=never`])
        const options = [...filterOptions, ...hookOptions, ...protocolOptions]
        let excludes: string[] = []
        if (workingTreePathspec !== undefined && names.filters.length > 0) {
            const found = await CodeReviewUtils.filteredPathExcludes(
                workingTreePathspec,
                names.filters,
                options,
                cwd,
                workspaceFolders
            )
            if (found === undefined) {
                logging.warn(`Git diff failed for ${type}: the filter attributes of ${cwd} could not be read`)
                return ''
            }
            excludes = found
        }
        const result = await CodeReviewUtils.startGit([...options, ...args, ...excludes], cwd, workspaceFolders)
        if (result === undefined) {
            logging.warn(notFound)
            return ''
        }
        const { error, stdout, stderr } = result
        if (error) {
            logging.warn(`Git diff failed for ${type}: ${stderr || error.message}`)
            return ''
        }
        return String(stdout).trim()
    }

    /**
     * The names of the filter drivers (`filter.<name>.*`), configured hooks
     * (`hook.<name>.*`) and protocols (`protocol.<name>.*`) that any config git
     * reads in `cwd` defines, so a call can turn each one off with `-c` options,
     * which take precedence over every config file. Reading config starts no program.
     *
     * The listing is read as bytes and decoded as strict UTF-8: a name with
     * other bytes would come back changed, and a `-c` option built from it
     * would name a different key.
     *
     * @returns The names, empty lists when there are none, or undefined when the
     *   config could not be read or a name can't be passed safely
     */
    private static async readConfigNames(cwd: string, workspaceFolders: string[]): Promise<ConfigNames | undefined> {
        const result = await CodeReviewUtils.startGit(
            ['config', '-z', '--name-only', '--get-regexp', '^(filter|hook|protocol)\\.'],
            cwd,
            workspaceFolders,
            'buffer'
        )
        if (result === undefined) {
            return undefined
        }
        const { error, stdout } = result
        if (error) {
            // Exit status 1 means no key matched
            return error.code === 1 ? { filters: [], hooks: [], protocols: [] } : undefined
        }
        let listing: string
        try {
            listing = new TextDecoder('utf-8', { fatal: true }).decode(
                Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
            )
        } catch {
            return undefined
        }
        const found: Record<'filter' | 'hook' | 'protocol', Set<string>> = {
            filter: new Set(),
            hook: new Set(),
            protocol: new Set(),
        }
        for (const key of listing.split('\0')) {
            const section = key.slice(0, key.indexOf('.'))
            if (section !== 'filter' && section !== 'hook' && section !== 'protocol') {
                continue
            }
            const lastDot = key.lastIndexOf('.')
            // Git reads no filter driver from a key with no name part (filter.clean), and
            // a driver here also leaves files out of working-tree diffs, so skip it
            if (section === 'filter' && lastDot === section.length) {
                continue
            }
            // `[filter ""]` (filter..clean) and `[hook ""]` (hook..event) name the driver
            // or hook "", and git 2.54 also reads hook.event as the hook "". Turning off
            // "" when git ignores the key (hook.jobs, protocol.version) changes nothing;
            // protocol.allow gives "" too, and protocol..allow=never is wanted then.
            const name = lastDot > section.length ? key.slice(section.length + 1, lastDot) : ''
            found[section].add(name)
        }
        const filters = [...found.filter]
        const hooks = [...found.hook]
        const protocols = [...found.protocol]
        return [...filters, ...hooks, ...protocols].every(name => CodeReviewUtils.SAFE_CONFIG_NAME.test(name))
            ? { filters, hooks, protocols }
            : undefined
    }

    /**
     * Exclude pathspecs for the files under `pathspec` that a working-tree diff
     * would show and that one of the configured filter drivers `filters`
     * applies to. With the drivers turned off, git would compare such a file's
     * raw bytes with the stored blob: a file with only new times would show as
     * changed, and an edited one would show the bytes the filter removes.
     * Staged diffs compare stored blobs only and need no such step.
     *
     * The changed files come from a name-only diff with the same `options`, and
     * their filter attribute from `git check-attr`, which reads attributes
     * (`.gitattributes`, `$GIT_DIR/info/attributes`, core.attributesFile, macros)
     * and starts no program. A file is left out when its attribute value names
     * one of `filters`; a value such as `unset` or `unspecified` is left out only
     * when a driver has that name.
     * A changed file name or attribute value that is not UTF-8 can't be passed
     * back to git as an argument, so the call then gives no working-tree diff.
     * shortcut: one argument per left-out file, so a very large number of them
     * can pass the command line limit (the call then fails and gives no diff);
     * pass them through a pathspec file if that is ever seen.
     *
     * @returns The exclude pathspecs, or undefined when they could not be read
     */
    private static async filteredPathExcludes(
        pathspec: string,
        filters: string[],
        options: string[],
        cwd: string,
        workspaceFolders: string[]
    ): Promise<string[] | undefined> {
        const decode = (stdout: string | Buffer): string[] | undefined => {
            try {
                return new TextDecoder('utf-8', { fatal: true })
                    .decode(Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout))
                    .split('\0')
            } catch {
                return undefined
            }
        }
        const listed = await CodeReviewUtils.startGit(
            [
                ...options,
                'diff',
                '--relative',
                '--name-only',
                '-z',
                '--ignore-submodules=dirty',
                '--submodule=short',
                '--',
                pathspec,
            ],
            cwd,
            workspaceFolders,
            'buffer'
        )
        const files = listed && !listed.error ? decode(listed.stdout)?.filter(file => file !== '') : undefined
        if (files === undefined || files.length === 0) {
            return files
        }
        const checked = await CodeReviewUtils.startGit(
            [...options, 'check-attr', '-z', '--stdin', 'filter'],
            cwd,
            workspaceFolders,
            'buffer',
            files.map(file => `${file}\0`).join('')
        )
        const fields = checked && !checked.error ? decode(checked.stdout) : undefined
        // `<path> NUL filter NUL <value> NUL` for each path, in input order
        if (fields === undefined || fields.length !== files.length * 3 + 1) {
            return undefined
        }
        const excludes: string[] = []
        for (let i = 0; i < files.length; i++) {
            const [file, attribute, value] = fields.slice(i * 3, i * 3 + 3)
            if (file !== files[i] || attribute !== 'filter') {
                return undefined
            }
            if (filters.includes(value)) {
                excludes.push(`:(exclude,literal)${file}`)
            }
        }
        return excludes
    }

    /**
     * Start git (see {@link runGit}) by the path {@link resolveGitPath} finds.
     * When that git is gone (the start fails with ENOENT, as after an upgrade
     * that removed the old install folder), the lookup is dropped and done once
     * more, and git is started again.
     *
     * @returns The result, or undefined when no git is found
     */
    private static async startGit(
        args: string[],
        cwd: string,
        workspaceFolders: string[],
        encoding: 'utf8' | 'buffer' = 'utf8',
        input = ''
    ): Promise<GitResult | undefined> {
        let gitPath = await CodeReviewUtils.resolveGitPath(cwd, workspaceFolders)
        if (gitPath === undefined) {
            return undefined
        }
        const result = await CodeReviewUtils.runGit(gitPath, args, cwd, encoding, input)
        if (result.error?.code !== 'ENOENT') {
            return result
        }
        gitPath = await CodeReviewUtils.resolveGitPath(cwd, workspaceFolders, true)
        return gitPath === undefined ? undefined : CodeReviewUtils.runGit(gitPath, args, cwd, encoding, input)
    }

    /**
     * The environment for a git child: this process's environment with
     * {@link GIT_ENV} added, and without the {@link GIT_ENV_REMOVED} entries.
     * GIT_CONFIG makes `git config` read only that one file, while `git diff`
     * ignores it and reads the usual files, so the config read would miss the
     * names to turn off. GIT_ALLOW_PROTOCOL would make git ignore the protocol
     * options (see {@link GIT_FIXED_OPTIONS}). Names are matched without case,
     * as Windows does; this also drops other spellings of the {@link GIT_ENV}
     * names before they are set.
     */
    private static gitEnv(): NodeJS.ProcessEnv {
        const dropped = new Set([...CodeReviewUtils.GIT_ENV_REMOVED, ...Object.keys(CodeReviewUtils.GIT_ENV)])
        const env: NodeJS.ProcessEnv = {}
        for (const [key, value] of Object.entries(process.env)) {
            if (!dropped.has(key.toUpperCase())) {
                env[key] = value
            }
        }
        return { ...env, ...CodeReviewUtils.GIT_ENV }
    }

    /**
     * Run git with {@link GIT_FIXED_OPTIONS} first, no shell, the timeout, and a
     * stdin that holds `input` and is then closed.
     *
     * Every call also sets core.hooksPath to a path below the git program file,
     * `<gitPath>/`, so git looks for hooks in a folder that cannot exist while
     * git runs: below a regular file every lookup fails (ENOTDIR on Linux and
     * macOS, path not found on Windows). `/dev/null`, the value git's own docs
     * name, has the same effect on Linux and macOS, but Git for Windows reads
     * it as `\dev\null` on the drive of the folder git runs in, a folder that
     * may exist. An empty value is not used: git then looks for hooks at the
     * root of the file system.
     */
    private static runGit(
        gitPath: string,
        args: string[],
        cwd: string,
        encoding: 'utf8' | 'buffer' = 'utf8',
        input = ''
    ): Promise<GitResult> {
        return new Promise(resolve => {
            const child = execFile(
                gitPath,
                [...CodeReviewUtils.GIT_FIXED_OPTIONS, '-c', `core.hooksPath=${gitPath}`, ...args],
                {
                    cwd,
                    encoding,
                    timeout: CodeReviewUtils.GIT_TIMEOUT_MS,
                    env: CodeReviewUtils.gitEnv(),
                },
                (error: any, stdout: string | Buffer, stderr: string | Buffer) => {
                    resolve({
                        error,
                        stdout: encoding === 'buffer' && Buffer.isBuffer(stdout) ? stdout : String(stdout ?? ''),
                        stderr: String(stderr ?? ''),
                    })
                }
            )
            // git diff reads no input. Closing stdin gives EOF to any program git
            // starts that reads it, so the call cannot wait on input forever.
            // shortcut: the timeout stops git itself, not a program git started that
            // keeps stdout open; the callback then waits for that program to exit.
            // Stop the whole process group instead if that case is ever seen.
            // A git that exits before reading its input fails the write; the
            // callback already reports how git ended.
            child.stdin?.on('error', () => {})
            child.stdin?.end(input)
        })
    }

    /**
     * Get git diff for a file or folder
     * @param artifactPath Path to the file or folder
     * @param logging Logging interface
     * @param workspaceFolders Workspace folders, never searched for git
     * @returns Git diff output as string or null if not in a git repository
     */
    public static async getGitDiff(
        artifactPath: string,
        logging: Features['logging'],
        workspaceFolders: string[] = []
    ): Promise<string | null> {
        logging.info(`Get git diff for path - ${artifactPath}`)

        const directoryPath = CodeReviewUtils.getFolderPath(artifactPath)
        const pathspec = CodeReviewUtils.toLiteralPathspec(artifactPath)

        logging.info(`Running git diff (unstaged and staged) in ${directoryPath} for path - ${artifactPath}`)

        try {
            const [unstagedDiff, stagedDiff] = await Promise.all([
                CodeReviewUtils.executeGitCommand(
                    [
                        'diff',
                        '--no-ext-diff',
                        '--no-textconv',
                        '--ignore-submodules=dirty',
                        '--submodule=short',
                        '--',
                        pathspec,
                    ],
                    directoryPath,
                    'unstaged',
                    logging,
                    workspaceFolders,
                    pathspec
                ),
                CodeReviewUtils.executeGitCommand(
                    [
                        'diff',
                        '--staged',
                        '--no-ext-diff',
                        '--no-textconv',
                        '--ignore-submodules=dirty',
                        '--submodule=short',
                        '--',
                        pathspec,
                    ],
                    directoryPath,
                    'staged',
                    logging,
                    workspaceFolders
                ),
            ])

            const combinedDiff = [unstagedDiff, stagedDiff].filter(Boolean).join('\n\n')
            return combinedDiff || null
        } catch (error) {
            logging.error(`Error getting git diff: ${error}`)
            return null
        }
    }

    /**
     * Get git diff for a file or folder
     * @param artifactPath Path to the file or folder
     * @param logging Logging interface
     * @param workspaceFolders Workspace folders, never searched for git
     * @returns Git diff output as string or null if not in a git repository
     */
    public static async getGitDiffNames(
        artifactPath: string,
        logging: Features['logging'],
        workspaceFolders: string[] = []
    ): Promise<Set<string>> {
        logging.info(`Get git diff names for path - ${artifactPath}`)

        const directoryPath = CodeReviewUtils.getFolderPath(artifactPath)
        const pathspec = CodeReviewUtils.toLiteralPathspec(artifactPath)

        logging.info(
            `Running git diff --name-only (unstaged and staged) in ${directoryPath} for path - ${artifactPath}`
        )

        try {
            const unstagedDiff = (
                await CodeReviewUtils.executeGitCommand(
                    ['diff', '--name-only', '--ignore-submodules=dirty', '--submodule=short', '--', pathspec],
                    directoryPath,
                    'unstaged name only',
                    logging,
                    workspaceFolders,
                    pathspec
                )
            ).split('\n')
            const stagedDiff = (
                await CodeReviewUtils.executeGitCommand(
                    [
                        'diff',
                        '--name-only',
                        '--staged',
                        '--ignore-submodules=dirty',
                        '--submodule=short',
                        '--',
                        pathspec,
                    ],
                    directoryPath,
                    'staged name only',
                    logging,
                    workspaceFolders
                )
            ).split('\n')
            unstagedDiff.push(...stagedDiff)

            return new Set(unstagedDiff.filter(item => item !== ''))
        } catch (error) {
            logging.error(`Error getting git diff: ${error}`)
            return new Set()
        }
    }

    /**
     * Log zip structure
     * @param zip JSZip instance
     * @param zipName Name of the zip for logging
     * @param logging Logging interface
     */
    public static logZipStructure(zip: JSZip, zipName: string, logging: Features['logging']): void {
        logging.info(`${zipName} zip structure:`)
        Object.keys(zip.files).forEach(filePath => {
            let item = zip.files[filePath]
            if (!item.dir) {
                logging.info(`  ${filePath}`)
            }
        })
    }

    /**
     * Count number of files in zip
     * @param zip JSZip instance
     * @returns number of files in zip
     */
    public static countZipFiles(zip: JSZip): [number, Set<string>] {
        let count = 0
        let filePaths: Set<string> = new Set()
        Object.keys(zip.files).forEach(filePath => {
            let item = zip.files[filePath]
            if (!item.dir) {
                count += 1
                filePaths.add(filePath)
            }
        })
        return [count, filePaths]
    }

    /**
     * Generate zip buffer with compression
     * @param zip JSZip instance
     * @returns Promise resolving to compressed buffer
     */
    public static async generateZipBuffer(zip: JSZip): Promise<Buffer> {
        return await zip.generateAsync({
            type: 'nodebuffer',
            compression: 'DEFLATE',
            compressionOptions: { level: 9 },
        })
    }

    /**
     * Save zip buffer to Downloads folder
     * @param zipBuffer Buffer to save
     * @param logging Logging interface
     */
    public static saveZipToDownloads(zipBuffer: Buffer, logging: Features['logging']): void {
        try {
            const downloadsPath = path.join(os.homedir(), 'Downloads')
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
            const zipFilePath = path.join(downloadsPath, `codeArtifact-${timestamp}.zip`)

            fs.writeFileSync(zipFilePath, zipBuffer)
            logging.info(`Saved code artifact zip to: ${zipFilePath}`)
        } catch (saveError) {
            logging.error(`Failed to save zip file to Downloads folder: ${saveError}`)
        }
    }

    /**
     * Process artifact with git diff
     * @param artifact Artifact with path
     * @param isCodeDiffScan Whether to scan for code diff
     * @param logging Logging interface
     * @param workspaceFolders Workspace folders, never searched for git
     * @returns Promise resolving to diff string
     */
    public static async processArtifactWithDiff(
        artifact: { path: string },
        isCodeDiffScan: boolean,
        logging: Features['logging'],
        workspaceFolders: string[] = []
    ): Promise<string> {
        if (!isCodeDiffScan) return ''

        try {
            const diff = await CodeReviewUtils.getGitDiff(artifact.path, logging, workspaceFolders)
            return diff ? `${diff}\n` : ''
        } catch (diffError) {
            logging.warn(`Failed to get git diff for ${artifact.path}: ${diffError}`)
            return ''
        }
    }

    /**
     * Error handling wrapper
     * @param operation Operation to execute
     * @param errorMessage Error message prefix
     * @param logging Logging interface
     * @param path Optional path for error context
     * @returns Promise resolving to operation result
     */
    public static async withErrorHandling<T>(
        operation: () => Promise<T>,
        errorMessage: string,
        logging: Features['logging'],
        path?: string
    ): Promise<T> {
        try {
            return await operation()
        } catch (error) {
            const fullMessage = path ? `${errorMessage} ${path}: ${error}` : `${errorMessage}: ${error}`
            logging.error(fullMessage)
            throw new Error(fullMessage)
        }
    }

    /**
     * Check if agentic review capability is enabled in client capabilities
     * @param params Initialize parameters from client
     * @returns True if agentic reviewer is enabled, false otherwise
     */
    public static isAgenticReviewEnabled(params: InitializeParams | undefined): boolean {
        const qCapabilities = params?.initializationOptions?.aws?.awsClientCapabilities?.q as
            | QClientCapabilities
            | undefined
        return qCapabilities?.codeReviewInChat || false
    }

    /**
     * Check if storing display findings in the Code Issues panel is enabled.
     * @param params Initialize parameters from client
     * @returns True if display findings is enabled, false otherwise
     */
    public static isDisplayFindingsEnabled(params: InitializeParams | undefined): boolean {
        const qCapabilities = params?.initializationOptions?.aws?.awsClientCapabilities?.q as
            | QClientCapabilities
            | undefined
        return qCapabilities?.displayFindings || false
    }

    /**
     * Converts a Windows absolute file path to Unix format and removes the drive letter
     * @param windowsPath The Windows path to convert
     * @returns The Unix formatted path without drive letter
     */
    public static convertToUnixPath(windowsPath: string): string {
        // Remove drive letter (e.g., C:/) if present
        // Normalize the path and convert backslashes to forward slashes
        return path
            .normalize(windowsPath)
            .replace(/^[a-zA-Z]:\/?/, '')
            .replace(/\\/g, '/')
    }

    /**
     * Create a standardized error output object
     * @param errorObj Error object or message
     * @returns Formatted InvokeOutput with error details
     */
    public static createErrorOutput(errorObj: any): InvokeOutput {
        return {
            output: {
                kind: 'json',
                content: errorObj,
                success: false,
            },
        }
    }

    /**
     * Upload file content to the pre-signed URL
     * @param uploadUrl Pre-signed URL for uploading the file
     * @param fileContent Buffer containing the file content
     * @param requestHeaders Additional headers for the request
     * @param logging Logging interface
     */
    public static uploadFileToPresignedUrl(
        uploadUrl: string,
        fileContent: Buffer,
        requestHeaders: Record<string, string>,
        logging: Features['logging']
    ): Promise<void> {
        return new Promise((resolve, reject) => {
            const url = new URL(uploadUrl)

            const options = {
                hostname: url.hostname,
                path: url.pathname + url.search,
                method: 'PUT',
                headers: {
                    'Content-Length': fileContent.length,
                    ...requestHeaders,
                },
            }

            logging.info(`Uploading file to ${url.hostname}${url.pathname}`)

            const req = https.request(options, (res: any) => {
                if (res.statusCode !== 200) {
                    reject(new Error(`Upload failed with status code: ${res.statusCode}`))
                    return
                }
                let responseData = ''
                res.on('data', (chunk: string) => {
                    responseData += chunk
                })
                res.on('end', () => {
                    logging.info('File upload completed successfully')
                    resolve()
                })
            })

            req.on('error', (error: any) => {
                logging.error(`Error uploading file: ${error}`)
                reject(error)
            })

            req.write(fileContent)
            req.end()
        })
    }

    /**
     * Emit a telemetry metric with standard formatting
     * @param metricSuffix Suffix for the metric name
     * @param metricData Additional metric data
     * @param toolName Tool name for the metric prefix
     * @param logging Logging interface
     * @param telemetry Telemetry interface
     * @param credentialStartUrl Optional credential start URL
     */
    public static emitMetric(
        metric: CodeReviewMetric,
        logging: Features['logging'],
        telemetry: Features['telemetry']
    ): void {
        const { metadata, ...metricDetails } = metric
        const metricPayload = {
            name: CODE_REVIEW_METRICS_PARENT_NAME,
            data: {
                // metadata is optional attribute
                ...(metadata || {}),
                ...metricDetails,
            },
        }
        logging.info(`Emitting telemetry metric: ${metric.reason} with data: ${JSON.stringify(metricPayload.data)}`)
        telemetry.emitMetric(metricPayload)
    }

    /**
     * Check if cancellation has been requested and throw if it has
     * @param cancellationToken Cancellation token to check
     * @param message Optional message for the error
     * @param logging Logging interface
     */
    public static checkCancellation(
        cancellationToken: CancellationToken | undefined,
        logging: Features['logging'],
        message: string = 'Command execution cancelled'
    ): void {
        if (cancellationToken?.isCancellationRequested) {
            logging.info(message)
            throw new CancellationError('user')
        }
    }
}
