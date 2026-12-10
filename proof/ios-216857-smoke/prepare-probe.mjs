import { readFileSync, writeFileSync } from 'node:fs';
const [original, out] = process.argv.slice(2);
let s = readFileSync(original, 'utf8');
function replace(before, after) {
  if (s.split(before).length !== 2) throw new Error('Ambiguous startup probe insertion');
  s = s.replace(before, after);
}
replace('import { spawn, execFile }', 'import { openSync, closeSync, appendFileSync } from "node:fs";\nimport { spawn, execFile }');
replace('let child;', 'const eventFile = path.join(runnerTemp, "events.jsonl");\nconst event = (facts) => appendFileSync(eventFile, JSON.stringify(facts) + "\\n", { mode: 0o600 });\nlet child;');
replace('  child = spawn(process.execPath, ["openclaw.mjs", "gateway", "--bind", "loopback"], {\n    env, stdio: "ignore",\n  });', '  const outFD = openSync(path.join(runnerTemp, "child.stdout.private"), "wx", 0o600);\n  const errFD = openSync(path.join(runnerTemp, "child.stderr.private"), "wx", 0o600);\n  child = spawn(process.execPath, ["openclaw.mjs", "gateway", "--bind", "loopback"], {\n    env, stdio: ["ignore", outFD, errFD],\n  });\n  closeSync(outFD);\n  closeSync(errFD);\n  child.once("spawn", () => event({ kind: "spawn" }));\n  child.once("error", (err) => event({ kind: "child-error", code: err.code }));\n  child.once("exit", (code, signal) => event({ kind: "child-exit", code, signal }));');
replace('    }).catch(() => null);', '    }).catch((error) => { event({ kind: "probe-error", code: error.cause?.code ?? error.name }); return null; });');
replace('    if (response?.ok) { ready = true; break; }','    if (response) event({ kind: "readiness", http: response.status });\n    if (response?.ok) { ready = true; break; }');
replace('  if (!ready || cleaned) throw new Error("Isolated Gateway did not become ready");', '  event({ kind: "startup-verdict", ready, ownedChildExitedBeforeCleanup: cleaned });\n  await cleanup();\n  process.exit(ready ? 0 : 1);');
writeFileSync(out, s, {mode: 0o600});
