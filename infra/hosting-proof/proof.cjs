#!/usr/bin/env node
'use strict';

// Synthetic-only proof. No cloud calls, mailbox, AI provider, billing or customer data.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const root = path.resolve(__dirname, '../..');
const dist = path.join(root, 'dist/src');
const fixture = [
  'SYNTHETIC HOSTING PROOF',
  'APPLICATION REQUEST FORM',
  'Name: Example Person',
  'Reference: HOST-12345',
  'Please process this synthetic document for a local hosting test.',
];
const attachment = Buffer.from('SYNTHETIC-ONLY private attachment for hosting proof\n', 'utf8');
const attachmentHash = crypto.createHash('sha256').update(attachment).digest('hex');
const app = (file) => require(path.join(dist, file));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ms = (start) => Math.round(performance.now() - start);
const safeError = (error) => String(error?.message || error).split('\n')[0].slice(0, 300);

const integrationNames = [
  'GMAIL_ADDRESS', 'GMAIL_OAUTH_CLIENT_ID', 'GMAIL_OAUTH_CLIENT_SECRET', 'GMAIL_OAUTH_REFRESH_TOKEN', 'GMAIL_LABEL',
  'GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'PAYSTACK_SECRET_KEY',
  'AI_RUNTIME_POLICY_JSON', 'BILLING_ENCRYPTION_KEY', 'SECRETS_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION_KEY',
  'ARCHIVE_ENCRYPTION_KEY', 'BACKUP_REMOTE_TARGET', 'BACKUP_ALERT_WEBHOOK', 'PUBLIC_APP_URL',
  'PLATFORM_ADMIN_USERNAME', 'SEED_DEMO_ORG', 'SEED_DEMO_CLEARING', 'DOTENV_KEY', 'ALLOW_UNENCRYPTED_BACKUPS', 'RCLONE_CONFIG',
];

function safeEnv(overrides = {}) {
  const env = { ...process.env };
  // Empty values also prevent dotenv from filling a key from a local .env file.
  for (const key of Object.keys(env)) {
    if (/^(GMAIL_|GOOGLE_|GEMINI_|GROQ_|PAYSTACK_|AI_RUNTIME_|BILLING_ENCRYPTION_|SECRETS_ENCRYPTION_|BACKUP_ENCRYPTION_|ARCHIVE_ENCRYPTION_|PLATFORM_ADMIN_|SEED_DEMO_)/.test(key)) delete env[key];
  }
  for (const key of integrationNames) env[key] = '';
  return { ...env, NODE_ENV: 'test', MODE: 'mock', RESTORE_DRILL: '1', BILLING_ENFORCEMENT: 'off', LOG_TO_FILE: '0', LOG_LEVEL: 'error', COOKIE_SECURE: '0', TRUST_PROXY: '0', ...overrides };
}

function result(name, fn) {
  const start = performance.now();
  try {
    const value = fn();
    if (value && typeof value.then === 'function') return value.then((data) => ({ name, status: 'PASS', ms: ms(start), ...data }))
      .catch((error) => ({ name, status: 'FAIL', ms: ms(start), error: safeError(error) }));
    return Promise.resolve({ name, status: 'PASS', ms: ms(start), ...value });
  } catch (error) {
    return Promise.resolve({ name, status: 'FAIL', ms: ms(start), error: safeError(error) });
  }
}

