import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PDFDict, PDFDocument, PDFHeader, PDFHexString, PDFName, PDFString } from '@cantoo/pdf-lib'
import { checkPdfx } from './dist/check.js'

// Stub streams exercise dictionary lookups without embedding a real font or character map.
function fontResource(context, { subtype, streamMap = false, unicode = true }) {
  const stub = () => context.register(context.stream('fixture'))
  const fontFile = subtype === 'CIDFontType0' ? 'FontFile3' : 'FontFile2'
  return context.obj({
    Type: 'Font', Subtype: 'Type0', BaseFont: 'ABCDEF+Fixture',
    ...(unicode ? { ToUnicode: stub() } : {}),
    DescendantFonts: [{
      Type: 'Font', Subtype: subtype, FontDescriptor: { [fontFile]: stub() },
      ...(streamMap ? { CIDToGIDMap: stub() } : {}),
    }],
  })
}

const markers = [
  '<pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion>',
  '<xmpMM:DocumentID>1</xmpMM:DocumentID>',
  '<xmpMM:InstanceID>1</xmpMM:InstanceID>',
  '<xmpMM:VersionID>1</xmpMM:VersionID>',
  '<xmpMM:RenditionClass>default</xmpMM:RenditionClass>',
  '<pdf:Trapped>False</pdf:Trapped>',
]

// Keep every marker intact while varying the raw title bytes independently.
function titlePacket(title) {
  return Buffer.concat([
    Buffer.from('<?xpacket begin="\uFEFF"?>\r\n' + markers.join('\n') + '\t<dc:title>'),
    Buffer.from(title),
    Buffer.from('</dc:title>\n<?xpacket end="w"?>'),
  ])
}

// Synthetic container for these structural checks only. The profile stream is a stub.
async function fixture({
  withFindings = false, opening = false, font, metadata = Buffer.from(markers.join('')),
  compressMetadata = false, pageBytes,
} = {}) {
  const pdf = await PDFDocument.create()
  const { context } = pdf
  context.header = PDFHeader.forVersion(1, 6)
  pdf.setTitle('Structural fixture')
  pdf.setProducer('CLI test')
  pdf.setCreationDate(new Date(0))
  pdf.setModificationDate(new Date(0))
  context.lookup(context.trailerInfo.Info, PDFDict).set(PDFName.of('Trapped'), PDFName.of('False'))
  const id = PDFHexString.of('00'.repeat(16))
  context.trailerInfo.ID = context.obj([id, id])
  pdf.catalog.set(PDFName.of('OutputIntents'), context.obj([{
    S: 'GTS_PDFX', OutputConditionIdentifier: PDFString.of('FOGRA39'),
    DestOutputProfile: context.register(context.stream('fixture', { N: 4 })),
  }]))
  const attributes = { Type: 'Metadata', Subtype: 'XML' }
  const packet = compressMetadata ? context.flateStream(metadata, attributes) : context.stream(metadata, attributes)
  pdf.catalog.set(PDFName.of('Metadata'), context.register(packet))
  const page = pdf.addPage([100, 100])
  if (pageBytes) page.node.set(PDFName.of('Contents'), context.register(context.flateStream(pageBytes)))
  page.setBleedBox(1, 1, 98, 98)
  page.setTrimBox(2, 2, 96, 96)
  page.node.set(PDFName.of('Group'), context.obj({ S: 'Transparency', CS: 'DeviceCMYK' }))
  if (font) page.node.set(PDFName.of('Resources'), context.obj({ Font: { F1: fontResource(context, font) } }))
  if (opening) pdf.catalog.set(PDFName.of('OpenAction'), context.obj([page.ref, 'Fit']))
  if (withFindings) {
    page.setArtBox(2, 2, 96, 96)
    page.setTrimBox(0, 0, 100, 100)
    page.node.set(PDFName.of('Contents'), context.register(context.flateStream('1 0 0 rg')))
    pdf.catalog.set(PDFName.of('AA'), context.obj({}))
  }
  return pdf.save({ useObjectStreams: false })
}

function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'pdfx4-check-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  const bin = join(import.meta.dirname, manifest.bin['pdfx4-check'])
  assert.ok(readFileSync(bin, 'utf8').startsWith('#!/usr/bin/env node'))
  function run(status, ...args) {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 15_000 })
    assert.equal(result.status, status, result.error?.message ?? result.stderr + result.stdout)
    return result.stdout
  }
  return { cwd, run }
}

test('reads the file unchanged and reports the expected output identifier', async t => {
  const { cwd, run } = workspace(t)
  const file = 'sample brochure.pdf'
  const original = Buffer.from(await fixture())
  writeFileSync(join(cwd, file), original)
  assert.match(run(0, file), /PASS .*FOGRA39/)
  assert.deepEqual(JSON.parse(run(0, '--json', file)), { file, intent: 'FOGRA39', ok: true, findings: [] })
  const mismatch = JSON.parse(run(1, '--intent', 'FOGRA51', file, '--json'))
  assert.equal(mismatch.ok, false)
  assert.deepEqual(mismatch.findings.map(f => f.ruleId), ['pdfx.outputIntent'])
  assert.deepEqual(readFileSync(join(cwd, file)), original)
})

test('accepts UTF-8 titles and XML whitespace in raw and compressed metadata', async t => {
  const { cwd, run } = workspace(t)
  for (const compressMetadata of [false, true]) {
    const metadata = titlePacket('Édition — 版画 🌐\t\r\nVol. 2')
    writeFileSync(join(cwd, 'title.pdf'), await fixture({ metadata, compressMetadata }))
    assert.deepEqual(JSON.parse(run(0, '--json', 'title.pdf')).findings, [])
  }
})

