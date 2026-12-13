# Example: migrate a repository to TypeScript

```text
/persistent Migrate this entire repository from JavaScript to TypeScript. Preserve existing
behaviour, enable `strict` mode, remove unsafe explicit `any` types, and continue until all tests
and the typecheck pass.

--constraint "Do not change the public API"
--constraint "Do not upgrade major dependency versions"
--criterion "Every .js source file under src/ has a .ts equivalent"
--criterion "npm run typecheck exits 0 with strict mode enabled"
--criterion "npm test exits 0"
--check "npm run typecheck"
--check "npm test"
--max-iterations 80
--max-tokens 800000
--max-wall 6h
```

What the host does:

1. Admits the objective once, with your constraints and criteria marked authoritative.
2. At every idle boundary, runs the two checks (permission-gated). While they fail, the reviewer is
   not asked: the failing output is fed back and work continues.
3. Detects stagnation if the same failure repeats or the workspace stops changing. It asks for a
   different strategy, then a reassessment, then pauses with a stop reason instead of looping.
4. Completes only when both checks pass *and* the reviewer's verdict for the current objective
   revision cites evidence and leaves no required criterion unresolved.

Useful follow-ups while it runs:

```text
/persistent steer Prefer `unknown` over `any` where the type is genuinely unknown.
/persistent status
/persistent budget maxIterations=120
/persistent pause
/persistent history 5
```

If the machine restarts, the run comes back paused (default) or resumes when started with
`--auto-resume`. It never replays a tool call.