async function native() {
  return Promise.all([
    result('better-sqlite3', () => {
      const Database = require('better-sqlite3');
      const db = new Database(':memory:');
      try {
        const version = db.prepare('SELECT sqlite_version() AS version').get().version;
        db.exec('CREATE TABLE probe (id INTEGER PRIMARY KEY, value TEXT); INSERT INTO probe(value) VALUES (\'synthetic\')');
        assert.equal(db.prepare('SELECT value FROM probe').get().value, 'synthetic');
        return { version };
      } finally { db.close(); }
    }),
    result('sharp', async () => {
      const sharp = require('sharp');
      const png = await sharp(Buffer.from('<svg width="8" height="8"><rect width="8" height="8" fill="white"/></svg>')).png().toBuffer();
      assert.equal(png.subarray(1, 4).toString(), 'PNG');
      return { version: sharp.versions.sharp, libvips: sharp.versions.vips };
    }),
    result('@napi-rs/canvas', () => {
      const mod = require('@napi-rs/canvas');
      const canvas = mod.createCanvas(8, 8);
      assert.equal(canvas.getContext('2d').canvas.width, 8);
      return { loaded: true };
    }),
    result('tesseract.js', () => {
      const mod = require('tesseract.js');
      assert.equal(typeof mod.createWorker, 'function');
      assert.ok(fs.statSync(path.join(root, 'tessdata/eng.traineddata.gz')).size > 0);
      return { model: 'tessdata/eng.traineddata.gz', modelBytes: fs.statSync(path.join(root, 'tessdata/eng.traineddata.gz')).size };
    }),
    result('pdfjs-dist bridge', async () => {
      const { loadPdfjs } = app('extraction/pdfOptions.js');
      const pdf = await loadPdfjs();
      assert.equal(typeof pdf.getDocument, 'function');
      return { loaded: true };
    }),
    result('canvas', () => {
      const mod = require('canvas');
      const canvas = mod.createCanvas(8, 8);
      canvas.getContext('2d').fillRect(0, 0, 2, 2);
      assert.equal(canvas.toBuffer('image/png').subarray(1, 4).toString(), 'PNG');
      return { version: mod.version, cairo: mod.cairoVersion, pango: mod.pangoVersion, jpeg: mod.jpegVersion ?? null, gif: mod.gifVersion ?? null, rsvg: mod.rsvgVersion ?? null };
    }),
  ]);
}

function vectorPdf(lines) {
  const PDFDocument = require('pdfkit');
  const fontkit = require('fontkit');
  const fontPath = process.env.PROOF_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf';
  const font = fontkit.openSync(fontPath);
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 45, compress: false, info: { CreationDate: new Date('2026-01-01T00:00:00Z') } });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const size = 25;
    for (const [lineIndex, line] of lines.entries()) {
      const run = font.layout(line);
      let x = 45;
      const baseline = 70 + lineIndex * 48;
      for (const [i, glyph] of run.glyphs.entries()) {
        const pos = run.positions[i];
        if (glyph.path.commands.length) {
          doc.save();
          doc.translate(x + pos.xOffset * size / font.unitsPerEm, baseline - pos.yOffset * size / font.unitsPerEm);
          doc.scale(size / font.unitsPerEm, -size / font.unitsPerEm);
          doc.path(glyph.path.toSVG()).fill('black');
          doc.restore();
        }
        x += pos.xAdvance * size / font.unitsPerEm;
      }
    }
    doc.end();
  });
}

