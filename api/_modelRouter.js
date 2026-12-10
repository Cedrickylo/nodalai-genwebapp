// api/_modelRouter.js
// Server-authoritative multi-model routing, per-model cooldown tracking,
// and model-specific payload construction for Free-Tier Gemini & Gemma 4 models.

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const GEMMA_OVERFLOW_MAX_CHARS = 24000;
export const GEMMA_OVERFLOW_MAX_QUESTIONS = 20;
export const LARGE_QUIZ_FAST_LANE_THRESHOLD = 35;

export const GEMINI_MODEL_SPECS = Object.freeze({
    'gemini-2.5-flash': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-2.5-flash-lite': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-2.0-flash': Object.freeze({
        supportsThinkingLevel: false,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-1.5-flash': Object.freeze({
        supportsThinkingLevel: false,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-3.5-flash-lite': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-3.1-flash-lite': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'workhorse',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-3.8-flash': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'smart',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-3.6-flash': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'smart',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemini-4-hydrogen': Object.freeze({
        supportsThinkingLevel: true,
        supportsJsonMimeType: true,
        tierGroup: 'smart',
        maxPromptChars: Infinity,
        maxQuestionCount: 100
    }),
    'gemma-4-31b-it': Object.freeze({
        supportsThinkingLevel: false,
        supportsJsonMimeType: false,
        tierGroup: 'overflow',
        maxPromptChars: GEMMA_OVERFLOW_MAX_CHARS,
        maxQuestionCount: GEMMA_OVERFLOW_MAX_QUESTIONS
    }),
    'gemma-4-26b-a4b-it': Object.freeze({
        supportsThinkingLevel: false,
        supportsJsonMimeType: false,
        tierGroup: 'overflow',
        maxPromptChars: GEMMA_OVERFLOW_MAX_CHARS,
        maxQuestionCount: GEMMA_OVERFLOW_MAX_QUESTIONS
    })
});

export const ALLOWED_GEMINI_MODELS = new Set(Object.keys(GEMINI_MODEL_SPECS));

const SMART_FIRST_GEMINI_ORDER = [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-2.5-flash',
    'gemini-4-hydrogen',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
    'gemini-3.1-flash-lite'
];

const WORKHORSE_FIRST_GEMINI_ORDER = [
    'gemini-2.5-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash',
    'gemini-3.1-flash-lite',
    'gemini-2.0-flash',
    'gemini-1.5-flash',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-4-hydrogen'
];

const GEMMA_OVERFLOW_ORDER = [
    'gemma-4-31b-it',
    'gemma-4-26b-a4b-it'
];

const VALID_DIFFICULTIES = new Set(['easy', 'medium', 'hard', 'custom']);
const modelCooldowns = new Map();

export function normalizeAllowedModel(raw) {
    if (typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/^models\//, '');
    return ALLOWED_GEMINI_MODELS.has(cleaned) ? cleaned : null;
}

export function normalizeDifficulty(raw) {
    const val = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return VALID_DIFFICULTIES.has(val) ? val : 'medium';
}

export function normalizeQuestionCount(raw) {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return 10;
    return Math.max(1, Math.min(100, Math.round(parsed)));
}

export function markModelCooldown(model, status, retryAfterSec = null, now = Date.now()) {
    const cleanModel = normalizeAllowedModel(model);
    if (!cleanModel) return 0;

    let durationMs = 20_000;
    if (status === 429) {
        const parsedRetry = Number(retryAfterSec);
        if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
            durationMs = Math.max(15, Math.min(120, Math.ceil(parsedRetry))) * 1000;
        } else {
            durationMs = 60_000;
        }
    } else if (status === 404) {
        durationMs = 10 * 60 * 1000;
    }

    const expiresAt = now + durationMs;
    const prev = modelCooldowns.get(cleanModel) || 0;
    modelCooldowns.set(cleanModel, Math.max(prev, expiresAt));
    return durationMs;
}

export function isModelOnCooldown(model, now = Date.now()) {
    const expiresAt = modelCooldowns.get(model);
    if (!expiresAt) return false;
    if (expiresAt <= now) {
        modelCooldowns.delete(model);
        return false;
    }
    return true;
}

export function resetModelCooldowns() {
    modelCooldowns.clear();
}

export function isSmartTierModel(model) {
    const clean = normalizeAllowedModel(model);
    return Boolean(clean && GEMINI_MODEL_SPECS[clean]?.tierGroup === 'smart');
}

