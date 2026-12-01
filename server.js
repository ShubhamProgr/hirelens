'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY_BYTES = 3 * 1024 * 1024;
const MAX_RESUME_CHARS = 60000;
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

function loadEnv(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (!(key in process.env)) process.env[key] = value;
    }
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

loadEnv(path.join(ROOT, '.env'));

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.OPENROUTER_API_KEY || '';
const MODEL = process.env.OPENROUTER_MODEL || 'google/gemma-4-31b-it:free';
const FALLBACK_MODELS = (
  process.env.OPENROUTER_FALLBACK_MODELS ||
  process.env.OPENROUTER_FALLBACK_MODEL ||
  ''
)
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body is too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function stripCodeFences(text) {
  let value = String(text).trim();
  const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) value = fenced[1].trim();
  const start = value.indexOf('{');
  const end = value.lastIndexOf('}');
  if (start !== -1 && end !== -1 && end > start) {
    value = value.slice(start, end + 1);
  }
  return value;
}

function parseModelJson(text) {
  const cleaned = stripCodeFences(text);
  try {
    return JSON.parse(cleaned);
  } catch {
    // Try to repair trailing commas and smart quotes before giving up.
    try {
      const repaired = cleaned
        .replace(/[“”]/g, '"')
        .replace(/[‘’]/g, "'")
        .replace(/,\s*([}\]])/g, '$1');
      return JSON.parse(repaired);
    } catch {
      return null;
    }
  }
}

function asText(value) {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return String(value);
  return '';
}

function asStringArray(value, limit) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object') {
        const title = asText(item.title || item.name || item.point || item.highlight);
        const detail = asText(item.detail || item.description || item.explanation);
        if (title && detail) return { title, detail };
        if (title || detail) return title || detail;
      }
      return '';
    })
    .filter(Boolean)
    .slice(0, limit);
}

function normalizeStatus(value) {
  const status = asText(value).toLowerCase();
  if (status.includes('match') && !status.includes('mis')) return 'matched';
  if (status.includes('partial') || status.includes('some') || status.includes('weak')) {
    if (status.includes('partial')) return 'partial';
  }
  if (status.includes('missing') || status.includes('none') || status.includes('absent')) {
    return 'missing';
  }
  if (status === 'yes' || status === 'true') return 'matched';
  if (status === 'no' || status === 'false') return 'missing';
  return status ? 'partial' : 'missing';
}

function normalizeReport(report, fallbackName) {
  const score = Math.max(0, Math.min(100, Math.round(Number(report.hiringMeter) || 0)));
  const skillMatch = Array.isArray(report.skillMatch)
    ? report.skillMatch
        .map((item) => {
          if (!item || typeof item !== 'object') return null;
          const skill = asText(item.skill || item.name);
          if (!skill) return null;
          return {
            skill,
            status: normalizeStatus(item.status || item.match),
            evidence: asText(item.evidence || item.detail || item.note)
          };
        })
        .filter(Boolean)
        .slice(0, 40)
    : [];

  return {
    candidateName: asText(report.candidateName || report.name) || fallbackName || 'Candidate',
    hiringMeter: score,
    verdict: asText(report.verdict) || verdictForScore(score),
    summary: asText(report.summary),
    strongPoints: asStringArray(report.strongPoints || report.strengths, 8),
    weakPoints: asStringArray(report.weakPoints || report.weaknesses, 8),
    skillMatch,
    experienceHighlights: asStringArray(
      report.experienceHighlights || report.highlights,
      8
    ),
    recommendation: asText(report.recommendation)
  };
}

function verdictForScore(score) {
  if (score >= 85) return 'Strong Match';
  if (score >= 70) return 'Good Match';
  if (score >= 50) return 'Partial Match';
  return 'Weak Match';
}

function stripExtension(name) {
  return String(name || '').replace(/\.[^.]+$/, '').trim();
}

function buildMessages(skills, resumeText, fileName) {
  const system =
    'You are HireLens, an expert technical recruiter and resume evaluator. ' +
    'You evaluate resumes strictly against the technical skills an employer is hiring for. ' +
    'Be objective, evidence-based, and concise. Base every claim only on the resume text provided. ' +
    'Never invent experience, employers, dates, or skills. ' +
    'Always respond with a single valid JSON object and nothing else: no markdown, no code fences, no commentary.';

  const user = `HIRING REQUIREMENTS — technical skills the employer is hiring for:
${skills}

RESUME (file: ${fileName}):
"""
${resumeText}
"""

Evaluate the resume against the hiring requirements and return ONLY a JSON object with exactly these keys:
{
  "candidateName": "candidate full name, or 'Unknown' if not found",
  "hiringMeter": 0,
  "verdict": "Strong Match | Good Match | Partial Match | Weak Match",
  "summary": "2-3 sentence overall assessment",
  "strongPoints": [{ "title": "short label", "detail": "specific evidence from the resume" }],
  "weakPoints": [{ "title": "short label", "detail": "specific gap or concern" }],
  "skillMatch": [{ "skill": "one of the hiring skills", "status": "matched | partial | missing", "evidence": "short justification from the resume" }],
  "experienceHighlights": ["2-4 notable, relevant achievements"],
  "recommendation": "2-3 actionable sentences telling the recruiter what to verify or do next"
}

Rules:
- hiringMeter must be an integer from 0 to 100. Do not return a string.
- Include EVERY skill listed in the hiring requirements inside skillMatch, using the exact skill names.
- strongPoints and weakPoints must each contain 3 to 5 items.
- Score guide: 85-100 excellent alignment; 70-84 good with minor gaps; 50-69 partial fit; 0-49 weak fit.
- Be demanding but fair. Reward demonstrated, relevant experience over keyword stuffing.
- Output valid JSON only.`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

function extractOpenRouterError(raw) {
  try {
    const data = JSON.parse(raw);
    const message = data?.error?.message || data?.message;
    const providerMessage = data?.error?.metadata?.raw;
    if (providerMessage) return String(providerMessage);
    if (message) return String(message);
  } catch {
    /* ignore */
  }
  return raw.slice(0, 400);
}

async function callOpenRouter(payload, maxAttempts = 3) {
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let response;
    try {
      response = await fetch(OPENROUTER_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'http://localhost:' + PORT,
          'X-Title': 'HireLens'
        },
        body: JSON.stringify(payload)
      });
    } catch (err) {
      return { networkError: err };
    }

    if (response.status !== 429 || attempt === maxAttempts) {
      return { response };
    }

    const retryAfter = Number(response.headers.get('retry-after'));
    const waitMs =
      Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 8000)
        : 1500 * attempt;

    await response.text().catch(() => '');
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }

  return { networkError: new Error('OpenRouter did not respond.') };
}