async function extraction() {
  const { makeTextPdf, makeScannedPdf } = app('simulation/pdfFactory.js');
  const { renderTextImage } = app('extraction/png.js');
  const { extractAttachment } = app('extraction/extract.js');
  const { pdfRead } = app('extraction/pdfText.js');
  const { extractPdfImages } = app('extraction/pdfImages.js');
  const { rasterizePdf } = app('extraction/rasterize.js');
  const { openPdfDocument } = app('extraction/pdfOptions.js');
  const { ocrImage, shutdownOcr } = app('extraction/ocr.js');
  const output = [];
  const att = (filename, mimeType, content) => ({ filename, mimeType, content });
  try {
    const textPdf = await makeTextPdf(fixture);
    output.push(await result('native PDF text layer', async () => {
      const read = await pdfRead(textPdf);
      assert.equal(read.inspection.status, 'ok');
      assert.match(read.text, /SYNTHETIC/i);
      const parsed = await extractAttachment(att('synthetic.pdf', 'application/pdf', textPdf), { ocr: ocrImage });
      assert.equal(parsed.method, 'pdf_text');
      assert.equal(parsed.provenance.aiUsed, false);
      return { method: parsed.method, pages: read.inspection.numPages, textMatched: true, bytes: textPdf.length };
    }));
    const { png } = await renderTextImage(fixture);
    output.push(await result('PNG local OCR', async () => {
      const text = await ocrImage(png, 'png');
      assert.match(text || '', /SYNTHETIC/i);
      const parsed = await extractAttachment(att('synthetic.png', 'image/png', png), { ocr: ocrImage });
      assert.equal(parsed.method, 'ocr');
      assert.equal(parsed.provenance.sourceKind, 'image_ocr');
      assert.equal(parsed.provenance.aiUsed, false);
      return { method: parsed.method, source: parsed.provenance.sourceKind, textMatched: true, bytes: png.length };
    }));
    const scanned = await makeScannedPdf(fixture);
    output.push(await result('scanned PDF embedded OCR (PNG)', async () => {
      const read = await pdfRead(scanned);
      assert.equal(read.inspection.status, 'ok');
      assert.equal(read.text.trim(), '');
      assert.ok(extractPdfImages(scanned).length > 0);
      const parsed = await extractAttachment(att('synthetic-scan.pdf', 'application/pdf', scanned), { ocr: ocrImage });
      assert.equal(parsed.method, 'ocr');
      assert.equal(parsed.provenance.sourceKind, 'embedded_ocr');
      assert.equal(parsed.provenance.aiUsed, false);
      return { method: parsed.method, source: parsed.provenance.sourceKind, embeddedImages: extractPdfImages(scanned).length, bytes: scanned.length };
    }));
    const jpeg = await require('sharp')(png).jpeg({ quality: 95 }).toBuffer();
    output.push(await result('JPEG local OCR', async () => {
      const text = await ocrImage(jpeg, 'jpg');
      assert.match(text || '', /SYNTHETIC/i);
      const parsed = await extractAttachment(att('synthetic.jpg', 'image/jpeg', jpeg), { ocr: ocrImage });
      assert.equal(parsed.method, 'ocr');
      assert.equal(parsed.provenance.sourceKind, 'image_ocr');
      assert.equal(parsed.provenance.aiUsed, false);
      return { method: parsed.method, source: parsed.provenance.sourceKind, textMatched: true, bytes: jpeg.length };
    }));
    output.push(await result('scanned PDF embedded OCR (JPEG)', async () => {
      const PDFDocument = require('pdfkit');
      const pdf = await new Promise((resolve, reject) => {
        const doc = new PDFDocument({ size: 'A4', margin: 40 });
        const chunks = [];
        doc.on('data', (chunk) => chunks.push(chunk));
        doc.on('end', () => resolve(Buffer.concat(chunks)));
        doc.on('error', reject);
        doc.image(jpeg, 40, 40, { width: 515 });
        doc.end();
      });
      const read = await pdfRead(pdf);
      assert.equal(read.inspection.status, 'ok');
      assert.equal(read.text.trim(), '');
      const images = extractPdfImages(pdf);
      assert.equal(images.length, 1);
      assert.equal(images[0].kind, 'jpeg');
      const parsed = await extractAttachment(att('synthetic-jpeg-scan.pdf', 'application/pdf', pdf), { ocr: ocrImage });
      assert.equal(parsed.method, 'ocr');
      assert.equal(parsed.provenance.sourceKind, 'embedded_ocr');
      assert.equal(parsed.provenance.aiUsed, false);
      return { method: parsed.method, source: parsed.provenance.sourceKind, embeddedImages: images.length, kind: images[0].kind, bytes: pdf.length };
    }));
    let vector;
    output.push(await result('vector PDF fixture (no text or image)', async () => {
      vector = await vectorPdf(fixture);
      const read = await pdfRead(vector);
      assert.equal(read.inspection.status, 'ok');
      assert.equal(read.text.trim(), '');
      assert.equal(extractPdfImages(vector).length, 0);
      return { pages: read.inspection.numPages, embeddedImages: 0, textLayer: false, bytes: vector.length };
    }));
    if (vector) {
      output.push(await result('PDF full-page raster + OCR', async () => {
        let rendered = 0;
        let text = '';
        let nonWhite = false;
        const report = await rasterizePdf(vector, { maxPages: 1, scale: 2.2, timeoutMs: 20_000 }, async (page) => {
          rendered++;
          assert.ok(page.width > 0 && page.height > 0 && page.buffer.length > 0);
          const stats = await require('sharp')(page.buffer).stats();
          nonWhite = stats.channels.slice(0, 3).some((channel) => channel.min < 245);
          text = (await ocrImage(page.buffer, 'png')) || '';
        });
        assert.equal(report.rendered, 1);
        assert.equal(rendered, 1);
        const parsed = await extractAttachment(att('synthetic-vector.pdf', 'application/pdf', vector), { ocr: ocrImage });
        if (!nonWhite) throw new Error(`application raster is blank: no nonwhite pixels (see PDF.js Path2D compatibility); extractAttachment method=${parsed.method}, source=${parsed.provenance.sourceKind}`);
        assert.match(text, /SYNTHETIC/i);
        assert.equal(parsed.method, 'pdf_raster');
        assert.equal(parsed.provenance.sourceKind, 'page_raster_ocr');
        assert.equal(parsed.provenance.aiUsed, false);
        return { method: parsed.method, source: parsed.provenance.sourceKind, rendered, textMatched: true };
      }));
      output.push(await result('reference PDF raster + OCR (@napi-rs/canvas; not application path)', async () => {
        const napi = require('@napi-rs/canvas');
        const factory = {
          create(width, height) { const canvas = napi.createCanvas(width, height); return { canvas, context: canvas.getContext('2d') }; },
          reset(entry, width, height) { entry.canvas.width = width; entry.canvas.height = height; },
          destroy(entry) { entry.canvas.width = 0; entry.canvas.height = 0; },
        };
        const opened = await openPdfDocument(new Uint8Array(vector), 'render', { canvasFactory: factory });
        try {
          const page = await opened.doc.getPage(1);
          const viewport = page.getViewport({ scale: 2.2 });
          const { canvas, context } = factory.create(Math.floor(viewport.width), Math.floor(viewport.height));
          await page.render({ canvasContext: context, viewport, canvasFactory: factory }).promise;
          const png = canvas.toBuffer('image/png');
          const stats = await require('sharp')(png).stats();
          assert.ok(stats.channels.slice(0, 3).some((channel) => channel.min < 245));
          const text = await ocrImage(png, 'png');
          assert.match(text || '', /SYNTHETIC/i);
          assert.match(text || '', /HOST-12345/i);
          return { referenceOnly: true, applicationPath: false, width: canvas.width, height: canvas.height, textMatched: true, bytes: png.length };
        } finally { await opened.close(); }
      }));
    }
  } finally { await shutdownOcr(); }
  return output;
}

