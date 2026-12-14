# Personal Agent

A local-first Windows maintenance and diagnostics assistant built with Node.js and Windows Forms.

**Version:** 4.4.0 development candidate (upstream checkpoint `becf0d2`). This is a public development snapshot, not an official stable release.

## Features

- Smart diagnostics: CPU, physical RAM and process information.
- Storage analysis: inspect selected local drives or directories, with bounded scans and partial-result reporting.
- Safe cleaner: preview eligible old temporary files and explicitly confirm the selected files before permanent deletion.
- PC optimizer: inspect applications and request graceful closure of selected eligible applications.
- Local memory and tasks; optional local AI integration and repository inspection tools.

## Getting started

Requirements: Windows with Windows PowerShell and Node.js 22 or later. Extract the source into a new local folder. Open Command Prompt in that folder and launch:

```cmd
Open-Personal-Agent.cmd
```

The default backend is offline. Ollama integration is optional; model weights are not included. See [model configuration](models/README.md).

## Safety and limitations

Use the preview before cleanup. Eligible cleanup is limited to old `.tmp` and `.temp` files in the current user's LocalAppData Temp directory on local NTFS, subject to additional safety checks. Locked, linked, or insufficiently verified files are skipped. The tool does not promise a particular amount of freed space or a performance increase. Save your work before closing applications. Manual acceptance of this checkpoint covered six UI scenarios, not actual deletion; guarded Windows fixtures were used for deletion validation according to the development report. True file symlinks and a separate Windows profile remain unverified. An intermittent memory write-lock rejection remains unresolved.

## Development

```cmd
npm test
```

The test and benchmark sources are included. Windows-specific tests require a suitable Windows host. The publication-review snapshot has not yet been revalidated on Windows. Internal evidence, development logs, private research, and development tooling have been intentionally excluded; some historical documentation references may not resolve.

## Privacy

Personal memory, tasks, credentials, downloaded projects and model weights should remain local. Do not commit these files.

## License

MIT. See [LICENSE](LICENSE).
