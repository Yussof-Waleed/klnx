import * as ts from 'typescript'

import type { DispatchRule, KlnxConfig } from './config'
import { collectUnusedFunctions } from './functions'
import { matchAnyGlob, normalizePath, pathStartsWith, relativePath } from './paths'
import { createRepoProgram } from './program'

export type MethodRef = {
	filePath: string
	className: string
	method: string
	line: number
	column: number
}

export type UnverifiableCall = {
	filePath: string
	line: number
	column: number
	className: string
	targetFile: string
	message: string
}

export type ScanResult = {
	unused: MethodRef[]
	unverifiable: UnverifiableCall[]
}

type ClassLike = ts.ClassDeclaration | ts.ClassExpression

type Located = {
	filePath: string
	className: string
}

type ScanOptions = {
	production: boolean
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
	return !!ts.canHaveModifiers(node) && !!ts.getModifiers(node)?.some((modifier) => modifier.kind === kind)
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
	let current = expr
	while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isTypeAssertionExpression(current)) {
		current = current.expression
	}
	return current
}

function expressionEndsWith(expr: ts.Expression, name: string): boolean {
	const inner = unwrapExpression(expr)
	if (ts.isIdentifier(inner)) {
		return inner.text === name
	}
	if (ts.isPropertyAccessExpression(inner)) {
		return inner.name.text === name
	}
	return false
}

function calledName(callee: ts.Expression): string | undefined {
	const inner = unwrapExpression(callee)
	if (ts.isPropertyAccessExpression(inner) && ts.isIdentifier(inner.name)) {
		return inner.name.text
	}
	if (ts.isIdentifier(inner)) {
		return inner.text
	}
	return undefined
}

function matchingRule(callee: ts.Expression, rules: DispatchRule[]): DispatchRule | undefined {
	const name = calledName(callee)
	if (!name) {
		return undefined
	}
	for (const rule of rules) {
		if (!rule.callee.includes(name)) {
			continue
		}
		if (rule.receiver) {
			const inner = unwrapExpression(callee)
			if (!ts.isPropertyAccessExpression(inner) || !expressionEndsWith(inner.expression, rule.receiver)) {
				continue
			}
		}
		return rule
	}
	return undefined
}

function isStringLiteral(node: ts.Expression): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
	const inner = unwrapExpression(node)
	return ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)
}

function literalText(node: ts.Expression): string | undefined {
	const inner = unwrapExpression(node)
	if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
		return inner.text
	}
	return undefined
}

function lineColumn(sourceFile: ts.SourceFile, position: number): { line: number, column: number } {
	const { line, character } = sourceFile.getLineAndCharacterOfPosition(position)
	return { line: line + 1, column: character + 1 }
}

function hasKeep(node: ts.Node): boolean {
	return ts.getJSDocTags(node).some((tag) => tag.tagName.text === 'keep')
}

function usageKey(filePath: string, className: string, method: string): string {
	return `${normalizePath(filePath)}::${className}::${method}`
}

function classKey(filePath: string, className: string): string {
	return `${normalizePath(filePath)}::${className}`
}

function isInsideRoot(fileName: string, root: string): boolean {
	return pathStartsWith(fileName, root) && !normalizePath(fileName).includes('/node_modules/')
}

