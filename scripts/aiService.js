// scripts/aiService.js
// Secure Quiz Generation Service using Cloudflare Workers & Google Gemini AI (3.5 Flash-Lite)

import { reportNetworkFailure } from './networkStatus.js';
import { getActiveAuthProvider } from './authProvider.js';
import { firebaseAdapter } from './adapters/firebaseAdapter.js';
import { state } from './state.js';
import { logAuditEvent } from './auditLogger.js';
import { getTurnstileToken } from './helpers/turnstile.js';

function createAbortError() {
    if (typeof DOMException !== 'undefined') {
        return new DOMException('Quiz generation was cancelled.', 'AbortError');
    }
    const err = new Error('Quiz generation was cancelled.');
    err.name = 'AbortError';
    return err;
}

function throwIfAborted(signal) {
    if (signal && signal.aborted) {
        throw createAbortError();
    }
}

/**
 * Sends prompt exclusively to the Cloudflare Worker endpoint (/api/generate-quiz)
 * The GEMINI_API_KEY is securely held on the Cloudflare Worker and never exposed to the client.
 */
export async function requestQuizFromServer(systemPrompt, userPrompt = '', signal = null, customInstruction = '', routingHints = {}, _internalOpts = {}) {
    const endpoint = '/api/generate-quiz';
    const fallbackController = (!signal && !state.aiGenerationAbortController) ? new AbortController() : null;
    const activeSignal = signal || state.aiGenerationAbortController?.signal || fallbackController?.signal;
    const onFallbackUnload = fallbackController ? () => {
        try { fallbackController.abort(); } catch {}
    } : null;
    if (onFallbackUnload && typeof window !== 'undefined') {
        window.addEventListener('pagehide', onFallbackUnload, { once: true });
        window.addEventListener('beforeunload', onFallbackUnload, { once: true });
    }

    try {
        throwIfAborted(activeSignal);

        const headers = {
            'Content-Type': 'application/json',
            'x-csrf-token': 'nodal-quiz-generate'
        };

        if (getActiveAuthProvider() === 'firebase') {
            const token = await firebaseAdapter.getIdToken().catch(() => null);
            throwIfAborted(activeSignal);
            if (token) {
                headers.Authorization = `Bearer ${token}`;
            }
        }

        const hpEl = typeof document !== 'undefined' ? document.getElementById('website_url_hp') : null;
        const payloadBody = {
            systemPrompt,
            userPrompt,
            customInstruction,
            ...(hpEl && typeof hpEl.value === 'string' && hpEl.value ? { website_url_hp: hpEl.value } : {})
        };
        const turnstileToken = await getTurnstileToken({
            action: 'generate_quiz',
            signal: activeSignal
        });
        throwIfAborted(activeSignal);
        if (turnstileToken) {
            payloadBody.cfTurnstileToken = turnstileToken;
            headers['x-turnstile-token'] = turnstileToken;
        }
        if (routingHints && typeof routingHints === 'object') {
            if (typeof routingHints.difficulty === 'string' && routingHints.difficulty.trim()) {
                payloadBody.difficulty = routingHints.difficulty.trim();
            }
            if (Number.isFinite(Number(routingHints.questionCount)) && Number(routingHints.questionCount) > 0) {
                payloadBody.questionCount = Math.round(Number(routingHints.questionCount));
            }
            if (Number.isFinite(Number(routingHints.requestedCount)) && Number(routingHints.requestedCount) > 0) {
                payloadBody.requestedCount = Math.round(Number(routingHints.requestedCount));
            }
            if (routingHints.typeCounts && typeof routingHints.typeCounts === 'object' && !Array.isArray(routingHints.typeCounts)) {
                payloadBody.typeCounts = routingHints.typeCounts;
            }
            if (typeof routingHints.title === 'string') {
                payloadBody.title = routingHints.title.trim();
            }
        }

        const fetchOptions = {
            method: 'POST',
            credentials: 'same-origin',
            headers,
            body: JSON.stringify(payloadBody),
            signal: activeSignal
        };

        let response;
        try {
            response = await fetch(endpoint, fetchOptions);
        } catch (fetchErr) {
            if (activeSignal?.aborted || fetchErr?.name === 'AbortError') {
                throw createAbortError();
            }
            reportNetworkFailure('api', 'fetch_error');
            logAuditEvent('gemini_generate_failed', {
                reason: 'network_unreachable',
                message: fetchErr?.message || 'Network error'
            }).catch(() => {});
            throw fetchErr;
        }

        throwIfAborted(activeSignal);
        if (response.status === 499) {
            throw createAbortError();
        }

        if (!response.ok) {
            const errorData = await response.json().catch(() => ({}));
            throwIfAborted(activeSignal);
            if (
                response.status === 403 &&
                errorData?.code === 'USER_OTP_REQUIRED' &&
                !_internalOpts._otpRetried &&
                typeof document !== 'undefined'
            ) {
                const currentUser = firebaseAdapter.getCurrentUserSync?.();
                const email = currentUser?.email || '';
                if (email) {
                    const { promptOtpVerification } = await import('./authOtp.js');
                    await promptOtpVerification({
                        email,
                        securityAction: 'login',
                        getIdToken: () => firebaseAdapter.getIdToken(true)
                    });
                    throwIfAborted(activeSignal);
                    return requestQuizFromServer(systemPrompt, userPrompt, signal, customInstruction, routingHints, {
                        ..._internalOpts,
                        _otpRetried: true
                    });
                }
            }
            const detailedError = errorData.error 
                || errorData.details?.error?.message 
                || errorData.message 
                || (typeof errorData.details === 'string' ? errorData.details : null)
                || `Server responded with status ${response.status}`;
            const err = new Error(detailedError);
            err.status = response.status;
            if (errorData.code) err.code = errorData.code;
            if (errorData.tier) err.tier = errorData.tier;
            if (errorData.maxQuestions !== undefined) err.maxQuestions = errorData.maxQuestions;
            if (errorData.requestedQuestions !== undefined) err.requestedQuestions = errorData.requestedQuestions;
            if (errorData.label) err.label = errorData.label;
            if (errorData.usedBytes !== undefined) err.usedBytes = errorData.usedBytes;
            if (errorData.projectedBytes !== undefined) err.projectedBytes = errorData.projectedBytes;
            if (errorData.maxBytes !== undefined) err.maxBytes = errorData.maxBytes;
            if (errorData.maxStorageLabel !== undefined) err.maxStorageLabel = errorData.maxStorageLabel;
            if (errorData.shortTermActive !== undefined) err.shortTermActive = Boolean(errorData.shortTermActive);
            if (errorData.retryAfter !== undefined) err.retryAfter = errorData.retryAfter;
            if (errorData.isDeprecated || /deprecated|no longer available|shut down|retired|models\/.*is not found/i.test(detailedError)) {
                err.isDeprecated = true;
            }
            throw err;
        }

        const data = await response.json();
        throwIfAborted(activeSignal);
        state.lastQuizServerValidated = Boolean(data && data.serverValidated === true);
        if (data && data.quota && typeof data.quota === 'object') {
            state.serverQuota = {
                ...data.quota,
                updatedAt: Date.now()
            };
        }
        
        // If the server returns rawText directly (from our Cloudflare Worker)
        if (data && typeof data.rawText === 'string') {
            return data.rawText;
        }

        return extractTextFromResponse(data);
    } finally {
        if (onFallbackUnload && typeof window !== 'undefined') {
            window.removeEventListener('pagehide', onFallbackUnload);
            window.removeEventListener('beforeunload', onFallbackUnload);
        }
    }
}

