import path from 'node:path';
import { readJson } from '../cli';

export function readSeedPatterns(pluginRoot: string): { deny: string[]; ask: string[]; hardened: string[] } {
  const patterns = readJson(path.join(pluginRoot, 'state-templates', 'deny-patterns.json'));
  return {
    deny: Array.isArray(patterns?.deny) ? patterns.deny : [],
    ask: Array.isArray(patterns?.ask) ? patterns.ask : [],
    // Refusals for the Hardened profile alone: the agent's own files and commands, where settings-gate.ts checks who asks.
    hardened: Array.isArray(patterns?.hardened) ? patterns.hardened : [],
  };
}
