'use strict';

const PDFJS_WORKER =
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const METER_RADIUS = 52;
const METER_CIRCUMFERENCE = 2 * Math.PI * METER_RADIUS;

const els = {
  themeToggle: document.getElementById('themeToggle'),
  skills: document.getElementById('skills'),
  chips: document.getElementById('skillChips'),
  dropzone: document.getElementById('dropzone'),
  fileInput: document.getElementById('fileInput'),
  fileCard: document.getElementById('fileCard'),
  fileName: document.getElementById('fileName'),
  fileSize: document.getElementById('fileSize'),
  removeFile: document.getElementById('removeFile'),
  analyzeBtn: document.getElementById('analyzeBtn'),
  errorBox: document.getElementById('errorBox'),
  errorTitle: document.getElementById('errorTitle'),
  errorDetail: document.getElementById('errorDetail'),
  result: document.getElementById('result'),
  candidateName: document.getElementById('candidateName'),
  verdict: document.getElementById('verdict'),
  meter: document.getElementById('meter'),
  meterRing: document.getElementById('meterRing'),
  meterScore: document.getElementById('meterScore'),
  summary: document.getElementById('summary'),
  strongList: document.getElementById('strongList'),
  weakList: document.getElementById('weakList'),
  skillList: document.getElementById('skillList'),
  highlightList: document.getElementById('highlightList'),
  recommendation: document.getElementById('recommendation'),
  resetBtn: document.getElementById('resetBtn'),
  overlay: document.getElementById('overlay'),
  overlayText: document.getElementById('overlayText'),
  connectionNotice: document.getElementById('connectionNotice'),
  modelNote: document.getElementById('modelNote')
};

let selectedFile = null;
let isBusy = false;
let waitTimer = null;

class AppError extends Error {}

if (window.pdfjsLib) {
  window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
}

initTheme();
bindEvents();
updateAnalyzeState();
checkServer();

function initTheme() {
  const forced = new URLSearchParams(window.location.search).get('theme');
  if (forced === 'light' || forced === 'dark') {
    setTheme(forced, false);
    return;
  }

  let saved = null;
  try {
    saved = localStorage.getItem('hirelens-theme');
  } catch {
    saved = null;
  }
  const prefersDark =
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  setTheme(saved === 'dark' || saved === 'light' ? saved : prefersDark ? 'dark' : 'light', false);
}

function setTheme(theme, persist) {
  document.documentElement.dataset.theme = theme;
  els.themeToggle.setAttribute(
    'aria-label',
    theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'
  );
  if (persist) {
    try {
      localStorage.setItem('hirelens-theme', theme);
    } catch {
      /* storage may be unavailable */
    }
  }
}

async function checkServer() {
  if (window.location.protocol === 'file:') {
    els.connectionNotice.classList.remove('hidden');
    return;
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const response = await fetch('/api/config', {
      cache: 'no-store',
      signal: controller.signal
    });
    clearTimeout(timer);
    if (!response.ok) throw new Error('Server unavailable');
    els.connectionNotice.classList.add('hidden');
  } catch {
    els.connectionNotice.classList.remove('hidden');
  }
}

function bindEvents() {
  els.themeToggle.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    setTheme(next, true);
  });

  els.chips.addEventListener('click', (event) => {
    const chip = event.target.closest('.chip');
    if (!chip) return;
    els.skills.value = chip.dataset.skills || '';
    updateAnalyzeState();
    els.skills.focus();
  });

  els.skills.addEventListener('input', updateAnalyzeState);

  els.dropzone.addEventListener('click', (event) => {
    if (event.target === els.fileInput) return;
    els.fileInput.click();
  });
  els.dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      els.fileInput.click();
    }
  });

  els.fileInput.addEventListener('change', () => {
    handleFiles(els.fileInput.files);
  });

  ['dragenter', 'dragover'].forEach((type) => {
    els.dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      els.dropzone.classList.add('dragover');
    });
  });

  ['dragleave', 'dragend'].forEach((type) => {
    els.dropzone.addEventListener(type, () => {
      els.dropzone.classList.remove('dragover');
    });
  });

  els.dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    els.dropzone.classList.remove('dragover');
    if (event.dataTransfer) handleFiles(event.dataTransfer.files);
  });

  els.removeFile.addEventListener('click', clearFile);
  els.analyzeBtn.addEventListener('click', analyze);
  els.resetBtn.addEventListener('click', resetScreening);
}

function updateAnalyzeState() {
  const ready = !!selectedFile && els.skills.value.trim().length > 0 && !isBusy;
  els.analyzeBtn.disabled = !ready;
}

