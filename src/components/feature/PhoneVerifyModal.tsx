import { useState, useEffect } from 'react';
import { sendPhoneOtp, verifyPhoneOtp, normalizeGeoPhone, formatGeoPhone, isPhoneTakenError, setInternationalPhone } from '../../lib/otp';
import { entryFromStored, resolvePhone, type PhoneEntry } from '../../lib/intlPhone';
import { phoneErrorText } from '../../lib/phoneMessages';
import PhoneInput from '../ui/PhoneInput';
import { useT } from '../../i18n';

interface Props {
  open: boolean;
  /** The signed-in user's id — verification stamps profiles.phone_verified for this id (server-side). */
  userId: string;
  /** Phone already on file, if any. The user can edit it before sending. */
  initialPhone?: string;
  title?: string;
  reason?: string;
  /**
   * `phone` is what is now on the profile: '995…' after an SMS check, or E.164
   * ('+44…') for an international number confirmed by email (`method`).
   */
  onVerified: (phone: string, method: 'sms' | 'email') => void;
  /** If omitted, the modal cannot be dismissed (used as a hard gate). */
  onClose?: () => void;
}

/**
 * Reusable phone-verification modal. A Georgian number gets an SMS code via
 * the phone-otp Edge Function, which on success sets phone_verified=true for
 * `userId`. Any other country's number (phase 3) is saved through
 * set-international and confirmed by the account's email: no code. Calls
 * onVerified(phone, method) when done.
 */
