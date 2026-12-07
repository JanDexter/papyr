# Papyr Open Core privacy policy

Updated December 7, 2026. This policy covers the Papyr desktop application and the default self-hosted web edition. Jan Dexter maintains Papyr Open Core.

## Your workspace

Papyr stores imported PDFs, highlights, notes, citations, and LaTeX projects on your device by default. The desktop app uses SQLite and files in its app data folder. The self-hosted web app uses browser storage. Reading PDFs and compiling LaTeX take place on your device. The bundled desktop compiler uses package files included with the app and works offline. If Papyr uses an installed TeX distribution, that distribution may contact its package repositories depending on its settings.

The desktop app checks GitHub Releases for updates when it starts. GitHub receives the connection information needed to serve that request or a download. The update check sends no workspace content. [GitHub privacy statement](https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement).

## Features you choose to use

- **Secure links.** When you share a LaTeX project, Papyr encrypts its contents on your device and sends ciphertext through the relay you configure. The relay can see connection information, room and member identifiers, timing, and approximate message sizes. Relay storage and logs depend on its operator's configuration. Collaborators can retain copies they already received. [How Secure links work](docs/self-hosting.md#how-it-is-secured).
- **AI.** If you configure an AI server or provider, Papyr sends your prompt and any relevant notes or excerpts used by that action to the service you chose. A model server you run on your own device can process those requests there. External services handle requests under their own privacy terms.
- **Optional hosted features.** Builds configured for hosted accounts or sync may send account details and data you choose to sync to the configured service. Google sign-in requests profile and email information and file-specific Google Drive access. The default self-hosted edition uses local storage and works without a Google account. The operator of a hosted deployment can explain its retention and sharing practices. [Google privacy policy](https://policies.google.com/privacy).

## Export, deletion, and privacy questions

You can export your workspace from **Settings → Export Workspace**. To remove a self-hosted web workspace from a browser, clear that site's browser data. On desktop, close Papyr and remove its [app data folder](README.md#desktop-releases). Uninstalling the application leaves that folder in place. Copies held by collaborators, AI providers, or service operators are managed separately.

For privacy questions or requests, use the contact details on [Jan Dexter's website](https://jandexter.me/). Report security vulnerabilities through [private security reporting](SECURITY.md#reporting-a-vulnerability).