test('reports malformed UTF-8 and forbidden XML characters as metadata findings', async t => {
  const { cwd, run } = workspace(t)
  for (const [title, compressMetadata, message] of [
    [Buffer.from([0xc3, 0x28]), false, /UTF-8/],
    [Buffer.from([0xff]), true, /UTF-8/],
    ['A\u0000B', false, /XML 1\.0/],
    ['A\u001bB', true, /XML 1\.0/],
  ]) {
    writeFileSync(join(cwd, 'bad-title.pdf'), await fixture({ metadata: titlePacket(title), compressMetadata }))
    const result = JSON.parse(run(1, '--json', 'bad-title.pdf'))
    assert.equal(result.ok, false)
    assert.deepEqual(result.findings.map(f => f.ruleId), ['pdfx.xmpMetadata'])
    assert.match(result.findings[0].message, message)
  }
})

test('checks XML character boundaries, UTF-8 sequences and each required marker independently', async () => {
  const check = async metadata => checkPdfx(await fixture({ metadata }), { intent: { identifier: 'FOGRA39' } })
  for (const point of [0x08, 0x0b, 0x0c, 0x0e, 0x1f, 0xfffe, 0xffff]) {
    const findings = await check(titlePacket(String.fromCodePoint(point)))
    assert.deepEqual(findings.map(f => f.ruleId), ['pdfx.xmpMetadata'])
    assert.match(findings[0].message, /XML 1\.0/)
  }
  for (const bytes of [[0x80], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80]]) {
    const findings = await check(titlePacket(Buffer.from(bytes)))
    assert.deepEqual(findings.map(f => f.ruleId), ['pdfx.xmpMetadata'])
    assert.match(findings[0].message, /UTF-8/)
  }
  for (const omitted of markers) {
    const findings = await check(Buffer.from(markers.filter(marker => marker !== omitted).join('')))
    assert.deepEqual(findings.map(f => f.ruleId), ['pdfx.xmpMetadata'])
    assert.match(findings[0].message, /markers/)
  }
})

test('keeps arbitrary bytes in page content separate from metadata validation', async () => {
  const pageBytes = Buffer.concat([Buffer.from([0x25, 0xff, 0x01, 0x0a]), Buffer.from('1 0 0 rg\n')])
  const findings = await checkPdfx(await fixture({ pageBytes }), { intent: { identifier: 'FOGRA39' } })
  assert.deepEqual(findings.map(f => f.ruleId), ['pdfx.noDeviceRgb'])
})

test('reports independent findings in the same file', async t => {
  const { cwd, run } = workspace(t)
  writeFileSync(join(cwd, 'sample.pdf'), await fixture({ withFindings: true }))
  const result = JSON.parse(run(1, '--json', 'sample.pdf'))
  assert.equal(result.ok, false)
  assert.deepEqual(result.findings.map(f => f.ruleId).sort(), [
    'pdfx.catalogActions', 'pdfx.noArtBox', 'pdfx.noDeviceRgb', 'pdfx.pageBoxes',
  ])
  for (const finding of result.findings) {
    assert.equal(finding.severity, 'error')
    assert.ok(finding.message)
  }
})

test('reports an opening destination as a catalog finding even without JavaScript', async t => {
  const { cwd, run } = workspace(t)
  writeFileSync(join(cwd, 'opening.pdf'), await fixture({ opening: true }))
  const result = JSON.parse(run(1, '--json', 'opening.pdf'))
  assert.deepEqual(result.findings.map(f => f.ruleId), ['pdfx.catalogActions'])
})

test('checks Type 0 Unicode entries independently of CID-to-glyph maps', async t => {
  const { cwd, run } = workspace(t)
  for (const font of [{ subtype: 'CIDFontType0' }, { subtype: 'CIDFontType2', streamMap: true }]) {
    writeFileSync(join(cwd, 'type0.pdf'), await fixture({ font }))
    assert.deepEqual(JSON.parse(run(0, '--json', 'type0.pdf')).findings, [])
  }
  const font = { subtype: 'CIDFontType0', unicode: false }
  writeFileSync(join(cwd, 'missing-unicode.pdf'), await fixture({ font }))
  const result = JSON.parse(run(1, '--json', 'missing-unicode.pdf'))
  assert.deepEqual(result.findings.map(f => f.ruleId), ['pdfx.fontsUnicode'])
})

test('returns a stable inspection error for malformed and encrypted files', async t => {
  const { cwd, run } = workspace(t)
  writeFileSync(join(cwd, 'malformed.pdf'), 'No PDF header')
  const encrypted = await PDFDocument.create()
  encrypted.addPage([100, 100])
  encrypted.encrypt({ userPassword: randomUUID().slice(0, 24) })
  writeFileSync(join(cwd, 'encrypted.pdf'), await encrypted.save({ useObjectStreams: false }))
  for (const file of ['malformed.pdf', 'encrypted.pdf']) {
    assert.deepEqual(JSON.parse(run(2, '--json', file)), {
      ok: false,
      error: { code: 'pdf', message: 'Could not inspect this PDF. Check that the file is readable and unencrypted.' },
    })
  }
})

test('distinguishes unreadable input and invalid arguments', t => {
  const { run } = workspace(t)
  const file = 'missing.pdf'
  assert.equal(JSON.parse(run(2, '--json', file)).error.code, 'input')
  assert.equal(JSON.parse(run(2, '--json', '.')).error.code, 'input')
  assert.equal(JSON.parse(run(2, '--json', '--intent', '  ', file)).error.code, 'usage')
  assert.equal(JSON.parse(run(2, '--json', '--intent', 'A', '--intent', 'B', file)).error.code, 'usage')
  assert.equal(JSON.parse(run(2, '--json', '--unknown', file)).error.code, 'usage')
  assert.match(run(0, '--help'), /Usage: pdfx4-check/)
})
