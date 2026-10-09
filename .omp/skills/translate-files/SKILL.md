---
name: translate-files
description: Fill the missing entries of every non-English locale (today da, fr) in the frontend i18n catalogues — runs the i18n audit, translates only the gaps it lists, idiomatically and neutrally, then re-runs the audit. Use when the audit reports missing or empty keys, or after adding English strings. Optional argument names one namespace.
---

# Translate Files — fill i18n gaps

The locale catalogues live in `apps/frontend/src/locales/<lang>/<namespace>.json`, one file per namespace. `en` is the reference. Every other existing locale (today `da` and `fr`) holds the same keys. The optional argument (the user's text after the skill name) names one namespace (the file name without `.json`). Without it, work on every namespace.

## 1. Find the gaps

Run from the repo root:

```bash
node_modules/.bin/tsx scripts/i18n-audit.ts
```

It exits 1 when it finds gaps. It prints one `[<lang>] <namespace>.<key>` line per gap under *Missing keys*, *Orphaned keys* and *Empty values*, then a `Summary:` line. The audit checks only the `LANGUAGES` list in `scripts/i18n-audit.ts`. If `apps/frontend/src/locales/` holds a locale directory missing from that list, report it and do not edit the script. The script has no filter: when a namespace argument is given, keep only the lines for that namespace. If the summary reads `0 missing, 0 orphaned, 0 empty`, or nothing is left after filtering, report "nothing to translate" and stop.

## 2. Scope

- Fill only the keys listed as missing, and empty values whose `en` value is non-empty.
- Never overwrite an existing non-empty value.
- Never edit `apps/frontend/src/locales/en/`. An empty `en` value is a source defect: report it.
- Report orphaned keys. Never delete them.
- If a locale lacks the entire namespace file (the audit's missing-file case), do not create it. Stop and report that the file must be created, and the namespace registered in `apps/frontend/src/i18n/config.ts` (`resources` map, next to the `en` import), as its own change; the lazy `guides` namespace registers in the `loaders` map of `apps/frontend/src/i18n/use-guides-namespace.ts` instead. Translating into an unregistered namespace leaves users seeing English.

## 3. Translate

For each gap in `apps/frontend/src/locales/<lang>/<namespace>.json`:

- Translate idiomatically, not word for word, using the terms the target language uses in web applications. Example: French keeps "token" for counting AI-generated tokens, not the generic "jeton".
- Before choosing a term, grep how the locale already renders it (`grep -n '<term>' apps/frontend/src/locales/<lang>/`) and stay consistent with it.
- Keep `{{var}}` placeholders, markup and the `_one`/`_other` plural suffixes exactly as `en` has them.
- Insert each key at the position it has in `en`, so the file keeps `en`'s key order.

## 4. Neutrality

Domain rule 1 applies in every language: the `domain-rules` skill, section *Neutrality*. Add no evaluative word, recommendation or imperative that the `en` string lacks. The forbidden-pattern list there applies to the meaning of the translation, not only to the English words.

## 5. Verify

```bash
node_modules/.bin/tsx scripts/i18n-audit.ts
pnpm biome check apps/frontend/src/locales
```

The audit must exit 0, unless the only remaining lines are those step 2 told you to report (orphans, empty `en` values and their dependent empties). Biome must report no errors.

## 6. Report

- Keys added, per locale and namespace.
- Orphaned keys and empty `en` values found, left untouched.
- Terminology choices a native speaker should review.

Never commit.
