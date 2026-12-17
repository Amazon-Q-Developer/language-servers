import { Logging, Workspace } from '@aws/language-server-runtimes/server-interface'
import * as admZip from 'adm-zip'
import * as assert from 'assert'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import * as Sinon from 'sinon'
import { StubbedInstance, stubInterface } from 'ts-sinon'
import { CsharpDependencyGraph, importRegex } from './csharpDependencyGraph'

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

        // Each line takes well under a millisecond. Measured on Node 22.16.0 with the '.' between names unescaped, each
        // 40-character case still finishes and fails the 500 ms limit: in 12.9 to 14.4 s on the first run of that regex
        // in the process, and in about 1.1 s (2.2 to 2.3 times the limit) on later runs, as in a run of this whole file.
        // Under test:unit, which sets --timeout 0, only a match with a steeper exponential cost would stall the run.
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
        const inProj = (...segments: string[]) => path.join(proj, ...segments)
        const entry = (name: string, isDirectory: boolean) => ({
            isFile: () => !isDirectory,
            isDirectory: () => isDirectory,
            isSymbolicLink: () => false,
            name,
        })
        // The active file is /proj/src/App/Program.cs, so the scan root is /proj/src/App
        const scanRoot = path.dirname(inProj('src', 'App', 'Program.cs'))

        beforeEach(() => {
            mockedFs.readdir.reset()
            mockedFs.readFile.reset()
            mockedFs.exists.reset()
            mockedFs.readdir.callsFake(async (dirPath: string) => {
                switch (dirPath) {
                    case inProj('src', 'App'):
                        return [entry('Program.cs', false), entry('bin', true)]
                    case inProj('src', 'App', 'bin'):
                        return [entry('Debug', true)]
                    case inProj('src', 'App', 'bin', 'Debug'):
                        return [entry('Gen.cs', false)]
                    default:
                        return []
                }
            })
            // /proj/.gitignore is the only .gitignore file
            mockedFs.exists.callsFake(async (filePath: string) => filePath === inProj('.gitignore'))
            mockedFs.readFile.callsFake(async (filePath: string) => {
                if (filePath === inProj('.gitignore')) {
                    return 'bin/\n'
                }
                throw new Error(`unexpected read of ${filePath}`)
            })
        })

        it('applies the .gitignore file of the workspace folder to a scan root below it', async () => {
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, proj)
            const files = await graph.getFiles(scanRoot)

            const kept = await graph.filterFiles(scanRoot, files)

            assert.deepStrictEqual(files, [
                inProj('src', 'App', 'Program.cs'),
                inProj('src', 'App', 'bin', 'Debug', 'Gen.cs'),
            ])
            assert.deepStrictEqual(kept, [inProj('src', 'App', 'Program.cs')])
        })

        it('applies the .gitignore file of the workspace folder to a scan root in a folder whose name starts with ..', async () => {
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, proj)
            const cacheScanRoot = inProj('..cache', 'App')
            const files = [path.join(cacheScanRoot, 'Program.cs'), path.join(cacheScanRoot, 'bin', 'Debug', 'Gen.cs')]

            const kept = await graph.filterFiles(cacheScanRoot, files)

            assert.deepStrictEqual(kept, [path.join(cacheScanRoot, 'Program.cs')])
        })

        it('does not apply a .gitignore file above the workspace folder', async () => {
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, inProj('src'))
            const files = await graph.getFiles(scanRoot)

            const kept = await graph.filterFiles(scanRoot, files)

            assert.deepStrictEqual(kept, files)
        })

        it('skips a .gitignore path above the scan root that cannot be read as a file', async () => {
            // exists is true for a folder named .gitignore, and reading it fails
            mockedFs.readFile.callsFake(async (filePath: string) => {
                if (filePath === inProj('.gitignore')) {
                    throw Object.assign(new Error('EISDIR: illegal operation on a directory, read'), { code: 'EISDIR' })
                }
                throw new Error(`unexpected read of ${filePath}`)
            })
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, proj)
            const files = await graph.getFiles(scanRoot)

            const kept = await graph.filterFiles(scanRoot, files)

            assert.deepStrictEqual(kept, files)
            const gitIgnoreLogs = mockedLogging.debug
                .getCalls()
                .map(call => String(call.args[0]))
                .filter(message => message.includes('.gitignore'))
            assert.deepStrictEqual(gitIgnoreLogs, [
                '.gitignore file above the scan root skipped, as it could not be read: EISDIR',
            ])
        })
    })

    describe('Test filterFiles in a repository below the workspace folder', () => {
        const ws = path.resolve('/ws')
        const inWs = (...segments: string[]) => path.join(ws, ...segments)
        // /ws/.gitignore excludes all of /ws/external, and /ws/external/Lib is a repository of its own
        const gitIgnoreContents: Record<string, string> = {
            [inWs('.gitignore')]: '/external/\n',
            [inWs('external', 'Lib', '.gitignore')]: 'Bar.cs\n',
        }
        let existingPaths: string[]

        beforeEach(() => {
            mockedFs.readFile.reset()
            mockedFs.exists.reset()
            mockedFs.exists.callsFake(async (filePath: string) => existingPaths.includes(filePath))
            mockedFs.readFile.callsFake(async (filePath: string) => {
                const content = gitIgnoreContents[filePath]
                if (content === undefined) {
                    throw new Error(`unexpected read of ${filePath}`)
                }
                return content
            })
        })

        async function filterInScanRoot(scanRoot: string) {
            const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, ws)
            const files = [path.join(scanRoot, 'Foo.cs'), path.join(scanRoot, 'Bar.cs')]
            return { files, kept: await graph.filterFiles(scanRoot, files) }
        }

        it('applies no .gitignore file above the folder that holds .git', async () => {
            existingPaths = [inWs('.gitignore'), inWs('external', 'Lib', '.git')]

            const { files, kept } = await filterInScanRoot(inWs('external', 'Lib', 'src'))

            assert.deepStrictEqual(kept, files)
            Sinon.assert.neverCalledWith(mockedFs.readFile, inWs('.gitignore'))
        })

        it('applies the .gitignore file of the folder that holds .git', async () => {
            existingPaths = [inWs('.gitignore'), inWs('external', 'Lib', '.gitignore'), inWs('external', 'Lib', '.git')]

            const { kept } = await filterInScanRoot(inWs('external', 'Lib', 'src'))

            assert.deepStrictEqual(kept, [inWs('external', 'Lib', 'src', 'Foo.cs')])
            Sinon.assert.neverCalledWith(mockedFs.readFile, inWs('.gitignore'))
        })

        it('applies no .gitignore file above a scan root that holds .git', async () => {
            existingPaths = [inWs('.gitignore'), inWs('external', 'Lib', '.git')]

            const { files, kept } = await filterInScanRoot(inWs('external', 'Lib'))

            assert.deepStrictEqual(kept, files)
            Sinon.assert.notCalled(mockedFs.readFile)
        })
    })

    describe('Test filterFiles with a scan root that is not below the workspace folder', () => {
        beforeEach(() => {
            mockedFs.readFile.reset()
            mockedFs.exists.reset()
            // Every folder holds a .gitignore file that excludes all C# files, so a .gitignore file applied from a
            // folder above the scan root would exclude Program.cs
            mockedFs.exists.callsFake(async (filePath: string) => path.basename(filePath) === '.gitignore')
            mockedFs.readFile.callsFake(async (filePath: string) => {
                if (path.basename(filePath) === '.gitignore') {
                    return '*.cs\n'
                }
                throw new Error(`unexpected read of ${filePath}`)
            })
        })

        const cases = [
            {
                name: 'a sibling folder whose name starts with the workspace folder name',
                workspaceFolder: path.resolve('/proj/src/Ap'),
                scanRoot: path.resolve('/proj/src/App'),
            },
            {
                name: 'outside the workspace folder',
                workspaceFolder: path.resolve('/proj'),
                scanRoot: path.resolve('/elsewhere/App'),
            },
            {
                name: 'the parent of the workspace folder',
                workspaceFolder: path.resolve('/proj/src'),
                scanRoot: path.resolve('/proj'),
            },
        ]
        for (const { name, workspaceFolder, scanRoot } of cases) {
            it(`looks for no .gitignore file above a scan root that is ${name}`, async () => {
                const graph = new CsharpDependencyGraph(mockedWorkspace, mockedLogging, workspaceFolder)
                const files = [path.join(scanRoot, 'Program.cs')]

                const kept = await graph.filterFiles(scanRoot, files)

                assert.deepStrictEqual(kept, files)
                Sinon.assert.notCalled(mockedFs.exists)
            })
        }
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
            mockedFs.readFile.resolves('')
            mockedFs.exists.reset()
            mockedFs.exists.resolves(false)
            mockedFs.readdir.reset()
        })

        // Scans `filePath`, the only file in its folder, and returns the truncation folder and each copy destination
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
            return { rootDir: truncation.rootDir, destinations }
        }

        it('copies a file below the workspace folder to its path relative to the workspace folder', async () => {
            const { rootDir, destinations } = await scanCopyDestinations(path.join(workspaceFolder, 'App', 'x.cs'))

            assert.deepStrictEqual(destinations, [path.join(rootDir, 'App', 'x.cs')])
        })

        it('copies a file in a sibling folder whose name starts with the workspace folder name into the truncation folder', async () => {
            const { rootDir, destinations } = await scanCopyDestinations(path.resolve('/work/project-other/x.cs'))

            assert.deepStrictEqual(destinations, [path.join(rootDir, 'x.cs')])
        })

        it('does not copy a file whose path relative to its workspace folder leaves the truncation folder', async () => {
            // getWorkspaceFolder returns a workspace folder that does not hold the file
            mockedGetWorkspaceFolder.returns({ uri: workspaceFolder, name: 'project' })

            const { destinations } = await scanCopyDestinations(path.resolve('/work/project-other/x.cs'))

            assert.deepStrictEqual(destinations, [])
            assert.strictEqual(mockedLogging.warn.callCount, 1)
        })

        it('does not copy a file whose copy would be the truncation folder itself', async () => {
            // isFile is false, so getProjectPath returns the scanned path itself
            mockedFs.isFile.resolves(false)

            const { destinations } = await scanCopyDestinations(path.resolve('/elsewhere/x.cs'))

            assert.deepStrictEqual(destinations, [])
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

            it('leaves a symbolic link in the scanned folder out of the scanned files and the zip', async () => {
                fs.symlinkSync('../../outside/secret.txt', path.join(ws, 'App', 'Leak.cs'))
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Program.cs'))

                const files = zipFiles(truncation.zipFileBuffer)
                assert.deepStrictEqual(zipPathsWithSecret(files), [])
                assert.deepStrictEqual([...files.keys()], ['App/Program.cs'])
                assert.deepStrictEqual(truncation.scannedFiles, new Set([path.join(ws, 'App', 'Program.cs')]))
            })

            it('does not copy a file to scan that is a symbolic link to a file outside the workspace folder', async () => {
                fs.symlinkSync('../../outside/secret.txt', path.join(ws, 'App', 'Main.cs'))
                const graph = new CsharpDependencyGraph(diskWorkspace, mockedLogging, ws)

                // getFiles leaves the link out, but searchDependency adds the file to scan to the files that
                // generateTruncation copies
                const truncation = await graph.generateTruncation(path.join(ws, 'App', 'Main.cs'))

                const files = zipFiles(truncation.zipFileBuffer)
                assert.deepStrictEqual(zipPathsWithSecret(files), [])
                assert.deepStrictEqual([...files.keys()], ['App/Program.cs'])
                assert.deepStrictEqual(
                    mockedLogging.warn.getCalls().map(call => call.args[0]),
                    [
                        'File not copied for the scan, as its real path is not below the real path of its project folder, or could not be resolved',
                    ]
                )
            })
        })
    }
})
