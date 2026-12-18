import { Logging, Workspace } from '@aws/language-server-runtimes/server-interface'
import * as admZip from 'adm-zip'
import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as Sinon from 'sinon'
import { StubbedInstance, stubInterface } from 'ts-sinon'
import { CsharpDependencyGraph, fileToScanNotCopied, importRegex } from './csharpDependencyGraph'
import { Truncation } from './dependencyGraph'

describe('Test CsharpDependencyGraph', () => {
    let csharpDependencyGraph: CsharpDependencyGraph
    const mockedGetWorkspaceFolder = Sinon.mock()
    let mockedLogging: StubbedInstance<Logging>
    const projectPathUri = path.resolve(path.join(__dirname, 'sampleWs'))
    const tempDirPath = path.resolve('\\Temp')
    const mockedFs = {
        copyFile: Sinon.mock(),
        getFileSize: Sinon.mock(),
        getTempDirPath: () => tempDirPath,
        readdir: Sinon.stub(),
        readFile: Sinon.stub(),
        isFile: Sinon.mock(),
        exists: Sinon.stub(),
    }

    const mockedWorkspace: Workspace = {
        getTextDocument: Sinon.mock(),
        getAllTextDocuments: Sinon.mock(),
        getWorkspaceFolder: mockedGetWorkspaceFolder,
        // @ts-ignore mockedFs doesn't need to mock every fs function for this test to work
        fs: mockedFs,
    }

    beforeEach(() => {
        mockedGetWorkspaceFolder.reset()
        mockedGetWorkspaceFolder.returns(undefined)
        mockedLogging = stubInterface<Logging>()
        csharpDependencyGraph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, projectPathUri)
    })

    describe('Test getPayloadSizeLimitInBytes', () => {
        it('should return correct payload size', () => {
            const expectedPayloadSize = Math.pow(2, 20)
            assert.strictEqual(csharpDependencyGraph.getPayloadSizeLimitInBytes(), expectedPayloadSize)
        })
    })

    describe('Test getProjectName', () => {
        beforeEach(() => {
            mockedFs.isFile.reset()
            mockedFs.isFile.resolves(false)
        })
        it('should return current folder name for given file path outside workspace folder', async () => {
            mockedFs.isFile.resolves(true)
            assert.strictEqual(
                await csharpDependencyGraph.getProjectName(path.join(projectPathUri, 'sample.cs')),
                'sampleWs'
            )
        })
        it('should return correct project name for given forlder path within workspace folder', async () => {
            const expectedProjectName = 'sampleWs'
            mockedGetWorkspaceFolder.returns({ uri: projectPathUri, name: expectedProjectName })
            assert.strictEqual(
                await csharpDependencyGraph.getProjectName(path.join(projectPathUri, 'src')),
                expectedProjectName
            )
        })
    })

    describe('Test getProjectPath', () => {
        beforeEach(() => {
            mockedFs.isFile.reset()
            mockedFs.isFile.resolves(false)
        })
        it('should not find workspace folder path for given path', async () => {
            const fileFolderPath = path.resolve('\\workspace\\src')
            const fileUri = path.join(fileFolderPath, 'sample.cs')
            mockedFs.isFile.resolves(true)

            const response = await csharpDependencyGraph.getProjectPath(fileUri)
            assert.strictEqual(response, fileFolderPath)
        })
        it('should return project name for within project file', async () => {
            const expectedProjectName = 'sampleWs'

            mockedGetWorkspaceFolder.returns({ uri: projectPathUri, name: expectedProjectName })
            assert.strictEqual(
                await csharpDependencyGraph.getProjectPath(path.join(projectPathUri, 'src')),
                projectPathUri
            )
            mockedGetWorkspaceFolder.reset()
        })
        it('should return the workspace folder path for a file below it', async () => {
            const response = await csharpDependencyGraph.getProjectPath(path.join(projectPathUri, 'src', 'sample.cs'))
            assert.strictEqual(response, projectPathUri)
        })
        it('should return the folder of a file in a sibling folder whose name starts with the workspace folder name', async () => {
            const fileFolderPath = `${projectPathUri}-other`
            mockedFs.isFile.resolves(true)

            const response = await csharpDependencyGraph.getProjectPath(path.join(fileFolderPath, 'sample.cs'))
            assert.strictEqual(response, fileFolderPath)
        })
    })

    describe('Test getReadableSizeLimit', () => {
        it('should return size 1 MB', () => {
            assert.strictEqual(csharpDependencyGraph.getReadableSizeLimit(), '1MB')
        })
    })

    describe('Test exceedsSizeLimit', () => {
        it('should not exceed size limit', () => {
            const size = 100
            const expectedResult = false
            assert.strictEqual(csharpDependencyGraph.exceedsSizeLimit(size), expectedResult)
        })
        it('should exceed size limit', () => {
            const size = Math.pow(2, 21)
            const expectedResult = true
            assert.strictEqual(csharpDependencyGraph.exceedsSizeLimit(size), expectedResult)
        })
    })

    describe('Test createNamespaceFilenameMapper', () => {
        beforeEach(() => {
            mockedFs.readdir.reset()
            mockedFs.readFile.reset()
            mockedFs.readdir.callsFake(async dirpath => {
                switch (dirpath) {
                    case projectPathUri:
                        return [
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'src',
                                path: projectPathUri,
                            },
                        ]
                    case path.join(projectPathUri, 'src'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'sample.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'model.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                        ]
                    default:
                        return []
                }
            })
        })

        it('should create the map with namespace to filepath mapping', async () => {
            mockedFs.readFile.callsFake(async filePath => {
                if (filePath === path.join(projectPathUri, 'src', 'sample.cs')) {
                    return `namespace Amazon.Cw.Utils.Sample {}`
                }
                if (filePath === path.join(projectPathUri, 'src', 'model.cs')) {
                    return `namespace Amazon.Cw.Model {}`
                }
            })
            await csharpDependencyGraph.createNamespaceFilenameMapper(projectPathUri)
            assert.deepStrictEqual(
                csharpDependencyGraph.namespaceToFilepathDirectory,
                new Map([
                    ['Amazon.Cw.Model', new Set([path.join(projectPathUri, 'src', 'model.cs')])],
                    ['Amazon.Cw.Utils.Sample', new Set([path.join(projectPathUri, 'src', 'sample.cs')])],
                ])
            )
        })
        it('should create empty map', async () => {
            csharpDependencyGraph.namespaceToFilepathDirectory = new Map<string, Set<string>>()
            mockedFs.readFile.callsFake(async filePath => {
                if (filePath === path.join(projectPathUri, 'src', 'sample.cs')) {
                    return `using static Amazon.Cw.Sample;`
                }
                if (filePath === path.join(projectPathUri, 'src', 'model.cs')) {
                    return ``
                }
            })
            await csharpDependencyGraph.createNamespaceFilenameMapper(projectPathUri)
            assert.deepStrictEqual(csharpDependencyGraph.namespaceToFilepathDirectory, new Map([]))
        })
        it('should treat the dot between namespace names as a literal dot', async () => {
            csharpDependencyGraph.namespaceToFilepathDirectory = new Map<string, Set<string>>()
            mockedFs.readFile.callsFake(async filePath => {
                if (filePath === path.join(projectPathUri, 'src', 'sample.cs')) {
                    return `namespace Foo.Bar {}`
                }
                if (filePath === path.join(projectPathUri, 'src', 'model.cs')) {
                    return `namespace Foo Bar {}`
                }
            })
            await csharpDependencyGraph.createNamespaceFilenameMapper(projectPathUri)
            assert.deepStrictEqual(
                csharpDependencyGraph.namespaceToFilepathDirectory,
                new Map([
                    ['Foo.Bar', new Set([path.join(projectPathUri, 'src', 'sample.cs')])],
                    ['Foo', new Set([path.join(projectPathUri, 'src', 'model.cs')])],
                ])
            )
        })
    })
    describe('Test searchDependency', () => {
        beforeEach(() => {
            mockedFs.getFileSize.reset()
            mockedFs.readFile.reset()

            csharpDependencyGraph.namespaceToFilepathDirectory = new Map([
                ['Amazon.Cw.Model', new Set([path.join(projectPathUri, 'src', 'model.cs')])],
                ['Amazon.Cw.Utils.Sample', new Set([path.join(projectPathUri, 'src', 'sample.cs')])],
                [
                    'Amazon.Cw.Props',
                    new Set([
                        path.join(projectPathUri, 'src', 'interface', 'model.cs'),
                        path.join(projectPathUri, 'src', 'interface', 'recommendations.cs'),
                    ]),
                ],
            ])
        })

        it('should return source file only for no dependencies', async () => {
            mockedFs.readFile.resolves(`var total = 5 + 4;`)
            mockedFs.getFileSize.resolves({ size: 1000 })
            const filePath = path.join(projectPathUri, 'main.cs')

            const pickedSourceFiles = await csharpDependencyGraph.searchDependency(filePath)
            assert.deepStrictEqual(pickedSourceFiles, new Set([filePath]))
        })

        it("should return source file with its dependecies' file path", async () => {
            mockedFs.getFileSize.atLeast(1).resolves({ size: 1000 })

            mockedFs.readFile.onFirstCall().resolves(
                `using Amazon.Cw.Props;
        var total = 5 + 4;`
            )
            const pickedSourceFiles = await csharpDependencyGraph.searchDependency(path.join(projectPathUri, 'main.cs'))
            assert.deepStrictEqual(
                pickedSourceFiles,
                new Set([
                    path.join(projectPathUri, 'main.cs'),
                    path.join(projectPathUri, 'src', 'interface', 'recommendations.cs'),
                    path.join(projectPathUri, 'src', 'interface', 'model.cs'),
                ])
            )
        })

        it("should return source file with its dependecies' until it reaches to payload size limit", async () => {
            mockedFs.getFileSize.onFirstCall().resolves({ size: Math.pow(2, 19) })
            mockedFs.getFileSize.onSecondCall().resolves({ size: Math.pow(2, 19) })

            mockedFs.readFile.onFirstCall().resolves(
                `using Amazon.Cw.Props;
        var total = 5 + 4;`
            )
            const pickedSourceFiles = await csharpDependencyGraph.searchDependency(path.join(projectPathUri, 'main.cs'))
            assert.deepStrictEqual(
                pickedSourceFiles,
                new Set([
                    path.join(projectPathUri, 'main.cs'),
                    path.join(projectPathUri, 'src', 'interface', 'model.cs'),
                ])
            )
        })
    })
    describe('Test traverseDir', () => {
        beforeEach(() => {
            mockedFs.getFileSize.reset()
            mockedFs.readFile.reset()
            mockedFs.readdir.reset()
            csharpDependencyGraph.namespaceToFilepathDirectory = new Map([
                ['Amazon.Cw.Model', new Set([path.join(projectPathUri, 'src', 'model.cs')])],
                ['Amazon.Cw.Utils.Sample', new Set([path.join(projectPathUri, 'src', 'sample.cs')])],
                [
                    'Amazon.Cw.Props',
                    new Set([
                        path.join(projectPathUri, 'src', 'interface', 'scan.cs'),
                        path.join(projectPathUri, 'src', 'interface', 'recommendations.cs'),
                    ]),
                ],
            ])
            mockedFs.readdir.callsFake(async dirpath => {
                switch (dirpath) {
                    case projectPathUri:
                        return [
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'src',
                                path: projectPathUri,
                            },
                        ]
                    case path.join(projectPathUri, 'src'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'sample.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'model.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'props',
                                path: path.join(projectPathUri, 'src'),
                            },
                        ]
                    case path.join(projectPathUri, 'src', 'props'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'scan.cs',
                                path: path.join(projectPathUri, 'src', 'props'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'recommendation.cs',
                                path: path.join(projectPathUri, 'src', 'props'),
                            },
                        ]
                    default:
                        return []
                }
            })
        })
        it('should return without traversing due to payload size limit reached', async () => {
            mockedFs.getFileSize.resolves({ size: Math.pow(2, 20) })
            await csharpDependencyGraph.searchDependency(path.join(projectPathUri, 'main.cs'))
            await csharpDependencyGraph.traverseDir(projectPathUri)
            assert.strictEqual(mockedFs.readFile.calledWith(projectPathUri), false)
        })
        it('should traverse through files until it reaches payload size limit', async () => {
            mockedFs.getFileSize.atLeast(1).resolves({ size: Math.pow(2, 19) })
            await csharpDependencyGraph.traverseDir(projectPathUri)
            assert.strictEqual(csharpDependencyGraph.isProjectTruncated, true)
        })
        it('should traverse through all files', async () => {
            mockedFs.getFileSize.atLeast(1).resolves({ size: Math.pow(2, 10) })
            await csharpDependencyGraph.traverseDir(projectPathUri)
            assert.strictEqual(csharpDependencyGraph.isProjectTruncated, false)
        })
    })
    describe('Test getDependencies', () => {
        beforeEach(() => {
            csharpDependencyGraph.namespaceToFilepathDirectory = new Map([
                ['Amazon.Cw.Model', new Set([path.join(projectPathUri, 'src', 'model.cs')])],
                ['Amazon.Cw.Utils.Sample', new Set([path.join(projectPathUri, 'src', 'sample.cs')])],
                [
                    'Amazon.Cw.Props',
                    new Set([
                        path.join(projectPathUri, 'src', 'interface', 'scan.cs'),
                        path.join(projectPathUri, 'src', 'interface', 'recommendations.cs'),
                    ]),
                ],
            ])
        })
        it('should return file paths for given imports', () => {
            const expectedResponse = new Set([
                path.join(projectPathUri, 'src', 'model.cs'),
                path.join(projectPathUri, 'src', 'sample.cs'),
            ])
            assert.deepStrictEqual(
                csharpDependencyGraph.getDependencies(['Amazon.Cw.Utils.Sample', 'Amazon.Cw.Model']),
                expectedResponse
            )
        })
        it('should return empty list', () => {
            assert.deepStrictEqual(csharpDependencyGraph.getDependencies(['Amazon.Cw']), new Set())
        })
    })
    describe('Test readImports', () => {
        it('should return list of imports ', () => {
            const content = `
global using static Amazon.Cw.Utils;
using Amazon.Cw.Model;
using Proto = Amazon.Cw.Prototypes;
namespace Amazon.Toolkit.Demo {
  class Main {
    pulbic print() {

    }
  }
}
        `
            const response = csharpDependencyGraph.readImports(content)
            const expectedImports = ['Amazon.Cw.Utils', 'Amazon.Cw.Model', 'Amazon.Cw.Prototypes']
            assert.deepStrictEqual(response, expectedImports)
        })
        it('should return empty list', () => {
            const content = `
namespace Amazon.Toolkit.Demo {
  class Main {
    pulbic print() {
    }
  }
}
        `
            const response = csharpDependencyGraph.readImports(content)
            assert.deepStrictEqual(response, [])
        })
        it('should read indented, aliased and static imports', () => {
            const content = [
                '    using System.Collections.Generic;',
                '\tglobal using static System.Math;',
                'using   Alias   =   Foo.Bar.Baz;',
                'using X;',
            ].join('\r\n')
            assert.deepStrictEqual(csharpDependencyGraph.readImports(content), [
                'System.Collections.Generic',
                'System.Math',
                'Foo.Bar.Baz',
                'X',
            ])
        })
        it('should treat the dot between names as a literal dot', () => {
            const content = ['using Foo Bar;', 'using Foo,Bar;', 'using Foo-Bar;', 'using Foo.Bar;'].join('\n')
            assert.deepStrictEqual(csharpDependencyGraph.readImports(content), ['Foo.Bar'])
        })
        it('should return every import whatever the lastIndex of the exported regex is', () => {
            const content = ['using Foo.One;', 'using Foo.Two;', 'using Foo.Three;'].join('\n')
            const lastIndex = importRegex.lastIndex
            try {
                importRegex.lastIndex = content.indexOf('using Foo.Two')
                assert.deepStrictEqual(csharpDependencyGraph.readImports(content), ['Foo.One', 'Foo.Two', 'Foo.Three'])
            } finally {
                importRegex.lastIndex = lastIndex
            }
        })

        // Each case takes well under a millisecond. Measured on Node 22.16.0 with the '.' between names unescaped, each
        // 40-character case still finishes and fails the 500 ms limit: in 12.9 to 20.3 s on the first run of that regex
        // in the process, and in 1.1 to 1.3 s on later runs, as in a run of this whole file. Under test:unit, which
        // sets --timeout 0, only a match with a steeper exponential cost would stall the run.
        const largeInputs: { name: string; content: string }[] = [
            { name: 'a long name', content: `using ${'A'.repeat(40)}` },
            { name: 'a long aliased name', content: `using Alias = ${'A'.repeat(40)}` },
            { name: 'a long dotted name', content: `using ${Array(5000).fill('Ab').join('.')}` },
            { name: 'a long run of whitespace', content: `${' '.repeat(100000)}x` },
        ]
        for (const { name, content } of largeInputs) {
            it(`should read ${name} within the time limit`, () => {
                const start = process.hrtime.bigint()
                const response = csharpDependencyGraph.readImports(content)
                const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6

                assert.deepStrictEqual(response, [])
                assert.ok(elapsedMs < 500, `readImports took ${elapsedMs.toFixed(1)} ms`)
            })
        }
    })
    describe('Test generateTruncation', () => {
        before(() => {
            Sinon.stub(Date, 'now').returns(111111111)
        })
        it('should call zip dir', async () => {
            const zipSize = Math.pow(2, 19)
            const zipFileBuffer = 'dummy-zip-data'
            mockedFs.getFileSize.atLeast(1).resolves({ size: zipSize })
            csharpDependencyGraph.createZip = Sinon.stub().returns({
                zipFileBuffer,
                zipFileSize: zipSize,
            })
            // The real-path check of copyFileToTmp reads the disk, and the paths of this test do not exist
            Sinon.stub(csharpDependencyGraph as any, 'isRealPathBelow').returns(true)
            const expectedResult = {
                rootDir: path.join(tempDirPath, 'codewhisperer_scan_111111111'),
                zipFileBuffer,
                scannedFiles: new Set([path.join(projectPathUri, 'main.cs')]),
                srcPayloadSizeInBytes: zipSize,
                zipFileSizeInBytes: zipSize,
                buildPayloadSizeInBytes: 0,
                lines: 0,
            }

            const trucation = await csharpDependencyGraph.generateTruncation(path.join(projectPathUri, 'main.cs'))

            assert.deepStrictEqual(trucation, expectedResult)
        })
    })

    describe('Test filterFiles', () => {
        beforeEach(() => {
            mockedFs.isFile.reset()
            mockedFs.isFile.resolves(false)
            mockedFs.readdir.reset()
            mockedFs.readFile.reset()
            // setup sample directory structure
            mockedFs.readdir.callsFake(async dirpath => {
                switch (dirpath) {
                    case projectPathUri:
                        return [
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'src',
                                path: projectPathUri,
                            },
                        ]
                    case path.join(projectPathUri, 'src'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: '.gitignore',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'sample.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'model.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'bin',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => false,
                                isDirectory: () => true,
                                isSymbolicLink: () => false,
                                name: 'Obj',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'ignoredFile1.cs',
                                path: path.join(projectPathUri, 'src'),
                            },
                            // Names that end with "cs" but not with ".cs"
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'invite.ics',
                                path: path.join(projectPathUri, 'src'),
                            },
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'topics',
                                path: path.join(projectPathUri, 'src'),
                            },
                        ]
                    case path.join(projectPathUri, 'src', 'bin'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'bin-file.cs',
                                path: path.join(projectPathUri, 'src', 'bin'),
                            },
                        ]
                    case path.join(projectPathUri, 'src', 'Obj'):
                        return [
                            {
                                isFile: () => true,
                                isDirectory: () => false,
                                isSymbolicLink: () => false,
                                name: 'obj-file.cs',
                                path: path.join(projectPathUri, 'src', 'Obj'),
                            },
                        ]
                    default:
                        return []
                }
            })
        })

        it('should return all files in the workspace not excluded by gitignore', async function () {
            const gitignoreContent = `
ignoredFile1.cs

# Build results
[Dd]ebug/
[Dd]ebugPublic/
[Rr]elease/
[Rr]eleases/
x64/
x86/
[Ww][Ii][Nn]32/
[Aa][Rr][Mm]/
[Aa][Rr][Mm]64/
bld/
[Bb]in/
[Oo]bj/
`
            mockedFs.readFile.callsFake(async filePath => {
                if (filePath.endsWith('.gitignore')) {
                    return gitignoreContent
                }
                return ''
            })

            const allFiles = await csharpDependencyGraph.getFiles(projectPathUri)

            const csharpFiles = await csharpDependencyGraph.filterFiles(projectPathUri, allFiles)

            assert.strictEqual(csharpFiles.length, 2)

            // returns git allowed c# files
            assert.deepStrictEqual(csharpFiles, [
                path.join(projectPathUri, 'src', 'sample.cs'),
                path.join(projectPathUri, 'src', 'model.cs'),
            ])
        })

        it('should log the number of .gitignore files and of the files that they exclude', async function () {
            mockedFs.readFile.callsFake(async filePath =>
                filePath.endsWith('.gitignore') ? 'ignoredFile1.cs\n[Bb]in/\n' : ''
            )
            const allFiles = await csharpDependencyGraph.getFiles(projectPathUri)

            const kept = await csharpDependencyGraph.filterOutGitIgnoredFiles(projectPathUri, allFiles)

            assert.strictEqual(allFiles.length, 8)
            assert.strictEqual(kept.length, 6)
            const gitIgnoreLogs = mockedLogging.debug
                .getCalls()
                .map(call => String(call.args[0]))
                .filter(message => message.includes('.gitignore'))
            assert.deepStrictEqual(gitIgnoreLogs, ['.gitignore files applied: 1; files excluded: 2 of 8'])
        })
    })

    // On Windows a backslash is a separator, so a file cannot have this name there
    if (process.platform !== 'win32') {
        describe('Test filterFiles with a file whose name ends with \\.gitignore', () => {
            const root = path.resolve('/names')
            const entry = (name: string) => ({
                isFile: () => true,
                isDirectory: () => false,
                isSymbolicLink: () => false,
                name,
            })

            beforeEach(() => {
                mockedFs.readdir.reset()
                mockedFs.readFile.reset()
                mockedFs.readdir.callsFake(async (dirPath: string) =>
                    dirPath === root
                        ? [entry('Program.cs'), entry('Gen.cs'), entry('.gitignore'), entry('x\\.gitignore')]
                        : []
                )
                mockedFs.readFile.callsFake(async (filePath: string) => {
                    switch (filePath) {
                        case path.join(root, '.gitignore'):
                            return 'Gen.cs\n'
                        case path.join(root, 'x\\.gitignore'):
                            return 'Program.cs\n'
                        default:
                            throw new Error(`unexpected read of ${filePath}`)
                    }
                })
            })

            it('applies the .gitignore file and not a file named x\\.gitignore', async () => {
                const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, root)
                const files = await graph.getFiles(root)

                const kept = await graph.filterFiles(root, files)

                assert.deepStrictEqual(kept, [path.join(root, 'Program.cs')])
            })
        })
    }

    describe('Test filterFiles with a .gitignore file above the scan root', () => {
        const proj = path.resolve('/proj')
        const scanRoot = path.join(proj, 'src', 'App')

        beforeEach(() => {
            mockedFs.readFile.reset()
            mockedFs.exists.reset()
            // /proj/.gitignore, in the workspace folder, excludes bin/
            mockedFs.exists.callsFake(async (filePath: string) => filePath === path.join(proj, '.gitignore'))
            mockedFs.readFile.callsFake(async (filePath: string) => {
                if (filePath === path.join(proj, '.gitignore')) {
                    return 'bin/\n'
                }
                throw new Error(`unexpected read of ${filePath}`)
            })
        })

        it('applies no .gitignore file above the scan root and does not look for one', async () => {
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, proj)
            const files = [path.join(scanRoot, 'Program.cs'), path.join(scanRoot, 'bin', 'Debug', 'Gen.cs')]

            const kept = await graph.filterFiles(scanRoot, files)

            assert.deepStrictEqual(kept, files)
            const gitIgnorePathsUsed = [...mockedFs.exists.getCalls(), ...mockedFs.readFile.getCalls()]
                .map(call => String(call.args[0]))
                .filter(filePath => path.basename(filePath) === '.gitignore')
            assert.deepStrictEqual(gitIgnorePathsUsed, [])
        })
    })

    describe('Test generateTruncation copy destinations', () => {
        const workspaceFolder = path.resolve('/work/project')

        beforeEach(() => {
            mockedFs.copyFile.reset()
            mockedFs.copyFile.resolves()
            mockedFs.getFileSize.reset()
            mockedFs.getFileSize.atLeast(1).resolves({ size: 100 })
            mockedFs.isFile.reset()
            mockedFs.isFile.resolves(true)
            mockedFs.readFile.reset()
            // Two lines and no import
            mockedFs.readFile.resolves('class X {}\n')
            mockedFs.exists.reset()
            mockedFs.exists.resolves(false)
            mockedFs.readdir.reset()
        })

        // Scans `filePath`, the only file in its folder, and returns the truncation and each copy destination
        async function scanCopyDestinations(filePath: string) {
            mockedFs.readdir.callsFake(async (dirPath: string) =>
                dirPath === path.dirname(filePath)
                    ? [
                          {
                              isFile: () => true,
                              isDirectory: () => false,
                              isSymbolicLink: () => false,
                              name: path.basename(filePath),
                          },
                      ]
                    : []
            )
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, workspaceFolder)
            graph.createZip = Sinon.stub().returns({ zipFileBuffer: Buffer.from(''), zipFileSize: 0 })
            // The real-path check of copyFileToTmp reads the disk, and the paths of these tests do not exist
            Sinon.stub(graph as any, 'isRealPathBelow').returns(true)

            const truncation = await graph.generateTruncation(filePath)

            const destinations: string[] = mockedFs.copyFile.getCalls().map(call => call.args[1])
            for (const destination of destinations) {
                assert.ok(
                    destination.startsWith(truncation.rootDir + path.sep),
                    `${destination} is not in the truncation folder ${truncation.rootDir}`
                )
            }
            return { rootDir: truncation.rootDir, destinations, truncation }
        }

        it('copies a file below the workspace folder to its path relative to the workspace folder', async () => {
            const filePath = path.join(workspaceFolder, 'App', 'x.cs')
            const { rootDir, destinations, truncation } = await scanCopyDestinations(filePath)

            assert.deepStrictEqual(destinations, [path.join(rootDir, 'App', 'x.cs')])
            assert.deepStrictEqual(truncation.scannedFiles, new Set([filePath]))
            assert.strictEqual(truncation.srcPayloadSizeInBytes, 100)
            assert.strictEqual(truncation.lines, 2)
        })

        it('copies a file in a sibling folder whose name starts with the workspace folder name into the truncation folder', async () => {
            const { rootDir, destinations } = await scanCopyDestinations(path.resolve('/work/project-other/x.cs'))

            assert.deepStrictEqual(destinations, [path.join(rootDir, 'x.cs')])
        })

        it('copies a file in a folder whose name starts with .. to its path relative to the workspace folder', async () => {
            const filePath = path.join(workspaceFolder, '..cache', 'x.cs')
            const { rootDir, destinations, truncation } = await scanCopyDestinations(filePath)

            assert.deepStrictEqual(destinations, [path.join(rootDir, '..cache', 'x.cs')])
            assert.deepStrictEqual(truncation.scannedFiles, new Set([filePath]))
        })

        it('does not copy a file to scan whose path relative to its workspace folder leaves the truncation folder, and fails', async () => {
            // getWorkspaceFolder returns a workspace folder that does not hold the file
            mockedGetWorkspaceFolder.returns({ uri: workspaceFolder, name: 'project' })

            await assert.rejects(scanCopyDestinations(path.resolve('/work/project-other/x.cs')), {
                message: fileToScanNotCopied,
            })

            assert.strictEqual(mockedFs.copyFile.callCount, 0)
            assert.strictEqual(mockedLogging.warn.callCount, 1)
        })

        it('does not copy a file to scan whose copy would be the truncation folder itself, and fails', async () => {
            // isFile is false, so getProjectPath returns the scanned path itself
            mockedFs.isFile.resolves(false)

            await assert.rejects(scanCopyDestinations(path.resolve('/elsewhere/x.cs')), {
                message: fileToScanNotCopied,
            })

            assert.strictEqual(mockedFs.copyFile.callCount, 0)
            assert.strictEqual(mockedLogging.warn.callCount, 1)
        })
    })

    // Not run on Windows, where creating a symbolic link needs a privilege that a test run may not have
    if (process.platform !== 'win32') {
        describe('Test generateTruncation on a temporary directory tree', () => {
            let tempDir: string
            let ws: string
            let diskWorkspace: Workspace

            beforeEach(() => {
                tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'csharp-dependency-graph-'))
                // The workspace.fs methods that the scan calls, with the node calls of the standalone runtime and a
                // temporary folder in tempDir
                diskWorkspace = {
                    getWorkspaceFolder: () => undefined,
                    fs: {
                        copyFile: async (src: string, dest: string) => {
                            await fs.promises.mkdir(path.dirname(dest), { recursive: true })
                            await fs.promises.copyFile(src, dest)
                        },
                        exists: (filePath: string) =>
                            fs.promises.access(filePath).then(
                                () => true,
                                () => false
                            ),
                        getFileSize: (filePath: string) => fs.promises.stat(filePath),
                        getTempDirPath: () => path.join(tempDir, 'tmp'),
                        isFile: async (filePath: string) => (await fs.promises.stat(filePath)).isFile(),
                        readdir: (dirPath: string) => fs.promises.readdir(dirPath, { withFileTypes: true }),
                        readFile: (filePath: string) => fs.promises.readFile(filePath, 'utf-8'),
                        rm: (dirPath: string, options: fs.RmOptions) => fs.promises.rm(dirPath, options),
                    },
                } as unknown as Workspace
                // The workspace folder ws, and next to it the folder outside
                ws = path.join(tempDir, 'ws')
                fs.mkdirSync(path.join(ws, 'App'), { recursive: true })
                fs.writeFileSync(path.join(ws, 'App', 'Program.cs'), 'namespace App { class Program {} }\n')
                fs.mkdirSync(path.join(tempDir, 'outside'))
                fs.writeFileSync(path.join(tempDir, 'outside', 'secret.txt'), 'outside secret\n')
            })

            afterEach(() => {
                fs.rmSync(tempDir, { recursive: true, force: true })
            })

            // The path and the content of each file in the zip
            function zipFiles(zipFileBuffer: Buffer): Map<string, string> {
                return new Map(
                    new admZip(zipFileBuffer)
                        .getEntries()
                        .filter(entry => !entry.isDirectory)
                        .map(entry => [entry.entryName, entry.getData().toString()])
                )
            }

            function zipPathsWithSecret(files: Map<string, string>): string[] {
                return [...files].filter(([, content]) => content.includes('outside secret')).map(([name]) => name)
            }

            // The source path in ws of each file in the zip
            function zipSourcePaths(files: Map<string, string>): Set<string> {
                return new Set([...files.keys()].map(name => path.join(ws, ...name.split('/'))))
            }

            // The scanned files are those in the zip, and the size and the line count are those of App/Program.cs only
            function assertOnlyProgramScanned(truncation: Truncation) {
                const files = zipFiles(truncation.zipFileBuffer)
                assert.deepStrictEqual([...files.keys()], ['App/Program.cs'])
                assert.deepStrictEqual(truncation.scannedFiles, zipSourcePaths(files))
                assert.strictEqual(
                    truncation.srcPayloadSizeInBytes,
                    Buffer.byteLength('namespace App { class Program {} }\n')
                )
                assert.strictEqual(truncation.lines, 2)
            }

            it('leaves a symbolic link in the scanned folder out of the scanned files and the zip', async () => {
                fs.symlinkSync('../../outside/secret.txt', path.join(ws, 'App', 'Linked.cs'))
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                const files = zipFiles(truncation.zipFileBuffer)
                assert.deepStrictEqual(zipPathsWithSecret(files), [])
                assert.deepStrictEqual([...files.keys()], ['App/Program.cs'])
                assert.deepStrictEqual(truncation.scannedFiles, new Set([path.join(ws, 'App', 'Program.cs')]))
                // getFiles leaves the link out, so the copy step does not get it and logs no warning
                assert.strictEqual(mockedLogging.warn.callCount, 0)
                assert.ok(
                    mockedLogging.debug.calledWith(
                        `Entry that readdir reports as a symbolic link left out of the files listed in ${path.join(ws, 'App')}: ${path.join(ws, 'App', 'Linked.cs')}`
                    )
                )
            })

            it('lists an entry that readdir reports as a symbolic link when lstat reports a file, and leaves out one that lstat cannot read', async () => {
                fs.writeFileSync(path.join(ws, 'App', 'Helper.cs'), 'namespace Helpers { class Helper {} }\n')
                // As readdir does on Windows for a reparse point that is not a link, such as a cloud file placeholder
                const readdir = diskWorkspace.fs.readdir
                ;(diskWorkspace.fs as any).readdir = async (dirPath: string) => [
                    ...(await readdir(dirPath)).map(entry => ({
                        name: entry.name,
                        isDirectory: () => entry.isDirectory(),
                        isFile: () => false,
                        isSymbolicLink: () => entry.name === 'Helper.cs' || entry.isSymbolicLink(),
                    })),
                    // An entry that is gone when lstat reads it
                    ...(dirPath === path.join(ws, 'App')
                        ? [
                              {
                                  name: 'Gone.cs',
                                  isDirectory: () => false,
                                  isFile: () => false,
                                  isSymbolicLink: () => true,
                              },
                          ]
                        : []),
                ]
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                assert.deepStrictEqual([...zipFiles(truncation.zipFileBuffer).keys()].sort(), [
                    'App/Helper.cs',
                    'App/Program.cs',
                ])
                assert.ok(
                    mockedLogging.debug.calledWith(
                        `Entry that readdir reports as a symbolic link left out of the files listed in ${path.join(ws, 'App')}: ${path.join(ws, 'App', 'Gone.cs')}`
                    )
                )
            })

            it('fails when the file to scan is a symbolic link to a file outside the workspace folder, and removes the truncation folder', async () => {
                // Next to Program.cs, whose copy succeeds; and alone in its folder, so no file is copied
                fs.mkdirSync(path.join(ws, 'Solo'))
                for (const linkPath of [path.join(ws, 'App', 'Main.cs'), path.join(ws, 'Solo', 'Main.cs')]) {
                    fs.symlinkSync('../../outside/secret.txt', linkPath)
                    const logging = stubInterface<Logging>()
                    const graph = new CsharpDependencyGraph(diskWorkspace, logging, ws)

                    // getFiles leaves the link out, but searchDependency adds the file to scan to the files that
                    // generateTruncation copies
                    await assert.rejects(graph.generateTruncation(linkPath), { message: fileToScanNotCopied })

                    assert.deepStrictEqual(
                        logging.warn.getCalls().map(call => call.args[0]),
                        [
                            `File ${linkPath} not copied for the scan, as its real path is not below the real path of its project folder, or one of those real paths could not be resolved`,
                        ]
                    )
                    assert.strictEqual(fs.existsSync((graph as any).getTruncDirPath()), false)
                }
            })

            it('fails with the same error when the copies of the other files cannot be removed', async () => {
                const linkPath = path.join(ws, 'App', 'Main.cs')
                fs.symlinkSync('../../outside/secret.txt', linkPath)
                ;(diskWorkspace.fs as any).rm = async () => {
                    throw new Error('EBUSY: resource busy or locked')
                }
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                await assert.rejects(graph.generateTruncation(linkPath), { message: fileToScanNotCopied })

                assert.ok(
                    mockedLogging.warn.calledWith(
                        'Copies of the files to scan not removed: Error: EBUSY: resource busy or locked'
                    )
                )
            })

            it('leaves a file whose copy would not be below the truncation folder out of the scanned files and the totals', async () => {
                const mainPath = path.join(ws, 'App', 'Main.cs')
                fs.writeFileSync(mainPath, 'namespace App {\n    class Main {}\n}\n')
                // The workspace folder returned for Main.cs does not hold it
                const otherFolder = path.join(tempDir, 'other')
                diskWorkspace.getWorkspaceFolder = (uri: string) =>
                    uri === mainPath ? { uri: otherFolder, name: 'other' } : undefined
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                // The scan of Program.cs picks Main.cs too, as a file in the same folder
                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                assertOnlyProgramScanned(truncation)
                assert.deepStrictEqual(
                    mockedLogging.warn.getCalls().map(call => call.args[0]),
                    [`File ${mainPath} not copied for the scan, as its copy would not be below the destination folder`]
                )
            })

            it('leaves a file whose real path cannot be resolved out of the scanned files and the totals', async () => {
                const mainPath = path.join(ws, 'App', 'Main.cs')
                fs.writeFileSync(mainPath, 'namespace App {\n    class Main {}\n}\n')
                const realpathNative = fs.realpathSync.native
                const realpathStub = Sinon.stub(fs.realpathSync, 'native').callsFake(((filePath: fs.PathLike) => {
                    if (filePath === mainPath) {
                        throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${mainPath}'`), {
                            code: 'ENOENT',
                        })
                    }
                    return realpathNative(filePath)
                }) as typeof fs.realpathSync.native)
                try {
                    const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                    // The scan of Program.cs picks Main.cs too, as a file in the same folder
                    const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                    assertOnlyProgramScanned(truncation)
                    assert.deepStrictEqual(
                        mockedLogging.warn.getCalls().map(call => call.args[0]),
                        [
                            `File ${mainPath} not copied for the scan, as its real path is not below the real path of its project folder, or one of those real paths could not be resolved`,
                        ]
                    )
                } finally {
                    realpathStub.restore()
                }
            })

            it('fails when the real path of the project folder cannot be resolved, and names the file to scan in its warning', async () => {
                const programPath = path.join(ws, 'App', 'Program.cs')
                const realpathNative = fs.realpathSync.native
                const realpathStub = Sinon.stub(fs.realpathSync, 'native').callsFake(((filePath: fs.PathLike) => {
                    if (filePath === ws) {
                        throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${ws}'`), {
                            code: 'ENOENT',
                        })
                    }
                    return realpathNative(filePath)
                }) as typeof fs.realpathSync.native)
                try {
                    const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                    await assert.rejects(graph.generateTruncation(programPath), { message: fileToScanNotCopied })

                    assert.deepStrictEqual(
                        mockedLogging.warn.getCalls().map(call => call.args[0]),
                        [
                            `File ${programPath} not copied for the scan, as its real path is not below the real path of its project folder, or one of those real paths could not be resolved`,
                        ]
                    )
                } finally {
                    realpathStub.restore()
                }
            })

            it('fails when the file to scan is below a link whose target has a .. after a linked directory', async () => {
                // ws/linkdir links to ../other/deep, and ws/x links to linkdir/../realdir. The operating system applies
                // the .. after linkdir to other/deep, so ws/x is other/realdir. fs.realpathSync removes linkdir/.. from
                // the link text, so it does not resolve linkdir and gives ws/realdir.
                const other = path.join(tempDir, 'other')
                fs.mkdirSync(path.join(other, 'deep'), { recursive: true })
                fs.mkdirSync(path.join(other, 'realdir'))
                fs.writeFileSync(path.join(other, 'realdir', 'App.cs'), 'outside secret\n')
                fs.mkdirSync(path.join(ws, 'realdir'))
                fs.writeFileSync(path.join(ws, 'realdir', 'App.cs'), 'namespace App { class App {} }\n')
                // Link texts as written, as path.join would remove the ..
                fs.symlinkSync('../other/deep', path.join(ws, 'linkdir'))
                fs.symlinkSync('linkdir/../realdir', path.join(ws, 'x'))
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                await assert.rejects(graph.generateTruncation(path.join(ws, 'x', 'App.cs')), {
                    message: fileToScanNotCopied,
                })

                assert.strictEqual(fs.existsSync((graph as any).getTruncDirPath()), false)
            })

            it('takes off the totals the size and the lines of each pick of a file that is not copied', async () => {
                const contents: Record<string, string> = {
                    'Program.cs': 'using Lib;\nusing Helpers;\nnamespace App {}\n',
                    'Helpers.cs': 'using Lib;\nnamespace Helpers {}\n',
                    'Lib.cs': 'namespace Lib {}\n',
                }
                for (const [name, content] of Object.entries(contents)) {
                    fs.writeFileSync(path.join(ws, 'App', name), content)
                }
                // Program.cs and Helpers.cs both import Lib, so the scan picks Lib.cs twice
                const libPath = path.join(ws, 'App', 'Lib.cs')
                diskWorkspace.getWorkspaceFolder = (uri: string) =>
                    uri === libPath ? { uri: path.join(tempDir, 'other'), name: 'other' } : undefined
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                const files = zipFiles(truncation.zipFileBuffer)
                assert.deepStrictEqual([...files.keys()].sort(), ['App/Helpers.cs', 'App/Program.cs'])
                assert.deepStrictEqual(truncation.scannedFiles, zipSourcePaths(files))
                assert.strictEqual(
                    truncation.srcPayloadSizeInBytes,
                    Buffer.byteLength(contents['Program.cs']) + Buffer.byteLength(contents['Helpers.cs'])
                )
                // 4 lines in Program.cs and 3 in Helpers.cs
                assert.strictEqual(truncation.lines, 7)
            })
        })
    }
})
