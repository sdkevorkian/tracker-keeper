# Backups are a zip of JSON and binary files, written and read with fflate

A backup is one zip file: `backup.json` holds every chart and project without their cells and progress, which sit beside it as binary files (2 bytes per cell, little-endian, and 1 byte of progress per cell), with the source PDFs stored uncompressed when the stitcher includes them. The layout is defined next to `BACKUP_FORMAT_VERSION` in `app/src/workspace/backup.ts`. Charts are always included, not only progress, because progress is kept per cell of the corrected chart: re-importing the PDF would lose corrections and misplace progress.

The zip is written and read with [fflate](https://github.com/101arrowz/fflate) (MIT, no dependencies). A backup file is as untrusted as a PDF, so reading one checks the declared sizes and number of files before unpacking anything. fflate inflates each file into a buffer of exactly the size it declares and never grows it, so capping declared sizes caps memory. Only the file names the format version defines are unpacked, and every record is rebuilt from checked fields before anything is replaced.

Anything a later version adds (adjustments, substitutions) needs a new format version. An older app then refuses the backup instead of restoring only part of it, and each version reads every earlier one.

## Considered Options

- **A hand-written zip reader on `DecompressionStream`**: no dependency, but a zip parser for untrusted input is easy to get wrong.
- **One JSON file, with cells and PDFs as base64**: simplest, but a third larger, and a whole library of PDFs would have to sit in one string while it's parsed.
- **JSZip**: also permissive and widely used, but several times larger. fflate's `filter` sees each file's declared size before unpacking it, which keeps the size checks simple.
