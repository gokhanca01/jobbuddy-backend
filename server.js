const express = require('express');
const cors = require('cors');
const Anthropic = require('@anthropic-ai/sdk');
const multer = require('multer');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Multer for file uploads (CV parsing)
const upload = multer({ dest: 'uploads/', limits: { fileSize: 10 * 1024 * 1024 } });

app.use(cors({
  origin: '*', // Restrict this in production
  methods: ['GET', 'POST', 'DELETE'],
  allowedHeaders: ['Content-Type', 'x-api-key']
}));
app.use(express.json({ limit: '10mb' }));

// ==================== MIDDLEWARE ====================
function requireApiKey(req, res, next) {
  const apiKey = req.headers['x-api-key'];
  if (!apiKey || !apiKey.startsWith('sk-ant-')) {
    return res.status(401).json({ error: 'Valid Anthropic API key required in x-api-key header' });
  }
  req.apiKey = apiKey;
  next();
}

// ==================== GENERATE ANSWER ====================
app.post('/api/generate', requireApiKey, async (req, res) => {
  const { question, fieldLabel, cvText, qaLibrary, tone, length } = req.body;

  if (!question) {
    return res.status(400).json({ error: 'question is required' });
  }

  try {
    const client = new Anthropic({ apiKey: req.apiKey });

    // Build context from Q&A library (find relevant past answers)
    const relevantQA = findRelevantQA(question, qaLibrary || []);

    // Build tone instructions
    const toneMap = {
      professional: 'formal, confident, and results-oriented',
      friendly: 'warm, personable, and enthusiastic',
      concise: 'brief, direct, and to the point'
    };
    const lengthMap = {
      short: '1-2 sentences (50-80 words)',
      medium: '2-4 sentences (100-200 words)',
      detailed: '4-6 sentences (200-350 words)'
    };

    const systemPrompt = `You are an expert job application writer helping a candidate fill in application forms. 
Your goal is to write compelling, personalized answers that get candidates hired.

Writing style: ${toneMap[tone] || toneMap.professional}
Answer length: ${lengthMap[length] || lengthMap.medium}

RULES:
- Write in first person as the candidate
- Be specific and use concrete examples from the CV when possible
- Avoid clichés and generic phrases like "I am a team player" without evidence
- Never mention that you are an AI or that this was auto-generated
- Output ONLY the answer text — no preamble, no quotes, no labels`;

    let userPrompt = `Please write an answer for this job application field:\n\nFIELD: "${fieldLabel || question}"\n\n`;

    if (cvText && cvText.length > 50) {
      userPrompt += `CANDIDATE'S CV:\n${cvText.slice(0, 3000)}\n\n`;
    }

    if (relevantQA.length > 0) {
      userPrompt += `RELEVANT PAST ANSWERS (use as reference for style and content):\n`;
      relevantQA.forEach(qa => {
        userPrompt += `Q: ${qa.question}\nA: ${qa.answer}\n\n`;
      });
    }

    userPrompt += `Now write the answer for: "${question}"`;

    const message = await client.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 600,
      system: systemPrompt,
      messages: [{ role: 'user', content: userPrompt }]
    });

    const answer = message.content[0].text.trim();
    res.json({ answer, tokensUsed: message.usage.input_tokens + message.usage.output_tokens });

  } catch (err) {
    console.error('Generation error:', err.message);
    if (err.status === 401) {
      return res.status(401).json({ error: 'Invalid Anthropic API key' });
    }
    res.status(500).json({ error: err.message || 'Failed to generate answer' });
  }
});

// ==================== PARSE CV ====================
app.post('/api/parse-cv', requireApiKey, upload.single('file'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'No file uploaded' });

  try {
    let text = '';
    const ext = path.extname(file.originalname).toLowerCase();

    if (ext === '.txt') {
      text = fs.readFileSync(file.path, 'utf-8');
    } else if (ext === '.pdf') {
      const pdfParse = require('pdf-parse');
      const dataBuffer = fs.readFileSync(file.path);
      const pdfData = await pdfParse(dataBuffer);
      text = pdfData.text;
    } else {
      fs.unlinkSync(file.path);
      return res.status(400).json({ error: 'Only .pdf and .txt files supported' });
    }

    fs.unlinkSync(file.path); // Clean up

    // Use Claude to extract and structure the CV
    const client = new Anthropic({ apiKey: req.apiKey });
    const message = await client.messages.create({
      model: 'claude-haiku-4-5-20251001',
      max_tokens: 2000,
      messages: [{
        role: 'user',
        content: `Extract and clean up this CV into a well-structured plain text format. 
Keep all information but remove formatting artifacts. 
Focus on: work experience, skills, education, achievements, and contact info.
Output only the cleaned CV text, nothing else.\n\nRAW CV:\n${text.slice(0, 8000)}`
      }]
    });

    const parsedCV = message.content[0].text.trim();
    res.json({ cv: parsedCV, charCount: parsedCV.length });

  } catch (err) {
    if (file && fs.existsSync(file.path)) fs.unlinkSync(file.path);
    console.error('CV parse error:', err.message);
    res.status(500).json({ error: err.message || 'Failed to parse CV' });
  }
});

// ==================== HEALTH CHECK ====================
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', version: '1.0.0', service: 'JobBuddy AI Backend' });
});

// ==================== HELPERS ====================
function findRelevantQA(question, library) {
  if (!library.length) return [];
  const qLower = question.toLowerCase();
  const keywords = qLower.split(/\s+/).filter(w => w.length > 3);

  // Score each Q&A by keyword overlap
  const scored = library.map(qa => {
    const qText = (qa.question || '').toLowerCase();
    const score = keywords.reduce((s, kw) => s + (qText.includes(kw) ? 1 : 0), 0);
    return { ...qa, score };
  });

  return scored
    .filter(qa => qa.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);
}

// ==================== START ====================
app.listen(PORT, () => {
  console.log(`\n🤖 JobBuddy AI Backend running on http://localhost:${PORT}`);
  console.log(`   Health check: http://localhost:${PORT}/api/health`);
  console.log(`\n   Endpoints:`);
  console.log(`   POST /api/generate    — Generate answer for a field`);
  console.log(`   POST /api/parse-cv    — Parse a CV file`);
  console.log(`   GET  /api/health      — Health check\n`);
});

module.exports = app;
