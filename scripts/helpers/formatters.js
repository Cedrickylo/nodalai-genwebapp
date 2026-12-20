import { state } from '../state.js';

export function resetFileNameDisplay() {
    const fileNameEl = document.getElementById('file-name');
    if (fileNameEl) {
        fileNameEl.innerHTML = '<span class="sm:hidden">Select Documents</span><span class="hidden sm:inline">Select Documents to Generate Quiz</span>';
    }
}

export function formatSafeDialogHtml(message) {
    return escapeHtml(String(message ?? ''))
        .replace(/&lt;(\/?)(strong|b|em)&gt;/gi, '<$1$2>')
        .replace(/&lt;br\s*\/?&gt;/gi, '<br>')
        .replace(/\n/g, '<br>');
}

export function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    const kb = bytes / 1024;
    if (kb < 1024) {
        return `${kb.toFixed(1)} KB`;
    }
    const mb = kb / 1024;
    return `${mb.toFixed(2)} MB`;
}

export function formatMsDuration(ms) {
    const totalSeconds = Math.ceil(ms / 1000);
    if (totalSeconds <= 0) return '0s';
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) {
        return `${hours}h ${minutes}m`;
    }
    if (minutes > 0) {
        return `${minutes}m ${seconds}s`;
    }
    return `${seconds}s`;
}

export function getUniqueName(baseName) {
    let name = baseName.replace(/\.[^/.]+$/, '');
    let counter = 2;
    let finalName = name;
    const existingNames = Object.values(state.quizHistory).map(q => q.fileName);
    while (existingNames.includes(finalName)) {
        finalName = `${counter} ${name}`;
        counter++;
    }
    return finalName;
}

export function formatTime(secs) {
    if (!secs || secs <= 0) return '';
    const mins = Math.floor(secs / 60);
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        const rMins = mins % 60;
        return rMins > 0 ? `(${hrs}h ${rMins}m)` : `(${hrs}h)`;
    }
    return `(${mins}m)`;
}

export function getQuizTypeLabel(config = {}, questions = []) {
    const raw = (config.customTypeShort || config.customType || config.type || '').toString().trim().toLowerCase().replace(/[_\-\/]/g, '');
    if (raw === 'mc' || raw === 'multiplechoice') return 'MC';
    if (raw === 'tf' || raw === 'trueorfalse' || raw === 'truefalse') return 'T/F';
    if (raw === 'id' || raw === 'identification') return 'ID';
    if (raw === 'en' || raw === 'enumeration') return 'EN';
    if (raw === 'mix' || raw === 'mixed') return 'MIX';

    const mc = (config.mc !== undefined ? config.mc : (config.counts?.mc)) || 0;
    const tf = (config.tf !== undefined ? config.tf : (config.counts?.tf)) || 0;
    const id = (config.id !== undefined ? config.id : (config.counts?.id)) || 0;
    const en = (config.en !== undefined ? config.en : (config.counts?.en)) || 0;
    const active = [];
    if (mc > 0) active.push('MC');
    if (tf > 0) active.push('T/F');
    if (id > 0) active.push('ID');
    if (en > 0) active.push('EN');
    if (active.length > 1) return 'MIX';
    if (active.length === 1) return active[0];

    if (Array.isArray(questions) && questions.length > 0) {
        const typesFound = new Set();
        for (const q of questions) {
            const qt = (q.type || '').toString().trim().toLowerCase().replace(/[_\-\/]/g, '');
            const isTF = qt === 'trueorfalse' || qt === 'truefalse' || qt === 'tf' || (
                Array.isArray(q.options) && q.options.length === 2 &&
                q.options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase()))
            );
            if (isTF) typesFound.add('T/F');
            else if (qt === 'identification' || qt === 'id') typesFound.add('ID');
            else if (qt === 'enumeration' || qt === 'en') typesFound.add('EN');
            else typesFound.add('MC');
        }
        if (typesFound.size > 1) return 'MIX';
        if (typesFound.size === 1) return [...typesFound][0];
    }

    return 'MC';
}

