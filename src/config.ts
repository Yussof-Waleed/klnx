import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { defaultTestGlobs } from './paths'

export type DispatchRule = {
	callee: string[]
	receiver?: string
	classArg: number
	methodArg: number
}

export type KlnxConfig = {
	targets: string[]
	entries: string[]
	dispatch: DispatchRule[]
	tests: string[]
}

export const configFileName = 'klnx-config.json'

const example = `{
  "targets": ["src/**/*Service.ts"],
  "dispatch": [
    { "callee": "call", "receiver": "service", "classArg": 0, "methodArg": 1 }
  ]
}`

export function configPath(root: string, explicit?: string): string {
	return resolve(root, explicit ?? configFileName)
}

export function readConfig(root: string, explicit?: string): KlnxConfig {
	const filePath = configPath(root, explicit)
	if (!existsSync(filePath)) {
		throw new Error(`Missing ${explicit ?? configFileName}. Expected a file like:\n${example}`)
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(filePath, 'utf8'))
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error)
		throw new Error(`Could not parse ${filePath}: ${message}`)
	}
	return parseConfig(parsed)
}

export function parseConfig(value: unknown): KlnxConfig {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('klnx-config.json must be an object')
	}
	const record = value as Record<string, unknown>
	const targets = stringList(record.targets, 'targets')
	if (targets.length === 0) {
		throw new Error('targets must list at least one glob')
	}
	const entries = record.entries === undefined ? [] : stringList(record.entries, 'entries')
	const dispatch = record.dispatch === undefined ? [] : dispatchList(record.dispatch)
	const tests = record.tests === undefined ? [...defaultTestGlobs] : stringList(record.tests, 'tests')
	return { targets, entries, dispatch, tests }
}

function stringList(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.trim() === '')) {
		throw new Error(`${label} must be an array of strings`)
	}
	return value
}

function dispatchList(value: unknown): DispatchRule[] {
	if (!Array.isArray(value)) {
		throw new Error('dispatch must be an array')
	}
	return value.map((item, index) => dispatchRule(item, index))
}

function dispatchRule(value: unknown, index: number): DispatchRule {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		throw new Error(`dispatch[${index}] must be an object`)
	}
	const record = value as Record<string, unknown>
	const callee = record.callee
	const names = typeof callee === 'string'
		? [callee]
		: Array.isArray(callee)
			? stringList(callee, `dispatch[${index}].callee`)
			: undefined
	if (!names || names.length === 0) {
		throw new Error(`dispatch[${index}].callee must be a string or an array of strings`)
	}
	if (record.receiver !== undefined && (typeof record.receiver !== 'string' || record.receiver.trim() === '')) {
		throw new Error(`dispatch[${index}].receiver must be a string`)
	}
	return {
		callee: names,
		...(typeof record.receiver === 'string' ? { receiver: record.receiver } : {}),
		classArg: argIndex(record.classArg, index, 'classArg'),
		methodArg: argIndex(record.methodArg, index, 'methodArg'),
	}
}

function argIndex(value: unknown, index: number, label: string): number {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
		throw new Error(`dispatch[${index}].${label} must be a non-negative integer`)
	}
	return value
}