export { requestQuizFromServer as requestQuizFromVercel };

/**
 * Cleans and safely parses raw text from AI response into a valid quiz object.
 * Normalizes question formats, options arrays, and answers for full engine compatibility.
 */
export function cleanAndParseQuizJson(rawText, fallbackFileName = 'Custom Quiz', currentConfig = {}) {
    if (!rawText || typeof rawText !== 'string') {
        throw new Error('Empty response received from AI.');
    }

    let cleaned = rawText.trim();

    // Strip Markdown ```json ... ``` code blocks if present
    if (cleaned.startsWith('```')) {
        cleaned = cleaned.replace(/^```(?:json)?\s*/i, '');
        cleaned = cleaned.replace(/\s*```$/, '');
        cleaned = cleaned.trim();
    }

    // Try finding the first JSON object or array bounds
    const firstBrace = cleaned.indexOf('{');
    const firstBracket = cleaned.indexOf('[');
    let startIndex = -1;

    if (firstBrace !== -1 && (firstBracket === -1 || firstBrace < firstBracket)) {
        startIndex = firstBrace;
    } else if (firstBracket !== -1) {
        startIndex = firstBracket;
    }

    if (startIndex !== -1) {
        const lastBrace = cleaned.lastIndexOf('}');
        const lastBracket = cleaned.lastIndexOf(']');
        const endIndex = Math.max(lastBrace, lastBracket);
        if (endIndex > startIndex) {
            cleaned = cleaned.slice(startIndex, endIndex + 1);
        }
    }

    let parsed;
    try {
        parsed = JSON.parse(cleaned);
    } catch (e) {
        console.error('Failed to parse AI JSON:', cleaned);
        throw new Error('AI returned an invalid JSON format. Please try again.');
    }

    // Extract questions array from common structures
    let questions = [];
    let config = { ...currentConfig };
    let fileName = fallbackFileName;

    if (Array.isArray(parsed)) {
        questions = parsed;
    } else if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.questions)) {
            questions = parsed.questions;
        } else if (parsed.quiz && Array.isArray(parsed.quiz.questions)) {
            questions = parsed.quiz.questions;
        } else if (Array.isArray(parsed.items)) {
            questions = parsed.items;
        }

        if (parsed.config && typeof parsed.config === 'object') {
            config = { ...config, ...parsed.config };
        }
        if (parsed.fileName && typeof parsed.fileName === 'string') {
            fileName = parsed.fileName.trim();
        }
    }

    if (!Array.isArray(questions) || questions.length === 0) {
        throw new Error('AI response did not contain any valid quiz questions.');
    }

    // Normalize each question
    const normalizedQuestions = questions.map((q, index) => {
        let questionText = q.question || q.prompt || q.text || `Question ${index + 1}`;
        let rawAnswer = q.answer !== undefined ? q.answer : (q.correctAnswer !== undefined ? q.correctAnswer : '');
        let type = (q.type || 'multiple-choice').toString().trim().toLowerCase();
        let options = Array.isArray(q.options) ? [...q.options] : [];
        let explanation = (q.explanation || '').toString().trim();

        // Normalize boolean answers
        if (typeof rawAnswer === 'boolean') {
            rawAnswer = rawAnswer ? 'True' : 'False';
        } else if (typeof rawAnswer === 'string') {
            rawAnswer = rawAnswer.trim();
        }

        // True or False normalization
        if (type === 'true-or-false' || type === 'tf' || (options.length === 2 && options.every(o => typeof o === 'string' && ['true', 'false'].includes(o.trim().toLowerCase())))) {
            type = 'true-or-false';
            options = ['True', 'False'];
            if (typeof rawAnswer === 'string') {
                rawAnswer = rawAnswer.toLowerCase() === 'true' ? 'True' : 'False';
            }
        }

        // Identification question normalization
        if (type === 'identification') {
            options = [];
        }

        // Enumeration question normalization
        if (type === 'enumeration') {
            options = [];
            if (typeof rawAnswer === 'string') {
                rawAnswer = rawAnswer.split(/[,|\n]/).map(s => s.trim()).filter(Boolean);
            } else if (!Array.isArray(rawAnswer)) {
                rawAnswer = [String(rawAnswer)];
            }
        }

        return {
            question: questionText,
            type,
            options,
            answer: rawAnswer,
            explanation
        };
    });

    const serverValidated = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.serverValidated === true);

    return {
        fileName,
        config,
        questions: normalizedQuestions,
        serverValidated
    };
}

