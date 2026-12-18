import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

import { describe, expect, it } from 'bun:test'

import { parseArgs, run } from '../src/cli'
import { readConfig } from '../src/config'
import { applyFix, removeMethods } from '../src/fix'
import { matchGlob } from '../src/paths'
import { createRepoProgram } from '../src/program'
import { scanRepo } from '../src/scan'

const tsconfig = `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["**/*.ts"]
}`

const klnxConfig = `{
  "targets": ["**/*.ts"],
  "dispatch": [
    { "callee": "validateBody", "classArg": 0, "methodArg": 1 },
    { "callee": "call", "receiver": "service", "classArg": 0, "methodArg": 1 }
  ]
}`

function withProject(files: Record<string, string>, runCase: (root: string) => void): void {
	const root = mkdtempSync(join(tmpdir(), 'klnx-'))
	const all = { 'tsconfig.json': tsconfig, 'klnx-config.json': klnxConfig, ...files }
	for (const [name, text] of Object.entries(all)) {
		const filePath = join(root, name)
		mkdirSync(join(filePath, '..'), { recursive: true })
		writeFileSync(filePath, text)
	}
	try {
		runCase(root)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
}

function names(root: string, production = false): string[] {
	const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production })
	return result.unused.map((method) => `${method.className}.${method.method}`).sort()
}

describe('globs', () => {
	it('matches brace and recursive patterns', () => {
		expect(matchGlob('src/**/*{Validator,Service}.ts', 'src/features/orders/OrderService.ts')).toBe(true)
		expect(matchGlob('src/**/{validators,services}/**/*.ts', 'src/features/orders/services/nested/Work.ts')).toBe(true)
		expect(matchGlob('**/*.test.ts', 'src/orders/Order.test.ts')).toBe(true)
		expect(matchGlob('**/tests/**', 'src/orders/tests/fixtures/sku.ts')).toBe(true)
		expect(matchGlob('src/app/**/{page,layout,route}.{ts,tsx}', 'src/app/[locale]/orders/page.tsx')).toBe(true)
		expect(matchGlob('src/app/**/{page,layout,route}.{ts,tsx}', 'src/app/[locale]/orders/Panel.tsx')).toBe(false)
	})
})