function dbFor(file) {
  const { openDb } = app('db/db.js');
  const { Repo } = app('db/repo.js');
  const db = openDb(file);
  return { db, repo: new Repo(db) };
}

function seed(file) {
  const { db, repo } = dbFor(file);
  try {
    const org = repo.createOrganization({ name: 'Synthetic Hosting Proof', refPrefix: 'HOST' });
    const other = repo.createOrganization({ name: 'Synthetic Other Tenant', refPrefix: 'OTHER' });
    const { hashPassword } = app('util/password.js');
    const passwordHash = hashPassword(crypto.randomBytes(24).toString('hex'));
    repo.createStaff('hosting-proof', 'Synthetic Admin', passwordHash, 'admin', false, org.id);
    repo.createStaff('hosting-other', 'Synthetic Other Admin', passwordHash, 'admin', false, other.id);
    const staff = repo.getStaffByUsername('hosting-proof');
    const otherStaff = repo.getStaffByUsername('hosting-other');
    const row = repo.createCase({ emailAddress: 'synthetic@example.test', threadId: 'synthetic-thread', organizationId: org.id, fullName: 'Synthetic Person' });
    const { storeInboundAttachments, associateInboundAttachments } = app('intake/attachments.js');
    storeInboundAttachments({ db, organizationId: org.id, messageId: 'synthetic-message', attachments: [{ filename: 'synthetic.txt', mimeType: 'text/plain', content: attachment }], receivedAt: new Date().toISOString() });
    associateInboundAttachments(db, org.id, 'synthetic-message', row.id);
    const file = db.prepare('SELECT id FROM inbound_attachments WHERE organization_id=? AND message_id=?').get(org.id, 'synthetic-message');
    const session = repo.createSession(staff.id);
    const otherSession = repo.createSession(otherStaff.id);
    return { org: org.id, other: other.id, caseId: row.id, attachmentId: file.id, staff: staff.id, session: session.token, otherSession: otherSession.token };
  } finally { db.close(); }
}

