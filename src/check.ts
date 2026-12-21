/** Selected structural checks for a CMYK PDF/X-4 export workflow. */
import { TextDecoder } from 'node:util'
import { inflateSync } from 'node:zlib'
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFStream,
  PDFString,
  type PDFContext,
} from '@cantoo/pdf-lib'

export const PDFX_RULES = [
  'pdfx.headerVersion',
  'pdfx.trailerId',
  'pdfx.outputIntent',
  'pdfx.xmpMetadata',
  'pdfx.infoSync',
  'pdfx.pageBoxes',
  'pdfx.noArtBox',
  'pdfx.transparencyGroup',
  'pdfx.fontsEmbedded',
  'pdfx.fontsSubsetPrefix',
  'pdfx.fontsUnicode',
  'pdfx.noDeviceRgb',
  'pdfx.noRasterFallback',
  'pdfx.catalogActions',
] as const

export type PdfxRuleId = (typeof PDFX_RULES)[number]

interface Finding {
  readonly ruleId: PdfxRuleId
  readonly severity: 'error'
  readonly message: string
}

interface CheckProfile {
  readonly intent: { readonly identifier: string }
}

function err(ruleId: PdfxRuleId, message: string): Finding {
  return { ruleId, severity: 'error', message }
}

function decodedBytes(stream: PDFRawStream): Uint8Array {
  const filter = stream.dict.get(PDFName.of('Filter'))
  const raw = stream.contents
  const isFlate = filter instanceof PDFName && filter.asString() === '/FlateDecode'
  return isFlate ? inflateSync(raw) : raw
}

// Page streams can contain binary data. Preserve the one-byte mapping for operator scans.
function decodeStreamText(stream: PDFStream): string {
  if (!(stream instanceof PDFRawStream)) return ''
  return Buffer.from(decodedBytes(stream)).toString('latin1')
}

