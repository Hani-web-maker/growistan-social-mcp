# Platform rules engine

Code: `src/rules/platforms.ts` (versioned `RULES_VERSION`), `src/rules/validate.ts`.
Every value is a `Fact {value, source, verified}`; Claude reads them via `rules://platforms` and
gets per-issue severities from `validate_post`: `error` (must fix), `auto_fix` (we fix it, e.g.
resize/convert the image), `warning` (advice, e.g. links in Instagram captions are not clickable).
Sources: Meta Pages API / IG Content Publishing docs, LinkedIn Posts/Images API docs (URLs in
code). Unverified values are listed in VERIFY.md.
