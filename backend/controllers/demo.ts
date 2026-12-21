import type { RequestHandler } from 'express';
import { audit } from '../engine/support.js';
import { MOCK_MODES, MOCK_TARGETS, type MockMode, type MockTarget } from '../mock/mockServer.js';
import { HttpError, toApi, wrap, type ApiContext } from '../http/shared.js';

export function createDemoController(ctx: ApiContext) {
  const { db, clock } = ctx;
  const mock = ctx.mock!;
  const targets : RequestHandler = function targets(_req, res) {
    res.json({ modes: MOCK_MODES, targets: Object.entries(MOCK_TARGETS).map(([id, label]) => ({ id, label, mode: mock.mode(id as MockTarget), hits: mock.hits(id as MockTarget) })) });
  };
  const setMode = wrap(async function setMode(req, res) {
    const id = String(req.params.id) as MockTarget;
    const mode = String(req.body?.mode) as MockMode;
    if (!(id in MOCK_TARGETS) || !MOCK_MODES.includes(mode)) throw new HttpError(400, 'unknown target or mode');
    mock.setMode(id, mode);
    await audit(db, clock.now(), req.actor!, 'demo.set_mode', id, { mode }, req.correlationId);
    res.json({ id, mode });
  });
  const reset = wrap(async function reset(req, res) {
    mock.resetAll();
    await audit(db, clock.now(), req.actor!, 'demo.reset', null, {}, req.correlationId);
    res.json({ reset: true });
  });
  const runNow = wrap(async function runNow(req, res) {
    const now = clock.now();
    await db.run('UPDATE check_state SET next_due_at = ? WHERE next_due_at > ?', [now, now]);
    await audit(db, now, req.actor!, 'demo.run_now', null, {}, req.correlationId);
    res.json({ scheduled: true });
  });
  const mail = wrap(async function mail(_req, res) {
    res.json({ items: (await db.all('SELECT * FROM captured_mail ORDER BY at DESC LIMIT 100')).map(toApi) });
  });

  return { targets, setMode, reset, runNow, mail };
}