describe('scanner', () => {
	it('credits a configured literal and a direct call', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\tused() { return 1 }',
				'\tlive() { return 2 }',
				'\tdead() { return 3 }',
				'}',
				'export function validateBody(_ctor: unknown, _method: string): void {}',
				'validateBody(Demo, \'used\')',
				'new Demo().live()',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root)).toEqual(['Demo.dead'])
		})
	})

	it('credits an inherited method and a subclass override', () => {
		withProject({
			'Base.ts': [
				'export class Base {',
				'\tinheritedWork() { return 1 }',
				'\tinheritedDead() { return 2 }',
				'}',
				'',
			].join('\n'),
			'Sub.ts': [
				'import { Base } from \'./Base\'',
				'export class Sub extends Base {',
				'\townWork() { return 3 }',
				'\townDead() { return 4 }',
				'}',
				'',
			].join('\n'),
			'use.ts': [
				'import { Sub } from \'./Sub\'',
				'const service = { call(_ctor: unknown, _method: string): void {} }',
				'service.call(Sub, \'inheritedWork\')',
				'service.call(Sub, \'ownWork\')',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root)).toEqual(['Base.inheritedDead', 'Sub.ownDead'])
		})
	})

	it('credits an override when the base class is dispatched', () => {
		withProject({
			'Base.ts': [
				'export class Base {',
				'\townWork() { return 1 }',
				'}',
				'',
			].join('\n'),
			'Sub.ts': [
				'import { Base } from \'./Base\'',
				'export class Sub extends Base {',
				'\townWork() { return 2 }',
				'\townDead() { return 3 }',
				'}',
				'',
			].join('\n'),
			'use.ts': [
				'import { Base } from \'./Base\'',
				'const service = { call(_ctor: unknown, _method: string): void {} }',
				'service.call(Base, \'ownWork\')',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root)).toEqual(['Sub.ownDead'])
		})
	})

	it('keeps a method marked @keep', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\t/** @keep manual repair */',
				'\tkept() { return 1 }',
				'\tdead() { return 2 }',
				'}',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root)).toEqual(['Demo.dead'])
		})
	})

	it('ignores test-only calls in production', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\ttestOnly() { return 1 }',
				'\tlive() { return 2 }',
				'}',
				'',
			].join('\n'),
			'live.ts': [
				'import { Demo } from \'./Demo\'',
				'new Demo().live()',
				'',
			].join('\n'),
			'Demo.test.ts': [
				'import { Demo } from \'./Demo\'',
				'new Demo().testOnly()',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root, true)).toEqual(['Demo.testOnly'])
			expect(names(root, false)).toEqual([])
		})
	})

	it('credits every public method on a non-literal element access', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\tlive() { return 1 }',
				'\tdead() { return 2 }',
				'}',
				'const name: string = \'live\'',
				'const demo = new Demo()',
				'demo[name]()',
				'',
			].join('\n'),
		}, (root) => {
			expect(names(root)).toEqual([])
		})
	})

	it('does not treat Function.call as service.call', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\tused() { return 1 }',
				'\tdead() { return 2 }',
				'}',
				'function relay(this: unknown, _method: string): void {}',
				'relay.call(Demo, \'used\')',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => method.method)).toEqual([])
			expect(result.unverifiable.some((call) => call.className === 'Demo')).toBe(true)
		})
	})

	it('marks runner.invoke as unverifiable and --fix leaves the method', () => {
		withProject({
			'Service.ts': [
				'export class Service {',
				'\tship() { return 1 }',
				'\tsink() { return 2 }',
				'}',
				'',
			].join('\n'),
			'Other.ts': [
				'export class Other {',
				'\tgone() { return 3 }',
				'}',
				'',
			].join('\n'),
			'run.ts': [
				'import { Service } from \'./Service\'',
				'declare function invoke(ctor: unknown, method: string): void',
				'invoke(Service, \'ship\')',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => `${method.className}.${method.method}`)).toEqual(['Other.gone'])
			expect(result.unverifiable.some((call) => call.message.includes('unconfigured pattern'))).toBe(true)
			const fix = applyFix(root, readConfig(root), { production: false })
			expect(fix.restored).toBe(false)
			const source = readFileSync(join(root, 'Service.ts'), 'utf8')
			expect(source).toContain('ship()')
			expect(source).toContain('sink()')
			expect(readFileSync(join(root, 'Other.ts'), 'utf8')).not.toContain('gone()')
		})
	})

	it('skips a class when a configured method name is not a literal', () => {
		withProject({
			'Demo.ts': [
				'export class Demo {',
				'\tused() { return 1 }',
				'\tdead() { return 2 }',
				'}',
				'export function validateBody(_ctor: unknown, method: string): void {',
				'\tvoid method',
				'}',
				'export function run(method: string): void {',
				'\tvalidateBody(Demo, method)',
				'}',
				'run(\'used\')',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused).toEqual([])
			expect(result.unverifiable.length).toBeGreaterThan(0)
			applyFix(root, readConfig(root), { production: false })
			expect(readFileSync(join(root, 'Demo.ts'), 'utf8')).toContain('dead()')
		})
	})

	it('removes a method and the MARK block above it', () => {
		const source = [
			'export class Demo {',
			'\tasync keep() {',
			'\t\treturn 1',
			'\t}',
			'',
			'\t// ----------------------------------------------------------------------------------------------------',
			'\t// MARK: Summary',
			'\t// ----------------------------------------------------------------------------------------------------',
			'\tasync summary() {',
			'\t\treturn 2',
			'\t}',
			'}',
			'',
		].join('\n')
		const next = removeMethods(source, [{ className: 'Demo', method: 'summary' }])
		expect(next.removed).toEqual([{ className: 'Demo', method: 'summary' }])
		expect(next.source).toBe(['export class Demo {', '\tasync keep() {', '\t\treturn 1', '\t}', '}', ''].join('\n'))
	})

	it('removes a JSDoc docstring above an unused method', () => {
		const source = [
			'export class Demo {',
			'\t/**',
			'\t * Keep me',
			'\t */',
			'\tasync keep() {',
			'\t\treturn 1',
			'\t}',
			'',
			'\t/**',
			'\t * Drop me',
			'\t */',
			'\tasync drop() {',
			'\t\treturn 2',
			'\t}',
			'}',
			'',
		].join('\n')
		const next = removeMethods(source, [{ className: 'Demo', method: 'drop' }])
		expect(next.source).toContain('Keep me')
		expect(next.source).not.toContain('Drop me')
		expect(next.source).not.toContain('drop()')
	})

	it('reports an unused export and ignores a string with the same name', () => {
		withProject({
			'helpers.ts': [
				'export function live() { return 1 }',
				'export function dead() { return 2 }',
				'export const deadArrow = () => 3',
				'export const deadFunction = function () { return 8 }',
				'export default function () { return 9 }',
				'export async function deadAsync() { return 4 }',
				'/** @keep */',
				'export function kept() { return 5 }',
				'export function passed() { return 6 }',
				'function localOnly() { return 7 }',
				'function take(fn: () => number) { return fn() }',
				'const label: string = \'dead\'',
				'void label',
				'void localOnly',
				'take(passed)',
				'live()',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => method.method).sort()).toEqual(['dead', 'deadArrow', 'deadAsync', 'deadFunction', 'default'])
			expect(result.unused.every((method) => method.className === '')).toBe(true)
		})
	})

	it('keeps a function rendered as JSX', () => {
		withProject({
			'klnx-config.json': `{
  "targets": ["**/*.{ts,tsx}"],
  "dispatch": []
}`,
			'tsconfig.json': `{
  "compilerOptions": {
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "jsx": "react-jsx",
    "strict": true,
    "noEmit": true,
    "skipLibCheck": true
  },
  "include": ["**/*.ts", "**/*.tsx"]
}`,
			'view.tsx': [
				'export function Row() { return null }',
				'export function dead() { return null }',
				'export function App() { return <Row /> }',
				'App()',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => method.method)).toEqual(['dead'])
		})
	})

	it('treats every export in an entry file as used', () => {
		withProject({
			'klnx-config.json': `{
  "targets": ["**/*.ts"],
  "entries": ["src/app/**/{page,layout}.ts"],
  "dispatch": []
}`,
			'src/app/page.ts': [
				'export function Page() { return 1 }',
				'export function unusedInPage() { return 2 }',
				'',
			].join('\n'),
			'src/app/layout.ts': [
				'import { usedByPage } from \'../helpers\'',
				'export function Layout() { return usedByPage() }',
				'',
			].join('\n'),
			'src/helpers.ts': [
				'export function usedByPage() { return 4 }',
				'export function dead() { return 3 }',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => method.method)).toEqual(['dead'])
		})
	})

	it('drops a helper that is only called by an unused helper', () => {
		withProject({
			'chain.ts': [
				'export function live() { return helper() }',
				'export function helper() { return 1 }',
				'export function dead() { return mid() }',
				'export function mid() { return deep() }',
				'export function deep() { return 1 }',
				'live()',
				'',
			].join('\n'),
		}, (root) => {
			const result = scanRepo(root, createRepoProgram(root), readConfig(root), { production: false })
			expect(result.unused.map((method) => method.method).sort()).toEqual(['dead', 'deep', 'mid'])
		})
	})

	it('deletes an unused function, its comment, and a re-export', () => {
		withProject({
			'helpers.ts': [
				'export function live() {',
				'\treturn 1',
				'}',
				'',
				'/**',
				' * Drop me',
				' */',
				'export function dead() {',
				'\treturn 2',
				'}',
				'',
			].join('\n'),
			'use.ts': [
				'import { live } from \'./helpers\'',
				'live()',
				'',
			].join('\n'),
			'index.ts': 'export { dead, live } from \'./helpers\'\n',
			'only.ts': 'export { dead } from \'./helpers\'\n',
			'unused-import.ts': 'import { dead } from \'./helpers\'\n',
		}, (root) => {
			const fix = applyFix(root, readConfig(root), { production: false })
			expect(fix.restored).toBe(false)
			expect(fix.removed.map((method) => method.method)).toEqual(['dead'])
			const helpers = readFileSync(join(root, 'helpers.ts'), 'utf8')
			expect(helpers).toContain('live')
			expect(helpers).not.toContain('dead')
			expect(helpers).not.toContain('Drop me')
			expect(readFileSync(join(root, 'index.ts'), 'utf8')).toBe('export { live } from \'./helpers\'\n')
			expect(readFileSync(join(root, 'only.ts'), 'utf8')).toBe('')
			expect(readFileSync(join(root, 'unused-import.ts'), 'utf8')).toBe('')
		})
	})

	it('restores the file when the deletion introduces a type error', () => {
		withProject({
			'Box.ts': [
				'export interface Shipper { ship(): number }',
				'export class Box implements Shipper {',
				'\tship() { return 1 }',
				'\tother() { return 2 }',
				'}',
				'',
			].join('\n'),
		}, (root) => {
			const before = readFileSync(join(root, 'Box.ts'), 'utf8')
			const fix = applyFix(root, readConfig(root), { production: false })
			expect(fix.restored).toBe(true)
			expect(fix.problems.length).toBeGreaterThan(0)
			expect(readFileSync(join(root, 'Box.ts'), 'utf8')).toBe(before)
		})
	})
})

describe('cli', () => {
	it('parses flags', () => {
		expect(parseArgs(['--production', '--fix', '--strict', '--json', '--config', 'a.json'])).toEqual({
			help: false,
			production: true,
			json: true,
			fix: true,
			strict: true,
			config: 'a.json',
		})
	})

	it('exits 0 for help and fails when the config is missing', () => {
		expect(run(process.cwd(), parseArgs(['--help']))).toBe(0)
		const root = mkdtempSync(join(tmpdir(), 'klnx-missing-'))
		try {
			expect(() => run(root, parseArgs([]))).toThrow(/Missing klnx-config.json/)
			const result = spawnSync('bun', [join(import.meta.dir, '../src/cli.ts')], { cwd: root, encoding: 'utf8' })
			expect(result.status).toBe(1)
			expect(result.stderr).toContain('Missing klnx-config.json')
		} finally {
			rmSync(root, { recursive: true, force: true })
		}
	})

	it('runs from the bun executable', () => {
		const result = spawnSync('bun', ['src/cli.ts', '--help'], {
			cwd: join(import.meta.dir, '..'),
			encoding: 'utf8',
		})
		expect(result.status).toBe(0)
		expect(result.stdout).toContain('klnx')
	})
})