function handleFiles(fileList) {
  const file = fileList && fileList[0];
  if (!file) return;

  hideError();

  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!isPdf) {
    showError('Please upload a PDF file. Other formats are not supported.');
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    showError('That PDF is larger than 10 MB. Please upload a smaller file.');
    return;
  }
  if (file.size === 0) {
    showError('That file looks empty. Please try another PDF.');
    return;
  }

  selectedFile = file;
  els.fileName.textContent = file.name;
  els.fileSize.textContent = formatBytes(file.size);
  els.fileCard.classList.remove('hidden');
  els.dropzone.classList.add('hidden');
  updateAnalyzeState();
}

function clearFile() {
  selectedFile = null;
  els.fileInput.value = '';
  els.fileCard.classList.add('hidden');
  els.dropzone.classList.remove('hidden');
  updateAnalyzeState();
}

function resetScreening() {
  hideError();
  clearFile();
  els.result.classList.add('hidden');
  els.skills.focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function analyze() {
  if (isBusy) return;

  if (window.location.protocol === 'file:') {
    showError(
      'This page was opened as a local file, so it cannot reach the screening server. Run "npm start" in the project folder and open http://localhost:3000 instead.'
    );
    return;
  }

  hideError();

  const skills = els.skills.value.trim();
  if (!skills) {
    showError('Please enter the technical skills you are hiring for.');
    els.skills.focus();
    return;
  }
  if (!selectedFile) {
    showError('Please upload a PDF resume first.');
    return;
  }

  isBusy = true;
  updateAnalyzeState();
  els.result.classList.add('hidden');
  showOverlay('Reading your PDF…');

  try {
    const resumeText = await extractPdfText(selectedFile, (page, total) => {
      setOverlay(`Reading page ${page} of ${total}…`);
    });

    if (resumeText.replace(/\s/g, '').length < 60) {
      throw new AppError(
        'We could not find readable text in this PDF. It may be a scanned image — please upload a text-based PDF.'
      );
    }

    setOverlay('Analyzing against your requirements…');
    startWaitMessages();

    let response;
    try {
      response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ skills, resumeText, fileName: selectedFile.name })
      });
    } catch {
      throw new AppError(
        'Could not reach the screening server. Make sure it is running ("npm start") and open http://localhost:3000 — not the HTML file directly.'
      );
    }

    const rawBody = await response.text();
    let data = {};
    if (rawBody) {
      try {
        data = JSON.parse(rawBody);
      } catch {
        data = {};
      }
    }

    if (!response.ok) {
      const parts = [
        data.error ||
          `The screening server returned an unexpected response (HTTP ${response.status}). Open the app via http://localhost:3000.`
      ];
      if (data.details) parts.push(data.details);
      throw new AppError(parts.join(' '));
    }

    if (!data || typeof data !== 'object' || typeof data.hiringMeter === 'undefined') {
      throw new AppError(
        'The screening server returned an unexpected response. Make sure you are using http://localhost:3000.'
      );
    }

    renderResult(data);
  } catch (err) {
    if (err instanceof AppError) {
      showError(err.message);
    } else {
      console.error(err);
      showError(
        'Something went wrong while analyzing the resume. Please check your connection and try again.'
      );
    }
  } finally {
    isBusy = false;
    hideOverlay();
    updateAnalyzeState();
  }
}

async function extractPdfText(file, onProgress) {
  if (!window.pdfjsLib) {
    throw new AppError(
      'The PDF engine could not load. Check your internet connection and reload the page.'
    );
  }

  let buffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new AppError('The file could not be read. Please try another PDF.');
  }

  let pdf;
  try {
    pdf = await window.pdfjsLib.getDocument({ data: new Uint8Array(buffer) }).promise;
  } catch {
    throw new AppError('This PDF could not be opened. It may be corrupted or password-protected.');
  }

  const pages = [];
  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    if (onProgress) onProgress(pageNumber, pdf.numPages);
    const page = await pdf.getPage(pageNumber);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => (item.str || '').trim())
      .filter(Boolean)
      .join(' ');
    pages.push(text);
  }

  return pages.join('\n\n').replace(/[ \t]+/g, ' ').trim();
}

