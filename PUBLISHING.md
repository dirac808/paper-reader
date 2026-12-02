# Publishing to the VS Code Marketplace

This document is the checklist for publishing Paper Reader. The repository side is ready; only the
account steps need a human, because they are tied to a Microsoft identity and cannot be automated.

Extension ID: `paper-reader-lab.paper-reader`

## What the repository already provides

- `publisher` in `package.json` is `paper-reader-lab`; the extension ID is derived from it.
- `license: MIT` plus a project `LICENSE`; upstream notices live in `THIRD_PARTY_NOTICES.md`.
- `repository`, `homepage` and `bugs` point at GitHub, which the Marketplace uses for relative links.
- A 128x128 PNG icon (`vscode-pdf.png`).
- `README.md` and `CHANGELOG.md` are included in the package.
- `npm run vscode:prepublish` compiles TypeScript and rebuilds the Markdown editor bundle.

## One-time account setup (about five minutes)

1. **Create the publisher.** Sign in at <https://marketplace.visualstudio.com/manage> with the
   Microsoft account that should own the extension, then choose **Create publisher**:
   - ID: `paper-reader-lab`
   - Name: `Paper Reader`

   The ID must match `publisher` in `package.json` exactly. Changing it later creates a different
   extension, and existing installations would not update.

2. **Create a token.** Open <https://dev.azure.com> with the same account, then
   **User settings → Personal access tokens → New Token**:
   - Name: `vsce`
   - Organization: **All accessible organizations**
   - Expiration: 90 days (or longer)
   - Scopes: **Custom defined → Marketplace → Manage**

   Copy the token once; Azure DevOps does not show it again.

3. **Hand the token over without putting it in chat.** Save it to `.vsce-token` in the repository
   root. The file is gitignored and is deleted after publishing:

   ```powershell
   Set-Content -Path .vsce-token -Value "<token>" -NoNewline
   ```

## Publishing

```powershell
$env:VSCE_PAT = (Get-Content .vsce-token -Raw).Trim()
npx vsce publish
```

`vsce publish` runs `vscode:prepublish`, packages the extension, uploads it, and prints the
Marketplace URL. Verify afterwards:

```powershell
code --install-extension paper-reader-lab.paper-reader --force
npx vsce show paper-reader-lab.paper-reader
```

## Later releases

1. Bump `version` in `package.json` and `package-lock.json`, add a `CHANGELOG.md` section, and update
   the version in `README.md`. `npm run test:docs` checks that all four agree.
2. Run the gates: `npm run test:unit`, `npm run test:performance`, `npm run test:markdown-performance`,
   `node scripts/checkMarkdownHeadingSelection.js` and `node scripts/checkInstalledExtension.js`.
3. Commit, tag `vX.Y.Z`, push the tag, create the GitHub release with the VSIX attached.
4. `npx vsce publish` (it reads the new version from `package.json`).

## Notes

- A publisher ID cannot be renamed, and an extension ID cannot be changed after the first publish.
- Marketplace pages render `README.md`; relative links are resolved against `repository`.
- The token can be revoked at any time in Azure DevOps; publishing then needs a new one.
