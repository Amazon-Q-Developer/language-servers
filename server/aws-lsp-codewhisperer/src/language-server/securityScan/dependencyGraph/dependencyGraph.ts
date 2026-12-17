import { Logging, Workspace } from '@aws/language-server-runtimes/server-interface'
import { gitIgnoreFilterUtils } from '@aws/lsp-core'
import * as admZip from 'adm-zip'
import * as fs from 'fs'
import * as path from 'path'
import * as CodeWhispererConstants from './constants'

export interface Truncation {
    rootDir: string
    zipFileBuffer: Buffer
    scannedFiles: Set<string>
    srcPayloadSizeInBytes: number
    buildPayloadSizeInBytes: number
    zipFileSizeInBytes: number
    lines: number
}

/**
 * The path of `filePath` relative to `folderPath` as path.relative returns it, which is '' for `folderPath` itself, or
 * undefined when `filePath` is neither `folderPath` nor a path below it
 */
function relativePathWithin(folderPath: string, filePath: string): string | undefined {
    const relativePath = path.relative(folderPath, filePath)
    if (relativePath === '..' || relativePath.startsWith('..' + path.sep) || path.isAbsolute(relativePath)) {
        return undefined
    }
    return relativePath
}

/**
 * Create a dependency graph to select all the dependent files associated with current active file.
 * @param uri
 * @returns
 */
export abstract class DependencyGraph {
    protected workspace: Workspace
    protected _sysPaths: Set<string> = new Set<string>()
    protected _parsedStatements: Set<string> = new Set<string>()
    protected _pickedSourceFiles: Set<string> = new Set<string>()
    protected _fetchedDirs: Set<string> = new Set<string>()
    protected _totalSize = 0
    protected _tmpDir = ''
    protected _truncDir = ''
    protected _totalLines = 0
    protected logging: Logging
    protected _workspaceFolderPath: string

    private _isProjectTruncated = false

    constructor(workspace: Workspace, logging: Logging, workspaceFolderPath: string) {
        this.workspace = workspace
        this.logging = logging
        this._tmpDir = this.workspace.fs.getTempDirPath()
        this._workspaceFolderPath = workspaceFolderPath
    }

    /**
     * Retrun project name if given uri is within project. If not then return last folder name where file is present.
     * @param uri file path to get project name
     * @returns project folder name
     */
    public async getProjectName(uri: string) {
        const projectPath = await this.getProjectPath(uri)
        return path.basename(projectPath)
    }

    /**
     * Retrun project path if given uri is within project. If not then return current directory path where file is present.
     * @param uri file path to get project path
     * @returns project path uri if found within workspace otherwise current directory path of input uri
     */
    public async getProjectPath(uri: string) {
        const workspaceFolder = this.workspace.getWorkspaceFolder(uri)
        if (workspaceFolder) {
            return workspaceFolder.uri
        }
        if (relativePathWithin(this._workspaceFolderPath, uri) !== undefined) {
            return this._workspaceFolderPath
        }
        return (await this.workspace.fs.isFile(uri)) ? path.dirname(uri) : uri
    }

    /**
     * Retrun readable size limit value in MB or KB
     */
    public getReadableSizeLimit(): string {
        const totalBytesInMB = Math.pow(2, 20)
        const totalBytesInKB = Math.pow(2, 10)
        if (this.getPayloadSizeLimitInBytes() >= totalBytesInMB) {
            return `${this.getPayloadSizeLimitInBytes() / totalBytesInMB}MB`
        } else {
            return `${this.getPayloadSizeLimitInBytes() / totalBytesInKB}KB`
        }
    }

    /**
     * checks if the given size value exceeds the payload size limit or not
     */
    public exceedsSizeLimit(size: number): boolean {
        return size >= this.getPayloadSizeLimitInBytes()
    }

    /**
     * get value of _isProjectTruncated
     */
    get isProjectTruncated(): boolean {
        return this._isProjectTruncated
    }

    /**
     * set value for _isProjectTruncated
     */
    set isProjectTruncated(value: boolean) {
        this._isProjectTruncated = value
    }

    /**
     * find all the files inside `dir` recursively. An entry that workspace.fs.readdir reports as a symbolic link is left
     * out.
     * @param dir folder path from where search for all the files.
     * @returns return a promise of list of absolute file paths
     */
    async getFiles(dir: string): Promise<string[]> {
        const subdirs = await this.workspace.fs.readdir(dir)
        const files = await Promise.all(
            subdirs.map(async subdir => {
                const res = path.resolve(dir, subdir.name)
                // The scan reads and copies the file that a link points to, which can be outside the workspace folder
                if (subdir.isSymbolicLink()) {
                    return []
                }
                return subdir.isDirectory() ? await this.getFiles(res) : [res]
            })
        )
        return files.reduce((a, f) => a.concat(f), [])
    }

