# pdfx4-check

Check a local CMYK print export against 14 structural rules for a PDF/X-4 workflow. A run reads one file, leaves it unchanged and writes findings to the terminal. The checker makes no network requests.

**A pass does not establish PDF/X-4 conformance.** For example, a profile stream can declare four channels and still contain invalid ICC data. Use your print provider’s preflight process before production.

[Guide and runnable example](https://docs.librettocms.com/developers/pdfx4-check) · [Guida ed esempio in italiano](https://docs.librettocms.com/it/developers/pdfx4-check)

## Install from npm

Use Node.js 22.13 or later.

```sh
npm install --save-dev pdfx4-check@0.1.1
npm exec -- pdfx4-check --json brochure.pdf
```

## Build and run from source

Use Node.js 22.13 or later and npm. From the directory containing `package-lock.json`, install the pinned dependencies and compile the command.

```sh
npm ci --ignore-scripts
npm run build
node dist/cli.js --help
node dist/cli.js brochure.pdf
node dist/cli.js --intent FOGRA51 "print proof.pdf"
node dist/cli.js --json brochure.pdf
```

Choose the exact `OutputConditionIdentifier` requested by the print provider. The default is `FOGRA39`. Changing `--intent` only changes the string comparison. No colour conversion or profile replacement takes place.

## Install your own build in another project

Run `npm pack` in the source directory to build the installable archive. Copy `pdfx4-check-0.1.1.tgz` into the project where you need it, then run these commands from that project.

```sh
npm install --save-dev ./pdfx4-check-0.1.1.tgz
npm exec -- pdfx4-check --json brochure.pdf
```

## Read the result

| Exit code | Meaning |
|---|---|
| 0 | All selected checks passed, or help was requested. |
| 1 | The checker completed its inspection and reported at least one structural finding. |
| 2 | Invalid arguments, unreadable input, an encrypted PDF, a parse failure or a structure the checker could not inspect. |

With `--json`, standard output contains a single JSON object. A completed check returns `file`, `intent`, `ok` and `findings`. Each finding has a `ruleId`, `severity` and `message`. Reports can include local paths and values taken from the document.

Exit 2 returns `ok: false` and an `error` object with `code` and `message`. Use `error.code` to distinguish invalid arguments (`usage`), a file that cannot be read (`input`) and a failed PDF inspection (`pdf`). Encrypted files and parse failures return the same response.

```json
{
  "ok": false,
  "error": {
    "code": "pdf",
    "message": "Could not inspect this PDF. Check that the file is readable and unencrypted."
  }
}
```

## What the checks cover

| Area | Conditions checked |
|---|---|
| Container | A PDF 1.6 header and a high-bit byte near the start, a two-entry trailer ID and no catalog `/AA` or `/OpenAction` entry. |
| Output intent | The first entry declares `GTS_PDFX`, a destination profile stream with `N 4`, and the requested identifier. |
| Metadata | UTF-8 decoding, XML 1.0 character checks, selected literal XMP markers and the presence of document information entries, including `Trapped /False`. |
| Page geometry | Explicit MediaBox, BleedBox and TrimBox entries nested within a 0.05-point tolerance, no ArtBox and a DeviceCMYK transparency group. |
| Fonts | Font program references, six-letter subset prefixes unique on the page and the presence of a `/ToUnicode` entry on Type 0 fonts. |
| Colour and images | Selected DeviceRGB references, RGB drawing operators and the names of drawn image objects. This workflow expects names such as `Im1` or `Im23`. |

This workflow expects UTF-8 in the catalog’s XMP metadata stream, either unfiltered or compressed with a single `/FlateDecode` filter. Malformed UTF-8 and literal characters forbidden by XML 1.0 trigger `pdfx.xmpMetadata` (exit 1), even when all expected markers are present. Tabs, line feeds and carriage returns are allowed. The checker looks for literal markers without parsing XML, resolving character references or validating namespaces. A pass cannot establish XML well-formedness or XMP conformance. Page drawing streams retain their byte-oriented checks.

CID-to-glyph mapping is outside the scope of these checks. The checker ignores `/CIDToGIDMap`. The entry applies only to Type 2 CIDFonts and can be a stream or a name. See [ISO 32000-1, Table 117](https://opensource.adobe.com/dc-acrobat-sdk-docs/pdfstandards/PDF32000_2008.pdf#page=278).

`pdfx.catalogActions` reports the presence of either catalog entry, even an opening destination with no script. The checker does not scan for JavaScript throughout a document.

Some exporters use different conventions. A different image name, for instance, can raise `pdfx.noRasterFallback` even for an intentional photograph. The checker cannot determine how an image was produced. It also cannot validate font programs, compare all metadata values, verify ICC contents or inspect every nested resource or action. Content checks expect a single unfiltered or Flate-compressed stream. Other encodings and stream arrays can lead to missed findings or an inspection error.

The command loads the file and expands compressed data in memory. Use trusted input and allow enough memory for the expanded document.

## Develop and package

```sh
npm test
npm pack --dry-run
```

The tests compile the CLI and create temporary files using `@cantoo/pdf-lib`. The fixtures use simplified metadata and stub streams for the profile, fonts and character maps. Their purpose is to exercise individual rules. Even the passing fixtures are unsuitable for printing or validating conformance. No external PDF, font or colour profile is required. The package ships the compiled CLI and checker. npm installs the parser separately.

## License

[MIT](LICENSE) © 2026 Innesti Digital.