function readBox(dict: PDFDict, key: string): [number, number, number, number] | null {
  const arr = dict.lookupMaybe(PDFName.of(key), PDFArray)
  if (!arr || arr.size() !== 4) return null
  const nums: number[] = []
  for (let i = 0; i < 4; i++) {
    const val = arr.lookup(i)
    if (!(val instanceof PDFNumber)) return null
    nums.push(val.asNumber())
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

function boxContains(outer: readonly [number, number, number, number], inner: readonly [number, number, number, number]): boolean {
  const eps = 0.05
  return inner[0] >= outer[0] - eps
    && inner[1] >= outer[1] - eps
    && inner[2] <= outer[2] + eps
    && inner[3] <= outer[3] + eps
}

function checkHeaderAndTrailer(bytes: Uint8Array, pdf: PDFDocument, out: Finding[]): void {
  const head = Buffer.from(bytes.subarray(0, 32)).toString('latin1')
  const hasHighBit = bytes.subarray(0, 32).some(b => b >= 0x80)
  if (!head.startsWith('%PDF-1.6') || !hasHighBit) {
    out.push(err('pdfx.headerVersion', 'Expected a %PDF-1.6 header and a high-bit byte in the first 32 bytes'))
  }
  const id = pdf.context.trailerInfo.ID
  const idArr = id instanceof PDFArray ? id : undefined
  if (!idArr || idArr.size() !== 2) {
    out.push(err('pdfx.trailerId', 'Expected a trailer /ID array with two entries'))
  }
}

function checkOutputIntent(pdf: PDFDocument, profile: CheckProfile, out: Finding[]): void {
  const intents = pdf.catalog.lookupMaybe(PDFName.of('OutputIntents'), PDFArray)
  if (!intents || intents.size() === 0) {
    out.push(err('pdfx.outputIntent', 'No output intent found'))
    return
  }
  const intent = intents.lookupMaybe(0, PDFDict)
  const subtype = intent?.get(PDFName.of('S'))
  const dest = intent?.lookupMaybe(PDFName.of('DestOutputProfile'), PDFStream)
  const nVal = dest?.dict.lookupMaybe(PDFName.of('N'), PDFNumber)?.asNumber()
  const condId = intent?.lookupMaybe(PDFName.of('OutputConditionIdentifier'), PDFString)?.decodeText()
  if (!(subtype instanceof PDFName) || subtype.asString() !== '/GTS_PDFX' || !dest || nVal !== 4) {
    out.push(err('pdfx.outputIntent', 'Expected /S /GTS_PDFX and a /DestOutputProfile stream declaring /N 4 in the first output intent'))
  } else if (condId !== profile.intent.identifier) {
    out.push(err('pdfx.outputIntent', `OutputConditionIdentifier "${condId ?? ''}" does not match profile "${profile.intent.identifier}"`))
  }
}

function checkXmp(stream: PDFStream | undefined, out: Finding[]): void {
  if (!(stream instanceof PDFRawStream)) {
    out.push(err('pdfx.xmpMetadata', 'Expected a catalog metadata stream'))
    return
  }
  // Keep decompression failures distinct from text encoding findings.
  const bytes = decodedBytes(stream)
  let xmp: string
  try {
    xmp = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    out.push(err('pdfx.xmpMetadata', 'The metadata stream contains invalid UTF-8'))
    return
  }
  // Fatal UTF-8 decoding excludes surrogates. XML 1.0 permits tab, LF and CR among C0 controls.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/u.test(xmp)) {
    out.push(err('pdfx.xmpMetadata', 'The metadata stream contains a character forbidden by XML 1.0'))
    return
  }
  const requiredXmp = [
    '<pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion>',
    '<xmpMM:DocumentID>',
    '<xmpMM:InstanceID>',
    '<xmpMM:VersionID>',
    '<xmpMM:RenditionClass>default</xmpMM:RenditionClass>',
    '<pdf:Trapped>False</pdf:Trapped>',
  ]
  if (requiredXmp.some(marker => !xmp.includes(marker))) {
    out.push(err('pdfx.xmpMetadata', 'The metadata stream lacks one or more expected pdfxid, xmpMM or pdf:Trapped markers'))
  }
}

function checkMetadataAndInfo(pdf: PDFDocument, out: Finding[]): void {
  checkXmp(pdf.catalog.lookupMaybe(PDFName.of('Metadata'), PDFStream), out)

  const info = pdf.context.trailerInfo.Info
    ? pdf.context.lookupMaybe(pdf.context.trailerInfo.Info, PDFDict)
    : undefined
  const trapped = info?.get(PDFName.of('Trapped'))
  const hasTrappedFalse = trapped instanceof PDFName && trapped.asString() === '/False'
  const hasCoreInfo = Boolean(info?.get(PDFName.of('Title')) && info?.get(PDFName.of('Producer')) && info?.get(PDFName.of('CreationDate')) && info?.get(PDFName.of('ModDate')))
  if (!hasTrappedFalse || !hasCoreInfo) {
    out.push(err('pdfx.infoSync', 'Expected /Trapped /False and Title, Producer, CreationDate and ModDate entries in the Info dictionary'))
  }
}

function hasFontProgram(descriptor: PDFDict | undefined): boolean {
  if (!descriptor) return false
  return Boolean(descriptor.get(PDFName.of('FontFile')) || descriptor.get(PDFName.of('FontFile2')) || descriptor.get(PDFName.of('FontFile3')))
}

function checkFontPrefix(baseName: string, seenPrefixes: Set<string>, out: Finding[]): void {
  const prefixMatch = /^([A-Z]{6})\+/.exec(baseName)
  if (!prefixMatch) {
    out.push(err('pdfx.fontsSubsetPrefix', `font "${baseName}" lacks a 6-uppercase-letter subset prefix`))
  } else if (seenPrefixes.has(prefixMatch[1]!)) {
    out.push(err('pdfx.fontsSubsetPrefix', `duplicate subset prefix "${prefixMatch[1]}" across distinct fonts`))
  } else {
    seenPrefixes.add(prefixMatch[1]!)
  }
}

function checkOneFont(font: PDFDict, seenPrefixes: Set<string>, out: Finding[]): void {
  const baseFont = font.get(PDFName.of('BaseFont'))
  const baseName = baseFont instanceof PDFName ? baseFont.decodeText() : ''
  checkFontPrefix(baseName, seenPrefixes, out)

  const subtype = font.get(PDFName.of('Subtype'))
  if (subtype instanceof PDFName && subtype.asString() === '/Type0') {
    if (!font.get(PDFName.of('ToUnicode'))) {
      out.push(err('pdfx.fontsUnicode', `Type0 font "${baseName}" is missing /ToUnicode`))
    }
    const cidFont = font.lookupMaybe(PDFName.of('DescendantFonts'), PDFArray)?.lookupMaybe(0, PDFDict)
    if (!hasFontProgram(cidFont?.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict))) {
      out.push(err('pdfx.fontsEmbedded', `font "${baseName}" is not embedded`))
    }
    return
  }
  if (!hasFontProgram(font.lookupMaybe(PDFName.of('FontDescriptor'), PDFDict))) {
    out.push(err('pdfx.fontsEmbedded', `font "${baseName}" is not embedded`))
  }
}

function checkPageFonts(context: PDFContext, resources: PDFDict | undefined, out: Finding[]): void {
  const fontsDict = resources?.lookupMaybe(PDFName.of('Font'), PDFDict)
  if (!fontsDict) return
  const seenPrefixes = new Set<string>()
  for (const [, rawRef] of fontsDict.entries()) {
    const font = context.lookupMaybe(rawRef, PDFDict)
    if (font) checkOneFont(font, seenPrefixes, out)
  }
}