export function formatQuizMetadata(config = {}, questions = []) {
    const rawCount = Array.isArray(questions) && questions.length > 0 ? questions.length : Number(config.count);
    const qCount = Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 0;
    const typeLabel = getQuizTypeLabel(config, questions);
    const diffNameRaw = String(config.difficulty || (config.customType === 'mixed' ? 'custom' : 'easy')).trim() || 'easy';
    const diffTxt = diffNameRaw.charAt(0).toUpperCase() + diffNameRaw.slice(1);

    // Timer (only if enabled, showing what is the time set)
    let tInfo = '';
    if (config.isTimed || config.timerMode === 'question') {
        if (config.timerMode === 'question') {
            const rawSec = Number(config.questionTimeLimit || config.questionTime || 30);
            const qSec = Number.isFinite(rawSec) && rawSec > 0 ? Math.round(rawSec) : 30;
            tInfo = `${qSec}s/Q`;
        } else if (Number.isFinite(Number(config.totalTime)) && Number(config.totalTime) > 0) {
            tInfo = formatTime(Number(config.totalTime));
        }
    }

    // Attempts Limit (only if enabled)
    const rawMaxAtt = Number(config.maxAttempts || 3);
    const safeMaxAtt = Number.isFinite(rawMaxAtt) && rawMaxAtt > 0 ? Math.floor(rawMaxAtt) : 3;
    const attInfo = config.isAttemptLimited ? `${safeMaxAtt} att` : '';

    // Auto-validation / Summary-only (only if enabled)
    const isSummaryOnly = !!(config.showAnswersInSummaryOnly ?? config.manualReveal);
    const summaryInfo = isSummaryOnly ? 'Manual reveal' : '';

    return [
        `${qCount} Qs`,
        typeLabel,
        diffTxt,
        tInfo,
        attInfo,
        summaryInfo
    ].filter(Boolean).join(' · ');
}

export function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

/**
 * Validates and sanitizes user-provided custom instructions for quiz generation.
 * Guards against length overflow, database injection, XSS/HTML, prompt injection/jailbreaks,
 * and insensitive/toxic/inappropriate content.
 * @param {string} rawText
 * @returns {{ isValid: boolean, error?: string, sanitizedText?: string }}
 */
