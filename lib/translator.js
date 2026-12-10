/**
 * Gemini Translator Module
 * Handles communication with Google Gemini API for translations
 */

/** Use `window.ST.*` for batcher helpers — destructuring would redeclare globals like `formatEntriesForAPI`. */

/**
 * Gemini API configuration
 */
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_GEMINI_MODEL = 'gemini-2.0-flash';

/**
 * Fallback models used when offline or before the API key is provided
 */
const FALLBACK_MODELS = [
    {
        id: 'gemini-2.0-flash',
        displayName: 'Gemini 2.0 Flash',
        description: 'Recommended: fast response, low latency, and high translation quality.',
        category: 'recommended',
        categoryLabel: '⚡ Fast & Recommended (Low Latency)',
        badge: '(Recommended - Fast)',
        disabled: false,
        order: 1
    },
    {
        id: 'gemini-2.0-flash-lite',
        displayName: 'Gemini 2.0 Flash-Lite',
        description: 'Ultra-fast and resource-efficient model with minimal wait times.',
        category: 'recommended',
        categoryLabel: '⚡ Fast & Recommended (Low Latency)',
        badge: '(Fastest - Low Latency)',
        disabled: false,
        order: 1
    },
    {
        id: 'gemini-1.5-flash',
        displayName: 'Gemini 1.5 Flash',
        description: 'Stable multimodal model with reliable throughput.',
        category: 'recommended',
        categoryLabel: '⚡ Fast & Recommended (Low Latency)',
        badge: '(Stable - Fast)',
        disabled: false,
        order: 1
    },
    {
        id: 'gemini-1.5-pro',
        displayName: 'Gemini 1.5 Pro',
        description: 'Advanced reasoning model with higher latency.',
        category: 'pro',
        categoryLabel: '🧠 Pro Models (Higher Quality / Slower)',
        badge: '(Pro - Higher Latency)',
        disabled: false,
        order: 2
    },
    {
        id: 'gemini-3.8-flash',
        displayName: 'Gemini 3.8 Flash',
        description: 'High demand / frequent 503 server overloaded errors.',
        category: 'busy',
        categoryLabel: '⚠️ High Traffic / Often Busy (503)',
        badge: '(Often Busy / 503 Overloaded)',
        disabled: true,
        order: 4
    },
    {
        id: 'gemini-2.5-flash',
        displayName: 'Gemini 2.5 Flash',
        description: 'Deprecated by Google API; no longer available to new users.',
        category: 'deprecated',
        categoryLabel: '🚫 Deprecated / Unavailable',
        badge: '(Deprecated)',
        disabled: true,
        order: 5
    },
    {
        id: 'gemini-2.5-pro',
        displayName: 'Gemini 2.5 Pro',
        description: 'Deprecated by Google API.',
        category: 'deprecated',
        categoryLabel: '🚫 Deprecated / Unavailable',
        badge: '(Deprecated)',
        disabled: true,
        order: 5
    }
];

/**
 * Language names mapping for prompts
 */
