// A faster drop-in for makefun-diff 1.0.0 (make.fun's own line diff, MIT, derived from
// jsdiff 9.0.0). run(input) returns exactly the patch makefun-diff 1.0.0 returns for
// { old, new }: the same lines, the same edit script (Myers's greedy search from the
// first lines, the deletion winning every tie), the same hunks and the same header.
// Nothing here is copied from makefun-diff's code: the search below is a fresh
// implementation of the rule its header states, written to run fast on the cases this
// bounty draws (20,000-40,000 lines a text, 1,200-2,000 changed lines, so the search
// walks about seven million diagonal steps a case).
//
// Why it is fast where the reference is slow: the reference carries every partial
// path as a linked list of run objects, one fresh object per diagonal step, and
// rebuilds the script by walking that list. This one keeps no path objects at all.
// The search stores, for each edit count d and each diagonal, only the furthest old
// line it reaches, in one flat Int32Array (the trace), and reads the script back out
// of it, one edit at a time, with the same tie-break the forward search used. A
// diagonal the search has not reached holds a sentinel so large that both the
// "past the end" tests fail on it, so validity is one comparison per candidate.
// Lines are interned to small integers once per case, so the snake walk that follows
// equal lines compares integers instead of strings. The patch is built the way the
// reference builds it, from the same runs, so its bytes match.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/** A diagonal the search has not reached. No real x is ever this large (x < n), and
 *  with it both "past the end" tests fail: UNDEF + 1 < n is false, UNDEF - k < m is
 *  false, so a validity test is one comparison. */
const UNDEF = 1 << 30;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The middle slices' lines as integers: one id per distinct line, shared by both
 * sides, so equal lines are equal integers. Returns [ai, bi], the old slice's and
 * the new slice's ids. An open-addressing table, probed by an FNV-1a hash of the
 * line and verified against the stored string, so two lines share an id exactly
 * when they are the same code units. Sized to twice the lines, so it never fills.
 */
function internLines(a, b, a0, a1, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  let size = 1;
  while (size < (n + m) * 2) size <<= 1;
  const mask = size - 1;
  const strs = new Array(size);
  const idsArr = new Int32Array(size);
  const ai = new Int32Array(n + 1);
  const bi = new Int32Array(m + 1);
  let nextId = 0;
  const getId = (s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    let idx = h & mask;
    while (true) {
      const t = strs[idx];
      if (t === undefined) {
        strs[idx] = s;
        idsArr[idx] = nextId;
        return nextId++;
      }
      if (t === s) return idsArr[idx];
      idx = (idx + 1) & mask;
    }
  };
  for (let i = 0; i < n; i++) ai[i] = getId(a[a0 + i]);
  for (let j = 0; j < m; j++) bi[j] = getId(b[b0 + j]);
  // Sentinels past the end, different on the two sides, so the snake walk needs
  // no bounds test: at either text's end the ids differ and the walk stops.
  ai[n] = -1;
  bi[m] = -2;
  return [ai, bi];
}

/** The trace buffer, shared across calls as scratch memory (see editRuns). */
let traceBuf = new Int32Array(1 << 21);
let traceCap = 1 << 21;

/**
 * The runs of the edit script of the middle slices a[a0..a1) into b[b0..b1):
 * [{ kind, count }], in order, by the header's rule. The slices are the lines left
 * after the common prefix and suffix are taken, so their first lines differ (or one
 * side is empty).
 */
