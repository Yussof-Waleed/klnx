import { relativePath } from './paths'
import type { FixResult } from './fix'
import type { MethodRef, ScanResult, UnverifiableCall } from './scan'

export function renderText(root: string, result: ScanResult, fix?: FixResult): string {
	const lines: string[] = []
	if (result.unused.length === 0) {
		lines.push('No proven-unused methods or functions.')
	} else {
		lines.push(`Unused (${result.unused.length})`)
		for (const method of sortMethods(result.unused)) {
			lines.push(`${location(root, method.filePath, method.line, method.column)}  ${label(method)}`)
		}
	}
	if (result.unverifiable.length > 0) {
		lines.push('')
		lines.push(`Unverifiable (${result.unverifiable.length})`)
		for (const call of sortCalls(result.unverifiable)) {
			lines.push(`${location(root, call.filePath, call.line, call.column)}  ${call.className}  ${call.message}`)
		}
	}
	if (fix && fix.removed.length > 0) {
		lines.push('')
		lines.push(`Removed (${fix.removed.length})`)
		for (const method of sortMethods(fix.removed)) {
			lines.push(`${location(root, method.filePath, method.line, method.column)}  ${label(method)}`)
		}
	}
	if (fix?.restored) {
		lines.push('')
		lines.push('Fix restored. New type errors:')
		for (const problem of fix.problems) {
			lines.push(problem)
		}
	}
	lines.push('')
	lines.push(`klnx found ${result.unused.length} unused method(s) or function(s) and ${result.unverifiable.length} unverifiable call(s).`)
	return lines.join('\n')
}

export function renderJson(root: string, result: ScanResult, fix?: FixResult): string {
	return `${JSON.stringify({
		unused: sortMethods(result.unused).map((method) => showMethod(root, method)),
		unverifiable: sortCalls(result.unverifiable).map((call) => ({
			...call,
			filePath: relativePath(root, call.filePath),
			targetFile: relativePath(root, call.targetFile),
		})),
		...(fix ? { removed: sortMethods(fix.removed).map((method) => showMethod(root, method)), restored: fix.restored, problems: fix.problems } : {}),
	}, null, 2)}\n`
}

function label(method: MethodRef): string {
	return method.className === '' ? method.method : `${method.className}.${method.method}`
}

function showMethod(root: string, method: MethodRef): MethodRef {
	return { ...method, filePath: relativePath(root, method.filePath) }
}

function location(root: string, filePath: string, line: number, column: number): string {
	return `${relativePath(root, filePath)}:${line}:${column}`
}

function sortMethods(methods: MethodRef[]): MethodRef[] {
	return [...methods].sort((left, right) =>
		left.filePath.localeCompare(right.filePath)
		|| left.line - right.line
		|| left.column - right.column
		|| left.method.localeCompare(right.method))
}

function sortCalls(calls: UnverifiableCall[]): UnverifiableCall[] {
	return [...calls].sort((left, right) =>
		left.filePath.localeCompare(right.filePath)
		|| left.line - right.line
		|| left.column - right.column
		|| left.className.localeCompare(right.className))
}