function inspect(file) {
  const { db, repo } = dbFor(file);
  try {
    const row = repo.getApplicant(1);
    const attachmentRow = db.prepare('SELECT content,sha256 FROM inbound_attachments WHERE id=1').get();
    const queue = db.prepare('SELECT COUNT(*) AS n FROM ai_task_queue').get().n;
    return { integrity: db.pragma('integrity_check', { simple: true }), journal: db.pragma('journal_mode', { simple: true }), schema: db.pragma('user_version', { simple: true }), case: Boolean(row && row.email_address === 'synthetic@example.test'), attachment: Boolean(attachmentRow && attachmentRow.sha256 === attachmentHash && Buffer.from(attachmentRow.content).equals(attachment)), queue };
  } finally { db.close(); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function spawnChild(script, args, env, cwd = root) {
  const child = spawn(process.execPath, [path.join(dist, script), ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data) => { stdout += data.toString(); });
  child.stderr.on('data', (data) => { stderr += data.toString(); });
  const done = new Promise((resolve) => {
    child.once('error', (error) => resolve({ code: null, signal: null, error: safeError(error) }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  return { child, done, logs: () => stdout + stderr };
}

async function withTimeout(promise, timeout) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), timeout); })]); }
  finally { clearTimeout(timer); }
}

async function stop(proc) {
  if (proc.child.exitCode !== null || proc.child.signalCode !== null) return proc.done;
  proc.child.kill('SIGTERM');
  try { return await withTimeout(proc.done, 20_000); }
  catch { proc.child.kill('SIGKILL'); return proc.done; }
}

async function request(port, pathname, cookie) {
  const headers = cookie ? { Cookie: `sid=${cookie}` } : {};
  const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { redirect: 'manual', headers, signal: AbortSignal.timeout(2_000) });
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

async function waitHealth(proc, port) {
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    if (proc.child.exitCode !== null) throw new Error(`server exited ${proc.child.exitCode}: ${proc.logs().split('\n').slice(-3).join(' ')}`);
    try {
      const response = await request(port, '/healthz');
      if (response.status === 200 && JSON.parse(response.body.toString()).ok === true) return response;
    } catch { /* retry a bounded number of times */ }
    await delay(150);
  }
  throw new Error('health timeout');
}