function editRuns(a, b, a0, a1, b0, b1) {
  const n = a1 - a0;
  const m = b1 - b0;
  if (n === 0 && m === 0) return [];

  // Intern the middle lines to integers, one id per distinct line, shared by both
  // sides, so equal lines are equal integers and the snake walk is integer compares.
  // An open-addressing table keyed by an FNV-1a hash of the line, verified by the
  // string itself on a hit, so two lines share an id exactly when they are equal.
  // It is sized to twice the lines, so it never fills and never rehashes.
  const [ai, bi] = internLines(a, b, a0, a1, b0, b1);

  // The trace: step d occupies base[d] .. base[d] + d + 2, where base[d] = d(d+5)/2.
  // Entry (d, j), j = (k + d) / 2, sits at base[d] + 1 + j; the slots at base[d] and
  // base[d] + d + 2 are sentinels (UNDEF), read as the deletion parent of j = 0 and
  // the insertion parent of j = d. x is the last old line consumed (-1 for none);
  // y follows as x - k.
  // The buffer is scratch memory, reused across calls: every slot the search reads
  // was written by that same call's forward pass (or is a sentinel it wrote), so no
  // value from an earlier case is ever read and no answer is cached. It grows by
  // doubling as d grows, so a later case starts from the size the earlier one left.
  const base = (d) => (d * (d + 5)) >> 1;
  let trace = traceBuf;
  const need = (d) => {
    const total = base(d + 1);
    if (total <= traceCap) return;
    let nc = traceCap;
    while (nc < total) nc <<= 1;
    const nt = new Int32Array(nc);
    nt.set(trace.subarray(0, traceCap));
    trace = nt;
    traceBuf = nt;
    traceCap = nc;
  };

  // d = 0: the snake from (-1, -1) on diagonal 0. (The sentinels past the ends
  // make the walk stop there with no bounds test.)
  let x = -1;
  let y = -1;
  while (ai[x + 1] === bi[y + 1]) {
    x++;
    y++;
  }
  trace[0] = UNDEF;
  trace[1] = x;
  trace[2] = UNDEF;
  const nMinusM = n - m;
  let D = -1;
  let kF = 0;
  if (x + 1 >= n && y + 1 >= m) {
    D = 0;
    kF = 0;
  }

  for (let d = 1; D < 0; d++) {
    need(d);
    const b0 = base(d);
    const bp = base(d - 1);
    trace[b0] = UNDEF;
    trace[b0 + d + 2] = UNDEF;
    for (let j = 0; j <= d; j++) {
      const k = 2 * j - d;
      const pd = trace[bp + j];
      const pi = trace[bp + j + 1];
      // A move past the end of either text is no candidate: the deletion's line
      // pd + 1 must exist, and the insertion's line pi - k must exist. (UNDEF
      // fails both, by construction.)
      const delValid = pd + 1 < n;
      const insValid = pi - k < m;
      let xx;
      if (!delValid && !insValid) {
        trace[b0 + 1 + j] = UNDEF;
        continue;
      }
      // The candidate further into the old text, and the deletion when both reach
      // the same point: exactly the reference's tie-break.
      xx = delValid && (!insValid || pd + 1 >= pi) ? pd + 1 : pi;
      let yy = xx - k;
      while (ai[xx + 1] === bi[yy + 1]) {
        xx++;
        yy++;
      }
      trace[b0 + 1 + j] = xx;
      // Only diagonal k = n - m can reach both ends (x = n - 1 and y = m - 1).
      if (k === nMinusM && xx + 1 >= n) {
        D = d;
        kF = k;
        break;
      }
    }
  }
  if (D < 0) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Read the script back out of the trace, from (D, kF) down to d = 0. At each step
  // the move is the one the forward search took: the deletion when its candidate
  // reaches at least as far as the insertion's, the insertion otherwise. The snake
  // between the move and the stored point is kept lines.
  const rev = [];
  let cx = trace[base(D) + 1 + ((kF + D) >> 1)];
  let ck = kF;
  for (let d = D; d > 0; d--) {
    const j = (ck + d) >> 1;
    const bp = base(d - 1);
    const vDel = trace[bp + j];
    const vIns = trace[bp + j + 1];
    const delValid = vDel + 1 < n;
    const insValid = vIns - ck < m;
    let moveX;
    let isDel;
    if (delValid && (!insValid || vDel + 1 >= vIns)) {
      moveX = vDel + 1;
      isDel = true;
    } else {
      moveX = vIns;
      isDel = false;
    }
    const snake = cx - moveX;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: isDel ? DELETE : INSERT, count: 1 });
    cx = isDel ? vDel : vIns;
    ck = isDel ? ck - 1 : ck + 1;
  }
  if (cx + 1 > 0) rev.push({ kind: KEEP, count: cx + 1 });
  rev.reverse();
  // Merge the runs the walk left adjacent (two deletions in a row are one run).
  const runs = [];
  for (const r of rev) {
    const last = runs.at(-1);
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const a = tokenize(input.old);
  const b = tokenize(input.new);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...editRuns(a, b, prefix, n - suffix, prefix, m - suffix));
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes.at(-1);
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks.at(-1);
    const prev = h?.at(-1);
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  // A line without a trailing newline is the last line of its text: only the last
  // old line (when the old text is bare) and the last new line (when the new text
  // is bare) lack one, so the "%" marker is an index test, not a string test.
  const oldBare = n > 0 && !a[n - 1].endsWith('\n');
  const newBare = m > 0 && !b[m - 1].endsWith('\n');
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h.at(-1);
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) {
        out.push(KEEP, a[at]);
        if (oldBare && at === n - 1) out.push('\n%\n');
      }
      for (let i = 0; i < c.dels; i++) {
        out.push(DELETE, a[c.o + i]);
        if (oldBare && c.o + i === n - 1) out.push('\n%\n');
      }
      for (let i = 0; i < c.ins; i++) {
        out.push(INSERT, b[c.p + i]);
        if (newBare && c.p + i === m - 1) out.push('\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      out.push(KEEP, a[at]);
      if (oldBare && at === n - 1) out.push('\n%\n');
    }
  }
  return out.join('');
}
