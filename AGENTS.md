## General principles

* Familiarize yourself with the architecture described in README.md.
* Aim for a balance between implementation simplicity, performance and code size.
* Where possible, look for a design that eliminates a tradeoff altogether.
* Prefer a single authoritative implementation of each operation.
* Keep changes focused. Avoid unrelated restructuring, reordering or reformatting.
* Where a tradeoff is uncertain, compare alternatives experimentally.

## Code structure

### Compiler (`src/`)

* `tokenizer.ts` recognizes tokens.
* `parser.ts` parses tokens into abstract syntax trees.
* `ast.ts` contains abstract syntax tree definitions, structures and utility.
* `program.ts` maintains the program and its elements, including declarations, prototypes and concrete instances.
* `types.ts` defines types, signatures and their relationships, including assignability and common type computation.
* `resolver.ts` resolves syntax to program elements and types, including generic inference and specialization.
* `flow.ts` tracks control flow and the state of locals, including definite assignment, nullability and integer wrapping.
* `compiler.ts` compiles syntax to Binaryen IR, handling evaluation order, conversions and language-level semantics.
* `builtins.ts` implements compiler builtins, including WebAssembly intrinsics.
* `module.ts` wraps Binaryen's C API and provides helpers for constructing, inspecting and manipulating Binaryen IR.
* `passes/` contains additional passes operating on Binaryen IR.
* `bindings/` generates JavaScript bindings and TypeScript declarations for compiled modules.
* `glue/` abstracts differences between the JavaScript and WebAssembly builds of the compiler itself.
* `glue/binaryen.d.ts` declares Binaryen C API imports, with `glue/binaryen.js` providing their JavaScript counterparts.
* `common.ts` contains shared flags, names and constants.
* `diagnosticMessages.json` defines diagnostic messages and their codes.
* `diagnostics.ts` implements diagnostic handling.
* `util/` contains general-purpose utility.
* `index-wasm.ts` exposes the portable compiler API, with `index-js.ts` additionally exposing compiler internals.

### Standard library (`std/assembly/`)

* `builtins.ts` declares compiler builtins.
* `index.d.ts` provides corresponding declarations for TypeScript tooling.
* `rt/` contains runtime implementations.
* `util/` contains shared standard library functionality.

### Frontend (`cli/`)

* `index.js` implements the compiler frontend.
* `options.json` defines compiler options.

### Tests (`tests/`)

* `parser/` contains parser tests.
* `compiler/` contains compiler tests, with standard library tests in `compiler/std/`.
* `cli/` contains frontend tests.
* See `tests/README.md` for test conventions and fixture generation.

Guidelines:

* Name test files after the feature they exercise, optionally followed by a more specific aspect of that feature, separated by a hyphen.
* Extend an existing test where appropriate.
* Give individual test cases or groups of related cases a brief leading comment describing the expected behavior, typically phrased as "X should do Y". Include a reference to the original issue where helpful, e.g. `(issue #123)`.
* Use blocks where useful to keep individual cases self-contained.
* Use the suffixes `-errors` and `-warnings` for tests expecting diagnostics. Note that compiler tests specifying `stderr` do not execute.

## Code conventions

* Place functionality where the information required to implement it is naturally available.
* Prefer implementing functionality in the standard library where this can be done efficiently in AssemblyScript itself.
* Prefer sharing typing rules between the resolver and compiler. Rules operating on types alone typically belong in `types.ts`.
* Keep information specific to a concrete program element on that element. Keep information specific to a control flow in `Flow`.
* In `compiler.ts`, `compileX` typically operates on syntax, whereas `makeX` operates on already compiled operands.
* In `resolver.ts`, `lookupX` typically obtains the program element an expression refers to, whereas `resolveX` determines its type.
* Preserve demand-driven resolution. Avoid resolving expressions or instantiating program elements before they are needed.
* Preserve source-level evaluation order, including when determining types and tracking control flow.
* Access Binaryen through `module.ts`. If an operation is missing, expose it there. Keep Binaryen-specific implementation details local to it.
* In `module.ts`, operations requiring a module instance are typically methods of `Module`. Others are typically standalone functions.
* When adding a builtin, follow the existing declaration, implementation and registration pattern. Keep related operations together and in corresponding order across files.
* Prefer extending existing abstractions over introducing parallel ones.

## Comment style

* Follow the comment style of surrounding code.
* Classes, functions and members typically have a brief leading comment describing their purpose.
* Non-trivial blocks of code may have a leading comment explaining the task being performed.

## Verification

* Run `npm run build` after changing compiler or standard library sources, or use `npm run watch` during development.
* Add focused regression tests for observable changes in behavior. Review generated fixtures, including optimized output.
* For changes affecting the compiler itself, verify that it still bootstraps using `npm run bootstrap` where appropriate.

## Further reads

* [Main README](README.md)
* [Contributing](CONTRIBUTING.md)