function renderResult(data) {
  const score = Math.max(0, Math.min(100, Math.round(Number(data.hiringMeter) || 0)));
  const level = score >= 75 ? 'good' : score >= 50 ? 'warn' : 'bad';

  els.candidateName.textContent = data.candidateName || 'Candidate';
  els.verdict.textContent = data.verdict || verdictForScore(score);
  els.verdict.className = 'verdict ' + level;
  els.meter.dataset.level = level;
  els.meter.setAttribute('aria-label', `Hiring Meter score: ${score} out of 100`);
  els.summary.textContent = data.summary || 'No summary was returned for this resume.';

  animateMeter(score);

  fillPoints(els.strongList, data.strongPoints, 'No strong points were identified.');
  fillPoints(els.weakList, data.weakPoints, 'No weak points were identified.');
  fillSkills(data.skillMatch);
  fillHighlights(data.experienceHighlights);

  els.recommendation.textContent =
    data.recommendation || 'No recommendation was returned for this resume.';

  if (data.model && els.modelNote) {
    const shortModel = String(data.model).split('/').pop().replace(/:free$/, '');
    els.modelNote.textContent = `Analyzed with ${shortModel}`;
  }

  els.result.classList.remove('hidden');
  els.result.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function animateMeter(score) {
  els.meterRing.style.strokeDasharray = String(METER_CIRCUMFERENCE);
  els.meterRing.style.strokeDashoffset = String(METER_CIRCUMFERENCE);
  els.meterScore.textContent = '0';

  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      els.meterRing.style.strokeDashoffset = String(
        METER_CIRCUMFERENCE * (1 - score / 100)
      );
    });
  });

  const start = performance.now();
  const duration = 1000;
  const tick = (now) => {
    const progress = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - progress, 3);
    els.meterScore.textContent = String(Math.round(eased * score));
    if (progress < 1) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function verdictForScore(score) {
  if (score >= 85) return 'Strong Match';
  if (score >= 70) return 'Good Match';
  if (score >= 50) return 'Partial Match';
  return 'Weak Match';
}

function fillPoints(list, items, emptyText) {
  list.innerHTML = '';
  const arr = Array.isArray(items) ? items : [];

  if (!arr.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = emptyText;
    list.appendChild(li);
    return;
  }

  for (const item of arr) {
    const li = document.createElement('li');
    if (item && typeof item === 'object') {
      const title = document.createElement('strong');
      title.textContent = item.title || 'Point';
      li.appendChild(title);

      if (item.detail) {
        const detail = document.createElement('span');
        detail.textContent = item.detail;
        li.appendChild(detail);
      }
    } else {
      li.className = 'point-text';
      li.textContent = String(item);
    }
    list.appendChild(li);
  }
}

function fillSkills(items) {
  els.skillList.innerHTML = '';
  const arr = Array.isArray(items) ? items : [];

  if (!arr.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No skill comparisons were returned.';
    els.skillList.appendChild(li);
    return;
  }

  const statuses = ['matched', 'partial', 'missing'];

  for (const item of arr) {
    const status = statuses.includes(item.status) ? item.status : 'partial';

    const li = document.createElement('li');
    li.className = 'skill-item';

    const pill = document.createElement('span');
    pill.className = 'skill-pill ' + status;
    pill.textContent = status;

    const body = document.createElement('div');
    body.className = 'skill-body';

    const name = document.createElement('div');
    name.className = 'skill-name';
    name.textContent = item.skill || 'Skill';
    body.appendChild(name);

    if (item.evidence) {
      const evidence = document.createElement('p');
      evidence.className = 'skill-evidence';
      evidence.textContent = item.evidence;
      body.appendChild(evidence);
    }

    li.append(pill, body);
    els.skillList.appendChild(li);
  }
}

function fillHighlights(items) {
  els.highlightList.innerHTML = '';
  const arr = Array.isArray(items) ? items : [];

  if (!arr.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No experience highlights were returned.';
    els.highlightList.appendChild(li);
    return;
  }

  for (const item of arr) {
    const li = document.createElement('li');
    li.textContent = String(item);
    els.highlightList.appendChild(li);
  }
}

function showOverlay(text) {
  els.overlayText.textContent = text;
  els.overlay.classList.remove('hidden');
}

function setOverlay(text) {
  els.overlayText.textContent = text;
}

function startWaitMessages() {
  const messages = [
    'Comparing skills with the requirements…',
    'Weighing demonstrated strengths and gaps…',
    'Calculating the Hiring Meter…'
  ];
  let index = 0;
  clearInterval(waitTimer);
  waitTimer = setInterval(() => {
    index = (index + 1) % messages.length;
    els.overlayText.textContent = messages[index];
  }, 2800);
}

function hideOverlay() {
  clearInterval(waitTimer);
  waitTimer = null;
  els.overlay.classList.add('hidden');
}

function showError(message) {
  els.errorTitle.textContent = 'Could not complete the screening';
  els.errorDetail.textContent = message;
  els.errorBox.classList.remove('hidden');
}

function hideError() {
  els.errorBox.classList.add('hidden');
  els.errorDetail.textContent = '';
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
