#!/usr/bin/env bun
import fs from 'node:fs';
import path from 'node:path';
import { emitJson, exitError } from './lib/cli';
import { homeChatKey } from './lib/home-chat';
import { sanitizeLanguage } from './lib/operator-language';

type Json = any;

if (import.meta.main) {
  const hermitDir = process.argv[2] || '.hermit';
  const configPath = path.join(hermitDir, 'config.json');

  let config: Json;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e: any) {
    exitError(`config_read_failed:${e.message}`);
  }

  const home = homeChatKey(config);
  if (home) {
    const at = home.indexOf(':');
    const result = { id: home.slice(0, at), chat_id: home.slice(at + 1) };
    // Surface the operator's language so channel-composing skills (the model
    // path) reply in it. Additive + sanitized; omitted when null/invalid.
    const language = sanitizeLanguage(config.language);
    emitJson(language ? { ...result, language } : result);
  } else {
    emitJson({ status: 'none', reason: 'no_reachable_channel' });
  }
}