async function serverProof(work) {
  const db = path.join(work, 'proof.sqlite');
  const keys = { SECRETS_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex') };
  const priorSecret = process.env.SECRETS_ENCRYPTION_KEY;
  process.env.SECRETS_ENCRYPTION_KEY = keys.SECRETS_ENCRYPTION_KEY;
  const env = safeEnv({ DB_PATH: db, ...keys });
  const results = [];
  const state = seed(db);
  const port = await freePort();
  const base = { ...env, PORT: String(port), LOG_LEVEL: 'info' };
  let first;
  let second;
  try {
    first = spawnChild('cli/serve.js', [], base, work);
    results.push(await result('compiled HTTP boot + auth + private attachment', async () => {
      const health = await waitHealth(first, port);
      const healthBody = JSON.parse(health.body.toString());
      assert.equal(healthBody.database, 'ok');
      const login = await request(port, '/login');
      assert.equal(login.status, 200);
      const denied = await request(port, `/inbound-attachments/${state.attachmentId}`);
      assert.equal(denied.status, 302);
      assert.equal(denied.headers.get('location'), '/login');
      const allowed = await request(port, `/inbound-attachments/${state.attachmentId}`, state.session);
      assert.equal(allowed.status, 200);
      assert.equal(allowed.headers.get('cache-control'), 'private, no-store');
      assert.ok(allowed.body.equals(attachment));
      const other = await request(port, `/inbound-attachments/${state.attachmentId}`, state.otherSession);
      assert.equal(other.status, 404);
      assert.ok(first.logs().includes('RESTORE DRILL'));
      assert.ok(first.logs().includes('billing sweep disabled'));
      return { health: health.status, login: login.status, anonymousAttachment: denied.status, ownerAttachment: allowed.status, otherTenant: other.status, restoreDrillGuards: true };
    }));
    const backupDir = path.join(work, 'backups');
    let backupFile;
    results.push(await result('encrypted online backup (local only)', async () => {
      const proc = spawnChild('cli/backup.js', [], { ...env, BACKUP_DIR: backupDir, BACKUP_RETENTION_DAYS: '7' }, work);
      const ended = await withTimeout(proc.done, 20_000);
      assert.equal(ended.code, 0, proc.logs());
      const marker = JSON.parse(fs.readFileSync(path.join(backupDir, 'last-success.json'), 'utf8'));
      backupFile = path.join(backupDir, marker.file);
      assert.equal(marker.encrypted, true);
      assert.equal(marker.offsite_copied, false);
      assert.equal(marker.retention_ok, true);
      assert.equal(fs.statSync(backupDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(backupFile).mode & 0o777, 0o600);
      const manifest = JSON.parse(fs.readFileSync(`${backupFile}.manifest.json`, 'utf8'));
      assert.equal(manifest.algorithm, 'aes-256-gcm');
      assert.equal(manifest.ciphertext_bytes, fs.statSync(backupFile).size);
      return { encrypted: true, offsite: false, retention: true, backupMode: '0600', directoryMode: '0700', bytes: manifest.ciphertext_bytes };
    }));
    if (backupFile) {
      results.push(await result('restore refuses an active database', async () => {
        const proc = spawnChild('cli/restore.js', [backupFile], env, work);
        const ended = await withTimeout(proc.done, 20_000);
        assert.notEqual(ended.code, 0);
        assert.match(proc.logs(), /restore: failed/);
        return { exit: ended.code, activeTargetNotOverwritten: true };
      }));
      const restored = path.join(work, 'restored.sqlite');
      results.push(await result('encrypted backup restore into isolated target', async () => {
        const proc = spawnChild('cli/restore.js', [backupFile], { ...env, DB_PATH: restored }, work);
        const ended = await withTimeout(proc.done, 20_000);
        assert.equal(ended.code, 0, proc.logs());
        const data = inspect(restored);
        assert.equal(data.integrity, 'ok');
        assert.equal(data.case, true);
        assert.equal(data.attachment, true);
        assert.equal(data.schema, 4);
        return data;
      }));
    }
    results.push(await result('server lifetime + SIGTERM drain', async () => {
      await delay(2_200);
      assert.equal(first.child.exitCode, null);
      const health = await request(port, '/healthz');
      assert.equal(health.status, 200);
      const ended = await stop(first);
      assert.equal(ended.code, 0);
      assert.match(first.logs(), /SIGTERM received — draining/);
      assert.match(first.logs(), /stopped cleanly/);
      return { aliveAfterMs: 2200, exit: ended.code, graceful: true };
    }));
    results.push(await result('restart persistence', async () => {
      const data = inspect(db);
      assert.equal(data.integrity, 'ok');
      assert.equal(data.journal, 'wal');
      assert.equal(data.case, true);
      assert.equal(data.attachment, true);
      second = spawnChild('cli/serve.js', [], base, work);
      const health = await waitHealth(second, port);
      const allowed = await request(port, `/inbound-attachments/${state.attachmentId}`, state.session);
      assert.equal(health.status, 200);
      assert.equal(allowed.status, 200);
      assert.ok(allowed.body.equals(attachment));
      assert.notEqual(first.child.pid, second.child.pid);
      return { ...data, health: health.status, sessionSurvived: true, privateBytesSurvived: true };
    }));
  } finally {
    if (first) await stop(first);
    if (second) await stop(second);
    if (priorSecret === undefined) delete process.env.SECRETS_ENCRYPTION_KEY;
    else process.env.SECRETS_ENCRYPTION_KEY = priorSecret;
  }
  return results;
}

async function workers(work) {
  const db = path.join(work, 'worker.sqlite');
  const env = safeEnv({ DB_PATH: db, LOG_LEVEL: 'info' });
  const output = [];
  for (const args of [['--once'], []]) {
    output.push(await result(args.length ? 'standalone AI worker --once (disabled)' : 'standalone AI worker without --once (disabled)', async () => {
      const start = performance.now();
      const proc = spawnChild('cli/ai-worker.js', args, env, work);
      const ended = await withTimeout(proc.done, 5_000);
      assert.equal(ended.code, 0, proc.logs());
      assert.match(proc.logs(), /idle.*no provider work/);
      return { exit: ended.code, elapsedMs: ms(start), idle: true, persistent: false };
    }));
  }
  return output;
}

async function resources(work) {
  const dir = path.join(work, 'resources');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'synthetic.bin');
  const block = Buffer.alloc(4 * 1024 * 1024, 0x5a);
  const diskBytes = block.length * 4;
  const cpuStart = process.cpuUsage();
  const rssStart = process.memoryUsage().rss;
  const cpuTime = performance.now();
  for (let i = 0; i < 32; i++) crypto.createHash('sha256').update(block).digest();
  const cpuWall = ms(cpuTime);
  const cpu = process.cpuUsage(cpuStart);
  const diskStart = performance.now();
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    for (let i = 0; i < 4; i++) fs.writeSync(fd, block);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  const diskWrite = ms(diskStart);
  const readStart = performance.now();
  const read = fs.readFileSync(file);
  assert.equal(read.length, diskBytes);
  assert.equal(read[0], 0x5a);
  assert.equal(read[read.length - 1], 0x5a);
  const diskRead = ms(readStart);
  const stat = fs.statSync(file);
  fs.unlinkSync(file);
  const usage = process.resourceUsage();
  const fsStat = fs.statfsSync(work);
  return [{ name: 'synthetic CPU/memory/disk (not capacity)', status: 'PASS', cpuHashedMiB: 128, cpuWallMs: cpuWall, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000), rssStartMiB: Math.round(rssStart / 1024 / 1024), rssEndMiB: Math.round(process.memoryUsage().rss / 1024 / 1024), maxRssMiB: Math.round(usage.maxRSS / 1024), diskWriteMiB: stat.size / 1024 / 1024, diskWriteFsyncMs: diskWrite, diskReadMs: diskRead, fsAvailableGiB: Number((fsStat.bavail * fsStat.bsize / 1024 / 1024 / 1024).toFixed(2)) }];
}

