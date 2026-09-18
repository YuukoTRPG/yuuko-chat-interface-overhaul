# ProseMirror used by YCIO

This is an independent, module-local upstream ProseMirror bundle. It does not import
Foundry's legacy ProseMirror exports or modify Core's schema, plugins, or keymaps.
No CDN, account, runtime network request, upload, or Foundry-specific plugin is used
by the bundle. Images still use the sources explicitly selected by the user.

Dependencies retrieved from the npm registry on 2026-09-18:

| Package | Version |
| --- | --- |
| prosemirror-model | 1.25.11 |
| prosemirror-state | 1.4.4 |
| prosemirror-view | 1.42.4 |
| prosemirror-history | 1.5.0 |
| prosemirror-keymap | 1.2.3 |
| prosemirror-commands | 1.7.2 |
| prosemirror-transform | 1.12.1 |
| orderedmap | 2.1.1 |
| rope-sequence | 1.3.4 |
| w3c-keyname | 2.2.8 |

All runtime dependencies are MIT licensed. Their complete notices are preserved in
`PROSEMIRROR-LICENSES.txt`. `prosemirror-lock.json` locks the build and transitive
dependencies; esbuild 0.28.2 is a build-only tool, not shipped as an executable.
The maintainer moved the upstream repositories from GitHub to
<https://code.haverbeke.berlin/prosemirror/> in 2026; archived GitHub mirrors are
not evidence that upstream maintenance stopped.

## Rebuilding locally

Use an ignored build directory such as `tools/composer-build`. Copy the lock file
there as `package-lock.json` and create `package.json` with `dependencies` equal to
the lock file's `packages[""].dependencies`. Install with `npm ci --ignore-scripts`.
The install scripts are intentionally disabled; npm still installs the matching
esbuild platform executable. On Windows x64, invoke
`node_modules/@esbuild/win32-x64/esbuild.exe` directly.

Create this entry file in that build directory:

```js
export { Schema, DOMParser, DOMSerializer } from 'prosemirror-model';
export { EditorState, TextSelection } from 'prosemirror-state';
export { EditorView } from 'prosemirror-view';
export { history, undo, redo, closeHistory } from 'prosemirror-history';
export { keymap } from 'prosemirror-keymap';
export { baseKeymap } from 'prosemirror-commands';
```

Bundle with `--bundle --format=esm --minify --target=es2022` and output to
`scripts/vendor/prosemirror.js`. Collect each runtime package's LICENSE when
updating dependencies. Do not copy Foundry source into this bundle. Installing
build dependencies is unnecessary for users running the module.

## Integration decision and evidence

Targets: Foundry 13.351 and 14.367. Both exact-build reference health checks passed.
The public `ProseMirrorEditor.create` contract has no custom-schema option; its
default image node is block-based, and v13 lacks v14's dedicated color/size marks.
Foundry's third-party Schema/View exports exist locally but their supported public
contract is not established. v13 lacks a standalone history factory export, while
v14 exports `plugins.history`. These are **local-only** integration facts, not a
promise of supported public access. Therefore the composer uses upstream's own
Schema/EditorState/EditorView/history and never mixes them with Core instances.

Evidence checked 2026-09-18:

- Exact build namespace: `common/prosemirror/_module.mjs`, 13.351 lines 47–70;
  14.367 lines 36–67. These local proprietary sources are not redistributed.
- [v13 public editor contract](https://foundryvtt.com/api/v13/classes/foundry.applications.ux.ProseMirrorEditor.html)
  and [v14 public editor contract](https://foundryvtt.com/api/v14/classes/foundry.applications.ux.ProseMirrorEditor.html),
  pages labelled 13.350 / 14.365: configurable plugins/props, no custom schema option.
- [v13 namespace](https://foundryvtt.com/api/v13/modules/foundry.prosemirror.html)
  and [v14 namespace](https://foundryvtt.com/api/v14/modules/foundry.prosemirror.html):
  Foundry plugin documentation does not establish a public contract for the legacy
  third-party exports. Local-source relationship: partial; verdict: local-only.
- [Upstream schema interface](https://github.com/ProseMirror/prosemirror-model/blob/master/src/schema.ts)
  and [MIT license](https://github.com/ProseMirror/prosemirror-model/blob/master/LICENSE).
  Installed npm declarations also confirm custom schema, inline atomic nodes,
  transactions, `EditorView.dragging`, `dispatchTransaction`, `destroy`, and history.

Static and isolated state/mock checks do not establish browser, IME, server HTML
sanitization, system compatibility, or real Foundry v13/v14 runtime behavior.
