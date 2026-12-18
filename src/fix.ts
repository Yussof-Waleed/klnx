import { readFileSync, writeFileSync } from 'node:fs'

import * as ts from 'typescript'

import type { KlnxConfig } from './config'
import { normalizePath } from './paths'
import { createRepoProgram, errorDiagnostics, formatDiagnostic, introducedDiagnostics } from './program'
import { scanRepo, type MethodRef, type ScanResult } from './scan'

export type MethodTarget = {
	className: string
	method: string
}

type Range = {
	start: number
	end: number
}

export type FixResult = {
	removed: MethodRef[]
	restored: boolean
	problems: string[]
	scan: ScanResult
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
	return !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((modifier) => modifier.kind === kind)
}

function exportedClasses(sourceFile: ts.SourceFile): ts.ClassLikeDeclaration[] {
	const local = new Map<string, ts.ClassDeclaration>()
	for (const statement of sourceFile.statements) {
		if (ts.isClassDeclaration(statement) && statement.name) {
			local.set(statement.name.text, statement)
		}
	}
	const found: ts.ClassLikeDeclaration[] = []
	const seen = new Set<ts.ClassLikeDeclaration>()
	const add = (classLike: ts.ClassLikeDeclaration | undefined): void => {
		if (!classLike || seen.has(classLike)) {
			return
		}
		seen.add(classLike)
		found.push(classLike)
	}
	for (const statement of sourceFile.statements) {
		if (ts.isClassDeclaration(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
			add(statement)
		}
		if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
			const expression = statement.expression
			if (ts.isClassExpression(expression)) {
				add(expression)
			} else if (ts.isIdentifier(expression)) {
				add(local.get(expression.text))
			}
		}
		if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
			for (const element of statement.exportClause.elements) {
				add(local.get((element.propertyName ?? element.name).text))
			}
		}
	}
	return found
}

function methodDeletionRange(sourceFile: ts.SourceFile, method: ts.MethodDeclaration): Range {
	const text = sourceFile.text
	const comments = ts.getLeadingCommentRanges(text, method.getFullStart()) ?? []
	let start = method.getStart(sourceFile)
	for (const comment of comments) {
		if (comment.pos < start) {
			start = comment.pos
		}
	}
	while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) {
		start -= 1
	}
	if (start >= 2 && text[start - 1] === '\n' && (text[start - 2] === '\n' || text[start - 2] === '\r')) {
		start -= 1
	}
	let end = method.end
	if (text[end] === '\r') {
		end += 1
	}
	if (text[end] === '\n') {
		end += 1
	}
	return { start, end }
}

export function removeMethods(source: string, targets: MethodTarget[]): { source: string, removed: MethodTarget[] } {
	if (targets.length === 0) {
		return { source, removed: [] }
	}
	const sourceFile = ts.createSourceFile('remove.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const byClass = new Map<string, Set<string>>()
	for (const target of targets) {
		const names = byClass.get(target.className) ?? new Set<string>()
		names.add(target.method)
		byClass.set(target.className, names)
	}
	const ranges: Range[] = []
	const removed: MethodTarget[] = []
	for (const classLike of exportedClasses(sourceFile)) {
		const className = classLike.name?.text ?? 'default'
		const names = byClass.get(className)
		if (!names) {
			continue
		}
		for (const member of classLike.members) {
			if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) {
				continue
			}
			if (hasModifier(member, ts.SyntaxKind.AbstractKeyword) || !names.has(member.name.text)) {
				continue
			}
			ranges.push(methodDeletionRange(sourceFile, member))
			removed.push({ className, method: member.name.text })
		}
	}
	ranges.sort((left, right) => right.start - left.start)
	let next = source
	for (const range of ranges) {
		next = next.slice(0, range.start) + next.slice(range.end)
	}
	return { source: next, removed }
}

export function applyFix(root: string, config: KlnxConfig, options: { production: boolean }): FixResult {
	const beforeProgram = createRepoProgram(root)
	const scan = scanRepo(root, beforeProgram, config, options)
	const beforeErrors = errorDiagnostics(beforeProgram)
	const byFile = new Map<string, MethodRef[]>()
	for (const method of scan.unused) {
		const list = byFile.get(method.filePath) ?? []
		list.push(method)
		byFile.set(method.filePath, list)
	}

	const snapshot = new Map<string, string>()
	const removed: MethodRef[] = []
	for (const [filePath, methods] of byFile) {
		const source = readFileSync(filePath, 'utf8')
		const next = removeMethods(source, methods.map((method) => ({ className: method.className, method: method.method })))
		if (next.source === source) {
			continue
		}
		const removedNames = new Set(next.removed.map((target) => `${target.className}.${target.method}`))
		for (const method of methods) {
			if (removedNames.has(`${method.className}.${method.method}`)) {
				removed.push(method)
			}
		}
		snapshot.set(filePath, source)
		writeFileSync(filePath, next.source)
	}

	if (snapshot.size === 0) {
		return { removed: [], restored: false, problems: [], scan }
	}

	const after = errorDiagnostics(createRepoProgram(root))
	const introduced = introducedDiagnostics(beforeErrors, after)
	if (introduced.length === 0) {
		return { removed, restored: false, problems: [], scan }
	}

	for (const [filePath, source] of snapshot) {
		writeFileSync(filePath, source)
	}
	return {
		removed: [],
		restored: true,
		problems: introduced.map((diagnostic) => formatDiagnostic(diagnostic)),
		scan,
	}
}

export function samePath(left: string, right: string): boolean {
	return normalizePath(left) === normalizePath(right)
}
