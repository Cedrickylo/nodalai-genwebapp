// api/otp.js
// OTP endpoint placeholder to be populated in Phase 2
export default async function handleOtp(req, res) {
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-csrf-token');
        return res.status(200).end();
    }
    return res.status(200).json({ status: 'ok', message: 'OTP service ready' });
}