const LANGUAGE_NAMES = {
    afrikaans: 'Afrikaans',
    albanian: 'Albanian',
    amharic: 'Amharic',
    arabic: 'Arabic',
    armenian: 'Armenian',
    assamese: 'Assamese',
    azerbaijani: 'Azerbaijani',
    basque: 'Basque',
    belarusian: 'Belarusian',
    bengali: 'Bengali',
    bosnian: 'Bosnian',
    bulgarian: 'Bulgarian',
    burmese: 'Burmese (Myanmar)',
    catalan: 'Catalan',
    cebuano: 'Cebuano',
    chinese: 'Simplified Chinese',
    chinese_traditional: 'Traditional Chinese',
    corsican: 'Corsican',
    croatian: 'Croatian',
    czech: 'Czech',
    danish: 'Danish',
    dutch: 'Dutch',
    esperanto: 'Esperanto',
    estonian: 'Estonian',
    filipino: 'Filipino (Tagalog)',
    finnish: 'Finnish',
    french: 'French',
    galician: 'Galician',
    georgian: 'Georgian',
    german: 'German',
    greek: 'Greek',
    gujarati: 'Gujarati',
    haitian_creole: 'Haitian Creole',
    hausa: 'Hausa',
    hawaiian: 'Hawaiian',
    hebrew: 'Hebrew',
    hindi: 'Hindi',
    hmong: 'Hmong',
    hungarian: 'Hungarian',
    icelandic: 'Icelandic',
    igbo: 'Igbo',
    indonesian: 'Indonesian',
    irish: 'Irish (Gaeilge)',
    italian: 'Italian',
    japanese: 'Japanese',
    javanese: 'Javanese',
    kannada: 'Kannada',
    kazakh: 'Kazakh',
    khmer: 'Khmer (Cambodian)',
    kinyarwanda: 'Kinyarwanda',
    korean: 'Korean',
    kurdish: 'Kurdish (Kurmanji)',
    kyrgyz: 'Kyrgyz',
    lao: 'Lao',
    latin: 'Latin',
    latvian: 'Latvian',
    lithuanian: 'Lithuanian',
    luxembourgish: 'Luxembourgish',
    macedonian: 'Macedonian',
    malagasy: 'Malagasy',
    malay: 'Malay',
    malayalam: 'Malayalam',
    maltese: 'Maltese',
    maori: 'Maori',
    marathi: 'Marathi',
    mongolian: 'Mongolian',
    nepali: 'Nepali',
    norwegian: 'Norwegian',
    odia: 'Odia (Oriya)',
    pashto: 'Pashto',
    persian: 'Persian (Farsi)',
    polish: 'Polish',
    portuguese: 'Portuguese',
    punjabi: 'Punjabi',
    romanian: 'Romanian',
    russian: 'Russian',
    samoan: 'Samoan',
    scots_gaelic: 'Scots Gaelic',
    serbian: 'Serbian',
    sesotho: 'Sesotho',
    shona: 'Shona',
    sindhi: 'Sindhi',
    sinhala: 'Sinhala (Sinhalese)',
    slovak: 'Slovak',
    slovenian: 'Slovenian',
    somali: 'Somali',
    spanish: 'Spanish',
    sundanese: 'Sundanese',
    swahili: 'Swahili',
    swedish: 'Swedish',
    tajik: 'Tajik',
    tamil: 'Tamil',
    tatar: 'Tatar',
    telugu: 'Telugu',
    thai: 'Thai',
    turkish: 'Turkish',
    turkmen: 'Turkmen',
    ukrainian: 'Ukrainian',
    urdu: 'Urdu',
    uyghur: 'Uyghur',
    uzbek: 'Uzbek',
    vietnamese: 'Vietnamese',
    welsh: 'Welsh',
    xhosa: 'Xhosa',
    yiddish: 'Yiddish',
    yoruba: 'Yoruba',
    zulu: 'Zulu'
};

/**
 * Get the full language name for prompts
 * @param {string} langCode - Language code
 * @returns {string} Full language name
 */
function getLanguageName(langCode) {
    return LANGUAGE_NAMES[langCode] || langCode;
}

/**
 * Create the translation prompt for Gemini
 * @param {SubtitleEntry[]} entries - Entries to translate
 * @param {string} targetLang - Target language code
 * @param {SubtitleEntry[]} contextEntries - Previous entries for context
 * @param {SubtitleEntry[]} translatedContext - Previous translations
 * @returns {string} The prompt string
 */
function createTranslationPrompt(entries, targetLang, contextEntries = [], translatedContext = []) {
    const langName = getLanguageName(targetLang);

    let prompt = `You are a professional subtitle translator. Translate the following English subtitles to ${langName}.

CRITICAL RULES:
1. Translate ONLY the text, preserving the exact format
2. Keep the [number] markers exactly as they appear
3. Maintain the same number of subtitle entries
4. Use natural, conversational ${langName} appropriate for subtitles
5. Keep translations concise to fit on screen
6. Preserve any speaker labels or sound descriptions in brackets
7. Do NOT add any explanations or notes
8. Separate each translated entry with "---" on its own line

`;

    // Add context if available
    if (contextEntries.length > 0) {
        const contextStr = window.ST.formatContextForAPI(contextEntries, translatedContext);
        prompt += `PREVIOUS CONTEXT (for consistency):
${contextStr}

`;
    }

    prompt += `SUBTITLES TO TRANSLATE:
${window.ST.formatEntriesForAPI(entries)}

TRANSLATED SUBTITLES (in ${langName}):`;

    return prompt;
}