async function main() {
  const mode = process.argv[2] || 'all';
  for (const key of integrationNames) process.env[key] = '';
  Object.assign(process.env, { NODE_ENV: 'test', MODE: 'mock', RESTORE_DRILL: '1', BILLING_ENFORCEMENT: 'off', LOG_TO_FILE: '0', LOG_LEVEL: 'error', COOKIE_SECURE: '0', TRUST_PROXY: '0' });
  const model = path.join(root, 'tessdata/eng.traineddata.gz');
  if (!fs.existsSync(model)) throw new Error('Tracked English OCR model missing; refusing to download');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-hosting-proof-'));
  fs.chmodSync(work, 0o700);
  fs.mkdirSync(path.join(work, 'tessdata'), { recursive: true, mode: 0o700 });
  fs.copyFileSync(model, path.join(work, 'tessdata/eng.traineddata.gz'));
  fs.chmodSync(path.join(work, 'tessdata/eng.traineddata.gz'), 0o600);
  const previousCwd = process.cwd();
  process.chdir(work);
  const started = new Date().toISOString();
  const output = { schema: 'ars-hosting-proof-v1', started, synthetic: true, node: process.version, arch: process.arch, platform: process.platform, osRelease: os.release(), cpuCount: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length, totalMemoryMiB: Math.round(os.totalmem() / 1024 / 1024), checks: [] };
  try {
    if (mode === 'native' || mode === 'all') output.checks.push(...await native());
    if (mode === 'extraction' || mode === 'all') output.checks.push(...await extraction());
    if (mode === 'server' || mode === 'all') output.checks.push(...await serverProof(work));
    if (mode === 'workers' || mode === 'all') output.checks.push(...await workers(work));
    if (mode === 'resources' || mode === 'all') output.checks.push(...await resources(work));
    if (!['native', 'extraction', 'server', 'workers', 'resources', 'all'].includes(mode)) throw new Error(`unknown mode: ${mode}`);
    output.finished = new Date().toISOString();
    output.summary = { pass: output.checks.filter((x) => x.status === 'PASS').length, fail: output.checks.filter((x) => x.status === 'FAIL').length };
    console.log(JSON.stringify(output, null, 2));
    if (output.summary.fail) process.exitCode = 2;
  } finally {
    process.chdir(previousCwd);
    fs.rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(safeError(error)); process.exitCode = 1; });
