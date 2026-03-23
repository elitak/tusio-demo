'use strict';

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const { Server: TusServer, S3Store, EVENTS } = require('tus-node-server');
const Minio = require('minio');
const QRCode = require('qrcode');

// ---------------------------------------------------------------------------
// Configuration (from environment / .env)
// ---------------------------------------------------------------------------
const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_HOST = process.env.PUBLIC_HOST || `http://localhost:${PORT}`;

const MINIO_ENDPOINT = process.env.MINIO_ENDPOINT || 'localhost';
const MINIO_PORT = parseInt(process.env.MINIO_PORT || '9000', 10);
const MINIO_USE_SSL = process.env.MINIO_USE_SSL === 'true';
const MINIO_ACCESS_KEY = process.env.MINIO_ACCESS_KEY || 'minioadmin';
const MINIO_SECRET_KEY = process.env.MINIO_SECRET_KEY || 'minioadmin';
const MINIO_BUCKET = process.env.MINIO_BUCKET || 'uploads';
const MINIO_REGION = process.env.MINIO_REGION || 'us-east-1';

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const COUNTER_FILE = path.join(DATA_DIR, 'counter.json');
const MAPPINGS_FILE = path.join(DATA_DIR, 'mappings.json');

// ---------------------------------------------------------------------------
// Base-52 helpers
// Bijective base-52: counter 1 → 'a', 52 → 'Z', 53 → 'aa', …
// Alphabet: a-z (26) + A-Z (26) = 52 chars
// ---------------------------------------------------------------------------
const BASE52_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

function toBase52(n) {
  if (n < 1) throw new RangeError('n must be >= 1');
  let result = '';
  while (n > 0) {
    result = BASE52_ALPHABET[(n - 1) % 52] + result;
    n = Math.floor((n - 1) / 52);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Persistent counter & mapping store
// ---------------------------------------------------------------------------
function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function loadJSON(filePath, defaultValue) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return defaultValue;
  }
}

function saveJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

ensureDataDir();

let counter = loadJSON(COUNTER_FILE, { value: 0 }).value;
let mappings = loadJSON(MAPPINGS_FILE, {});

function nextShortId() {
  counter += 1;
  saveJSON(COUNTER_FILE, { value: counter });
  return toBase52(counter);
}

function storeMapping(shortId, uploadId) {
  mappings[shortId] = uploadId;
  mappings[`rev:${uploadId}`] = shortId; // reverse lookup
  saveJSON(MAPPINGS_FILE, mappings);
}

function getUploadIdByShortId(shortId) {
  return mappings[shortId] || null;
}

function getShortIdByUploadId(uploadId) {
  return mappings[`rev:${uploadId}`] || null;
}

// ---------------------------------------------------------------------------
// MinIO client (for presigned download URLs)
// ---------------------------------------------------------------------------
const minioClient = new Minio.Client({
  endPoint: MINIO_ENDPOINT,
  port: MINIO_PORT,
  useSSL: MINIO_USE_SSL,
  accessKey: MINIO_ACCESS_KEY,
  secretKey: MINIO_SECRET_KEY,
});

async function ensureBucket() {
  const exists = await minioClient.bucketExists(MINIO_BUCKET);
  if (!exists) {
    await minioClient.makeBucket(MINIO_BUCKET, MINIO_REGION);
    console.log(`Created bucket: ${MINIO_BUCKET}`);
  }
}

async function presignedGetUrl(fileId, expirySeconds = 7 * 24 * 60 * 60) {
  return minioClient.presignedGetObject(MINIO_BUCKET, fileId, expirySeconds);
}

// ---------------------------------------------------------------------------
// TUS server
// ---------------------------------------------------------------------------
const tusServer = new TusServer({ path: '/files' });

tusServer.datastore = new S3Store({
  accessKeyId: MINIO_ACCESS_KEY,
  secretAccessKey: MINIO_SECRET_KEY,
  bucket: MINIO_BUCKET,
  region: MINIO_REGION,
  endpoint: `${MINIO_USE_SSL ? 'https' : 'http'}://${MINIO_ENDPOINT}:${MINIO_PORT}`,
  s3ForcePathStyle: true,
  signatureVersion: 'v4',
});

tusServer.on(EVENTS.EVENT_UPLOAD_COMPLETE, (event) => {
  const uploadId = event.file.id;
  // Only assign a short ID once (idempotent)
  if (!getShortIdByUploadId(uploadId)) {
    const shortId = nextShortId();
    storeMapping(shortId, uploadId);
    console.log(`Upload complete: ${uploadId} → ${shortId}`);
  }
});

// ---------------------------------------------------------------------------
// Rate limiters
// ---------------------------------------------------------------------------
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many upload requests, please try again later.',
});

const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: 'Too many requests, please try again later.',
});

// ---------------------------------------------------------------------------
// Express app
// ---------------------------------------------------------------------------
const app = express();
app.use(express.json());

// Serve static files
app.use(express.static(path.join(__dirname, 'public')));

// Serve tus-js-client from node_modules via express.static
app.use('/tus.min.js', express.static(
  path.join(__dirname, 'node_modules/tus-js-client/dist/tus.min.js')
));

// --- TUS upload endpoint ---
// Express 5 requires named wildcards; handle /files and /files/:id with a regex route
app.all(/^\/files(\/.*)?$/, uploadLimiter, (req, res) => tusServer.handle(req, res));

// --- API: get info for a completed upload ---
// Client calls this after tus upload finishes, passing the upload URL
app.get('/api/info', apiLimiter, async (req, res) => {
  const { uploadUrl } = req.query;
  if (!uploadUrl) {
    return res.status(400).json({ error: 'uploadUrl query parameter required' });
  }

  // Extract the file ID from the upload URL (last path segment)
  const uploadId = uploadUrl.split('/').pop();
  if (!uploadId) {
    return res.status(400).json({ error: 'Could not extract upload ID from URL' });
  }

  const shortId = getShortIdByUploadId(uploadId);
  if (!shortId) {
    return res.status(404).json({ error: 'Upload not found or not yet complete' });
  }

  const shortUrl = `${PUBLIC_HOST}/${shortId}`;
  const qrCodeDataUrl = await QRCode.toDataURL(shortUrl, { width: 256 });

  return res.json({ shortId, shortUrl, qrCodeDataUrl });
});

// --- Short URL redirect ---
app.get('/:shortId', apiLimiter, async (req, res, next) => {
  const { shortId } = req.params;

  // Only handle base-52 identifiers; skip known paths and non-alpha strings
  if (shortId === 'files' || shortId === 'api' || !/^[a-zA-Z]+$/.test(shortId)) {
    return next();
  }

  const uploadId = getUploadIdByShortId(shortId);
  if (!uploadId) {
    return res.status(404).send('Short URL not found.');
  }

  try {
    const downloadUrl = await presignedGetUrl(uploadId);
    return res.redirect(302, downloadUrl);
  } catch (err) {
    console.error('Error generating presigned URL:', err);
    return res.status(500).send('Could not generate download URL.');
  }
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------
async function main() {
  try {
    await ensureBucket();
  } catch (err) {
    console.warn(`Warning: Could not connect to MinIO at startup: ${err.message}`);
    console.warn('Server will start anyway — uploads will fail until MinIO is reachable.');
  }

  app.listen(PORT, HOST, () => {
    console.log(`tusio-demo listening on http://${HOST}:${PORT}`);
    console.log(`Public URL: ${PUBLIC_HOST}`);
  });
}

main().catch(console.error);
