#!/usr/bin/env node
// Prints a new random agent key (give it to the agent, once) and the SHA-256 to put in the registry.
import { randomBytes, createHash } from 'node:crypto';
const key = randomBytes(32).toString('base64url');
process.stdout.write(`APK_FACTORY_AGENT_KEY=${key}\nkeySha256=${createHash('sha256').update(key).digest('hex')}\n`);
