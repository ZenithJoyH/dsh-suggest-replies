/**
 * Static Loader config schema for the Settings UI.
 *
 * A plugin mounted from a profile symlink cannot import @deepseek-ai/* by bare
 * specifier, so the schema is built with the host's own schemastery instance
 * anchored inside the DSH install. When that anchor is unavailable (tests,
 * headless hosts) `Config` stays undefined and the plugin keeps its defaults.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'

function buildConfig() {
  const installDir = process.env.DSH_INSTALL_DIR
  if (typeof installDir !== 'string' || installDir === '') return undefined
  try {
    const requireFromHost = createRequire(join(installDir, 'package.json'))
    const z = requireFromHost('@deepseek-ai/schemastery')
    if (z === undefined || typeof z.object !== 'function') return undefined
    const vol = (schema) => (typeof schema.volatile === 'function' ? schema.volatile() : schema)
    return z.object({
      enabled: vol(z.boolean().default(true).description(
        'Show model-written suggested replies. Off disables the feature and its model calls entirely.',
      )),
      provider: vol(z.string().description(
        'Optional model route for suggestions. Pair with model; empty uses the Host default selection.',
      )),
      model: vol(z.string().description(
        'Optional model id for suggestions. Pair with provider.',
      )),
      maxOutputTokens: vol(z.number().step(1).min(16).default(900).description(
        'Output-token cap for one suggestion request; too small truncates the JSON array.',
      )),
      timeoutMs: vol(z.number().step(1).min(1000).default(75000).description(
        'End-to-end deadline for one suggestion request, in milliseconds.',
      )),
      minAnswerChars: vol(z.number().step(1).min(1).default(24).description(
        'Answers shorter than this are not worth a model call.',
      )),
      maxAnswerChars: vol(z.number().step(1).min(200).default(6000).description(
        'Characters of the answer sent to the model (head and tail are kept).',
      )),
      temperature: vol(z.number().step(0.1).min(0).max(1.5).default(0.3).description(
        'Sampling temperature for suggestion requests.',
      )),
      cacheSize: vol(z.number().step(1).min(1).default(100).description(
        'How many answer-keyed suggestion results the Host keeps.',
      )),
    })
  } catch {
    return undefined
  }
}

/** Loader-projected schema for Settings → Plugins; undefined when unavailable. */
export const Config = buildConfig()
