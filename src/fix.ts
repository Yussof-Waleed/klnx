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

function nodeDeletionRange(sourceFile: ts.SourceFile, node: ts.Node): Range {
	const text = sourceFile.text
	const comments = ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []
	let start = node.getStart(sourceFile)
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
	let end = node.end
	if (text[end] === '\r') {
		end += 1
	}
	if (text[end] === '\n') {
		end += 1
	}
	return { start, end }
}

function methodRanges(sourceFile: ts.SourceFile, methods: MethodRef[]): { ranges: Range[], removed: MethodTarget[] } {
	const targets = methods.filter((method) => method.className !== '').map((method) => ({ className: method.className, method: method.method }))
	if (targets.length === 0) {
		return { ranges: [], removed: [] }
	}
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
			ranges.push(nodeDeletionRange(sourceFile, member))
			removed.push({ className, method: member.name.text })
		}
	}
	return { ranges, removed }
}

export function removeMethods(source: string, targets: MethodTarget[]): { source: string, removed: MethodTarget[] } {
	if (targets.length === 0) {
		return { source, removed: [] }
	}
	const sourceFile = ts.createSourceFile('remove.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
	const edit = methodRanges(sourceFile, targets.map((target) => ({
		filePath: '',
		className: target.className,
		method: target.method,
		line: 0,
		column: 0,
	})))
	return { source: applyRanges(source, edit.ranges), removed: edit.removed }
}

function applyRanges(source: string, ranges: Range[]): string {
	const merged = mergeRanges(ranges)
	let next = source
	for (let index = merged.length - 1; index >= 0; index -= 1) {
		const range = merged[index]!
		next = next.slice(0, range.start) + next.slice(range.end)
	}
	return next
}

function mergeRanges(ranges: Range[]): Range[] {
	const sorted = [...ranges].sort((left, right) => left.start - right.start || left.end - right.end)
	const merged: Range[] = []
	for (const range of sorted) {
		const last = merged[merged.length - 1]
		if (last && range.start <= last.end) {
			last.end = Math.max(last.end, range.end)
		} else {
			merged.push({ start: range.start, end: range.end })
		}
	}
	return merged
}

function parseSource(filePath: string, source: string): ts.SourceFile {
	return ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindFor(filePath))
}

function scriptKindFor(filePath: string): ts.ScriptKind {
	if (filePath.endsWith('.tsx')) {
		return ts.ScriptKind.TSX
	}
	if (filePath.endsWith('.jsx')) {
		return ts.ScriptKind.JSX
	}
	if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) {
		return ts.ScriptKind.JS
	}
	return ts.ScriptKind.TS
}

function functionDeletionRanges(sourceFile: ts.SourceFile, names: Set<string>): { ranges: Range[], removed: Set<string> } {
	const ranges: Range[] = []
	const removed = new Set<string>()
	const exported = exportedLocalNames(sourceFile)
	for (const statement of sourceFile.statements) {
		if (ts.isFunctionDeclaration(statement)) {
			const name = statement.name?.text ?? (hasModifier(statement, ts.SyntaxKind.DefaultKeyword) ? 'default' : undefined)
			const exportedName = !!name && names.has(name) && (
				hasModifier(statement, ts.SyntaxKind.ExportKeyword)
				|| hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
				|| (statement.name ? exported.has(statement.name.text) : false)
			)
			if (name && exportedName) {
				ranges.push(nodeDeletionRange(sourceFile, statement))
				removed.add(name)
			}
		}
		if (!ts.isVariableStatement(statement)) {
			continue
		}
		const declarators = statement.declarationList.declarations
		const doomed = declarators.filter((declarator) => {
			if (!ts.isIdentifier(declarator.name) || !names.has(declarator.name.text)) {
				return false
			}
			const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword) || exported.has(declarator.name.text)
			return isExported && isFunctionInitializer(declarator.initializer)
		})
		if (doomed.length === 0) {
			continue
		}
		if (doomed.length === declarators.length) {
			ranges.push(nodeDeletionRange(sourceFile, statement))
		} else {
			for (const declarator of doomed) {
				ranges.push(elementRange(declarators, declarator))
			}
		}
		for (const declarator of doomed) {
			if (ts.isIdentifier(declarator.name)) {
				removed.add(declarator.name.text)
			}
		}
	}
	return { ranges, removed }
}

