# Rules from the gitleaks project

`rules.json` holds the default secret rules of the gitleaks project, converted for the secret check of `memroot.save` and `memroot.search` (`../../lib/secrets.mjs`). The rules are data: regular expressions, keywords, entropy thresholds and allow-lists. They are used under the MIT licence of the gitleaks project; its text, with its copyright notice, is in `LICENSE` in this folder.

## Source

- Repository: https://github.com/gitleaks/gitleaks
- File: `config/gitleaks.toml`
- Commit: `09242ce9c8a60d9b051fc2d166f9e849b88c7ac0` (2025-11-20, the last commit that changed the file when it was converted on 2026-12-13)
- SHA-256 of the file: `e163e53b9e7e8a8511e77271e2b323ed057759542a6d988258afe3a1fa329caf`

Rules in the source: 222
Rules embedded: 217
Rules left out: 5

## How it was converted

`convert.mjs` in this folder made `rules.json`; the plugin never runs it. To repeat the conversion:

    curl -fsSL -o gitleaks.toml https://raw.githubusercontent.com/gitleaks/gitleaks/09242ce9c8a60d9b051fc2d166f9e849b88c7ac0/config/gitleaks.toml
    node convert.mjs gitleaks.toml 09242ce9c8a60d9b051fc2d166f9e849b88c7ac0 > rules.json

The script reads the file with a parser for the TOML the file uses (its result was compared with the TOML parser of the Python standard library: equal), and rewrites each Go regular expression into one with the same meaning for JavaScript:

- an inline flag such as `(?i)` in the middle of a pattern becomes a group `(?i:…)` up to the end of its enclosing group, closed and reopened around each `|` of that group, as Go applies it;
- `\z` (end of text) becomes `(?![\s\S])`; `(?P<name>` becomes `(?<name>`; a POSIX class such as `[:alnum:]` becomes its ASCII ranges; a `]` right after `[` or `[^` (a literal in Go) becomes `\]`;
- any other construct that Go and JavaScript read differently stops the conversion.

Keywords and stop-words are stored in lower case, as gitleaks compares them.

## What the plugin's engine applies

For each rule, as gitleaks does: the keyword pre-filter (the lower-cased text must contain one of the rule's keywords), the regular expression, the secret (the `secretGroup`, or else the first non-empty group, or else the whole match), the entropy threshold (a secret whose Shannon entropy is not above it is skipped), then the global allow-list and the rule's allow-lists, with their `regexTarget` (`secret`, `match` or `line`), `condition` and `stopwords`.

Not applied: the checks of allow-lists by file path and commit, because a checked text has neither (under the condition OR they cannot allow anything; an allow-list with the condition AND and a path check can never apply, so the conversion drops it); the decoding of encoded segments; and the `gitleaks:allow` comment, because the plugin's check has no override.

## Rules left out

Each of these rules applies only to files whose name matches its `path`. The plugin checks texts, which have no file name, so under gitleaks' own rules none of them could ever report a secret.

- `freemius-secret-key`: only in files ending in `.php`.
- `hashicorp-tf-password`: only in files ending in `.tf` or `.hcl`.
- `kubernetes-secret-yaml`: only in files ending in `.yaml` or `.yml`.
- `nuget-config-password`: only in files named `nuget.config`.
- `pkcs12-file`: a rule on file names only (`.p12`, `.pfx`), with no regular expression.

Every other rule of the source is embedded: all 217 regular expressions compiled for Node after the rewrite above.