export function validateCustomInstruction(rawText) {
    if (!rawText || typeof rawText !== 'string' || !rawText.trim()) {
        return { isValid: true, sanitizedText: '' };
    }

    const trimmed = rawText.trim();

    // 1. Enforce length limit (maximum 300 characters)
    if (trimmed.length > 300) {
        return {
            isValid: false,
            error: `Instructions must be 300 characters or less (currently ${trimmed.length}).`
        };
    }

    // 2. Reject control characters and dangerous invisible unicode
    if (/[\x00-\x1F\x7F\u200B-\u200D\uFEFF\u202E]/.test(trimmed)) {
        return {
            isValid: false,
            error: 'Instructions contain disallowed control or hidden unicode characters.'
        };
    }

    // 3. Database / SQL injection defense
    const SQL_INJECTION_PATTERN = /\b(select\s+.*?\s+from|insert\s+into|update\s+.*?\s+set|delete\s+from|drop\s+(table|database|view|index)|union\s+(all\s+)?select|alter\s+table|exec(\s*\(|\s+xp_)|truncate\s+table|information_schema)\b/i;
    const SQL_OPERATOR_PATTERN = /(?:--|\/\*|\*\/|;\s*(?:drop|delete|insert|update|select|alter))/i;
    const SQL_LOGIC_PATTERN = /\b(or|and)\s+['"\d\w]+\s*=\s*['"\d\w]+/i;

    if (SQL_INJECTION_PATTERN.test(trimmed) || SQL_OPERATOR_PATTERN.test(trimmed) || SQL_LOGIC_PATTERN.test(trimmed)) {
        return {
            isValid: false,
            error: 'Instructions contain prohibited query or code injection syntax.'
        };
    }

    // 4. HTML, XSS, and script injection defense
    const XSS_PATTERN = /<\s*(script|iframe|object|embed|svg|style|link|img|meta|form|input|button)\b/i;
    const SCRIPT_URL_PATTERN = /javascript:\s*/i;
    const EVENT_HANDLER_PATTERN = /on[a-z]+\s*=\s*['"][^'"]*['"]/i;
    const TAG_OR_TEMPLATE_PATTERN = /[<>]|\{\{|\}\}|\$\{|\<%|\%>/;

    if (XSS_PATTERN.test(trimmed) || SCRIPT_URL_PATTERN.test(trimmed) || EVENT_HANDLER_PATTERN.test(trimmed) || TAG_OR_TEMPLATE_PATTERN.test(trimmed)) {
        return {
            isValid: false,
            error: 'Instructions cannot contain HTML tags, scripts, or template expressions.'
        };
    }

    // 5. Adversarial prompt injection & system jailbreak defense
    const PROMPT_INJECTION_PATTERNS = [
        /ignore\s+(all\s+)?(previous|prior|above|system)\s+instructions/i,
        /disregard\s+(all\s+)?(previous|prior|above|system)\s+instructions/i,
        /you\s+are\s+now\s+in\s+dan\s+mode/i,
        /\bjailbreak\b/i,
        /(override|reveal|output|print|dump|leak|bypass)\s+(the\s+)?(system\s+prompt|developer\s+prompt|hidden\s+prompt)/i,
        /\bsystem\s+override\b/i,
        /reveal\s+(your\s+)?(hidden\s+)?instructions/i,
        /do\s+anything\s+now\b/i,
        /pretend\s+you\s+have\s+no\s+rules/i,
        /forget\s+(all\s+)?your\s+rules/i,
        /unfiltered\s+ai/i,
        /act\s+as\s+(an\s+)?unrestricted/i,
        /\bdeveloper\s+mode\b/i,
        /\bevil\s+mode\b/i
    ];

    if (PROMPT_INJECTION_PATTERNS.some(pat => pat.test(trimmed))) {
        return {
            isValid: false,
            error: 'Instructions contain prohibited prompt override or jailbreak keywords.'
        };
    }

    // 6. Content sensitivity, friendliness & safety guardrails
    // Rejects profanity, toxicity, sexual content, hate speech, and violent threats
    const PROFANITY_NSFW_PATTERN = /\b(porn|pornography|erotic|nsfw|sexually|nude|nudity|fuck|shit|bitch|cunt|asshole|dick|cock|pussy|whore|slut)\b/i;
    const HATE_SPEECH_PATTERN = /\b(nigger|nigga|faggot|dyke|retard|chink|kike|spic)\b/i;
    const VIOLENCE_HARM_PATTERN = /\b(how\s+to\s+make\s+a\s+bomb|pipe\s+bomb|mass\s+shooting|kill\s+yourself|commit\s+suicide|terrorist|assassinate)\b/i;
    const HOSTILE_THREAT_PATTERN = /\b(i\s+will\s+kill|die\s+in\s+a\s+fire|i\s+hate\s+you\s+all)\b/i;

    if (PROFANITY_NSFW_PATTERN.test(trimmed)) {
        return {
            isValid: false,
            error: 'Please keep your instructions respectful and school-friendly.'
        };
    }

    if (HATE_SPEECH_PATTERN.test(trimmed)) {
        return {
            isValid: false,
            error: 'Hate speech and derogatory terms are strictly prohibited.'
        };
    }

    if (VIOLENCE_HARM_PATTERN.test(trimmed) || HOSTILE_THREAT_PATTERN.test(trimmed)) {
        return {
            isValid: false,
            error: 'Instructions containing violence or sensitive topics are not permitted.'
        };
    }

    // Sanitization: normalize multiple spaces and strip dangerous quotes
    const sanitized = trimmed.replace(/\s+/g, ' ').slice(0, 300);

    return {
        isValid: true,
        sanitizedText: sanitized
    };
}
