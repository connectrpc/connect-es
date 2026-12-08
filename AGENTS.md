## Behavior

- Before you change code for a pull request, check that there is an issue where a maintainer has replied that a pull request is welcome, see `.github/CONTRIBUTING.md`. If there is none, or you can't tell, stop and ask the user how to proceed. Do not open an issue yourself.
- For code changes, make the MINIMAL change that satisfies the request. If you believe an optimization, refactor, or abstraction is warranted, make the minimal change first, then offer to make the larger change when you're done.
- Never state an unverified result or mechanism in the declarative voice. Tag it inline: "unverified", "hypothesis".

## Code

Rules for any code written.

- Avoid magic numbers and strings by extracting recurring or meaningful values into named constants or enums. Derive the constant when reasonable.
- For libraries, bundle size is extremely important, so treat added code as a cost the change must earn.
- Never edit generated `*_pb.ts` files; change the generator or the protos and run `npm run all`.

## Comments

- Every exported symbol gets a doc comment. Use JSDoc (`/** */`).
- Do not use JSDoc tags besides `@deprecated` and `@private`.
- Use `@private` for exported symbols that are not part of the public API.
- For a private API that is exported from the package, add a note that it does not follow semantic versioning.
- Keep the doc comments short. Do not restate what the signature or the code already says.
- Use inline comments to provide additional context that is not obvious from the code itself.

## Unit Tests

- Write the smallest test that would fail if the behavior broke.
- One test per behavior; merge tests that share setup and differ only in assertions.
- Do not modify or remove existing tests. Stop and ask the user instead.
- For `node:test`:
  - Use `assert.strictEqual(x, y)` / `assert.deepStrictEqual(x, y)` for equality checks.
  - Use `assert.notStrictEqual(x, y)` / `assert.notDeepStrictEqual(x, y)` for inequality checks, unless type narrowing is required, in which case use `assert.ok(x !== y)`, e.g. `x !== undefined`, `x !== null`, narrowing a union.
  - Use `assert.ok()` for booleans.
  - Use the test framework's built-ins (timeouts, `t.signal`, `t.after`, fixtures) before writing helpers.

## Before opening a pull request

- Run `npm run all`; it must pass, and commit any files it changes.
- Review the full diff in a fresh context (a new session or subagent, without your notes from this session). Check that:
  - every change is needed for the request, and nothing unrelated is included
  - public API and behavior stay backward compatible
  - new code is worth its bundle size
  - tests would fail if the change were broken
- Fix what the review finds, run `npm run all` again and commit any files it changes, then tell the user what was checked and what could not be verified.
- Do not answer the questions in the pull request template yourself: how the user uses connect-es, and whether AI tools were used. Ask the user and use their words.