async function handleAnalyze(req, res) {
  if (!API_KEY) {
    return sendJson(res, 500, {
      error: 'Server is missing OPENROUTER_API_KEY. Add it to the .env file and restart the server.'
    });
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return sendJson(res, 400, { error: 'Invalid request body.' });
  }

  const skills = typeof body.skills === 'string' ? body.skills.trim() : '';
  const resumeText = typeof body.resumeText === 'string' ? body.resumeText.trim() : '';
  const fileName = typeof body.fileName === 'string' ? body.fileName : 'resume.pdf';

  if (skills.length < 2) {
    return sendJson(res, 400, {
      error: 'Please tell us which technical skills you are hiring for.'
    });
  }
  if (resumeText.length < 40) {
    return sendJson(res, 400, {
      error: 'The resume text is too short to analyze. Please upload a text-based PDF.'
    });
  }

  const payload = {
    model: MODEL,
    temperature: 0.2,
    max_tokens: 1800,
    messages: buildMessages(skills, resumeText.slice(0, MAX_RESUME_CHARS), fileName)
  };

  const candidates = [MODEL, ...FALLBACK_MODELS].filter(
    (model, index, list) => model && list.indexOf(model) === index
  );

  let modelUsed = MODEL;
  let result;

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    const isLast = index === candidates.length - 1;
    modelUsed = candidate;
    result = await callOpenRouter(
      { ...payload, model: candidate },
      index === 0 ? 3 : 2
    );

    if (result.networkError) break;
    if (result.response.status !== 429 || isLast) break;

    await result.response.text().catch(() => '');
  }

  const { response, networkError } = result;

  if (networkError) {
    return sendJson(res, 502, {
      error: 'Could not reach OpenRouter. Check your internet connection.',
      details: networkError.message
    });
  }

  const raw = await response.text();

  if (!response.ok) {
    const details = extractOpenRouterError(raw);
    const error =
      response.status === 429
        ? 'The free AI model is temporarily rate-limited. Wait a minute and try again, or change OPENROUTER_MODEL in .env.'
        : `OpenRouter returned status ${response.status}.`;
    return sendJson(res, 502, { error, details });
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return sendJson(res, 502, {
      error: 'OpenRouter returned an unexpected response.',
      details: raw.slice(0, 400)
    });
  }

  const message = data?.choices?.[0]?.message || {};
  const content = asText(message.content) || asText(message.reasoning);

  if (!content) {
    return sendJson(res, 502, {
      error: 'The AI returned an empty response. Please try again.'
    });
  }

  const parsed = parseModelJson(content);
  if (!parsed) {
    return sendJson(res, 502, {
      error: 'Could not parse the AI response. Please try again.',
      details: content.slice(0, 600)
    });
  }

  const report = normalizeReport(parsed, stripExtension(fileName));
  return sendJson(res, 200, { ...report, model: modelUsed });
}

async function serveStatic(req, res, pathname) {
  let urlPath;
  try {
    urlPath = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad request');
  }

  if (urlPath === '/') urlPath = '/index.html';

  const filePath = path.resolve(PUBLIC_DIR, '.' + urlPath);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  if (stat.isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }

  const ext = path.extname(filePath).toLowerCase();
  const noCache = ext === '.html' || ext === '.css' || ext === '.js';
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': noCache ? 'no-cache, must-revalidate' : 'public, max-age=3600'
  });

  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    res.destroy();
  });
  stream.pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

  try {
    if (url.pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, { model: MODEL });
    }

    if (url.pathname === '/api/analyze') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      return await handleAnalyze(req, res);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }

    return await serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error('Unhandled error:', err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Something went wrong on the server.' });
    } else {
      res.destroy();
    }
  }
});

server.listen(PORT, () => {
  console.log(`HireLens running at http://localhost:${PORT}`);
  console.log(`Model: ${MODEL}`);
  if (!API_KEY) {
    console.warn('Warning: OPENROUTER_API_KEY is not set. Add it to .env and restart.');
  }
});
