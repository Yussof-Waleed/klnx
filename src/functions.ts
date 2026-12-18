import * as ts from 'typescript'

import type { KlnxConfig } from './config'
import { matchAnyGlob, normalizePath, pathStartsWith, relativePath } from './paths'
import type { MethodRef } from './scan'

type Candidate = {
	symbol: ts.Symbol
	body: ts.Node
	ref: MethodRef
}

const external = Symbol('external')

export function collectUnusedFunctions(
	program: ts.Program,
	checker: ts.TypeChecker,
	projectRoot: string,
	config: KlnxConfig,
	isTargetFile: (fileName: string) => boolean,
	ignoreReferences: (fileName: string) => boolean,
): MethodRef[] {
	const candidates: Candidate[] = []
	const bySymbol = new Map<ts.Symbol, Candidate>()
	const bodyOwners = new Map<ts.Node, ts.Symbol>()

	for (const sourceFile of program.getSourceFiles()) {
		if (!inProject(sourceFile, projectRoot) || !isTargetFile(sourceFile.fileName)) {
			continue
		}
		if (matchAnyGlob(config.entries, relativePath(projectRoot, sourceFile.fileName))) {
			continue
		}
		for (const candidate of candidatesInFile(sourceFile, checker)) {
			if (bySymbol.has(candidate.symbol)) {
				continue
			}
			candidates.push(candidate)
			bySymbol.set(candidate.symbol, candidate)
			bodyOwners.set(candidate.body, candidate.symbol)
		}
	}

	const referencedBy = new Map<ts.Symbol, Set<ts.Symbol | typeof external>>()
	const note = (node: ts.Identifier): void => {
		if (isBindingName(node)) {
			return
		}
		const resolved = resolveCandidate(checker, node, bySymbol)
		if (!resolved) {
			return
		}
		const owner = enclosingCandidate(node, bodyOwners)
		if (owner === resolved) {
			return
		}
		const refs = referencedBy.get(resolved) ?? new Set<ts.Symbol | typeof external>()
		refs.add(owner ?? external)
		referencedBy.set(resolved, refs)
	}

	for (const sourceFile of program.getSourceFiles()) {
		if (!inProject(sourceFile, projectRoot) || ignoreReferences(sourceFile.fileName)) {
			continue
		}
		const visit = (node: ts.Node): void => {
			if (ts.isIdentifier(node)) {
				note(node)
			}
			ts.forEachChild(node, visit)
		}
		visit(sourceFile)
	}

	const used = new Set<ts.Symbol>()
	for (const candidate of candidates) {
		if (referencedBy.get(candidate.symbol)?.has(external)) {
			used.add(candidate.symbol)
		}
	}
	let changed = true
	while (changed) {
		changed = false
		for (const candidate of candidates) {
			if (used.has(candidate.symbol)) {
				continue
			}
			const refs = referencedBy.get(candidate.symbol)
			if (!refs) {
				continue
			}
			for (const ref of refs) {
				if (ref !== external && used.has(ref)) {
					used.add(candidate.symbol)
					changed = true
					break
				}
			}
		}
	}

	return candidates.filter((candidate) => !used.has(candidate.symbol)).map((candidate) => candidate.ref)
}

function inProject(sourceFile: ts.SourceFile, projectRoot: string): boolean {
	return !sourceFile.isDeclarationFile
		&& pathStartsWith(sourceFile.fileName, projectRoot)
		&& !normalizePath(sourceFile.fileName).includes('/node_modules/')
}

function candidatesInFile(sourceFile: ts.SourceFile, checker: ts.TypeChecker): Candidate[] {
	const exported = exportedLocalNames(sourceFile)
	const found: Candidate[] = []
	for (const statement of sourceFile.statements) {
		if (ts.isFunctionDeclaration(statement)) {
			const name = statement.name?.text ?? 'default'
			const isDefault = hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
			const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword) || isDefault || (statement.name ? exported.has(statement.name.text) : false)
			if (!isExported || hasKeep(statement)) {
				continue
			}
			const raw = statement.name ? checker.getSymbolAtLocation(statement.name) : defaultExportSymbol(checker, sourceFile)
			if (!raw) {
				continue
			}
			found.push(candidate(sourceFile, unwrapSymbol(checker, raw), statement, name, statement.name ?? statement))
		}
		if (!ts.isVariableStatement(statement)) {
			continue
		}
		for (const declarator of statement.declarationList.declarations) {
			if (!ts.isIdentifier(declarator.name)) {
				continue
			}
			const isExported = hasModifier(statement, ts.SyntaxKind.ExportKeyword) || exported.has(declarator.name.text)
			const body = functionInitializer(declarator.initializer)
			if (!isExported || !body || hasKeep(statement) || hasKeep(declarator)) {
				continue
			}
			const raw = checker.getSymbolAtLocation(declarator.name)
			if (!raw) {
				continue
			}
			found.push(candidate(sourceFile, unwrapSymbol(checker, raw), body, declarator.name.text, declarator.name))
		}
	}
	return found
}

function candidate(sourceFile: ts.SourceFile, symbol: ts.Symbol, body: ts.Node, name: string, nameNode: ts.Node): Candidate {
	const position = nameNode.getStart(sourceFile)
	const located = sourceFile.getLineAndCharacterOfPosition(position)
	return {
		symbol,
		body,
		ref: {
			filePath: normalizePath(sourceFile.fileName),
			className: '',
			method: name,
			line: located.line + 1,
			column: located.character + 1,
		},
	}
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

function defaultExportSymbol(checker: ts.TypeChecker, sourceFile: ts.SourceFile): ts.Symbol | undefined {
	const fileSymbol = checker.getSymbolAtLocation(sourceFile)
	if (!fileSymbol) {
		return undefined
	}
	return checker.getExportsOfModule(fileSymbol).find((symbol) => symbol.name === ts.InternalSymbolName.Default)
}

function functionInitializer(expression: ts.Expression | undefined): ts.ArrowFunction | ts.FunctionExpression | undefined {
	let current = expression
	while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current))) {
		current = current.expression
	}
	if (current && (ts.isArrowFunction(current) || ts.isFunctionExpression(current))) {
		return current
	}
	return undefined
}

function resolveCandidate(checker: ts.TypeChecker, node: ts.Identifier, bySymbol: Map<ts.Symbol, Candidate>): ts.Symbol | undefined {
	const symbol = checker.getSymbolAtLocation(node)
	if (!symbol) {
		return undefined
	}
	const resolved = unwrapSymbol(checker, symbol)
	return bySymbol.has(resolved) ? resolved : undefined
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

function enclosingCandidate(node: ts.Node, bodyOwners: Map<ts.Node, ts.Symbol>): ts.Symbol | undefined {
	let current: ts.Node | undefined = node.parent
	while (current) {
		const owner = bodyOwners.get(current)
		if (owner) {
			return owner
		}
		current = current.parent
	}
	return undefined
}

function isBindingName(node: ts.Identifier): boolean {
	const parent = node.parent
	if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) || ts.isNamespaceImport(parent)) {
		return true
	}
	if (ts.isExportAssignment(parent)) {
		return true
	}
	if ((ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isMethodDeclaration(parent) || ts.isMethodSignature(parent)) && parent.name === node) {
		return true
	}
	if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isBindingElement(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node) {
		return true
	}
	if ((ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent) || ts.isEnumDeclaration(parent)) && parent.name === node) {
		return true
	}
	return false
}

function hasKeep(node: ts.Node): boolean {
	return ts.getJSDocTags(node).some((tag) => tag.tagName.text === 'keep')
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
	return !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((modifier) => modifier.kind === kind)
}