function exportedLocalNames(sourceFile: ts.SourceFile): Set<string> {
	const names = new Set<string>()
	for (const statement of sourceFile.statements) {
		if (ts.isExportAssignment(statement) && !statement.isExportEquals && ts.isIdentifier(statement.expression)) {
			names.add(statement.expression.text)
		}
		if (!ts.isExportDeclaration(statement) || statement.moduleSpecifier || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
			continue
		}
		for (const element of statement.exportClause.elements) {
			names.add((element.propertyName ?? element.name).text)
		}
	}
	return names
}

function isFunctionInitializer(expression: ts.Expression | undefined): boolean {
	let current = expression
	while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current))) {
		current = current.expression
	}
	return !!current && (ts.isArrowFunction(current) || ts.isFunctionExpression(current))
}

function bindingRanges(program: ts.Program, functions: MethodRef[]): Map<string, Range[]> {
	const unused = new Set(functions.map((fn) => `${normalizePath(fn.filePath)}::${fn.method}`))
	const checker = program.getTypeChecker()
	const matches = (node: ts.Node): boolean => {
		const symbol = checker.getSymbolAtLocation(node)
		if (!symbol) {
			return false
		}
		const key = declarationKey(checker, symbol)
		return key !== undefined && unused.has(key)
	}
	const byFile = new Map<string, Range[]>()
	const add = (fileName: string, range: Range): void => {
		const filePath = normalizePath(fileName)
		const list = byFile.get(filePath) ?? []
		list.push(range)
		byFile.set(filePath, list)
	}
	for (const sourceFile of program.getSourceFiles()) {
		if (sourceFile.isDeclarationFile || sourceFile.fileName.includes('/node_modules/')) {
			continue
		}
		for (const statement of sourceFile.statements) {
			if (ts.isImportDeclaration(statement)) {
				for (const range of importRanges(sourceFile, statement, matches)) {
					add(sourceFile.fileName, range)
				}
			}
			if (ts.isExportDeclaration(statement)) {
				for (const range of exportRanges(sourceFile, statement, matches)) {
					add(sourceFile.fileName, range)
				}
			}
			if (ts.isExportAssignment(statement) && !statement.isExportEquals && ts.isIdentifier(statement.expression) && matches(statement.expression)) {
				add(sourceFile.fileName, nodeDeletionRange(sourceFile, statement))
			}
		}
	}
	return byFile
}

function importRanges(sourceFile: ts.SourceFile, declaration: ts.ImportDeclaration, matches: (node: ts.Node) => boolean): Range[] {
	const clause = declaration.importClause
	if (!clause || (clause.name === undefined && clause.namedBindings === undefined)) {
		return []
	}
	if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
		if (clause.name && matches(clause.name)) {
			return [{ start: clause.name.getStart(sourceFile), end: clause.namedBindings.getStart(sourceFile) }]
		}
		return []
	}
	const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings : undefined
	const dropping = named ? named.elements.filter((element) => specifierMatches(element, matches)) : []
	const dropDefault = !!clause.name && matches(clause.name)
	const keepDefault = !!clause.name && !dropDefault
	const keepSomeNamed = named ? dropping.length < named.elements.length : false
	if (!dropDefault && dropping.length === 0) {
		return []
	}
	if (!keepDefault && !keepSomeNamed) {
		return [nodeDeletionRange(sourceFile, declaration)]
	}
	const ranges: Range[] = []
	if (dropDefault && named) {
		ranges.push({ start: clause.name!.getStart(sourceFile), end: named.getStart(sourceFile) })
	}
	if (named && dropping.length === named.elements.length && keepDefault) {
		ranges.push({ start: clause.name!.end, end: named.end })
	} else if (named) {
		for (const element of dropping) {
			ranges.push(elementRange(named.elements, element))
		}
	}
	return ranges
}