    /**
     * Each .gitignore file in `files` applies only to the files in its own folder and below. When `rootPath` is below
     * the workspace folder, the .gitignore files that getGitIgnoreFilesAbove finds above `rootPath` apply too. A file
     * is kept only when every .gitignore file that covers it accepts it, so a `!` pattern in a .gitignore file does not
     * include again a file that a .gitignore file in a folder above excludes. Git includes such a file again unless a
     * folder that holds it is excluded.
     * @param rootPath root folder of the scan
     * @returns list of files without those that are git ignored
     */
    async filterOutGitIgnoredFiles(rootPath: string, files: string[]): Promise<string[]> {
        const gitIgnoreFiles = [
            ...(await this.getGitIgnoreFilesAbove(rootPath)),
            // The name check of GitIgnoreFilter.build. path.basename splits at a backslash only on Windows, so on Linux
            // and macOS a file named x\.gitignore is not selected.
            ...files.filter(file => path.basename(file) === '.gitignore'),
        ]

        if (gitIgnoreFiles.length === 0) {
            return files
        }

        const gitIgnoreFilter = await gitIgnoreFilterUtils.GitIgnoreFilter.build(
            rootPath,
            gitIgnoreFiles,
            this.workspace
        )

        const keptFiles = gitIgnoreFilter.filterFiles(files)
        this.logging.debug(
            `.gitignore files applied: ${gitIgnoreFiles.length}; files excluded: ${files.length - keptFiles.length} of ${files.length}`
        )
        return keptFiles
    }

    /**
     * Looks for a `.gitignore` file in each folder from the parent of `rootPath` up to and including the workspace
     * folder. Git applies no ignore file of an outer repository inside a nested one, so the walk stops after the first
     * folder that holds a `.git` folder or file, and finds nothing when `rootPath` itself holds one. A `.gitignore`
     * path that is a symbolic link is followed, also to a file outside the workspace folder, as workspace.fs has no
     * lstat. Git 2.32 and later ignore a `.gitignore` file that is a symbolic link.
     * @returns each `.gitignore` path found for which a probe read with workspace.fs.readFile succeeded. A path for
     * which workspace.fs.exists is true but the probe read fails, such as a folder or a file without read permission,
     * is skipped with a debug line, as Git also goes on without an ignore file that it cannot read.
     * GitIgnoreFilter.build reads each returned path again and applies what that read returns, or rejects when it
     * fails. None when `rootPath` is the workspace folder or is not below it.
     */
    private async getGitIgnoreFilesAbove(rootPath: string): Promise<string[]> {
        const workspaceFolderPath = path.resolve(this._workspaceFolderPath)
        const resolvedRootPath = path.resolve(rootPath)
        const relativeRootPath = relativePathWithin(workspaceFolderPath, resolvedRootPath)
        if (relativeRootPath === undefined || relativeRootPath === '') {
            return []
        }
        if (await this.workspace.fs.exists(path.join(resolvedRootPath, '.git'))) {
            return []
        }

        const folderNames = relativeRootPath.split(path.sep)
        const gitIgnoreFiles: string[] = []
        // From the parent of rootPath up to the workspace folder
        for (let depth = folderNames.length - 1; depth >= 0; depth--) {
            const folderPath = path.join(workspaceFolderPath, ...folderNames.slice(0, depth))
            const gitIgnoreFile = path.join(folderPath, '.gitignore')
            if (await this.workspace.fs.exists(gitIgnoreFile)) {
                try {
                    // exists is true for a folder too, and GitIgnoreFilter.build rejects when it cannot read a file
                    await this.workspace.fs.readFile(gitIgnoreFile)
                    gitIgnoreFiles.push(gitIgnoreFile)
                } catch (error) {
                    this.logging.debug(
                        `.gitignore file above the scan root skipped, as it could not be read: ${(error as NodeJS.ErrnoException)?.code ?? 'no error code'}`
                    )
                }
            }
            if (await this.workspace.fs.exists(path.join(folderPath, '.git'))) {
                break
            }
        }
        return gitIgnoreFiles
    }

    /**
     * copy list of file to temp dir
     */
    protected async copyFilesToTmpDir(files: Set<string> | string[], dir: string) {
        // Convert Set to an array for compatibility with Promise.all
        const fileArray = Array.from(files)

        // Use Promise.all to asynchronously copy all files
        await Promise.all(
            fileArray.map(async filePath => {
                await this.copyFileToTmp(filePath, dir)
            })
        )
    }