/**
 * Legacy compatibility wrapper for generateQuestionsFromAI
 */
export async function generateQuestionsFromAI(systemPrompt, userPrompt = '', signal = null) {
    return requestQuizFromServer(systemPrompt, userPrompt, signal);
}

/**
 * Helper to extract text from various AI response schemas
 */
export function extractTextFromResponse(response) {
    if (!response) return '';
    if (typeof response === 'string') return response;

    if (typeof response === 'object') {
        // Direct text property
        if (typeof response.rawText === 'string') return response.rawText;
        if (typeof response.text === 'string') return response.text;
        if (typeof response.content === 'string') return response.content;

        // Gemini candidates structure
        if (response.candidates && response.candidates[0]?.content?.parts?.[0]?.text) {
            return response.candidates[0].content.parts[0].text;
        }

        // OpenAI / Groq choices structure
        if (response.choices && response.choices[0]) {
            if (typeof response.choices[0].text === 'string') {
                return response.choices[0].text;
            }
            if (response.choices[0].message?.content) {
                return response.choices[0].message.content;
            }
        }

        // Groq output structures
        if (typeof response.output_text === 'string') {
            return response.output_text;
        }
        if (response.output && Array.isArray(response.output)) {
            return response.output.map(item => {
                if (typeof item === 'string') return item;
                if (item.content && Array.isArray(item.content)) {
                    return item.content.map(chunk => chunk.text || '').join('');
                }
                return '';
            }).join('').trim();
        }

        return JSON.stringify(response);
    }

    return '';
}