function exportRanges(sourceFile: ts.SourceFile, declaration: ts.ExportDeclaration, matches: (node: ts.Node) => boolean): Range[] {
	if (!declaration.exportClause || !ts.isNamedExports(declaration.exportClause)) {
		return []
	}
	const elements = declaration.exportClause.elements
	const dropping = elements.filter((element) => specifierMatches(element, matches))
	if (dropping.length === 0) {
		return []
	}
	if (dropping.length === elements.length) {
		return [nodeDeletionRange(sourceFile, declaration)]
	}
	return dropping.map((element) => elementRange(elements, element))
}

function specifierMatches(element: ts.ImportSpecifier | ts.ExportSpecifier, matches: (node: ts.Node) => boolean): boolean {
	return matches(element.name) || (!!element.propertyName && matches(element.propertyName))
}

function elementRange<T extends ts.Node>(elements: readonly T[], element: T): Range {
	const index = elements.indexOf(element)
	if (index < elements.length - 1) {
		return { start: element.getStart(), end: elements[index + 1]!.getStart() }
	}
	return { start: elements[index - 1]!.end, end: element.end }
}

function declarationKey(checker: ts.TypeChecker, symbol: ts.Symbol): string | undefined {
	const resolved = unwrapSymbol(checker, symbol)
	const declaration = resolved.valueDeclaration ?? resolved.declarations?.[0]
	if (!declaration) {
		return undefined
	}
	const filePath = normalizePath(declaration.getSourceFile().fileName)
	if (ts.isFunctionDeclaration(declaration)) {
		return `${filePath}::${declaration.name?.text ?? 'default'}`
	}
	if (ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name)) {
		return `${filePath}::${declaration.name.text}`
	}
	const parent = declaration.parent
	if ((ts.isArrowFunction(declaration) || ts.isFunctionExpression(declaration)) && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
		return `${filePath}::${parent.name.text}`
	}
	return undefined
}

function unwrapSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
	let current = symbol
	const seen = new Set<ts.Symbol>()
	while ((current.flags & ts.SymbolFlags.Alias) !== 0 && !seen.has(current)) {
		seen.add(current)
		try {
			const next = checker.getAliasedSymbol(current)
			if (next === current) {
				break
			}
			current = next
		} catch {
			break
		}
	}
	return current
}

export function applyFix(root: string, config: KlnxConfig, options: { production: boolean }): FixResult {
	const beforeProgram = createRepoProgram(root)
	const scan = scanRepo(root, beforeProgram, config, options)
	const beforeErrors = errorDiagnostics(beforeProgram)
	const byFile = new Map<string, { methods: MethodRef[], functions: MethodRef[] }>()
	for (const item of scan.unused) {
		const group = byFile.get(item.filePath) ?? { methods: [], functions: [] }
		if (item.className === '') {
			group.functions.push(item)
		} else {
			group.methods.push(item)
		}
		byFile.set(item.filePath, group)
	}
	const bindings = bindingRanges(beforeProgram, scan.unused.filter((item) => item.className === ''))
	const files = new Set<string>([...byFile.keys(), ...bindings.keys()])

	const snapshot = new Map<string, string>()
	const removed: MethodRef[] = []
	for (const filePath of files) {
		const source = readFileSync(filePath, 'utf8')
		const sourceFile = parseSource(filePath, source)
		const group = byFile.get(filePath)
		const methodEdit = methodRanges(sourceFile, group?.methods ?? [])
		const functionEdit = functionDeletionRanges(sourceFile, new Set((group?.functions ?? []).map((fn) => fn.method)))
		const next = applyRanges(source, [...methodEdit.ranges, ...functionEdit.ranges, ...(bindings.get(normalizePath(filePath)) ?? [])])
		if (next === source) {
			continue
		}
		const removedMethods = new Set(methodEdit.removed.map((target) => `${target.className}.${target.method}`))
		for (const method of group?.methods ?? []) {
			if (removedMethods.has(`${method.className}.${method.method}`)) {
				removed.push(method)
			}
		}
		for (const fn of group?.functions ?? []) {
			if (functionEdit.removed.has(fn.method)) {
				removed.push(fn)
			}
		}
		snapshot.set(filePath, source)
		writeFileSync(filePath, next)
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
