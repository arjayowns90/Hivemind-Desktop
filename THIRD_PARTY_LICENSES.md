# Third-Party Licenses & Notices

This file explains what Hivemind Desktop is made of, which third-party code ships inside it, and which tools it
deliberately does **not** ship.

## 1. Hivemind Desktop itself

Hivemind Desktop (the Node.js server in `server/`, the web UI in `web/`, the scripts in `scripts/`, the tests in
`tests/` and the Tauri shell in `src-tauri/src/`) is released under the **MIT License**. See [`LICENSE`](LICENSE).

```
Copyright (c) 2026 Hivemind Desktop Contributors
```

## 2. Node.js backend: zero third-party npm packages

The backend has **no npm runtime dependencies**. `package.json` has no `dependencies` or `devDependencies`, so there is
no `node_modules` folder to install or ship. Everything is built on the **Node.js 22+ standard library** (`node:http`,
`node:fs`, `node:child_process`, `node:crypto`, global `fetch`, the built-in `node:test` runner).

- **Node.js** itself is not bundled. You install it separately from [nodejs.org](https://nodejs.org) under its own
  license (MIT, plus the licenses of its bundled components).
- The web UI is plain HTML, CSS and ES modules written for this project. It has no CDN imports, web fonts or vendored
  JavaScript libraries. Fonts are whatever your operating system already provides.
- The splash art, icons, arcade mini-games and seasonal critters are original to this project.

## 3. Desktop shell (Rust / Tauri 2)

The Windows executable (`hivemind-desktop.exe`) is built from `src-tauri/` with the crates below. Versions are the ones
pinned in `src-tauri/Cargo.lock` at the time of writing.

| Component | Version | License | Role |
|---|---|---|---|
| [Tauri](https://tauri.app) (`tauri`, `tauri-build`, `tauri-runtime-wry`) | 2.x (2.13) | MIT OR Apache-2.0 | Desktop application framework |
| `wry` | 0.58 | MIT OR Apache-2.0 | WebView abstraction used by Tauri |
| `tao` | 0.38 | Apache-2.0 | Window creation / event loop used by Tauri |
| `serde` | 1.0 | MIT OR Apache-2.0 | Serialization |
| `serde_json` | 1.0 | MIT OR Apache-2.0 | JSON |
| `getrandom` | 0.3 | MIT OR Apache-2.0 | OS random numbers for the per-launch access token |
| `windows` (windows-rs) | 0.62 | MIT OR Apache-2.0 | Win32 bindings (process / security APIs) |
| `webview2-com` | 0.39 | MIT | WebView2 COM bindings (microphone permission for `127.0.0.1` only) |

The full transitive dependency graph is listed in `src-tauri/Cargo.lock`. It was audited against the license field
of every locked crate. It is overwhelmingly permissive: MIT, Apache-2.0 (incl. the LLVM exception), BSD-3-Clause,
ISC, Zlib, Unicode-3.0, 0BSD, CC0 and the Unlicense. Each crate's license text is in its source package on
[crates.io](https://crates.io).

### Copyleft status

- **No GPL, LGPL or AGPL code** is linked into or bundled with Hivemind Desktop. (`r-efi`, a UEFI-only crate offered
  under `MIT OR Apache-2.0 OR LGPL-2.1-or-later`, is never compiled for Windows. Where it applies, it is used under
  MIT / Apache-2.0.)
- **Weak, file-level copyleft (MPL-2.0) inside the Tauri ecosystem:**
  - `option-ext` (MPL-2.0) is linked into the Windows executable, unmodified, through `tauri` → `dirs` → `dirs-sys`.
  - `cssparser`, `cssparser-macros`, `selectors` and `dtoa-short` (MPL-2.0) run only at **compile time**, inside Tauri's
    code-generation proc-macros. They are not linked into the executable.

  MPL-2.0 applies per file. It does not extend to Hivemind Desktop's own code and is compatible with MIT
  distribution. The unmodified source code of these crates is available on [crates.io](https://crates.io).

## 4. Microsoft Edge WebView2 Runtime

The desktop window renders the UI with the **Microsoft Edge WebView2 Runtime**. This system component comes
preinstalled on Windows 10 (current builds) and Windows 11 and is serviced by Microsoft. Hivemind Desktop uses the
copy already installed on your PC and does not redistribute it. It is licensed by Microsoft under the
[WebView2 Runtime license terms](https://developer.microsoft.com/microsoft-edge/webview2/).

## 5. Offline English Spelling Word List (`web/spell_dict.txt`)

The bundled offline spelling dictionary (`web/spell_dict.txt`, covering American, British `-ise`/`-ize`, Canadian and
Australian English) is built from permissively licensed upstream word lists — no GPL, LGPL, AGPL or ShareAlike data:

- **SCOWL v2 / English Speller Database (`en-wl/wordlist`, `rel-2026.02.25`, size ≤ 60):** Copyright 2000–2026 Kevin
  Atkinson (permissive MIT/BSD-style permission notice; primary words from Public Domain 12dicts and ENABLE2K by Alan
  Beale, with COCA 3-gram frequency curation). Australian English data: Copyright 2016 Benjamin Titze (permissive
  permission notice).
- **Word frequency bands:** Derived from **SymSpell** (`wolfgarbe/SymSpell`, `frequency_dictionary_en_82_765.txt`,
  Copyright (c) 2018 Wolf Garbe, **MIT License**) and the **Google Books Ngram Dataset** (**Creative Commons Attribution
  3.0 Unported, CC BY 3.0**).

Full verbatim notices are recorded in [`docs/SPELL_NOTICE.md`](docs/SPELL_NOTICE.md).

## 6. Vendor AI CLIs: not bundled

Hivemind Desktop **does not bundle, modify, patch, wrap in a modified binary, redistribute or reverse-engineer** any
external AI command-line tool, including:

`agy` (Antigravity) · `claude` (Claude Code) · `codex` (Codex CLI) · `qwen` (Qwen Code) · `copilot` (GitHub Copilot CLI)
· `aider` · `opencode` · `ollama`

You install and authenticate each of these yourself, directly from its vendor, under that vendor's own license and
Terms of Service. Hivemind Desktop only finds the official binaries already on your computer and starts them as
ordinary child processes. It never reads, copies or forwards their login tokens. Local model servers (Ollama, LM
Studio or any OpenAI-compatible server) are reached over `127.0.0.1` HTTP only.

All product names, logos and trademarks are the property of their respective owners. Their use here identifies
compatible tools and does not imply endorsement.
