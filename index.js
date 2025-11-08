require('dotenv').config();
const express = require('express');
const multer = require('multer');
const fs = require('fs');
const axios = require('axios');
const path = require('path');
const cors = require('cors');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');

// --- Setup ---
ffmpeg.setFfmpegPath(ffmpegPath);

const app = express();
app.use(express.json());
app.use(cors({ origin: '*' }));

// --- Configuration & Initialization ---
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const upload = multer({ dest: uploadDir });

const WIT_TOKEN = process.env.WIT_AI_TOKEN;
if (!WIT_TOKEN) {
  console.error('FATAL ERROR: WIT_AI_TOKEN is not set in your .env file.');
  process.exit(1);
}

// --- Helper Functions ---

function readFileBuffer(filepath) {
  console.log(`[readFileBuffer] Reading buffer from: ${filepath}`);
  const buffer = fs.readFileSync(filepath);
  console.log(`[readFileBuffer] Buffer read successfully. Size: ${buffer.length} bytes.`);
  return buffer;
}

function convertWebmToWav(inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    console.log(`[ffmpeg] Starting conversion: ${inputPath} -> ${outputPath}`);
    ffmpeg(inputPath)
      .toFormat('wav')
      .on('end', () => {
        console.log('[ffmpeg] Conversion finished successfully.');
        resolve(outputPath);
      })
      .on('error', (err) => {
        console.error('[ffmpeg] FATAL CONVERSION ERROR:', err.message);
        reject(new Error(`FFmpeg conversion failed: ${err.message}`));
      })
      .save(outputPath);
  });
}

/**
 * FINAL, ROBUST PARSER for the Wit.ai Speech API.
 * This function finds the last valid 'text' property in the entire stream.
 * @param {Buffer} data - The raw response buffer from Wit.ai.
 * @returns {string} The extracted final transcription text.
 */
function parseWitSpeechResponse(data) {
  const responseString = data.toString();
  console.log('[Wit.ai Raw Response]:\n', responseString);
  const lines = responseString.split(/\r?\n/).filter(line => line.trim() !== '');

  let lastFoundTranscription = ''; // This will hold our final answer

  for (const line of lines) {
    try {
      const parsedLine = JSON.parse(line);
      // If this line of the stream has a 'text' property...
      if (typeof parsedLine.text === 'string') {
        // ...we update our variable with its value.
        // By the end of the loop, this will be the text from the final object.
        lastFoundTranscription = parsedLine.text;
      }
    } catch (e) {
      // It's normal for some lines not to be JSON, so we ignore errors.
    }
  }

  // Return the very last text we found in the stream.
  return lastFoundTranscription;
}


function simpleProcessor(text, lang) {
    const t = (text || '').toLowerCase().trim();
    if (!t) return { intent: 'empty', reply: 'No speech was detected in the audio.' };
    if (t.includes('weather')) return { intent: 'weather_query', reply: `Weather query detected (lang=${lang})` };
    if (t.includes('hello') || t.includes('hi')) return { intent: 'greeting', reply: lang && lang.startsWith('hi') ? 'नमस्ते!' : 'Hello!' };
    return { intent: 'fallback', reply: `You said: "${text}"` };
}

// --- API Endpoint ---

app.post('/transcribe', upload.single('audio'), async (req, res) => {
  let originalFilePath = null;
  let convertedFilePath = null;

  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Audio file is required (form field name: "audio").' });
    }

    originalFilePath = req.file.path;
    console.log(`\n--- New Request ---`);
    console.log('[Upload] File received:', {
      fieldname: req.file.fieldname,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      path: originalFilePath,
      size: req.file.size,
    });

    let filePathToSend = originalFilePath;
    let mimeTypeForWit = req.file.mimetype;

    if (req.file.mimetype === 'audio/webm' || path.extname(req.file.originalname).toLowerCase() === '.webm') {
      convertedFilePath = originalFilePath + '.wav';
      await convertWebmToWav(originalFilePath, convertedFilePath);
      filePathToSend = convertedFilePath;
      mimeTypeForWit = 'audio/wav';
    }

    const buffer = readFileBuffer(filePathToSend);

    console.log(`[Wit.ai] Sending request with Content-Type: ${mimeTypeForWit}`);

    const witSpeechUrl = `https://api.wit.ai/speech?v=20240523`;
    const speechResp = await axios.post(witSpeechUrl, buffer, {
      headers: {
        'Authorization': `Bearer ${WIT_TOKEN}`,
        'Content-Type': mimeTypeForWit,
      },
      timeout: 60000,
      responseType: 'arraybuffer',
    });

    // We now use the REAL parser function again.
    const transcription = parseWitSpeechResponse(speechResp.data);

    console.log(`[Wit.ai Parsed Transcription]: "${transcription}"`);
    
    const userLang = (req.body.language || 'auto').toLowerCase();
    let detectedLanguage = null;
    if (userLang !== 'auto') {
        detectedLanguage = userLang;
    } else if (transcription) {
        const langUrl = `https://api.wit.ai/language?v=20240523&q=${encodeURIComponent(transcription)}`;
        const langResp = await axios.get(langUrl, { headers: { Authorization: `Bearer ${WIT_TOKEN}` } });
        if (langResp.data.detected_locales && langResp.data.detected_locales.length > 0) {
            detectedLanguage = langResp.data.detected_locales[0].locale || null;
        }
    }
    console.log(`[Language Detection] Detected: ${detectedLanguage || 'N/A'}`);

    const processed = simpleProcessor(transcription, detectedLanguage);
    res.json({ transcription, language: detectedLanguage, processed });

  } catch (err) {
    let errorMessage = 'An internal server error occurred.';
    if (err.response) {
      const errorData = err.response.data.toString();
      console.error('AXIOS ERROR:', errorData);
      errorMessage = errorData;
    } else {
      console.error('GENERAL ERROR:', err.message);
      errorMessage = err.message;
    }
    res.status(500).json({ error: 'internal_error', details: errorMessage });

  } finally {
    // Re-enable this in production
    /*
    if (originalFilePath) fs.unlink(originalFilePath, () => {});
    if (convertedFilePath) fs.unlink(convertedFilePath, () => {});
    */
  }
});

// --- Server Start ---
const PORT = process.env.PORT || 4000;
app.listen(PORT, () => console.log(`Server running on http://localhost:${PORT}`));