// Current model (can be changed at runtime)
let currentModel = DEFAULT_GEMINI_MODEL;

/**
 * Set the model to use
 * @param {string} model - Model name
 */
function setModel(model) {
    if (model) {
        currentModel = model.replace(/^models\//, '');
        console.log(`Model set to: ${currentModel}`);
    }
}

/**
 * Get the current model
 * @returns {string} Current model name
 */
function getModel() {
    return currentModel;
}

/**
 * Checks if a model is suitable for text/subtitle translation.
 * Filters out non-translation models:
 * - Embedding models (e.g. text-embedding-004, embedding-001)
 * - Image generation models (e.g. imagen-3, image-generation)
 * - Audio / Speech models (e.g. chirp, tts, speech)
 * - Attributed Question-Answering (e.g. aqa)
 * - Legacy PaLM models (e.g. text-bison, chat-bison)
 * - Tutoring/pedagogical specialized models (e.g. learnlm)
 * - Thinking models that output verbose chain-of-thought blocks (e.g. gemini-2.0-flash-thinking-exp)
 *
 * @param {object} m - Model object from API or fallback list
 * @returns {boolean} True if the model is a general-purpose Gemini text translation model
 */
function isTranslationModel(m) {
    if (!m) return false;
    const id = (m.name || m.id || '').replace(/^models\//, '').toLowerCase();
    const desc = (m.description || '').toLowerCase();
    const methods = m.supportedGenerationMethods;

    // 1. Must support generateContent if methods are provided
    if (Array.isArray(methods) && !methods.includes('generateContent')) {
        return false;
    }

    // 2. Must be a Gemini family model (excludes PaLM bison, etc.)
    if (!id.includes('gemini')) {
        return false;
    }

    // 3. Exclude non-text/specialized models
    const nonTranslationKeywords = [
        'embedding',
        'imagen',
        'image',
        'aqa',
        'bison',
        'chirp',
        'tts',
        'speech',
        'audio',
        'learnlm',
        'robotics',
        'thinking'
    ];

    for (const kw of nonTranslationKeywords) {
        if (id.includes(kw)) {
            return false;
        }
    }

    // 4. Check description for non-text specializations
    if (desc.includes('embedding') || desc.includes('image generation') || desc.includes('synthesize speech')) {
        return false;
    }

    return true;
}

/**
 * Classifies a model into organized categories with badges and availability:
 * 1. Recommended & Fast (low latency, less busy, reliable)
 * 2. Pro / Reasoning (higher quality, slower)
 * 3. Other / Experimental
 * 4. High Traffic / Often Busy (e.g. Gemini 3.8 Flash) -> Disabled
 * 5. Deprecated / Unavailable (e.g. Gemini 2.5 Flash, 2.5 Pro) -> Disabled
 *
 * @param {{id: string, displayName?: string, description?: string}} m
 * @returns {{category: string, categoryLabel: string, badge: string, disabled: boolean, order: number}}
 */
function classifyModel(m) {
    const id = (m.id || '').toLowerCase();
    const desc = (m.description || '').toLowerCase();

    // 1. Deprecated or discontinued models
    const isDeprecated =
        id.includes('gemini-2.5') ||
        id.includes('gemini-1.0') ||
        id.includes('deprecated') ||
        desc.includes('deprecated') ||
        desc.includes('discontinued') ||
        desc.includes('no longer available');

    if (isDeprecated) {
        return {
            category: 'deprecated',
            categoryLabel: '🚫 Deprecated / Unavailable',
            badge: '(Deprecated)',
            disabled: true,
            order: 5
        };
    }

    // 2. High traffic / busy models prone to 503
    const isBusy =
        id.includes('3.8') ||
        id.includes('gemini-3');

    if (isBusy) {
        return {
            category: 'busy',
            categoryLabel: '⚠️ High Traffic / Often Busy (503)',
            badge: '(Often Busy / 503 Overloaded)',
            disabled: true,
            order: 4
        };
    }

    // 3. Recommended & Fast (less busy, fast response, low latency)
    const isRecommendedFast =
        id === 'gemini-2.0-flash' ||
        id === 'gemini-2.0-flash-lite' ||
        id.includes('2.0-flash') ||
        id.includes('1.5-flash');

    if (isRecommendedFast) {
        let badge = '(Fast)';
        if (id.includes('2.0-flash-lite')) badge = '(Fastest - Low Latency)';
        else if (id === 'gemini-2.0-flash') badge = '(Recommended - Fast)';
        else if (id.includes('1.5-flash')) badge = '(Stable - Fast)';

        return {
            category: 'recommended',
            categoryLabel: '⚡ Fast & Recommended (Low Latency)',
            badge,
            disabled: false,
            order: 1
        };
    }

    // 4. Pro models (higher quality / reasoning, slower)
    const isPro = id.includes('pro');
    if (isPro) {
        return {
            category: 'pro',
            categoryLabel: '🧠 Pro Models (Higher Quality / Slower)',
            badge: '(Pro - Higher Latency)',
            disabled: false,
            order: 2
        };
    }

    // 5. Other / Experimental
    return {
        category: 'other',
        categoryLabel: '🔬 Other Available Models',
        badge: id.includes('exp') ? '(Experimental)' : '',
        disabled: false,
        order: 3
    };
}

/**
 * Sorts models: Recommended first, Pro second, Other third, Busy fourth, Deprecated last
 * @param {Array<{id: string, displayName: string, description: string, order?: number}>} models
 * @returns {Array<{id: string, displayName: string, description: string}>}
 */
function sortModels(models) {
    return [...models].sort((a, b) => {
        const orderA = a.order ?? 3;
        const orderB = b.order ?? 3;
        if (orderA !== orderB) {
            return orderA - orderB;
        }

        const getPriority = (id) => {
            const lower = id.toLowerCase();
            if (lower === 'gemini-2.0-flash') return 1;
            if (lower.includes('2.0-flash-lite')) return 2;
            if (lower.includes('2.0-flash')) return 3;
            if (lower.includes('1.5-flash')) return 4;
            if (lower.includes('1.5-pro')) return 5;
            return 20;
        };
        const prioA = getPriority(a.id);
        const prioB = getPriority(b.id);
        if (prioA !== prioB) {
            return prioA - prioB;
        }

        return (a.displayName || a.id).localeCompare(b.displayName || b.id);
    });
}

/**
 * Fetch current generative models from Google AI Studio API
 * @param {string} apiKey - Gemini API key
 * @returns {Promise<Array<{id: string, displayName: string, description: string}>>}
 */
async function fetchModels(apiKey) {
    if (!apiKey) {
        throw new Error('API key is required to fetch models.');
    }

    let allModels = [];
    let pageToken = '';

    do {
        let url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}&pageSize=100`;
        if (pageToken) {
            url += `&pageToken=${encodeURIComponent(pageToken)}`;
        }

        const response = await fetch(url);
        if (!response.ok) {
            const errData = await response.json().catch(() => ({}));
            const msg = errData.error?.message || `HTTP ${response.status}`;
            if (response.status === 400 || response.status === 401 || response.status === 403) {
                throw new Error('Invalid or unauthorized API key.');
            }
            throw new Error(`Failed to fetch models: ${msg}`);
        }

        const data = await response.json();
        if (Array.isArray(data.models)) {
            allModels = allModels.concat(data.models);
        }
        pageToken = data.nextPageToken || '';
    } while (pageToken);

    // Filter to models specifically suitable for text translation
    const validModels = allModels
        .filter(isTranslationModel)
        .map((m) => {
            const id = (m.name || '').replace(/^models\//, '');
            const info = classifyModel({ id, displayName: m.displayName || id, description: m.description || '' });
            return {
                id,
                displayName: m.displayName || id,
                description: m.description || '',
                ...info
            };
        });

    return sortModels(validModels);
}

/**
 * Call the Gemini API
 * @param {string} apiKey - Gemini API key
 * @param {string} prompt - The prompt to send
 * @returns {Promise<string>} The response text
 */
async function callGeminiAPI(apiKey, prompt) {
    const cleanModel = (currentModel || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
    const url = `${GEMINI_API_BASE}/${cleanModel}:generateContent?key=${apiKey}`;

    const requestBody = {
        contents: [{
            parts: [{
                text: prompt
            }]
        }],
        generationConfig: {
            temperature: 0.3, // Lower temperature for more consistent translations
            topP: 0.8,
            topK: 40,
            maxOutputTokens: 8192
        },
        safetySettings: [
            {
                category: 'HARM_CATEGORY_HARASSMENT',
                threshold: 'BLOCK_NONE'
            },
            {
                category: 'HARM_CATEGORY_HATE_SPEECH',
                threshold: 'BLOCK_NONE'
            },
            {
                category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT',
                threshold: 'BLOCK_NONE'
            },
            {
                category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
                threshold: 'BLOCK_NONE'
            }
        ]
    };

    const response = await fetch(url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
    });

    if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        const errorMessage = errorData.error?.message || `HTTP ${response.status}`;

        if (response.status === 400) {
            const isDep = errorMessage.includes('no longer available') || errorMessage.includes('deprecated');
            if (isDep) {
                throw new Error(`Model "${cleanModel}" is deprecated (${errorMessage}). Please select Gemini 2.0 Flash in Settings.`);
            }
            throw new Error(`Invalid request: ${errorMessage}`);
        } else if (response.status === 404) {
            throw new Error(`Model "${cleanModel}" not found or deprecated (${errorMessage}). Please select Gemini 2.0 Flash in Settings.`);
        } else if (response.status === 401 || response.status === 403) {
            throw new Error('Invalid API key. Please check your Gemini API key.');
        } else if (response.status === 429) {
            const detail = errorData.error?.message ? `: ${errorData.error.message}` : '';
            throw new Error(`Rate limit exceeded (${response.status})${detail}. Please wait a moment and try again.`);
        } else if (response.status >= 500) {
            const detail = errorData.error?.message ? `: ${errorData.error.message}` : '';
            throw new Error(`Gemini API server error (${response.status})${detail}. Please try again later.`);
        }

        throw new Error(`API error: ${errorMessage}`);
    }

    const data = await response.json();

    // Check for blocked content
    if (data.promptFeedback?.blockReason) {
        throw new Error(`Content blocked: ${data.promptFeedback.blockReason}`);
    }

    // Extract text from response
    const candidates = data.candidates;
    if (!candidates || candidates.length === 0) {
        // Check if there's feedback about why
        const feedback = data.promptFeedback;
        if (feedback) {
            throw new Error(`No response from Gemini API. Feedback: ${JSON.stringify(feedback)}`);
        }
        throw new Error('No response from Gemini API - empty candidates');
    }

    // Check if candidate was blocked
    const candidate = candidates[0];
    if (candidate.finishReason === 'SAFETY') {
        const safetyRatings = candidate.safetyRatings?.map(r => `${r.category}: ${r.probability}`).join(', ');
        throw new Error(`Response blocked by safety filter: ${safetyRatings || 'unknown reason'}`);
    }

    if (candidate.finishReason === 'RECITATION') {
        throw new Error('Response blocked due to recitation/copyright concerns');
    }

    const content = candidate.content;
    if (!content || !content.parts || content.parts.length === 0) {
        // Return more details about what we got
        throw new Error(`Empty response from Gemini API. Finish reason: ${candidate.finishReason || 'unknown'}`);
    }

    return content.parts[0].text;
}

/**
 * Translate a batch of subtitles
 * @param {string} apiKey - Gemini API key
 * @param {Batch} batch - Batch to translate
 * @param {string} targetLang - Target language code
 * @param {SubtitleEntry[]} translatedContext - Previous translations for context
 * @returns {Promise<SubtitleEntry[]>} Translated entries
 */
async function translateBatch(apiKey, batch, targetLang, translatedContext = []) {
    const prompt = createTranslationPrompt(
        batch.entries,
        targetLang,
        batch.contextEntries,
        translatedContext
    );

    const response = await callGeminiAPI(apiKey, prompt);

    // Parse the response back to entries
    const translatedEntries = window.ST.parseAPIResponse(response, batch.entries);

    return translatedEntries;
}

/**
 * Verify if the translation was actually performed and not just the original text returned
 * @param {SubtitleEntry[]} originalEntries
 * @param {SubtitleEntry[]} translatedEntries
 * @returns {boolean} True if translation seems valid, false if it seems unmodified
 */
function verifyTranslation(originalEntries, translatedEntries) {
    if (!originalEntries || !translatedEntries || originalEntries.length !== translatedEntries.length) {
        return true; // Let other validation handle length mismatches
    }

    let unmodifiedCount = 0;
    let consecutiveUnmodified = 0;
    let maxConsecutive = 0;

    for (let i = 0; i < originalEntries.length; i++) {
        if (!translatedEntries[i] || !originalEntries[i]) continue;
        
        const origClean = originalEntries[i].text.replace(/[\s\n.,!?'"()\[\]{}\-_=+:;]/g, '').toLowerCase();
        const transClean = translatedEntries[i].text.replace(/[\s\n.,!?'"()\[\]{}\-_=+:;]/g, '').toLowerCase();
        
        // Only check lines that have actual letters/words, ignoring very short ones
        if (origClean.length > 3 && origClean === transClean) {
            unmodifiedCount++;
            consecutiveUnmodified++;
            if (consecutiveUnmodified > maxConsecutive) {
                maxConsecutive = consecutiveUnmodified;
            }
        } else if (origClean.length > 3) {
            // Reset consecutive count if it's a substantial line that IS translated
            consecutiveUnmodified = 0;
        }
    }

    const entryRatio = originalEntries.length > 0 ? unmodifiedCount / originalEntries.length : 0;
    
    // Fail if more than 35% of entries are identical, or if we have 5+ consecutive identical substantial lines
    if (entryRatio > 0.35 || maxConsecutive >= 5) {
        return false;
    }
    
    return true;
}

/**
 * Translate a batch with exponential backoff retry
 * @param {string} apiKey - Gemini API key
 * @param {Batch} batch - Batch to translate
 * @param {string} targetLang - Target language code
 * @param {SubtitleEntry[]} translatedContext - Previous translations for context
 * @param {number} maxRetries - Maximum number of retries
 * @param {AbortSignal} [signal] - Optional abort signal
 * @param {Function} [onWaiting] - Callback when waiting for retry
 * @returns {Promise<SubtitleEntry[]>} Translated entries
 */
async function translateBatchWithRetry(apiKey, batch, targetLang, translatedContext, maxRetries = 5, signal, onWaiting) {
    let lastError;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // Check for abort
        if (signal?.aborted) {
            throw new Error('Translation cancelled');
        }

        try {
            const translatedEntries = await translateBatch(
                apiKey,
                batch,
                targetLang,
                translatedContext
            );
            
            if (!verifyTranslation(batch.entries, translatedEntries)) {
                throw new Error('Translation verification failed: AI returned unmodified text');
            }
            
            return translatedEntries;
        } catch (error) {
            lastError = error;

            // Retry on rate limit, transient server errors (503/502/504), or empty response errors
            const isRetryable =
                error.message.includes('Rate limit') ||
                error.message.includes('429') ||
                error.message.includes('Too Many') ||
                error.message.includes('Gemini API server error') ||
                error.message.includes('503') ||
                error.message.includes('502') ||
                error.message.includes('504') ||
                error.message.includes('Empty response') ||
                error.message.includes('empty candidates') ||
                error.message.includes('No response from Gemini') ||
                error.message.includes('Translation verification failed');

            if (!isRetryable) {
                throw error;
            }

            console.log(`Retryable error: ${error.message}`);

            if (attempt < maxRetries) {
                // Much longer exponential backoff: 15s, 30s, 60s, 120s, 240s
                const baseDelay = 15000;
                const backoffDelay = baseDelay * Math.pow(2, attempt);
                const jitter = Math.random() * 2000;
                const totalDelay = backoffDelay + jitter;

                const waitSeconds = Math.round(totalDelay / 1000);
                console.log(`Waiting ${waitSeconds}s before retry (attempt ${attempt + 1}/${maxRetries})...`);

                if (onWaiting) {
                    onWaiting(waitSeconds, attempt + 1, maxRetries, error.message);
                }

                await delay(totalDelay);
            }
        }
    }

    throw lastError;
}

/**
 * Translate all batches with progress tracking
 * @param {string} apiKey - Gemini API key
 * @param {Batch[]} batches - All batches to translate
 * @param {string} targetLang - Target language code
 * @param {Function} onProgress - Progress callback (completedBatches, totalBatches, currentBatchEntries, statusText)
 * @param {AbortSignal} [signal] - Optional abort signal
 * @param {Function} [onLog] - Log callback (type, message, details, batchInfo)
 * @param {Function} [onBatchComplete] - Called after each batch with all translated entries so far
 * @param {number} [startFromBatch=0] - Batch index to start/resume from
 * @param {SubtitleEntry[]} [existingEntries=[]] - Already translated entries when resuming
 * @returns {Promise<SubtitleEntry[]>} All translated entries
 */
async function translateAllBatches(apiKey, batches, targetLang, onProgress, signal, onLog, onBatchComplete, startFromBatch = 0, existingEntries = []) {
    const allTranslatedEntries = [...existingEntries];

    // Much longer delay between batches (4 seconds) to stay under rate limits
    // Gemini free tier: ~15 requests per minute = 1 request per 4 seconds
    const BATCH_DELAY = 4000;

    // Log if resuming
    if (startFromBatch > 0 && onLog) {
        onLog('response', `Resuming from batch ${startFromBatch + 1}`, `${existingEntries.length} subtitles already translated`);
    }

    for (let i = startFromBatch; i < batches.length; i++) {
        // Check for abort
        if (signal?.aborted) {
            throw new Error('Translation cancelled');
        }

        const batch = batches[i];
        const batchNum = `${i + 1}/${batches.length}`;

        // Get context from previously translated entries
        const contextStart = Math.max(0, allTranslatedEntries.length - 3);
        const translatedContext = allTranslatedEntries.slice(contextStart);

        // Update status to show we're translating
        if (onProgress) {
            onProgress(i, batches.length, 0, `Translating batch ${i + 1} of ${batches.length}...`);
        }

        // Log request
        if (onLog) {
            const sampleText = batch.entries.slice(0, 3).map(e => `[${e.index}] ${e.text}`).join('\n');
            onLog('request', `Sending ${batch.entries.length} subtitles to Gemini`, sampleText, batchNum);
        }

        try {
            // Translate the batch with retry logic
            const translatedEntries = await translateBatchWithRetry(
                apiKey,
                batch,
                targetLang,
                translatedContext,
                5, // maxRetries
                signal,
                (waitSeconds, attempt, maxRetries, reason) => {
                    const shortReason = reason?.includes('503')
                        ? 'Server overloaded (503)'
                        : reason?.includes('429')
                        ? 'Rate limited (429)'
                        : 'Temporary error';

                    // Update UI to show waiting status
                    if (onProgress) {
                        onProgress(i, batches.length, 0, `${shortReason} — retrying in ${waitSeconds}s (${attempt}/${maxRetries})...`);
                    }
                    // Log waiting
                    if (onLog) {
                        onLog('waiting', `${shortReason} — waiting ${waitSeconds}s before retry (attempt ${attempt}/${maxRetries})`, reason, batchNum);
                    }
                }
            );

            // Log response
            if (onLog) {
                const sampleTranslation = translatedEntries.slice(0, 3).map(e => `[${e.index}] ${e.text}`).join('\n');
                onLog('response', `Received ${translatedEntries.length} translated subtitles`, sampleTranslation, batchNum);
            }

            // Add to results
            allTranslatedEntries.push(...translatedEntries);

            // Save progress after each successful batch
            if (onBatchComplete) {
                onBatchComplete(i + 1, allTranslatedEntries);
            }

            // Report progress
            if (onProgress) {
                onProgress(i + 1, batches.length, batch.entries.length, `Completed batch ${i + 1} of ${batches.length}`);
            }

        } catch (error) {
            // Save progress before throwing so user can resume
            if (onBatchComplete) {
                onBatchComplete(i, allTranslatedEntries, true); // true = failed
            }
            throw error;
        }

        // Delay between batches to avoid rate limiting
        if (i < batches.length - 1) {
            // Show waiting message
            if (onProgress) {
                onProgress(i + 1, batches.length, 0, `Waiting before next batch...`);
            }
            await delay(BATCH_DELAY);
        }
    }

    return allTranslatedEntries;
}

/**
 * Delay helper
 * @param {number} ms - Milliseconds to delay
 * @returns {Promise<void>}
 */
function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

(function (g) {
    const ns = g.ST = g.ST || {};
    Object.assign(ns, {
        LANGUAGE_NAMES,
        getLanguageName,
        DEFAULT_GEMINI_MODEL,
        FALLBACK_MODELS,
        isTranslationModel,
        classifyModel,
        sortModels,
        fetchModels,
        setModel,
        getModel,
        translateBatch,
        translateAllBatches
    });
})(typeof globalThis !== 'undefined' ? globalThis : window);
