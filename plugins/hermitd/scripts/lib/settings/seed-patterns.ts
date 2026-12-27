import path from 'node:path';
import { readJson } from '../cli';

/**
 * Did setup seed hermitd's rules in these settings? A lab may write one or two of them itself in the same words. Every
 * release seeded at least 12 of today's deny rules, so 10 of them mean setup did.
 */
export function setupSeeded(settings: any, seededDeny: string[]): boolean {
  const deny = settings?.permissions?.deny;
  return Array.isArray(deny) && seededDeny.filter(rule => deny.includes(rule)).length >= 10;
}

export function readSeedPatterns(pluginRoot: string): { deny: string[]; ask: string[]; hardened: string[] } {
  const patterns = readJson(path.join(pluginRoot, 'state-templates', 'deny-patterns.json'));
  return {
    deny: Array.isArray(patterns?.deny) ? patterns.deny : [],
    ask: Array.isArray(patterns?.ask) ? patterns.ask : [],
    // Refusals for the Hardened profile alone: host commands and the agent's own files, where settings-gate.ts checks who asks.
    hardened: Array.isArray(patterns?.hardened) ? patterns.hardened : [],
  };
}
