// The page around replay.lax. It gives the scene DuckDB and the files of one recording, and the scene does the rest.
//
//   /apps/twin/replay/                                    the ten days of ../twin_data
//   /apps/twin/replay/?recording=/recordings/warehouse/   another folder of this server with a config.json in it
//
// A folder can be opened from this computer as well. It is read in this page and sent nowhere.
import { createLaxSession } from "../../../crates/la-player/web/lax-session.js";
import { openParquetEngine, parquetCallbacks } from "../../../crates/la-player/web/parquet-host.js";
import { openRecording } from "./recording.mjs";

const canvas = document.getElementById("stage"), words = document.getElementById("say");
const say = (text) => { words.textContent = text; };
let session = null, engine = null, turn = 0;

/** Files of a folder on a server: only of this page's own. */
function served(folder) {
  const base = new URL(folder.endsWith("/") ? folder : `${folder}/`, location.href);
  if (base.origin !== location.origin) throw new Error("A recording has to be on this page's own server");
  return async (path) => {
    // `event_date=2026-12-16` stays as it is; only what would end the path is written another way.
    const answer = await fetch(new URL(path.split("/").map((part) => encodeURIComponent(part).replaceAll("%3D", "=")).join("/"), base));
    if (!answer.ok) throw new Error(`${path} is not there (${answer.status})`);
    return new Uint8Array(await answer.arrayBuffer());
  };
}
/** Files of a folder that somebody opened. */
function picked(files) {
  const all = new Map([...files].map((file) => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  return async (path) => { const file = all.get(path); if (!file) throw new Error(`The folder has no ${path}`); return new Uint8Array(await file.arrayBuffer()); };
}

async function open(read) {
  const mine = ++turn; say("Starting DuckDB…");
  session?.dispose(); session = null; const before = engine; engine = null; await before?.close();
  let next;
  try { next = await openParquetEngine({ assets: "./engine/" }); }
  catch (error) { throw new Error(`DuckDB did not start (${error.message}). Run \`npm --prefix apps/twin/replay run setup\` once`); }
  if (mine !== turn) return next.close();
  engine = next; say("Reading the recording…");
  const recording = await openRecording({ read, engine }), lab = await fetch("./replay.lab");
  if (!lab.ok) throw new Error("replay.lab is not there; run `npm --prefix apps/twin/replay run build`");
  const answers = Object.fromEntries(Object.entries(recording.answers).map(([name, answer]) => [name, async (given) => { try { return await answer(given); } catch (error) { console.error(`${name}:`, error); throw error; } }]));
  const made = await createLaxSession(canvas, new Uint8Array(await lab.arrayBuffer()), {
    host: { callbacks: parquetCallbacks(answers), timeoutMs: 30_000 },
    // A day of a busy place is a few hundred thousand numbers, and the floors are turned here.
    scriptOptions: { budgets: { setup: 60_000_000, frame: 60_000_000, action: 60_000_000 } },
    onError: (error) => { console.error(error); say(`The replay stopped: ${error?.message ?? error}`); },
  });
  if (mine !== turn) return made.dispose();
  session = made; globalThis.replay = { session, recording }; session.play(); say("");
}
const failed = (error) => { console.error(error); say(`${error.message}.`); };
document.getElementById("folder").addEventListener("change", ({ target }) => { if (target.files.length) open(picked(target.files)).catch(failed); });
try { open(served(new URLSearchParams(location.search).get("recording") ?? "../twin_data/")).catch(failed); } catch (error) { failed(error); }
