#!/usr/bin/env node
// AgentMemory engine log writer (added by Vex fix 2026-11-19, P0-1).
// Reads engine stdout/stderr on stdin, appends to ~/.agentmemory/engine.log.
// Rotation: daily + 10 MB hard cap (checked per chunk, bounds runaway loops);
// retention: 7 days, max 12 rotated files. Rotated name: engine-<ISOts>.log.
import { appendFileSync, existsSync, renameSync, statSync, readdirSync, unlinkSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const DIR = join(homedir(), ".agentmemory");
const CURRENT = join(DIR, "engine.log");
const MAX_BYTES = 10 * 1024 * 1024;
const KEEP_DAYS = 7;
const MAX_ROTATED = 12;
try { mkdirSync(DIR, { recursive: true }); } catch {}

let day = new Date().toISOString().slice(0, 10);
let size = 0;
try { size = existsSync(CURRENT) ? statSync(CURRENT).size : 0; } catch {}

function prune() {
  try {
    const cutoff = Date.now() - KEEP_DAYS * 86400000;
    let files = readdirSync(DIR).filter((f) => /^engine-.*\.log$/.test(f)).sort();
    for (const f of files) {
      const p = join(DIR, f);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch {}
    }
    files = readdirSync(DIR).filter((f) => /^engine-.*\.log$/.test(f)).sort();
    while (files.length > MAX_ROTATED) {
      const f = files.shift();
      try { unlinkSync(join(DIR, f)); } catch { break; }
    }
  } catch {}
}
function rotate() {
  try {
    if (existsSync(CURRENT) && statSync(CURRENT).size > 0) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      renameSync(CURRENT, join(DIR, `engine-${stamp}.log`));
    }
  } catch {}
  size = 0;
  prune();
}
process.stdin.on("data", (chunk) => {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) { day = today; rotate(); }
  if (size + chunk.length > MAX_BYTES) rotate();
  try { appendFileSync(CURRENT, chunk); size += chunk.length; } catch {}
});
process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