function exportedClasses(sourceFile: ts.SourceFile): ClassLike[] {
	const local = new Map<string, ts.ClassDeclaration>()
	for (const statement of sourceFile.statements) {
		if (ts.isClassDeclaration(statement) && statement.name) {
			local.set(statement.name.text, statement)
		}
	}
	const found: ClassLike[] = []
	const seen = new Set<ClassLike>()
	const add = (classLike: ClassLike | undefined): void => {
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

function classNameOf(classLike: ClassLike): string {
	return classLike.name?.text ?? 'default'
}

function methodRefs(classLike: ClassLike, sourceFile: ts.SourceFile, keptClass: boolean): MethodRef[] {
	const methods: MethodRef[] = []
	const seen = new Set<string>()
	for (const member of classLike.members) {
		if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) {
			continue
		}
		if (hasModifier(member, ts.SyntaxKind.AbstractKeyword) || hasModifier(member, ts.SyntaxKind.PrivateKeyword)) {
			continue
		}
		const name = member.name.text
		if (name === 'constructor' || seen.has(name) || keptClass || hasKeep(member)) {
			seen.add(name)
			continue
		}
		seen.add(name)
		const position = member.name.end - name.length
		const located = lineColumn(sourceFile, position)
		methods.push({
			filePath: normalizePath(sourceFile.fileName),
			className: classNameOf(classLike),
			method: name,
			line: located.line,
			column: located.column,
		})
	}
	return methods
}

function publicMethodNames(classLike: ClassLike): string[] {
	const names: string[] = []
	for (const member of classLike.members) {
		if (!ts.isMethodDeclaration(member) || !member.name || !ts.isIdentifier(member.name)) {
			continue
		}
		if (hasModifier(member, ts.SyntaxKind.StaticKeyword) || hasModifier(member, ts.SyntaxKind.AbstractKeyword) || hasModifier(member, ts.SyntaxKind.PrivateKeyword)) {
			continue
		}
		if (member.name.text === 'constructor') {
			continue
		}
		names.push(member.name.text)
	}
	return names
}

function unwrapSymbol(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
	if (symbol.flags & ts.SymbolFlags.Alias) {
		return checker.getAliasedSymbol(symbol)
	}
	return symbol
}

function isUnresolvedType(type: ts.Type): boolean {
	return (type.flags & ts.TypeFlags.Any) !== 0
}

function classDeclFromSymbol(symbol: ts.Symbol | undefined): ClassLike | undefined {
	if (!symbol) {
		return undefined
	}
	const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0]
	if (declaration && (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration))) {
		return declaration
	}
	return undefined
}

function classLocationOf(declaration: ts.Declaration): Located | undefined {
	const parent = declaration.parent
	if (!ts.isClassDeclaration(parent) && !ts.isClassExpression(parent)) {
		return undefined
	}
	if (parent.getSourceFile().isDeclarationFile) {
		return undefined
	}
	return { filePath: normalizePath(parent.getSourceFile().fileName), className: classNameOf(parent) }
}

function methodLocationFromSymbol(symbol: ts.Symbol): Located | undefined {
	const candidates = [symbol.valueDeclaration, ...(symbol.declarations ?? [])].filter((declaration): declaration is ts.Declaration => !!declaration)
	for (const declaration of candidates) {
		if (!ts.isMethodDeclaration(declaration) && !ts.isMethodSignature(declaration)) {
			continue
		}
		const located = classLocationOf(declaration)
		if (located) {
			return located
		}
	}
	return undefined
}

function buildDirectSubclasses(program: ts.Program, checker: ts.TypeChecker): Map<ClassLike, ClassLike[]> {
	const children = new Map<ClassLike, ClassLike[]>()
	const visit = (node: ts.Node): void => {
		if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
			const clause = node.heritageClauses?.find((heritage) => heritage.token === ts.SyntaxKind.ExtendsKeyword)
			const base = clause?.types[0]?.expression
			if (base) {
				const baseType = checker.getTypeAtLocation(base)
				const baseDecl = classDeclFromSymbol(baseType.getSymbol() ?? baseType.aliasSymbol)
				if (baseDecl) {
					const list = children.get(baseDecl) ?? []
					list.push(node)
					children.set(baseDecl, list)
				}
			}
		}
		ts.forEachChild(node, visit)
	}
	for (const sourceFile of program.getSourceFiles()) {
		if (!sourceFile.isDeclarationFile) {
			visit(sourceFile)
		}
	}
	return children
}

function descendantsOf(root: ClassLike, children: Map<ClassLike, ClassLike[]>): ClassLike[] {
	const out: ClassLike[] = []
	const seen = new Set<ClassLike>()
	const stack = [...(children.get(root) ?? [])]
	while (stack.length > 0) {
		const current = stack.pop()
		if (!current || seen.has(current)) {
			continue
		}
		seen.add(current)
		out.push(current)
		stack.push(...(children.get(current) ?? []))
	}
	return out
}

function declaresOwnMethod(classLike: ClassLike, methodName: string): boolean {
	return classLike.members.some((member) =>
		ts.isMethodDeclaration(member)
		&& !hasModifier(member, ts.SyntaxKind.StaticKeyword)
		&& ts.isIdentifier(member.name)
		&& member.name.text === methodName)
}

