import { relative, resolve, sep } from 'node:path'

const normalizedPaths = new Map<string, string>()

export function normalizePath(filePath: string): string {
	const cached = normalizedPaths.get(filePath)
	if (cached !== undefined) {
		return cached
	}
	const normalized = resolve(filePath).replace(/\\/g, '/')
	normalizedPaths.set(filePath, normalized)
	return normalized
}

export function pathStartsWith(filePath: string, prefix: string): boolean {
	const file = normalizePath(filePath)
	const root = normalizePath(prefix)
	return file === root || file.startsWith(`${root}/`)
}

export function relativePath(root: string, filePath: string): string {
	const rel = relative(root, filePath)
	const shown = rel.split(sep).join('/')
	return shown === '' ? '.' : shown
}

export function expandBraces(pattern: string): string[] {
	const match = /\{([^{}]+)\}/.exec(pattern)
	if (!match || match.index === undefined) {
		return [pattern]
	}
	const out: string[] = []
	for (const option of match[1]!.split(',')) {
		const next = pattern.slice(0, match.index) + option + pattern.slice(match.index + match[0].length)
		out.push(...expandBraces(next))
	}
	return out
}

function globToRegExp(glob: string): RegExp {
	let source = ''
	for (let index = 0; index < glob.length; index += 1) {
		const char = glob[index]
		if (char === '*' && glob[index + 1] === '*') {
			if (glob[index + 2] === '/') {
				source += '(?:.*/)?'
				index += 2
				continue
			}
			source += '.*'
			index += 1
			continue
		}
		if (char === '*') {
			source += '[^/]*'
			continue
		}
		if (char === '?') {
			source += '[^/]'
			continue
		}
		source += char!.replace(/[.+^${}()|[\]\\]/g, '\\$&')
	}
	return new RegExp(`^${source}$`)
}

export function matchGlob(pattern: string, relativeFile: string): boolean {
	const file = relativeFile.replace(/\\/g, '/').replace(/^\.\//, '')
	return expandBraces(pattern).some((glob) => globToRegExp(glob).test(file))
}

export function matchAnyGlob(patterns: string[], relativeFile: string): boolean {
	return patterns.some((pattern) => matchGlob(pattern, relativeFile))
}

export const defaultTestGlobs = [
	'**/*.test.ts',
	'**/*.spec.ts',
	'**/*.test.tsx',
	'**/*.spec.tsx',
	'**/tests/**',
	'**/__tests__/**',
]