    /**
     * copy input file in temp dir (destDir) with same relative path of srcFile in destDir.
     * A file is not copied, and a warning is logged, when its copy would be destDir itself or a path not below destDir,
     * or when its real path is not below the real path of the folder that getProjectPath returns for it, or when either
     * of those real paths cannot be resolved. The scan goes on with the other files in each of those cases.
     * @param srcFilePath file path to be copied
     * @param destDir destination directory path
     */
    protected async copyFileToTmp(srcFilePath: string, destDir: string) {
        const sourceWorkspacePath = await this.getProjectPath(srcFilePath)
        const fileRelativePath = path.relative(sourceWorkspacePath, srcFilePath)
        const destinationFileAbsolutePath = path.join(destDir, fileRelativePath)
        if (!relativePathWithin(destDir, destinationFileAbsolutePath)) {
            this.logging.warn('File not copied for the scan, as its copy would not be below the destination folder')
            return
        }
        // copyFile copies the file that a symbolic link points to. getFiles leaves out each link that it reads, but not
        // a link in the path of the folder that it is given, and the file to scan does not come from getFiles.
        if (!this.isRealPathBelow(sourceWorkspacePath, srcFilePath)) {
            this.logging.warn(
                'File not copied for the scan, as its real path is not below the real path of its project folder, or could not be resolved'
            )
            return
        }
        await this.workspace.fs.copyFile(srcFilePath, destinationFileAbsolutePath, { ensureDir: true })
    }

    /**
     * Whether the real path of `filePath` is below the real path of `folderPath`. Both paths are resolved with
     * fs.realpathSync.native, which asks the operating system for the real path. A path that cannot be resolved, for
     * example when it does not exist, counts as not below, because the file is then not known to be in the folder.
     */
    private isRealPathBelow(folderPath: string, filePath: string): boolean {
        try {
            return !!relativePathWithin(fs.realpathSync.native(folderPath), fs.realpathSync.native(filePath))
        } catch {
            return false
        }
    }

    /**
     * create a zip dir buffer of the given dir.
     * @param dir directory path to create zip of the directory
     * @returns zipped dir buffer object and its size in bytes
     */
    createZip(dir: string) {
        const zip = new admZip()
        zip.addLocalFolder(dir)

        // writeZip uses `fs` under the hood and it wouldn't work in browsers
        // Instead of writeZip to write to disk.
        // The zip buffer can then be uploaded to s3
        const zipBuffer = zip.toBuffer()

        return { zipFileBuffer: zipBuffer, zipFileSize: zipBuffer.byteLength }
    }

    /**
     * delete directory along with its sub-directories and files if it exists
     * @param dir directory path to remove
     */
    protected async removeDir(dir: string) {
        if (await this.workspace.fs.exists(dir)) {
            await this.workspace.fs.rm(dir, { force: true, recursive: true })
        }
    }

    /**
     * get or create truncation directory path
     * @returns truncation directory path
     */
    protected getTruncDirPath() {
        if (this._truncDir === '') {
            this._truncDir = path.join(
                this._tmpDir,
                CodeWhispererConstants.codeScanTruncDirPrefix + '_' + Date.now().toString()
            )
        }
        return this._truncDir
    }

    /**
     * Get total size of list of files
     * @param files list of file paths to find size
     * @returns total size of the input list of files
     */
    protected async getFilesTotalSize(files: string[]) {
        const fileStatsPromises = files.map(file => this.workspace.fs.getFileSize(file))
        const fileStats = await Promise.all(fileStatsPromises)
        const totalSize = fileStats.reduce((accumulator, { size }) => accumulator + size, 0)
        return totalSize
    }

    /**
     * remove all copied files from temp directory
     */
    async removeTmpFiles() {
        await this.removeDir(this.getTruncDirPath())
    }

    /**
     * This method will traverse throw the input file and its dependecy files to creates a list of files for the scan.
     * If the list does not exceeds the payload size limit then it will scan all the remaining files to add them into the list
     * until it reaches to the payload size limit. Then, it copies all the selected files to temp directory, creates a zip buffer.
     * @param uri file path for which truncation being created
     * @returns Truncation object
     */
    abstract generateTruncation(uri: string): Promise<Truncation>

    /**
     * Search for all the dependecies for the given input file. Store the input filepath along with
     * the dependent filepaths until it does not exceeds the payload size limit.
     * @param uri file path to seach dependency of the file
     * @returns set of file paths found as dependecy of input uri
     */
    abstract searchDependency(uri: string): Promise<Set<string>>

    /**
     * Traverse all the Csharp files in the given workspace and add each file along with its dependencies to
     * the list of files selected for security scan.
     */
    abstract traverseDir(dirPath: string): void

    /**
     * Create a dependency file path set for given list of namespace.
     * @param imports list of import strings
     */
    abstract getDependencies(imports: string[]): void

    /**
     * Get payload size limit in bytes for the given Language.
     */
    abstract getPayloadSizeLimitInBytes(): number
}