function instanceTypesOf(checker: ts.TypeChecker, classExpr: ts.Expression): ts.Type[] {
	const collected: ts.Type[] = []
	const visit = (type: ts.Type): void => {
		if (isUnresolvedType(type)) {
			return
		}
		if (type.isUnion()) {
			for (const part of type.types) {
				visit(part)
			}
			return
		}
		for (const signature of type.getConstructSignatures()) {
			const instance = signature.getReturnType()
			if (!isUnresolvedType(instance)) {
				collected.push(instance)
			}
		}
	}
	visit(checker.getTypeAtLocation(unwrapExpression(classExpr)))
	return collected
}

function isStringLikeType(type: ts.Type): boolean {
	if (type.flags & (ts.TypeFlags.String | ts.TypeFlags.StringLiteral | ts.TypeFlags.TemplateLiteral)) {
		return true
	}
	if (type.isUnion()) {
		return type.types.length > 0 && type.types.every((part) => isStringLikeType(part))
	}
	return false
}

function isWeakType(type: ts.Type): boolean {
	if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter)) {
		return true
	}
	if (type.isUnion() || type.isIntersection()) {
		return type.types.some((part) => isWeakType(part))
	}
	return false
}

function declaredOnStructuralType(symbol: ts.Symbol): boolean {
	return (symbol.declarations ?? []).some((declaration) => {
		const parent = declaration.parent
		return !!parent && (ts.isInterfaceDeclaration(parent) || ts.isTypeLiteralNode(parent))
	})
}

function targetInstanceTypes(type: ts.Type): ts.Type[] {
	if (type.isUnion() || type.isIntersection()) {
		return type.types.flatMap((part) => targetInstanceTypes(part))
	}
	const constructs = type.getConstructSignatures()
	if (constructs.length > 0) {
		return constructs.map((signature) => signature.getReturnType())
	}
	return [type]
}

