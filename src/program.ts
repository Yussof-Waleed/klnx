import { dirname } from 'node:path'

import * as ts from 'typescript'

import { normalizePath } from './paths'

export function createRepoProgram(baseDir: string): ts.Program {
	const configPath = ts.findConfigFile(baseDir, ts.sys.fileExists, 'tsconfig.json')
	if (!configPath) {
		throw new Error(`Could not find tsconfig.json under ${baseDir}`)
	}

	const readResult = ts.readConfigFile(configPath, ts.sys.readFile)
	if (readResult.error) {
		throw new Error(`Failed to read ${configPath}: ${ts.flattenDiagnosticMessageText(readResult.error.messageText, ' ')}`)
	}

	const parsed = ts.parseJsonConfigFileContent(
		readResult.config,
		ts.sys,
		dirname(configPath),
		undefined,
		configPath,
	)
	if (parsed.errors.length > 0) {
		const message = parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, ' ')).join('; ')
		throw new Error(`Invalid tsconfig: ${message}`)
	}

	return ts.createProgram({
		rootNames: parsed.fileNames,
		options: parsed.options,
		projectReferences: parsed.projectReferences,
	})
}

export function errorDiagnostics(program: ts.Program): ts.Diagnostic[] {
	return ts.getPreEmitDiagnostics(program).filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
}

export function diagnosticKey(diagnostic: ts.Diagnostic): string {
	const file = diagnostic.file ? normalizePath(diagnostic.file.fileName) : ''
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
	const line = diagnostic.file && diagnostic.start !== undefined
		? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start).line
		: ''
	return `${file}|${diagnostic.code}|${line}|${message}`
}

export function introducedDiagnostics(before: ts.Diagnostic[], after: ts.Diagnostic[]): ts.Diagnostic[] {
	const remaining = new Map<string, number>()
	for (const diagnostic of before) {
		const key = diagnosticKey(diagnostic)
		remaining.set(key, (remaining.get(key) ?? 0) + 1)
	}
	const introduced: ts.Diagnostic[] = []
	for (const diagnostic of after) {
		const key = diagnosticKey(diagnostic)
		const left = remaining.get(key) ?? 0
		if (left > 0) {
			remaining.set(key, left - 1)
		} else {
			introduced.push(diagnostic)
		}
	}
	return introduced
}

export function formatDiagnostic(diagnostic: ts.Diagnostic): string {
	const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')
	if (!diagnostic.file || diagnostic.start === undefined) {
		return message
	}
	const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start)
	return `${normalizePath(diagnostic.file.fileName)}:${position.line + 1}:${position.character + 1} ${message}`
}
