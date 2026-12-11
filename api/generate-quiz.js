// api/generate-quiz.js
// Serverless Function for Google Gemini Quiz Generation
// Hardened with CORS lockdown, rate limiting, prompt injection defense, and trimmed responses

import {
    applyCors,
    checkRateLimit as defaultCheckRateLimit,
    rollbackRateLimit as defaultRollbackRateLimit,
    getClientIp,
    containsPromptInjection,
    validateCustomInstructionContent,
    validateCsrf,
    logSecurityEvent
} from './_security.js';
import {
    verifyIdToken as defaultVerifyIdToken,
    isFirebaseServerConfigured as defaultIsFirebaseServerConfigured,
    getFirestoreDoc as defaultGetFirestoreDoc,
    setFirestoreDoc as defaultSetFirestoreDoc,
    patchFirestoreDoc as defaultPatchFirestoreDoc,
    listFirestoreCollection as defaultListFirestoreCollection,
    writeSystemAuditLog as defaultWriteSystemAuditLog
} from './_firebaseServer.js';
import {
    GENERATION_WINDOW_MS,
    SHORT_TERM_COOLDOWN_MS,
    SHORT_TERM_LIMIT,
    resolveCallerQuotaTier,
    evaluateGenerationTimestamps,
    getOrReconcileUserStorageLedger,
    formatStorageStatus,
    hashClientIp
} from './_quotas.js';
import {
    ALLOWED_GEMINI_MODELS,
    DEFAULT_GEMINI_MODEL,
    normalizeAllowedModel,
    normalizeQuestionCount,
    isSmartTierModel,
    markModelCooldown,
    buildModelCandidateChain,
    buildGenerateContentBody,
    extractTextFromGeminiResponse,
    isValidQuizJsonText
} from './_modelRouter.js';

let apiKeyRoundRobinIndex = 0;