export function scanRepo(root: string, program: ts.Program, config: KlnxConfig, options: ScanOptions): ScanResult {
	const checker = program.getTypeChecker()
	const projectRoot = normalizePath(root)
	const isTest = (fileName: string): boolean => {
		const relativeFile = relativePath(projectRoot, fileName)
		return matchAnyGlob(config.tests, relativeFile)
	}
	const isTargetFile = (fileName: string): boolean => {
		if (!isInsideRoot(fileName, projectRoot) || isTest(fileName)) {
			return false
		}
		return matchAnyGlob(config.targets, relativePath(projectRoot, fileName))
	}

	const definitions: MethodRef[] = []
	for (const sourceFile of program.getSourceFiles()) {
		if (sourceFile.isDeclarationFile || !isTargetFile(sourceFile.fileName)) {
			continue
		}
		for (const classLike of exportedClasses(sourceFile)) {
			definitions.push(...methodRefs(classLike, sourceFile, hasKeep(classLike)))
		}
	}

	const used = new Set<string>()
	const blocked = new Set<string>()
	const unverifiable: UnverifiableCall[] = []
	const children = buildDirectSubclasses(program, checker)
	const interfaceTargets = new Map<ts.Symbol, Set<ClassLike>>()
	const structuralCalls: { symbol: ts.Symbol, methodName: string }[] = []

	const creditLocated = (located: Located, methodName: string): void => {
		if (!isTargetFile(located.filePath)) {
			return
		}
		used.add(usageKey(located.filePath, located.className, methodName))
	}

	const creditSymbol = (symbol: ts.Symbol, methodName: string): boolean => {
		const located = methodLocationFromSymbol(unwrapSymbol(checker, symbol))
		if (!located) {
			return false
		}
		creditLocated(located, methodName)
		return isTargetFile(located.filePath)
	}

	const classInstanceType = (classLike: ClassLike): ts.Type | undefined => {
		if (!classLike.name) {
			return undefined
		}
		const symbol = checker.getSymbolAtLocation(classLike.name)
		return symbol ? checker.getDeclaredTypeOfSymbol(symbol) : undefined
	}

	const creditClassMethod = (classLike: ClassLike, methodName: string): void => {
		const instance = classInstanceType(classLike)
		const property = instance ? checker.getPropertyOfType(instance, methodName) : undefined
		if (property) {
			creditSymbol(property, methodName)
		}
		for (const descendant of descendantsOf(classLike, children)) {
			if (declaresOwnMethod(descendant, methodName)) {
				creditLocated({
					filePath: normalizePath(descendant.getSourceFile().fileName),
					className: classNameOf(descendant),
				}, methodName)
			}
		}
	}

	const targetClassOf = (type: ts.Type): ClassLike | undefined => {
		const seen = new Set<ts.Type>()
		const visit = (current: ts.Type): ClassLike | undefined => {
			if (seen.has(current) || isUnresolvedType(current)) {
				return undefined
			}
			seen.add(current)
			if (current.isUnion() || current.isIntersection()) {
				for (const part of current.types) {
					const found = visit(part)
					if (found) {
						return found
					}
				}
				return undefined
			}
			const direct = classDeclFromSymbol(current.getSymbol() ?? current.aliasSymbol)
			if (direct && isTargetFile(direct.getSourceFile().fileName)) {
				return direct
			}
			for (const signature of current.getConstructSignatures()) {
				const found = visit(signature.getReturnType())
				if (found) {
					return found
				}
			}
			return undefined
		}
		return visit(type)
	}

	const classesFromExpression = (expression: ts.Expression): ClassLike[] => {
		const found: ClassLike[] = []
		const seen = new Set<ClassLike>()
		const add = (classLike: ClassLike | undefined): void => {
			if (!classLike || seen.has(classLike) || !isTargetFile(classLike.getSourceFile().fileName)) {
				return
			}
			seen.add(classLike)
			found.push(classLike)
		}
		for (const instance of instanceTypesOf(checker, expression)) {
			add(classDeclFromSymbol(instance.getSymbol() ?? instance.aliasSymbol))
		}
		if (found.length === 0) {
			add(targetClassOf(checker.getTypeAtLocation(unwrapExpression(expression))))
		}
		return found
	}

	const blockClass = (classLike: ClassLike, sourceFile: ts.SourceFile, position: number, message: string): void => {
		const located = lineColumn(sourceFile, position)
		blocked.add(classKey(classLike.getSourceFile().fileName, classNameOf(classLike)))
		unverifiable.push({
			filePath: normalizePath(sourceFile.fileName),
			line: located.line,
			column: located.column,
			className: classNameOf(classLike),
			targetFile: normalizePath(classLike.getSourceFile().fileName),
			message,
		})
	}

	const creditDispatched = (classExpr: ts.Expression, methodName: string): void => {
		const instances = instanceTypesOf(checker, classExpr)
		if (instances.length === 0) {
			for (const classLike of classesFromExpression(classExpr)) {
				creditClassMethod(classLike, methodName)
			}
			return
		}
		for (const instance of instances) {
			const property = checker.getPropertyOfType(instance, methodName)
			if (property) {
				creditSymbol(property, methodName)
			}
			const classLike = classDeclFromSymbol(instance.getSymbol() ?? instance.aliasSymbol)
			if (!classLike) {
				continue
			}
			for (const descendant of descendantsOf(classLike, children)) {
				if (declaresOwnMethod(descendant, methodName)) {
					creditLocated({
						filePath: normalizePath(descendant.getSourceFile().fileName),
						className: classNameOf(descendant),
					}, methodName)
				}
			}
		}
	}

	const methodNamesOf = (classLike: ClassLike): Set<string> => {
		const names = new Set(publicMethodNames(classLike))
		const instance = classInstanceType(classLike)
		if (instance) {
			for (const property of checker.getPropertiesOfType(instance)) {
				const located = methodLocationFromSymbol(property)
				if (located && isTargetFile(located.filePath)) {
					names.add(property.getName())
				}
			}
		}
		return names
	}

	const stringShapedUnknown = (node: ts.CallExpression): { classLike: ClassLike, argument: ts.Expression } | undefined => {
		if (matchingRule(node.expression, config.dispatch)) {
			return undefined
		}
		for (let index = 0; index < node.arguments.length; index += 1) {
			const classArg = node.arguments[index]
			if (!classArg) {
				continue
			}
			const classes = classesFromExpression(classArg)
			if (classes.length === 0) {
				continue
			}
			for (let other = 0; other < node.arguments.length; other += 1) {
				if (other === index) {
					continue
				}
				const argument = node.arguments[other]
				if (!argument) {
					continue
				}
				const text = literalText(argument)
				if (text !== undefined) {
					const match = classes.find((classLike) => methodNamesOf(classLike).has(text))
					if (match) {
						return { classLike: match, argument }
					}
					continue
				}
				const type = checker.getTypeAtLocation(argument)
				if (isStringLikeType(type)) {
					return { classLike: classes[0]!, argument }
				}
			}
		}
		return undefined
	}

	const recordStructuralTargets = (contextual: ts.Type, classLike: ClassLike): void => {
		for (const instance of targetInstanceTypes(contextual)) {
			for (const property of checker.getPropertiesOfType(instance)) {
				if (!declaredOnStructuralType(property)) {
					continue
				}
				const classes = interfaceTargets.get(property) ?? new Set<ClassLike>()
				classes.add(classLike)
				interfaceTargets.set(property, classes)
			}
		}
	}

	const creditEscapedClass = (classLike: ClassLike, contextual: ts.Type | undefined): void => {
		if (!contextual || isWeakType(contextual)) {
			for (const name of publicMethodNames(classLike)) {
				creditClassMethod(classLike, name)
			}
			return
		}
		recordStructuralTargets(contextual, classLike)
		const own = new Set(publicMethodNames(classLike))
		for (const instance of targetInstanceTypes(contextual)) {
			for (const property of checker.getPropertiesOfType(instance)) {
				if (own.has(property.getName()) && declaredOnStructuralType(property)) {
					creditClassMethod(classLike, property.getName())
				}
			}
		}
	}

	const skipsEscape = (node: ts.Node): boolean => {
		const parent = node.parent
		if (!parent) {
			return true
		}
		if (ts.isNewExpression(parent) && parent.expression === node) {
			return true
		}
		if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
			return true
		}
		if (ts.isCallExpression(parent) && parent.arguments[0] === node && ts.isPropertyAccessExpression(parent.expression)) {
			const calleeName = parent.expression.name.text
			if (calleeName === 'bind' || calleeName === 'call' || calleeName === 'apply') {
				return true
			}
		}
		if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isExportSpecifier(parent) || ts.isNamespaceImport(parent) || ts.isExportAssignment(parent)) {
			return true
		}
		if (!ts.isCallExpression(parent) || !parent.arguments.includes(node as ts.Expression)) {
			return false
		}
		const rule = matchingRule(parent.expression, config.dispatch)
		if (rule) {
			const methodArg = parent.arguments[rule.methodArg]
			return !!methodArg && isStringLiteral(methodArg)
		}
		return stringShapedUnknown(parent) !== undefined
	}

	const isEscapingExpression = (node: ts.Expression): boolean => {
		const parent = node.parent
		if (!parent || skipsEscape(node)) {
			return false
		}
		if ((ts.isCallExpression(parent) || ts.isNewExpression(parent)) && parent.arguments?.includes(node)) {
			return true
		}
		if (ts.isReturnStatement(parent) || ts.isYieldExpression(parent)) {
			return parent.expression === node
		}
		if (ts.isArrowFunction(parent) && parent.body === node) {
			return true
		}
		if (ts.isPropertyAssignment(parent)) {
			return parent.initializer === node
		}
		if (ts.isVariableDeclaration(parent) && parent.initializer === node) {
			return !!parent.type
		}
		return false
	}

	const indexedMethodName = (node: ts.Node): string | undefined => {
		if (ts.isLiteralTypeNode(node)) {
			return indexedMethodName(node.literal)
		}
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
			return node.text
		}
		return undefined
	}

	const handleCall = (node: ts.CallExpression, sourceFile: ts.SourceFile): void => {
		const rule = matchingRule(node.expression, config.dispatch)
		if (rule) {
			const classArg = node.arguments[rule.classArg]
			const methodArg = node.arguments[rule.methodArg]
			if (!classArg || !methodArg) {
				return
			}
			const text = literalText(methodArg)
			if (text !== undefined) {
				creditDispatched(classArg, text)
				return
			}
			for (const classLike of classesFromExpression(classArg)) {
				blockClass(classLike, sourceFile, methodArg.getStart(sourceFile), `Method argument is not a string literal; cannot verify dispatch for ${classNameOf(classLike)}`)
			}
			return
		}

		const unknown = stringShapedUnknown(node)
		if (unknown) {
			const text = literalText(unknown.argument)
			const detail = text !== undefined
				? `Call passes '${text}' to ${classNameOf(unknown.classLike)} through an unconfigured pattern`
				: `Call passes a method name to ${classNameOf(unknown.classLike)} through an unconfigured pattern`
			blockClass(unknown.classLike, sourceFile, unknown.argument.getStart(sourceFile), detail)
		}
	}

	const visit = (node: ts.Node, sourceFile: ts.SourceFile): void => {
		if (ts.isCallExpression(node)) {
			handleCall(node, sourceFile)
		}
		if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.name) && node.name.text !== 'constructor') {
			const symbol = checker.getSymbolAtLocation(node.name)
			if (symbol) {
				const resolved = unwrapSymbol(checker, symbol)
				const credited = creditSymbol(resolved, node.name.text)
				if (!credited && declaredOnStructuralType(resolved)) {
					structuralCalls.push({ symbol: resolved, methodName: node.name.text })
				}
			}
		}
		if (ts.isExpression(node) && isEscapingExpression(node)) {
			const classLike = targetClassOf(checker.getTypeAtLocation(node))
			if (classLike) {
				creditEscapedClass(classLike, checker.getContextualType(node))
			}
		}
		if (ts.isBindingElement(node) && ts.isIdentifier(node.name) && ts.isObjectBindingPattern(node.parent)) {
			const owner = node.parent.parent
			const typed = ts.isVariableDeclaration(owner) && owner.initializer
				? checker.getTypeAtLocation(owner.initializer)
				: ts.isParameter(owner)
					? checker.getTypeAtLocation(owner)
					: undefined
			const property = typed ? checker.getPropertyOfType(typed, node.name.text) : undefined
			if (property) {
				creditSymbol(property, node.name.text)
			}
		}
		if (ts.isIndexedAccessTypeNode(node) || ts.isElementAccessExpression(node)) {
			const indexNode = ts.isIndexedAccessTypeNode(node) ? node.indexType : node.argumentExpression
			const methodName = indexedMethodName(indexNode)
			if (methodName && methodName !== 'constructor') {
				const objectNode = ts.isIndexedAccessTypeNode(node) ? node.objectType : node.expression
				const type = ts.isTypeNode(objectNode) ? checker.getTypeFromTypeNode(objectNode) : checker.getTypeAtLocation(objectNode)
				const property = checker.getPropertyOfType(type, methodName)
				if (property) {
					creditSymbol(property, methodName)
				}
			} else if (ts.isElementAccessExpression(node)) {
				const classLike = targetClassOf(checker.getTypeAtLocation(node.expression))
				if (classLike) {
					for (const name of publicMethodNames(classLike)) {
						creditClassMethod(classLike, name)
					}
				}
			}
		}
		ts.forEachChild(node, (child) => {
			visit(child, sourceFile)
		})
	}

	for (const sourceFile of program.getSourceFiles()) {
		if (sourceFile.isDeclarationFile || !isInsideRoot(sourceFile.fileName, projectRoot)) {
			continue
		}
		if (options.production && isTest(sourceFile.fileName)) {
			continue
		}
		visit(sourceFile, sourceFile)
	}

	for (const call of structuralCalls) {
		const classes = interfaceTargets.get(call.symbol)
		if (!classes) {
			continue
		}
		for (const classLike of classes) {
			creditClassMethod(classLike, call.methodName)
		}
	}

	const unused = definitions.filter((method) =>
		!used.has(usageKey(method.filePath, method.className, method.method))
		&& !blocked.has(classKey(method.filePath, method.className)))

	unused.push(...collectUnusedFunctions(program, checker, projectRoot, config, isTargetFile, (fileName) => options.production && isTest(fileName)))

	return {
		unused,
		unverifiable,
	}
}

export function scanProject(root: string, config: KlnxConfig, options: ScanOptions): ScanResult {
	return scanRepo(root, createRepoProgram(root), config, options)
}
