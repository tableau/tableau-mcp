# Resources/

This folder holds context docs for AI agents (and people) that build or change this Tableau data
app. It ships inside the packaged `.twbx` next to the `.twb` and `Packages/`, so it travels with the
workbook through publish and download. None of it is part of the app's runtime.

Before you modify this app, read every file in this folder and in `Agent/`. If this README is the
only file here and `Agent/BusinessPreferences.md` has no preferences, nobody has written docs for
the app yet.

## Rules

- **Never put secrets here.** No tokens, passwords, API keys, credentials, or personal data. Anyone
  who can download the workbook can read this folder.
- Never put these docs under `Packages/<id>/content/`. That folder is the extension's web root and
  is served to the browser.
- When repackaging the `.twbx`, include this folder.