export default function PhoneVerifyModal({
  open,
  userId,
  initialPhone = '',
  title,
  reason,
  onVerified,
  onClose,
}: Props) {
  const { t, plural } = useT();
  const displayTitle = title ?? t('account.phoneVerifyModal.defaultTitle');
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState<PhoneEntry>(() => entryFromStored(initialPhone));
  const [sentTo, setSentTo] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [resendIn, setResendIn] = useState(0);

  // Reset whenever the modal (re)opens.
  useEffect(() => {
    if (open) {
      setStep('phone');
      setPhone(entryFromStored(initialPhone));
      setSentTo('');
      setCode('');
      setError('');
      setLoading(false);
      setResendIn(0);
    }
  }, [open, initialPhone]);

  useEffect(() => {
    if (resendIn <= 0) return;
    const t = setInterval(() => setResendIn((s) => (s <= 1 ? 0 : s - 1)), 1000);
    return () => clearInterval(t);
  }, [resendIn]);

  if (!open) return null;

  // Georgia picked, or a +995 number typed under any country → the SMS path.
  const international = phone.country !== 'GE' && !/^(\+|00)\s*\(?995/.test(phone.national.trim());

  const doSend = async (normalized: string): Promise<void> => {
    setLoading(true);
    setError('');
    try {
      const { ok, error: err } = await sendPhoneOtp(normalized);
      if (!ok) {
        setError(err ?? t('account.phoneVerifyModal.sendCodeFailedError'));
        return;
      }
      setSentTo(normalized);
      setCode('');
      setResendIn(60);
      setStep('code');
    } finally {
      setLoading(false);
    }
  };

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setLoading(true);
    let r;
    try { r = await resolvePhone(phone); } finally { setLoading(false); }
    if (!r.ok) { setError(phoneErrorText(r.code, t)); return; }
    if (r.kind === 'georgian') { void doSend(r.value); return; }
    // International: no SMS can reach it — the account's email is the proof.
    setLoading(true);
    try {
      const saved = await setInternationalPhone(r.value);
      if (!saved.ok) { setError(phoneErrorText(saved.code, t)); return; }
      window.dispatchEvent(new CustomEvent('rc:phone-verified'));
      onVerified(saved.phone, 'email');
    } finally {
      setLoading(false);
    }
  };

  const handleResend = () => {
    if (resendIn > 0 || !normalizeGeoPhone(sentTo)) return;
    void doSend(sentTo);
  };

  const handleVerify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (code.replace(/\D/g, '').length !== 6) {
      setError(t('account.phoneVerifyModal.enterSixDigitError'));
      return;
    }
    setLoading(true);
    setError('');
    try {
      const v = await verifyPhoneOtp(sentTo, code, userId);
      if (!v.ok) {
        if (isPhoneTakenError(v.error)) { setError(t('account.phoneVerifyModal.phoneTakenError')); return; }
        setError(v.remaining != null ? `${v.error} ${plural('account.phoneVerifyModal.attemptsLeftCount', v.remaining)}` : (v.error ?? t('account.phoneVerifyModal.invalidCodeError')));
        return;
      }
      // Lets any page that shows booking eligibility refresh it, whichever
      // modal did the verifying (e.g. ProfileCompletionGate's, on a listing).
      window.dispatchEvent(new CustomEvent('rc:phone-verified'));
      onVerified(sentTo, 'sms');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/60 z-[9999] flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl max-w-md w-full p-8 shadow-2xl">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2">
            {step === 'code' && (
              <button
                onClick={() => { setStep('phone'); setError(''); }}
                className="w-8 h-8 flex items-center justify-center text-gray-400 hover:text-gray-600 cursor-pointer"
              >
                <i className="ri-arrow-left-line text-lg"></i>
              </button>
            )}
            <h2 className="text-xl font-bold text-gray-900">{displayTitle}</h2>
          </div>
          {onClose && (
            <button
              onClick={onClose}
              className="w-8 h-8 flex items-center justify-center text-gray-400 hover:text-gray-600 cursor-pointer"
            >
              <i className="ri-close-line text-xl"></i>
            </button>
          )}
        </div>

        {reason && <p className="text-sm text-gray-500 mb-5 leading-relaxed">{reason}</p>}

        {error && (
          <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-start gap-2">
            <i className="ri-error-warning-line text-red-500 mt-0.5 flex-shrink-0"></i>
            <p className="text-sm text-red-700">{error}</p>
          </div>
        )}

        {step === 'phone' ? (
          <form onSubmit={handleSend} className="space-y-4">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-2">
                {t('account.phoneVerifyModal.phoneNumber')} <span className="text-red-500">*</span>
              </label>
              <PhoneInput
                value={phone}
                onChange={setPhone}
                autoFocus
                fieldClassName="w-full px-3 py-3 border border-gray-300 rounded-lg focus-within:ring-2 focus:ring-2 focus-within:ring-red-500 focus:ring-red-500 focus:border-transparent text-sm"
              />
              <p className="text-xs text-gray-400 mt-1">
                {international ? t('account.intlPhone.modalNote') : t('account.phoneVerifyModal.weWillTextCode')}
              </p>
              {international && <p className="text-xs text-gray-500 mt-1">{t('account.intlPhone.cardOnlyNote')}</p>}
            </div>
            <button
              type="submit"
              disabled={loading}
              className="w-full bg-red-500 text-white py-3 rounded-lg font-medium hover:bg-red-600 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              {international
                ? (loading ? t('account.intlPhone.savingEllipsis') : t('account.intlPhone.saveNumber'))
                : (loading ? t('account.phoneVerifyModal.sendingEllipsis') : t('account.phoneVerifyModal.sendCode'))}
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerify} className="space-y-4">
            <p className="text-sm text-gray-500 text-center leading-relaxed">
              {t('account.phoneVerifyModal.enterCodeSentTo')}{' '}
              <span className="font-medium text-gray-700">{formatGeoPhone(sentTo)}</span>.
            </p>
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="••••••"
              autoFocus
              className="w-full text-center tracking-[0.5em] text-lg font-semibold p-3 border border-gray-300 rounded-lg focus:ring-2 focus:ring-red-500 focus:border-transparent"
            />
            <div className="text-center">
              <button
                type="button"
                onClick={handleResend}
                disabled={resendIn > 0}
                className="text-sm text-red-500 hover:text-red-600 cursor-pointer disabled:text-gray-400 disabled:cursor-default"
              >
                {resendIn > 0 ? t('account.phoneVerifyModal.resendCodeIn', { seconds: resendIn }) : t('account.phoneVerifyModal.resendCode')}
              </button>
            </div>
            <button
              type="submit"
              disabled={loading || code.length !== 6}
              className="w-full bg-red-500 text-white py-3 rounded-lg font-medium hover:bg-red-600 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60"
            >
              {loading ? t('account.phoneVerifyModal.verifyingEllipsis') : t('account.phoneVerifyModal.verifyAndContinue')}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