export function buildModelCandidateChain({
    tier = 'guest',
    difficulty = 'medium',
    questionCount = 10,
    hasCustomInstructions = false,
    promptLength = 0,
    envModel = null,
    forceEnvModel = false,
    now = Date.now(),
    respectCooldowns = true
} = {}) {
    const normTier = typeof tier === 'string' ? tier.trim().toLowerCase() : 'guest';
    const normDiff = normalizeDifficulty(difficulty);
    const normCount = normalizeQuestionCount(questionCount);
    const safePromptLen = Math.max(0, Number(promptLength) || 0);

    const isLargeBatch = normCount >= LARGE_QUIZ_FAST_LANE_THRESHOLD;
    const useSmartFirst = !isLargeBatch && (
        normTier === 'pro' ||
        normDiff === 'hard' ||
        (normTier !== 'guest' && Boolean(hasCustomInstructions))
    );

    const ordered = [];
    const envPrimary = normalizeAllowedModel(envModel);
    if (envPrimary && (!useSmartFirst || forceEnvModel)) {
        ordered.push(envPrimary);
    }

    const baseOrder = useSmartFirst ? SMART_FIRST_GEMINI_ORDER : WORKHORSE_FIRST_GEMINI_ORDER;
    for (const candidate of baseOrder) {
        if (!ordered.includes(candidate)) ordered.push(candidate);
    }

    // Conditional Gemma 4 overflow: only when prompt & requested question count fit safely under 16K TPM
    if (safePromptLen <= GEMMA_OVERFLOW_MAX_CHARS && normCount <= GEMMA_OVERFLOW_MAX_QUESTIONS) {
        for (const gemmaModel of GEMMA_OVERFLOW_ORDER) {
            if (!ordered.includes(gemmaModel)) ordered.push(gemmaModel);
        }
    }

    if (!respectCooldowns) {
        return ordered;
    }

    const available = [];
    const coolingDown = [];
    for (const candidate of ordered) {
        if (isModelOnCooldown(candidate, now)) {
            coolingDown.push(candidate);
        } else {
            available.push(candidate);
        }
    }

    if (available.length > 0) {
        return available;
    }

    // All eligible models are cooling down: fall back to the primary pair ordered by earliest cooldown expiry
    coolingDown.sort((a, b) => (modelCooldowns.get(a) || 0) - (modelCooldowns.get(b) || 0));
    return coolingDown.slice(0, 2);
}

export function buildGenerateContentBody(model, combinedPrompt, { difficulty = 'medium', questionCount = 10 } = {}) {
    const spec = GEMINI_MODEL_SPECS[model] || GEMINI_MODEL_SPECS[DEFAULT_GEMINI_MODEL];
    const normDiff = normalizeDifficulty(difficulty);
    const normCount = normalizeQuestionCount(questionCount);
    const generationConfig = {
        temperature: 0.2
    };

    if (spec.supportsJsonMimeType) {
        generationConfig.responseMimeType = 'application/json';
    }

    if (spec.supportsThinkingLevel) {
        const isPremiumThinkingModel = model === 'gemini-4-hydrogen' || model === 'gemini-3.8-flash';
        let thinkingLevel;
        if (model === 'gemini-3.5-flash-lite' || model === 'gemini-3.1-flash-lite') {
            thinkingLevel = 'MINIMAL';
        } else if (isPremiumThinkingModel && normDiff === 'hard' && normCount <= 25) {
            thinkingLevel = 'MEDIUM';
        } else {
            thinkingLevel = 'LOW';
        }
        generationConfig.thinkingConfig = { thinkingLevel };
    }

    return {
        contents: [
            {
                parts: [
                    { text: String(combinedPrompt || '') }
                ]
            }
        ],
        generationConfig
    };
}

export function extractTextFromGeminiResponse(payload) {
    const parts = payload?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) return '';
    return parts
        .filter((p) => p && p.thought !== true && typeof p.text === 'string')
        .map((p) => p.text)
        .join('')
        .trim();
}

export function isValidQuizJsonText(rawText) {
    if (typeof rawText !== 'string') return false;
    let cleaned = rawText.trim();
    if (!cleaned) return false;

    const firstFenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (firstFenceMatch) {
        cleaned = firstFenceMatch[1].trim();
    } else {
        const firstBrace = cleaned.indexOf('{');
        const lastBrace = cleaned.lastIndexOf('}');
        if (firstBrace !== -1 && lastBrace > firstBrace) {
            cleaned = cleaned.slice(firstBrace, lastBrace + 1);
        }
    }

    try {
        const parsed = JSON.parse(cleaned);
        return Boolean(parsed && typeof parsed === 'object' && Array.isArray(parsed.questions) && parsed.questions.length > 0);
    } catch {
        return false;
    }
}
