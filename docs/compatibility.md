# Compatibility

Diff This requires VS Code 1.90.0 or later. The [0.1.3 release commit passed desktop tests](https://github.com/gvastethecreator/vscode-diff-this/actions/runs/51881812492) on 1.90.0, Stable and Insiders. The same run checked the web host and installed VSIX.

## Historical evidence for 0.1.0

Captured locally on Windows on 2026-09-02.

| Target | Evidence | Result |
| --- | --- | --- |
| VS Code 1.136.0 desktop | Full Extension Host integration suite | Pass |
| VS Code 1.134.0 desktop | Same five-command integration suite | Pass |
| VS Code stable web | Browser bundle in writable `vscode-test-web:` workspace | Pass |
| Packaged VSIX | Installed into a clean temporary profile, then exercised by the desktop suite | Pass |
| Virtual documents | Writable non-`file:` provider selection and `diffthis:` content provider | Pass |
| Restricted Mode | Packaged manifest declares support; production code has no trust-sensitive execution | Pass by contract and inspection |
| Remote extension hosts | `extensionKind` allows UI/workspace placement; clipboard uses the VS Code abstraction | Supported by contract; direct SSH/Codespaces session not run locally |
| Linux, macOS, Insiders | Defined in the hosted CI matrix | Pending the pushed PR's hosted run |
