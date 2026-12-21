#!/usr/bin/env node
import { readFile, stat } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { checkPdfx } from './check.js'

const usage = 'Usage: pdfx4-check [--json] [--intent IDENTIFIER] FILE.pdf'
const defaultIntent = 'FOGRA39'

function argumentsOf(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      json: { type: 'boolean' },
      intent: { type: 'string', multiple: true },
    },
  })
  const file = positionals[0]
  const intent = values.intent?.[0] ?? defaultIntent
  if (!file || positionals.length !== 1 || (values.intent?.length ?? 0) > 1 || !intent.trim() || intent.length > 200) {
    throw new Error(usage)
  }
  return { file, intent, json: values.json }
}

async function main(args: string[]): Promise<number> {
  const json = args.includes('--json')
  const error = (code: string, message: string): number => {
    if (json) console.log(JSON.stringify({ ok: false, error: { code, message } }))
    else console.error(message)
    return 2
  }
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage + '\nExpected OutputConditionIdentifier defaults to ' + defaultIntent +
      '.\nPASS covers the selected structural checks only. Confirm print readiness with your printer.')
    return 0
  }
  let options
  try {
    options = argumentsOf(args)
  } catch {
    return error('usage', usage)
  }
  const { file, intent } = options
  let bytes
  try {
    if (!(await stat(file)).isFile()) return error('input', 'Expected a regular PDF file.')
    bytes = await readFile(file)
  } catch {
    return error('input', 'Cannot read ' + file)
  }

  try {
    const findings = await checkPdfx(bytes, { intent: { identifier: intent } })
    const ok = findings.length === 0
    if (options.json) console.log(JSON.stringify({ file, intent, ok, findings }))
    else {
      console.log((ok ? 'PASS' : 'FAIL') + ' ' + file + ' (' + intent + ')')
      for (const { ruleId, message } of findings) console.log(ruleId + '  ' + message)
    }
    return ok ? 0 : 1
  } catch {
    return error('pdf', 'Could not inspect this PDF. Check that the file is readable and unencrypted.')
  }
}

void main(process.argv.slice(2)).then(code => { process.exitCode = code })
