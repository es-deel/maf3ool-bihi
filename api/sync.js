'use strict';
const { redis, pipeline, send, body, parseCode, nameKey, cfg, eff, same, parseCR, newCR, parseCX, nextWeek, weekGain, cleanEq, memoClear } = require('./_lib');
const MAX_SNAP = 250000, MAX_DETAIL = 40000;
/* the student's page calls this: a heartbeat (who is writing now), and the progress snapshot + result code + detailed report when something changed */
module.exports = async (req, res) => {
  if (req.method !== 'POST') return send(res, 405, { error: 'method' });
  const b = await body(req), aid = String(b.aid || '').slice(0, 200);
  if (!aid) return send(res, 400, { error: 'bad_account' });
  try {
    const [name, cls, phone, ts0, sk, aw, rv0, snap0, bkt0, rst0, ce0, cr0, cx0, cxv0] = await redis(['HMGET', 'mf:acc:' + aid, 'name', 'cls', 'phone', 'ts', 'sk', 'aw', 'rv', 'snap', 'bkt', 'rst', 'ce', 'cr', 'cx', 'cxv']);
    if (!name) return send(res, 404, { error: 'no_account' });
    if (!sk || !same(b.sk || '', sk)) return send(res, 401, { error: 'bad_session' });
    const now = Date.now(), w = String(b.w || '').slice(0, 40), cmds = [['HSET', 'mf:seen:' + cls, aid, JSON.stringify({ t: now, w, cv: Math.floor(+b.cv || 0) })]];
    let status = 'ping', set = [], rv = +rv0 || 0, extra = {};
    if (typeof b.snap === 'string' && b.snap.length && b.snap.length <= MAX_SNAP) {
      const ts = Math.floor(+b.ts || 0);
      /* every save carries the revision it was built on (bv): it is accepted only on top of the latest revision, so two devices can never silently overwrite each other (the clock of the device no longer matters).
         An older page without bv falls back to comparing times. A refused save gets the stored snapshot back, and the page merges the two. */
      const hasBv = b.bv !== undefined && b.bv !== null && b.bv !== '';
      const fine = hasBv ? Math.floor(+b.bv) === rv : ts >= (+ts0 || 0);
      if (fine) {
        set.push('snap', b.snap, 'ts', String(ts), 'rv', String(rv + 1)); rv += 1; status = 'saved';
        /* one safety copy of the previous version (at most every 20 minutes, or at once when the new one is much smaller): the teacher can bring it back */
        if (snap0 && snap0 !== b.snap && (Date.now() - (+bkt0 || 0) > 20 * 60000 || b.snap.length < snap0.length * 0.7)) set.push('bk', snap0, 'bkt', String(Date.now()));
      } else { status = 'old'; extra = { snap: snap0 || '', ts: +ts0 || 0 }; }
    }
    if (status !== 'old' && b.code) {
      const x = parseCode(b.code);
      if (x && nameKey(x.name) === nameKey(name)) {
        let det = '';
        if (b.detail && typeof b.detail === 'object' && !Array.isArray(b.detail)) { try { det = JSON.stringify({ c: b.code, d: b.detail }); } catch (e) { det = ''; } if (det.length > MAX_DETAIL) det = ''; }
        set.push('code', b.code); if (det) set.push('det', det);
        let prev = null; try { prev = JSON.parse(await redis(['HGET', 'mf:cls:' + cls, aid]) || 'null'); } catch (e) { prev = null; }
        const wk0 = nextWeek(prev, x.pts, now); extra.wd = weekGain(wk0, now).wd; extra.lw = wk0.lw;
        cmds.push(['HSET', 'mf:cls:' + cls, aid, JSON.stringify(Object.assign({ n: name, p: phone, c: b.code, d: det ? 1 : (b.keepDet ? 1 : 0), pv: 2 }, wk0))]);
        status = status === 'old' ? status : 'saved';
      }
    }
    if (b.eq && typeof b.eq === 'object') set.push('eq', JSON.stringify(cleanEq(b.eq)));
    /* the certificate: a student who made his certificate on his device registers it here once (the teacher then owns it: edits, withdraws, restores). The page gets the record back whenever its version differs. */
    let cr = parseCR(cr0);
    if (!cr && b.cr && typeof b.cr === 'object') { cr = newCR(b.cr, 's'); set.push('cr', JSON.stringify(cr)); extra.cr = cr; }
    else if ((cr ? cr.v : 0) !== Math.floor(+b.crv || 0)) extra.cr = cr;
    if ((+cxv0 || 0) !== Math.floor(+b.cxv || 0)) extra.cx = { v: +cxv0 || 0, list: parseCX(cx0) };   // the extra certificates the teacher gave: sent whenever the student's copy is not the current version
    if (set.length) cmds.push(['HSET', 'mf:acc:' + aid].concat(set));
    await pipeline(cmds); memoClear('cls:' + cls); memoClear('cd'); memoClear('aw:');
    let awards = []; try { awards = aw ? JSON.parse(aw) : []; } catch (e) { awards = []; }
    const ef = eff(await cfg(), cls); let wk = null;
    if (ef.wk) {   // the weekly class goal: this student's share (correct answers since he joined it, capped) and the whole class's total
      const key = 'mf:wk:' + ef.wk.id, n = b.wk && b.wk.id === ef.wk.id ? Math.max(0, Math.min(600, Math.floor(+b.wk.n) || 0)) : 0;
      let [old, tot] = await pipeline([['HGET', key, aid], ['GET', key + ':t']]); old = +old || 0; tot = +tot || 0;
      if (n > old) { await pipeline([['HSET', key, aid, String(n)], ['INCRBY', key + ':t', String(n - old)], ['EXPIRE', key, 60 * 86400], ['EXPIRE', key + ':t', 60 * 86400]]); tot += n - old; old = n; }
      wk = Object.assign({}, ef.wk, { tot, n: old });
    }
    return send(res, 200, Object.assign({ ok: true, status, rv, cfg: ef, aw: awards, ce: ce0 === '1' ? 1 : 0, wk, rst: rst0 ? (() => { try { return JSON.parse(rst0); } catch (e) { return null; } })() : null }, extra));
  } catch (e) { return send(res, e.code === 'no_db' ? 503 : 500, { error: e.code === 'no_db' ? 'no_db' : 'server' }); }
};
