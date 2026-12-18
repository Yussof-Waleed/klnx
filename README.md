# klnx

Find class methods that nothing calls, including methods reached only through a string.

```bash
bunx klnx --production
```

Requires Bun. Run it inside a repository that has `tsconfig.json` and `klnx-config.json`.

A method is **used** when the type checker resolves a real call (`order.ship()`), a configured dispatch passes that method's name as a string literal, or the method or its class has a `@keep` JSDoc tag.

A method is **proven unused** when none of those are true. This is the only result that exits 1, and the only result `--fix` deletes.

A call is **unverifiable** when a configured dispatch passes a non-literal method name, or any other call passes a target class together with a method name. Those calls are printed. They do not fail the run. `--fix` skips the whole class. `--strict` is the opt-in that fails on them.

`klnx` does not report unused files, exports, or dependencies.

## Config

```json
{
  "targets": ["src/**/*Service.ts", "src/**/services/**/*.ts"],
  "dispatch": [
    { "callee": "call", "receiver": "service", "classArg": 0, "methodArg": 1 }
  ]
}
```

`targets` are globs for files whose exported classes are checked. `callee` is the function name. `receiver`, when set, is the object it is called on, so `Function.prototype.call` is not treated as `service.call`. `classArg` and `methodArg` are argument indexes.

`tests` defaults to `**/*.test.ts`, `**/*.spec.ts`, `**/*.test.tsx`, `**/*.spec.tsx`, `**/tests/**`, and `**/__tests__/**`. `--production` ignores those files when deciding that a method is used.

## Commands

```bash
bunx klnx
bunx klnx --production
bunx klnx --json
bunx klnx --fix
bunx klnx --strict
```

`--fix` deletes a proven-unused method and the comment block directly above it, then restores the files if the deletion introduces a TypeScript error. It does not delete the file, tests, or locale keys.

## Exit codes

- `0` when no method is proven unused
- `1` when a method is proven unused, the fix was restored, the config is missing, or `--strict` sees an unverifiable call

## License

MIT