function checkNoDeviceRgbInPage(resources: PDFDict | undefined, streamText: string, out: Finding[]): void {
  const csDict = resources?.lookupMaybe(PDFName.of('ColorSpace'), PDFDict)
  const shDict = resources?.lookupMaybe(PDFName.of('Shading'), PDFDict)
  const rgbInCs = csDict ? csDict.toString().includes('/DeviceRGB') : false
  const rgbInSh = shDict ? shDict.toString().includes('/DeviceRGB') : false
  const rgbOps = /(?:^|\s)[\d.-]+\s+[\d.-]+\s+[\d.-]+\s+(?:rg|RG)(?:\s|$)/.test(streamText)
  if (rgbInCs || rgbInSh || rgbOps) {
    out.push(err('pdfx.noDeviceRgb', 'Found a DeviceRGB colour space or an rg/RG operator in CMYK output'))
  }
}

function collectSmaskRefs(context: PDFContext, xObjs: PDFDict): Set<string> {
  const refs = new Set<string>()
  for (const [, rawRef] of xObjs.entries()) {
    const smask = context.lookupMaybe(rawRef, PDFStream)?.dict.get(PDFName.of('SMask'))
    if (smask) refs.add(smask.toString())
  }
  return refs
}

function checkImageXObject(objName: string, xObj: PDFStream, streamText: string, out: Finding[]): void {
  const cs = xObj.dict.get(PDFName.of('ColorSpace'))
  if (cs instanceof PDFName && cs.asString() === '/DeviceRGB') {
    out.push(err('pdfx.noDeviceRgb', `Image XObject /${objName} uses /DeviceRGB in CMYK PDF/X-4 output`))
  }
  const literalName = objName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const isDrawn = new RegExp(`/${literalName}\\s+Do\\b`).test(streamText)
  if (isDrawn && !/^Im\d+$/.test(objName)) {
    out.push(err('pdfx.noRasterFallback', `Drawn image /${objName} does not follow the expected Im + digits naming convention`))
  }
}

function checkPageContentAndXObjects(
  context: PDFContext,
  pageDict: PDFDict,
  resources: PDFDict | undefined,
  out: Finding[],
): void {
  const contents = pageDict.lookupMaybe(PDFName.of('Contents'), PDFStream)
  const streamText = contents ? decodeStreamText(contents) : ''
  checkNoDeviceRgbInPage(resources, streamText, out)

  const xObjs = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict)
  if (!xObjs) return
  const smaskRefs = collectSmaskRefs(context, xObjs)
  for (const [nameKey, rawRef] of xObjs.entries()) {
    if (smaskRefs.has(rawRef.toString())) continue
    const xObj = context.lookupMaybe(rawRef, PDFStream)
    const subtype = xObj?.dict.get(PDFName.of('Subtype'))
    if (!xObj || !(subtype instanceof PDFName) || subtype.asString() !== '/Image') continue
    checkImageXObject(nameKey.decodeText(), xObj, streamText, out)
  }
}

function checkPage(pdf: PDFDocument, pageDict: PDFDict, out: Finding[]): void {
  const media = readBox(pageDict, 'MediaBox')
  const bleed = readBox(pageDict, 'BleedBox')
  const trim = readBox(pageDict, 'TrimBox')
  if (!media || !bleed || !trim || !boxContains(media, bleed) || !boxContains(bleed, trim)) {
    out.push(err('pdfx.pageBoxes', 'page must define nested TrimBox <= BleedBox <= MediaBox'))
  }
  if (pageDict.get(PDFName.of('ArtBox'))) {
    out.push(err('pdfx.noArtBox', 'Found an ArtBox where this workflow expects only a TrimBox'))
  }

  const group = pageDict.lookupMaybe(PDFName.of('Group'), PDFDict)
  const gSub = group?.get(PDFName.of('S'))
  const gCs = group?.get(PDFName.of('CS'))
  if (!(gSub instanceof PDFName) || gSub.asString() !== '/Transparency' || !(gCs instanceof PDFName) || gCs.asString() !== '/DeviceCMYK') {
    out.push(err('pdfx.transparencyGroup', 'Expected a page transparency group with /S /Transparency /CS /DeviceCMYK'))
  }

  const resources = pageDict.lookupMaybe(PDFName.of('Resources'), PDFDict)
  checkPageFonts(pdf.context, resources, out)
  checkPageContentAndXObjects(pdf.context, pageDict, resources, out)
}

/** Return findings for the checks above. An empty list does not certify conformance. */
export async function checkPdfx(bytes: Uint8Array, profile: CheckProfile): Promise<readonly Finding[]> {
  const findings: Finding[] = []
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: false, throwOnInvalidObject: true })
  if (pdf.isEncrypted || pdf.context.trailerInfo.Encrypt) throw new Error('Encrypted PDF')

  if (pdf.catalog.get(PDFName.of('AA')) || pdf.catalog.get(PDFName.of('OpenAction'))) {
    findings.push(err('pdfx.catalogActions', 'Found an /AA or /OpenAction entry in the document catalog'))
  }

  checkHeaderAndTrailer(bytes, pdf, findings)
  checkOutputIntent(pdf, profile, findings)
  checkMetadataAndInfo(pdf, findings)

  for (const page of pdf.getPages()) {
    checkPage(pdf, page.node, findings)
  }
  return findings
}
