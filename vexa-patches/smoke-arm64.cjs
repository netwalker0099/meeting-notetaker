// Bring-up smoke for the arm64 bot image, run as the entrypoint's worker (BOT_WORKER_ENTRY), so it
// starts after entrypoint.sh has brought up Xvfb, fluxbox and PulseAudio exactly as for a meeting.
// No meeting, no network (the container runs with --network none): it launches Chromium through the
// bot's own @vexa/remote-browser launchPersistentBrowser (the sandbox decision included) on
// about:blank, evaluates the page-side capture bundle the bot injects, opens an AudioContext on the
// PulseAudio default sink, runs the baked pyannote model once through onnxruntime-node, and exits 0.
const { execSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const botDir = process.cwd(); // entrypoint.sh cds to /app/core/meetings/services/bot
const need = (m, from = botDir) => require(require.resolve(m, { paths: [from] }));
const sh = (c) => { try { return execSync(c, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); } catch (e) { return `ERR ${e.status}: ${(e.stderr || '').trim()}`; } };
const log = (...a) => console.log('[smoke]', ...a);

(async () => {
  log(`node ${process.version} ${process.arch} uid=${process.getuid()} HOME=${os.homedir()} DISPLAY=${process.env.DISPLAY}`);
  log('Xvfb:', sh('pgrep -a Xvfb'));
  log('fluxbox:', sh('pgrep -a fluxbox'));
  log('pulseaudio:', sh('pgrep -a pulseaudio'));
  log('pactl info:', sh('pactl info | grep -E "Server Name|Server Version|Default Sink|Default Source"').replace(/\n/g, ' | '));
  log('pactl sinks/sources:', sh('pactl list short sinks; pactl list short sources').replace(/\n/g, ' | '));

  const rb = need('@vexa/remote-browser');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-profile-'));
  const t0 = Date.now();
  const { context, page, sandboxed } = await rb.launchPersistentBrowser({ dataDir, args: rb.getAuthenticatedBrowserArgs() });
  log(`chromium launched in ${Date.now() - t0} ms, sandboxed=${sandboxed}, version=${context.browser()?.version?.() ?? '(persistent context)'}`);
  await page.goto('about:blank');
  log('userAgent:', await page.evaluate(() => navigator.userAgent));
  log('platform:', await page.evaluate(() => navigator.platform));
  const bundle = '/app/browser-utils.global.js';
  await page.addScriptTag({ path: bundle });
  log(`capture bundle (${fs.statSync(bundle).size} bytes) -> window.VexaBrowserUtils keys:`,
    await page.evaluate(() => Object.keys(window.VexaBrowserUtils || {}).slice(0, 12).join(',')));
  log('AudioContext:', await page.evaluate(async () => {
    const ac = new AudioContext(); await ac.resume().catch(() => {}); const r = `${ac.state} ${ac.sampleRate} Hz`; await ac.close(); return r;
  }));
  log('chromium audio client on PulseAudio:', sh('pactl list short clients | grep -i -c chrom'));
  log('chromium processes:', sh('pgrep -c -f chrome-linux/chrome'));
  await context.close();
  fs.rmSync(dataDir, { recursive: true, force: true });

  // The baked mixed-lane model, through onnxruntime-node (the copy @huggingface/transformers loads).
  const mp = path.resolve(botDir, '../../modules/mixed-pipeline');
  const tf = require.resolve('@huggingface/transformers', { paths: [mp] });
  const ort = need('onnxruntime-node', path.dirname(tf));
  const model = sh(`find ${process.env.VEXA_HF_CACHE} -name "*.onnx" | head -1`);
  const sess = await ort.InferenceSession.create(model);
  const input = new ort.Tensor('float32', new Float32Array(16000 * 10), [1, 1, 16000 * 10]);
  const t1 = Date.now();
  const out = await sess.run({ [sess.inputNames[0]]: input });
  const o = out[sess.outputNames[0]];
  log(`pyannote ${path.relative(process.env.VEXA_HF_CACHE, model)}: 10 s of silence -> ${sess.outputNames[0]} dims=${JSON.stringify(o.dims)} in ${Date.now() - t1} ms`);
  log('OK');
})().catch((e) => { console.error('[smoke] FAIL', e && e.stack || e); process.exit(1); });
