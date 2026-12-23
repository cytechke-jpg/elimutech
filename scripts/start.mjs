// Production start. Applies pending migrations, then starts the API. A failed migration STOPS the start:
// the previous release keeps serving on Render because this process exits non-zero before listening.
import "dotenv/config";
import { spawn, spawnSync } from "node:child_process";

const run = spawnSync(process.execPath, ["--import", "tsx", "scripts/migrate.ts"], { stdio: "inherit", env: process.env });
if (run.status !== 0) { console.error("start: migration failed; refusing to start the API."); process.exit(1); }
const api = spawn(process.execPath, ["--import", "tsx", "src/node.ts"], { stdio: "inherit", env: process.env });
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => api.kill(s));
api.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