function getOrderedGeminiApiKeys(env = process.env) {
    const primary = (env?.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '');
    const secondary = (env?.GEMINI_API_KEY_2 || '').trim().replace(/^["']|["']$/g, '');
    const keys = [primary, secondary].filter(Boolean);

    if (keys.length <= 1) {
        return keys;
    }

    const startIdx = apiKeyRoundRobinIndex % keys.length;
    apiKeyRoundRobinIndex = (apiKeyRoundRobinIndex + 1) % keys.length;

    return [
        ...keys.slice(startIdx),
        ...keys.slice(0, startIdx)
    ];
}

export async function handleGenerateQuiz(req, res, deps = {}) {
    // 1. Enforce strict CORS
    const corsAllowed = applyCors(req, res);
    if (!corsAllowed) {
        logSecurityEvent('CORS_BLOCKED', { origin: req.headers.origin, ip: getClientIp(req) });
        return res.status(403).json({ error: 'Forbidden: Origin not permitted.' });
    }

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    // Diagnostic GET health check
    if (req.method === 'GET') {
        const apiKey = (process.env.GEMINI_API_KEY || '').trim().replace(/^["']|["']$/g, '');
        return res.status(200).json({
            status: 'ok',
            service: 'Nodal AI Quiz Generation API',
            hasApiKey: !!apiKey,
            defaultModel: normalizeAllowedModel(process.env.GEMINI_MODEL) || DEFAULT_GEMINI_MODEL,
            models: Array.from(ALLOWED_GEMINI_MODELS)
        });
    }

    // Only allow POST requests for generation
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    // Validate anti-CSRF protections on state-changing POST
    if (!validateCsrf(req)) {
        logSecurityEvent('CSRF_REJECTED', { ip: getClientIp(req) });
        return res.status(403).json({ error: 'Forbidden: Missing or invalid CSRF authentication.' });
    }

    const clientIp = getClientIp(req);
    const checkRateLimitFn = deps.checkRateLimit || defaultCheckRateLimit;
    const rollbackRateLimitFn = deps.rollbackRateLimit || defaultRollbackRateLimit;
    const verifyIdTokenFn = deps.verifyIdToken || defaultVerifyIdToken;
    const isFirebaseServerConfiguredFn = deps.isFirebaseServerConfigured || defaultIsFirebaseServerConfigured;
    const getFirestoreDocFn = deps.getFirestoreDoc || defaultGetFirestoreDoc;
    const setFirestoreDocFn = deps.setFirestoreDoc || defaultSetFirestoreDoc;
    const patchFirestoreDocFn = deps.patchFirestoreDoc || defaultPatchFirestoreDoc;
    const listFirestoreCollectionFn = deps.listFirestoreCollection || defaultListFirestoreCollection;
    const writeSystemAuditLogFn = deps.writeSystemAuditLog || defaultWriteSystemAuditLog;
    const fetchFn = deps.fetchImpl || fetch;
    const genStartMs = Date.now();
    const shortIpHash = (await hashClientIp(clientIp)).slice(0, 16);
    let resolvedCaller = null;
    const logGeminiAudit = (entry) => {
        if (!isFirebaseServerConfiguredFn()) return;
        writeSystemAuditLogFn({
            actorType: resolvedCaller?.uid ? 'user' : 'guest',
            actorUid: resolvedCaller?.uid || null,
            actorEmail: resolvedCaller?.email || null,
            targetUid: resolvedCaller?.uid || null,
            source: 'server',
            ipHash: shortIpHash,
            ...entry
        }).catch(() => {});
    };

    // 2. Payload size & prompt validation BEFORE consuming quota
    const rawBodyLength = req.body ? JSON.stringify(req.body).length : 0;
    if (rawBodyLength > 500 * 1024) {
        return res.status(413).json({
            error: 'Payload Too Large',
            message: 'Request payload exceeds maximum permitted size of 500KB.'
        });
    }

    const { systemPrompt, userPrompt, customInstruction, difficulty, questionCount, title } = req.body || {};
    if (customInstruction) {
        const customCheck = validateCustomInstructionContent(customInstruction);
        if (!customCheck.allowed) {
            logSecurityEvent('CUSTOM_INSTRUCTION_REJECTED', { ip: clientIp, reason: customCheck.reason });
            logGeminiAudit({
                category: 'security',
                action: 'gemini_security_blocked',
                severity: 'warning',
                summary: 'Gemini prompt blocked: prohibited custom instruction',
                details: { reason: customCheck.reason || 'prohibited_custom_instruction' }
            });
            return res.status(400).json({
                error: 'Security Policy Violation',
                message: customCheck.reason || 'Prohibited custom instruction content.'
            });
        }
    }

    let combinedPrompt = systemPrompt
        ? `${systemPrompt}\n\n${userPrompt || ''}`
        : (userPrompt || '');

    // Resolve quiz title: user-typed title is sanitized & validated; blank/omitted title
    // instructs Gemini to auto-generate a concise, topic-accurate fileName.
    const rawTitle = typeof title === 'string'
        ? title.replace(/[\r\n"'`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100)
        : '';
    const resolvedTitle = rawTitle || null;
    if (resolvedTitle) {
        const titleCheck = validateCustomInstructionContent(resolvedTitle);
        if (!titleCheck.allowed) {
            logSecurityEvent('CUSTOM_INSTRUCTION_REJECTED', { ip: clientIp, reason: titleCheck.reason, field: 'title' });
            logGeminiAudit({
                category: 'security',
                action: 'gemini_security_blocked',
                severity: 'warning',
                summary: 'Gemini prompt blocked: prohibited title content',
                details: { reason: titleCheck.reason || 'prohibited_title_content' }
            });
            return res.status(400).json({
                error: 'Security Policy Violation',
                message: titleCheck.reason || 'Prohibited quiz title content.'
            });
        }
        combinedPrompt += `\n\nQUIZ TITLE REQUIREMENT: The user provided a custom quiz title. Set the JSON fileName field to exactly: "${resolvedTitle}". Do not alter, shorten, or translate it.`;
    } else {
        combinedPrompt += `\n\nQUIZ TITLE REQUIREMENT: No quiz title was provided. Generate a concise, topic-accurate quiz title (5-10 words) derived from the source text or topic and set it as the JSON fileName field.`;
    }

    if (!combinedPrompt.trim()) {
        return res.status(400).json({ error: 'Empty prompt provided.' });
    }

    if (combinedPrompt.length > 50000) {
        return res.status(400).json({
            error: 'Prompt Too Long',
            message: 'Combined prompt length exceeds maximum allowed limit of 50,000 characters.'
        });
    }

    if (containsPromptInjection(combinedPrompt)) {
        logSecurityEvent('PROMPT_INJECTION_DETECTED', { ip: clientIp, promptLength: combinedPrompt.length });
        logGeminiAudit({
            category: 'security',
            action: 'gemini_security_blocked',
            severity: 'warning',
            summary: 'Gemini prompt blocked: injection pattern detected',
            details: { promptLength: combinedPrompt.length }
        });
        return res.status(400).json({
            error: 'Security Policy Violation',
            message: 'Your prompt contains prohibited instruction override or injection patterns.'
        });
    }

    // 3. Resolve Caller Quota Tier (Guest: 1/3h, Free: 5/3h & 1/3m + 50 MB cloud, Pro: 25/3h & 1/3m + 250 MB cloud)
    const serverConfigured = Boolean(isFirebaseServerConfiguredFn());
    const quotaDeps = {
        verifyIdToken: verifyIdTokenFn,
        isFirebaseServerConfigured: isFirebaseServerConfiguredFn,
        getFirestoreDoc: getFirestoreDocFn,
        setFirestoreDoc: setFirestoreDocFn,
        listFirestoreCollection: listFirestoreCollectionFn
    };
    let caller;
    try {
        caller = await resolveCallerQuotaTier(req, quotaDeps);
    } catch (authErr) {
        return res.status(401).json({
            error: 'Unauthorized',
            message: authErr?.message || 'Session is invalid or has been revoked.'
        });
    }
    resolvedCaller = caller;
    const uid = caller.uid;
    const tier = caller.tier;
    const tierInfo = caller.tierInfo;
    const windowLimit = tierInfo.maxGenerationsPerWindow;

    // 3b. Server-enforced tier question limit — enforced BEFORE reserving quota or calling Gemini.
    // Never rely solely on frontend max attributes.
    const requestedQuestions = normalizeQuestionCount(questionCount);
    const maxQuestions = tierInfo.maxQuestionsPerGeneration;
    if (requestedQuestions > maxQuestions) {
        logSecurityEvent('QUESTION_LIMIT_EXCEEDED', { uid, tier, requestedQuestions, maxQuestions });
        logGeminiAudit({
            category: 'ai',
            action: 'gemini_quota_exceeded',
            severity: 'warning',
            summary: `Question limit exceeded (${tier}): requested ${requestedQuestions}, max ${maxQuestions}`,
            details: { tier, requestedQuestions, maxQuestions }
        });
        return res.status(400).json({
            error: `Your ${tierInfo.label} plan allows up to ${maxQuestions} questions per generation.`,
            code: 'QUESTION_LIMIT_EXCEEDED',
            tier,
            maxQuestions,
            requestedQuestions,
            message: `You requested ${requestedQuestions} questions, but your ${tierInfo.label} plan allows a maximum of ${maxQuestions} questions per generation. Reduce the question count or upgrade your plan.`
        });
    }

    let existingCooldownTimestamps = [];
    let storageLedger = null;
    let guestRateDocId = null;

    const persistCooldownTimestamps = async (timestamps, refNow = Date.now()) => {
        if (!serverConfigured) return;
        const targetPath = uid ? `users/${uid}/meta/cooldown` : guestRateDocId;
        if (!targetPath) return;
        const docBody = {
            timestamps,
            updatedAt: new Date(refNow).toISOString()
        };
        if (setFirestoreDocFn) {
            await setFirestoreDocFn(targetPath, docBody);
        } else {
            await patchFirestoreDocFn(targetPath, docBody);
        }
    };

    // 4. Authoritative server-side quota checks BEFORE calling Gemini (fail closed + optimistic slot reservation)
    const now = Date.now();
    let slotReserved = false;
    let reservedTimestamps = [];
    if (uid && serverConfigured) {
        try {
            const [ledger, cooldownDoc] = await Promise.all([
                getOrReconcileUserStorageLedger(uid, quotaDeps),
                getFirestoreDocFn(`users/${uid}/meta/cooldown`)
            ]);
            storageLedger = ledger;

            if (ledger && tierInfo.hasCloudStorage && ledger.totalBytes >= tierInfo.maxStorageBytes) {
                logSecurityEvent('CLOUD_STORAGE_QUOTA_BLOCKED', {
                    uid,
                    tier,
                    usedBytes: ledger.totalBytes,
                    maxBytes: tierInfo.maxStorageBytes,
                    route: 'generate-quiz'
                });
                return res.status(413).json({
                    error: `Cloud Storage Full (${tierInfo.maxStorageLabel})`,
                    code: 'STORAGE_QUOTA_EXCEEDED',
                    tier,
                    label: tierInfo.label,
                    usedBytes: ledger.totalBytes,
                    projectedBytes: ledger.totalBytes,
                    maxBytes: tierInfo.maxStorageBytes,
                    maxStorageLabel: tierInfo.maxStorageLabel,
                    message: `Your ${tierInfo.label} account has reached its ${tierInfo.maxStorageLabel} cloud storage quota. Delete older quizzes in History before generating new ones.`
                });
            }

            const evalResult = evaluateGenerationTimestamps(cooldownDoc?.timestamps || [], tierInfo, now);
            existingCooldownTimestamps = evalResult.timestamps;

            if (evalResult.longTermActive) {
                logSecurityEvent('QUOTA_EXCEEDED', { uid, tier, limit: windowLimit });
                logGeminiAudit({
                    category: 'ai',
                    action: 'gemini_quota_exceeded',
                    severity: 'warning',
                    summary: `Gemini generation blocked by 3h quota (${tier})`,
                    details: { tier, limit: windowLimit, retryAfter: evalResult.retryAfterSeconds }
                });
                res.setHeader('Retry-After', String(evalResult.retryAfterSeconds));
                return res.status(429).json({
                    error: 'Generation Quota Reached',
                    code: 'QUOTA_EXCEEDED',
                    tier,
                    limit: windowLimit,
                    retryAfter: evalResult.retryAfterSeconds,
                    message: `You have reached your ${tierInfo.label} plan limit of ${windowLimit} quiz generations every 3 hours.`
                });
            }

            const shortTermLimit = tierInfo.shortTermMax || SHORT_TERM_LIMIT;
            if (evalResult.shortTermActive) {
                logSecurityEvent('SHORT_TERM_COOLDOWN', { uid, tier, limit: shortTermLimit });
                logGeminiAudit({
                    category: 'ai',
                    action: 'gemini_quota_exceeded',
                    severity: 'warning',
                    summary: `Gemini generation blocked by 3m cooldown (${tier})`,
                    details: { tier, limit: shortTermLimit, shortTerm: true, retryAfter: evalResult.retryAfterSeconds }
                });
                res.setHeader('Retry-After', String(evalResult.retryAfterSeconds));
                return res.status(429).json({
                    error: 'Short-Term Cooldown Active',
                    code: 'SHORT_TERM_COOLDOWN',
                    shortTermActive: true,
                    tier,
                    limit: shortTermLimit,
                    retryAfter: evalResult.retryAfterSeconds,
                    message: `Only ${shortTermLimit} quiz generation${shortTermLimit === 1 ? ' is' : 's are'} allowed every 3 minutes. Please wait before trying again.`
                });
            }

            reservedTimestamps = [...existingCooldownTimestamps, now]
                .filter((ts) => (now - ts) < GENERATION_WINDOW_MS);
            await persistCooldownTimestamps(reservedTimestamps, now);
            slotReserved = true;
        } catch (quotaErr) {
            console.error('[api/generate-quiz] Authoritative user quota check failed:', quotaErr);
            return res.status(503).json({
                error: 'Quota Service Unavailable',
                message: 'Unable to verify generation quota right now. Please try again shortly.'
            });
        }
    } else if (!uid && serverConfigured) {
        try {
            const ipHash = await hashClientIp(clientIp);
            guestRateDocId = `serverRateLimits/guest_gen_${ipHash}`;
            const guestDoc = await getFirestoreDocFn(guestRateDocId);
            const evalGuest = evaluateGenerationTimestamps(guestDoc?.timestamps || [], tierInfo, now);
            existingCooldownTimestamps = evalGuest.timestamps;

            if (!evalGuest.isAllowed) {
                logSecurityEvent('GUEST_PERSISTENT_QUOTA_EXCEEDED', { ipHash, tier: 'guest' });
                logGeminiAudit({
                    category: 'ai',
                    action: 'gemini_quota_exceeded',
                    severity: 'warning',
                    summary: 'Guest Gemini generation blocked by quota',
                    details: { tier: 'guest', limit: windowLimit, retryAfter: evalGuest.retryAfterSeconds }
                });
                res.setHeader('Retry-After', String(evalGuest.retryAfterSeconds));
                return res.status(429).json({
                    error: 'Guest Generation Quota Reached',
                    code: 'QUOTA_EXCEEDED',
                    tier: 'guest',
                    limit: windowLimit,
                    retryAfter: evalGuest.retryAfterSeconds,
                    message: 'Guest sessions can generate 1 quiz every 3 hours. Sign in for free to unlock 5 generations every 3 hours (1 per 3 minutes) and 50 MB of cloud storage.'
                });
            }

            reservedTimestamps = [...existingCooldownTimestamps, now]
                .filter((ts) => (now - ts) < GENERATION_WINDOW_MS);
            await persistCooldownTimestamps(reservedTimestamps, now);
            slotReserved = true;
        } catch (quotaErr) {
            console.error('[api/generate-quiz] Authoritative guest quota check failed:', quotaErr);
            return res.status(503).json({
                error: 'Quota Service Unavailable',
                message: 'Unable to verify generation quota right now. Please try again shortly.'
            });
        }
    } else {
        reservedTimestamps = [...existingCooldownTimestamps, now]
            .filter((ts) => (now - ts) < GENERATION_WINDOW_MS);
    }

    let consumedShortTermKey = null;
    let consumedWindowKey = null;
    let rolledBack = false;
    const rollbackAllQuotas = async () => {
        if (rolledBack) return;
        rolledBack = true;
        if (consumedShortTermKey) {
            rollbackRateLimitFn(consumedShortTermKey);
        }
        if (consumedWindowKey) {
            rollbackRateLimitFn(consumedWindowKey);
        }
        if (slotReserved) {
            await persistCooldownTimestamps(existingCooldownTimestamps, Date.now()).catch(() => null);
        }
    };

    const effectiveShortTermLimit = tierInfo.shortTermMax || SHORT_TERM_LIMIT;
    if (tier !== 'guest' && windowLimit > effectiveShortTermLimit) {
        const shortTermKey = `quiz_gen_short_uid_${uid}`;
        const shortRateCheck = checkRateLimitFn(shortTermKey, effectiveShortTermLimit, SHORT_TERM_COOLDOWN_MS);
        if (!shortRateCheck.allowed) {
            await rollbackAllQuotas();
            logSecurityEvent('SHORT_TERM_COOLDOWN', { ip: clientIp, uid, tier, limit: effectiveShortTermLimit });
            res.setHeader('Retry-After', String(shortRateCheck.retryAfterSeconds));
            return res.status(429).json({
                error: 'Short-Term Cooldown Active',
                code: 'SHORT_TERM_COOLDOWN',
                shortTermActive: true,
                tier,
                limit: effectiveShortTermLimit,
                retryAfter: shortRateCheck.retryAfterSeconds,
                message: `Only ${effectiveShortTermLimit} quiz generation${effectiveShortTermLimit === 1 ? ' is' : 's are'} allowed every 3 minutes. Please wait before trying again.`
            });
        }
        consumedShortTermKey = shortTermKey;
    }

    const rateKey = uid ? `quiz_gen_uid_${uid}` : `quiz_gen_guest_${clientIp}`;
    const rateCheck = checkRateLimitFn(rateKey, windowLimit, GENERATION_WINDOW_MS);
    if (!rateCheck.allowed) {
        await rollbackAllQuotas();
        logSecurityEvent('RATE_LIMIT_TRIGGERED', { ip: clientIp, uid: uid || 'guest', tier });
        res.setHeader('Retry-After', String(rateCheck.retryAfterSeconds));
        const msg = tier === 'guest'
            ? 'Guest sessions can generate 1 quiz every 3 hours. Sign in for free to unlock 5 generations every 3 hours (1 per 3 minutes) and 50 MB of cloud storage.'
            : `Generation quota reached (${windowLimit} quizzes every 3 hours). Please try again in ${Math.ceil(rateCheck.retryAfterSeconds / 60)} minutes.`;
        return res.status(429).json({
            error: tier === 'guest' ? 'Guest Generation Quota Reached' : 'Generation Quota Reached',
            code: 'QUOTA_EXCEEDED',
            tier,
            limit: windowLimit,
            retryAfter: rateCheck.retryAfterSeconds,
            message: msg
        });
    }
    consumedWindowKey = rateKey;

    try {
        const candidateApiKeys = getOrderedGeminiApiKeys(process.env);
        if (candidateApiKeys.length === 0) {
            await rollbackAllQuotas();
            return res.status(500).json({
                error: 'Missing GEMINI_API_KEY environment variable.',
                hint: 'Add GEMINI_API_KEY (and optionally GEMINI_API_KEY_2) in your environment variables and redeploy.'
            });
        }

        // Server-authoritative prioritized model candidate chain
        const normQCount = normalizeQuestionCount(questionCount);
        const isLargeQuiz = normQCount >= 50;
        const modelsToTry = buildModelCandidateChain({
            tier,
            difficulty,
            questionCount: normQCount,
            hasCustomInstructions: Boolean(customInstruction && String(customInstruction).trim()),
            promptLength: combinedPrompt.length,
            envModel: process.env.GEMINI_MODEL,
            forceEnvModel: process.env.GEMINI_FORCE_MODEL === 'true'
        });

        const MAX_TOTAL_MS = isLargeQuiz ? 120_000 : 54_000;
        const attemptedModels = [];
        const attemptErrors = [];
        let allRateLimited = true;
        let skipRemainingSmartOnTimeout = false;
        let lastError = null;
        let successfulData = null;
        let successfulRawText = '';
        let usedModel = null;

        for (const cleanModel of modelsToTry) {
            if (skipRemainingSmartOnTimeout && isSmartTierModel(cleanModel)) {
                continue;
            }
            const elapsedMs = Date.now() - genStartMs;
            const remainingMs = MAX_TOTAL_MS - elapsedMs;
            if (attemptedModels.length > 0 && remainingMs < 3_000) {
                break;
            }

            let modelSucceeded = false;

            for (let keyIdx = 0; keyIdx < candidateApiKeys.length; keyIdx++) {
                const currentKey = candidateApiKeys[keyIdx];
                const keyLabel = `key_${keyIdx + 1}`;
                const perModelElapsed = Date.now() - genStartMs;
                const perModelRemaining = MAX_TOTAL_MS - perModelElapsed;
                if (perModelRemaining < 2_500) {
                    break;
                }

                const baseAttemptMs = isSmartTierModel(cleanModel) ? 18_000 : 28_000;
                const maxAttemptMs = isLargeQuiz ? Math.max(baseAttemptMs, 60_000) : baseAttemptMs;
                const attemptTimeoutMs = Math.max(2_500, Math.min(maxAttemptMs, perModelRemaining));
                const attemptStartMs = Date.now();
                if (!attemptedModels.includes(cleanModel)) {
                    attemptedModels.push(cleanModel);
                }

                const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:generateContent`;
                const requestPayload = buildGenerateContentBody(cleanModel, combinedPrompt, { difficulty, questionCount: normQCount });
                const attemptController = new AbortController();
                const attemptTimer = setTimeout(() => attemptController.abort(), attemptTimeoutMs);

                try {
                    const response = await fetchFn(url, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-goog-api-key': currentKey
                        },
                        body: JSON.stringify(requestPayload),
                        signal: attemptController.signal
                    });

                    if (response.ok) {
                        const parsedJson = await response.json();
                        const extracted = extractTextFromGeminiResponse(parsedJson);
                        if (extracted && isValidQuizJsonText(extracted)) {
                            successfulData = parsedJson;
                            successfulRawText = extracted;
                            usedModel = cleanModel;
                            modelSucceeded = true;
                            break;
                        }
                        const reason = extracted ? 'invalid_json' : 'empty_response';
                        attemptErrors.push({
                            model: cleanModel,
                            key: keyLabel,
                            status: 502,
                            reason,
                            durationMs: Date.now() - attemptStartMs
                        });
                        console.warn(`Model ${cleanModel} (${keyLabel}) returned ${reason}, trying next key/model...`);
                        allRateLimited = false;
                        lastError = {
                            status: 502,
                            model: cleanModel,
                            details: extracted
                                ? 'Model returned malformed or incomplete quiz JSON.'
                                : 'Model returned an empty response.'
                        };
                        continue;
                    }

                    const errorPayload = await response.text();
                    let parsedError = errorPayload;
                    try {
                        parsedError = JSON.parse(errorPayload);
                    } catch (e) {
                        // Keep raw string if not JSON
                    }

                    lastError = {
                        status: response.status,
                        model: cleanModel,
                        details: parsedError
                    };

                    const rawRetryAfter = typeof response.headers?.get === 'function'
                        ? response.headers.get('retry-after')
                        : response.headers?.['retry-after'];

                    if (response.status === 429) {
                        attemptErrors.push({
                            model: cleanModel,
                            key: keyLabel,
                            status: 429,
                            reason: 'rate_limited',
                            durationMs: Date.now() - attemptStartMs
                        });
                        console.warn(`Model ${cleanModel} (${keyLabel}) hit 429 rate limit, trying next key/model...`);
                        if (keyIdx === candidateApiKeys.length - 1) {
                            markModelCooldown(cleanModel, 429, rawRetryAfter);
                        }
                        continue;
                    }

                    allRateLimited = false;
                    attemptErrors.push({
                        model: cleanModel,
                        key: keyLabel,
                        status: response.status,
                        reason: `http_${response.status}`,
                        durationMs: Date.now() - attemptStartMs
                    });
                    console.warn(`Model ${cleanModel} (${keyLabel}) returned ${response.status}, trying next key/model...`);

                    if (keyIdx === candidateApiKeys.length - 1 && (
                        response.status === 404 ||
                        response.status === 500 ||
                        response.status === 502 ||
                        response.status === 503 ||
                        response.status === 504 ||
                        (response.status === 400 && cleanModel.startsWith('gemma-'))
                    )) {
                        markModelCooldown(cleanModel, response.status);
                    }
                } catch (networkErr) {
                    allRateLimited = false;
                    const isTimeout = networkErr?.name === 'AbortError';
                    const durationMs = Date.now() - attemptStartMs;
                    const reason = isTimeout ? 'timeout' : 'network_error';
                    attemptErrors.push({
                        model: cleanModel,
                        key: keyLabel,
                        status: isTimeout ? 504 : 500,
                        reason,
                        durationMs
                    });
                    console.warn(`Model ${cleanModel} (${keyLabel}) ${isTimeout ? `timed out after ${durationMs}ms` : `failed (${networkErr.message || 'network error'})`}, trying next key/model...`);
                    if (keyIdx === candidateApiKeys.length - 1) {
                        markModelCooldown(cleanModel, isTimeout ? 408 : 503);
                        if (isTimeout && isSmartTierModel(cleanModel)) {
                            skipRemainingSmartOnTimeout = true;
                        }
                    }
                    lastError = {
                        status: isTimeout ? 504 : 500,
                        model: cleanModel,
                        details: isTimeout ? 'Upstream request timed out' : networkErr.message
                    };
                } finally {
                    clearTimeout(attemptTimer);
                }
            }

            if (modelSucceeded) {
                break;
            }
        }

        // 5. Return trimmed AI response
        if (successfulData) {
            const doneNow = Date.now();
            let rawText = successfulRawText;
            try {
                const parsedQuiz = JSON.parse(rawText);
                if (parsedQuiz && Array.isArray(parsedQuiz.questions) && parsedQuiz.questions.length > maxQuestions) {
                    parsedQuiz.questions = parsedQuiz.questions.slice(0, maxQuestions);
                    rawText = JSON.stringify(parsedQuiz);
                }
            } catch {
                // Keep rawText as-is if not directly JSON.parse-able
            }
            logGeminiAudit({
                category: 'ai',
                action: 'gemini_generate_success',
                severity: 'info',
                summary: `Triggered AI (${usedModel}) for ${tier} account`,
                details: {
                    model: usedModel,
                    tier,
                    attemptedModels,
                    attemptErrors,
                    fallbackCount: Math.max(0, attemptedModels.length - 1),
                    promptLength: combinedPrompt.length,
                    responseLength: rawText.length,
                    latencyMs: Date.now() - genStartMs
                }
            });
            return res.status(200).json({
                rawText,
                model: usedModel,
                quota: {
                    tier,
                    label: tierInfo.label,
                    hasCloudStorage: Boolean(tierInfo.hasCloudStorage),
                    storage: storageLedger ? formatStorageStatus(storageLedger, tierInfo) : null,
                    generation: evaluateGenerationTimestamps(reservedTimestamps, tierInfo, doneNow)
                }
            });
        }

        await rollbackAllQuotas();

        if (allRateLimited && attemptedModels.length > 0) {
            logGeminiAudit({
                category: 'ai',
                action: 'gemini_generate_failed',
                severity: 'warning',
                summary: `All candidate AI models hit upstream 429 (${attemptedModels.join(', ')})`,
                details: {
                    status: 429,
                    tier,
                    attemptedModels,
                    attemptErrors,
                    fallbackCount: Math.max(0, attemptedModels.length - 1)
                }
            });
            res.setHeader('Retry-After', '60');
            return res.status(429).json({
                error: 'AI Service Busy',
                code: 'UPSTREAM_RATE_LIMITED',
                message: 'All AI models are temporarily busy. Please try again in a minute.',
                attemptedModels
            });
        }

        const googleMessage = lastError?.details?.error?.message
            || (typeof lastError?.details === 'string' ? lastError.details : null)
            || `Gemini API responded with status ${lastError?.status || 500}`;

        const isModelDeprecation = attemptErrors.length > 0 &&
            attemptErrors.every((e) => e.status === 404);

        console.error('[api/generate-quiz] Upstream Gemini failure:', {
            model: lastError?.model || null,
            status: lastError?.status || 502,
            isDeprecated: isModelDeprecation,
            message: String(googleMessage).slice(0, 240)
        });

        logGeminiAudit({
            category: 'ai',
            action: 'gemini_generate_failed',
            severity: 'error',
            summary: `Gemini generation failed (${lastError?.model || 'unknown'}: HTTP ${lastError?.status || 502})`,
            details: {
                model: lastError?.model || null,
                status: lastError?.status || 502,
                tier,
                attemptedModels,
                attemptErrors,
                fallbackCount: Math.max(0, attemptedModels.length - 1),
                isDeprecated: isModelDeprecation,
                message: String(googleMessage).slice(0, 180)
            }
        });

        return res.status(502).json({
            error: isModelDeprecation
                ? 'AI Provider Model Deprecated'
                : 'Gemini API Error',
            message: googleMessage,
            isDeprecated: isModelDeprecation,
            failedModel: lastError?.model,
            upstreamStatus: lastError?.status,
            attemptErrors: attemptErrors.map(({ key: _key, ...rest }) => rest)
        });
    } catch (error) {
        await rollbackAllQuotas();
        console.error('[api/generate-quiz] Unexpected error:', error);
        return res.status(500).json({
            error: 'Serverless Function Error',
            message: 'An internal error occurred while generating the quiz.'
        });
    }
}

export default async function handler(req, res) {
    return handleGenerateQuiz(req, res);
}