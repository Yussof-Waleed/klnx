#!/usr/bin/env bun

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import { readConfig } from './config'
import { applyFix } from './fix'
import { createRepoProgram } from './program'
import { renderJson, renderText } from './report'
import { scanRepo } from './scan'

type CliArgs = {
	help: boolean
	production: boolean
	json: boolean
	fix: boolean
	strict: boolean
	config?: string
}

export function parseArgs(argv: string[]): CliArgs {
	const args: CliArgs = { help: false, production: false, json: false, fix: false, strict: false }
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]
		if (arg === '--help' || arg === '-h') {
			args.help = true
		} else if (arg === '--production') {
			args.production = true
		} else if (arg === '--json') {
			args.json = true
		} else if (arg === '--fix') {
			args.fix = true
		} else if (arg === '--strict') {
			args.strict = true
		} else if (arg === '--config') {
			const value = argv[index + 1]
			if (!value || value.startsWith('-')) {
				throw new Error('--config requires a path')
			}
			args.config = value
			index += 1
		} else {
			throw new Error(`Unknown argument: ${arg ?? ''}`)
		}
	}
	return args
}

function printHelp(): void {
	console.log(`klnx — find class methods and exported functions nothing calls

Usage:
  klnx [options]

Options:
  -h, --help         Show this help
      --production   Ignore calls from test files
      --json         Print JSON
      --fix          Delete proven-unused methods and functions. Restore the files if that creates a type error
      --strict       Exit 1 when a call is unverifiable
      --config <path> Config file (default: klnx-config.json)

A method is used when the type checker sees a call, a configured dispatch passes its name as a string, or it has a @keep tag.
An exported function in a target file is used when something calls it, renders it as JSX, passes it as a value, or it has a @keep tag. Files matching entries are framework entry points, so every export in them is used.
A configured dispatch with a non-literal name, or any other call that passes the class plus a method name, is unverifiable. Those methods are not deleted. A string that matches a function's name is not a use.

Exit codes:
  0  No proven-unused methods or functions
  1  Proven-unused methods or functions, a restored fix, a config error, or unverifiable calls with --strict
`)
}

export function run(root: string, args: CliArgs): number {
	if (args.help) {
		printHelp()
		return 0
	}
	const config = readConfig(root, args.config)
	if (args.fix) {
		const fix = applyFix(root, config, { production: args.production })
		const removedKeys = new Set(fix.removed.map((method) => `${method.filePath}::${method.className}.${method.method}`))
		const result = fix.restored
			? fix.scan
			: {
				...fix.scan,
				unused: fix.scan.unused.filter((method) => !removedKeys.has(`${method.filePath}::${method.className}.${method.method}`)),
			}
		process.stdout.write(args.json ? renderJson(root, result, fix) : `${renderText(root, result, fix)}\n`)
		return fix.restored || result.unused.length > 0 || (args.strict && result.unverifiable.length > 0) ? 1 : 0
	}
	const result = scanRepo(root, createRepoProgram(root), config, { production: args.production })
	process.stdout.write(args.json ? renderJson(root, result) : `${renderText(root, result)}\n`)
	return result.unused.length > 0 || (args.strict && result.unverifiable.length > 0) ? 1 : 0
}

function main(): void {
	try {
		process.exit(run(resolve(process.cwd()), parseArgs(process.argv.slice(2))))
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error))
		process.exit(1)
	}
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(entry).href) {
	main()
}
