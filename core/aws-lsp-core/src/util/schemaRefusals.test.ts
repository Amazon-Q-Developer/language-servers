import * as assert from 'assert'
import sinon from 'ts-sinon'
import { SchemaRefusals, reportRefusedDefaultSchema } from './schemaRefusals'
import { SCHEMA_URL_NOT_ALLOWED, SchemaUrlNotAllowedError } from './schemaUrl'

const ROOT = 'https://schemas.example.com/a/root.json'
const PART = 'https://schemas.example.com/a/part.json'
const REFUSED = 'https://other.example.net/x.json'

function loader(files: Record<string, object | string>) {
    return async (url: string) => {
        if (url === REFUSED) {
            throw new SchemaUrlNotAllowedError(url)
        }
        if (!(url in files)) {
            throw new Error(`not found: ${url}`)
        }
        const file = files[url]
        return typeof file === 'string' ? file : JSON.stringify(file)
    }
}

describe('SchemaRefusals', () => {
    afterEach(() => sinon.restore())

    it('answers a refusal with an empty schema and passes other results and errors through', async () => {
        const load = new SchemaRefusals().wrap(loader({ [ROOT]: { type: 'object' } }))

        assert.strictEqual(await load(REFUSED), '{}')
        assert.strictEqual(await load(ROOT), '{"type":"object"}')
        await assert.rejects(load('https://schemas.example.com/missing.json'), /not found/)
    })

    it('warns for a refused URL reached through a relative $ref of a loaded schema', async () => {
        const refusals = new SchemaRefusals()
        const load = refusals.wrap(
            loader({
                [ROOT]: { properties: { p: { $ref: 'part.json#/definitions/P' } } },
                [PART]: { items: [{ $ref: REFUSED }] },
            })
        )
        await load(ROOT)
        await load(PART)
        await load(REFUSED)

        const [warning, ...rest] = refusals.diagnostics(ROOT)

        assert.deepStrictEqual(rest, [])
        assert.strictEqual(warning.code, SCHEMA_URL_NOT_ALLOWED)
        assert.strictEqual(warning.severity, 2)
        assert.ok(warning.source)
        assert.ok(warning.message.includes(REFUSED))
    })

    it('does not warn for a refused URL the chain does not reach, a same-document $ref or an ignored URL', async () => {
        const refusals = new SchemaRefusals()
        const load = refusals.wrap(loader({ [ROOT]: { $ref: '#/definitions/A' }, [PART]: { $ref: REFUSED } }))
        await load(ROOT)
        await load(PART)
        await load(REFUSED)

        assert.deepStrictEqual(refusals.diagnostics(ROOT), [])
        assert.strictEqual(refusals.diagnostics(PART).length, 1)
        assert.deepStrictEqual(refusals.diagnostics(PART, REFUSED), [])
        assert.deepStrictEqual(refusals.diagnostics(undefined), [])
        assert.deepStrictEqual(refusals.diagnostics(''), [])
    })

    it('warns once for a refused root and survives a $ref cycle', async () => {
        const refusals = new SchemaRefusals()
        const load = refusals.wrap(loader({ [ROOT]: { $ref: PART }, [PART]: { $ref: ROOT } }))
        await load(ROOT)
        await load(PART)
        await load(REFUSED)

        assert.deepStrictEqual(refusals.diagnostics(ROOT), [])
        assert.strictEqual(refusals.diagnostics(REFUSED).length, 1)
    })

    it('records a refusal signalled by a copy of the error class (same code)', async () => {
        const refusals = new SchemaRefusals()
        const load = refusals.wrap(async () => {
            throw Object.assign(new Error('copy'), { code: SCHEMA_URL_NOT_ALLOWED })
        })

        assert.strictEqual(await load(REFUSED), '{}')
        assert.strictEqual(refusals.diagnostics(REFUSED).length, 1)
    })

    it('loads and walks a schema with a very large array of external $refs', async () => {
        const refusals = new SchemaRefusals()
        const anyOf = Array.from({ length: 200_000 }, (_, i) => ({ $ref: `https://schemas.example.com/s${i}.json` }))
        anyOf.push({ $ref: REFUSED })
        const content = JSON.stringify({ anyOf })
        const wrapped = refusals.wrap(loader({ [ROOT]: content }))

        assert.strictEqual(await wrapped(ROOT), content)
        assert.strictEqual(await wrapped(REFUSED), '{}')
        assert.strictEqual(refusals.diagnostics(ROOT).length, 1)
    })
})

describe('reportRefusedDefaultSchema', () => {
    afterEach(() => sinon.restore())

    it('writes one console error for a default that is not https, and nothing for https or an empty default', () => {
        const errorStub = sinon.stub(console, 'error')

        reportRefusedDefaultSchema('svc', 'https://schemas.example.com/a.json')
        reportRefusedDefaultSchema('svc', '')
        reportRefusedDefaultSchema('svc', undefined)
        assert.strictEqual(errorStub.callCount, 0)

        reportRefusedDefaultSchema('svc', 'http://schemas.example.com/a.json')
        assert.strictEqual(errorStub.callCount, 1)
        assert.ok(String(errorStub.firstCall.args[0]).includes('http://schemas.example.com/a.json'))
    })
})
